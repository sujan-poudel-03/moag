// ─── ONOSOO command host: protocol v1.3 builder features ───

import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createEmptyPlan, dehydratePlan } from '../../../models/plan';
import { CommandHost, CommandHostOptions, createCommandHost, SupervisorLike, SupervisorRequest } from '../../../headless/onosoo-commands';
import { DAEMON_COMMAND_KINDS, pollKinds } from '../../../headless/onosoo-control';
import type { Capabilities, CommandResult, PolledCommand, ResultOutcome } from '../../../headless/onosoo-control';
import type { ApprovedProject, ApprovedProjects } from '../../../headless/onosoo-projects';
import type { LocalPreviewReport } from '../../../headless/local-preview';
import { RemoteAudit } from '../../../headless/remote-audit';
import { RemoteLedger } from '../../../headless/remote-ledger';
import { RemoteRunRecord, RemoteRuns } from '../../../headless/remote-runs';
import type { RestoreRequest } from '../../../headless/remote-restore';
import type { PublishRequest } from '../../../headless/remote-publish';
import type { RunExit } from '../../../headless/remote-supervisor';

const PROJECT_PATH = '/srv/web';
const TIP = 'b'.repeat(40);
const PR = 'https://github.com/o/web/pull/7';

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moag-v13-')));
}

class FakeControl {
  revoked = false;
  polls: Array<PolledCommand[]> = [];
  kinds: Array<readonly string[] | undefined> = [];
  results: Array<{ id: string; result: CommandResult }> = [];
  caps: Capabilities[] = [];
  lastRetryAfterMs: number | null = null;
  async poll(kinds?: readonly string[]): Promise<PolledCommand[]> { this.kinds.push(kinds); return this.polls.shift() ?? []; }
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

function harness(opts: { features?: boolean; projects?: ApprovedProjects; attachmentsFail?: string; platform?: NodeJS.Platform } = {}) {
  const stateDir = tmp();
  const control = new FakeControl();
  let current = opts.projects ?? projects();
  const sups: FakeSupervisor[] = [];
  const restores: RestoreRequest[] = [];
  const pushes: string[] = [];
  const publishes: PublishRequest[] = [];
  const fetched: Array<{ runId: string; n: number }> = [];
  const removed: string[] = [];
  let restoreReply: Awaited<ReturnType<NonNullable<CommandHostOptions['restoreBranch']>>> = { ok: true, newTip: 'c'.repeat(40), changed: true };
  let publishReply: Awaited<ReturnType<NonNullable<CommandHostOptions['publish']>>> = { ok: true, message: `Published: merged ${PR}` };
  const pv: FakePreviews = { started: [], stopped: [], updated: [], stopAllCalls: 0, reply: 'running' };
  const reports: LocalPreviewReport[] = [];
  let ids = 0;
  const features = opts.features !== false;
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
    ...(features ? {
      restoreBranch: async (r: RestoreRequest) => { restores.push(r); return restoreReply; },
      pushBranch: async (_p: ApprovedProject, b: string) => { pushes.push(b); return { ok: true as const }; },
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
      publish: async (r: PublishRequest) => { publishes.push(r); return publishReply; },
    } : {}),
  });
  const runs = new RemoteRuns(stateDir);
  const saveRun = (over: Partial<RemoteRunRecord> = {}): RemoteRunRecord => {
    const r: RemoteRunRecord = {
      runId: 'r1', projectId: 'web', commandId: 'c0', kind: 'start-run', branch: 'moag/web-r1', startSha: 'a'.repeat(40), engine: 'claude', allotment: 1,
      startedAt: '2026-11-28T10:00:00.000Z', exitCode: 0, outcome: 'finished', gateTaskId: null, branchTip: TIP, snapshot: dehydratePlan(createEmptyPlan('p')), ...over,
    };
    runs.save(r);
    return r;
  };
  return {
    host, control, sups, restores, pushes, publishes, fetched, removed, pv, runs, saveRun,
    setProjects: (p: ApprovedProjects) => { current = p; },
    setRestoreReply: (r: typeof restoreReply) => { restoreReply = r; },
    setPublishReply: (r: typeof publishReply) => { publishReply = r; },
  };
}

const cmd = (id: string, kind: string, payload: Record<string, unknown>): PolledCommand => ({ id, kind, payload, requested_by: 'Ana' });
const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) { await new Promise((r) => setImmediate(r)); } };
const results = (c: FakeControl, id: string): CommandResult[] => c.results.filter((r) => r.id === id).map((r) => r.result);
const last = (c: FakeControl, id: string): CommandResult | undefined => results(c, id).slice(-1)[0];

describe('v1.3 — capabilities and polling', () => {
  it('local mode reports all four features and the previews; the poll asks for their kinds', async () => {
    const h = harness();
    await h.host.tick();
    assert.deepEqual(h.control.caps[0].features, ['restore', 'attachments', 'local-preview', 'publish']);
    assert.deepEqual(h.control.caps[0].local_previews, []);
    assert.deepEqual(h.control.kinds[0], [...DAEMON_COMMAND_KINDS, 'restore', 'preview-start', 'preview-stop', 'publish']);
  });

  it('isolated mode leaves out the PC-bound features and never polls for previews', async () => {
    const h = harness({ projects: projects({ mode: 'isolated', runnerUser: 'moag-runner' }) });
    await h.host.tick();
    assert.deepEqual(h.control.caps[0].features, ['restore', 'publish']);
    assert.equal('local_previews' in h.control.caps[0], false);
    assert.deepEqual(h.control.kinds[0], [...DAEMON_COMMAND_KINDS, 'restore', 'publish']);
  });

  it('a host without the features sends neither key and polls the v1.1 kinds only', async () => {
    const h = harness({ features: false });
    await h.host.tick();
    assert.equal('features' in h.control.caps[0], false);
    assert.equal('local_previews' in h.control.caps[0], false);
    assert.deepEqual(h.control.kinds[0], [...DAEMON_COMMAND_KINDS]);
  });

  it('pollKinds adds only the kinds of known features', () => {
    assert.deepEqual(pollKinds(['attachments', 'bogus']), [...DAEMON_COMMAND_KINDS]);
    assert.deepEqual(pollKinds(['publish']), [...DAEMON_COMMAND_KINDS, 'publish']);
  });
});

describe('v1.3 — restore', () => {
  it('restores without taking the run slot, pushes when delivery pushes, moves a preview, and says so plainly', async () => {
    const h = harness({ projects: projects({}, { delivery: 'branch' }) });
    h.saveRun();
    h.control.polls.push([cmd('c1', 'restore', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(h.restores, [{ projectPath: PROJECT_PATH, branch: 'moag/web-r1', branchTip: TIP, runId: 'r1', branchPrefix: 'moag/' }]);
    assert.deepEqual(h.pushes, ['moag/web-r1']);
    assert.deepEqual(h.pv.updated, [{ id: 'web', branch: 'moag/web-r1' }]);
    assert.deepEqual(last(h.control, 'c1'), { status: 'succeeded', message: 'Restored moag/web-r1 to the version from run r1.', run_id: 'r1' });
    assert.equal(h.sups.length, 0, 'no engine ran');
  });

  it('does not push when delivery is off', async () => {
    const h = harness();
    h.saveRun();
    h.control.polls.push([cmd('c1', 'restore', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(h.pushes, []);
    assert.equal(last(h.control, 'c1')?.status, 'succeeded');
  });

  it('refuses an unknown run, a run that did not finish, one with no version, and one whose branch a run is working on', async () => {
    const h = harness();
    h.saveRun({ runId: 'live', outcome: 'live' });
    h.saveRun({ runId: 'cut', outcome: 'interrupted' });
    h.saveRun({ runId: 'empty', branchTip: undefined });
    h.control.polls.push([cmd('a', 'restore', { run_id: 'nope' }), cmd('b', 'restore', { run_id: 'live' }), cmd('c', 'restore', { run_id: 'cut' }), cmd('d', 'restore', { run_id: 'empty' })]);
    await h.host.tick();
    await settle();
    for (const id of ['a', 'b', 'c', 'd']) { assert.equal(last(h.control, id)?.status, 'rejected', id); }
    assert.match(last(h.control, 'b')!.message, /still in progress/);
    assert.match(last(h.control, 'c')!.message, /did not finish/);
    assert.match(last(h.control, 'd')!.message, /no version/);
    assert.equal(h.restores.length, 0);

    // A follow-up run on the branch is under way: restore keeps off it.
    h.saveRun();
    h.control.polls.push([cmd('s', 'start-run', { project_id: 'web', goal: 'more', budget_usd: 1, continue_branch: 'moag/web-r1' })]);
    await h.host.tick();
    await settle();
    h.control.polls.push([cmd('e', 'restore', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.equal(last(h.control, 'e')?.status, 'rejected');
    assert.match(last(h.control, 'e')!.message, /A run is working on this branch/);
    // Once it ends, restore works.
    h.sups[0].end();
    h.control.polls.push([cmd('f', 'restore', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.equal(last(h.control, 'f')?.status, 'succeeded');
  });

  it('a refusal from git is rejected, a git failure is failed, a no-op says nothing changed', async () => {
    const h = harness();
    h.saveRun();
    h.setRestoreReply({ ok: false, refused: true, message: 'The branch moag/web-r1 is checked out in a folder on this PC.' });
    h.control.polls.push([cmd('a', 'restore', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(last(h.control, 'a'), { status: 'rejected', message: 'The branch moag/web-r1 is checked out in a folder on this PC.' });
    h.setRestoreReply({ ok: false, refused: false, message: 'The restore commit could not be written.' });
    h.control.polls.push([cmd('b', 'restore', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.equal(last(h.control, 'b')?.status, 'failed');
    h.setRestoreReply({ ok: true, newTip: TIP, changed: false });
    h.control.polls.push([cmd('c', 'restore', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.match(last(h.control, 'c')!.message, /already matches/);
  });
});

describe('v1.3 — publish', () => {
  it('merges the PR of a draft-pr project and reports its URL', async () => {
    const h = harness({ projects: projects({}, { delivery: 'draft-pr' }) });
    h.saveRun({ prUrl: PR });
    h.control.polls.push([cmd('p', 'publish', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(h.publishes, [{ projectPath: PROJECT_PATH, branch: 'moag/web-r1', delivery: 'draft-pr', prUrl: PR }]);
    assert.deepEqual(last(h.control, 'p'), { status: 'succeeded', message: `Published: merged ${PR}`, run_id: 'r1' });
    assert.ok(h.runs.get('r1')!.publishedAt);
  });

  it('a follow-up run on the same branch publishes the PR its thread opened', async () => {
    const h = harness({ projects: projects({}, { delivery: 'draft-pr' }) });
    h.saveRun({ prUrl: PR });
    h.saveRun({ runId: 'r2', startedAt: '2026-11-28T10:30:00.000Z', delivery: 'delivery skipped (failed): a pull request already exists' });
    h.control.polls.push([cmd('p', 'publish', { run_id: 'r2' })]);
    await h.host.tick();
    await settle();
    assert.equal(h.publishes[0].prUrl, PR);
    assert.equal(last(h.control, 'p')?.status, 'succeeded');
  });

  it('refuses without draft-pr delivery or without a PR; GitHub\'s refusal is rejected with its reason', async () => {
    const h = harness({ projects: projects({}, { delivery: 'branch' }) });
    h.saveRun({ prUrl: PR });
    h.control.polls.push([cmd('a', 'publish', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.match(last(h.control, 'a')!.message, /not "draft-pr"/);
    h.setProjects(projects({}, { delivery: 'draft-pr' }));
    h.saveRun({ prUrl: undefined });
    h.control.polls.push([cmd('b', 'publish', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.deepEqual(last(h.control, 'b'), { status: 'rejected', message: 'This run has no pull request to publish.' });
    h.saveRun({ prUrl: PR });
    h.setPublishReply({ ok: false, refused: true, message: 'GitHub will not merge this pull request yet: its required checks have not passed.' });
    h.control.polls.push([cmd('c', 'publish', { run_id: 'r1' })]);
    await h.host.tick();
    await settle();
    assert.equal(last(h.control, 'c')?.status, 'rejected');
    assert.match(last(h.control, 'c')!.message, /required checks/);
    assert.equal(h.publishes.length, 1, 'gh only ran for the one with a PR');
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
