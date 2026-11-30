// ─── Version commands (protocol 1.3): revert-version and publish ───
//
// No AI engine and no network. revert-version runs against REAL temporary git repositories (a bare "origin" and a
// project clone); the pull-request step and every `gh` call are FAKES, so nothing here proves GitHub's behaviour.
// The host tests at the bottom drive CommandHost with those same fakes.

import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CommandHost, createCommandHost, SupervisorLike, SupervisorRequest } from '../../../headless/onosoo-commands';
import type { Capabilities, CommandResult, PolledCommand, ResultOutcome } from '../../../headless/onosoo-control';
import { OnosooControl, sanitizeResultData } from '../../../headless/onosoo-control';
import { loadApprovedProjects } from '../../../headless/onosoo-projects';
import type { ApprovedProject, ApprovedProjects } from '../../../headless/onosoo-projects';
import { RemoteAudit } from '../../../headless/remote-audit';
import { BUSY, validatePayload } from '../../../headless/remote-commands';
import { GitResult, realDeliveryDeps } from '../../../headless/remote-delivery';
import { RemoteLedger } from '../../../headless/remote-ledger';
import { RemoteRuns } from '../../../headless/remote-runs';
import { publishVersion, revertVersion, VersionDeps } from '../../../headless/remote-versions';
import type { PrOutcome, PrRequest } from '../../../utils/pr';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const real = (p: string): string => fs.realpathSync(p);

interface Repo { root: string; project: string; origin: string; work: string }

/**
 * origin (bare) + project clone on `main`. Versions: moag/v1 (a.txt "one"), moag/v2 (a.txt "two", b.txt),
 * moag/v3 (a.txt "three"); the project's checkout stays on main.
 */
function makeRepo(): Repo {
  const root = real(fs.mkdtempSync(path.join(os.tmpdir(), 'moag-versions-')));
  const origin = path.join(root, 'origin.git');
  const project = path.join(root, 'project');
  git(root, 'init', '-q', '--bare', origin);
  fs.mkdirSync(project);
  git(project, 'init', '-q', '-b', 'main');
  git(project, 'config', 'user.email', 't@example.com');
  git(project, 'config', 'user.name', 'T');
  git(project, 'config', 'commit.gpgsign', 'false');
  git(project, 'remote', 'add', 'origin', origin);
  const commit = (file: string, text: string, msg: string): void => {
    fs.writeFileSync(path.join(project, file), text);
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', msg);
  };
  commit('base.txt', 'base\n', 'base');
  git(project, 'push', '-q', 'origin', 'main');
  git(project, 'checkout', '-q', '-b', 'moag/v1');
  commit('a.txt', 'one\n', 'v1');
  git(project, 'checkout', '-q', '-b', 'moag/v2');
  commit('a.txt', 'two\n', 'v2 a');
  commit('b.txt', 'bee\n', 'v2 b');
  git(project, 'checkout', '-q', '-b', 'moag/v3');
  commit('a.txt', 'three\n', 'v3');
  git(project, 'checkout', '-q', '-b', 'moag/side', 'main');
  commit('side.txt', 'side\n', 'side');
  git(project, 'checkout', '-q', 'main');
  return { root, project, origin, work: path.join(root, 'state', 'remote', 'versions') };
}

interface Fakes { deps: VersionDeps; gitCalls: string[][]; ghCalls: string[][]; prs: PrRequest[] }

/** Real git (the same hooks-off runner delivery uses); FAKE gh and pull-request creation. */
function fakes(repo: Repo, over: {
  gh?: (args: string[]) => GitResult; pr?: PrOutcome; git?: (args: string[], cwd: string) => Promise<GitResult> | undefined;
} = {}): Fakes {
  const gitCalls: string[][] = [];
  const ghCalls: string[][] = [];
  const prs: PrRequest[] = [];
  const deps: VersionDeps = {
    workRoot: repo.work,
    git: async (args, cwd) => { gitCalls.push(args); return (await over.git?.(args, cwd)) ?? realDeliveryDeps.git(args, cwd); },
    openPr: (req) => { prs.push(req); return over.pr ?? { ok: true, url: 'https://github.com/o/r/pull/9' }; },
    gh: async (args) => { ghCalls.push(args); return over.gh ? over.gh(args) : { ok: true, stdout: '' }; },
  };
  return { deps, gitCalls, ghCalls, prs };
}

const proj = (repo: Repo, over: Partial<ApprovedProject> = {}): ApprovedProject =>
  ({ id: 'web', name: 'Web', kinds: [], path: repo.project, delivery: 'draft-pr', prBase: 'main', ...over });

const revert = (repo: Repo, f: Fakes, over: Partial<ApprovedProject> = {}, to = 'moag/v1', from = 'moag/v3') =>
  revertVersion({ project: proj(repo, over), branchPrefix: 'moag/', toBranch: to, fromBranch: from, commandId: 'c0ffee00-1111' }, f.deps);

const branches = (cwd: string): string[] => git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/moag/').split('\n').filter(Boolean).sort();

describe('revert-version (real temporary git repos, fake gh)', () => {
  let repo: Repo;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { try { fs.rmSync(repo.root, { recursive: true, force: true }); } catch { /* best effort */ } });

  it('makes a branch whose tree is the old version, pushes it, opens a draft PR, and leaves the user\'s checkout alone', async () => {
    const f = fakes(repo);
    const headBefore = git(repo.project, 'rev-parse', 'HEAD');
    const out = await revert(repo, f);
    assert.equal(out.status, 'succeeded', out.message);
    const data = (out as unknown as { data: Record<string, unknown> }).data;
    assert.equal(data.branch, 'moag/revert-c0ffee00');
    assert.equal(data.base, 'main');
    assert.equal(data.pr_url, 'https://github.com/o/r/pull/9');

    // The new branch restores v1's tree exactly (a.txt back to "one", b.txt gone) in one commit.
    assert.equal(git(repo.project, 'diff', '--stat', 'moag/revert-c0ffee00', 'moag/v1'), '');
    assert.equal(git(repo.project, 'show', 'moag/revert-c0ffee00:a.txt'), 'one');
    assert.equal(git(repo.project, 'rev-list', '--count', 'moag/v3..moag/revert-c0ffee00'), '1');
    assert.equal(git(repo.project, 'log', '-1', '--format=%s', 'moag/revert-c0ffee00'), 'Go back to moag/v1');
    // History was not rewritten.
    assert.ok(git(repo.project, 'merge-base', '--is-ancestor', 'moag/v3', 'moag/revert-c0ffee00') === '');
    // Pushed to origin.
    assert.match(git(repo.origin, 'branch', '--list', 'moag/revert-c0ffee00'), /moag\/revert-c0ffee00/);
    // The user's checkout is untouched: same branch, same commit, clean, and the worktree is gone.
    assert.equal(git(repo.project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(git(repo.project, 'rev-parse', 'HEAD'), headBefore);
    assert.equal(git(repo.project, 'status', '--porcelain'), '');
    assert.equal(git(repo.project, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
    assert.deepEqual(fs.existsSync(repo.work) ? fs.readdirSync(repo.work) : [], []);
    // The PR is a draft against the configured base, from the new branch.
    assert.equal(f.prs.length, 1);
    assert.equal(f.prs[0].draft, true);
    assert.equal(f.prs[0].head, 'moag/revert-c0ffee00');
    assert.equal(f.prs[0].base, 'main');
  });

  it('never forces and pushes an explicit refspec', async () => {
    const f = fakes(repo);
    await revert(repo, f);
    const push = f.gitCalls.find((a) => a[0] === 'push');
    assert.ok(push);
    assert.deepEqual(push, ['push', '--no-verify', 'origin', 'refs/heads/moag/revert-c0ffee00:refs/heads/moag/revert-c0ffee00']);
    assert.ok(!f.gitCalls.filter((a) => a[0] === 'push').some((a) => a.some((x) => /force|^-f$|\+refs/.test(x))));
  });

  it('delivery "branch" pushes only: no pull request is opened', async () => {
    const f = fakes(repo);
    const out = await revert(repo, f, { delivery: 'branch' });
    assert.equal(out.status, 'succeeded');
    assert.equal(f.prs.length, 0);
    assert.equal('pr_url' in ((out as unknown as { data: object }).data), false);
    assert.match(git(repo.origin, 'branch', '--list', 'moag/revert-c0ffee00'), /revert/);
  });

  it('delivery off is rejected with a plain sentence and touches nothing', async () => {
    const f = fakes(repo);
    const out = await revert(repo, f, { delivery: 'off' });
    assert.deepEqual(out, { status: 'rejected', message: 'Delivery is off for this project on this machine' });
    assert.equal(f.gitCalls.length, 0);
    assert.deepEqual(branches(repo.project), ['moag/side', 'moag/v1', 'moag/v2', 'moag/v3']);
  });

  it('a dirty working tree is rejected and no branch is made', async () => {
    fs.writeFileSync(path.join(repo.project, 'scratch.txt'), 'mine');
    const out = await revert(repo, fakes(repo));
    assert.equal(out.status, 'rejected');
    assert.match(out.message, /not saved yet/);
    assert.ok(!branches(repo.project).some((b) => b.includes('revert')));
  });

  it('versions that are not one after the other (not an ancestor) are rejected', async () => {
    const out = await revert(repo, fakes(repo), {}, 'moag/side', 'moag/v3');
    assert.equal(out.status, 'rejected');
    assert.match(out.message, /not one after the other/);
    // Going "back" to a LATER version is not a line either.
    const out2 = await revert(repo, fakes(repo), {}, 'moag/v3', 'moag/v1');
    assert.equal(out2.status, 'rejected');
  });

  it('the same version, a branch outside the prefix, and a missing branch are all rejected', async () => {
    assert.equal((await revert(repo, fakes(repo), {}, 'moag/v2', 'moag/v2')).status, 'rejected');
    const outside = await revert(repo, fakes(repo), {}, 'main', 'moag/v3');
    assert.equal(outside.status, 'rejected');
    assert.match(outside.message, /MOAG's own versions/);
    const missing = await revert(repo, fakes(repo), {}, 'moag/v1', 'moag/ghost');
    assert.equal(missing.status, 'rejected');
    assert.match(missing.message, /not on this PC/);
    assert.equal((await revert(repo, fakes(repo), {}, 'moag/v1', 'moag/v3\nx')).status, 'rejected');
  });

  it('a folder that is not a git repository is rejected', async () => {
    const plain = path.join(repo.root, 'plain');
    fs.mkdirSync(plain);
    const out = await revert(repo, fakes(repo), { path: plain });
    assert.equal(out.status, 'rejected');
    assert.match(out.message, /not a git repository/);
  });

  it('a conflict aborts cleanly: failed with the files named, and no branch, worktree or remote branch is left (conflict is FORCED by reverting only an older commit)', async () => {
    const v2a = git(repo.project, 'rev-parse', 'moag/v2~1');
    // Real git, but the range revert is replaced by reverting one early commit that later work touched.
    const f = fakes(repo, {
      git: (args, cwd) => (args[0] === 'revert' && args[1] === '--no-commit' ? realDeliveryDeps.git(['revert', '--no-commit', v2a], cwd) : undefined),
    });
    const out = await revert(repo, f);
    assert.deepEqual(out, { status: 'failed', message: 'Going back conflicts with later changes in a.txt. Nothing was changed.' });
    assert.deepEqual(branches(repo.project), ['moag/side', 'moag/v1', 'moag/v2', 'moag/v3']);
    assert.equal(git(repo.origin, 'branch', '--list', 'moag/revert*'), '');
    assert.equal(git(repo.project, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
    assert.deepEqual(fs.existsSync(repo.work) ? fs.readdirSync(repo.work) : [], []);
    assert.equal(git(repo.project, 'status', '--porcelain'), '');
    assert.equal(f.prs.length, 0);
  });

  it('a failed push cleans up everything and says so', async () => {
    git(repo.project, 'remote', 'set-url', 'origin', path.join(repo.root, 'nowhere.git'));
    const f = fakes(repo);
    const out = await revert(repo, f);
    assert.equal(out.status, 'failed');
    assert.match(out.message, /could not be pushed/);
    assert.match(out.message, /Nothing was changed\.$/);
    assert.ok(!branches(repo.project).some((b) => b.includes('revert')));
    assert.equal(f.prs.length, 0);
  });

  it('a pull request that cannot be opened still reports the pushed branch, without a link', async () => {
    const f = fakes(repo, { pr: { ok: false, reason: 'gh-missing', message: 'Install the GitHub CLI' } });
    const out = await revert(repo, f);
    assert.equal(out.status, 'succeeded');
    assert.match(out.message, /pull request could not be opened/);
    assert.equal('pr_url' in ((out as unknown as { data: object }).data), false);
  });

  it('a pull request link that is not https is never reported', async () => {
    const out = await revert(repo, fakes(repo, { pr: { ok: true, url: 'http://evil.example/x' } }));
    assert.equal('pr_url' in ((out as unknown as { data: object }).data), false);
  });
});

describe('publish (fake gh)', () => {
  const repo: Repo = { root: '', project: '/p', origin: '', work: '' };
  const pr = (over: Record<string, unknown> = {}) => JSON.stringify([{ number: 12, baseRefName: 'main', isDraft: false, url: 'https://github.com/o/r/pull/12', ...over }]);
  const run = (f: Fakes, over: Partial<ApprovedProject> = {}, branch = 'moag/feat-1') =>
    publishVersion({ project: proj(repo, { publish: 'merge', ...over }), branchPrefix: 'moag/', branch }, f.deps);
  const ghWith = (list: string, others: (args: string[]) => GitResult = () => ({ ok: true, stdout: '' })) => fakes(repo, {
    gh: (args) => (args[1] === 'list' ? { ok: true, stdout: list } : others(args)),
  });

  it('is rejected unless projects.json opted in (publish absent)', async () => {
    const f = ghWith(pr());
    const out = await publishVersion({ project: proj(repo), branchPrefix: 'moag/', branch: 'moag/feat-1' }, f.deps);
    assert.deepEqual(out, { status: 'rejected', message: 'Publishing is off for this project on this machine' });
    assert.equal(f.ghCalls.length, 0);
  });

  it('is rejected when no base branch is configured', async () => {
    const f = ghWith(pr());
    const out = await run(f, { prBase: undefined });
    assert.deepEqual(out, { status: 'rejected', message: 'No base branch is configured for this project' });
    assert.equal(f.ghCalls.length, 0);
  });

  it('is rejected for a branch outside the prefix', async () => {
    const f = ghWith(pr());
    assert.equal((await run(f, {}, 'main')).status, 'rejected');
    assert.equal(f.ghCalls.length, 0);
  });

  it('is rejected when the pull request targets another base', async () => {
    const f = ghWith(pr({ baseRefName: 'release' }));
    const out = await run(f);
    assert.equal(out.status, 'rejected');
    assert.match(out.message, /"release", not "main"/);
    assert.ok(!f.ghCalls.some((a) => a[1] === 'merge'));
  });

  it('is rejected when the branch has no open pull request', async () => {
    const out = await run(ghWith('[]'));
    assert.equal(out.status, 'rejected');
    assert.match(out.message, /no open pull request/);
  });

  it('asks gh for the branch\'s open pull request with the exact invocation', async () => {
    const f = ghWith(pr());
    await run(f);
    assert.deepEqual(f.ghCalls[0], ['pr', 'list', '--head', 'moag/feat-1', '--json', 'number,baseRefName,isDraft,url', '--state', 'open']);
  });

  it('marks a draft ready and then merges it, with a plain --merge (no --admin, no --auto)', async () => {
    const f = ghWith(pr({ isDraft: true }));
    const out = await run(f);
    assert.deepEqual(out, {
      status: 'succeeded', message: 'Merged into main.',
      data: { branch: 'moag/feat-1', base: 'main', merged: true, pr_url: 'https://github.com/o/r/pull/12' },
    });
    assert.deepEqual(f.ghCalls.slice(1), [['pr', 'ready', '12'], ['pr', 'merge', '12', '--merge']]);
    assert.ok(!f.ghCalls.flat().some((a) => /admin|auto|delete|force/.test(a)));
  });

  it('merges a pull request that is already ready without touching its draft state', async () => {
    const f = ghWith(pr());
    const out = await run(f);
    assert.equal(out.status, 'succeeded');
    assert.deepEqual(f.ghCalls.slice(1), [['pr', 'merge', '12', '--merge']]);
  });

  it('passes the reason through when checks are failing, reports merged:false, and puts a draft back', async () => {
    const f = ghWith(pr({ isDraft: true }), (a) => (a[1] === 'merge' ? { ok: false, message: 'X Pull request #12 is not mergeable: required status checks have not passed.\nusage...' } : { ok: true, stdout: '' }));
    const out = await run(f);
    assert.equal(out.status, 'failed');
    assert.match(out.message, /required status checks have not passed/);
    assert.equal((out as unknown as { data: { merged: boolean } }).data.merged, false);
    assert.deepEqual(f.ghCalls[f.ghCalls.length - 1], ['pr', 'ready', '12', '--undo']);
  });

  it('a gh that cannot list pull requests is a failure, not a merge', async () => {
    const f = fakes(repo, { gh: () => ({ ok: false, message: 'gh: command not found' }) });
    const out = await run(f);
    assert.equal(out.status, 'failed');
    assert.equal((out as unknown as { data: { merged: boolean } }).data.merged, false);
  });

  it('unreadable gh output fails closed', async () => {
    assert.equal((await run(ghWith('not json'))).status, 'failed');
    assert.equal((await run(ghWith('[{"number":"x"}]'))).status, 'failed');
  });
});

describe('payloads, result data and projects.json (no git)', () => {
  it('validatePayload reads both new kinds and demands confirm: true for publish', () => {
    assert.deepEqual(validatePayload('revert-version', { project_id: 'web', to_branch: 'moag/a', from_branch: 'moag/b', extra: 1 }),
      { ok: true, value: { kind: 'revert-version', payload: { project_id: 'web', to_branch: 'moag/a', from_branch: 'moag/b' } } });
    assert.equal(validatePayload('revert-version', { project_id: 'web', to_branch: 'moag/a' }).ok, false);
    assert.equal(validatePayload('publish', { project_id: 'web', branch: 'moag/a', confirm: true }).ok, true);
    for (const confirm of [undefined, false, 'true', 1]) {
      assert.equal(validatePayload('publish', { project_id: 'web', branch: 'moag/a', confirm }).ok, false, String(confirm));
    }
  });

  it('an unknown future kind is still rejected', () => {
    const v = validatePayload('deploy', { project_id: 'web' });
    assert.equal(v.ok, false);
    assert.match((v as { message: string }).message, /does not handle "deploy"/);
  });

  it('result data keeps only branch, base, https pr_url and merged', () => {
    assert.deepEqual(sanitizeResultData({ branch: 'moag/x', base: 'main', pr_url: 'https://h/p/1', merged: true, secret: 'no', path: '/home/me' }),
      { branch: 'moag/x', base: 'main', pr_url: 'https://h/p/1', merged: true });
    assert.equal(sanitizeResultData({ pr_url: 'http://h/p/1', other: 1 }), undefined);
    assert.equal(sanitizeResultData('x'), undefined);
  });

  it('the control client posts data with a result, and nothing but the known fields', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const control = new OnosooControl({
      config: { endpoint: 'https://x.test/functions/v1/builds/events', key: 'k', deviceId: 'd', stateDir: '/s' } as never,
      http: async (req) => { calls.push({ url: req.url, body: JSON.parse(req.body) }); return { status: 200, body: '{}' }; },
      stderr: () => undefined,
    });
    assert.equal(await control.postResult('abcd', { status: 'succeeded', message: 'ok', data: { branch: 'moag/r', merged: true, evil: 'x' } as never }), 'delivered');
    assert.deepEqual(calls[0].body, { status: 'succeeded', message: 'ok', data: { branch: 'moag/r', merged: true } });
  });

  describe('projects.json "publish"', () => {
    let state: string;
    let repoDir: string;
    beforeEach(() => {
      state = real(fs.mkdtempSync(path.join(os.tmpdir(), 'moag-pubstate-')));
      repoDir = real(fs.mkdtempSync(path.join(os.tmpdir(), 'moag-pubrepo-')));
      fs.mkdirSync(path.join(repoDir, '.git'));
    });
    afterEach(() => { fs.rmSync(state, { recursive: true, force: true }); fs.rmSync(repoDir, { recursive: true, force: true }); });
    const load = (publish: unknown): ApprovedProjects => {
      fs.writeFileSync(path.join(state, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'web', name: 'Web', path: repoDir, ...(publish === undefined ? {} : { publish }) }] }));
      return loadApprovedProjects(state);
    };

    it('only the exact string "merge" turns it on; anything else leaves it off and says why', () => {
      assert.equal(load('merge').projects[0].publish, 'merge');
      assert.equal(load(undefined).projects[0].publish, undefined);
      assert.equal(load('off').projects[0].publish, undefined);
      assert.deepEqual(load('off').errors, []);
      for (const bad of [true, 'yes', 'Merge', 1, null]) {
        const r = load(bad);
        assert.equal(r.projects[0].publish, undefined, String(bad));
        assert.match(r.errors.join(' '), /publish must be "merge"/);
      }
    });
  });
});

// ─── CommandHost ───

class FakeControl {
  revoked = false;
  polls: Array<PolledCommand[]> = [];
  results: Array<{ id: string; result: CommandResult }> = [];
  caps: Capabilities[] = [];
  async poll(): Promise<PolledCommand[]> { return this.polls.shift() ?? []; }
  async postResult(id: string, result: CommandResult): Promise<ResultOutcome> { this.results.push({ id, result }); return 'delivered'; }
  async sendCapabilities(caps: Capabilities): Promise<boolean> { this.caps.push(JSON.parse(JSON.stringify(caps))); return true; }
}

class IdleSupervisor implements SupervisorLike {
  readonly exit = new Promise<never>(() => undefined);
  constructor(readonly req: SupervisorRequest) {}
  get runId(): string { return this.req.record.runId; }
  start(): void { void Promise.resolve().then(() => this.req.onStarted(this.runId)); }
  async stop(): Promise<never> { return this.exit; }
}

describe('CommandHost and the version commands (fakes: git is real only where a test says so)', () => {
  let repo: Repo;
  beforeEach(() => { repo = makeRepo(); });
  afterEach(() => { try { fs.rmSync(repo.root, { recursive: true, force: true }); } catch { /* best effort */ } });

  function host(over: { projects?: ApprovedProject[]; withDeps?: boolean; f?: Fakes } = {}) {
    const stateDir = real(fs.mkdtempSync(path.join(os.tmpdir(), 'moag-hoststate-')));
    const control = new FakeControl();
    const f = over.f ?? fakes(repo);
    let current: ApprovedProjects = { remoteStart: true, dailyBudgetUsd: 20, runnerUser: 'r', errors: [], projects: over.projects ?? [proj(repo)] };
    const order: string[] = [];
    const audit = new RemoteAudit(stateDir);
    const h: CommandHost = createCommandHost({
      control, stateDir, loadProjects: () => current, platform: 'linux',
      probe: async () => ({ ok: true, uid: 1001, engines: ['claude'], mirrors: {} }),
      supervisorFactory: (req) => new IdleSupervisor(req),
      exportBundle: async () => ({ ok: true, baseSha: 'a'.repeat(40), startSha: 'a'.repeat(40), bundle: Buffer.from('B') }),
      branchExists: async () => true,
      ledger: new RemoteLedger(stateDir), audit, runs: new RemoteRuns(stateDir),
      branchPrefix: 'moag/', engineEnv: {}, newRunId: () => 'run-1',
      timers: { setTimeout: () => null, clearTimeout: () => undefined }, stderr: () => undefined,
      ...(over.withDeps === false ? {} : { versionDeps: f.deps }),
    });
    const origAppend = audit.appendOrThrow.bind(audit);
    audit.appendOrThrow = (i): void => { order.push(`${i.id}:${i.phase}`); origAppend(i); };
    return { h, control, f, stateDir, order, set: (p: ApprovedProject[]) => { current = { ...current, projects: p }; }, audit: () => new RemoteAudit(stateDir).readAll() };
  }
  const revertCmd = (id: string, over: Record<string, unknown> = {}): PolledCommand =>
    ({ id, kind: 'revert-version', payload: { project_id: 'web', to_branch: 'moag/v1', from_branch: 'moag/v3', ...over }, requested_by: 'Ana' });
  const publishCmd = (id: string, over: Record<string, unknown> = {}): PolledCommand =>
    ({ id, kind: 'publish', payload: { project_id: 'web', branch: 'moag/feat-1', confirm: true, ...over }, requested_by: 'Ana' });
  const last = (c: FakeControl, id: string): CommandResult => c.results.filter((r) => r.id === id).pop()!.result;

  it('capabilities list revert-version and plan-mode, and publish only for a machine that opted in', async () => {
    const a = host();
    await a.h.tick();
    assert.deepEqual(a.control.caps[0].commands, ['revert-version', 'plan-mode', 'retry-hint']);
    a.set([proj(repo, { publish: 'merge' })]);
    await a.h.tick();
    assert.deepEqual(a.control.caps[1].commands, ['revert-version', 'plan-mode', 'retry-hint', 'publish']);
    assert.ok(!JSON.stringify(a.control.caps).includes('"merge"'), 'the setting itself is never reported');
    assert.ok(!JSON.stringify(a.control.caps).includes(repo.project));
    // Unchanged capabilities are not resent.
    await a.h.tick();
    assert.equal(a.control.caps.length, 2);
  });

  it('a host with no git runner lists no commands and rejects the kinds plainly', async () => {
    const a = host({ withDeps: false });
    a.control.polls.push([revertCmd('c1')]);
    await a.h.tick();
    assert.equal('commands' in a.control.caps[0], false);
    assert.deepEqual(last(a.control, 'c1'), { status: 'rejected', message: 'This PC cannot run version commands.' });
  });

  it('writes the audit "received" line first, then decided and final', async () => {
    const a = host({ f: fakes(repo) });
    a.set([proj(repo, { delivery: 'off' })]);
    a.control.polls.push([revertCmd('c1')]);
    await a.h.tick();
    assert.equal(a.order[0], 'c1:received');
    assert.deepEqual(a.audit().filter((l) => l.id === 'c1').map((l) => l.phase), ['received', 'decided', 'final', 'delivered']);
    assert.deepEqual(last(a.control, 'c1'), { status: 'rejected', message: 'Delivery is off for this project on this machine' });
  });

  it('an end-to-end revert (real git, fake PR) reports succeeded with data, and runs at most once per command id', async () => {
    const a = host();
    a.control.polls.push([revertCmd('c1'), revertCmd('c1')]);
    await a.h.tick();
    assert.equal(a.control.results.filter((r) => r.id === 'c1').length, 1);
    assert.deepEqual(last(a.control, 'c1'), {
      status: 'succeeded', message: 'Opened a draft pull request that goes back to moag/v1.',
      data: { branch: 'moag/revert-c1', base: 'main', pr_url: 'https://github.com/o/r/pull/9' },
    });
    // The same id again, even after a restart-like replay, is not executed again.
    a.control.polls.push([revertCmd('c1')]);
    await a.h.tick();
    assert.equal(a.f.prs.length, 1);
  });

  it('is rejected for a project that is not approved', async () => {
    const a = host();
    a.control.polls.push([revertCmd('c1', { project_id: 'nope' })]);
    await a.h.tick();
    assert.equal(last(a.control, 'c1').status, 'rejected');
    assert.match(last(a.control, 'c1').message, /not on this PC's approved list/);
    assert.equal(a.f.gitCalls.length, 0);
  });

  it('is rejected while a remote run holds the slot (the slot is busy), for both kinds', async () => {
    const a = host({ projects: [proj(repo, { publish: 'merge' })] });
    a.control.polls.push([
      { id: 'run1', kind: 'start-run', payload: { project_id: 'web', goal: 'Add login', budget_usd: 5 } },
      revertCmd('c2'), publishCmd('c3'),
    ]);
    await a.h.tick();
    assert.deepEqual(last(a.control, 'c2'), { status: 'rejected', message: BUSY });
    assert.deepEqual(last(a.control, 'c3'), { status: 'rejected', message: BUSY });
    assert.equal(a.f.gitCalls.length, 0);
    assert.equal(a.f.ghCalls.length, 0);
  });

  it('a conflicting revert reports failed through the host and leaves no branch behind', async () => {
    const v2a = git(repo.project, 'rev-parse', 'moag/v2~1');
    const f = fakes(repo, { git: (args, cwd) => (args[0] === 'revert' && args[1] === '--no-commit' ? realDeliveryDeps.git(['revert', '--no-commit', v2a], cwd) : undefined) });
    const a = host({ f });
    a.control.polls.push([revertCmd('c1')]);
    await a.h.tick();
    assert.deepEqual(last(a.control, 'c1'), { status: 'failed', message: 'Going back conflicts with later changes in a.txt. Nothing was changed.' });
    assert.ok(!branches(repo.project).some((b) => b.includes('revert')));
  });

  it('publish through the host: opt-in off and confirm missing are rejected; a draft is readied then merged', async () => {
    const list = JSON.stringify([{ number: 5, baseRefName: 'main', isDraft: true, url: 'https://github.com/o/r/pull/5' }]);
    const f = fakes(repo, { gh: (args) => (args[1] === 'list' ? { ok: true, stdout: list } : { ok: true, stdout: '' }) });
    const off = host({ f });
    off.control.polls.push([publishCmd('p1')]);
    await off.h.tick();
    assert.deepEqual(last(off.control, 'p1'), { status: 'rejected', message: 'Publishing is off for this project on this machine' });
    assert.equal(f.ghCalls.length, 0);

    const on = host({ f, projects: [proj(repo, { publish: 'merge' })] });
    on.control.polls.push([publishCmd('p2', { confirm: undefined }), publishCmd('p3')]);
    await on.h.tick();
    assert.equal(last(on.control, 'p2').status, 'rejected');
    assert.match(last(on.control, 'p2').message, /needs to be confirmed/);
    assert.deepEqual(last(on.control, 'p3'), {
      status: 'succeeded', message: 'Merged into main.',
      data: { branch: 'moag/feat-1', base: 'main', merged: true, pr_url: 'https://github.com/o/r/pull/5' },
    });
    assert.deepEqual(f.ghCalls.slice(1), [['pr', 'ready', '5'], ['pr', 'merge', '5', '--merge']]);
  });

  it('an unknown future kind is still rejected by the host', async () => {
    const a = host();
    a.control.polls.push([{ id: 'u1', kind: 'deploy', payload: { project_id: 'web' } }]);
    await a.h.tick();
    assert.equal(last(a.control, 'u1').status, 'rejected');
    assert.match(last(a.control, 'u1').message, /does not handle "deploy"/);
  });
});
