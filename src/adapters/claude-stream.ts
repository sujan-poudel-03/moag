// `claude --output-format stream-json` read as it arrives: one JSON object per line.
// What a person watching wants (the text and each tool call) is passed on as plain
// lines; the final `result` line is kept aside, because it carries the cost and the
// answer and must survive even when a long run overflows the output buffer.

/** Longest tool target shown on its line. */
const TARGET_CHARS = 200;
/** The input fields that name what a tool is working on, in order of preference. */
const TARGET_FIELDS = ['file_path', 'path', 'command', 'pattern', 'url', 'description'] as const;

export interface ClaudeStream {
  /** Feed raw stdout; whole lines are handled, the rest waits for its newline. */
  push(chunk: string): void;
  /** The `type: "result"` line, or null when the CLI never reported one. */
  resultLine(): string | null;
}

function describeTool(name: unknown, input: unknown): string {
  const record = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const field = TARGET_FIELDS.find((f) => typeof record[f] === 'string' && record[f] !== '');
  const target = field ? String(record[field]).split(/\r?\n/)[0].slice(0, TARGET_CHARS) : '';
  return `> ${String(name)}${target ? ` ${target}` : ''}\n`;
}

export function createClaudeStream(onText: (text: string) => void): ClaudeStream {
  let pending = '';
  let result: string | null = null;

  const line = (raw: string): void => {
    let event: { type?: unknown; message?: { content?: unknown } } | null = null;
    if (raw.startsWith('{')) {
      try { event = JSON.parse(raw); } catch { event = null; }
    }
    // Not one of the CLI's events (the command header, a plain error): show it as it is.
    if (!event || typeof event.type !== 'string') { onText(`${raw}\n`); return; }
    if (event.type === 'result') { result = raw; return; }
    if (event.type !== 'assistant' || !Array.isArray(event.message?.content)) { return; }
    for (const part of event.message.content as Array<Record<string, unknown>>) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text) { onText(`${part.text}\n`); }
      if (part?.type === 'tool_use') { onText(describeTool(part.name, part.input)); }
    }
  };

  return {
    push(chunk: string): void {
      pending += chunk;
      for (let nl = pending.indexOf('\n'); nl >= 0; nl = pending.indexOf('\n')) {
        const raw = pending.slice(0, nl).replace(/\r$/, '');
        pending = pending.slice(nl + 1);
        line(raw);
      }
    },
    resultLine(): string | null {
      // A last line with no newline is still a line.
      if (pending.trim()) { const rest = pending; pending = ''; line(rest.trim()); }
      return result;
    },
  };
}
