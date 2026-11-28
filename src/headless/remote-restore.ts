// ─── Restore: put a run's branch back to how an earlier run left it (protocol v1.3) ───
//
// "Go back to the version from that message" in ONOSOO's Dev thread. The machine knows the commit a
// finished run left behind (`branchTip` in its run record); restoring writes ONE new commit on top of
// the branch whose files are exactly that commit's files. Nothing is rewritten: the restore is itself
// undone by restoring a later run, and a pushed branch only ever fast-forwards.
//
// Plumbing only, in the project repository, never a checkout:
//   rev-parse            the branch's current tip, and the old commit's tree;
//   merge-base           the old commit is still part of the branch (else the history was replaced);
//   worktree list        the branch is not checked out anywhere (the person's folder or a worktree):
//                        moving it under a working tree would leave that tree out of step;
//   commit-tree          the new commit, parent = the current tip;
//   update-ref <new> <old>  compare-and-swap: a branch that moved meanwhile is left alone.
// No engine runs and nothing is spent. Imports nothing that loads `vscode`.

import type { BranchGit } from './remote-branch';
import { isRunBranch, SAFE_GIT_FLAGS } from './remote-branch';

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Used only when the repository has no identity of its own, so commit-tree does not fail on a fresh PC. */
const FALLBACK_IDENTITY = ['-c', 'user.name=MOAG', '-c', 'user.email=moag@localhost'];

export interface RestoreRequest {
  projectPath: string;
  branch: string;
  /** The commit to restore to: the run's own tip. */
  branchTip: string;
  runId: string;
  branchPrefix: string;
}

export type RestoreOutcome =
  /** `changed` false: the branch already had exactly those files, so no commit was written. */
  | { ok: true; newTip: string; changed: boolean }
  /** `refused` → the command's `rejected`; otherwise `failed`. */
  | { ok: false; refused: boolean; message: string };

export function restoreCommitMessage(runId: string): string {
  return `Restore to the version from run ${runId}`;
}

/** Branch names (refs/heads/…) checked out in any worktree, from `git worktree list --porcelain`. */
export function checkedOutBranches(porcelain: string): Set<string> {
  const out = new Set<string>();
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.startsWith('branch ')) { out.add(line.slice('branch '.length).trim()); }
  }
  return out;
}

async function git(g: BranchGit, cwd: string, args: string[], extra: readonly string[] = []): Promise<string | null> {
  const out = await g([...SAFE_GIT_FLAGS, ...extra, ...args], cwd);
  return out === null ? null : out.toString('utf-8').trim();
}

/** Restore `branch` to the files of `branchTip`. Never throws. */
export async function restoreRunBranch(req: RestoreRequest, g: BranchGit): Promise<RestoreOutcome> {
  const refuse = (message: string): RestoreOutcome => ({ ok: false, refused: true, message });
  const fail = (message: string): RestoreOutcome => ({ ok: false, refused: false, message });
  try {
    if (!isRunBranch(req.branch, req.branchPrefix)) { return refuse(`The branch ${req.branch.slice(0, 80)} is not one of MOAG's branches, so it was not touched.`); }
    if (!SHA.test(req.branchTip)) { return refuse('This run did not leave a version behind to restore.'); }
    const ref = `refs/heads/${req.branch}`;
    const current = await git(g, req.projectPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!current || !SHA.test(current)) { return refuse(`The branch ${req.branch} no longer exists in the project on this PC.`); }
    if ((await git(g, req.projectPath, ['cat-file', '-e', `${req.branchTip}^{commit}`])) === null) {
      return refuse(`The version from this run is no longer in the project on this PC.`);
    }
    // Exit status 1 (not an ancestor) and a failure both come back as null: either way, refuse.
    if ((await git(g, req.projectPath, ['merge-base', '--is-ancestor', req.branchTip, ref])) === null) {
      return refuse(`The branch ${req.branch} no longer contains the version from this run (its history was replaced), so it was not restored.`);
    }
    const list = await git(g, req.projectPath, ['worktree', 'list', '--porcelain']);
    if (list === null) { return fail('MOAG could not check where the branch is checked out, so nothing was changed.'); }
    if (checkedOutBranches(list).has(ref)) {
      return refuse(`The branch ${req.branch} is checked out in a folder on this PC. Switch that folder to another branch, then restore again.`);
    }
    const tree = await git(g, req.projectPath, ['rev-parse', '--verify', '--quiet', `${req.branchTip}^{tree}`]);
    const currentTree = await git(g, req.projectPath, ['rev-parse', '--verify', '--quiet', `${current}^{tree}`]);
    if (!tree || !SHA.test(tree)) { return fail('The version from this run could not be read.'); }
    if (tree === currentTree) { return { ok: true, newTip: current, changed: false }; }
    const args = ['commit-tree', tree, '-p', current, '-m', restoreCommitMessage(req.runId)];
    let commit = await git(g, req.projectPath, args);
    // A repository with no user.name/user.email (a fresh PC): sign it as MOAG rather than fail.
    if (commit === null) { commit = await git(g, req.projectPath, args, FALLBACK_IDENTITY); }
    if (!commit || !SHA.test(commit)) { return fail('The restore commit could not be written.'); }
    const moved = await git(g, req.projectPath, ['update-ref', '-m', `moag: ${restoreCommitMessage(req.runId)}`, ref, commit, current]);
    if (moved === null) { return refuse(`The branch ${req.branch} changed while it was being restored, so it was left as it is. Try again.`); }
    return { ok: true, newTip: commit, changed: true };
  } catch (err) {
    return fail(`The branch could not be restored: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
  }
}
