import { strict as assert } from 'assert';

import { createClaudeStream } from '../../adapters/claude-stream';
import { printableOutput } from '../../headless/cli';

describe('claude stream-json reader', () => {
  const read = (chunks: string[]) => {
    const shown: string[] = [];
    const stream = createClaudeStream((t) => shown.push(t));
    chunks.forEach((c) => stream.push(c));
    return { result: stream.resultLine(), shown: shown.join('') };
  };
  const assistant = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }] } });
  const done = JSON.stringify({ type: 'result', result: 'All good', total_cost_usd: 0.4 });

  it('shows text and tool calls, and keeps the result line aside', () => {
    const out = read([`${JSON.stringify({ type: 'system' })}\n${assistant}\n`, done]);
    assert.equal(out.shown, 'Looking.\n> Read src/a.ts\n');
    assert.equal(out.result, done);
  });

  it('joins a line split across chunks and passes plain text through', () => {
    const out = read(['Command header\n', assistant.slice(0, 20), `${assistant.slice(20)}\n`]);
    assert.equal(out.shown, 'Command header\nLooking.\n> Read src/a.ts\n');
    assert.equal(out.result, null);
  });
});

describe('printableOutput', () => {
  it('removes terminal control sequences and keeps text, tabs and newlines', () => {
    assert.equal(printableOutput('a\x1b[2J\x1b]0;title\x07b\r\x00\tc\n'), 'ab\tc\n');
  });
});
