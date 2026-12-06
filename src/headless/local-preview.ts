// ─── Local preview: the project's dev server on this PC, for ONOSOO's Preview tab (protocol v1.3) ───
//
// Local mode only (`"mode": "local"`): the person's own PC runs the app, and ONOSOO frames exactly
// http://localhost:<port>/ — it never learns a host or a URL. Per project, at most one preview:
//
//   checkout  a git worktree under MOAG's state folder (`git worktree add --detach`), never the
//             person's folder; it is moved with `checkout --force --detach <branch tip>`, so the branch
//             itself is never checked out anywhere (imports and restores keep working);
//   install   when the lock file changed since the last install (or there is no node_modules):
//             projects.json `preview.install`, else `npm ci` with a package-lock.json, else `npm install`;
//   serve     projects.json `preview.command` (`{port}` replaced), else `npm run dev -- --port {port}`,
//             with PORT set, on a free internal port;
//   proxy     MOAG's own server on a second free port, 127.0.0.1 only: HTTP and WebSocket (HMR) go to
//             the dev server, HTML pages get the element picker (local-pick-script.ts). The `port`
//             ONOSOO sees is the proxy's.
//
// Status: starting → running once a request through the proxy is answered by the dev server; failed
// (with the last lines of its output, redacted and short) when it exits or 5 minutes pass; stopped.
// A run on the previewed branch that finishes moves the checkout to its new tip, so the dev server's
// own watcher reloads the page (and dependencies are installed again when the lock file changed).
// The daemon stops every preview when it stops. Imports node built-ins only; never `vscode`.

import { ChildProcess, spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

import { killProcess, SPAWN_DETACHED } from '../utils/process-kill';
import { injectPickScript, PICK_SCRIPT, PICK_SCRIPT_PATH } from './local-pick-script';
import type { ApprovedProject } from './onosoo-projects';
import type { BranchGit } from './remote-branch';
import { SAFE_GIT_FLAGS } from './remote-branch';

export const PREVIEW_READY_TIMEOUT_MS = 5 * 60_000;
export const PREVIEW_INSTALL_TIMEOUT_MS = 15 * 60_000;
export const MAX_LOCAL_PREVIEWS = 20;
export const MAX_PREVIEW_MESSAGE = 300;
export const DEFAULT_PREVIEW_COMMAND = 'npm run dev -- --port {port}';
/** HTML larger than this is passed through without the picker, rather than held in memory. */
const MAX_INJECT_BYTES = 16 * 1024 * 1024;
const OUTPUT_TAIL_CHARS = 4000;
/** The proxy's own "nothing answers yet" reply carries this header, so readiness can tell it apart. */
const UNREACHABLE_HEADER = 'x-moag-preview';
const LOCK_FILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'package.json'];

export type PreviewStatus = 'starting' | 'running' | 'stopped' | 'failed';

/** One entry of `capabilities.local_previews`. */
export interface LocalPreviewReport {
  project_id: string;
  branch: string;
  port: number;
  status: PreviewStatus;
  message: string;
  at: string;
}

// ─── Pure helpers ────────────────────────────────────────────────────────────

/** The dev server command for `port`: the project's own (every `{port}` replaced), else the default. */
export function previewCommand(project: Pick<ApprovedProject, 'preview'>, port: number): string {
  return (project.preview?.command ?? DEFAULT_PREVIEW_COMMAND).split('{port}').join(String(port));
}

/** The install command for a checkout, or null when there is nothing to install. */
export function installCommand(project: Pick<ApprovedProject, 'preview'>, has: (file: string) => boolean): string | null {
  if (project.preview?.install) { return project.preview.install; }
  if (has('package-lock.json') || has('npm-shrinkwrap.json')) { return 'npm ci'; }
  if (has('package.json')) { return 'npm install'; }
  return null;
}

/** What the last install was made from: the lock files' bytes and the command. Null: nothing to install. */
export function installFingerprint(dir: string, command: string | null): string | null {
  if (!command) { return null; }
  const h = createHash('sha256').update(command).update('\0');
  for (const f of LOCK_FILES) {
    try { h.update(f).update('\0').update(fs.readFileSync(path.join(dir, f))).update('\0'); } catch { /* absent */ }
  }
  return h.digest('hex');
}

/** A free TCP port on 127.0.0.1 (the OS picks; ≥ 1024 on every platform MOAG runs on). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** True when a Host header names this proxy on loopback (a DNS-rebound name is refused). */
export function isLoopbackHost(host: string | undefined, port: number): boolean {
  if (!host) { return false; }
  const h = host.toLowerCase();
  return h === `localhost:${port}` || h === `127.0.0.1:${port}` || h === `[::1]:${port}`;
}

/** A Content-Security-Policy without frame-ancestors: ONOSOO must be able to frame the page. */
export function withoutFrameAncestors(csp: string): string {
  return csp.split(';').map((d) => d.trim()).filter((d) => d && !/^frame-ancestors(\s|$)/i.test(d)).join('; ');
}

/** The last lines of a dev server's output, for a `failed` message: no colour codes, redacted, short. */
export function outputTail(output: string, scrub: (s: string) => string = (s) => s, max = MAX_PREVIEW_MESSAGE): string {
  // eslint-disable-next-line no-control-regex
  const clean = output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
  const lines = clean.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  let out = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    const next = out ? `${lines[i]} | ${out}` : lines[i];
    if (scrub(next).length > max) { break; }
    out = next;
  }
  const text = scrub(out || (lines.length > 0 ? lines[lines.length - 1] : ''));
  return text.length > max ? `…${text.slice(text.length - max + 1)}` : text;
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/**
 * Headers for the dev server: Host (and an Origin that was ours) rewritten to the dev server, so dev
 * servers that refuse unknown hosts accept it; no Accept-Encoding, so HTML comes back uncompressed.
 */
export function upstreamHeaders(incoming: http.IncomingHttpHeaders, publicPort: number, devPort: number, keepUpgrade: boolean): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(incoming)) {
    const key = k.toLowerCase();
    if (v === undefined) { continue; }
    if (HOP_BY_HOP.has(key) && !(keepUpgrade && (key === 'connection' || key === 'upgrade'))) { continue; }
    if (key === 'host' || key === 'accept-encoding') { continue; }
    out[key] = v;
  }
  out.host = `localhost:${devPort}`;
  const origin = typeof incoming.origin === 'string' ? incoming.origin.toLowerCase() : '';
  if (origin === `http://localhost:${publicPort}` || origin === `http://127.0.0.1:${publicPort}`) { out.origin = `http://localhost:${devPort}`; }
  return out;
}

// ─── The proxy ───────────────────────────────────────────────────────────────

export interface PreviewTarget { host: string; port: number }

/** Decompress a body by its Content-Encoding; null when the encoding is unknown. */
function decode(body: Buffer, encoding: string | undefined): Buffer | null {
  const e = (encoding ?? '').trim().toLowerCase();
  if (!e || e === 'identity') { return body; }
  try {
    if (e === 'gzip' || e === 'x-gzip') { return zlib.gunzipSync(body); }
    if (e === 'deflate') { return zlib.inflateSync(body); }
    if (e === 'br') { return zlib.brotliDecompressSync(body); }
  } catch { return null; }
  return null;
}

/**
 * MOAG's proxy in front of one dev server, bound to 127.0.0.1. `target()` is where the dev server is
 * (null while it is not up). Serves the picker at /__moag/pick.js.
 */
export function createPreviewProxy(target: () => PreviewTarget | null): http.Server {
  const server = http.createServer((req, res) => {
    const publicPort = (server.address() as net.AddressInfo | null)?.port ?? 0;
    if (!isLoopbackHost(req.headers.host, publicPort)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('Forbidden'); return; }
    const pathOnly = (req.url ?? '/').split('?')[0];
    if (pathOnly === PICK_SCRIPT_PATH) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : PICK_SCRIPT);
      return;
    }
    const t = target();
    const unreachable = (): void => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', [UNREACHABLE_HEADER]: 'unreachable' });
      res.end('<!doctype html><title>Starting</title><p style="font-family:sans-serif">The app is not answering yet. It may still be starting; this page will work once it does.</p>');
    };
    if (!t) { unreachable(); return; }
    const up = http.request({ host: t.host, port: t.port, method: req.method, path: req.url, headers: upstreamHeaders(req.headers, publicPort, t.port, false) }, (upRes) => {
      const headers: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (v === undefined || HOP_BY_HOP.has(k)) { continue; }
        headers[k] = v;
      }
      // ONOSOO frames the page: a dev server's own anti-framing headers would leave the tab blank.
      delete headers['x-frame-options'];
      for (const h of ['content-security-policy', 'content-security-policy-report-only']) {
        const v = headers[h];
        if (typeof v === 'string') { headers[h] = withoutFrameAncestors(v); }
      }
      const loc = headers.location;
      if (typeof loc === 'string') { headers.location = loc.replace(new RegExp(`^http://(localhost|127\\.0\\.0\\.1):${t.port}(?=/|$)`, 'i'), `http://localhost:${publicPort}`); }
      const type = String(upRes.headers['content-type'] ?? '').toLowerCase();
      const status = upRes.statusCode ?? 502;
      if (!type.startsWith('text/html') || req.method === 'HEAD' || status === 204 || status === 304) {
        res.writeHead(status, headers);
        upRes.pipe(res);
        return;
      }
      // HTML: hold it (bounded), decompress if the dev server compressed anyway, add the picker.
      const chunks: Buffer[] = [];
      let size = 0;
      let passthrough = false;
      upRes.on('data', (c: Buffer) => {
        if (passthrough) { res.write(c); return; }
        size += c.length;
        chunks.push(c);
        if (size > MAX_INJECT_BYTES) {
          passthrough = true;
          res.writeHead(status, headers);
          for (const b of chunks) { res.write(b); }
          chunks.length = 0;
        }
      });
      upRes.on('end', () => {
        if (passthrough) { res.end(); return; }
        const raw = Buffer.concat(chunks);
        const body = decode(raw, upRes.headers['content-encoding']);
        if (!body) { res.writeHead(status, headers); res.end(raw); return; }
        const out = Buffer.from(injectPickScript(body.toString('utf-8')), 'utf-8');
        delete headers['content-encoding'];
        delete headers.etag; // the body changed
        headers['content-length'] = String(out.length);
        res.writeHead(status, headers);
        res.end(out);
      });
      upRes.on('error', () => res.destroy());
    });
    up.on('error', unreachable);
    req.pipe(up);
  });
  // Upgraded sockets are no longer the HTTP server's: track them, so closing the proxy ends HMR too.
  const upgraded = new Set<net.Socket>();
  const closeHttp = server.closeAllConnections?.bind(server);
  server.closeAllConnections = (): void => {
    try { closeHttp?.(); } catch { /* older node */ }
    for (const s of upgraded) { s.destroy(); }
    upgraded.clear();
  };
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    const publicPort = (server.address() as net.AddressInfo | null)?.port ?? 0;
    const t = target();
    if (!isLoopbackHost(req.headers.host, publicPort) || !t) { socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); return; }
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    const upstream = net.connect(t.port, t.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(upstreamHeaders(req.headers, publicPort, t.port, true))) {
        for (const value of Array.isArray(v) ? v : [v]) { lines.push(`${k}: ${String(value)}`); }
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) { upstream.write(head); }
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = (): void => { upstream.destroy(); socket.destroy(); };
    upstream.on('error', close);
    socket.on('error', close);
    socket.on('close', () => upstream.destroy());
  });
  return server;
}

/** Can a TCP connection be made to host:port? Never rejects. */
function canConnect(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v: boolean): void => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** Does a request through the proxy reach the dev server (any answer but the proxy's own 502)? */
function proxyAnswers(publicPort: number, timeoutMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: publicPort, path: '/', method: 'GET', headers: { host: `localhost:${publicPort}`, accept: 'text/html' }, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.headers[UNREACHABLE_HEADER] === undefined);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

// ─── The manager ─────────────────────────────────────────────────────────────

export interface PreviewManagerOptions {
  /** <stateDir>/previews: one worktree per project, plus what each was last installed from. */
  root: string;
  /** git, cwd = the given folder (the project, or the preview checkout). */
  git: BranchGit;
  /** Start a shell command (the install, the dev server). */
  spawnShell?(command: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess;
  /** Kill a started command and its tree. */
  kill?(proc: ChildProcess): void;
  env?: NodeJS.ProcessEnv;
  /** Scrub secrets out of output before it is reported. */
  redact?(projectPath: string, text: string): string;
  /** Called whenever a report changes (so the capabilities go out soon). */
  onChange?(): void;
  now?: () => Date;
  readyTimeoutMs?: number;
  installTimeoutMs?: number;
  pollMs?: number;
}

interface Entry {
  projectId: string;
  project: ApprovedProject;
  branch: string;
  status: PreviewStatus;
  message: string;
  at: string;
  dir: string;
  server: http.Server | null;
  publicPort: number;
  devPort: number;
  target: PreviewTarget | null;
  tip: string | null;
  proc: ChildProcess | null;
  output: string;
  /** Bumped by every restart or stop, so a stale readiness wait gives up. */
  gen: number;
  /** Operations on one project run one after another. */
  chain: Promise<unknown>;
  /** The start in progress, so a repeated preview-start for the same branch waits for it. */
  pending: Promise<LocalPreviewReport> | null;
}

const realSpawnShell = (command: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess =>
  spawn(command, { cwd, env, shell: true, detached: SPAWN_DETACHED, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

/** The dev server's environment: the daemon's, minus anything of MOAG's or ONOSOO's (the device key). */
export function previewEnv(env: NodeJS.ProcessEnv, port: number): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const name = k.toUpperCase();
    if (v === undefined || name.startsWith('MOAG_') || name.startsWith('ONOSOO')) { continue; }
    out[k] = v;
  }
  out.PORT = String(port);
  out.BROWSER = 'none';
  return out;
}

export class PreviewManager {
  private readonly o: PreviewManagerOptions;
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => Date;
  private closed = false;

  constructor(opts: PreviewManagerOptions) {
    this.o = opts;
    this.now = opts.now ?? ((): Date => new Date());
  }

  /** What `capabilities.local_previews` carries (≤ 20, newest first). */
  reports(): LocalPreviewReport[] {
    return [...this.entries.values()]
      .filter((e) => e.publicPort >= 1024 && e.publicPort <= 65535)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, MAX_LOCAL_PREVIEWS)
      .map((e) => ({ project_id: e.projectId, branch: e.branch, port: e.publicPort, status: e.status, message: e.message.slice(0, MAX_PREVIEW_MESSAGE), at: e.at }));
  }

  /** The preview of a project, if one is starting or running. */
  active(projectId: string): { branch: string; status: PreviewStatus } | null {
    const e = this.entries.get(projectId);
    return e && (e.status === 'starting' || e.status === 'running') ? { branch: e.branch, status: e.status } : null;
  }

  private set(e: Entry, status: PreviewStatus, message = ''): void {
    e.status = status;
    e.message = message.slice(0, MAX_PREVIEW_MESSAGE);
    e.at = this.now().toISOString();
    try { this.o.onChange?.(); } catch { /* never disturbs a preview */ }
  }

  private queue<T>(e: Entry, work: () => Promise<T>): Promise<T> {
    const next = e.chain.then(work, work);
    e.chain = next.catch(() => undefined);
    return next;
  }

  private scrub(e: Entry, text: string): string {
    let t = text;
    try { if (this.o.redact) { t = this.o.redact(e.project.path, t); } } catch { /* keep the unredacted-but-scrubbed text short */ }
    for (const p of [e.dir, e.project.path, os.homedir()]) {
      if (p && p.length > 2) { t = t.split(p).join(p === os.homedir() ? '~' : p === e.dir ? '<preview>' : '<project>'); }
    }
    return t;
  }

  private async git(cwd: string, args: string[]): Promise<string | null> {
    const out = await this.o.git([...SAFE_GIT_FLAGS, ...args], cwd);
    return out === null ? null : out.toString('utf-8').trim();
  }

  /**
   * Start (or move) the preview of `project` on `branch`. Resolves once it is running or has failed,
   * with the report. A preview already starting or running on that branch is left as it is.
   */
  start(project: ApprovedProject, branch: string): Promise<LocalPreviewReport> {
    if (this.closed) { return Promise.resolve(this.fakeReport(project.id, branch, 'failed', 'MOAG is shutting down.')); }
    let e = this.entries.get(project.id);
    if (!e) {
      e = {
        projectId: project.id, project, branch, status: 'starting', message: '', at: this.now().toISOString(),
        dir: path.join(this.o.root, project.id), server: null, publicPort: 0, devPort: 0, target: null, tip: null, proc: null, output: '', gen: 0, chain: Promise.resolve(), pending: null,
      };
      this.entries.set(project.id, e);
    }
    const entry = e;
    const live = entry.branch === branch && (entry.status === 'starting' || entry.status === 'running');
    if (live && entry.pending) { return entry.pending; }
    if (live && entry.status === 'running' && entry.proc) { return Promise.resolve(this.report(entry)); }
    // Whatever this project's preview was doing gives way now, not after it finishes waiting.
    const gen = ++entry.gen;
    this.killDev(entry);
    entry.branch = branch;
    entry.project = project;
    this.set(entry, 'starting', 'Preparing the preview.');
    const pending = this.queue(entry, async () => {
      if (gen !== entry.gen) { return this.report(entry); }
      try {
        if (!entry.server) { await this.listen(entry); }
        const tip = await this.git(project.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
        if (!tip) { this.set(entry, 'failed', `The branch ${branch} does not exist in the project on this PC.`); return this.report(entry); }
        const moved = await this.checkout(entry, tip);
        if (moved) { this.set(entry, 'failed', moved); return this.report(entry); }
        const installed = await this.installIfNeeded(entry, gen);
        if (installed) { this.set(entry, 'failed', installed); return this.report(entry); }
        if (gen !== entry.gen) { return this.report(entry); }
        await this.serve(entry, gen);
      } catch (err) {
        this.set(entry, 'failed', `The preview could not start: ${err instanceof Error ? err.message : String(err)}`);
      }
      return this.report(entry);
    });
    entry.pending = pending;
    void pending.finally(() => { if (entry.pending === pending) { entry.pending = null; } }).catch(() => undefined);
    return pending;
  }

  private fakeReport(projectId: string, branch: string, status: PreviewStatus, message: string): LocalPreviewReport {
    return { project_id: projectId, branch, port: 0, status, message, at: this.now().toISOString() };
  }

  private report(e: Entry): LocalPreviewReport {
    return { project_id: e.projectId, branch: e.branch, port: e.publicPort, status: e.status, message: e.message, at: e.at };
  }

  private listen(e: Entry): Promise<void> {
    const server = createPreviewProxy(() => e.target);
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        e.server = server;
        e.publicPort = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
  }

  /** Put the preview checkout at `tip`. Null on success, else why not. */
  private async checkout(e: Entry, tip: string): Promise<string | null> {
    const hasCheckout = fs.existsSync(path.join(e.dir, '.git'));
    if (!hasCheckout) {
      fs.mkdirSync(this.o.root, { recursive: true });
      // A folder left by a deleted checkout would make `worktree add` fail; the project forgets it too.
      try { fs.rmSync(e.dir, { recursive: true, force: true }); } catch { /* add reports it */ }
      await this.git(e.project.path, ['worktree', 'prune']);
      const added = await this.git(e.project.path, ['worktree', 'add', '--detach', e.dir, tip]);
      if (added === null) { return 'MOAG could not make its preview copy of the project (git worktree add failed).'; }
    } else if ((await this.git(e.dir, ['checkout', '--force', '--detach', tip])) === null) {
      return 'MOAG could not move its preview copy to the branch\'s latest version (git checkout failed).';
    }
    e.tip = tip;
    return null;
  }

  private fingerprintFile(e: Entry): string {
    return path.join(this.o.root, `${e.projectId}.install`);
  }

  /** Install dependencies when what they are made from changed. Null when fine, else why not. */
  private async installIfNeeded(e: Entry, gen: number): Promise<string | null> {
    const cmd = installCommand(e.project, (f) => fs.existsSync(path.join(e.dir, f)));
    const fp = installFingerprint(e.dir, cmd);
    if (!cmd || !fp) { return null; }
    let last = '';
    try { last = fs.readFileSync(this.fingerprintFile(e), 'utf-8').trim(); } catch { /* never installed */ }
    const needsModules = !e.project.preview?.install && !fs.existsSync(path.join(e.dir, 'node_modules'));
    if (last === fp && !needsModules) { return null; }
    this.set(e, 'starting', 'Installing dependencies.');
    try { fs.rmSync(this.fingerprintFile(e), { force: true }); } catch { /* rewritten below */ }
    const out = await this.runToEnd(e, cmd, gen);
    if (out.cancelled) { return null; }
    if (out.code !== 0) { return `Installing dependencies failed (${cmd}): ${outputTail(out.output, (s) => this.scrub(e, s), MAX_PREVIEW_MESSAGE - 60)}`; }
    try { fs.writeFileSync(this.fingerprintFile(e), fp); } catch { /* installs again next time */ }
    return null;
  }

  private runToEnd(e: Entry, cmd: string, gen: number): Promise<{ code: number | null; output: string; cancelled: boolean }> {
    return new Promise((resolve) => {
      let output = '';
      const keep = (c: Buffer): void => { output = (output + c.toString('utf-8')).slice(-OUTPUT_TAIL_CHARS); };
      let proc: ChildProcess;
      try { proc = (this.o.spawnShell ?? realSpawnShell)(cmd, e.dir, previewEnv(this.o.env ?? process.env, e.devPort || 0)); } catch (err) {
        resolve({ code: -1, output: err instanceof Error ? err.message : String(err), cancelled: false });
        return;
      }
      e.proc = proc;
      const timer = setTimeout(() => { this.kill(proc); output += '\n(timed out)'; }, this.o.installTimeoutMs ?? PREVIEW_INSTALL_TIMEOUT_MS);
      timer.unref?.();
      proc.stdout?.on('data', keep);
      proc.stderr?.on('data', keep);
      proc.on('error', (err) => { output += `\n${err.message}`; });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (e.proc === proc) { e.proc = null; }
        resolve({ code, output, cancelled: gen !== e.gen });
      });
    });
  }

  private kill(proc: ChildProcess): void {
    try { (this.o.kill ?? killProcess)(proc); } catch { /* already gone */ }
  }

  private killDev(e: Entry): void {
    const p = e.proc;
    e.proc = null;
    e.target = null;
    if (p) { this.kill(p); }
  }

  /** Start the dev server and wait until it answers through the proxy (or fails, or is replaced). */
  private async serve(e: Entry, gen: number): Promise<void> {
    e.devPort = await freePort();
    const cmd = previewCommand(e.project, e.devPort);
    e.output = '';
    this.set(e, 'starting', 'Starting the dev server.');
    let proc: ChildProcess;
    try { proc = (this.o.spawnShell ?? realSpawnShell)(cmd, e.dir, previewEnv(this.o.env ?? process.env, e.devPort)); } catch (err) {
      this.set(e, 'failed', `The dev server could not be started: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    e.proc = proc;
    let exited = false;
    const keep = (c: Buffer): void => { e.output = (e.output + c.toString('utf-8')).slice(-OUTPUT_TAIL_CHARS); };
    proc.stdout?.on('data', keep);
    proc.stderr?.on('data', keep);
    proc.on('error', (err) => { keep(Buffer.from(`\n${err.message}`)); });
    proc.on('close', (code) => {
      exited = true;
      if (e.proc !== proc) { return; }
      e.proc = null;
      e.target = null;
      if (gen === e.gen && (e.status === 'running' || e.status === 'starting')) {
        this.set(e, 'failed', `The dev server stopped${code !== null ? ` (exit ${code})` : ''}: ${outputTail(e.output, (s) => this.scrub(e, s), MAX_PREVIEW_MESSAGE - 40)}`);
      }
    });
    const deadline = Date.now() + (this.o.readyTimeoutMs ?? PREVIEW_READY_TIMEOUT_MS);
    const pollMs = this.o.pollMs ?? 1000;
    while (!exited && gen === e.gen && !this.closed) {
      // Many dev servers bind `localhost`, which is ::1 only on some systems: find where it listens.
      if (!e.target) {
        for (const host of ['127.0.0.1', '::1']) {
          if (await canConnect(host, e.devPort)) { e.target = { host, port: e.devPort }; break; }
        }
      }
      if (e.target && await proxyAnswers(e.publicPort)) {
        if (gen === e.gen && !exited) { this.set(e, 'running'); }
        return;
      }
      if (Date.now() > deadline) {
        this.set(e, 'failed', `The dev server did not answer within ${Math.round((this.o.readyTimeoutMs ?? PREVIEW_READY_TIMEOUT_MS) / 60_000) || 1} minutes: ${outputTail(e.output, (s) => this.scrub(e, s), MAX_PREVIEW_MESSAGE - 60)}`);
        this.killDev(e);
        return;
      }
      await new Promise((r) => { const t = setTimeout(r, pollMs); t.unref?.(); });
    }
  }

  /**
   * A run on `branch` of `project` finished and its branch was imported (or the branch was restored):
   * when a preview runs on it, move the checkout to the new tip. Dependencies are installed again
   * (and the dev server restarted) only when the lock file changed; otherwise the dev server's own
   * watcher picks the files up. Never rejects.
   */
  branchUpdated(project: ApprovedProject, branch: string): Promise<void> {
    const e = this.entries.get(project.id);
    if (!e || e.branch !== branch || (e.status !== 'running' && e.status !== 'starting') || this.closed) { return Promise.resolve(); }
    return this.queue(e, async () => {
      if (e.branch !== branch || (e.status !== 'running' && e.status !== 'starting')) { return; }
      const tip = await this.git(project.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
      if (!tip || tip === e.tip) { return; }
      const before = installFingerprint(e.dir, installCommand(e.project, (f) => fs.existsSync(path.join(e.dir, f))));
      const moved = await this.checkout(e, tip);
      if (moved) { this.killDev(e); ++e.gen; this.set(e, 'failed', moved); return; }
      const after = installFingerprint(e.dir, installCommand(e.project, (f) => fs.existsSync(path.join(e.dir, f))));
      if (before === after && e.proc) { this.set(e, e.status); return; }
      this.killDev(e);
      const gen = ++e.gen;
      this.set(e, 'starting', 'Dependencies changed; installing them again.');
      const failed = await this.installIfNeeded(e, gen);
      if (failed) { this.set(e, 'failed', failed); return; }
      if (gen === e.gen) { await this.serve(e, gen); }
    }).catch(() => undefined);
  }

  /** Stop a project's preview. False when there was none running. */
  stop(projectId: string): Promise<boolean> {
    const e = this.entries.get(projectId);
    if (!e) { return Promise.resolve(false); }
    const was = e.status === 'running' || e.status === 'starting';
    // Bumped now (not in the queue), so a start that is still waiting for its dev server gives up.
    e.gen++;
    this.killDev(e);
    return this.queue(e, async () => {
      this.killDev(e);
      await this.closeServer(e);
      this.set(e, 'stopped');
      return was;
    });
  }

  private closeServer(e: Entry): Promise<void> {
    const s = e.server;
    e.server = null;
    if (!s) { return Promise.resolve(); }
    return new Promise((resolve) => {
      try { (s as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.(); } catch { /* older node */ }
      s.close(() => resolve());
      setTimeout(resolve, 2000).unref?.();
    });
  }

  /** Stop every preview (the daemon is stopping). Never rejects. */
  async stopAll(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id).catch(() => false)));
  }
}
