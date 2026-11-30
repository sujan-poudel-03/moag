// ─── Version commands: go back to an earlier version, and publish a branch (protocol v1.3) ───
//
// Two commands ONOSOO can queue about a project's versions. The machine is the authority: everything ONOSOO
// said is checked again here, against this PC's own projects.json and repository.
//
//   revert-version  makes a NEW branch (`<prefix>revert-<id>`) that undoes the commits after `to_branch`,
//                   in an isolated git worktree under MOAG's state dir (the user's checkout is never touched),
//                   pushes it (explicit refspec, never force, hooks and prompts off) and opens a DRAFT pull
//                   request when the project's delivery is "draft-pr". No AI engine, no cost. History is never
//                   rewritten and nothing is deleted.
//   publish         merges the pull request of a MOAG branch into the base it already targets, only when this
//                   PC's projects.json says `"publish": "merge"` for the project. No --admin, no --auto: the
//                   repository's own checks decide, and a refusal is passed through in a short sentence.
//
// Pure of `vscode`; git and `gh` are injected (VersionDeps) so tests need no network and no real GitHub.

import * as fs from 'fs';
import * as path from 'path';

import { foreignChanges } from '../runner/git-delivery';
import { ghSync } from '../utils/gh';
import type { PrRequest } from '../utils/pr';
import type { ApprovedProject } from './onosoo-projects';
import type { ResultData } from './onosoo-control';
import {
  classifyGitFailure, DeliveryDeps, GitResult, isDeliverableBranch, realDeliveryDeps,
} from './remote-delivery';

export interface VersionDeps extends DeliveryDeps {
  /** Run `gh` in `cwd`. Never rejects. */
  gh(args: string[], cwd: string): Promise<GitResult>;
  /** The directory (under MOAG's state dir) that holds the isolated worktrees. */
  workRoot: string;
}

export type VersionOutcome =
  | { status: 'rejected'; message: string }
  | { status: 'failed' | 'succeeded'; message: string; data?: ResultData };

const rejected = (message: string): VersionOutcome => ({ status: 'rejected', message });

const MAX_FILES_SHOWN = 3;
const GH_TIMEOUT_MS = 60_000;

/** Real git (hooks, prompts and pager off) and the real `gh`. */
export function realVersionDeps(workRoot: string): VersionDeps {
  return {
    git: realDeliveryDeps.git,
    openPr: realDeliveryDeps.openPr,
    workRoot,
    gh: async (args, cwd) => {
      try {
        return { ok: true, stdout: ghSync(args, { cwd, timeout: GH_TIMEOUT_MS, env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim() };
      } catch (err) {
        const e = err as { stderr?: Buffer | string; message?: string };
        const stderr = e.stderr ? String(e.stderr).trim() : '';
        return { ok: false, message: stderr || (e.message ?? 'gh failed') };
      }
    },
  };
}

/** The first useful line of a tool's complaint, short enough for a sentence. */
function shorten(message: string, max = 200): string {
  const line = message.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^usage:/i.test(l))[0] ?? message.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const refOf = (branch: string): string => `refs/heads/${branch}`;

// ─── revert-version ───

export interface RevertRequest {
  project: ApprovedProject;
  branchPrefix: string;
  toBranch: string;
  fromBranch: string;
  /** The command id, used only to make the new branch's name unique. */
  commandId: string;
}

export async function revertVersion(req: RevertRequest, deps: VersionDeps): Promise<VersionOutcome> {
  const { project, branchPrefix, toBranch, fromBranch } = req;
  const mode = project.delivery ?? 'off';
  if (mode === 'off') { return rejected('Delivery is off for this project on this machine'); }
  for (const b of [toBranch, fromBranch]) {
    if (!isDeliverableBranch(b, branchPrefix)) {
      return rejected(`Going back only works between MOAG's own versions (${branchPrefix}…).`);
    }
  }
  if (toBranch === fromBranch) { return rejected('These are the same version, so there is nothing to go back over.'); }

  const cwd = project.path;
  const git = deps.git;
  const inside = await git(['rev-parse', '--is-inside-work-tree'], cwd);
  if (!inside.ok || inside.stdout.trim() !== 'true') { return rejected('This project\'s folder is not a git repository.'); }
  const status = await git(['status', '--porcelain'], cwd);
  if (!status.ok) { return rejected('This project\'s folder could not be checked with git.'); }
  if (foreignChanges(status.stdout).length > 0) {
    return rejected('This project has changes that are not saved yet. Save or put them aside on this PC, then try again.');
  }
  const tips: string[] = [];
  for (const b of [toBranch, fromBranch]) {
    const tip = await git(['rev-parse', '--verify', '--quiet', `${refOf(b)}^{commit}`], cwd);
    if (!tip.ok) { return rejected(`The version "${b.slice(0, 80)}" is not on this PC.`); }
    tips.push(tip.stdout.trim());
  }
  if (tips[0] === tips[1]) { return rejected('These are the same version, so there is nothing to go back over.'); }
  const ancestor = await git(['merge-base', '--is-ancestor', refOf(toBranch), refOf(fromBranch)], cwd);
  if (!ancestor.ok) { return rejected('These two versions are not one after the other, so going back from one to the other is not possible.'); }
  const origin = await git(['remote', 'get-url', 'origin'], cwd);
  if (!origin.ok) { return rejected('The project has no "origin" remote to push to.'); }

  const range = `${refOf(toBranch)}..${refOf(fromBranch)}`;
  const merges = await git(['rev-list', '--merges', '--count', range], cwd);
  if (merges.ok && Number(merges.stdout.trim()) > 0) {
    return { status: 'failed', message: 'These versions include a merge, which cannot be undone automatically. Nothing was changed.' };
  }

  // A unique name that passes the same check as every other MOAG branch.
  const short = (req.commandId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)) || 'x';
  let name = `${branchPrefix}revert-${short}`;
  for (let n = 2; n < 20; n++) {
    const taken = await git(['rev-parse', '--verify', '--quiet', refOf(name)], cwd);
    if (!taken.ok) { break; }
    name = `${branchPrefix}revert-${short}-${n}`;
  }
  if (!isDeliverableBranch(name, branchPrefix)) { return { status: 'failed', message: 'MOAG could not name the new branch. Nothing was changed.' }; }
  const clash = await git(['rev-parse', '--verify', '--quiet', refOf(name)], cwd);
  if (clash.ok) { return { status: 'failed', message: 'MOAG could not find a free name for the new branch. Nothing was changed.' }; }

  const dir = path.join(deps.workRoot, `revert-${short}`);
  const cleanup = async (keepBranch: boolean): Promise<void> => {
    await git(['worktree', 'remove', '--force', dir], cwd);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    await git(['worktree', 'prune'], cwd);
    if (!keepBranch) { await git(['branch', '-D', name], cwd); }
  };
  const nothing = (why: string): VersionOutcome => ({ status: 'failed', message: `${why} Nothing was changed.` });

  try { fs.mkdirSync(deps.workRoot, { recursive: true }); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the add below reports it */ }
  const added = await git(['worktree', 'add', '-b', name, dir, refOf(fromBranch)], cwd);
  if (!added.ok) { await cleanup(false); return nothing(`MOAG could not set up a separate copy to work in (${shorten(added.message, 120)}).`); }

  const reverted = await git(['revert', '--no-commit', range], dir);
  if (!reverted.ok) {
    const conflicted = await git(['diff', '--name-only', '--diff-filter=U'], dir);
    const files = conflicted.ok ? conflicted.stdout.split(/\r?\n/).map((f) => f.trim()).filter(Boolean) : [];
    await git(['revert', '--abort'], dir);
    await cleanup(false);
    if (files.length > 0) {
      const shown = files.slice(0, MAX_FILES_SHOWN).join(', ');
      const more = files.length > MAX_FILES_SHOWN ? ` and ${files.length - MAX_FILES_SHOWN} more` : '';
      return { status: 'failed', message: `Going back conflicts with later changes in ${shown}${more}. Nothing was changed.` };
    }
    return nothing(`Going back could not be done (${shorten(reverted.message, 120)}).`);
  }
  const staged = await git(['diff', '--cached', '--quiet'], dir);
  if (staged.ok) { await cleanup(false); return nothing('Going back would change nothing, because the later versions did not change any files.'); }
  const committed = await git(['commit', '--no-verify', '-m', `Go back to ${toBranch}`], dir);
  if (!committed.ok) { await cleanup(false); return nothing(`MOAG could not save the new version (${shorten(committed.message, 120)}).`); }

  const pushed = await git(['push', '--no-verify', 'origin', `${refOf(name)}:${refOf(name)}`], cwd);
  if (!pushed.ok) {
    await cleanup(false);
    return nothing(`The new version could not be pushed. ${classifyGitFailure(pushed.message).text}`);
  }
  await cleanup(true);

  const data: ResultData = { branch: name, ...(project.prBase ? { base: project.prBase } : {}) };
  if (mode === 'branch') {
    return { status: 'succeeded', message: `Pushed ${name}, which goes back to ${toBranch}.`, data };
  }
  const prReq: PrRequest = {
    cwd,
    title: `Go back to ${toBranch}`.slice(0, 200),
    planName: '',
    tasks: [],
    changedFiles: [],
    head: name,
    ...(project.prBase ? { base: project.prBase } : {}),
    draft: true,
    body: [
      '## Summary',
      `Goes back to \`${toBranch}\` by undoing the changes made after it, up to \`${fromBranch}\`. Nothing was rewritten or deleted: the later versions stay in the history.`,
      '',
      '**This is a draft. Nothing was merged or deployed.** Read the diff and run the checks before you merge it.',
      '',
      '---',
      'Opened by [MOAG](https://github.com/sujan-poudel-03/moag) from an ONOSOO request.',
    ].join('\n'),
  };
  const pr = deps.openPr(prReq);
  if (pr.ok && /^https:\/\//.test(pr.url)) {
    return { status: 'succeeded', message: `Opened a draft pull request that goes back to ${toBranch}.`, data: { ...data, pr_url: pr.url } };
  }
  const why = pr.ok ? 'GitHub did not give a link' : shorten(pr.message, 160);
  return { status: 'succeeded', message: `Pushed ${name}, which goes back to ${toBranch}, but the pull request could not be opened (${why}).`, data };
}

// ─── publish ───

export interface PublishRequest {
  project: ApprovedProject;
  branchPrefix: string;
  branch: string;
}

interface PrInfo { number: number; baseRefName: string; isDraft: boolean; url: string }

function parsePrs(json: string): PrInfo[] | null {
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v)) { return null; }
    const out: PrInfo[] = [];
    for (const e of v) {
      if (!e || typeof e !== 'object') { return null; }
      const o = e as Record<string, unknown>;
      if (typeof o.number !== 'number' || !Number.isInteger(o.number) || o.number <= 0) { return null; }
      out.push({ number: o.number, baseRefName: String(o.baseRefName ?? ''), isDraft: o.isDraft === true, url: String(o.url ?? '') });
    }
    return out;
  } catch {
    return null;
  }
}

export async function publishVersion(req: PublishRequest, deps: VersionDeps): Promise<VersionOutcome> {
  const { project, branchPrefix, branch } = req;
  if (project.publish !== 'merge') { return rejected('Publishing is off for this project on this machine'); }
  if (!isDeliverableBranch(branch, branchPrefix)) { return rejected(`Only MOAG's own branches (${branchPrefix}…) can be published.`); }
  const base = project.prBase;
  if (!base) { return rejected('No base branch is configured for this project'); }
  const cwd = project.path;
  const fail = (message: string, data: ResultData = {}): VersionOutcome => ({ status: 'failed', message, data: { branch, base, merged: false, ...data } });

  const listed = await deps.gh(['pr', 'list', '--head', branch, '--json', 'number,baseRefName,isDraft,url', '--state', 'open'], cwd);
  if (!listed.ok) { return fail(`GitHub could not be asked about this branch (${shorten(listed.message, 160)}). Nothing was merged.`); }
  const prs = parsePrs(listed.stdout);
  if (!prs) { return fail('GitHub gave an answer MOAG could not read. Nothing was merged.'); }
  if (prs.length === 0) { return rejected('This branch has no open pull request, so there is nothing to merge.'); }
  if (prs.length > 1) { return rejected('This branch has more than one open pull request. Merge the right one on GitHub.'); }
  const pr = prs[0];
  if (pr.baseRefName !== base) {
    return rejected(`This pull request goes into "${pr.baseRefName.slice(0, 80)}", not "${base}", which is the base this PC allows publishing into.`);
  }
  const url = /^https:\/\//.test(pr.url) ? pr.url : undefined;
  const number = String(pr.number);

  let madeReady = false;
  if (pr.isDraft) {
    const ready = await deps.gh(['pr', 'ready', number], cwd);
    if (!ready.ok) { return fail(`The pull request could not be marked ready (${shorten(ready.message, 160)}). Nothing was merged.`, url ? { pr_url: url } : {}); }
    madeReady = true;
  }
  // No --admin and no --auto: if the repository's checks or reviews are not satisfied, GitHub refuses and we say so.
  const merged = await deps.gh(['pr', 'merge', number, '--merge'], cwd);
  if (!merged.ok) {
    // Put the draft back the way it was, so a refusal does not quietly change the pull request.
    if (madeReady) { await deps.gh(['pr', 'ready', number, '--undo'], cwd); }
    return fail(`GitHub did not merge it: ${shorten(merged.message, 200)}`, url ? { pr_url: url } : {});
  }
  return {
    status: 'succeeded',
    message: `Merged into ${base}.`,
    data: { branch, base, merged: true, ...(url ? { pr_url: url } : {}) },
  };
}
