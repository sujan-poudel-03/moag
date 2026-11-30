// ─── Local preview (protocol v1.3) ───

import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as zlib from 'zlib';
import {
  createPreviewProxy, DEFAULT_PREVIEW_COMMAND, freePort, installCommand, installFingerprint, isLoopbackHost, outputTail, PreviewManager, PreviewTarget,
  previewCommand, previewEnv, upstreamHeaders, withoutFrameAncestors,
} from '../../../headless/local-preview';
import { injectPickScript, PICK_SCRIPT, PICK_SCRIPT_PATH, PICK_SCRIPT_TAG } from '../../../headless/local-pick-script';
import { spawnBranchGit } from '../../../headless/remote-branch';
import type { ApprovedProject } from '../../../headless/onosoo-projects';

function tmp(prefix = 'moag-preview-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function listen(server: http.Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)));
}
function close(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((r) => server.close(() => r()));
}
function get(port: number, p: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf-8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('local preview — commands and ports', () => {
  it('uses the project\'s command with {port} replaced, else npm run dev -- --port <port>', () => {
    assert.equal(DEFAULT_PREVIEW_COMMAND, 'npm run dev -- --port {port}');
    assert.equal(previewCommand({}, 5173), 'npm run dev -- --port 5173');
    assert.equal(previewCommand({ preview: { command: 'pnpm dev --port {port} --strictPort --host 127.0.0.1' } }, 40001), 'pnpm dev --port 40001 --strictPort --host 127.0.0.1');
    assert.equal(previewCommand({ preview: { command: 'PORT={port} node s.js {port}' } }, 1234), 'PORT=1234 node s.js 1234');
  });

  it('installs with the override, else npm ci with a lock file, else npm install, else nothing', () => {
    const has = (...files: string[]) => (f: string): boolean => files.includes(f);
    assert.equal(installCommand({ preview: { install: 'pnpm i --frozen-lockfile' } }, has('package-lock.json')), 'pnpm i --frozen-lockfile');
    assert.equal(installCommand({}, has('package.json', 'package-lock.json')), 'npm ci');
    assert.equal(installCommand({}, has('package.json')), 'npm install');
    assert.equal(installCommand({}, has()), null);
  });

  it('the install fingerprint changes with the lock file and the command, not with other files', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"v":1}');
    const a = installFingerprint(dir, 'npm ci');
    fs.writeFileSync(path.join(dir, 'src.js'), 'changed');
    assert.equal(installFingerprint(dir, 'npm ci'), a);
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"v":2}');
    assert.notEqual(installFingerprint(dir, 'npm ci'), a);
    assert.notEqual(installFingerprint(dir, 'npm install'), installFingerprint(dir, 'npm ci'));
    assert.equal(installFingerprint(dir, null), null);
  });

  it('free ports are distinct, usable and in 1024–65535', async () => {
    const a = await freePort();
    const b = await freePort();
    for (const p of [a, b]) { assert.ok(p >= 1024 && p <= 65535); }
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(a, '127.0.0.1', () => r()));
    s.close();
  });

  it('the dev server gets PORT and no MOAG or ONOSOO variable', () => {
    const env = previewEnv({ PATH: '/bin', MOAG_ONOSOO_KEY: 'onosoo_live_x', ONOSOO_URL: 'u', moag_debug: '1', HOME: '/h' }, 4000);
    assert.deepEqual(env, { PATH: '/bin', HOME: '/h', PORT: '4000', BROWSER: 'none' });
  });

  it('a failure message is the last lines, without colour, scrubbed and at most 300 characters', () => {
    const out = outputTail('\x1b[31merror\x1b[0m one\nline two\r\n\n' + 'x'.repeat(50) + ' /home/me/secret\n', (s) => s.split('/home/me').join('~'));
    assert.ok(!out.includes('\x1b'));
    assert.ok(out.includes('~/secret'));
    assert.ok(out.startsWith('error one | line two'));
    assert.ok(outputTail('y'.repeat(5000)).length <= 300);
  });
});

describe('local preview — headers', () => {
  it('only loopback names with the proxy\'s own port pass (DNS rebinding is refused)', () => {
    assert.equal(isLoopbackHost('localhost:4000', 4000), true);
    assert.equal(isLoopbackHost('127.0.0.1:4000', 4000), true);
    assert.equal(isLoopbackHost('[::1]:4000', 4000), true);
    assert.equal(isLoopbackHost('evil.example:4000', 4000), false);
    assert.equal(isLoopbackHost('localhost:4001', 4000), false);
    assert.equal(isLoopbackHost(undefined, 4000), false);
  });

  it('rewrites Host and our own Origin to the dev server, drops Accept-Encoding and hop-by-hop headers', () => {
    const h = upstreamHeaders({ host: 'localhost:4000', origin: 'http://localhost:4000', 'accept-encoding': 'gzip, br', connection: 'keep-alive', cookie: 'a=1', 'x-y': 'z' }, 4000, 5173, false);
    assert.deepEqual(h, { origin: 'http://localhost:5173', cookie: 'a=1', 'x-y': 'z', host: 'localhost:5173' });
    const ws = upstreamHeaders({ host: 'localhost:4000', connection: 'Upgrade', upgrade: 'websocket', origin: 'https://apps.onosoo.com' }, 4000, 5173, true);
    assert.equal(ws.upgrade, 'websocket');
    assert.equal(ws.connection, 'Upgrade');
    assert.equal(ws.origin, 'https://apps.onosoo.com', 'a foreign origin is passed on as it is');
  });

  it('frame-ancestors is removed from a CSP, the rest kept', () => {
    assert.equal(withoutFrameAncestors("default-src 'self'; frame-ancestors 'none'; img-src *"), "default-src 'self'; img-src *");
  });
});

describe('local preview — picker script injection', () => {
  it('goes once before the last </body>, else at the end', () => {
    assert.equal(injectPickScript('<html><body><p>x</p></body></html>'), `<html><body><p>x</p>${PICK_SCRIPT_TAG}</body></html>`);
    assert.equal(injectPickScript('<p>no body'), `<p>no body${PICK_SCRIPT_TAG}`);
    assert.equal(injectPickScript('<BODY>a</BODY><!-- </body> -->x'), `<BODY>a</BODY><!-- ${PICK_SCRIPT_TAG}</body> -->x`);
    const once = injectPickScript('<body></body>');
    assert.equal(injectPickScript(once), once);
    assert.equal(PICK_SCRIPT_TAG, '<script src="/__moag/pick.js"></script>');
  });
});

// ─── pick.js in a fake window ───

interface FakeEl {
  nodeType: number; tagName: string; id: string; className: string; parentElement: FakeEl | null; children: FakeEl[];
  innerText?: string; textContent?: string; outerHTML: string; style: Record<string, string>;
  setAttribute(): void; appendChild(c: FakeEl): void; getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}
function el(tag: string, opts: Partial<FakeEl> = {}, parent: FakeEl | null = null): FakeEl {
  const e: FakeEl = {
    nodeType: 1, tagName: tag.toUpperCase(), id: '', className: '', parentElement: parent, children: [], outerHTML: `<${tag}>`, style: {},
    setAttribute: () => undefined, appendChild: (c) => { e.children.push(c); }, getBoundingClientRect: () => ({ left: 1, top: 2, width: 3, height: 4 }), ...opts,
  };
  if (parent) { parent.children.push(e); }
  return e;
}

function pickWorld(framed = true) {
  const listeners: Record<string, Array<(ev: unknown) => void>> = {};
  const posted: Array<{ msg: unknown; origin: string }> = [];
  const parentWin = { postMessage: (msg: unknown, origin: string) => { posted.push({ msg, origin }); } };
  const html = el('html');
  const body = el('body', {}, html);
  const win: Record<string, unknown> = {
    addEventListener: (t: string, fn: (ev: unknown) => void) => { (listeners[t] ??= []).push(fn); },
    location: { pathname: '/settings' },
    document: { body, documentElement: html, createElement: (t: string) => el(t) },
  };
  win.parent = framed ? parentWin : win;
  vm.runInNewContext(PICK_SCRIPT, { window: win });
  const fire = (type: string, ev: Record<string, unknown>): Record<string, unknown> => {
    const full = { preventDefault() { full.prevented = true; }, stopPropagation() { /* */ }, stopImmediatePropagation() { /* */ }, prevented: false, ...ev };
    for (const fn of listeners[type] ?? []) { fn(full); }
    return full;
  };
  return { win, parentWin, posted, fire, body, listeners };
}

describe('local preview — pick.js', () => {
  it('a page that is not framed installs nothing', () => {
    const w = pickWorld(false);
    assert.equal(Object.keys(w.listeners).length, 0);
  });

  it('only the parent window can switch picking on; another source is ignored', () => {
    const w = pickWorld();
    const main = el('main', {}, w.body);
    const button = el('button', { className: 'primary big extra', innerText: '  Save\n changes ', outerHTML: '<button class="primary big extra">Save changes</button>' }, main);
    // From somewhere else (an opener, another frame, the page itself): ignored.
    w.fire('message', { source: {}, origin: 'https://evil.example', data: { type: 'moag-pick', on: true } });
    w.fire('message', { source: w.win, origin: 'http://localhost:4000', data: { type: 'moag-pick', on: true } });
    let click = w.fire('click', { target: button });
    assert.equal(click.prevented, false);
    assert.equal(w.posted.length, 0);
    // A wrong type or an opaque origin from the parent: ignored too.
    w.fire('message', { source: w.parentWin, origin: 'https://apps.onosoo.com', data: { type: 'other', on: true } });
    w.fire('message', { source: w.parentWin, origin: 'null', data: { type: 'moag-pick', on: true } });
    click = w.fire('click', { target: button });
    assert.equal(click.prevented, false);

    // From the parent: on. Hover outlines, click is swallowed and reported to the parent's origin only.
    w.fire('message', { source: w.parentWin, origin: 'https://apps.onosoo.com', data: { type: 'moag-pick', on: true } });
    w.fire('mouseover', { target: button });
    const box = w.body.children.find((c) => c.tagName === 'DIV');
    assert.ok(box, 'an outline box was added');
    assert.equal(box!.style.display, 'block');
    click = w.fire('click', { target: button });
    assert.equal(click.prevented, true);
    assert.equal(w.posted.length, 1);
    assert.equal(w.posted[0].origin, 'https://apps.onosoo.com');
    assert.deepEqual(JSON.parse(JSON.stringify(w.posted[0].msg)), {
      type: 'moag-picked', path: '/settings', selector: 'main > button.primary.big', tag: 'button', text: 'Save changes',
      html: '<button class="primary big extra">Save changes</button>',
    });
    // One pick, then off: the next click goes to the page.
    click = w.fire('click', { target: button });
    assert.equal(click.prevented, false);
    assert.equal(box!.style.display, 'none');
  });

  it('off from the parent stops picking; ids end the selector; siblings get :nth-of-type; text ≤ 200, html ≤ 500', () => {
    const w = pickWorld();
    const form = el('form', { id: 'login' }, w.body);
    el('input', {}, form);
    const second = el('input', { innerText: 'z'.repeat(400), outerHTML: `<input value="${'q'.repeat(600)}">` }, form);
    w.fire('message', { source: w.parentWin, origin: 'https://apps.onosoo.com', data: { type: 'moag-pick', on: true } });
    w.fire('click', { target: second });
    const msg = w.posted[0].msg as Record<string, string>;
    assert.equal(msg.selector, 'form#login > input:nth-of-type(2)');
    assert.equal(msg.text.length, 200);
    assert.equal(msg.html.length, 500);
    w.fire('message', { source: w.parentWin, origin: 'https://apps.onosoo.com', data: { type: 'moag-pick', on: true } });
    w.fire('message', { source: w.parentWin, origin: 'https://apps.onosoo.com', data: { type: 'moag-pick', on: false } });
    const click = w.fire('click', { target: second });
    assert.equal(click.prevented, false);
    assert.equal(w.posted.length, 1);
  });
});

// ─── The proxy against a real local server ───

describe('local preview — proxy', () => {
  let dev: http.Server;
  let devPort: number;
  let proxy: http.Server;
  let port: number;
  let target: PreviewTarget | null;
  const page = '<!doctype html><html><body><h1>Hi</h1></body></html>';
  const devSockets: net.Socket[] = [];

  before(async () => {
    dev = http.createServer((req, res) => {
      if (req.url === '/gz') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip', 'X-Frame-Options': 'DENY' });
        res.end(zlib.gzipSync(page));
        return;
      }
      if (req.url === '/app.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end('console.log("</body>")'); return; }
      if (req.url === '/redirect') { res.writeHead(302, { Location: `http://localhost:${devPort}/next` }); res.end(); return; }
      if (req.url === '/echo') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(req.headers)); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(Buffer.byteLength(page)), 'Content-Security-Policy': "frame-ancestors 'none'; default-src 'self'" });
      res.end(page);
    });
    // A minimal WebSocket-ish upgrade: answer 101 and echo what arrives.
    dev.on('upgrade', (req, socket: net.Socket) => {
      devSockets.push(socket);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Seen-Host: ${req.headers.host}\r\n\r\n`);
      socket.on('data', (d) => socket.write(d));
    });
    devPort = await listen(dev);
    target = { host: '127.0.0.1', port: devPort };
    proxy = createPreviewProxy(() => target);
    port = await listen(proxy);
  });
  after(async () => { await close(proxy); for (const s of devSockets) { s.destroy(); } await close(dev); });

  it('adds the picker to HTML, fixes the length, and strips anti-framing headers', async () => {
    const r = await get(port, '/');
    assert.equal(r.status, 200);
    assert.equal(r.body, injectPickScript(page));
    assert.equal(Number(r.headers['content-length']), Buffer.byteLength(r.body));
    assert.equal(r.headers['content-security-policy'], "default-src 'self'");
  });

  it('decompresses HTML a dev server compressed anyway', async () => {
    const r = await get(port, '/gz', { 'accept-encoding': 'gzip' });
    assert.equal(r.body, injectPickScript(page));
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(r.headers['x-frame-options'], undefined);
  });

  it('leaves everything that is not HTML alone, serves pick.js, rewrites redirects and the Host', async () => {
    assert.equal((await get(port, '/app.js')).body, 'console.log("</body>")');
    const js = await get(port, PICK_SCRIPT_PATH);
    assert.equal(js.body, PICK_SCRIPT);
    assert.match(String(js.headers['content-type']), /javascript/);
    assert.equal((await get(port, '/redirect')).headers.location, `http://localhost:${port}/next`);
    const echoed = JSON.parse((await get(port, '/echo', { 'accept-encoding': 'br' })).body) as Record<string, string>;
    assert.equal(echoed.host, `localhost:${devPort}`);
    assert.equal(echoed['accept-encoding'], undefined);
  });

  it('refuses a foreign Host name, and answers 502 (marked) while the dev server is down', async () => {
    assert.equal((await get(port, '/', { host: `evil.example:${port}` })).status, 403);
    const saved = target;
    target = null;
    try {
      const r = await get(port, '/');
      assert.equal(r.status, 502);
      assert.equal(r.headers['x-moag-preview'], 'unreachable');
    } finally { target = saved; }
  });

  it('passes a WebSocket upgrade through both ways (HMR)', async () => {
    const sock = net.connect(port, '127.0.0.1');
    await new Promise<void>((r) => sock.once('connect', () => r()));
    sock.write(`GET /hmr HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
    let got = '';
    await new Promise<void>((resolve) => {
      sock.on('data', (d) => {
        got += d.toString();
        if (got.includes('\r\n\r\n') && !got.includes('ping')) { sock.write('ping'); }
        if (got.includes('ping')) { resolve(); }
      });
    });
    sock.destroy();
    assert.match(got, /^HTTP\/1\.1 101/);
    assert.ok(got.includes(`X-Seen-Host: localhost:${devPort}`));
  });
});

// ─── The manager, end to end with a real repository and a tiny dev server ───

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
}

describe('local preview — manager (real git, real dev server)', function () {
  this.timeout(60_000);

  it('checks the branch out in its own worktree, serves it through the proxy, follows a new tip, and stops', async () => {
    const project = tmp('moag-preview-proj-');
    const scripts = tmp('moag-preview-scripts-');
    git(project, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(project, 'page.html'), '<html><body>v1</body></html>');
    // The "dev server": serves page.html from its cwd on the port it is given, reading the file per request.
    const server = path.join(scripts, 'dev.js');
    fs.writeFileSync(server, "require('http').createServer((q,s)=>{s.writeHead(200,{'Content-Type':'text/html'});s.end(require('fs').readFileSync('page.html'))}).listen(Number(process.argv[2]),'127.0.0.1')");
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'v1');
    git(project, 'branch', 'moag/web-1');
    const root = path.join(tmp('moag-preview-root-'), 'previews');
    const changes: string[] = [];
    const m = new PreviewManager({ root, git: spawnBranchGit, onChange: () => { changes.push('c'); }, pollMs: 100, readyTimeoutMs: 30_000 });
    const p: ApprovedProject = { id: 'web', name: 'Web', kinds: [], path: project, preview: { command: `node "${server}" {port}` } };
    try {
      const report = await m.start(p, 'moag/web-1');
      assert.equal(report.status, 'running', report.message);
      assert.ok(report.port >= 1024 && report.port <= 65535);
      assert.deepEqual(m.reports().map((r) => [r.project_id, r.branch, r.status, r.port]), [['web', 'moag/web-1', 'running', report.port]]);
      const first = await get(report.port, '/');
      assert.equal(first.body, injectPickScript('<html><body>v1</body></html>'));
      // The person's folder was never moved; the branch is not checked out anywhere.
      assert.equal(git(project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
      assert.ok(!git(project, 'worktree', 'list', '--porcelain').includes('branch refs/heads/moag/web-1'));

      // A run on the branch lands a new commit: the checkout follows it.
      const wt = path.join(tmp('moag-preview-wt-'), 'w');
      git(project, 'worktree', 'add', '-q', wt, 'moag/web-1');
      fs.writeFileSync(path.join(wt, 'page.html'), '<html><body>v2</body></html>');
      git(wt, 'commit', '-q', '-am', 'v2');
      git(project, 'worktree', 'remove', '--force', wt);
      await m.branchUpdated(p, 'moag/web-1');
      assert.equal((await get(report.port, '/')).body, injectPickScript('<html><body>v2</body></html>'));
      assert.equal(m.reports()[0].status, 'running');

      // Same branch again: left running as it is.
      assert.equal((await m.start(p, 'moag/web-1')).port, report.port);

      assert.equal(await m.stop('web'), true);
      assert.equal(m.reports()[0].status, 'stopped');
      assert.ok(changes.length > 0);
    } finally {
      await m.stopAll();
    }
  });

  it('fails with the dev server\'s last words when it exits, and with a plain reason for a missing branch', async () => {
    const project = tmp('moag-preview-proj-');
    git(project, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(project, 'a.txt'), 'a');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'a');
    const root = path.join(tmp('moag-preview-root-'), 'previews');
    const m = new PreviewManager({ root, git: spawnBranchGit, pollMs: 100, readyTimeoutMs: 20_000 });
    const p: ApprovedProject = { id: 'web', name: 'Web', kinds: [], path: project, preview: { command: 'node -e "console.error(\'boom: port {port} taken\'); process.exit(3)"' } };
    try {
      const missing = await m.start(p, 'moag/none');
      assert.equal(missing.status, 'failed');
      assert.match(missing.message, /does not exist/);
      const crashed = await m.start(p, 'main');
      assert.equal(crashed.status, 'failed');
      assert.match(crashed.message, /boom: port \d+ taken/);
      assert.ok(crashed.message.length <= 300);
    } finally {
      await m.stopAll();
    }
  });
});

describe('local preview — installs (real git)', function () {
  this.timeout(60_000);

  it('installs once, not again for a code change, and again (with a restart) when the lock file changes', async () => {
    const project = tmp('moag-preview-proj-');
    const scripts = tmp('moag-preview-scripts-');
    const count = path.join(scripts, 'installs.txt');
    const install = path.join(scripts, 'install.js');
    fs.writeFileSync(install, `require('fs').appendFileSync(${JSON.stringify(count)}, 'x')`);
    const server = path.join(scripts, 'dev.js');
    fs.writeFileSync(server, "require('http').createServer((q,s)=>{s.writeHead(200,{'Content-Type':'text/plain'});s.end(require('fs').readFileSync('a.txt'))}).listen(Number(process.argv[2]),'127.0.0.1')");
    git(project, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(project, 'package.json'), '{}');
    fs.writeFileSync(path.join(project, 'package-lock.json'), '{"v":1}');
    fs.writeFileSync(path.join(project, 'a.txt'), 'one');
    git(project, 'add', '-A');
    git(project, 'commit', '-q', '-m', 'one');
    git(project, 'branch', 'moag/web-1');
    const commitOnBranch = (file: string, text: string): void => {
      const wt = path.join(tmp('moag-preview-wt-'), 'w');
      git(project, 'worktree', 'add', '-q', wt, 'moag/web-1');
      fs.writeFileSync(path.join(wt, file), text);
      git(wt, 'commit', '-q', '-am', text);
      git(project, 'worktree', 'remove', '--force', wt);
    };
    const m = new PreviewManager({ root: path.join(tmp('moag-preview-root-'), 'previews'), git: spawnBranchGit, pollMs: 100, readyTimeoutMs: 30_000 });
    const p: ApprovedProject = { id: 'web', name: 'Web', kinds: [], path: project, preview: { command: `node "${server}" {port}`, install: `node "${install}"` } };
    try {
      const r = await m.start(p, 'moag/web-1');
      assert.equal(r.status, 'running', r.message);
      assert.equal(fs.readFileSync(count, 'utf-8'), 'x');
      commitOnBranch('a.txt', 'two');
      await m.branchUpdated(p, 'moag/web-1');
      assert.equal(fs.readFileSync(count, 'utf-8'), 'x', 'a code change does not reinstall');
      assert.equal((await get(r.port, '/')).body, 'two');
      commitOnBranch('package-lock.json', '{"v":2}');
      await m.branchUpdated(p, 'moag/web-1');
      assert.equal(fs.readFileSync(count, 'utf-8'), 'xx', 'a lock change reinstalls');
      assert.equal(m.reports()[0].status, 'running');
      assert.equal(m.reports()[0].port, r.port, 'the port ONOSOO frames stays the same');
      // Stopping and starting again with nothing changed: no install.
      await m.stop('web');
      assert.equal((await m.start(p, 'moag/web-1')).status, 'running');
      assert.equal(fs.readFileSync(count, 'utf-8'), 'xx');
    } finally {
      await m.stopAll();
    }
  });
});
