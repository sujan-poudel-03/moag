// ─── Plan first (protocol 1.3): a run that writes a plan and changes nothing. Fakes only: no engine, no network. ───

import { strict as assert } from 'assert';
import { discardPlanChanges, parseSpec, planOnlyPrompt } from '../../../headless/remote-child';
import { validatePayload } from '../../../headless/remote-commands';

const SHA = 'a'.repeat(40);
const specLine = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  op: 'run', runId: 'run-1', projectId: 'shop', branch: 'moag/shop-1', branchPrefix: 'moag/', baseSha: SHA, startSha: SHA,
  engine: 'claude', allotment: 1, bundleBytes: 0, engineEnv: {}, goal: 'Add a footer', ...extra,
});

describe('plan first: the command', () => {
  it('accepts mode plan on a typed request and keeps it; build and absent mean build', () => {
    const plan = validatePayload('start-run', { project_id: 'shop', goal: 'Add a footer', mode: 'plan' });
    assert.ok(plan.ok && plan.value.kind === 'start-run' && plan.value.payload.mode === 'plan');
    for (const mode of [undefined, 'build', '']) {
      const r = validatePayload('start-run', { project_id: 'shop', goal: 'Add a footer', mode });
      assert.ok(r.ok && r.value.kind === 'start-run' && r.value.payload.mode === undefined);
    }
  });

  it('refuses an unknown mode, and plan first on a PRD note', () => {
    assert.equal(validatePayload('start-run', { project_id: 'shop', goal: 'x', mode: 'yolo' }).ok, false);
    assert.equal(validatePayload('start-run', { project_id: 'shop', prd: '# PRD', mode: 'plan' }).ok, false);
  });
});

describe('plan first: the run', () => {
  it('the prompt forbids changes and asks for approach, steps and files, with the request last', () => {
    const p = planOnlyPrompt('Add a footer');
    assert.ok(p.startsWith('PLAN ONLY.'));
    for (const word of ['Approach', 'Steps', 'Files']) { assert.ok(p.includes(word), word); }
    assert.ok(p.endsWith('Add a footer'));
  });

  it('the spec carries mode plan for a goal run only', () => {
    assert.equal((parseSpec(specLine({ mode: 'plan' })) as { mode?: string }).mode, 'plan');
    assert.equal((parseSpec(specLine()) as { mode?: string }).mode, undefined);
    assert.equal((parseSpec(specLine({ mode: 'plan', goal: undefined, prd: '# PRD' })) as { mode?: string }).mode, undefined);
  });

  function fakeGit(state: { status: string; head: string }) {
    const calls: string[][] = [];
    const emitted: Array<Record<string, unknown>> = [];
    const deps = {
      git: async (args: string[]) => {
        calls.push(args);
        if (args[0] === 'status') { return state.status; }
        if (args[0] === 'rev-parse') { return `${state.head}\n`; }
        return '';
      },
      emit: (l: Record<string, unknown>) => { emitted.push(l); },
    };
    return { deps, calls, emitted };
  }
  const spec = parseSpec(specLine({ mode: 'plan' })) as never;

  it('leaves a clean worktree alone and says nothing', async () => {
    const f = fakeGit({ status: '', head: SHA });
    await discardPlanChanges(spec, '/wt', f.deps as never);
    assert.deepEqual(f.calls.map((c) => c[0]), ['status', 'rev-parse']);
    assert.equal(f.emitted.length, 0);
  });

  it('puts back a worktree the engine edited anyway, and says so', async () => {
    const f = fakeGit({ status: ' M src/a.ts\n', head: SHA });
    await discardPlanChanges(spec, '/wt', f.deps as never);
    assert.deepEqual(f.calls.slice(2), [['reset', '--hard', SHA], ['clean', '-fd']]);
    assert.equal(f.emitted[0]?.event, 'warning');
    assert.ok(String(f.emitted[0]?.message).includes('discarded'));
  });

  it('puts back a worktree the engine committed to', async () => {
    const f = fakeGit({ status: '', head: 'b'.repeat(40) });
    await discardPlanChanges(spec, '/wt', f.deps as never);
    assert.deepEqual(f.calls.slice(2), [['reset', '--hard', SHA], ['clean', '-fd']]);
  });
});
