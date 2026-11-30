// ─── Start-run attachments (protocol v1.3) ───

import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import {
  ATTACHMENT_PATH_PREFIX, attachmentFileName, attachmentGoalNote, attachmentsDir, AttachmentGet, checkAttachmentUrl, downloadAttachment, fetchRunAttachments,
  looksLike, MAX_ATTACHMENT_BYTES, parseAttachments, removeRunAttachments, sweepAttachments,
} from '../../../headless/remote-attachments';
import { validatePayload } from '../../../headless/remote-commands';

const PAIRED = 'https://abc.supabase.co';
const URL_OK = `${PAIRED}${ATTACHMENT_PATH_PREFIX}ws-1/0f9c.png?token=t`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moag-att-')));
}

/** A fake GET serving `body` with `type`, in chunks. */
function serve(body: Buffer, type = 'image/png', status = 200, headers: Record<string, string> = {}): AttachmentGet & { urls: string[] } {
  const urls: string[] = [];
  const get = (async (url: string) => {
    urls.push(url);
    const s = new PassThrough();
    setImmediate(() => {
      for (let i = 0; i < body.length; i += 64 * 1024) { s.write(body.subarray(i, i + 64 * 1024)); }
      s.end();
    });
    return { status, headers: { 'content-type': type, ...headers }, body: s };
  }) as unknown as AttachmentGet & { urls: string[] };
  get.urls = urls;
  return get;
}

describe('attachments — payload shape', () => {
  it('accepts up to 5 images of the four types and passes them through validatePayload', () => {
    const v = validatePayload('start-run', { project_id: 'web', goal: 'Fix it', attachments: [{ name: 'error.png', mime: 'image/png', bytes: 48213, url: URL_OK }] });
    assert.equal(v.ok, true);
    assert.deepEqual(v.ok && v.value.kind === 'start-run' ? v.value.payload.attachments : null, [{ name: 'error.png', mime: 'image/png', bytes: 48213, url: URL_OK }]);
  });

  it('refuses more than 5, another type, an over-5-MB declared size and a missing address', () => {
    const one = { name: 'a.png', mime: 'image/png', url: URL_OK };
    assert.match((parseAttachments(Array(6).fill(one)) as { message: string }).message, /at most 5/);
    assert.match((parseAttachments([{ ...one, mime: 'image/svg+xml' }]) as { message: string }).message, /png, jpeg, webp and gif/);
    assert.match((parseAttachments([{ ...one, bytes: MAX_ATTACHMENT_BYTES + 1 }]) as { message: string }).message, /5 MB/);
    assert.match((parseAttachments([{ ...one, url: '' }]) as { message: string }).message, /no address/);
    assert.equal(parseAttachments('nope').ok, false);
    const v = validatePayload('start-run', { project_id: 'web', goal: 'x', attachments: [{ ...one, mime: 'text/html' }] });
    assert.equal(v.ok, false);
  });
});

describe('attachments — URL rule', () => {
  it('allows only the paired origin, the bucket\'s signed path and no credentials', () => {
    assert.equal(checkAttachmentUrl(URL_OK, PAIRED), null);
    assert.equal(checkAttachmentUrl(URL_OK, `${PAIRED}/`), null, 'a trailing slash on the paired URL changes nothing');
    assert.match(checkAttachmentUrl(URL_OK.replace('abc.', 'evil.'), PAIRED)!, /paired with/);
    assert.match(checkAttachmentUrl(URL_OK.replace('https:', 'http:'), PAIRED)!, /paired with/, 'another scheme is another origin');
    assert.match(checkAttachmentUrl(`${PAIRED}:8443${ATTACHMENT_PATH_PREFIX}x.png`, PAIRED)!, /paired with/, 'another port is another origin');
    assert.match(checkAttachmentUrl(`${PAIRED}/storage/v1/object/sign/other-bucket/x.png`, PAIRED)!, /build attachments/);
    assert.match(checkAttachmentUrl(`${PAIRED}/storage/v1/object/public/build-attachments/x.png`, PAIRED)!, /build attachments/);
    assert.match(checkAttachmentUrl(`${PAIRED}${ATTACHMENT_PATH_PREFIX}../../../auth/v1/user`, PAIRED)!, /build attachments/, 'a traversal is normalised away first');
    assert.match(checkAttachmentUrl(`${PAIRED}${ATTACHMENT_PATH_PREFIX}%2e%2e/x`, PAIRED)!, /build attachments/);
    assert.match(checkAttachmentUrl(URL_OK.replace('https://', 'https://u:p@'), PAIRED)!, /login/);
    assert.match(checkAttachmentUrl('not a url', PAIRED)!, /cannot read/);
    assert.match(checkAttachmentUrl(`file:///etc/passwd`, PAIRED)!, /http/);
    // A local Supabase (http on loopback) pairs fine when that is what the machine is paired with.
    assert.equal(checkAttachmentUrl(`http://127.0.0.1:54321${ATTACHMENT_PATH_PREFIX}a.png`, 'http://127.0.0.1:54321'), null);
  });

  it('names files itself: index, cleaned stem, the type\'s extension', () => {
    assert.equal(attachmentFileName('error.png', 'image/png', 0), '1-error.png');
    assert.equal(attachmentFileName('../../etc/passwd', 'image/jpeg', 1), '2-passwd.jpg');
    assert.equal(attachmentFileName('C:\\Users\\me\\shot one.exe', 'image/gif', 2), '3-shot_one.gif');
    assert.equal(attachmentFileName('...', 'image/webp', 4), '5-image.webp');
    assert.equal(attachmentFileName('a'.repeat(300), 'image/png', 0).length <= 70, true);
  });

  it('checks the first bytes against the type', () => {
    assert.equal(looksLike('image/png', PNG), true);
    assert.equal(looksLike('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])), true);
    assert.equal(looksLike('image/gif', Buffer.from('GIF89a....')), true);
    assert.equal(looksLike('image/webp', Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), true);
    assert.equal(looksLike('image/png', Buffer.from('<html>')), false);
  });
});

describe('attachments — download', () => {
  it('saves an image that passes every check', async () => {
    const dir = tmp();
    const file = path.join(dir, '1-a.png');
    assert.equal(await downloadAttachment({ name: 'a.png', mime: 'image/png', url: URL_OK }, file, serve(PNG)), null);
    assert.deepEqual(fs.readFileSync(file), PNG);
  });

  it('enforces 5 MB while streaming, even when no Content-Length says so', async () => {
    const dir = tmp();
    const file = path.join(dir, 'big.png');
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_ATTACHMENT_BYTES)]);
    assert.match((await downloadAttachment({ name: 'a.png', mime: 'image/png', url: URL_OK }, file, serve(big)))!, /larger than 5 MB/);
    assert.equal(fs.existsSync(file), false);
    // A declared length over the cap is refused before reading.
    assert.match((await downloadAttachment({ name: 'a.png', mime: 'image/png', url: URL_OK }, file, serve(PNG, 'image/png', 200, { 'content-length': String(MAX_ATTACHMENT_BYTES + 1) })))!, /larger than 5 MB/);
  });

  it('refuses another served type, a body that is not that image, and an expired link', async () => {
    const dir = tmp();
    const f = path.join(dir, 'x.png');
    assert.match((await downloadAttachment({ name: 'a', mime: 'image/png', url: URL_OK }, f, serve(PNG, 'text/html')))!, /not a png/);
    assert.match((await downloadAttachment({ name: 'a', mime: 'image/png', url: URL_OK }, f, serve(Buffer.from('<svg/>'), 'image/png')))!, /not the kind of image/);
    assert.match((await downloadAttachment({ name: 'a', mime: 'image/png', url: URL_OK }, f, serve(PNG, 'image/png', 400)))!, /expired/);
    assert.match((await downloadAttachment({ name: 'a', mime: 'image/png', url: URL_OK }, f, async () => { throw new Error('ECONNRESET'); }))!, /ECONNRESET/);
    assert.equal(fs.existsSync(f), false);
  });

  it('a run\'s images go to <root>/.moag-remote/attachments/<runId>/; one failure removes them all', async () => {
    const root = tmp();
    const get = serve(PNG);
    const ok = await fetchRunAttachments('run-1', [
      { name: 'one.png', mime: 'image/png', url: URL_OK }, { name: 'two.png', mime: 'image/png', url: URL_OK },
    ], { root, pairedUrl: PAIRED, get });
    assert.equal(ok.ok, true);
    if (!ok.ok) { return; }
    assert.equal(ok.dir, path.join(root, '.moag-remote', 'attachments', 'run-1'));
    assert.deepEqual(ok.files.map((f) => path.basename(f)), ['1-one.png', '2-two.png']);
    for (const f of ok.files) { assert.equal(path.isAbsolute(f), true); assert.equal(fs.existsSync(f), true); }

    // An origin refusal fetches nothing at all.
    const none = serve(PNG);
    const bad = await fetchRunAttachments('run-2', [{ name: 'a', mime: 'image/png', url: URL_OK }, { name: 'b', mime: 'image/png', url: 'https://evil.example/x.png' }], { root, pairedUrl: PAIRED, get: none });
    assert.equal(bad.ok, false);
    assert.equal(none.urls.length, 0);

    // A download failure halfway removes what was saved.
    let n = 0;
    const flaky: AttachmentGet = async (url) => (++n === 2 ? serve(Buffer.from('nope'), 'text/plain')(url) : serve(PNG)(url));
    const half = await fetchRunAttachments('run-3', [{ name: 'a', mime: 'image/png', url: URL_OK }, { name: 'b', mime: 'image/png', url: URL_OK }], { root, pairedUrl: PAIRED, get: flaky });
    assert.equal(half.ok, false);
    assert.equal(fs.existsSync(attachmentsDir(root, 'run-3')), false);

    removeRunAttachments(root, 'run-1');
    assert.equal(fs.existsSync(ok.dir), false);
  });

  it('the real GET streams from an http server and keeps the size cap', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.write(PNG);
      // Keeps sending past the cap, with no Content-Length.
      const timer = setInterval(() => { if (!res.write(Buffer.alloc(256 * 1024))) { /* back-pressure */ } }, 1);
      res.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const root = tmp();
      const paired = `http://127.0.0.1:${port}`;
      const out = await fetchRunAttachments('run-9', [{ name: 'a', mime: 'image/png', url: `${paired}${ATTACHMENT_PATH_PREFIX}w/a.png` }], { root, pairedUrl: paired, maxBytes: 1024 * 1024 });
      assert.equal(out.ok, false);
      assert.match((out as { reason: string }).reason, /larger than 5 MB/);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('sweep removes every run\'s folder; the goal note lists absolute paths and says to look at them', () => {
    const root = tmp();
    for (const id of ['a', 'b']) { fs.mkdirSync(attachmentsDir(root, id), { recursive: true }); }
    sweepAttachments(root, new Set(['b']));
    assert.equal(fs.existsSync(attachmentsDir(root, 'a')), false);
    assert.equal(fs.existsSync(attachmentsDir(root, 'b')), true);
    const note = attachmentGoalNote(['/x/1-a.png', '/x/2-b.png']);
    assert.match(note, /2 images/);
    assert.match(note, /look at them/);
    assert.ok(note.includes('/x/1-a.png, /x/2-b.png'));
    assert.equal(attachmentGoalNote([]), '');
  });
});
