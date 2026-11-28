// ─── Restore (protocol v1.3) ───

import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BranchGit, spawnBranchGit } from '../../../headless/remote-branch';
import { checkedOutBranches, restoreCommitMessage, restoreRunBranch } from '../../../headless/remote-restore';

function tmp(prefix = 'moag-restore-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
}

function commit(cwd: string, file: string, text: string): string {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', `${file}=${text}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** A repo on main with moag/x holding three versions: v1 (run-1's tip), v2 (run-2's tip), v3. */
function repo(): { dir: string; v1: string; v2: string; v3: string } {
  const dir = tmp();
  git(dir, 'init', '-q', '-b', 'main');
  // The repository's own identity, so commit-tree does not need the fallback.
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'commit.gpgsign', 'false');
  commit(dir, 'base.txt', 'base');
  git(dir, 'checkout', '-q', '-b', 'moag/x');
  const v1 = commit(dir, 'app.txt', 'one');
  const v2 = commit(dir, 'app.txt', 'two');
  fs.writeFileSync(path.join(dir, 'extra.txt'), 'added in v3');
  const v3 = commit(dir, 'app.txt', 'three');
  git(dir, 'checkout', '-q', 'main');
  return { dir, v1, v2, v3 };
}

const req = (dir: string, branchTip: string, over: Record<string, unknown> = {}) =>
  ({ projectPath: dir, branch: 'moag/x', branchTip, runId: 'run-1', branchPrefix: 'moag/', ...over });

describe('restore — git plumbing in a real repository', () => {
  it('writes ONE new commit on top whose files are exactly the old tip\'s, with the contract\'s message', async () => {
    const { dir, v1, v3 } = repo();
    const out = await restoreRunBranch(req(dir, v1), spawnBranchGit);
    assert.equal(out.ok, true);
    if (!out.ok) { return; }
    assert.equal(out.changed, true);
    assert.equal(git(dir, 'rev-parse', 'refs/heads/moag/x'), out.newTip);
    assert.equal(git(dir, 'rev-parse', `${out.newTip}^`), v3, 'the parent is the tip it replaced: nothing rewritten');
    assert.equal(git(dir, 'rev-parse', `${out.newTip}^{tree}`), git(dir, 'rev-parse', `${v1}^{tree}`));
    assert.equal(git(dir, 'log', '-1', '--format=%s', out.newTip), restoreCommitMessage('run-1'));
    assert.equal(restoreCommitMessage('run-1'), 'Restore to the version from run run-1');
    // The person's folder never moved: still on main, clean.
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(git(dir, 'status', '--porcelain'), '');
  });

  it('a later restore undoes an earlier one (restore v1, then restore v3)', async () => {
    const { dir, v1, v3 } = repo();
    const a = await restoreRunBranch(req(dir, v1), spawnBranchGit);
    assert.equal(a.ok, true);
    const b = await restoreRunBranch(req(dir, v3, { runId: 'run-3' }), spawnBranchGit);
    assert.equal(b.ok && b.changed, true);
    assert.equal(git(dir, 'rev-parse', 'refs/heads/moag/x^{tree}'), git(dir, 'rev-parse', `${v3}^{tree}`));
    assert.equal(git(dir, 'rev-list', '--count', 'main..moag/x'), '5');
  });

  it('restoring to the files the branch already has writes nothing', async () => {
    const { dir, v3 } = repo();
    const out = await restoreRunBranch(req(dir, v3), spawnBranchGit);
    assert.deepEqual(out, { ok: true, newTip: v3, changed: false });
  });

  it('refuses when the branch is checked out in the project folder', async () => {
    const { dir, v1, v3 } = repo();
    git(dir, 'checkout', '-q', 'moag/x');
    const out = await restoreRunBranch(req(dir, v1), spawnBranchGit);
    assert.equal(out.ok, false);
    if (out.ok) { return; }
    assert.equal(out.refused, true);
    assert.match(out.message, /checked out/);
    assert.equal(git(dir, 'rev-parse', 'refs/heads/moag/x'), v3, 'untouched');
  });

  it('refuses when the branch is checked out in another worktree', async () => {
    const { dir, v1, v3 } = repo();
    const wt = path.join(tmp('moag-restore-wt-'), 'wt');
    git(dir, 'worktree', 'add', '-q', wt, 'moag/x');
    const out = await restoreRunBranch(req(dir, v1), spawnBranchGit);
    assert.equal(out.ok, false);
    assert.match((out as { message: string }).message, /checked out/);
    assert.equal(git(dir, 'rev-parse', 'refs/heads/moag/x'), v3);
  });

  it('a detached worktree at the tip (the preview checkout) does not block a restore', async () => {
    const { dir, v1, v3 } = repo();
    const wt = path.join(tmp('moag-restore-wt-'), 'preview');
    git(dir, 'worktree', 'add', '-q', '--detach', wt, v3);
    const out = await restoreRunBranch(req(dir, v1), spawnBranchGit);
    assert.equal(out.ok && out.changed, true);
  });

  it('refuses when the branch no longer contains the run\'s commit (history replaced)', async () => {
    const { dir, v2 } = repo();
    git(dir, 'branch', '-f', 'moag/x', 'main');
    const out = await restoreRunBranch(req(dir, v2), spawnBranchGit);
    assert.equal(out.ok, false);
    assert.equal((out as { refused: boolean }).refused, true);
    assert.match((out as { message: string }).message, /no longer contains/);
  });

  it('refuses a missing branch, an unknown commit, and a branch outside the MOAG prefix', async () => {
    const { dir, v1 } = repo();
    const gone = await restoreRunBranch(req(dir, v1, { branch: 'moag/gone' }), spawnBranchGit);
    assert.match((gone as { message: string }).message, /no longer exists/);
    const unknown = await restoreRunBranch(req(dir, 'e'.repeat(40)), spawnBranchGit);
    assert.match((unknown as { message: string }).message, /no longer in the project/);
    const foreign = await restoreRunBranch(req(dir, v1, { branch: 'main' }), spawnBranchGit);
    assert.equal(foreign.ok, false);
    const bad = await restoreRunBranch(req(dir, 'not-a-sha'), spawnBranchGit);
    assert.match((bad as { message: string }).message, /did not leave a version/);
  });

  it('compare-and-swap: a branch that moved between the read and the write is left alone', async () => {
    const { dir, v1 } = repo();
    // Move the branch just before update-ref runs, as a run's import landing at that moment would.
    let moved = '';
    const g: BranchGit = async (args, cwd) => {
      if (args.includes('update-ref') && !moved) {
        git(dir, 'checkout', '-q', 'moag/x');
        moved = commit(dir, 'app.txt', 'four');
        git(dir, 'checkout', '-q', 'main');
      }
      return spawnBranchGit(args, cwd);
    };
    const out = await restoreRunBranch(req(dir, v1), g);
    assert.equal(out.ok, false);
    assert.match((out as { message: string }).message, /changed while it was being restored/);
    assert.equal(git(dir, 'rev-parse', 'refs/heads/moag/x'), moved);
  });

  it('a repository with no identity of its own still gets its restore commit (signed as MOAG)', async () => {
    const { dir, v1 } = repo();
    git(dir, 'config', '--unset', 'user.email');
    git(dir, 'config', '--unset', 'user.name');
    // Hide any global identity too.
    const g: BranchGit = (args, cwd) => {
      const prev = { h: process.env.HOME, u: process.env.USERPROFILE, x: process.env.XDG_CONFIG_HOME, n: process.env.GIT_CONFIG_NOSYSTEM, gg: process.env.GIT_CONFIG_GLOBAL };
      const empty = tmp('moag-restore-home-');
      process.env.GIT_CONFIG_GLOBAL = path.join(empty, 'none');
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      const p = spawnBranchGit(args, cwd);
      process.env.GIT_CONFIG_GLOBAL = prev.gg; if (prev.gg === undefined) { delete process.env.GIT_CONFIG_GLOBAL; }
      process.env.GIT_CONFIG_NOSYSTEM = prev.n; if (prev.n === undefined) { delete process.env.GIT_CONFIG_NOSYSTEM; }
      return p;
    };
    const out = await restoreRunBranch(req(dir, v1), g);
    assert.equal(out.ok && out.changed, true);
  });
});

describe('restore — worktree list parsing', () => {
  it('collects every checked-out branch and ignores detached worktrees', () => {
    const porcelain = [
      'worktree /home/me/web', 'HEAD ' + 'a'.repeat(40), 'branch refs/heads/main', '',
      'worktree /home/me/.config/moag/local-runner/previews/web', 'HEAD ' + 'b'.repeat(40), 'detached', '',
      'worktree C:/Users/me/wt', 'HEAD ' + 'c'.repeat(40), 'branch refs/heads/moag/x', '',
    ].join('\r\n');
    assert.deepEqual([...checkedOutBranches(porcelain)], ['refs/heads/main', 'refs/heads/moag/x']);
  });
});
