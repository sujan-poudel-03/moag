// ─── Project checks for ONOSOO-started runs ───
//
// The machine owner lists commands in projects.json ("checks": ["npm run lint", ...]). They become
// one generated script that every agent task uses as its verifyCommand, so the runner's own loop does
// the work: run before the agent (the baseline), run after it, and give the failures back to the
// agent for up to CHECK_FIX_ROUNDS more tries.
//
// Two rules differ from a plain verifyCommand. A check that already failed before the change is
// reported as such and never blamed on the run. And the last round exits 0 even when a check still
// fails: the work is committed and delivered, and the report says it is not verified, rather than
// stranding the change on the machine where a phone cannot reach it.
//
// Commands come only from the local file; ONOSOO can neither set nor change them.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Plan } from '../models/types';

/** Extra tries the agent gets to make failing checks pass. */
export const CHECK_FIX_ROUNDS = 2;
/** One check may not run longer than this. */
export const CHECK_TIMEOUT_MS = 10 * 60_000;
/** Characters of a failing check's output kept for the report. */
export const CHECK_TAIL_CHARS = 600;

const SCRIPT_NAME = 'moag-checks.cjs';
const CONFIG_NAME = 'moag-checks.json';
const RESULT_NAME = 'moag-checks-result.json';

export type CheckResult = 'passed' | 'failed' | 'failed-before';

export interface ChecksReport {
  /** `none`: the project lists no checks. `skipped`: nothing changed, so nothing was checked. */
  status: 'passed' | 'failed' | 'none' | 'skipped';
  /** How many times the agent was sent back to fix a failing check. */
  rounds: number;
  checks: Array<{ command: string; result: CheckResult; tail?: string }>;
}

// Written beside the run, outside the worktree, so it is never committed.
const SCRIPT = `'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '${CONFIG_NAME}'), 'utf8'));
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } };
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };

function killTree(child) {
  if (process.platform === 'win32') { cp.spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); }
  else { child.kill('SIGKILL'); }
}

function run(command) {
  return new Promise((resolve) => {
    let tail = '';
    let done = false;
    const keep = (chunk) => { tail = (tail + chunk).slice(-cfg.tailChars); };
    const finish = (ok, note) => { if (done) { return; } done = true; clearTimeout(timer); if (note) { keep(note); } resolve({ ok, tail }); };
    const child = cp.spawn(command, { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { killTree(child); finish(false, '\\n[timed out]'); }, cfg.timeoutMs);
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (e) => finish(false, String(e.message)));
    child.on('close', (code) => finish(code === 0));
  });
}

function unchanged() {
  const git = (args) => cp.spawnSync('git', args, { encoding: 'utf8', windowsHide: true });
  const status = git(['status', '--porcelain']);
  const head = git(['rev-parse', 'HEAD']);
  return status.status === 0 && status.stdout.trim() === '' && String(head.stdout).trim() === cfg.startSha;
}

async function main() {
  const resultFile = path.join(__dirname, '${RESULT_NAME}');
  if (process.env.MOAG_VERIFY_PHASE === 'baseline') {
    // Once per starting commit; a retry's tree already holds the agent's changes.
    if (read(cfg.baselineFile)) { return 0; }
    const before = {};
    for (const command of cfg.checks) { before[command] = (await run(command)).ok; }
    write(cfg.baselineFile, before);
    return 0;
  }
  const previous = read(resultFile);
  const attempt = previous ? previous.attempt + 1 : 1;
  if (unchanged()) { write(resultFile, { attempt, skipped: true, checks: [] }); return 0; }
  const before = read(cfg.baselineFile) || {};
  const checks = [];
  for (const command of cfg.checks) {
    const out = await run(command);
    const result = out.ok ? 'passed' : before[command] === false ? 'failed-before' : 'failed';
    checks.push(out.ok ? { command, result } : { command, result, tail: out.tail });
  }
  write(resultFile, { attempt, skipped: false, checks });
  const broken = checks.filter((c) => c.result === 'failed');
  for (const c of broken) { console.log('CHECK FAILED: ' + c.command + '\\n' + c.tail.slice(-Math.floor(800 / broken.length))); }
  return broken.length > 0 && attempt <= cfg.fixRounds ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(e && e.message); process.exitCode = 1; });
`;

export interface PreparedChecks {
  verifyCommand: string;
  /** Upper bound for one run of the script, for the runner's verify timeout. */
  timeoutMs: number;
}

export interface PrepareChecksOptions {
  checks: readonly string[];
  /** The run's scratch directory (outside the worktree). */
  runDir: string;
  /** Where baselines are cached, per starting commit and check list. */
  baselineDir: string;
  projectId: string;
  startSha: string;
}

/** Write the script and its settings; returns what the tasks and the runner config need. */
export function prepareChecks(opts: PrepareChecksOptions): PreparedChecks {
  const key = crypto.createHash('sha256').update(JSON.stringify([opts.projectId, opts.startSha, opts.checks])).digest('hex').slice(0, 32);
  fs.rmSync(path.join(opts.runDir, RESULT_NAME), { force: true });
  fs.writeFileSync(path.join(opts.runDir, CONFIG_NAME), JSON.stringify({
    checks: opts.checks,
    startSha: opts.startSha,
    baselineFile: path.join(opts.baselineDir, `${key}.json`),
    fixRounds: CHECK_FIX_ROUNDS,
    timeoutMs: CHECK_TIMEOUT_MS,
    tailChars: CHECK_TAIL_CHARS,
  }), { mode: 0o600 });
  const script = path.join(opts.runDir, SCRIPT_NAME);
  fs.writeFileSync(script, SCRIPT, { mode: 0o600 });
  return { verifyCommand: `"${process.execPath}" "${script}"`, timeoutMs: opts.checks.length * CHECK_TIMEOUT_MS + 60_000 };
}

/**
 * Give every agent task the checks as its verifyCommand, with room to fix them. A task that brings its
 * own verifyCommand (a PRD plan's) keeps it; one left over from an earlier run's script is replaced.
 */
export function applyChecks(plan: Plan, verifyCommand: string): void {
  for (const playlist of plan.playlists) {
    for (const task of playlist.tasks) {
      if ((task.type ?? 'agent') !== 'agent') { continue; }
      if (task.verifyCommand && !task.verifyCommand.includes(SCRIPT_NAME)) { continue; }
      task.verifyCommand = verifyCommand;
      task.retryCount = Math.max(task.retryCount ?? 0, CHECK_FIX_ROUNDS);
    }
  }
}

/** What the last run of the script found, or null when it never ran after a change attempt. */
export function readChecksReport(runDir: string, redact: (text: string) => string): ChecksReport | null {
  let raw: { attempt: number; skipped: boolean; checks: ChecksReport['checks'] };
  try { raw = JSON.parse(fs.readFileSync(path.join(runDir, RESULT_NAME), 'utf-8')); } catch { return null; }
  const rounds = Math.max(0, raw.attempt - 1);
  if (raw.skipped) { return { status: 'skipped', rounds, checks: [] }; }
  const checks = raw.checks.map((c) => ({
    command: redact(c.command),
    result: c.result,
    ...(c.tail ? { tail: redact(c.tail) } : {}),
  }));
  return { status: checks.every((c) => c.result === 'passed') ? 'passed' : 'failed', rounds, checks };
}
