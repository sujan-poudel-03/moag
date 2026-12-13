// ─── Project checks on ONOSOO-started runs ───
//
// The generated script is run for real against a real git repository, and once through a real
// TaskRunner: only the engine is a fake.

import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { buildPromptPlan } from '../../../headless/cli';
import { loadApprovedProjects } from '../../../headless/onosoo-projects';
import { applyChecks, CHECK_FIX_ROUNDS, prepareChecks, readChecksReport } from '../../../headless/remote-checks';
import { TaskStatus } from '../../../models/types';

const dirs: string[] = [];
function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moag-checks-')));
  dirs.push(d);
  return d;
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();

/** A repository whose check fails when out.txt says "bad"; `broken` makes a second check fail from the start. */
function repo(): { dir: string; sha: string } {
  const dir = tmp();
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'check.js'), "const fs=require('fs');if(fs.existsSync('out.txt')&&fs.readFileSync('out.txt','utf8').includes('bad')){console.log('out.txt is bad');process.exit(1)}\n");
  fs.writeFileSync(path.join(dir, 'broken.js'), 'process.exit(1)\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  return { dir, sha: git(dir, 'rev-parse', 'HEAD') };
}

function prepare(checks: string[], r = repo()): { r: typeof r; runDir: string; phase: (p: 'baseline' | 'after') => number } {
  const runDir = tmp();
  const prepared = prepareChecks({ checks, runDir, baselineDir: path.join(runDir, 'baselines'), projectId: 'web', startSha: r.sha });
  const phase = (p: 'baseline' | 'after'): number => {
    try {
      execFileSync(prepared.verifyCommand, { cwd: r.dir, shell: true as never, env: { ...process.env, MOAG_VERIFY_PHASE: p }, stdio: 'ignore' });
      return 0;
    } catch (err) {
      return (err as { status: number }).status;
    }
  };
  return { r, runDir, phase };
}

const report = (runDir: string): ReturnType<typeof readChecksReport> => readChecksReport(runDir, (t) => t);

describe('remote checks', function () {
  this.timeout(60_000);
  after(() => { for (const d of dirs) { fs.rmSync(d, { recursive: true, force: true }); } });

  it('skips the checks when the run changed nothing', () => {
    const c = prepare(['node check.js']);
    assert.equal(c.phase('baseline'), 0);
    assert.equal(c.phase('after'), 0);
    assert.deepEqual(report(c.runDir), { status: 'skipped', rounds: 0, checks: [] });
  });

  it('asks for a fix while rounds remain, then lets the work through marked as failed', () => {
    const c = prepare(['node check.js']);
    c.phase('baseline');
    fs.writeFileSync(path.join(c.r.dir, 'out.txt'), 'bad');
    for (let i = 0; i < CHECK_FIX_ROUNDS; i++) { assert.equal(c.phase('after'), 1); }
    assert.equal(c.phase('after'), 0);
    const last = report(c.runDir)!;
    assert.equal(last.status, 'failed');
    assert.equal(last.rounds, CHECK_FIX_ROUNDS);
    assert.equal(last.checks[0].result, 'failed');
    assert.match(last.checks[0].tail ?? '', /out\.txt is bad/);
  });

  it('does not ask the agent to fix a check that already failed before the change', () => {
    const c = prepare(['node broken.js', 'node check.js']);
    c.phase('baseline');
    fs.writeFileSync(path.join(c.r.dir, 'out.txt'), 'good');
    assert.equal(c.phase('after'), 0);
    assert.deepEqual(report(c.runDir)!.checks.map((x) => x.result), ['failed-before', 'passed']);
    assert.equal(report(c.runDir)!.status, 'failed');
  });

  it('a real runner sends a failing change back to the engine and completes once the checks pass', async () => {
    const r = repo();
    const c = prepare(['node check.js'], r);
    const prompts: string[] = [];
    const engine = {
      id: 'claude',
      displayName: 'Fake',
      runTask: async (opts: { prompt: string }) => {
        prompts.push(opts.prompt);
        fs.writeFileSync(path.join(r.dir, 'out.txt'), prompts.length === 1 ? 'bad' : 'good');
        return { stdout: 'ok', stderr: '', exitCode: 0, durationMs: 1 };
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { TaskRunner } = require('proxyquire').noCallThru()('../../../runner/runner', { '../adapters/index': { getEngine: () => engine } });
    const history = { add: () => undefined, getAll: () => [], getForTask: () => [], getThread: () => [], clear: () => undefined, onDidChange: () => undefined };
    const plan = buildPromptPlan('Write out.txt', 'claude');
    plan.playlists[0].tasks[0].cwd = r.dir;
    const script = path.join(c.runDir, 'moag-checks.cjs');
    applyChecks(plan, `"${process.execPath}" "${script}"`);

    const runner = new TaskRunner(history);
    await runner.play(plan);
    sinon.restore();

    assert.equal(plan.playlists[0].tasks[0].status, TaskStatus.Completed);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /out\.txt is bad/);
    assert.equal(report(c.runDir)!.status, 'passed');
    assert.equal(report(c.runDir)!.rounds, 1);
  });

  it('reads checks from projects.json and drops a bad list whole', () => {
    const state = tmp();
    const good = repo().dir;
    const bad = repo().dir;
    fs.writeFileSync(path.join(state, 'projects.json'), JSON.stringify({
      version: 1,
      projects: [
        { id: 'a', name: 'A', path: good, checks: ['npm run lint', ' npm test '] },
        { id: 'b', name: 'B', path: bad, checks: ['npm test', ''] },
      ],
    }));
    const loaded = loadApprovedProjects(state);
    assert.deepEqual(loaded.projects.map((p) => p.checks), [['npm run lint', 'npm test'], undefined]);
    assert.equal(loaded.errors.length, 1);
    assert.match(loaded.errors[0], /^b: checks/);
  });
});
