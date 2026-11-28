// ─── ONOSOO command host (the daemon's poller) ───
//
// Every 5 s: re-read projects.json, report capabilities when they changed, flush
// undelivered results, and poll for commands. Commands are handled one at a time:
//
//   1. audit `received` — BEFORE anything else; if that fails the command fails;
//   2. at-most-once: an id the audit log has seen is never executed again;
//   3. validate the payload, re-read projects.json, decide (remote-commands.ts);
//   4. act: stop a run, or start one (start-run / approve / skip / retry) on the
//      single remote slot, which is claimed synchronously before any await.
//
// A start reports `running` at once and `succeeded` (with the run id) when the
// child reports run-started; a run that ends before that reports `failed`.
// Polling never waits for a run. Results that cannot be delivered wait in the
// outbox and are retried each cycle (and after a restart).
//
// One host per state directory: it holds <stateDir>/remote/daemon.lock while it
// runs. A second daemon on the same state dir does not poll at all.
//
// At boot: audit ids with no final result are failed ("MOAG restarted…"), live run
// records become interrupted (charged in full), leftover spool is drained, and the
// runner account's processes are swept. Imports nothing that loads `vscode`.

import { createEmptyPlan, dehydratePlan } from '../models/plan';
import type { Plan, PlanFile } from '../models/types';
import { branchNameFor } from '../runner/git-delivery';
import type { LocalPreviewReport } from './local-preview';
import type { BuilderFeature, Capabilities, CommandResult, PolledCommand, ResultOutcome } from './onosoo-control';
import { pollKinds } from './onosoo-control';
import type { ApprovedProject, ApprovedProjects } from './onosoo-projects';
import type { AttachmentRef, FetchedAttachments } from './remote-attachments';
import { attachmentGoalNote } from './remote-attachments';
import type { RemoteAudit } from './remote-audit';
import type { PublishOutcome, PublishRequest } from './remote-publish';
import { runPrUrl } from './remote-publish';
import type { RestoreOutcome, RestoreRequest } from './remote-restore';
import type { InboundBundle } from './remote-branch';
import { reviewRemotePlan, transformGeneratedPlan } from './remote-child';
import {
  BUSY, checkGateDecision, checkRetry, checkStartRun, checkStop, HAND_STARTED, NO_DAILY_BUDGET, UNKNOWN_RUN, prepareGateDecision, prepareRetry, REMOTE_START_OFF,
  StartRunPayload, usd, validatePayload,
} from './remote-commands';
import type { ProbeOutcome } from './remote-isolation';
import { isolationRefusal, ISOLATION_RECHECK_MS, LOCAL_MODE_WARNING } from './remote-isolation';
import type { RemoteLedger } from './remote-ledger';
import type { LockOutcome } from './remote-lock';
import { IDENTITY_WAIT_MS, PROJECT_KEY_MAX } from './project-identity';
import type { ProjectIdentity, ProjectIdentityCache } from './project-identity';
import { isHandStarted, RemoteRunRecord, RemoteRuns } from './remote-runs';
import type { RunExit } from './remote-supervisor';
import { FORCE_STOPPED_MESSAGE, STOP_GRACE_MS } from './remote-supervisor';

export const POLL_INTERVAL_MS = 5_000;
/** The bound on the shutdown capabilities request. */
export const HOST_CLOSE_DEADLINE_MS = 20_000; // ONOSOO can take several seconds to answer (see REQUEST_TIMEOUT_MS)
/** How long an import of a run's branch may take at shutdown. */
export const IMPORT_WAIT_MS = 120_000;
/** The bound on waiting for an active run to stop and finalize at shutdown. */
export const RUN_STOP_WAIT_MS = STOP_GRACE_MS + 10_000 + IMPORT_WAIT_MS;
export const RESTARTED_MESSAGE = 'MOAG restarted before finishing this command';
export const AUDIT_UNAVAILABLE = 'audit log unavailable';
/** How often a daemon that lost the lock tries again. */
export const LOCK_RETRY_MS = 60_000;

/** The control client, as far as the host needs it. */
export interface ControlLike {
  /** `kinds`: what to ask for (pollKinds of the reported features). */
  poll(kinds?: readonly string[]): Promise<PolledCommand[] | 'stop' | { waitMs: number }>;
  postResult(id: string, result: CommandResult): Promise<ResultOutcome>;
  sendCapabilities(caps: Capabilities): Promise<boolean>;
  readonly revoked: boolean;
  /** Set when the last result post was rate-limited: how long ONOSOO asked to wait. */
  readonly lastRetryAfterMs?: number | null;
}

/** One supervised run, as far as the host needs it. */
export interface SupervisorLike {
  readonly runId: string;
  start(): void;
  stop(): Promise<RunExit>;
  readonly exit: Promise<RunExit>;
}

export interface SupervisorRequest {
  record: RemoteRunRecord;
  project: ApprovedProject;
  specLine: string;
  bundle: Buffer;
  onStarted(runId: string): void;
  onExit(exit: RunExit): void;
  /** The project identity for run-meta (protocol v1.2), from the approved project's folder; null for none. */
  identity?: ProjectIdentity | null;
}

export interface HostTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface CommandHostOptions {
  control: ControlLike;
  stateDir: string;
  loadProjects(): ApprovedProjects;
  platform: NodeJS.Platform;
  /** Spawn the probe child; called only when the platform and runner user allow remote work. */
  probe(projects: ApprovedProjects): Promise<ProbeOutcome>;
  supervisorFactory(req: SupervisorRequest): SupervisorLike;
  exportBundle(projectPath: string, opts: { continueBranch?: string; startSha?: string; haveShas: readonly string[] }): Promise<InboundBundle>;
  /** Does `branch` exist in the project? (A run that never committed left none behind.) */
  branchExists?(projectPath: string, branch: string): Promise<boolean>;
  /** The project's tip of `branch`, or null when it is not there. Preferred over branchExists. */
  projectBranchTip?(projectPath: string, branch: string): Promise<string | null>;
  ledger: RemoteLedger;
  audit: RemoteAudit;
  runs: RemoteRuns;
  branchPrefix: string;
  engineEnv: Record<string, string>;
  newRunId(): string;
  projectDefaultEngine?(project: ApprovedProject): string | null;
  /** The single-instance lock (<stateDir>/remote/daemon.lock). */
  lock?: { acquire(): LockOutcome; release(): void };
  /** Boot: end, in ONOSOO's eyes, the runs the last daemon was cut off in the middle of (written into their spool, sent by the drain). */
  closeInterruptedRuns?(runIds: readonly string[]): void | Promise<void>;
  /** Boot: send whatever earlier runs left in the spool (a relay with no meta and no heartbeat). */
  drainLeftoverSpool?(): Promise<void>;
  /** Boot: kill every process the runner account owns (only when isolation is possible). */
  killSweep?(runnerUser: string): Promise<void>;
  /** Boot: owner-only permissions on the state directory (non-Windows). */
  tighten?(): void;
  /** Local mode: the directory (under MOAG's state dir) that holds mirrors and worktrees; sent to the child in its job. */
  localRoot?: string;
  timers?: HostTimers;
  now?: () => Date;
  stderr?: (s: string) => void;
  /**
   * Project identities of the approved folders (protocol v1.2): warmed every tick, read for the
   * capabilities and a run's meta. Absent: no git is run and no key is sent.
   */
  identities?: Pick<ProjectIdentityCache, 'peek' | 'warm' | 'within'>;
  /**
   * True when a project's key would reach ONOSOO unchanged by the relay's redaction and path
   * scrub (keyPassesScrub). Absent: no key is ever sent in the capabilities.
   */
  keyPasses?(key: string, projectPath: string): boolean;

  // ─── Protocol v1.3 builder features: each is reported (and its commands polled) only when wired ───

  /** `restore`: write the restore commit in the project (remote-restore.ts). */
  restoreBranch?(req: RestoreRequest): Promise<RestoreOutcome>;
  /** After a restore, push the branch (delivery `branch` / `draft-pr`), the way delivery pushes. */
  pushBranch?(project: ApprovedProject, branch: string): Promise<{ ok: true } | { ok: false; message: string }>;
  /** `attachments` (local mode): download a start-run's images before launch; remove them after. */
  attachments?: {
    fetch(runId: string, list: readonly AttachmentRef[]): Promise<FetchedAttachments | { ok: false; reason: string }>;
    remove(runId: string): void;
    /** Boot: remove whatever an earlier daemon left. */
    sweep?(): void;
  };
  /** `local-preview` (local mode): the project's dev server on this PC (local-preview.ts). */
  previews?: {
    start(project: ApprovedProject, branch: string): Promise<LocalPreviewReport>;
    stop(projectId: string): Promise<boolean>;
    branchUpdated(project: ApprovedProject, branch: string): Promise<void>;
    stopAll(): Promise<void>;
    reports(): LocalPreviewReport[];
  };
  /** `publish`: mark the run's draft PR ready and merge it (remote-publish.ts). */
  publish?(req: PublishRequest): Promise<PublishOutcome>;
}

/** How long close() waits for the previews to stop. */
export const PREVIEW_STOP_WAIT_MS = 15_000;

const realTimers: HostTimers = {
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

type Isolation = { ok: true; engines: string[]; engineIssues: Record<string, string>; mirrors: Record<string, string[]> } | { ok: false; reason: string };

interface LaunchRequest {
  project: ApprovedProject;
  engine: string;
  allotment: number;
  goal?: string;
  prd?: string;
  snapshot?: PlanFile;
  /** Continue on this existing branch of the project. */
  continueBranch?: string;
  /** Continue on the runner mirror's own copy of this branch (its commits never reached the project). */
  resumeFromMirrorBranch?: string;
  /** The tip that mirror branch must have, when the parent reported one. */
  expectedTip?: string;
  /** How the plan is (or was) made: a goal-only plan never gets a ship gate. */
  planKind: 'goal' | 'prd';
  /** Start a fresh branch from this commit (a parent run whose branch never reached the project). */
  startSha?: string;
  parentRunId?: string;
  projects: ApprovedProjects;
  iso: Isolation;
  /** Called once the run has been handed to its supervisor (an approve/skip/retry decides its parent here). */
  onLaunched?(): void;
  /** Called when that run ended without ever starting: undo what onLaunched did. */
  onNotStarted?(): void;
  /** Use this run id (a start-run with attachments picked it to name their folder). */
  runId?: string;
  /** Added to the goal the child plans from (the attachments' paths); never to the record's title. */
  goalNote?: string;
  /** Called once the launched run has exited (whether or not it started). */
  onEnded?(): void;
}

export class CommandHost {
  private readonly o: CommandHostOptions;
  private readonly timers: HostTimers;
  private readonly now: () => Date;
  private seen = new Set<string>();
  private lastCaps: string | null = null;
  private isolation: Isolation | null = null;
  private isolationAt = 0;
  private isolationMode: 'local' | 'isolated' | null = null;
  private warnedLocal = false;
  private active: SupervisorLike | null = null;
  /** Claimed synchronously by a start, before any await; released on failure or exit. */
  private slotClaimed = false;
  private pollTimer: unknown = null;
  private stopped = false;
  private pollingEnded = false;
  /** True when another daemon holds the lock: this host does nothing at all. */
  private lockedOut = false;
  private lockRetryTimer: unknown = null;
  /** A boot started by a lock retry, so close() can wait for it. */
  private booting: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  /** The last scrub verdict per project folder, so a key is checked once, not every tick. */
  private readonly keyChecks = new Map<string, { key: string; ok: boolean }>();
  /** The branch the run in the slot works on (set once launch knows it), so a restore or publish keeps off it. */
  private activeBranch: { projectId: string; branch: string } | null = null;
  /** Branches a restore is writing to right now ("<project>\0<branch>"). */
  private readonly restoring = new Set<string>();
  /** Background command work (restore, publish, previews), so close() can wait for it. */
  private readonly background = new Set<Promise<unknown>>();

  constructor(opts: CommandHostOptions) {
    this.o = opts;
    this.timers = opts.timers ?? realTimers;
    this.now = opts.now ?? ((): Date => new Date());
  }

  private note(s: string): void {
    try { (this.o.stderr ?? ((x: string) => { process.stderr.write(x); }))(`${s}\n`); } catch { /* ignore */ }
  }

  // ─── Boot and loop ───

  /** Take the lock, reconcile what a previous process left, then start the loop. */
  async start(): Promise<void> {
    if (this.o.lock) {
      const got = this.o.lock.acquire();
      if (!got.ok) {
        this.lockedOut = true;
        this.note(`ONOSOO: another MOAG daemon (pid ${got.holderPid}) already handles remote commands for this machine; this one will not poll until it stops (checked every minute).`);
        this.scheduleLockRetry();
        return;
      }
    }
    // Tracked so close() during the initial boot waits for it before releasing the lock.
    this.booting = this.boot();
    await this.booting;
  }

  /** Try the lock again every LOCK_RETRY_MS; once it is ours, boot like a fresh start. */
  private scheduleLockRetry(): void {
    if (this.stopped) { return; }
    this.lockRetryTimer = this.timers.setTimeout(() => {
      this.lockRetryTimer = null;
      if (this.stopped || !this.o.lock) { return; }
      let got: LockOutcome;
      try { got = this.o.lock.acquire(); } catch { got = { ok: false, holderPid: -1 }; }
      if (!got.ok) { this.scheduleLockRetry(); return; }
      this.lockedOut = false;
      this.note('ONOSOO: the other MOAG daemon has stopped; this one now handles remote commands.');
      this.booting = this.boot().catch(() => undefined);
    }, LOCK_RETRY_MS);
  }

  /** Release the lock now, without waiting for anything (a forced exit). Never throws. */
  releaseLock(): void {
    try { this.o.lock?.release(); } catch { /* best effort */ }
  }

  private async boot(): Promise<void> {
    try { this.o.tighten?.(); } catch { /* reported by the caller */ }
    const { seen, unfinished } = this.o.audit.reconcileOnBoot();
    this.seen = seen;
    for (const u of unfinished) {
      await this.finalize(u.id, u.kind, { status: 'failed', message: RESTARTED_MESSAGE });
    }
    const interrupted = this.o.runs.markInterruptedOnBoot();
    for (const runId of interrupted) {
      try { this.o.ledger.chargeInFull(runId); } catch { /* fails closed */ }
    }
    // Tell ONOSOO those runs ended, before the spool is drained, so they stop showing as running.
    if (interrupted.length > 0) {
      try { await this.o.closeInterruptedRuns?.(interrupted); } catch { /* best effort */ }
    }
    try { this.o.runs.prune(); } catch { /* best effort */ }
    // No run is live at boot: any attachments on disk belong to runs that are over.
    try { this.o.attachments?.sweep?.(); } catch { /* best effort */ }
    try { await this.o.drainLeftoverSpool?.(); } catch { /* best effort */ }
    const projects = this.o.loadProjects();
    // Local mode has no runner account to sweep.
    if (projects.mode !== 'local' && !isolationRefusal(this.o.platform, projects.runnerUser) && projects.runnerUser) {
      try { await this.o.killSweep?.(projects.runnerUser); } catch { /* best effort */ }
    }
    this.schedule(0);
  }

  /** True when another daemon holds the lock and this host stood down. */
  get standingDown(): boolean {
    return this.lockedOut;
  }

  private schedule(ms: number): void {
    if (this.stopped) { return; }
    this.pollTimer = this.timers.setTimeout(() => {
      this.pollTimer = null;
      void this.tick().catch(() => undefined).then((wait) => {
        if (!this.stopped && !this.o.control.revoked) { this.schedule(typeof wait === 'number' ? wait : POLL_INTERVAL_MS); }
      });
    }, ms);
  }

  /** One cycle: capabilities, outbox, poll, handle. Resolves the wait before the next cycle. */
  async tick(): Promise<number | void> {
    if (this.stopped || this.lockedOut) { return; }
    const projects = this.o.loadProjects();
    this.warmIdentities(projects);
    const iso = await this.checkIsolation(projects, false);
    await this.sendCapabilitiesIfChanged(projects, iso);
    const wait = await this.flushOutbox();
    if (wait !== null) { return wait; }
    if (this.pollingEnded || this.o.control.revoked) { return; }
    const polled = await this.o.control.poll(pollKinds(this.features(projects)));
    if (polled === 'stop') { this.pollingEnded = true; return; }
    if (!Array.isArray(polled)) { return polled.waitMs; }
    for (const cmd of polled) {
      if (this.stopped) { break; }
      await this.handle(cmd);
    }
  }

  /**
   * Shut down; every caller gets the same promise. First tell ONOSOO remote start is
   * off (bounded at HOST_CLOSE_DEADLINE_MS), then stop the active run and wait for it
   * to be finalized — ledger settled, branch imported, record written — bounded at
   * RUN_STOP_WAIT_MS. Then release the lock. Never rejects.
   */
  close(): Promise<void> {
    if (!this.closing) { this.closing = this.doClose(); }
    return this.closing;
  }

  private bounded<T>(work: Promise<T>, ms: number): Promise<void> {
    let handle: unknown = null;
    return Promise.race([
      work.then(() => undefined, () => undefined),
      new Promise<void>((r) => { handle = this.timers.setTimeout(r, ms); }),
    ]).finally(() => { if (handle !== null) { this.timers.clearTimeout(handle); } });
  }

  private async doClose(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer !== null) { this.timers.clearTimeout(this.pollTimer); this.pollTimer = null; }
    if (this.lockRetryTimer !== null) { this.timers.clearTimeout(this.lockRetryTimer); this.lockRetryTimer = null; }
    if (this.lockedOut) { return; }
    try {
      // A boot that rejected must not make close() reject or keep the lock held.
      await this.booting?.catch(() => undefined);
      // Previews first (they hold ports and dev servers, and stop quickly), so the last capabilities show them stopped.
      if (this.o.previews) { await this.bounded(this.o.previews.stopAll(), PREVIEW_STOP_WAIT_MS); }
      if (!this.o.control.revoked) {
        const projects = this.o.loadProjects();
        await this.bounded(this.o.control.sendCapabilities({ ...this.capabilities(projects, this.isolation), remote_start: false }), HOST_CLOSE_DEADLINE_MS);
      }
      const active = this.active;
      if (active) { await this.bounded(active.stop(), RUN_STOP_WAIT_MS); }
      if (this.background.size > 0) { await this.bounded(Promise.all([...this.background]), IMPORT_WAIT_MS); }
    } catch {
      // close() never rejects
    } finally {
      try { this.o.lock?.release(); } catch { /* best effort */ }
    }
  }

  // ─── Capabilities and isolation ───

  private async checkIsolation(projects: ApprovedProjects, force: boolean): Promise<Isolation> {
    const mode = projects.mode === 'local' ? 'local' : 'isolated';
    if (mode === 'local' && !this.warnedLocal) {
      this.warnedLocal = true;
      this.note(LOCAL_MODE_WARNING);
    }
    const refusal = isolationRefusal(this.o.platform, projects.runnerUser, mode);
    if (refusal) { this.isolation = { ok: false, reason: refusal }; return this.isolation; }
    const t = this.now().getTime();
    // A switch between modes is never answered from the other mode's cached check.
    if (mode !== this.isolationMode) { force = true; this.isolationMode = mode; }
    if (!force && this.isolation && t - this.isolationAt < ISOLATION_RECHECK_MS) { return this.isolation; }
    let out: ProbeOutcome;
    try { out = await this.o.probe(projects); } catch (err) { out = { ok: false, reason: `The isolation check failed: ${err instanceof Error ? err.message : String(err)}` }; }
    this.isolation = out.ok ? { ok: true, engines: out.engines, engineIssues: out.engineIssues ?? {}, mirrors: out.mirrors } : { ok: false, reason: out.reason };
    this.isolationAt = t;
    return this.isolation;
  }

  /** Start (never await) a lookup of every approved folder's identity; a fresh one costs nothing. */
  private warmIdentities(projects: ApprovedProjects): void {
    const ids = this.o.identities;
    if (!ids) { return; }
    for (const p of projects.projects) {
      try { void ids.warm(p.path).catch(() => undefined); } catch { /* identity never disturbs the loop */ }
    }
  }

  /**
   * The cached project_key of a folder, under the rule run-meta applies: dropped (never cut or
   * mangled) when it is too long or when redaction or the path scrub would change it.
   * Undefined when unknown or dropped. Never waits, never throws.
   */
  private knownKey(projectPath: string): string | undefined {
    try {
      const key = this.o.identities?.peek(projectPath)?.project_key;
      if (typeof key !== 'string' || key.length === 0 || key.length > PROJECT_KEY_MAX) { return undefined; }
      const memo = this.keyChecks.get(projectPath);
      let ok: boolean;
      if (memo?.key === key) {
        ok = memo.ok;
      } else {
        // No checker means no key: a key is sent only once it is known to leave the machine unchanged.
        ok = this.o.keyPasses ? this.o.keyPasses(key, projectPath) === true : false;
        this.keyChecks.set(projectPath, { key, ok });
      }
      return ok ? key : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The v1.3 features this machine takes: only those wired in, and the PC-bound ones (attachments the
   * child must read as this user, previews on this PC's localhost) only in local mode.
   */
  features(projects: ApprovedProjects): BuilderFeature[] {
    const local = projects.mode === 'local';
    const out: BuilderFeature[] = [];
    if (this.o.restoreBranch) { out.push('restore'); }
    if (this.o.attachments && local) { out.push('attachments'); }
    if (this.o.previews && local) { out.push('local-preview'); }
    if (this.o.publish) { out.push('publish'); }
    return out;
  }

  private capabilities(projects: ApprovedProjects, iso: Isolation | null): Capabilities {
    const ok = iso?.ok === true;
    const features = this.features(projects);
    let previews: LocalPreviewReport[] = [];
    if (features.includes('local-preview')) { try { previews = this.o.previews?.reports() ?? []; } catch { previews = []; } }
    return {
      mode: projects.mode === 'local' ? 'local' : 'isolated',
      // Only what this machine would actually accept: switched on, isolated (or local, by choice), and budgeted.
      remote_start: projects.remoteStart && ok && projects.dailyBudgetUsd !== null,
      // Never a path or a URL: ONOSOO only ever sees id, name, kinds and the cached project key.
      projects: projects.projects.map((p) => {
        const key = this.knownKey(p.path);
        return { id: p.id, name: p.name, kinds: [...p.kinds], ...(key ? { key } : {}), delivery: p.delivery ?? 'off' };
      }),
      // The daily cap the machine enforces, so ONOSOO can show it beside what a project spent today.
      ...(projects.dailyBudgetUsd !== null ? { daily_budget_usd: projects.dailyBudgetUsd } : {}),
      engines: ok ? [...(iso as { engines: string[] }).engines] : [],
      // Why an installed engine is not offered, so ONOSOO can say "not signed in" instead of showing nothing.
      ...(ok && Object.keys((iso as { engineIssues: Record<string, string> }).engineIssues).length > 0
        ? { engine_issues: { ...(iso as { engineIssues: Record<string, string> }).engineIssues } }
        : {}),
      // Protocol v1.3. Left out entirely when there are none, so an older ONOSOO sees what it always saw.
      ...(features.length > 0 ? { features } : {}),
      ...(features.includes('local-preview') ? { local_previews: previews } : {}),
    };
  }

  private async sendCapabilitiesIfChanged(projects: ApprovedProjects, iso: Isolation): Promise<void> {
    const caps = this.capabilities(projects, iso);
    const json = JSON.stringify(caps);
    if (json === this.lastCaps) { return; }
    if (await this.o.control.sendCapabilities(caps)) { this.lastCaps = json; }
  }

  // ─── Results ───

  private async deliver(id: string, result: CommandResult): Promise<ResultOutcome> {
    const out = await this.o.control.postResult(id, result);
    if (out === 'delivered' || out === 'final' || out === 'drop') {
      this.o.audit.outboxRemove(id);
      if (out === 'delivered' && result.status !== 'running') {
        try { this.o.audit.appendOrThrow({ id, kind: '', phase: 'delivered', decision: result.status }); } catch { /* informational */ }
      }
    }
    return out;
  }

  /**
   * Retry undelivered results, oldest first. Stops at the first one that must be
   * retried; when ONOSOO rate-limited it, resolves the wait it asked for (and this
   * cycle does not poll), else null.
   */
  private async flushOutbox(): Promise<number | null> {
    for (const item of this.o.audit.outboxList()) {
      if (this.o.control.revoked) { return null; }
      const out = await this.deliver(item.id, item.result);
      if (out === 'retry') {
        const ra = this.o.control.lastRetryAfterMs;
        return typeof ra === 'number' ? ra : null;
      }
    }
    return null;
  }

  /** Record a result (final ones in the audit log), queue it, and try to deliver it now. */
  private async finalize(id: string, kind: string, result: CommandResult): Promise<void> {
    if (result.status !== 'running') {
      try {
        this.o.audit.appendOrThrow({ id, kind, phase: 'final', decision: result.status, message: result.message, runId: result.run_id ?? null });
      } catch { /* the outbox still carries it */ }
    }
    try { this.o.audit.outboxAdd(id, result); } catch { /* delivered directly below */ }
    await this.deliver(id, result);
  }

  // ─── Commands ───

  private lookup(runId: string): { record: RemoteRunRecord | null; handStarted: boolean } {
    const record = this.o.runs.get(runId);
    return { record, handStarted: record ? false : isHandStarted(this.o.stateDir, runId) };
  }

  /** Handle one polled command. Never throws. */
  async handle(cmd: PolledCommand): Promise<void> {
    if (this.seen.has(cmd.id) || this.lockedOut) { return; }
    const kind = 'invalid' in cmd ? 'invalid' : cmd.kind;
    const p = 'invalid' in cmd ? {} : cmd.payload;
    try {
      this.o.audit.appendOrThrow({
        id: cmd.id, kind, phase: 'received',
        requestedBy: 'invalid' in cmd ? null : cmd.requested_by ?? null,
        createdAt: 'invalid' in cmd ? null : cmd.created_at ?? null,
        projectId: typeof p.project_id === 'string' ? p.project_id : null,
        runId: typeof p.run_id === 'string' ? p.run_id : null,
        prd: typeof p.prd === 'string' ? p.prd : null,
      });
    } catch {
      this.seen.add(cmd.id);
      await this.o.control.postResult(cmd.id, { status: 'failed', message: AUDIT_UNAVAILABLE });
      return;
    }
    this.seen.add(cmd.id);
    try {
      await this.decideAndAct(cmd);
    } catch (err) {
      await this.finalize(cmd.id, kind, { status: 'failed', message: `MOAG could not handle this command: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  private async reject(id: string, kind: string, message: string): Promise<void> {
    try { this.o.audit.appendOrThrow({ id, kind, phase: 'decided', decision: 'rejected', message }); } catch { /* final below */ }
    await this.finalize(id, kind, { status: 'rejected', message });
  }

  private async decideAndAct(cmd: PolledCommand): Promise<void> {
    if ('invalid' in cmd) { await this.reject(cmd.id, 'invalid', cmd.invalid); return; }
    const v = validatePayload(cmd.kind, cmd.payload);
    if (!v.ok) { await this.reject(cmd.id, cmd.kind, v.message); return; }
    const projects = this.o.loadProjects();
    const value = v.value;

    if (value.kind === 'stop') {
      const msg = checkStop(this.lookup(value.payload.run_id));
      if (msg) { await this.reject(cmd.id, 'stop', msg); return; }
      const sup = this.active && this.active.runId === value.payload.run_id ? this.active : null;
      if (!sup) { await this.finalize(cmd.id, 'stop', { status: 'failed', message: 'This run is no longer running on this PC.' }); return; }
      this.o.audit.appendOrThrow({ id: cmd.id, kind: 'stop', phase: 'running', runId: sup.runId });
      // Do not hold up polling: the result follows the child's exit.
      void sup.stop().then((exit) => this.finalize(cmd.id, 'stop', exit.failure === FORCE_STOPPED_MESSAGE
        ? { status: 'failed', message: FORCE_STOPPED_MESSAGE, run_id: sup.runId }
        : { status: 'succeeded', message: 'The run was stopped.', run_id: sup.runId }));
      return;
    }

    // v1.3: none of these takes the run slot, runs an engine or spends anything.
    if (value.kind === 'restore') { await this.restoreCommand(cmd.id, value.payload.run_id, projects); return; }
    if (value.kind === 'publish') { await this.publishCommand(cmd.id, value.payload.run_id, projects); return; }
    if (value.kind === 'preview-start' || value.kind === 'preview-stop') { await this.previewCommand(cmd.id, value, projects); return; }

    // Everything else starts a run: claim the one slot before any await.
    if (this.slotClaimed || this.stopped) { await this.reject(cmd.id, value.kind, BUSY); return; }
    this.slotClaimed = true;
    let handedOff = false;
    try {
      const iso = await this.checkIsolation(projects, true);
      const isoReason = iso.ok ? null : iso.reason;
      if (value.kind === 'start-run') {
        handedOff = await this.startRunCommand(cmd.id, value.payload, projects, iso, isoReason);
      } else {
        handedOff = await this.resumeCommand(cmd.id, value.kind, value.payload, projects, iso, isoReason);
      }
    } finally {
      if (!handedOff) { this.slotClaimed = false; this.activeBranch = null; }
    }
  }

  // ─── v1.3: restore, publish, previews ───

  /** Run `work` without holding up polling; close() waits for it (bounded). Never rejects. */
  private inBackground(id: string, kind: string, work: () => Promise<void>): void {
    const p: Promise<void> = Promise.resolve().then(work).catch((err) => this.finalize(id, kind, {
      status: 'failed', message: `MOAG could not handle this command: ${err instanceof Error ? err.message : String(err)}`,
    })).catch(() => undefined).finally(() => { this.background.delete(p); });
    this.background.add(p);
  }

  /** The finished run a restore or publish acts on, or why there is none (already rejected). */
  private async finishedRun(id: string, kind: string, runId: string, projects: ApprovedProjects): Promise<{ record: RemoteRunRecord; project: ApprovedProject } | null> {
    const l = this.lookup(runId);
    if (!l.record) { await this.reject(id, kind, l.handStarted ? HAND_STARTED : UNKNOWN_RUN); return null; }
    const record = l.record;
    if (record.outcome === 'live') { await this.reject(id, kind, 'This run is still in progress; try again once it ends.'); return null; }
    const project = projects.projects.find((x) => x.id === record.projectId);
    if (!project) { await this.reject(id, kind, `Project "${record.projectId}" is no longer on this PC's approved list.`); return null; }
    if (this.activeBranch && this.activeBranch.projectId === record.projectId && this.activeBranch.branch === record.branch) {
      await this.reject(id, kind, 'A run is working on this branch right now; try again once it ends.');
      return null;
    }
    return { record, project };
  }

  private async restoreCommand(id: string, runId: string, projects: ApprovedProjects): Promise<void> {
    if (!this.o.restoreBranch) { await this.reject(id, 'restore', 'This PC does not take restore commands.'); return; }
    const found = await this.finishedRun(id, 'restore', runId, projects);
    if (!found) { return; }
    const { record, project } = found;
    if (record.outcome !== 'finished') { await this.reject(id, 'restore', 'This run did not finish (MOAG stopped in the middle of it), so there is no version of it to restore.'); return; }
    if (!record.branchTip) { await this.reject(id, 'restore', 'This run left no version behind to restore (it made no commits).'); return; }
    const key = `${project.id}\0${record.branch}`;
    if (this.restoring.has(key)) { await this.reject(id, 'restore', 'This branch is already being restored; try again in a moment.'); return; }
    this.restoring.add(key);
    try { this.o.audit.appendOrThrow({ id, kind: 'restore', phase: 'running', runId, projectId: project.id }); } catch { /* the final entry still records it */ }
    const restoreBranch = this.o.restoreBranch;
    const branchTip = record.branchTip;
    this.inBackground(id, 'restore', async () => {
      try {
        const out = await restoreBranch({ projectPath: project.path, branch: record.branch, branchTip, runId, branchPrefix: this.o.branchPrefix });
        if (!out.ok) {
          if (out.refused) { await this.reject(id, 'restore', out.message); } else { await this.finalize(id, 'restore', { status: 'failed', message: out.message, run_id: runId }); }
          return;
        }
        if (!out.changed) {
          await this.finalize(id, 'restore', { status: 'succeeded', message: `${record.branch} already matches the version from run ${runId}; nothing changed.`, run_id: runId });
          return;
        }
        let message = `Restored ${record.branch} to the version from run ${runId}.`;
        if ((project.delivery === 'branch' || project.delivery === 'draft-pr') && this.o.pushBranch) {
          const pushed = await this.o.pushBranch(project, record.branch).catch((err: unknown) => ({ ok: false as const, message: err instanceof Error ? err.message : String(err) }));
          if (!pushed.ok) { message += ` It is restored on this PC but was not pushed: ${pushed.message}`; }
        }
        void this.o.previews?.branchUpdated(project, record.branch).catch(() => undefined);
        await this.finalize(id, 'restore', { status: 'succeeded', message, run_id: runId });
      } finally {
        this.restoring.delete(key);
      }
    });
  }

  /** The run's pull request; a follow-up run on the same branch shares the one its thread opened. */
  private prUrlFor(record: RemoteRunRecord): string | null {
    const own = runPrUrl(record);
    if (own) { return own; }
    let best: { at: string; url: string } | null = null;
    for (const r of this.o.runs.list()) {
      if (r.projectId !== record.projectId || r.branch !== record.branch) { continue; }
      const url = runPrUrl(r);
      if (url && (!best || r.startedAt > best.at)) { best = { at: r.startedAt, url }; }
    }
    return best ? best.url : null;
  }

  private async publishCommand(id: string, runId: string, projects: ApprovedProjects): Promise<void> {
    if (!this.o.publish) { await this.reject(id, 'publish', 'This PC does not take publish commands.'); return; }
    const found = await this.finishedRun(id, 'publish', runId, projects);
    if (!found) { return; }
    const { record, project } = found;
    if (project.delivery !== 'draft-pr') {
      await this.reject(id, 'publish', 'This project does not open pull requests from this PC (its delivery is not "draft-pr"), so there is nothing to publish.');
      return;
    }
    const prUrl = this.prUrlFor(record);
    if (!prUrl) { await this.reject(id, 'publish', 'This run has no pull request to publish.'); return; }
    try { this.o.audit.appendOrThrow({ id, kind: 'publish', phase: 'running', runId, projectId: project.id }); } catch { /* the final entry still records it */ }
    const publish = this.o.publish;
    this.inBackground(id, 'publish', async () => {
      const out = await publish({ projectPath: project.path, branch: record.branch, delivery: project.delivery, prUrl });
      if (!out.ok) {
        if (out.refused) { await this.reject(id, 'publish', out.message); } else { await this.finalize(id, 'publish', { status: 'failed', message: out.message, run_id: runId }); }
        return;
      }
      const current = this.o.runs.get(runId);
      if (current) { current.publishedAt = this.now().toISOString(); try { this.o.runs.save(current); } catch { /* informational */ } }
      await this.finalize(id, 'publish', { status: 'succeeded', message: out.message, run_id: runId });
    });
  }

  private async previewCommand(
    id: string, value: { kind: 'preview-start'; payload: { project_id: string; branch: string } } | { kind: 'preview-stop'; payload: { project_id: string } },
    projects: ApprovedProjects,
  ): Promise<void> {
    const kind = value.kind;
    const previews = this.o.previews;
    if (!previews) { await this.reject(id, kind, 'This PC does not run local previews.'); return; }
    if (projects.mode !== 'local') {
      await this.reject(id, kind, 'Local previews run only when this PC builds in local mode ("mode": "local" in projects.json). It builds in the isolated mode.');
      return;
    }
    const project = projects.projects.find((x) => x.id === value.payload.project_id);
    if (!project) { await this.reject(id, kind, `Project "${value.payload.project_id.slice(0, 64)}" is not on this PC's approved list.`); return; }
    if (this.stopped) { await this.reject(id, kind, 'MOAG is shutting down.'); return; }
    try { this.o.audit.appendOrThrow({ id, kind, phase: 'running', projectId: project.id }); } catch { /* the final entry still records it */ }
    if (value.kind === 'preview-stop') {
      this.inBackground(id, kind, async () => {
        const was = await previews.stop(project.id);
        await this.finalize(id, kind, { status: 'succeeded', message: was ? 'The preview was stopped.' : 'No preview was running for this project.' });
      });
      return;
    }
    const branch = value.payload.branch;
    await this.finalize(id, kind, { status: 'running', message: 'Starting the preview on this PC.' });
    this.inBackground(id, kind, async () => {
      const report = await previews.start(project, branch);
      await this.finalize(id, kind, report.status === 'running'
        ? { status: 'succeeded', message: `The preview of ${branch} is running on this PC.` }
        : { status: 'failed', message: report.message || 'The preview could not start.' });
    });
  }

  private async startRunCommand(id: string, payload: StartRunPayload, projects: ApprovedProjects, iso: Isolation, isoReason: string | null): Promise<boolean> {
    const remaining = projects.dailyBudgetUsd === null ? 0 : this.o.ledger.remaining(projects.dailyBudgetUsd);
    const project = projects.projects.find((x) => x.id === payload.project_id);
    const decision = checkStartRun(payload, {
      projects, ledgerRemaining: remaining, engines: iso.ok ? iso.engines : [],
      projectDefaultEngine: project && this.o.projectDefaultEngine ? this.o.projectDefaultEngine(project) : null,
      active: false, isolation: isoReason, branchPrefix: this.o.branchPrefix,
    });
    if ('reject' in decision) { await this.reject(id, 'start-run', decision.reject); return false; }
    if (payload.continue_branch && this.restoring.has(`${decision.project.id}\0${payload.continue_branch}`)) {
      await this.reject(id, 'start-run', 'This branch is being restored right now; send the message again in a moment.');
      return false;
    }
    // Attached images are fetched before anything is reserved or started: a run never starts without them.
    let runId: string | undefined;
    let goalNote: string | undefined;
    let attachmentsOf: string | null = null;
    if (payload.attachments && payload.attachments.length > 0) {
      if (!this.o.attachments || projects.mode !== 'local') {
        await this.reject(id, 'start-run', 'This PC cannot take attached images (only a PC that builds in local mode can). Send the message without them.');
        return false;
      }
      runId = this.o.newRunId();
      const got = await this.o.attachments.fetch(runId, payload.attachments).catch((err: unknown) => ({ ok: false as const, reason: `The attached images could not be downloaded: ${err instanceof Error ? err.message : String(err)}` }));
      if (!got.ok) { await this.reject(id, 'start-run', got.reason); return false; }
      attachmentsOf = runId;
      goalNote = attachmentGoalNote(got.files);
    }
    const removeAttachments = (): void => { if (attachmentsOf) { try { this.o.attachments?.remove(attachmentsOf); } catch { /* best effort */ } } };
    let launched = false;
    try {
      launched = await this.launch(id, 'start-run', {
        project: decision.project, engine: decision.engine, allotment: decision.allotment,
        goal: payload.goal, prd: payload.prd, continueBranch: payload.continue_branch, projects, iso,
        planKind: payload.prd ? 'prd' : 'goal',
        ...(runId ? { runId } : {}), ...(goalNote ? { goalNote } : {}),
        onEnded: removeAttachments,
      });
    } finally {
      if (!launched) { removeAttachments(); }
    }
    return launched;
  }

  private async resumeCommand(
    id: string, kind: 'approve' | 'skip' | 'retry', payload: { run_id: string; task_id?: string },
    projects: ApprovedProjects, iso: Isolation, isoReason: string | null,
  ): Promise<boolean> {
    const l = this.lookup(payload.run_id);
    const msg = kind === 'retry' ? checkRetry(l, payload.task_id, false) : checkGateDecision(kind, l, payload.task_id as string, false);
    if (msg) { await this.reject(id, kind, msg); return false; }
    const parent = l.record as RemoteRunRecord;
    if (isoReason) { await this.reject(id, kind, isoReason); return false; }
    if (!projects.remoteStart) { await this.reject(id, kind, REMOTE_START_OFF); return false; }
    if (projects.dailyBudgetUsd === null) { await this.reject(id, kind, NO_DAILY_BUDGET); return false; }
    const project = projects.projects.find((x) => x.id === parent.projectId);
    if (!project) { await this.reject(id, kind, `Project "${parent.projectId}" is no longer on this PC's approved list.`); return false; }
    const engines = iso.ok ? iso.engines : [];
    if (!engines.includes(parent.engine)) { await this.reject(id, kind, `The engine "${parent.engine}" is no longer available for remote runs on this PC.`); return false; }
    const remaining = this.o.ledger.remaining(projects.dailyBudgetUsd);
    if (parent.allotment > remaining + 1e-9) {
      await this.reject(id, kind, `This run asks for ${usd(parent.allotment)} but only ${usd(remaining)} of today's ${usd(projects.dailyBudgetUsd)} remote budget is left.`);
      return false;
    }
    const loaded = this.o.runs.load(parent.runId);
    if (!loaded) { await this.reject(id, kind, 'This run\'s record could not be read.'); return false; }
    const plan: Plan = loaded.plan;
    if (kind === 'retry') { prepareRetry(plan, payload.task_id); }
    else { prepareGateDecision(plan, payload.task_id as string, kind); }
    // The snapshot lives in a file: re-validate it like a freshly generated plan. A goal-only
    // run (planKind 'goal') never had a ship gate and does not get one now.
    const planKind: 'goal' | 'prd' = parent.planKind === 'goal' ? 'goal' : 'prd';
    const snapshot = transformGeneratedPlan(dehydratePlan(plan), { gates: planKind === 'prd' });
    const refusal = reviewRemotePlan(snapshot, engines);
    if (refusal) { await this.reject(id, kind, refusal); return false; }
    // Where the parent's work is:
    //   (a) the project's branch holds all of it — the parent finished and its import did not
    //       fail, or the project's tip IS the tip the parent reported → continue from it;
    //   (b) no branch in the project, and the parent finished cleanly saying it made no
    //       commits → a fresh branch from its start;
    //   (c) anything else → some of its commits exist only in the runner's mirror: continue
    //       from that copy. A project branch that exists but is behind is fine: the mirror's
    //       tip descends from it, so the import fast-forwards. Continuing from the project's
    //       branch here would reset the mirror's branch to it and drop that work.
    let projectTip: string | null = null;
    let exists: boolean;
    if (this.o.projectBranchTip) {
      projectTip = await this.o.projectBranchTip(project.path, parent.branch);
      exists = projectTip !== null;
    } else {
      exists = this.o.branchExists ? await this.o.branchExists(project.path, parent.branch) : true;
    }
    const delivered = parent.outcome === 'finished' && !parent.importError;
    const tipMatches = projectTip !== null && parent.branchTip !== undefined && projectTip === parent.branchTip;
    const cleanNoCommits = parent.outcome === 'finished' && parent.commitsSent === false && !parent.importError;
    const where = exists && (delivered || tipMatches)
      ? { continueBranch: parent.branch }
      : !exists && cleanNoCommits
        ? { startSha: parent.startSha }
        : { startSha: parent.startSha, resumeFromMirrorBranch: parent.branch, ...(parent.branchTip ? { expectedTip: parent.branchTip } : {}) };
    return this.launch(id, kind, {
      project, engine: parent.engine, allotment: parent.allotment, snapshot, planKind,
      ...where,
      parentRunId: parent.runId, projects, iso,
      // The parent is decided only once the new run is actually under way.
      onLaunched: () => {
        parent.decided = { kind, commandId: id, at: this.now().toISOString() };
        this.o.runs.save(parent);
      },
      onNotStarted: () => {
        const current = this.o.runs.get(parent.runId);
        if (current?.decided?.commandId === id) {
          delete current.decided;
          this.o.runs.save(current);
        }
      },
    });
  }

  /** Reserve, report running, bundle, record, spawn. Resolves true once the slot belongs to the run. */
  private async launch(id: string, kind: string, r: LaunchRequest): Promise<boolean> {
    const daily = r.projects.dailyBudgetUsd as number;
    const runId = r.runId ?? this.o.newRunId();
    if (!this.o.ledger.reserve(runId, r.allotment, daily)) {
      const remaining = this.o.ledger.remaining(daily);
      await this.reject(id, kind, `This run asks for ${usd(r.allotment)} but only ${usd(remaining)} of today's ${usd(daily)} remote budget is left.`);
      return false;
    }
    this.o.audit.appendOrThrow({ id, kind, phase: 'decided', decision: 'accepted', projectId: r.project.id, runId });
    await this.finalize(id, kind, { status: 'running', message: 'Preparing the run on this PC.', run_id: runId });

    const branch = r.continueBranch ?? r.resumeFromMirrorBranch ?? branchNameFor(this.o.branchPrefix, r.project.id, runId);
    // From here a restore or publish of this branch waits for the run (cleared when the slot is released).
    this.activeBranch = { projectId: r.project.id, branch };
    // The identity of the approved project's own folder (never the worktree), looked up alongside the bundle.
    const identityP = lookupIdentityWithin(this.o.identities, r.project.path);
    const inbound = await this.o.exportBundle(r.project.path, {
      ...(r.continueBranch ? { continueBranch: r.continueBranch } : {}),
      ...(r.startSha ? { startSha: r.startSha } : {}),
      haveShas: r.iso.ok ? r.iso.mirrors[r.project.id] ?? [] : [],
    });
    // Awaited before the shutdown check: a close() during the (bounded) wait must stop this launch.
    const identity = await identityP;
    if (!inbound.ok || this.stopped) {
      this.o.ledger.settle(runId);
      await this.finalize(id, kind, { status: 'failed', message: inbound.ok ? 'MOAG is shutting down.' : inbound.reason, run_id: runId });
      return false;
    }
    const record: RemoteRunRecord = {
      runId, projectId: r.project.id, commandId: id, kind, ...(r.parentRunId ? { parentRunId: r.parentRunId } : {}),
      branch, startSha: inbound.startSha, engine: r.engine, allotment: r.allotment, startedAt: this.now().toISOString(),
      exitCode: null, outcome: 'live', gateTaskId: null, planKind: r.planKind,
      snapshot: r.snapshot ?? dehydratePlan(createEmptyPlan(r.goal ? r.goal.slice(0, 80) : 'Remote run')),
    };
    this.o.runs.save(record);
    const engines = r.iso.ok ? r.iso.engines : [r.engine];
    const specLine = JSON.stringify({
      op: 'run', runId, projectId: r.project.id, branch, branchPrefix: this.o.branchPrefix, baseSha: inbound.baseSha, startSha: inbound.startSha,
      engine: r.engine, engines, allotment: r.allotment, bundleBytes: inbound.bundle.length, engineEnv: this.o.engineEnv, planKind: r.planKind,
      ...(r.resumeFromMirrorBranch ? { resumeFromMirrorBranch: r.resumeFromMirrorBranch } : {}),
      ...(r.expectedTip ? { expectedTip: r.expectedTip } : {}),
      ...(r.projects.mode === 'local' && this.o.localRoot ? { localRoot: this.o.localRoot } : {}),
      ...(r.goal || r.goalNote ? { goal: [r.goal, r.goalNote].filter(Boolean).join('\n\n') } : {}),
      ...(r.prd ? { prd: r.prd } : {}), ...(r.snapshot ? { snapshot: r.snapshot } : {}),
    });
    let startedReported = false;
    const sup = this.o.supervisorFactory({
      record, project: r.project, specLine, bundle: inbound.bundle, identity,
      onStarted: (rid) => {
        startedReported = true;
        void this.finalize(id, kind, { status: 'succeeded', message: 'The run started on this PC.', run_id: rid });
      },
      onExit: (exit) => {
        if (this.active === sup) { this.active = null; }
        this.slotClaimed = false;
        this.activeBranch = null;
        try { r.onEnded?.(); } catch { /* best effort */ }
        if (!startedReported) {
          try { r.onNotStarted?.(); } catch { /* best effort */ }
          void this.finalize(id, kind, { status: 'failed', message: exit.failure ?? 'The run ended before it started.', run_id: runId });
        }
        // A preview on this branch follows the run's new tip (the page reloads by itself).
        if (exit.record.outcome === 'finished' && !exit.record.importError && this.o.previews) {
          try { void this.o.previews.branchUpdated(r.project, exit.record.branch).catch(() => undefined); } catch { /* never disturbs the run */ }
        }
      },
    });
    this.active = sup;
    this.o.audit.appendOrThrow({ id, kind, phase: 'running', runId });
    sup.start();
    try { r.onLaunched?.(); } catch { /* the run is under way regardless */ }
    return true;
  }
}

/** Bounded (IDENTITY_WAIT_MS) identity lookup of a project folder; null without a cache. Never rejects. */
function lookupIdentityWithin(
  identities: Pick<ProjectIdentityCache, 'within'> | undefined, projectPath: string,
): Promise<ProjectIdentity | null> {
  if (!identities) { return Promise.resolve(null); }
  try {
    return identities.within(projectPath, IDENTITY_WAIT_MS).catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

/** Build a host. */
export function createCommandHost(opts: CommandHostOptions): CommandHost {
  return new CommandHost(opts);
}
