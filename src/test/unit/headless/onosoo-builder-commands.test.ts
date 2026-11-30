// ─── ONOSOO command host: protocol v1.3 attachments and local preview ───

import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CommandHost, createCommandHost, SupervisorLike, SupervisorRequest } from '../../../headless/onosoo-commands';
import { DAEMON_COMMAND_KINDS } from '../../../headless/onosoo-control';
import type { Capabilities, CommandResult, PolledCommand, ResultOutcome } from '../../../headless/onosoo-control';
import type { ApprovedProject, ApprovedProjects } from '../../../headless/onosoo-projects';
import type { LocalPreviewReport } from '../../../headless/local-preview';
import { RemoteAudit } from '../../../headless/remote-audit';
import { RemoteLedger } from '../../../headless/remote-ledger';
import { RemoteRunRecord, RemoteRuns } from '../../../headless/remote-runs';
import type { RunExit } from '../../../headless/remote-supervisor';

const PROJECT_PATH = '/srv/web';

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moag-v13-')));
}

class FakeControl {
  revoked = false;
  polls: Array<PolledCommand[]> = [];
  results: Array<{ id: string; result: CommandResult }> = [];
  caps: Capabilities[] = [];
  lastRetryAfterMs: number | null = null;
  async poll(): Promise<PolledCommand[]> { return this.polls.shift() ?? []; }
  async postResult(id: string, result: CommandResult): Promise<ResultOutcome> { this.results.push({ id, result }); return 'delivered'; }
  async sendCapabilities(caps: Capabilities): Promise<boolean> { this.caps.push(JSON.parse(JSON.stringify(caps))); return true; }
}

class FakeSupervisor implements SupervisorLike {
  readonly exit: Promise<RunExit>;
  private resolveExit!: (e: RunExit) => void;
  constructor(readonly req: SupervisorRequest) { this.exit = new Promise((r) => { this.resolveExit = r; }); }
  get runId(): string { return this.req.record.runId; }
  start(): void { void Promise.resolve().then(() => this.req.onStarted(this.runId)); }
  async stop(): Promise<RunExit> { this.end(); return this.exit; }
  end(over: Partial<RemoteRunRecord> = {}): void {
    Object.assign(this.req.record, { outcome: 'finished', ...over });
    const exit = { record: this.req.record, code: 0, started: true, failure: null };
    this.req.onExit(exit);
    this.resolveExit(exit);
  }
}

function projects(over: Partial<ApprovedProjects> = {}, project: Partial<ApprovedProject> = {}): ApprovedProjects {
  return {
    remoteStart: true, dailyBudgetUsd: 20, runnerUser: null, mode: 'local', errors: [],
    projects: [{ id: 'web', name: 'Web app', kinds: ['node'], path: PROJECT_PATH, ...project }], ...over,
  };
}

interface FakePreviews {
  started: Array<{ id: string; branch: string }>;
  stopped: string[];
  updated: Array<{ id: string; branch: string }>;
  stopAllCalls: number;
  reply: LocalPreviewReport['status'];
}

function harness(opts: { wired?: boolean; projects?: ApprovedProjects; attachmentsFail?: string; platform?: NodeJS.Platform } = {}) {
  const stateDir = tmp();
  const control = new FakeControl();
  let current = opts.projects ?? projects();
  const sups: FakeSupervisor[] = [];
  const fetched: Array<{ runId: string; n: number }> = [];
  const removed: string[] = [];
  const pv: FakePreviews = { started: [], stopped: [], updated: [], stopAllCalls: 0, reply: 'running' };
  const reports: LocalPreviewReport[] = [];
  let ids = 0;
  const wired = opts.wired !== false;
  const host: CommandHost = createCommandHost({
    control,
    stateDir,
    loadProjects: () => current,
    platform: opts.platform ?? 'win32',
    probe: async () => ({ ok: true, uid: -1, engines: ['claude'], mirrors: {} }),
    supervisorFactory: (req) => { const s = new FakeSupervisor(req); sups.push(s); return s; },
    exportBundle: async (_p, o) => ({ ok: true, baseSha: 'a'.repeat(40), startSha: o.startSha ?? 'a'.repeat(40), bundle: Buffer.from('B') }),
    ledger: new RemoteLedger(stateDir),
    audit: new RemoteAudit(stateDir),
    runs: new RemoteRuns(stateDir),
    branchPrefix: 'moag/',
    engineEnv: {},
    newRunId: () => `run-${++ids}`,
    timers: { setTimeout: () => null, clearTimeout: () => undefined },
    stderr: () => undefined,
    ...(wired ? {
      attachments: {
        fetch: async (runId: string, list: readonly unknown[]) => {
          fetched.push({ runId, n: list.length });
          return opts.attachmentsFail ? { ok: false as const, reason: opts.attachmentsFail } : { ok: true as const, dir: `/att/${runId}`, files: list.map((_, i) => `/att/${runId}/${i + 1}-a.png`) };
        },
        remove: (runId: string) => { removed.push(runId); },
      },
      previews: {
        start: async (p: ApprovedProject, branch: string) => {
          pv.started.push({ id: p.id, branch });
          const r: LocalPreviewReport = { project_id: p.id, branch, port: 41000, status: pv.reply, message: pv.reply === 'failed' ? 'npm ERR! missing script: dev' : '', at: '2026-11-28T11:00:00.000Z' };
          reports.splice(0, reports.length, r);
          return r;
        },
        stop: async (id: string) => { pv.stopped.push(id); return true; },
        branchUpdated: async (p: ApprovedProject, branch: string) => { pv.updated.push({ id: p.id, branch }); },
        stopAll: async () => { pv.stopAllCalls++; },
        reports: () => reports,
      },
    } : {}),
  });
  const runs = new RemoteRuns(stateDir);
  return {
    host, control, sups, fetched, removed, pv, runs,
    setProjects: (p: ApprovedProjects) => { current = p; },
  };
}

const cmd = (id: string, kind: string, payload: Record<string, unknown>): PolledCommand => ({ id, kind, payload, requested_by: 'Ana' });
const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) { await new Promise((r) => setImmediate(r)); } };
const results = (c: FakeControl, id: string): CommandResult[] => c.results.filter((r) => r.id === id).map((r) => r.result);
const last = (c: FakeControl, id: string): CommandResult | undefined => results(c, id).slice(-1)[0];

describe('v1.3 — capabilities and polling', () => {
  it('local mode adds attachments and local-preview to commands and reports the previews', async () => {
    const h = harness();
    await h.host.tick();
    assert.deepEqual(h.control.caps[0].commands, ['attachments', 'local-preview']);
    assert.deepEqual(h.control.caps[0].local_previews, []);
    assert.equal('features' in h.control.caps[0], false);
  });

  it('isolated mode leaves out the PC-bound commands and the previews', async () => {
    const h = harness({ projects: projects({ mode: 'isolated', runnerUser: 'moag-runner' }) });
    await h.host.tick();
    assert.equal('commands' in h.control.caps[0], false);
    assert.equal('local_previews' in h.control.caps[0], false);
  });

  it('a host without them sends neither key', async () => {
    const h = harness({ wired: false });
    await h.host.tick();
    assert.equal('commands' in h.control.caps[0], false);
    assert.equal('local_previews' in h.control.caps[0], false);
  });

  it('the daemon polls for the preview kinds', () => {
    assert.ok(DAEMON_COMMAND_KINDS.includes('preview-start'));
    assert.ok(DAEMON_COMMAND_KINDS.includes('preview-stop'));
  });
});

describe('v1.3 — previews', () => {
  it('preview-start reports running then succeeded; the report goes out in local_previews; preview-stop stops it', async () => {
    const h = harness();
    h.control.polls.push([cmd('s', 'preview-start', { project_id: 'web', branch: 'moag/web-r1' })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(h.pv.started, [{ id: 'web', branch: 'moag/web-r1' }]);
    assert.deepEqual(results(h.control, 's').map((r) => r.status), ['running', 'succeeded']);
    await h.host.tick();
    const caps = h.control.caps[h.control.caps.length - 1];
    assert.deepEqual(caps.local_previews, [{ project_id: 'web', branch: 'moag/web-r1', port: 41000, status: 'running', message: '', at: '2026-11-28T11:00:00.000Z' }]);
    assert.ok(!JSON.stringify(caps).includes('localhost'), 'never a host or URL');
    h.control.polls.push([cmd('x', 'preview-stop', { project_id: 'web' })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(h.pv.stopped, ['web']);
    assert.deepEqual(last(h.control, 'x'), { status: 'succeeded', message: 'The preview was stopped.' });
  });

  it('a preview that fails is failed with its reason; isolated mode and unknown projects are rejected', async () => {
    const h = harness();
    h.pv.reply = 'failed';
    h.control.polls.push([cmd('s', 'preview-start', { project_id: 'web', branch: 'moag/web-r1' }), cmd('u', 'preview-start', { project_id: 'shop', branch: 'main' })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(last(h.control, 's'), { status: 'failed', message: 'npm ERR! missing script: dev' });
    assert.match(last(h.control, 'u')!.message, /not on this PC's approved list/);
    h.setProjects(projects({ mode: 'isolated', runnerUser: 'moag-runner' }));
    h.control.polls.push([cmd('i', 'preview-stop', { project_id: 'web' })]);
    await h.host.tick();
    await settle();
    assert.equal(last(h.control, 'i')?.status, 'rejected');
    assert.match(last(h.control, 'i')!.message, /local mode/);
  });

  it('a bad branch is rejected by validation', async () => {
    const h = harness();
    h.control.polls.push([cmd('b', 'preview-start', { project_id: 'web', branch: '--upload-pack=evil' }), cmd('c', 'preview-start', { project_id: 'web', branch: 'a/../b' })]);
    await h.host.tick();
    await settle();
    assert.equal(last(h.control, 'b')?.status, 'rejected');
    assert.equal(last(h.control, 'c')?.status, 'rejected');
    assert.equal(h.pv.started.length, 0);
  });

  it('a finished run on the branch moves the preview; close() stops every preview', async () => {
    const h = harness();
    h.control.polls.push([cmd('s', 'start-run', { project_id: 'web', goal: 'Add login', budget_usd: 1 })]);
    await h.host.tick();
    await settle();
    const branch = h.sups[0].req.record.branch;
    h.sups[0].end();
    assert.deepEqual(h.pv.updated, [{ id: 'web', branch }]);
    // A run whose import failed does not move it.
    h.control.polls.push([cmd('t', 'start-run', { project_id: 'web', goal: 'More', budget_usd: 1 })]);
    await h.host.tick();
    await settle();
    h.sups[1].end({ importError: 'would not fast-forward' });
    assert.equal(h.pv.updated.length, 1);
    await h.host.close();
    assert.equal(h.pv.stopAllCalls, 1);
  });
});

describe('v1.3 — start-run attachments', () => {
  const att = [{ name: 'error.png', mime: 'image/png', bytes: 10, url: 'https://abc.supabase.co/storage/v1/object/sign/build-attachments/w/a.png?token=t' }];

  it('downloads before launch, under the run\'s own id, adds the paths to the goal (not the title), and cleans up at the end', async () => {
    const h = harness();
    h.control.polls.push([cmd('s', 'start-run', { project_id: 'web', goal: 'Fix the error in the screenshot', budget_usd: 1, attachments: att })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(h.fetched, [{ runId: 'run-1', n: 1 }]);
    assert.equal(h.sups.length, 1);
    const spec = JSON.parse(h.sups[0].req.specLine) as { runId: string; goal: string };
    assert.equal(spec.runId, 'run-1');
    assert.ok(spec.goal.startsWith('Fix the error in the screenshot\n\n'));
    assert.ok(spec.goal.includes('/att/run-1/1-a.png'));
    assert.match(spec.goal, /look at it/);
    assert.equal(h.runs.get('run-1')!.snapshot.name, 'Fix the error in the screenshot');
    assert.deepEqual(h.removed, []);
    h.sups[0].end();
    assert.deepEqual(h.removed, ['run-1']);
  });

  it('a failed download rejects the command with the reason and starts nothing', async () => {
    const h = harness({ attachmentsFail: 'An attached image is larger than 5 MB.' });
    h.control.polls.push([cmd('s', 'start-run', { project_id: 'web', goal: 'x', budget_usd: 1, attachments: att })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(results(h.control, 's'), [{ status: 'rejected', message: 'An attached image is larger than 5 MB.' }]);
    assert.equal(h.sups.length, 0);
  });

  it('isolated mode rejects attachments rather than running without them', async () => {
    // Linux with a runner account: isolation itself is fine, so it is the attachments that are refused.
    const h = harness({ platform: 'linux', projects: projects({ mode: 'isolated', runnerUser: 'moag-runner' }) });
    h.control.polls.push([cmd('s', 'start-run', { project_id: 'web', goal: 'x', budget_usd: 1, attachments: att })]);
    await h.host.tick();
    await settle();
    assert.equal(last(h.control, 's')?.status, 'rejected');
    assert.match(last(h.control, 's')!.message, /attached images/);
    assert.equal(h.fetched.length, 0);
    assert.equal(h.sups.length, 0);
  });
});
