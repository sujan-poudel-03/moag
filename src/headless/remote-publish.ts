// ─── Publish: ship a thread's work (protocol v1.3, feature `publish`) ───
//
// The last step of a Dev thread: the run's DRAFT pull request is marked ready and merged into its
// base, so the repository's own deploy runs. MOAG never deploys anything itself, and only ever merges
// a pull request MOAG opened (the project's delivery is `draft-pr` and the run recorded its PR).
//
//   gh pr ready <branch>              a draft cannot be merged; ready is a no-op on a ready PR
//   gh pr merge <branch> --merge      a merge commit: the branch's history stays as the person saw it
//
// Both run in the project folder (gh finds the repository from its origin) with the daemon's own
// environment, like the draft-PR delivery. GitHub's refusals (checks failing, conflicts, review
// required, gh not signed in) become one plain sentence, followed by GitHub's own words.
// Imports `child_process` only: no `vscode`.

import { execFile } from 'child_process';

import type { RemoteRunRecord } from './remote-runs';

const GH_TIMEOUT_MS = 60_000;
const PR_URL_RE = /https:\/\/[^\s"'<>]+\/pull\/\d+/;

export type GhResult = { ok: true; stdout: string } | { ok: false; message: string; missing?: boolean };
/** Run `gh` with array arguments, no shell. Never rejects. */
export type GhAsync = (args: string[], cwd: string) => Promise<GhResult>;

/** The PR a run opened: the record's own field, else the URL in its delivery note (older records). */
export function runPrUrl(record: Pick<RemoteRunRecord, 'prUrl' | 'delivery'>): string | null {
  if (typeof record.prUrl === 'string' && PR_URL_RE.test(record.prUrl)) { return record.prUrl; }
  const m = typeof record.delivery === 'string' && /opened a draft PR/.test(record.delivery) ? PR_URL_RE.exec(record.delivery) : null;
  return m ? m[0] : null;
}

/** The two gh calls, in order. */
export function publishArgs(branch: string): string[][] {
  return [['pr', 'ready', branch], ['pr', 'merge', branch, '--merge']];
}

/** GitHub's refusal in words a manager can read, with GitHub's own words after it. */
export function describeGhFailure(message: string): string {
  const m = message.replace(/\s+/g, ' ').trim();
  const lower = m.toLowerCase();
  const raw = m.slice(0, 200);
  if (/gh auth login|not logged in|authentication|http 401/.test(lower)) {
    return `The GitHub CLI on this PC is not signed in. Run "gh auth login" there, then publish again. (GitHub said: ${raw})`;
  }
  if (/already merged/.test(lower)) {
    return `This pull request was already merged. (GitHub said: ${raw})`;
  }
  if (/no pull requests? found|could not find pull request|not found|is closed/.test(lower)) {
    return `GitHub has no open pull request for this branch any more. (GitHub said: ${raw})`;
  }
  if (/conflict/.test(lower)) {
    return `GitHub cannot merge this pull request: it conflicts with its base branch. Resolve the conflict, then publish again. (GitHub said: ${raw})`;
  }
  if (/review|approv/.test(lower)) {
    return `GitHub needs a review before this pull request can be merged. (GitHub said: ${raw})`;
  }
  if (/check|status/.test(lower)) {
    return `GitHub will not merge this pull request yet: its required checks have not passed. (GitHub said: ${raw})`;
  }
  if (/not mergeable|policy|protected|rule/.test(lower)) {
    return `GitHub will not merge this pull request yet: a branch rule blocks it (checks or reviews). (GitHub said: ${raw})`;
  }
  return `GitHub refused to merge the pull request. (GitHub said: ${raw})`;
}

export interface PublishRequest {
  projectPath: string;
  branch: string;
  delivery: 'off' | 'branch' | 'draft-pr' | undefined;
  prUrl: string | null;
}

export type PublishOutcome = { ok: true; message: string } | { ok: false; refused: boolean; message: string };

/** Mark ready, then merge. Never throws. */
export async function publishRun(req: PublishRequest, gh: GhAsync): Promise<PublishOutcome> {
  if (req.delivery !== 'draft-pr') {
    return { ok: false, refused: true, message: 'This project does not open pull requests from this PC (its delivery is not "draft-pr"), so there is nothing to publish.' };
  }
  if (!req.prUrl) { return { ok: false, refused: true, message: 'This run has no pull request to publish.' }; }
  for (const args of publishArgs(req.branch)) {
    const out = await gh(args, req.projectPath);
    if (!out.ok) {
      if (out.missing) { return { ok: false, refused: false, message: 'The GitHub CLI (gh) is not installed on this PC, so the pull request could not be merged.' }; }
      // gh says so when the PR is already ready: that is not a failure.
      if (args[1] === 'ready' && /already .*ready|is not a draft/i.test(out.message)) { continue; }
      return { ok: false, refused: true, message: describeGhFailure(out.message) };
    }
  }
  return { ok: true, message: `Published: merged ${req.prUrl}` };
}

/** The real gh: async (the daemon keeps polling), array arguments, no shell, bounded in time. */
export const realGhAsync: GhAsync = (args, cwd) => new Promise((resolve) => {
  try {
    execFile('gh', args, { cwd, shell: false, windowsHide: true, timeout: GH_TIMEOUT_MS, env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' } },
      (err, stdout, stderr) => {
        if (!err) { resolve({ ok: true, stdout: String(stdout).trim() }); return; }
        const code = (err as NodeJS.ErrnoException).code;
        resolve({ ok: false, missing: code === 'ENOENT', message: (String(stderr).trim() || String(stdout).trim() || err.message).slice(0, 2000) });
      });
  } catch (err) {
    resolve({ ok: false, message: err instanceof Error ? err.message : String(err) });
  }
});
