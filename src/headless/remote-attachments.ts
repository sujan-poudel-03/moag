// ─── Remote runs: images attached to a start-run (protocol v1.3, feature `attachments`) ───
//
// A person can attach up to 5 screenshots to a message in ONOSOO. ONOSOO keeps them in its private
// `build-attachments` bucket and puts a signed URL (valid for an hour) for each in the start-run
// payload. The daemon downloads them BEFORE the run is launched, so a run never starts without the
// picture it was asked about: one fetch that fails rejects the whole command, with the reason.
//
// The rules, each a refusal when broken:
//   - the URL's origin is exactly the ONOSOO URL this machine is paired with (a payload can never
//     make the daemon fetch from anywhere else), its path starts with
//     /storage/v1/object/sign/build-attachments/, and it carries no user name or password;
//   - at most 5 images; each at most 5 MB, enforced while streaming (a lying Content-Length or a
//     server that keeps sending changes nothing); no redirects are followed;
//   - the served type is png, jpeg, webp or gif AND the first bytes say so too;
//   - the file name is ours: an index, a cleaned stem and the extension of the type.
//
// Files land in <localRoot>/.moag-remote/attachments/<runId>/: outside the project and outside the
// run's worktree, so an image can never be committed. The folder is removed when the run ends.
// Imports node built-ins only; never `vscode`.

import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';

export const MAX_ATTACHMENTS = 5;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const ATTACHMENT_PATH_PREFIX = '/storage/v1/object/sign/build-attachments/';
/** The folder (under the local runner dir) that holds each run's attachments. */
export const ATTACHMENTS_DIR = path.join('.moag-remote', 'attachments');
const FETCH_TIMEOUT_MS = 60_000;
const MAX_URL_CHARS = 4096;

export const ATTACHMENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
});

/** One attachment as the payload names it. Nothing here has been fetched or trusted yet. */
export interface AttachmentRef {
  name: string;
  mime: string;
  bytes?: number;
  url: string;
}

/** Shape-check `attachments` (no network, no origin check: that needs the paired URL). */
export function parseAttachments(raw: unknown): { ok: true; list: AttachmentRef[] } | { ok: false; message: string } {
  if (!Array.isArray(raw)) { return { ok: false, message: 'The run\'s attachments must be a list.' }; }
  if (raw.length > MAX_ATTACHMENTS) { return { ok: false, message: `A run can carry at most ${MAX_ATTACHMENTS} images; this one has ${raw.length}.` }; }
  const list: AttachmentRef[] = [];
  for (const a of raw) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) { return { ok: false, message: 'One of the run\'s attachments is not readable.' }; }
    const o = a as Record<string, unknown>;
    if (typeof o.url !== 'string' || o.url.length === 0 || o.url.length > MAX_URL_CHARS) { return { ok: false, message: 'One of the run\'s attachments has no address.' }; }
    const mime = typeof o.mime === 'string' ? o.mime.toLowerCase() : '';
    if (!ATTACHMENT_TYPES[mime]) { return { ok: false, message: 'Only png, jpeg, webp and gif images can be attached to a run.' }; }
    if (o.bytes !== undefined && o.bytes !== null && (typeof o.bytes !== 'number' || !Number.isFinite(o.bytes) || o.bytes < 0)) {
      return { ok: false, message: 'One of the run\'s attachments has an invalid size.' };
    }
    if (typeof o.bytes === 'number' && o.bytes > MAX_ATTACHMENT_BYTES) { return { ok: false, message: 'An attached image is larger than 5 MB.' }; }
    list.push({ name: typeof o.name === 'string' ? o.name.slice(0, 200) : 'image', mime, url: o.url, ...(typeof o.bytes === 'number' ? { bytes: o.bytes } : {}) });
  }
  return { ok: true, list };
}

/**
 * Null when `url` may be fetched: same origin as the paired ONOSOO URL, under the bucket's signed
 * path, no credentials. Otherwise the refusal, in words.
 */
export function checkAttachmentUrl(url: string, pairedUrl: string): string | null {
  let u: URL;
  let base: URL;
  try { u = new URL(url); base = new URL(pairedUrl); } catch { return 'An attached image has an address MOAG cannot read.'; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') { return 'An attached image is not on an http address.'; }
  if (u.origin !== base.origin) { return 'An attached image is not stored on the ONOSOO this PC is paired with, so it was not downloaded.'; }
  if (u.username || u.password) { return 'An attached image address carries a login, so it was not downloaded.'; }
  // The parsed path is already normalised (`..` folded away), so a traversal cannot hide behind the prefix.
  if (!u.pathname.startsWith(ATTACHMENT_PATH_PREFIX) || /%2e|%2f|%5c/i.test(u.pathname)) {
    return 'An attached image is not in ONOSOO\'s build attachments, so it was not downloaded.';
  }
  return null;
}

/** `<index>-<clean stem>.<ext of the type>`: no path, no odd characters, never the sender's extension. */
export function attachmentFileName(name: string, mime: string, index: number): string {
  const base = String(name).split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 60) || 'image';
  return `${index + 1}-${stem}.${ATTACHMENT_TYPES[mime] ?? 'img'}`;
}

/** True when the first bytes are an image of `mime`. */
export function looksLike(mime: string, head: Buffer): boolean {
  switch (mime) {
    case 'image/png': return head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg': return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'image/gif': return head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'));
    case 'image/webp': return head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
    default: return false;
  }
}

/** The response, as far as a download needs it. */
export interface AttachmentResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: NodeJS.ReadableStream & { destroy?(): void };
}
export type AttachmentGet = (url: string) => Promise<AttachmentResponse>;

/** The real GET: no redirects followed, no cookies, bounded in time. */
export const realAttachmentGet: AttachmentGet = (url) => new Promise((resolve, reject) => {
  const mod = url.startsWith('https:') ? https : http;
  const req = mod.get(url, { headers: { 'User-Agent': 'moag', Accept: 'image/*' }, timeout: FETCH_TIMEOUT_MS }, (res) => {
    resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res });
  });
  req.on('timeout', () => { req.destroy(new Error('the download did not finish in time')); });
  req.on('error', reject);
});

/**
 * Download one image to `file`, enforcing type and size while it streams. Never throws; a failure
 * leaves no file behind.
 */
export async function downloadAttachment(ref: AttachmentRef, file: string, get: AttachmentGet, maxBytes = MAX_ATTACHMENT_BYTES): Promise<string | null> {
  let res: AttachmentResponse;
  try { res = await get(ref.url); } catch (err) {
    return `An attached image could not be downloaded: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
  }
  const drop = (): void => { try { res.body.destroy?.(); } catch { /* gone */ } };
  if (res.status !== 200) { drop(); return res.status === 400 || res.status === 403 || res.status === 404
    ? 'An attached image is no longer available (its link may have expired). Send the message again.'
    : `An attached image could not be downloaded (HTTP ${res.status}).`; }
  const type = String(Array.isArray(res.headers['content-type']) ? res.headers['content-type'][0] : res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!ATTACHMENT_TYPES[type]) { drop(); return 'An attached image is not a png, jpeg, webp or gif, so it was not used.'; }
  const declared = Number(res.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) { drop(); return 'An attached image is larger than 5 MB.'; }
  return new Promise<string | null>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (reason: string | null): void => {
      if (done) { return; }
      done = true;
      if (reason) { drop(); resolve(reason); return; }
      const data = Buffer.concat(chunks);
      if (!looksLike(type, data.subarray(0, 16))) { resolve('An attached image is not the kind of image it says it is, so it was not used.'); return; }
      try { fs.writeFileSync(file, data, { mode: 0o600 }); resolve(null); } catch (err) {
        resolve(`An attached image could not be saved on this PC: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
      }
    };
    res.body.on('data', (c: Buffer | string) => {
      const b = typeof c === 'string' ? Buffer.from(c) : c;
      size += b.length;
      if (size > maxBytes) { finish('An attached image is larger than 5 MB.'); return; }
      chunks.push(b);
    });
    res.body.on('error', (err: Error) => finish(`An attached image could not be downloaded: ${err.message}`.slice(0, 300)));
    res.body.on('end', () => finish(null));
  });
}

export interface FetchedAttachments { ok: true; dir: string; files: string[] }

/**
 * Check and download every attachment of run `runId` into `<root>/.moag-remote/attachments/<runId>/`.
 * The first failure removes the folder and is returned as the reason.
 */
export async function fetchRunAttachments(
  runId: string, list: readonly AttachmentRef[], opts: { root: string; pairedUrl: string; get?: AttachmentGet; maxBytes?: number },
): Promise<FetchedAttachments | { ok: false; reason: string }> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) { return { ok: false, reason: 'The run has no usable id.' }; }
  if (list.length > MAX_ATTACHMENTS) { return { ok: false, reason: `A run can carry at most ${MAX_ATTACHMENTS} images.` }; }
  for (const a of list) {
    const refusal = checkAttachmentUrl(a.url, opts.pairedUrl);
    if (refusal) { return { ok: false, reason: refusal }; }
  }
  const dir = attachmentsDir(opts.root, runId);
  try { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (err) {
    return { ok: false, reason: `The attached images could not be saved on this PC: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) };
  }
  const files: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const file = path.join(dir, attachmentFileName(list[i].name, list[i].mime, i));
    const reason = await downloadAttachment(list[i], file, opts.get ?? realAttachmentGet, opts.maxBytes);
    if (reason) { removeRunAttachments(opts.root, runId); return { ok: false, reason }; }
    files.push(file);
  }
  return { ok: true, dir, files };
}

export function attachmentsDir(root: string, runId: string): string {
  return path.join(root, ATTACHMENTS_DIR, runId);
}

/** Remove a run's attachments. Never throws. */
export function removeRunAttachments(root: string, runId: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(runId)) { return; }
  try { fs.rmSync(attachmentsDir(root, runId), { recursive: true, force: true }); } catch { /* best effort */ }
}

/** Remove every run's attachments except those of `keep` (boot: whatever a crash left behind). */
export function sweepAttachments(root: string, keep: ReadonlySet<string> = new Set()): void {
  const top = path.join(root, ATTACHMENTS_DIR);
  let names: string[];
  try { names = fs.readdirSync(top); } catch { return; }
  for (const n of names) { if (!keep.has(n)) { removeRunAttachments(root, n); } }
}

/** The line appended to the run's goal: where the images are and that the engine should look at them. */
export function attachmentGoalNote(files: readonly string[]): string {
  if (files.length === 0) { return ''; }
  const one = files.length === 1;
  return `The person attached ${one ? 'an image' : `${files.length} images`} to this request. Open and look at ${one ? 'it' : 'them'} before you start (read-only, outside the project): ${files.join(', ')}`;
}
