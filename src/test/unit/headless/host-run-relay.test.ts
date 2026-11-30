// ─── host-run-relay: one ONOSOO relay per run played inside a long-lived host ───
//
// No network: every test injects a recording HTTP client. The runner is an EventEmitter
// fake that scripts state-changed and task events the way TaskRunner emits them.

import { strict as assert } from 'assert';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import {
  createHostRunRelay, HOST_MANUAL_GATE_NOTE, HostRelayRunner, HostRunRelayDeps, hostRunFinishedCode, probeRelayStatus, RelayStatus,
} from '../../../headless/host-run-relay';
import { REVOKED_MESSAGE } from '../../../headless/onosoo-relay';
import { ProjectIdentity, ProjectIdentityCache } from '../../../headless/project-identity';
import { costLedger } from '../../../utils/cost-ledger';
import { createPlaylist, createTask, loadPlan } from '../../../models/plan';
import { Plan, TaskStatus } from '../../../models/types';

const KEY = 'onosoo_live_' + 'H'.repeat(43);
const URL = 'http://127.0.0.1:9';
const PROMPT = 'Implement the host-relay feature';

type Ev = { run_id: string; seq: number; type: string; at: string; data: Record<string, unknown> };
type Body = { events: Ev[] };
type Call = { body: Body; raw: string };
type Reply = { status: number; body: string };

const MAPPED_EVENTS = [
  'state-changed', 'task-started', 'task-completed', 'task-failed', 'task-escalate', 'incident', 'error',
  'dependencies-installed', 'dependencies-install-failed', 'dependencies-not-installed', 'budget-exceeded', 'manual-gate',
];

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** A plan dir and a separate user config dir (never inside the plan dir). */
function workspace(): { dir: string; planFile: string; configDir: string } {
  const dir = tmp('moag-hrr-');
  const configDir = tmp('moag-hrr-cfg-');
  const planFile = path.join(dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({
    version: '1.0', name: 'Host plan', defaultEngine: 'claude',
    playlists: [{ id: 'pl', name: 'Build', tasks: [
      { id: 't-1', name: 'First', prompt: PROMPT },
      { id: 't-2', name: 'Second', prompt: PROMPT },
    ] }],
  }, null, 2));
  return { dir, planFile, configDir };
}

function recorder(respond?: (body: Body) => Promise<Reply> | Reply) {
  const calls: Call[] = [];
  const http = async (req: { body: string }): Promise<Reply> => {
    const body = JSON.parse(req.body) as Body;
    calls.push({ body, raw: req.body });
    if (respond) { return respond(body); }
    const acked: Record<string, number> = {};
    for (const e of body.events) { acked[e.run_id] = Math.max(acked[e.run_id] ?? 0, e.seq); }
    return { status: 200, body: JSON.stringify({ acked }) };
  };
  const sent = (): Ev[] => calls.flatMap((c) => c.body.events);
  return { calls, http, sent };
}

async function waitFor(cond: () => boolean, ms = 4000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) { throw new Error('timed out waiting'); }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The fake runner: an EventEmitter with the getters the controller reads. */
type FakeRunner = EventEmitter & {
  state: string;
  currentPlan: Plan | null;
  currentRunTaskIds: readonly string[] | null;
  currentRunId: string | null;
  setTaskSettledHook: sinon.SinonSpy;
};

function fakeRunner(): FakeRunner {
  const r = new EventEmitter() as FakeRunner;
  r.state = 'idle';
  r.currentPlan = null;
  r.currentRunTaskIds = null;
  r.currentRunId = null;
  r.setTaskSettledHook = sinon.spy();
  return r;
}

function setState(r: FakeRunner, s: string): void {
  r.state = s;
  r.emit('state-changed', s);
}

function harness(opts: Partial<HostRunRelayDeps> & { respond?: (body: Body) => Promise<Reply> | Reply; cwdNull?: boolean } = {}) {
  const ws = workspace();
  const rec = recorder(opts.respond);
  const runner = fakeRunner();
  const statuses: RelayStatus[] = [];
  const logs: string[] = [];
  const env: NodeJS.ProcessEnv = { APPDATA: ws.configDir, XDG_CONFIG_HOME: ws.configDir, MOAG_ONOSOO_KEY: KEY, MOAG_ONOSOO_URL: URL };
  const ctl = createHostRunRelay({
    runner: runner as unknown as HostRelayRunner,
    cwd: () => (opts.cwdNull ? null : ws.dir),
    env: () => env,
    enabled: () => true,
    planPath: () => ws.planFile,
    fullAuto: () => false,
    log: (l) => logs.push(l),
    onStatus: (s) => statuses.push(s),
    http: rec.http,
    closeDeadlineMs: 500,
    ...opts,
  });
  const plan = loadPlan(ws.planFile);
  /** Start a run of `plan` (optionally scoped) the way TaskRunner does. */
  const start = (ids: readonly string[] | null = null): void => {
    runner.currentPlan = plan;
    runner.currentRunTaskIds = ids;
    setState(runner, 'playing');
  };
  return { ws, rec, runner, statuses, logs, ctl, plan, start, env };
}

describe('host-run-relay', function () {
  this.timeout(20_000);
  const disposers: Array<() => void> = [];
  afterEach(() => {
    while (disposers.length) { try { disposers.pop()!(); } catch { /* ignore */ } }
    sinon.restore();
  });
  const make = (opts: Parameters<typeof harness>[0] = {}) => {
    const h = harness(opts);
    disposers.push(() => h.ctl.dispose());
    return h;
  };

  // ─── pure helpers ───

  it('hostRunFinishedCode: 4 budget-stopped, 1 failed or stopped, else 0 (never 3)', () => {
    assert.equal(hostRunFinishedCode({ budgetStopped: true, failed: 0, stopped: true }), 4);
    assert.equal(hostRunFinishedCode({ budgetStopped: false, failed: 2, stopped: false }), 1);
    assert.equal(hostRunFinishedCode({ budgetStopped: false, failed: 0, stopped: true }), 1);
    assert.equal(hostRunFinishedCode({ budgetStopped: false, failed: 0, stopped: false }), 0);
  });

  it('probeRelayStatus: none without a cwd or key, else on/off by the setting', () => {
    const ws = workspace();
    const env = { APPDATA: ws.configDir, XDG_CONFIG_HOME: ws.configDir, MOAG_ONOSOO_KEY: KEY, MOAG_ONOSOO_URL: URL };
    assert.equal(probeRelayStatus(env, null, true, () => undefined), 'none');
    assert.equal(probeRelayStatus({ APPDATA: ws.configDir, XDG_CONFIG_HOME: ws.configDir }, ws.dir, true, () => undefined), 'none');
    assert.equal(probeRelayStatus(env, ws.dir, true, () => undefined), 'on');
    assert.equal(probeRelayStatus(env, ws.dir, false, () => undefined), 'off');
  });

  // ─── when nothing is relayed ───

  it('no key: zero http calls, the settled hook is never set, status none', async () => {
    const h = make();
    delete h.env.MOAG_ONOSOO_KEY;
    h.start();
    setState(h.runner, 'idle');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.rec.calls.length, 0);
    assert.equal(h.runner.setTaskSettledHook.called, false);
    assert.equal(h.ctl.status, 'none');
    assert.equal(h.ctl.live, false);
  });

  it('setting off: zero http calls, status off, no hook', async () => {
    const h = make({ enabled: () => false });
    h.start();
    assert.equal(h.ctl.live, false);
    setState(h.runner, 'idle');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.rec.calls.length, 0);
    assert.equal(h.ctl.status, 'off');
    assert.equal(h.runner.setTaskSettledHook.called, false);
  });

  it('no key and the setting off: status none, not off (the key is checked first)', async () => {
    const h = make({ enabled: () => false });
    delete h.env.MOAG_ONOSOO_KEY;
    h.start();
    setState(h.runner, 'idle');
    assert.equal(h.ctl.status, 'none');
    assert.deepEqual(h.statuses, ['none']);
    assert.equal(h.rec.calls.length, 0);
  });

  it('no cwd: not relayed', async () => {
    const h = make({ cwdNull: true });
    h.start();
    assert.equal(h.ctl.live, false);
    setState(h.runner, 'idle');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.rec.calls.length, 0);
    assert.equal(h.ctl.status, 'none');
  });

  // ─── parity with moag run ───

  it('parity with the CLI: the same scripted run relays the same types, data keys and statuses', async () => {
    const SECRET = 'sk-ant-api03-' + 'Z'.repeat(40);
    /** The scripted run, on whatever plan object the caller ran. */
    const script = (r: EventEmitter, plan: Plan): void => {
      const [a, b] = plan.playlists[0].tasks;
      r.emit('task-started', a);
      a.status = TaskStatus.Completed;
      r.emit('task-completed', a, { stdout: 'ok', stderr: '' });
      costLedger.record({ estimatedCost: 0.02, costSource: 'reported' }, { engineId: 'claude', label: 'task' });
      b.status = TaskStatus.Failed;
      r.emit('task-failed', b, { stdout: '', stderr: `failed with ${SECRET}` });
    };

    // The CLI.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const proxyquire = require('proxyquire').noCallThru();
    const cli = proxyquire('../../../headless/cli', {
      '../runner/evidence': { detectPrdFile: () => null, captureBaseRef: async () => null, captureHeadRef: async () => null },
      '../adapters/index': { getEngine: () => ({ runTask: async () => { throw new Error('no engine in tests'); } }) },
      '../sandbox/sandbox-manager': { SandboxManager: class {}, isPortOpen: async () => false },
      '../sandbox/project-detector': { detectProject: () => null },
    });
    const cliWs = workspace();
    const cliRec = recorder();
    const cliRunner = new EventEmitter() as EventEmitter & { stop: () => void; play: (p: Plan) => Promise<void> };
    cliRunner.stop = () => undefined;
    cliRunner.play = async (plan: Plan) => { script(cliRunner, plan); };
    const stdout = sinon.stub(process.stdout, 'write').returns(true);
    let code: number;
    try {
      code = await cli.cmdRun(cli.parseArgs(['run', cliWs.planFile, '--cwd', cliWs.dir]), {
        runner: cliRunner,
        vscode: { workspace: { getConfiguration: () => ({ get: <T>(_k: string, d: T) => d }) } },
        TaskStatus,
        loadPlan,
        relayDeps: {
          env: { APPDATA: cliWs.configDir, XDG_CONFIG_HOME: cliWs.configDir, MOAG_ONOSOO_KEY: KEY, MOAG_ONOSOO_URL: URL },
          http: cliRec.http, closeDeadlineMs: 500, stderr: () => undefined,
        },
      });
    } finally {
      stdout.restore();
    }
    assert.equal(code, 1);

    // The controller.
    const h = make();
    h.start();
    script(h.runner, h.plan);
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));

    const cliSent = cliRec.sent();
    const hostAll = h.rec.sent().filter((e) => e.type !== 'state');
    const expected = ['run-meta', 'run-started', 'task-started', 'task-completed', 'cost', 'task-failed', 'task-error-tail', 'run-finished'];
    assert.deepEqual(cliSent.map((e) => e.type), expected);
    // The one intended difference: a panel run also sends the finished task's written reply
    // (task-answer); a hand-run `moag run` does not. Everything else matches.
    assert.deepEqual(hostAll.map((e) => e.type), [...expected.slice(0, 4), 'task-answer', ...expected.slice(4)]);
    const hostSent = hostAll.filter((e) => e.type !== 'task-answer');
    for (let i = 0; i < expected.length; i++) {
      assert.deepEqual(Object.keys(hostSent[i].data).sort(), Object.keys(cliSent[i].data).sort(), expected[i]);
    }
    assert.equal(hostSent[3].data.status, 'Completed');
    assert.equal(hostSent[5].data.status, 'Failed');
    assert.equal(cliSent[3].data.status, 'Completed');
    assert.equal(cliSent[5].data.status, 'Failed');
    const finished = hostSent[7].data;
    assert.deepEqual([finished.total, finished.completed, finished.failed, finished.code, finished.manualGateHit], [2, 1, 1, 1, false]);
    // The relay copy of the plan path is cwd-relative (path scrubbing).
    assert.equal(hostSent[1].data.planPath, 'plan.json');
    assert.equal(hostSent[1].data.branch, null);
    assert.equal(hostSent[1].data.engine, 'claude');
    // No prompt text and no engine key in any body.
    for (const c of h.rec.calls) {
      assert.ok(!c.raw.includes(PROMPT));
      assert.ok(!c.raw.includes(SECRET));
    }
  });

  // ─── run boundaries ───

  it('resume (playing → paused → playing → idle) is one run: one run_id and one run-meta', async () => {
    const h = make();
    h.start();
    setState(h.runner, 'paused');
    setState(h.runner, 'playing');
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    const sent = h.rec.sent();
    assert.equal(new Set(sent.map((e) => e.run_id)).size, 1);
    assert.equal(sent.filter((e) => e.type === 'run-meta').length, 1);
    assert.deepEqual(sent.filter((e) => e.type === 'state').map((e) => e.data.state), ['playing', 'paused', 'playing', 'idle']);
  });

  it('two runs: two run_ids, each starting with run-meta at seq 1', async () => {
    const h = make();
    h.start();
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    h.start();
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().filter((e) => e.type === 'run-finished').length === 2);
    const sent = h.rec.sent();
    const runs = [...new Set(sent.map((e) => e.run_id))];
    assert.equal(runs.length, 2);
    for (const run of runs) {
      const first = sent.filter((e) => e.run_id === run).sort((a, b) => a.seq - b.seq)[0];
      assert.equal(first.type, 'run-meta');
      assert.equal(first.seq, 1);
    }
  });

  it('back-to-back runs: the second run never resends the first run while it is still closing', async () => {
    // Every POST takes 400 ms, so run A is still draining in close() when run B starts 50 ms later.
    const h = make({
      respond: async (body) => {
        await new Promise((r) => setTimeout(r, 400));
        const acked: Record<string, number> = {};
        for (const e of body.events) { acked[e.run_id] = Math.max(acked[e.run_id] ?? 0, e.seq); }
        return { status: 200, body: JSON.stringify({ acked }) };
      },
      closeDeadlineMs: 3000,
    });
    const t = h.plan.playlists[0].tasks[0];
    h.start();
    h.runner.emit('task-started', t);
    t.status = TaskStatus.Completed;
    h.runner.emit('task-completed', t, { stdout: '', stderr: '' });
    setState(h.runner, 'idle');
    await new Promise((r) => setTimeout(r, 50));
    h.start();
    setState(h.runner, 'idle');
    // Only now wait: both runs delivered, plus time for any resend to arrive.
    await waitFor(() => h.rec.sent().filter((e) => e.type === 'run-finished').length >= 2, 8000);
    await new Promise((r) => setTimeout(r, 1000));
    const sent = h.rec.sent();
    const runA = sent.find((e) => e.type === 'run-meta')!.run_id;
    const seqsA = sent.filter((e) => e.run_id === runA).map((e) => e.seq);
    assert.deepEqual(seqsA, [...new Set(seqsA)], `run A sent a seq twice: ${seqsA.join(',')}`);
    const keys = sent.map((e) => `${e.run_id}:${e.seq}`);
    assert.equal(new Set(keys).size, keys.length, 'no event of either run is sent twice');
  });

  it('a watchdog double idle produces one run-finished', async () => {
    const h = make();
    h.start();
    setState(h.runner, 'stopping');
    setState(h.runner, 'idle');
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.rec.sent().filter((e) => e.type === 'run-finished').length, 1);
  });

  // ─── exit codes ───

  const codeOf = async (drive: (h: ReturnType<typeof harness>) => void): Promise<unknown> => {
    const h = make();
    h.start();
    drive(h);
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    return h.rec.sent().find((e) => e.type === 'run-finished')!.data.code;
  };
  const completeAll = (h: ReturnType<typeof harness>): void => {
    for (const t of h.plan.playlists[0].tasks) {
      h.runner.emit('task-started', t);
      t.status = TaskStatus.Completed;
      h.runner.emit('task-completed', t, { stdout: '', stderr: '' });
    }
  };

  it('a user stop is code 1', async () => {
    assert.equal(await codeOf((h) => setState(h.runner, 'stopping')), 1);
  });

  it('a budget breach then stopping is code 4', async () => {
    assert.equal(await codeOf((h) => {
      h.runner.emit('budget-exceeded', { totalCost: 2, budget: 1 });
      setState(h.runner, 'stopping');
    }), 4);
  });

  it('a budget breach, Continue, then a clean finish is code 0', async () => {
    assert.equal(await codeOf((h) => {
      h.runner.emit('budget-exceeded', { totalCost: 2, budget: 1 });
      completeAll(h);
    }), 0);
  });

  it('a budget pause, Continue (resume), then a later Stop is code 1, not 4', async () => {
    assert.equal(await codeOf((h) => {
      h.runner.emit('budget-exceeded', { totalCost: 2, budget: 1 });
      setState(h.runner, 'paused');
      setState(h.runner, 'playing');
      setState(h.runner, 'stopping');
    }), 1);
  });

  it('a budget pause answered with Stop is still code 4', async () => {
    assert.equal(await codeOf((h) => {
      h.runner.emit('budget-exceeded', { totalCost: 2, budget: 1 });
      setState(h.runner, 'paused');
      setState(h.runner, 'stopping');
    }), 4);
  });

  it('a failed task is code 1', async () => {
    assert.equal(await codeOf((h) => {
      const t = h.plan.playlists[0].tasks[0];
      h.runner.emit('task-started', t);
      t.status = TaskStatus.Failed;
      h.runner.emit('task-failed', t, { stdout: '', stderr: '' });
    }), 1);
  });

  // ─── manual gate ───

  const finished = (h: ReturnType<typeof harness>) =>
    h.rec.sent().filter((e) => e.type === 'run-finished');

  it('a manual gate carries the host note and sends no run-finished until the run ends; a stop there is code 1', async () => {
    const h = make();
    h.start();
    h.runner.emit('manual-gate', h.plan.playlists[0].tasks[0]);
    await waitFor(() => h.rec.sent().some((e) => e.type === 'manual-gate'));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(finished(h).length, 0, 'no provisional run-finished at the gate');
    assert.equal(h.rec.sent().find((e) => e.type === 'manual-gate')!.data.note, HOST_MANUAL_GATE_NOTE);
    setState(h.runner, 'stopping');
    setState(h.runner, 'idle');
    await waitFor(() => finished(h).length === 1);
    assert.equal(finished(h)[0].data.code, 1);
    assert.equal(finished(h)[0].data.manualGateHit, false);
  });

  it('a gate that is approved and finishes ends with code 0, sent once', async () => {
    const h = make();
    h.start();
    h.runner.emit('manual-gate', h.plan.playlists[0].tasks[0]);
    for (const t of h.plan.playlists[0].tasks) {
      t.status = TaskStatus.Completed;
      h.runner.emit('task-completed', t, { stdout: '', stderr: '' });
    }
    setState(h.runner, 'idle');
    await waitFor(() => finished(h).length === 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(finished(h).map((e) => e.data.code), [0]);
  });

  it('a budget breach at a gate is still code 4', async () => {
    const h = make();
    h.start();
    h.runner.emit('manual-gate', h.plan.playlists[0].tasks[0]);
    h.runner.emit('budget-exceeded', { totalCost: 2, budget: 1 });
    setState(h.runner, 'stopping');
    setState(h.runner, 'idle');
    await waitFor(() => finished(h).length === 1);
    assert.equal(finished(h)[0].data.code, 4);
  });

  // ─── pr-created on the finished run ───

  /** A finished, delivered relayed run. */
  const finishedRun = async (opts: Parameters<typeof harness>[0] = {}): Promise<ReturnType<typeof harness>> => {
    const h = make(opts);
    h.start();
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    return h;
  };
  const PR = 'https://github.com/o/r/pull/7';

  it('pr-created goes out on the same run_id with seq = the run\'s last seq + 1', async () => {
    const h = await finishedRun();
    const before = h.rec.sent();
    const runId = before.find((e) => e.type === 'run-finished')!.run_id;
    const lastSeq = Math.max(...before.filter((e) => e.run_id === runId).map((e) => e.seq));
    await h.ctl.notePrCreated(PR);
    const pr = h.rec.sent().find((e) => e.type === 'pr-created');
    assert.ok(pr, 'pr-created was sent');
    assert.equal(pr.run_id, runId);
    assert.equal(pr.seq, lastSeq + 1);
    assert.equal(pr.data.url, PR);
  });

  it('two PRs in a row continue the seq: +1 then +2', async () => {
    const h = await finishedRun();
    const runId = h.rec.sent().find((e) => e.type === 'run-finished')!.run_id;
    const lastSeq = Math.max(...h.rec.sent().filter((e) => e.run_id === runId).map((e) => e.seq));
    await Promise.all([h.ctl.notePrCreated(PR), h.ctl.notePrCreated(PR + '8')]);
    const seqs = h.rec.sent().filter((e) => e.type === 'pr-created').map((e) => e.seq).sort((a, b) => a - b);
    assert.deepEqual(seqs, [lastSeq + 1, lastSeq + 2]);
  });

  it('attribution: a later run (a playTask that keeps the runner run id, or an unrelayed one) gets no PR on the earlier run', async () => {
    let on = true;
    const h = await finishedRun({ enabled: () => on });
    // A playTask run: same plan, no new runner run id; the controller still counts it.
    on = false;
    h.start(['t-1']);
    setState(h.runner, 'idle');
    on = true;
    await h.ctl.notePrCreated(PR);
    assert.equal(h.rec.sent().filter((e) => e.type === 'pr-created').length, 0);
  });

  it('attribution: a PR made while a run is in progress is not attached to the previous run', async () => {
    const h = await finishedRun();
    h.start();
    await h.ctl.notePrCreated(PR);
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().filter((e) => e.type === 'run-finished').length === 2);
    assert.equal(h.rec.sent().filter((e) => e.type === 'pr-created').length, 0);
  });

  it('attribution: the PR goes to the most recent relayed run, not an earlier one', async () => {
    const h = await finishedRun();
    h.start();
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().filter((e) => e.type === 'run-finished').length === 2);
    const second = h.rec.sent().filter((e) => e.type === 'run-finished').sort((a, b) => b.at.localeCompare(a.at) || 0).map((e) => e.run_id);
    await h.ctl.notePrCreated(PR);
    const pr = h.rec.sent().find((e) => e.type === 'pr-created')!;
    const runIds = [...new Set(h.rec.sent().filter((e) => e.type === 'run-started').map((e) => e.run_id))];
    assert.equal(runIds.length, 2);
    assert.equal(pr.run_id, runIds[1], 'the later relayed run');
    void second;
  });

  it('nothing is sent with the setting off or without a key', async () => {
    let on = true;
    const h = await finishedRun({ enabled: () => on });
    on = false;
    await h.ctl.notePrCreated(PR);
    on = true;
    delete h.env.MOAG_ONOSOO_KEY;
    await h.ctl.notePrCreated(PR);
    assert.equal(h.rec.sent().filter((e) => e.type === 'pr-created').length, 0);
  });

  it('the follow-up starts only after the run\'s own close has settled', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => { release = r; });
    let holding = true;
    const h = make({
      closeDeadlineMs: 3000,
      respond: async (body) => {
        if (holding && body.events.some((e) => e.type === 'run-finished')) { await held; }
        const acked: Record<string, number> = {};
        for (const e of body.events) { acked[e.run_id] = Math.max(acked[e.run_id] ?? 0, e.seq); }
        return { status: 200, body: JSON.stringify({ acked }) };
      },
    });
    h.start();
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.calls.some((c) => c.body.events.some((e) => e.type === 'run-finished')));
    const note = h.ctl.notePrCreated(PR);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(h.rec.sent().filter((e) => e.type === 'pr-created').length, 0, 'sent before the first close settled');
    holding = false;
    release();
    await note;
    assert.equal(h.rec.sent().filter((e) => e.type === 'pr-created').length, 1);
  });

  it('notePrCreated never rejects, even when the HTTP client throws', async () => {
    let fail = false;
    const h = await finishedRun({ respond: (body) => {
      if (fail) { throw new Error('network down'); }
      const acked: Record<string, number> = {};
      for (const e of body.events) { acked[e.run_id] = Math.max(acked[e.run_id] ?? 0, e.seq); }
      return { status: 200, body: JSON.stringify({ acked }) };
    } });
    fail = true;
    await h.ctl.notePrCreated(PR);
  });

  it('the stored Anthropic key from the host secret store is redacted from relayed task output', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const hostMod = require('../../../core/host');
    const saved = hostMod.host();
    const STORED = 'plainstoredsecret' + 'Q'.repeat(12); // no known secret shape: only the exact value catches it
    hostMod.setHost({ ...saved, secret: async () => STORED });
    try {
      const h = make();
      await new Promise((r) => setTimeout(r, 20)); // the controller fetches the secret asynchronously
      h.start();
      await new Promise((r) => setTimeout(r, 20));
      const t = h.plan.playlists[0].tasks[0];
      h.runner.emit('task-started', t);
      t.status = TaskStatus.Failed;
      h.runner.emit('task-failed', t, { stdout: '', stderr: `boom ${STORED}` });
      setState(h.runner, 'idle');
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      const tail = h.rec.sent().find((e) => e.type === 'task-error-tail');
      assert.ok(tail, 'the error tail was relayed');
      assert.match(String(tail.data.tail), /boom/);
      assert.ok(!h.rec.calls.some((c) => c.raw.includes(STORED)), 'the stored key reached ONOSOO');
    } finally {
      hostMod.setHost(saved);
    }
  });

  it('playTask scope: run-meta.tasks and run-finished.total hold only the scoped task', async () => {
    const h = make();
    h.start(['t-2']);
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    const sent = h.rec.sent();
    assert.deepEqual(sent.find((e) => e.type === 'run-meta')!.data.tasks, [{ id: 't-2', name: 'Second', stage: 'Build', kind: 'agent' }]);
    assert.equal(sent.find((e) => e.type === 'run-finished')!.data.total, 1);
    assert.equal(h.plan.playlists[0].tasks.length, 2, 'the runner\'s plan is not modified');
  });

  it('a play from a later playlist: a stale Failed task in playlist 0 neither shows nor counts', async () => {
    const h = make();
    const pl1 = createPlaylist('Later');
    const t3 = createTask('Third', 'x');
    pl1.tasks.push(t3);
    h.plan.playlists.push(pl1);
    h.plan.playlists[0].tasks[0].status = TaskStatus.Failed; // left over from an earlier run
    // What TaskRunner.play(plan, 1) scopes the run to: playlists [1..end].
    h.start([t3.id]);
    h.runner.emit('task-started', t3);
    t3.status = TaskStatus.Completed;
    h.runner.emit('task-completed', t3, { stdout: '', stderr: '' });
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    const sent = h.rec.sent();
    assert.deepEqual(sent.find((e) => e.type === 'run-meta')!.data.tasks, [{ id: t3.id, name: 'Third', stage: 'Later', kind: 'agent' }]);
    const fin = sent.find((e) => e.type === 'run-finished')!.data;
    assert.deepEqual([fin.total, fin.completed, fin.failed, fin.code], [1, 1, 0, 0]);
  });

  it('cost filter: a prd-chat call gives no cost line; a task call does', async () => {
    const h = make();
    h.start();
    costLedger.record({ estimatedCost: 0.5 }, { engineId: 'claude', label: 'prd-chat' });
    costLedger.recordUnreported({ engineId: 'claude', label: 'prd-chat' });
    costLedger.record({ estimatedCost: 0.1 }, { engineId: 'claude', label: 'task' });
    setState(h.runner, 'idle');
    // After the run, no subscription is left.
    costLedger.record({ estimatedCost: 9 }, { engineId: 'claude', label: 'task' });
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    const costs = h.rec.sent().filter((e) => e.type === 'cost');
    assert.deepEqual(costs.map((c) => c.data.usd), [0.1]);
  });

  it('the device key in task-failed stderr never appears in any http body', async () => {
    const h = make();
    h.start();
    const t = h.plan.playlists[0].tasks[0];
    h.runner.emit('task-started', t);
    t.status = TaskStatus.Failed;
    h.runner.emit('task-failed', t, { stdout: '', stderr: `auth failed with ${KEY}` });
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    const tail = h.rec.sent().find((e) => e.type === 'task-error-tail');
    assert.ok(tail, 'the tail is relayed');
    assert.ok(String(tail.data.tail).includes('[REDACTED]'));
    for (const c of h.rec.calls) { assert.ok(!c.raw.includes(KEY)); }
  });

  // ─── failure paths ───

  it('401: status revoked; the next run starts again and sets on first', async () => {
    const h = make({ respond: () => ({ status: 401, body: '{"error":"unauthorized"}' }) });
    h.start();
    assert.deepEqual(h.statuses, ['on']);
    setState(h.runner, 'idle');
    await waitFor(() => h.statuses.includes('revoked'));
    assert.ok(h.logs.some((l) => l.startsWith(REVOKED_MESSAGE)));
    const before = h.statuses.length;
    h.start();
    assert.equal(h.statuses[before], 'on');
    setState(h.runner, 'idle');
  });

  it('close is not awaited: with an http that never resolves, the idle emit returns at once and live is false', () => {
    const h = make({ respond: () => new Promise<Reply>(() => undefined) });
    h.start();
    assert.equal(h.ctl.live, true);
    const t0 = Date.now();
    setState(h.runner, 'idle');
    assert.ok(Date.now() - t0 < 200);
    assert.equal(h.ctl.live, false);
  });

  it('dispose mid-run: run-finished with code 1, the hook cleared, and no listener left', async () => {
    const h = harness();
    h.start();
    assert.equal(h.runner.setTaskSettledHook.lastCall.args[0] !== null, true, 'the hook is set while live');
    h.ctl.dispose();
    assert.equal(h.runner.setTaskSettledHook.lastCall.args[0], null);
    for (const e of MAPPED_EVENTS) { assert.equal(h.runner.listenerCount(e), 0, e); }
    assert.equal(h.ctl.live, false);
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
    assert.equal(h.rec.sent().find((e) => e.type === 'run-finished')!.data.code, 1);
  });

  it('a throwing onRunRelayed does not break the run', async () => {
    const h = make({ onRunRelayed: () => { throw new Error('notice failed'); } });
    h.start();
    assert.equal(h.ctl.live, true);
    setState(h.runner, 'idle');
    await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
  });

  it('onRunRelayed receives the scoped plan', () => {
    let got: Plan | null = null;
    const h = make({ onRunRelayed: (p) => { got = p; } });
    h.start(['t-1']);
    assert.ok(got);
    assert.deepEqual((got as Plan).playlists[0].tasks.map((t) => t.id), ['t-1']);
    setState(h.runner, 'idle');
  });

  // ─── protocol v1.2: project identity in run-meta ───

  describe('project identity', () => {
    const ID_A: ProjectIdentity = { project_key: 'git:github.com/o/a', repo_url: 'https://github.com/O/A' };
    const ID_B: ProjectIdentity = { project_key: 'root:' + 'b'.repeat(40) };

    /** A fake identity cache: `known` answers peek; every within() gets its own manual promise. */
    function fakeIdentity(known: Map<string, ProjectIdentity | null> = new Map()) {
      const waits: Array<{ cwd: string; ms: number; resolve: (v: ProjectIdentity | null) => void }> = [];
      const warms: string[] = [];
      const identity = {
        peek: (cwd: string) => known.get(cwd),
        warm: (cwd: string) => { warms.push(cwd); return Promise.resolve(known.get(cwd) ?? null); },
        within: (cwd: string, ms: number) => new Promise<ProjectIdentity | null>((resolve) => { waits.push({ cwd, ms, resolve }); }),
      };
      return { identity, waits, warms, known };
    }

    const typesOf = (sent: Ev[]): string[] => [...sent].sort((a, b) => a.seq - b.seq).map((e) => e.type);

    it('a warm cache: run-meta carries the key at once, then run-started; the entry is refreshed in the background', async () => {
      const f = fakeIdentity();
      const h = make({ identity: f.identity });
      f.known.set(h.ws.dir, ID_A);
      h.start();
      setState(h.runner, 'idle');
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      const sent = h.rec.sent();
      assert.equal(sent[0].type, 'run-meta');
      assert.equal(sent[0].seq, 1);
      assert.equal(sent[0].data.project_key, 'git:github.com/o/a');
      assert.equal(sent[0].data.repo_url, 'https://github.com/O/A');
      assert.equal(sent[1].type, 'run-started');
      assert.deepEqual(f.waits, []);
      assert.deepEqual(f.warms, [h.ws.dir]);
    });

    it('a cached null (no key for this folder) starts at once with no key', async () => {
      const f = fakeIdentity();
      const h = make({ identity: f.identity });
      f.known.set(h.ws.dir, null);
      h.start();
      setState(h.runner, 'idle');
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      assert.ok(!('project_key' in h.rec.sent()[0].data));
      assert.deepEqual(f.waits, []);
    });

    it('a lookup in flight: nothing is sent until it lands; then run-meta (seq 1) and the buffered lines in order', async () => {
      const f = fakeIdentity();
      const h = make({ identity: f.identity, identityWaitMs: 1234 });
      h.start();
      assert.equal(f.waits.length, 1);
      assert.equal(f.waits[0].cwd, h.ws.dir);
      assert.equal(f.waits[0].ms, 1234);
      const t = h.plan.playlists[0].tasks[0];
      h.runner.emit('task-started', t);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(h.rec.calls.length, 0, 'nothing sent while waiting');
      const beforeResolve = new Date().toISOString();
      f.waits[0].resolve(ID_A);
      await new Promise((r) => setImmediate(r)); // the lookup settles before the run ends
      setState(h.runner, 'idle');
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      const sent = [...h.rec.sent()].sort((a, b) => a.seq - b.seq);
      assert.deepEqual(sent.map((e) => e.seq), sent.map((_e, i) => i + 1));
      assert.deepEqual(typesOf(sent), ['run-meta', 'run-started', 'state', 'task-started', 'state', 'run-finished']);
      assert.equal(sent[0].data.project_key, 'git:github.com/o/a');
      // Buffered lines keep the time they happened, not the time they were flushed.
      assert.ok(sent[1].at <= beforeResolve);
    });

    it('a real cache whose lookup never lands: after identityWaitMs the run is relayed with no key', async () => {
      const cache = new ProjectIdentityCache({ resolve: () => new Promise<ProjectIdentity | null>(() => undefined) });
      const h = make({ identity: cache, identityWaitMs: 50 });
      h.start();
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-started'));
      setState(h.runner, 'idle');
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      const sent = h.rec.sent();
      assert.equal(sent[0].type, 'run-meta');
      assert.ok(!('project_key' in sent[0].data));
      assert.deepEqual(typesOf(sent), ['run-meta', 'run-started', 'state', 'state', 'run-finished']);
    });

    it('a run that ends while waiting starts at once (with what the cache holds by then); a late lookup changes nothing', async () => {
      const f = fakeIdentity();
      const h = make({ identity: f.identity });
      h.start();
      f.known.set(h.ws.dir, ID_B); // landed in the cache, the within() promise not yet settled
      const t0 = Date.now();
      setState(h.runner, 'idle');
      assert.ok(Date.now() - t0 < 200);
      assert.equal(h.ctl.live, false);
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      f.waits[0].resolve(ID_A);
      await new Promise((r) => setTimeout(r, 50));
      const sent = h.rec.sent();
      assert.deepEqual(typesOf(sent), ['run-meta', 'run-started', 'state', 'state', 'run-finished']);
      assert.equal(sent.filter((e) => e.type === 'run-meta').length, 1);
      assert.equal(sent[0].data.project_key, ID_B.project_key);
    });

    it('a run that ends while waiting with nothing cached is relayed with no key', async () => {
      const f = fakeIdentity();
      const h = make({ identity: f.identity });
      h.start();
      setState(h.runner, 'idle');
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      assert.ok(!('project_key' in h.rec.sent()[0].data));
    });

    it('dispose while waiting: run-meta first, then run-finished with code 1, no listener left', async () => {
      const f = fakeIdentity();
      const h = harness({ identity: f.identity });
      h.start();
      h.ctl.dispose();
      for (const e of MAPPED_EVENTS) { assert.equal(h.runner.listenerCount(e), 0, e); }
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      const sent = h.rec.sent();
      assert.equal(typesOf(sent)[0], 'run-meta');
      assert.equal(sent.find((e) => e.type === 'run-finished')!.data.code, 1);
      f.waits[0].resolve(ID_A);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(h.rec.sent().filter((e) => e.type === 'run-meta').length, 1);
    });

    it('back-to-back runs: a late lookup of the first run never reaches the second', async () => {
      const f = fakeIdentity();
      const h = make({ identity: f.identity });
      h.start();
      setState(h.runner, 'idle');
      h.start();
      assert.equal(f.waits.length, 2);
      f.waits[0].resolve(ID_A); // the first run's, late
      await new Promise((r) => setTimeout(r, 30));
      f.waits[1].resolve(ID_B);
      await new Promise((r) => setImmediate(r)); // the lookup settles before the run ends
      setState(h.runner, 'idle');
      await waitFor(() => h.rec.sent().filter((e) => e.type === 'run-finished').length === 2);
      const metas = h.rec.sent().filter((e) => e.type === 'run-meta');
      assert.equal(metas.length, 2);
      const runs = [...new Set(h.rec.sent().map((e) => e.run_id))];
      const metaOf = (run: string) => metas.find((m) => m.run_id === run)!;
      assert.equal(metaOf(runs[0]).seq, 1);
      assert.ok(!('project_key' in metaOf(runs[0]).data), 'the first run ended before its lookup landed');
      assert.equal(metaOf(runs[1]).data.project_key, ID_B.project_key);
    });

    it('playTask scope: run-meta is still seq 1, scoped, with the key; run-started follows', async () => {
      const f = fakeIdentity();
      const h = make({ identity: f.identity });
      h.start(['t-2']);
      f.waits[0].resolve(ID_A);
      await new Promise((r) => setImmediate(r)); // the lookup settles before the run ends
      setState(h.runner, 'idle');
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      const sent = [...h.rec.sent()].sort((a, b) => a.seq - b.seq);
      assert.equal(sent[0].type, 'run-meta');
      assert.deepEqual(sent[0].data.tasks, [{ id: 't-2', name: 'Second', stage: 'Build', kind: 'agent' }]);
      assert.equal(sent[0].data.project_key, ID_A.project_key);
      assert.equal(sent[1].type, 'run-started');
    });

    it('beginRun is synchronous: the playing emit returns at once with the run live, even while the lookup hangs', () => {
      const f = fakeIdentity();
      const h = make({ identity: f.identity });
      const t0 = Date.now();
      h.start();
      assert.ok(Date.now() - t0 < 200);
      assert.equal(h.ctl.live, true);
      assert.deepEqual(h.statuses, ['on']);
      assert.equal(f.waits.length, 1);
      setState(h.runner, 'idle');
    });

    it('an identity cache that throws never disturbs the run', async () => {
      const throwing = {
        peek: () => { throw new Error('peek'); },
        warm: () => { throw new Error('warm'); },
        within: () => { throw new Error('within'); },
      };
      const h = make({ identity: throwing as unknown as HostRunRelayDeps['identity'] });
      h.start();
      setState(h.runner, 'idle');
      await waitFor(() => h.rec.sent().some((e) => e.type === 'run-finished'));
      assert.deepEqual(typesOf(h.rec.sent()), ['run-meta', 'run-started', 'state', 'state', 'run-finished']);
    });
  });
});
