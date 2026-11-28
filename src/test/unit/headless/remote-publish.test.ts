// ─── Publish (protocol v1.3) ───

import { strict as assert } from 'assert';
import { describeGhFailure, GhAsync, publishArgs, publishRun, runPrUrl } from '../../../headless/remote-publish';

const PR = 'https://github.com/o/web/pull/12';

function fakeGh(replies: Array<{ ok: true; stdout: string } | { ok: false; message: string; missing?: boolean }>): GhAsync & { calls: Array<{ args: string[]; cwd: string }> } {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const gh = (async (args: string[], cwd: string) => { calls.push({ args, cwd }); return replies.shift() ?? { ok: true, stdout: '' }; }) as GhAsync & { calls: typeof calls };
  gh.calls = calls;
  return gh;
}

const req = (over: Record<string, unknown> = {}) => ({ projectPath: '/p/web', branch: 'moag/web-1', delivery: 'draft-pr' as const, prUrl: PR, ...over });

describe('publish', () => {
  it('builds the gh arguments: ready, then merge with a merge commit, by branch', () => {
    assert.deepEqual(publishArgs('moag/web-1'), [['pr', 'ready', 'moag/web-1'], ['pr', 'merge', 'moag/web-1', '--merge']]);
  });

  it('runs both in the project folder and reports the PR URL', async () => {
    const gh = fakeGh([{ ok: true, stdout: '' }, { ok: true, stdout: 'merged' }]);
    const out = await publishRun(req(), gh);
    assert.deepEqual(out, { ok: true, message: `Published: merged ${PR}` });
    assert.deepEqual(gh.calls, [{ args: ['pr', 'ready', 'moag/web-1'], cwd: '/p/web' }, { args: ['pr', 'merge', 'moag/web-1', '--merge'], cwd: '/p/web' }]);
  });

  it('refuses without a draft-pr delivery or without a PR, and never calls gh then', async () => {
    for (const r of [req({ delivery: 'branch' }), req({ delivery: undefined }), req({ prUrl: null })]) {
      const gh = fakeGh([]);
      const out = await publishRun(r as never, gh);
      assert.equal(out.ok, false);
      assert.equal((out as { refused: boolean }).refused, true);
      assert.equal(gh.calls.length, 0);
    }
  });

  it('a PR that is already ready is fine; a merge GitHub refuses is a refusal with its reason', async () => {
    const gh = fakeGh([{ ok: false, message: 'Pull request #12 is already "ready for review"' }, { ok: false, message: 'Pull request #12 is not mergeable: the merge commit cannot be cleanly created (merge conflict).' }]);
    const out = await publishRun(req(), gh);
    assert.equal(out.ok, false);
    assert.match((out as { message: string }).message, /conflicts with its base branch/);
    assert.match((out as { message: string }).message, /GitHub said: Pull request #12 is not mergeable/);
    assert.equal(gh.calls.length, 2);
  });

  it('gh missing is a failure, not a refusal', async () => {
    const out = await publishRun(req(), fakeGh([{ ok: false, message: 'spawn gh ENOENT', missing: true }]));
    assert.deepEqual(out, { ok: false, refused: false, message: 'The GitHub CLI (gh) is not installed on this PC, so the pull request could not be merged.' });
  });

  it('maps GitHub\'s words to plain reasons', () => {
    assert.match(describeGhFailure('To get started with GitHub CLI, please run:  gh auth login'), /not signed in/);
    assert.match(describeGhFailure('X Pull request #3 is not mergeable: the base branch policy prohibits the merge.'), /branch rule/);
    assert.match(describeGhFailure('Required status check "ci" is expected.'), /required checks/);
    assert.match(describeGhFailure('At least 1 approving review is required by reviewers with write access.'), /needs a review/);
    assert.match(describeGhFailure('no pull requests found for branch "moag/x"'), /no open pull request/);
    assert.match(describeGhFailure('Pull request #3 was already merged'), /already merged/);
    assert.match(describeGhFailure('something else'), /refused to merge/);
    assert.ok(describeGhFailure('x'.repeat(1000)).length < 400);
  });

  it('finds a run\'s PR in its record, or in an older record\'s delivery note', () => {
    assert.equal(runPrUrl({ prUrl: PR }), PR);
    assert.equal(runPrUrl({ delivery: `pushed moag/x and opened a draft PR: ${PR}` }), PR);
    assert.equal(runPrUrl({ delivery: 'pushed moag/x' }), null);
    assert.equal(runPrUrl({ delivery: 'delivery skipped (failed): see https://github.com/o/web/pull/3' }), null, 'a skipped delivery is not a PR');
    assert.equal(runPrUrl({ prUrl: 'javascript:alert(1)' }), null);
  });
});
