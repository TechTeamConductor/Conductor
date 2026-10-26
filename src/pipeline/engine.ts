import { join } from 'node:path';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { tmpdir } from 'node:os';
import { SUMMARY_SCHEMA } from '../context/summaries.ts';
import type { ProviderId, Config, NextStep, RepoConfig, Run } from '../types.ts';
import type { RunStore } from '../store.ts';
import { newRun } from '../store.ts';
import type { PersistentState } from '../config.ts';
import { loadState, saveState } from '../config.ts';
import type { Agents } from '../agents/provider.ts';
import type { EmitEvent } from '../agents/claude.ts';
import { errMsg, sha1, systemClock, truncate, type Clock } from '../util.ts';
import { loadEnvSecrets, redact } from '../redact.ts';
import { logger } from '../log.ts';
import { notify as defaultNotify } from '../notify.ts';
import * as W from '../git/worktree.ts';
import { spawnSync } from 'node:child_process';
import { FALLBACK_IDENTITY, checkPerson, ship, validDeveloperIdentity } from '../git/ship.ts';
import type { EnvEntry, FixtureEdits, HoldKind } from '../git/ship.ts';
import { RESOLVER_MAX_PER_HOUR, SHIP_SCAN_CAUSE } from './resolver-limits.ts';
import { git } from '../git/exec.ts';
import { diffGitMeta, revertGitMeta, snapshotGitMeta } from '../git/meta.ts';
import { loadEnvEntries } from '../git/envvalues.ts';
import { fixtureRewriteNote, testOrFixturePath } from '../git/fixture-hold.ts';
import { pushRemoteOf } from '../config.ts';
import { completeAutoOwnsPush, effectiveRecovery, effectiveShip } from '../policy/policy.ts';
import * as Rec from './recovery.ts';
import { ToolBans, type RepoId } from './bans.ts';
import { metaFingerprint, sameFingerprint } from '../git/meta.ts';
import { scanTextHit } from '../git/branchscan.ts';
import { shipExcludeEdits } from './strip.ts';
import type { Board, Project, WorkItem } from '../board/index.ts';
import { BoardError } from '../board/index.ts';
import { TAINTED_ACTORS } from '../board/types.ts';
import { laneForRun } from '../board/lanes.ts';
import { Effects } from './effects.ts';
import { graphBudgets, projectItemLane } from './graph.ts';
import { Semaphore } from './semaphore.ts';
import { OfflineProbe, backoffFor, type Fetcher } from '../net/offline.ts';
import { ContextService, type ContextLike } from '../context/service.ts';
import type { PipelineCtx } from './context.ts';
import { Stages } from './stages.ts';
import { PROVIDER_IDS, capabilitiesOf, providerLabel } from '../agents/providers/registry.ts';
import { effectiveReadOnlyTier, readOnlyTier } from '../agents/providers/verification.ts';
import { currentCodexBinding } from '../agents/providers/codex.ts';
import { CANARY_VERSION } from '../agents/providers/canary.ts';
import { route, type AccountState, type ProviderState, type States } from '../agents/routing.ts';
import { resolveBin } from '../config.ts';
import type { Role } from '../agents/roles.ts';
import { DEFAULT_ACCOUNT, accountKey, type AccountRef } from '../accounts/types.ts';
import { effectiveLimitRule } from '../accounts/limit-rule.ts';
import { accountBuildOk } from '../agents/providers/verification.ts';
import { isRemoving } from '../accounts/profile.ts';
import { candidateSel, modelOffered } from '../models/select.ts';
import type { AgentResult, LimitInfo } from '../types.ts';

const log = logger('engine');
const TERMINAL = new Set(['finished', 'aborted']);
const PAUSE_CEILING_MS = 24 * 60 * 60_000;
/** Lanes a human may set (Conductor owns active / needs_you / review). */
export const HUMAN_MOVES = ['backlog', 'todo', 'done', 'canceled'] as const;
export type HumanMove = (typeof HUMAN_MOVES)[number];
const TICK_MS = 5000;
/** A held Ship is tried again after this long (a sibling card may have shipped, a remote may be back). Retry on the card runs it at once. */
const SHIP_RETRY_MS = 2 * 60_000;

export interface EngineDeps {
  getConfig: () => Config;
  setConfig?: (cfg: Config) => void;
  store: RunStore;
  board: Board;
  agents: Agents;
  clock?: Clock;
  notify?: (title: string, message: string) => void;
  persistent?: { load(): PersistentState; save(s: PersistentState): void };
  /** Extra redaction secrets (e.g. provider API keys). */
  secrets?: () => string[];
  /** The project context engine; the real one is created when omitted (tests may pass a stub). */
  context?: ContextLike;
  /** Connectivity probe fetcher: omitted/null = the probe is off (always `unknown`); the runtime passes the real `fetch`. */
  offlineFetcher?: Fetcher | null;
}

type Job = { ac: AbortController; promise: Promise<void> };

/** 2–6 capital letters derived from a repository name, unique among `taken`. */
export function deriveProjectKey(name: string, taken: ReadonlySet<string>): string {
  const letters = name.toUpperCase().replace(/[^A-Z]/g, '');
  const base = (letters + 'XXXXXX').slice(0, 6);
  for (let n = 3; n <= 6; n++) {
    const k = base.slice(0, n);
    if (!taken.has(k)) return k;
  }
  for (let i = 0; i < 26 * 26; i++) {
    const k = base.slice(0, 4) + String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26));
    if (!taken.has(k)) return k;
  }
  return base;
}

export class Engine {
  readonly store: RunStore;
  readonly board: Board;
  private d: EngineDeps;
  private clock: Clock;
  private stages: Stages;
  readonly effects: Effects;
  private jobs = new Map<string, Job>();
  /** M8-3: usage-limit pauses per ACCOUNT (`provider:id`), in memory (D-E), capped at 24 h. */
  private pauses = new Map<string, { until: number; reason: string }>();
  /** M8-3: which account each running job's current attempt uses (removal ⇒ restart). */
  private jobAccount = new Map<string, string>();
  /** M8-3: a named account whose pre-flight failed at its last check is `unavailable` (never routed) until a check passes. */
  private accountUnavailable = new Set<string>();
  private globalPaused = false;
  private pauseReason: string | undefined;
  private lastPollAt: number | null = null;
  private ignored: { key: string; reason: string }[] = [];
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private tickAgain = false;
  private stopped = true;
  private failCounts = new Map<string, number>();
  private quotaMap = new Map<string, { utilization7d?: number; utilization5h?: number; resetsAt?: number; rejected?: boolean }>();
  private envSecretCache = new Map<string, { at: number; vals: string[] }>();
  private envEntryCache = new Map<string, { at: number; vals: EnvEntry[] }>();
  /** Ships run one at a time, oldest card first (an older card's commits sit below a newer card's). */
  private shipWorker: Promise<void> | null = null;
  /** Repositories Ship holds from just before its last check until the push ends: no job starts there meanwhile (the cards stay queued). */
  private shipping = new Set<string>();
  private changeListeners = new Set<() => void>();
  private unsubBoard: (() => void) | null = null;
  /** The ONE cap on concurrent read-only analysis calls across all runs (task graphs). */
  private analysisSem = new Semaphore(() => this.d.getConfig().pipeline.readOnlyParallel);
  /** The ONE cap on concurrent builds (graph items and whole-card builds), `pipeline.maxParallel`. */
  private buildSem = new Semaphore(() => this.d.getConfig().pipeline.maxParallel);
  private context!: ContextLike;
  readonly probe: OfflineProbe;
  private persistentDeps: { load(): PersistentState; save(s: PersistentState): void };
  private healthRefresh: (() => Promise<void>) | null = null;
  /** D5 tool bans: engine-owned, outside every run record (src/pipeline/bans.ts). */
  private bans: ToolBans;
  private healthSource: (() => Partial<Record<ProviderId, { found?: boolean; ok?: boolean; loggedIn?: boolean; version?: string }> | null | undefined>) | null = null;

  constructor(deps: EngineDeps) {
    this.d = deps;
    this.store = deps.store;
    this.board = deps.board;
    this.clock = deps.clock ?? systemClock;
    this.persistentDeps = deps.persistent ?? { load: loadState, save: saveState };
    this.effects = new Effects({ store: deps.store, board: deps.board, secrets: (r) => this.secretsFor(r), now: () => this.clock.now() });
    this.probe = new OfflineProbe({ fetcher: deps.offlineFetcher ?? null, now: () => this.clock.now() });
    this.bans = new ToolBans();
    this.context = deps.context ?? new ContextService({ board: deps.board, getConfig: deps.getConfig, now: () => this.clock.now(), summarise: (prompt) => this.summariseCall(prompt) });
    this.stages = new Stages(this.makeCtx());
  }

  // ───────────────────────── context for stages ─────────────────────────
  private makeCtx(): PipelineCtx {
    return {
      cfg: () => this.d.getConfig(),
      store: this.d.store,
      board: this.d.board,
      agents: this.d.agents,
      clock: this.clock,
      effects: this.effects,
      notify: (t, m) => (this.d.notify ?? defaultNotify)(t, m),
      persistent: this.persistentDeps,
      secretsFor: (r) => this.secretsFor(r),
      scanEntriesFor: (r) => this.scanEntriesFor(r),
      shipEffective: () => this.shipEffective(),
      signal: (key) => this.jobs.get(key)?.ac.signal ?? new AbortController().signal,
      emit: (key, ev) => this.emit(key, ev),
      hist: (key, text) => this.d.store.update(key, (r) => void r.history.push({ ts: this.clock.now(), text })),
      routeStates: (role) => this.routeStates(role),
      bannedFor: (repo) => this.bannedIn(repo),
      recordTamper: (repo, provider, code, tid) => {
        const id = this.repoId(repo);
        if (!id) throw new Error(`repository "${repo}" is not registered`);
        return this.bans.record(id, provider, code, this.clock.now(), tid);
      },
      quarantineRepo: (repo, q) => {
        const id = this.repoId(repo);
        if (!id) return false;
        const saved = this.bans.quarantine(id, { ...q, since: this.clock.now() });
        void this.haltRepoJobs(repo, q.key); // A3: a job already running in that repository is stopped cleanly and waits too
        return saved;
      },
      repoQuarantined: (repo) => this.repoQuarantined(repo),
      flushBans: () => this.bans.flush(),
      freshHealth: () => this.freshHealth(),
      providerPause: (ref, until, reason) => this.accountPause(ref, until, reason),
      pausedUntil: (ref) => this.activePause(accountKey(ref)),
      limitRule: () => effectiveLimitRule(this.d.getConfig()),
      noteCandidate: (key, ref) => this.noteCandidate(key, ref),
      tickSoon: () => this.tickSoon(),
      enginePaused: () => this.globalPaused,
      analysisSlot: (signal) => this.analysisSem.acquire(signal),
      buildSlot: (signal) => this.buildSem.acquire(signal),
      context: this.context,
      networkState: () => this.probe.check(),
      recordQuota: (ref, q) => this.recordQuota(ref, q),
    };
  }

  private emit(key: string, ev: EmitEvent): void {
    const run = this.d.store.get(key);
    const text = ev.text !== undefined && run ? redact(ev.text, this.secretsFor(run)) : ev.text;
    this.d.store.appendEvent(key, { ...ev, text });
  }

  /** Last known CLI health (the dashboard's cache). Without it every provider is assumed installed and auth unknown; spawn errors still name the real problem. */
  setHealthSource(fn: () => Partial<Record<ProviderId, { found?: boolean; ok?: boolean; loggedIn?: boolean; version?: string }> | null | undefined>, refresh?: () => Promise<void>): void {
    this.healthSource = fn;
    this.healthRefresh = refresh ?? null;
  }

  /**
   * Routing must not depend on a dashboard having looked recently: when the last reading is missing or stale the engine refreshes the
   * zero-quota health itself (bounded to 8 s; a failed refresh just means "unknown", which routes as installed).
   */
  async freshHealth(): Promise<void> {
    if (!this.healthRefresh || this.healthSource?.()) return;
    try {
      await Promise.race([this.healthRefresh(), new Promise<void>((r) => setTimeout(r, 8000).unref())]);
    } catch {
      /* unknown */
    }
  }

  /**
   * The router's view of every provider: capabilities derived from code, tier, CLI-reported health/auth, CLI-reported pauses — and (M8-3)
   * every account of the tool in config order. `role` given ⇒ `offersModel` per account (the selection THAT candidate would run); else null.
   */
  routeStates(role?: Role): States {
    const cfg = this.d.getConfig();
    const health = this.healthSource?.() ?? {};
    const now = this.clock.now();
    const out = {} as Record<ProviderId, ProviderState>;
    for (const id of PROVIDER_IDS) {
      const bin = (cfg.agents as Record<string, { bin: string } | undefined>)[id]?.bin;
      const h = Object.hasOwn(health, id) ? health[id] : undefined;
      const toolAuth: ProviderState['auth'] = h?.loggedIn === false ? 'not-logged-in' : h?.loggedIn === true ? 'ok' : 'unknown';
      const sel = role ? candidateSel(cfg, role, id) : null;
      const metas = cfg.accounts?.[id] ?? [{ id: DEFAULT_ACCOUNT, name: '' }];
      const accounts: AccountState[] = metas.map((m) => {
        const isDefault = m.id === DEFAULT_ACCOUNT;
        const ref = { provider: id, id: m.id };
        const enabled = isDefault || (id !== 'codex' && !isRemoving(ref) && !this.accountUnavailable.has(accountKey(ref))); // S24: named Codex is dormant
        let offersModel: boolean | null = null;
        if (sel) {
          try {
            offersModel = modelOffered(id, this.d.agents.catalogOf(id, m.id), sel);
          } catch {
            offersModel = null;
          }
        }
        return { id: m.id, name: m.name, isDefault, enabled, auth: isDefault ? toolAuth : this.namedAuth(ref), pausedUntil: this.activePause(accountKey(ref))?.until ?? null, offersModel, buildOk: accountBuildOk(id, isDefault) };
      });
      // provider-level pause (compat + the dashboard): paused only while EVERY enabled account is
      const en = accounts.filter((a) => a.enabled);
      const allPaused = en.length > 0 && en.every((a) => a.pausedUntil !== null && a.pausedUntil > now);
      out[id] = {
        caps: capabilitiesOf(this.d.agents.provider(id)),
        // code constant, adjusted by the add-only canary records (a pass counts only while the install still matches what was tested)
        tier: id === 'codex' ? effectiveReadOnlyTier('codex', currentCodexBinding(cfg.agents.codex.bin, h?.version, CANARY_VERSION)) : readOnlyTier(id),
        installed: (bin ? resolveBin(bin) !== null : true) && h?.found !== false,
        auth: toolAuth,
        pausedUntil: allPaused ? Math.min(...en.map((a) => a.pausedUntil as number)) : null,
        // M8-3 (B2): set from CODE, never from config — only Claude in safe-mode isolates its web profile (F11 locks unchanged)
        ...(id === 'claude' && cfg.agents.claude.isolation === 'safe-mode' ? { webResearchIsolated: true } : {}),
        accounts,
      };
    }
    return out;
  }

  /** A named account's sign-in state from its last check (M8-1 per-account discovery): signed in ⇒ 'ok'; never checked ⇒ 'unknown' (NOT usable). */
  private namedAuth(ref: AccountRef): AccountState['auth'] {
    const v = this.d.agents.catalogOf(ref.provider, ref.id);
    return v?.signedIn === true ? 'ok' : v?.signedIn === false ? 'not-logged-in' : 'unknown';
  }
  /** AccountService: a failed/passed pre-flight at the last check (S2: a check ⇒ the account is `unavailable`). */
  setAccountUnavailable(ref: AccountRef, on: boolean): void {
    const k = accountKey(ref);
    if (on ? !this.accountUnavailable.has(k) : this.accountUnavailable.has(k)) {
      if (on) this.accountUnavailable.add(k);
      else this.accountUnavailable.delete(k);
      this.changed();
    }
  }
  isAccountUnavailable(ref: AccountRef): boolean {
    return this.accountUnavailable.has(accountKey(ref));
  }

  private activePause(key: string): { until: number; reason: string } | null {
    const p = this.pauses.get(key);
    if (!p) return null;
    if (p.until <= this.clock.now()) {
      this.pauses.delete(key);
      return null;
    }
    return p;
  }
  /** A pause derived from a CLI limit message is capped at 24 h (a hostile or buggy message cannot park an account for months); a human can resume any time. */
  private accountPause(ref: AccountRef, until: number, reason: string): void {
    this.pauses.set(accountKey(ref), { until: Math.min(until, this.clock.now() + PAUSE_CEILING_MS), reason });
    this.changed();
  }
  /** Home calls (research hops, asks) record the pause of the account they left (24 h cap). */
  recordAccountPause(ref: AccountRef, until: number, reason: string): void {
    this.accountPause(ref, until, reason);
  }
  /** The account's active pause (views). */
  pauseOf(ref: AccountRef): { until: number; reason: string } | null {
    return this.activePause(accountKey(ref));
  }
  private recordQuota(ref: AccountRef, q: NonNullable<AgentResult['quota']>): void {
    this.quotaMap.set(accountKey(ref), { utilization7d: q.utilization7d, utilization5h: q.utilization5h, resetsAt: q.resetsAt, rejected: q.status === 'rejected' });
    this.changed();
  }
  quotaOf(ref: AccountRef): { utilization7d?: number; utilization5h?: number; resetsAt?: number; rejected?: boolean } | undefined {
    return this.quotaMap.get(accountKey(ref));
  }
  /** How many running jobs use this account right now (the view's `inUse`). */
  jobsOn(ref: AccountRef): number {
    const k = accountKey(ref);
    let n = 0;
    for (const [run, a] of this.jobAccount) if (a === k && this.jobs.has(run)) n++;
    return n;
  }
  private noteCandidate(key: string, ref: AccountRef): void {
    this.jobAccount.set(key, accountKey(ref));
    const name = this.d.agents.accountLabel(ref.provider, ref.id);
    const meta = this.d.getConfig().accounts?.[ref.provider]?.find((a) => a.id === ref.id);
    this.d.store.update(key, (r) => void (r.account = { provider: ref.provider, id: ref.id, name: meta?.name ?? name }));
  }

  /**
   * Home requests never queue (§2.3, M8-6): the pure route over the current states. `paused` ⇒ 409 `limited` with `retryAt`; `ineligible` is
   * reported too (callers keep today's behaviour for it). Quick Ask, Research and briefs call this BEFORE taking a counter.
   */
  accountsGate(role: Role): { ok: true } | { ok: false; kind: 'paused' | 'ineligible'; retryAt: number | null; reason: string } {
    const r = route({ role, roles: this.d.getConfig().roles, states: this.routeStates(role), now: this.clock.now(), label: providerLabel, rule: effectiveLimitRule(this.d.getConfig()) });
    if (r.ok) return { ok: true };
    return r.kind === 'paused' ? { ok: false, kind: 'paused', retryAt: r.pauseUntil, reason: r.reason } : { ok: false, kind: 'ineligible', retryAt: null, reason: r.reason };
  }

  /**
   * S8 step 2 for stage jobs: every job running on the removed account is stopped (the envelope's git-meta restore runs), its attempt refunded,
   * and it goes back to the queue with the same `next` and a visible move note. Not a human restart. Partial uncommitted builder edits stay in
   * the worktree — the next attempt starts on top of them, exactly as after a timeout retry (documented).
   */
  async accountRemoved(ref: AccountRef, label: string): Promise<number> {
    const k = accountKey(ref);
    const hit = [...this.jobAccount.entries()].filter(([run, a]) => a === k && this.jobs.has(run)).map(([run]) => run);
    for (const key of hit) {
      await this.stopJob(key);
      this.jobAccount.delete(key);
      const run = this.d.store.get(key);
      // code review N6: re-queue only a run that is still in flight — a concurrent needs_human / awaiting_approval / pause is never overwritten
      if (!run || (run.status !== 'running' && run.status !== 'queued')) continue;
      const role = this.roleFor(run);
      const r = role ? route({ role, complexity: run.complexity, roles: this.d.getConfig().roles, states: this.routeStates(role), now: this.clock.now(), label: providerLabel, rule: effectiveLimitRule(this.d.getConfig()), banned: this.bannedIn(run.repo) }) : null;
      const nextWho = r?.ok ? this.d.agents.accountLabel(r.candidates[0]!.id, r.candidates[0]!.account) : 'the next available account';
      const note = `${label} was removed, so this stage started again on ${nextWho}.`;
      this.d.store.update(key, (x) => {
        x.agentRuns = Math.max(0, x.agentRuns - 1);
        x.status = 'queued';
        x.moved = { kind: r?.ok && r.candidates[0]!.id === ref.provider ? 'account' : 'tool', restarted: true, note, at: this.clock.now(), reason: 'removed' };
        x.history.push({ ts: this.clock.now(), text: note });
      });
    }
    for (const key of [...this.pauses.keys()]) if (key === k) this.pauses.delete(key);
    this.quotaMap.delete(k);
    this.accountUnavailable.delete(k);
    this.changed();
    this.tickSoon();
    return hit.length;
  }

  secretsFor(run: Run): string[] {
    const extra = this.d.secrets?.() ?? [];
    const repo = this.d.getConfig().repos.find((r) => r.name === run.repo);
    if (!repo) return extra;
    const hit = this.envSecretCache.get(repo.name);
    if (hit && this.clock.now() - hit.at < 30_000) return [...extra, ...hit.vals];
    const vals = loadEnvSecrets(repo.copyFiles.map((f) => join(repo.path, f)));
    this.envSecretCache.set(repo.name, { at: this.clock.now(), vals });
    return [...extra, ...vals];
  }

  /** Pushing is in effect: Complete auto AND its push confirm accepted (`effectiveShip`; there is no separate switch). Everything Ship-related keys off this one function. */
  shipEffective(): boolean {
    return effectiveShip(this.d.getConfig());
  }

  /** The repo's .env, .env.local and copyFiles with their NAMES (autopilot C1: the scan only matches secret-like values). Read from the repo root, never a worktree. */
  private envEntriesFor(repo: RepoConfig, fresh = false): EnvEntry[] {
    const hit = this.envEntryCache.get(repo.name);
    if (!fresh && hit && this.clock.now() - hit.at < 30_000) return hit.vals;
    const files = [...new Set(['.env', '.env.local', ...(repo.copyFiles ?? [])])].map((f) => join(repo.path, f));
    const vals = loadEnvEntries(files);
    this.envEntryCache.set(repo.name, { at: this.clock.now(), vals });
    return vals;
  }

  /** Branch-scan entries: every provider secret qualifies (no name known), plus the repo's .env entries with names. */
  scanEntriesFor(run: Run): EnvEntry[] {
    const repo = this.d.getConfig().repos.find((r) => r.name === run.repo);
    return [...(this.d.secrets?.() ?? []).map((value) => ({ name: 'SECRET', value, multiline: false })), ...(repo ? this.envEntriesFor(repo) : [])];
  }

  /** Drop caches after settings changes. */
  invalidate(): void {
    this.changed();
  }

  // ───────────────────────── lifecycle ─────────────────────────
  onChange(cb: () => void): () => void {
    this.changeListeners.add(cb);
    return () => this.changeListeners.delete(cb);
  }
  private changed(): void {
    for (const l of this.changeListeners) {
      try {
        l();
      } catch {
        /* ignore */
      }
    }
  }

  start(opts: { pollMs?: number } = {}): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.recover();
    // the board is local and synchronous: a change on it wakes the engine immediately (no polling lag)
    this.unsubBoard = this.board.onChange(() => this.tickSoon());
    const loop = async () => {
      if (this.stopped) return;
      try {
        await this.tick();
      } catch (e) {
        log.error(`tick failed: ${errMsg(e)}`);
      }
      if (this.stopped) return;
      this.timer = setTimeout(loop, opts.pollMs ?? TICK_MS);
      this.timer.unref();
    };
    void loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.unsubBoard?.();
    this.unsubBoard = null;
    for (const j of this.jobs.values()) j.ac.abort();
    await Promise.allSettled([...this.jobs.values()].map((j) => j.promise));
    if (this.shipWorker) await this.shipWorker.catch(() => undefined);
  }

  /** Crash recovery: runs that were mid-flight when the process died go back to the queue. */
  recover(): void {
    const now = this.clock.now();
    // Security A2-4: a tamper record or quarantine that never reached disk is re-applied from the run's marker (idempotent by its id), so a
    // restart can never let the same tool build uncounted or Ship push in a repository whose settings were never confirmed
    for (const r of this.d.store.list()) {
      const m = r.pendingSafety;
      if (!m) continue;
      const id = this.repoId(m.repo);
      if (!id) continue;
      this.bans.record(id, m.provider, m.code, m.at, m.id);
      if (m.fingerprint) this.bans.quarantine(id, { since: m.at, key: r.key, provider: m.provider, code: m.code, fingerprint: m.fingerprint });
    }
    for (const r of this.d.store.list()) {
      // D-E: pauses live in memory — a limit-paused run re-seeds the pause of the account it hit, so a restart does not re-spawn into a known limit
      if (r.status === 'paused' && r.pauseKind === 'limit' && r.account && (r.pausedUntil ?? 0) > now && !this.pauses.has(accountKey(r.account))) {
        this.pauses.set(accountKey(r.account), { until: Math.min(r.pausedUntil!, now + PAUSE_CEILING_MS), reason: r.pauseReason ?? 'usage limit' });
      }
    }
    // Stuck resolver: a run caught mid-resolution is treated as stuck. The marker is cleared and the park write happens synchronously, here, BEFORE
    // the running -> queued pass below; the counter was spent before the model call, so the resolver never runs twice for the same stop.
    for (const r of this.d.store.list()) {
      if (r.resolverActive) void this.stages.parkAfterResolverCrash(r.key).catch((e) => log.warn(`${r.key}: resolver crash recovery failed: ${errMsg(e)}`));
    }
    for (const r of this.d.store.list()) {
      if (r.status === 'running') {
        this.d.store.update(r.key, (x) => {
          x.status = 'queued';
          x.history.push({ ts: this.clock.now(), text: 'Recovered after a restart — resuming' });
        });
      }
    }
  }

  /**
   * Recovery ladder (Complete auto): each wait whose `nextAt` is due gets ONE cheap check: routing state, the repository, the network probe
   * or a counter. Nothing here starts an agent. Pass ⇒ the card is queued at its stage (S24: the person's restart runs). Fail ⇒ the next
   * backoff step. Complete auto switched off ⇒ every waiting card parks with its last reason (today's Per settings behaviour).
   */
  private async recoveryTick(): Promise<void> {
    const waiting = this.d.store.list().filter((r) => Rec.waiting(r) && r.recovery && !this.jobs.has(r.key));
    if (!waiting.length) return;
    let net: string | undefined;
    for (const r of waiting) {
      const cfg = this.d.getConfig();
      if (!effectiveRecovery(cfg)) {
        await this.stages.parkFromRecovery(r.key);
        continue;
      }
      const now = this.clock.now();
      if ((r.pausedUntil ?? 0) > now) continue;
      const rec = r.recovery!;
      const verdict = await this.recoveryCheck(r, rec, async () => (net ??= await this.probe.check()));
      if (verdict.kind === 'restart') {
        await this.rerunFromHuman(r.key, rec.restart ?? { was: 'paused' }); // S24: the restart a person asked for, after the hour (it resets the ladder)
        continue;
      }
      if (verdict.kind === 'fresh') {
        await this.freshStart(r.key);
        continue;
      }
      this.d.store.update(r.key, (x) => {
        if (!Rec.waiting(x) || !x.recovery) return; // changed meanwhile (a person acted): leave it
        if (verdict.kind === 'resume') {
          x.status = 'queued';
          x.pausedUntil = undefined;
          x.pauseKind = undefined;
          x.pauseReason = undefined;
          if (verdict.repo) x.repo = verdict.repo;
          x.history.push({ ts: now, text: `Self-recovering: the check passed, continuing with ${x.next}` });
        } else if (verdict.kind === 'resolve') {
          // the hourly cap cleared: the next job gives this stop its resolver look first (then its own rung if the resolver declines)
          x.pendingResolve = { reason: x.recovery.reason || x.recovery.lastReason, origin: x.recovery.origin, code: x.recovery.code };
          x.recovery = Rec.ungate(x.recovery);
          x.status = 'queued';
          x.pausedUntil = undefined;
          x.pauseKind = undefined;
          x.pauseReason = undefined;
          if (Rec.resumable(x.recovery.origin)) x.next = x.recovery.origin;
          x.history.push({ ts: now, text: 'Self-recovering: the Stuck resolver is available again and looks at this stop first' });
        } else {
          x.recovery = Rec.again(x.recovery, now);
          if (verdict.until && verdict.until > x.recovery.nextAt) x.recovery = { ...x.recovery, nextAt: verdict.until };
          x.pausedUntil = x.recovery.nextAt;
        }
      });
    }
    this.changed();
  }

  /** The cheap check of one wait (no agent, no write). Placeholder classes (A2/A3) never pass. */
  private async recoveryCheck(r: Run, rec: Rec.RunRecovery, network: () => Promise<string>): Promise<{ kind: 'resume'; repo?: string } | { kind: 'wait'; until?: number } | { kind: 'restart' } | { kind: 'fresh' } | { kind: 'resolve' }> {
    const now = this.clock.now();
    if (rec.gate === 'resolver_cap') {
      // the gate runs first: while the resolver's hourly cap is reached nothing else is checked. Cleared ⇒ the stop gets its resolver look
      // (in a job, like any stop); declined ⇒ the stop's own rung, with its own code
      return this.stages.resolverHourly(now) >= RESOLVER_MAX_PER_HOUR ? { kind: 'wait' } : { kind: 'resolve' };
    }
    const wait = { kind: 'wait' as const };
    if (rec.code === 'tamper') return (await this.stages.tamperCleared(r.key)) ? { kind: 'resume' } : wait; // D5 wait (cheap checks only)
    if (rec.class === 'fresh' || rec.class === 'switch') {
      // R-fresh: the per-card cooldown is over (nextAt); the global cap of fresh starts per hour across all cards makes it wait, never stop
      const recent = Rec.freshInLastHour(this.d.store.list(), now);
      if (recent.length >= Rec.GLOBAL_FRESH_PER_HOUR) return { kind: 'wait', until: recent[recent.length - Rec.GLOBAL_FRESH_PER_HOUR]! + 3_600_000 };
      return { kind: 'fresh' };
    }
    switch (rec.code) {
      case 'checkout':
      case 'install_failed':
      case 'setup':
      case 'landing': // a graph task that could not be landed: built again on the current tip (the backoff bounds it)
        return { kind: 'resume' }; // the stage tries again (its own first step is the check); the backoff bounds it
      case 'restart_guard':
        return (r.restartTimes ?? []).filter((t) => now - t < 3_600_000).length < 5 ? { kind: 'restart' } : wait;
      case 'no_repo': {
        const item = this.board.item(r.itemId);
        const repo = item ? this.resolveRepo(this.board.project(item.projectId)) : null;
        return repo ? { kind: 'resume', repo: repo.name } : wait;
      }
      case 'offline_cap':
        return (await network()) === 'offline' ? wait : { kind: 'resume' };
      case 'no_route':
      case 'agent_start':
      case 'isolation_pre':
      case 'limit_cap': {
        if (!Rec.resumable(r.next)) return wait;
        const role = this.roleFor(r);
        if (!role) return wait;
        await this.freshHealth().catch(() => undefined);
        // the same choice the stage makes: the switched states first (avoided tools out, nothing weaker), else the plain route; banned tools never
        const plain = this.routeStates(role);
        const at = (states: States) => route({ role, complexity: r.complexity, roles: this.d.getConfig().roles, states, now, label: providerLabel, rule: effectiveLimitRule(this.d.getConfig()), banned: this.bannedIn(r.repo) });
        const sw = Rec.switchStates(plain, r.recovery?.avoid, role);
        const swr = sw ? at(sw) : null;
        const rt = swr && (swr.ok || swr.kind === 'paused') ? swr : at(plain);
        // a route that is only paused by a limit resumes too: the scheduler then turns it into an ordinary limit pause
        return rt.ok || rt.kind === 'paused' ? { kind: 'resume' } : wait;
      }
      default:
        return wait;
    }
  }

  tickSoon(): void {
    if (this.stopped) return;
    setTimeout(() => void this.tick().catch((e) => log.error(`tick failed: ${errMsg(e)}`)), 50).unref();
  }

  /** Wait for all in-flight stage jobs (tests). */
  async idle(): Promise<void> {
    while (this.jobs.size || this.shipWorker) {
      await Promise.allSettled([...this.jobs.values()].map((j) => j.promise));
      if (this.shipWorker) await this.shipWorker.catch(() => undefined);
    }
  }

  // ───────────────────────── each tick: flush → project → claim ─────────────────────────
  async tick(): Promise<void> {
    if (this.ticking) {
      this.tickAgain = true;
      return;
    }
    this.ticking = true;
    try {
      await this.pollOnce();
      this.schedule();
    } finally {
      this.ticking = false;
      if (this.tickAgain && !this.stopped) {
        this.tickAgain = false;
        this.tickSoon();
      }
    }
  }

  private async pollOnce(): Promise<void> {
    this.lastPollAt = this.clock.now();
    const ignored: { key: string; reason: string }[] = [];
    // 1. re-drive every pending board effect (startup flush = the first tick; later ticks retry with back-off)
    for (const run of this.d.store.list()) {
      if (this.effects.hasPending(run)) await this.effects.flush(run.key).catch(() => undefined);
    }
    // 2. level-triggered projection: the card's lane always converges to what the run says (heals any crash window)
    for (const run of this.d.store.list()) {
      try {
        await this.project(run);
      } catch (e) {
        log.warn(`${run.key}: projection failed: ${errMsg(e)}`);
      }
      await this.digestRun(run);
    }
    // 2b. a run paused because the network was down resumes only once the probe says it is back (`unknown` counts as back)
    const dueOffline = this.d.store.list().filter((r) => r.status === 'paused' && r.pauseReason === 'offline' && (r.pausedUntil ?? 0) <= this.clock.now());
    if (dueOffline.length && (await this.probe.check()) === 'offline') {
      for (const r of dueOffline) {
        this.d.store.update(r.key, (x) => {
          const streak = (x.offline?.streak ?? 1) + 1;
          x.pausedUntil = this.clock.now() + backoffFor(streak);
          if (x.offline) x.offline = { ...x.offline, streak, totalMs: x.offline.totalMs + backoffFor(streak) };
        });
      }
    }
    // 2c. Recovery ladder: due waits get their cheap check here (never an agent); the scheduler below never starts a waiting card
    await this.quarantineTick().catch((e) => log.warn(`quarantine check failed: ${errMsg(e)}`));
    await this.recoveryTick().catch((e) => log.warn(`recovery check failed: ${errMsg(e)}`));
    this.completeAutoSweep();
    // 3. claims
    const runKeys = new Set(this.d.store.list().map((r) => r.key));
    for (const item of this.board.items({ parentId: null })) {
      if (runKeys.has(item.key)) continue;
      if (item.lane === 'active' || item.lane === 'needs_you' || item.lane === 'review') {
        // K4: never auto-reset such a card to "To do" — that would silently re-run a --force build after any data loss
        ignored.push({ key: item.key, reason: `This card is in "${item.lane}" but Conductor has no run for it. Move it to To do to start it, or cancel it.` });
        continue;
      }
      if (item.lane !== 'todo' || !item.autoStart || item.kind === 'bug' || item.kind === 'subtask') continue;
      if (item.kind !== 'work') {
        ignored.push({ key: item.key, reason: `Cards of kind "${item.kind}" are not supported yet — create it as a work item.` });
        continue;
      }
      if (!this.board.claimable(['work'], (dep, dependant) => this.dependencyShipped(dep, dependant), { goneSatisfied: effectiveRecovery(this.d.getConfig()) }).some((c) => c.id === item.id)) {
        ignored.push({ key: item.key, reason: this.shipEffective() ? 'Waiting for the cards it depends on to be done and pushed.' : 'Waiting for the cards it depends on to be done.' });
        continue;
      }
      if (this.globalPaused) continue; // paused from the dashboard: no new claims
      const claimRepo = this.resolveRepo(this.board.project(item.projectId));
      if (claimRepo && this.shipping.has(claimRepo.name)) continue; // Ship holds this repository for the moment; claimed on a later tick
      try {
        await this.maybeClaim(item);
      } catch (e) {
        log.warn(`${item.key}: claim failed: ${errMsg(e)}`);
      }
    }
    for (const k of this.d.store.tombstoned()) ignored.push({ key: k, reason: 'This run\'s record was unreadable and has been set aside; the card will not be started again by itself. Check the data folder.' });
    this.ignored = ignored;
    await this.retryUnlanded();
    this.kickShip();
    this.changed();
  }

  /**
   * S13: a change that could not be landed, in a repository Ship does not push (no push consent, or set to never push), is tried again
   * by itself (no agent; never while an agent or Ship works in that repository). Where Ship pushes, the push to conductor/ settles it.
   */
  private async retryUnlanded(): Promise<void> {
    if (this.globalPaused) return;
    const busy = this.busyRepos();
    const now = this.clock.now();
    for (const r of this.d.store.list()) {
      if (r.status !== 'ready' || !r.unlanded || r.pushedAt || this.jobs.has(r.key) || busy.has(r.repo) || this.shipping.has(r.repo)) continue;
      if (now < (r.unlanded.nextAt ?? 0)) continue;
      const repo = this.d.getConfig().repos.find((x) => x.name === r.repo);
      if (!repo || (this.shipEffective() && pushRemoteOf(repo) !== null)) continue;
      await this.stages.retryLanding(r.key).catch((e) => log.warn(`${r.key}: landing retry failed: ${errMsg(e)}`));
    }
  }

  /** One read-only model call for an opt-in module summary, in an EMPTY scratch directory (the facts are in the prompt). Null on any failure. */
  private async summariseCall(prompt: string): Promise<unknown | null> {
    const dir = mkdtempSync(join(tmpdir(), 'conductor-ctx-'));
    try {
      await this.freshHealth();
      const res = await this.d.agents.readOnly({ role: 'context', complexity: undefined, states: this.routeStates('context'), rule: effectiveLimitRule(this.d.getConfig()), onLimit: (l: LimitInfo) => { if (l.account) this.accountPause({ provider: l.provider, id: l.account }, l.resetsAt && l.resetsAt > this.clock.now() ? l.resetsAt : this.clock.now() + 15 * 60_000, l.message); }, stage: 'plan', cwd: dir, prompt, schema: SUMMARY_SCHEMA as any, name: 'conductor context summary', onEvent: () => undefined, secrets: this.d.secrets?.() ?? [], toolDefaultOnly: true } as any); // M8-2 N4: the summary runs on the tool default, never the Quick Ask choice
      return res.ok ? res.json ?? null : null;
    } catch {
      return null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** A run at rest gets one outcome line in its project's history (level-triggered, idempotent, never an error for the run). */
  private async digestRun(run: Run): Promise<void> {
    if (!['ready', 'finished', 'needs_human', 'aborted'].includes(run.status)) return;
    if (run.digestMark === `${run.status}:${run.rev}:${run.loop}`) return;
    try {
      const repo = this.d.getConfig().repos.find((r) => r.name === run.repo);
      if (!repo) return;
      const mark = await this.context.digest(run, repo);
      if (mark) this.d.store.update(run.key, (r) => void (r.digestMark = mark));
    } catch (e) {
      log.warn(`${run.key}: outcome digest failed: ${errMsg(e)}`);
    }
  }

  /** Converge the card's lane/stage to the run's state (level-triggered; idempotent). A run whose card vanished is an orphan. */
  private async project(run: Run): Promise<void> {
    const item = this.board.item(run.itemId);
    const active = !TERMINAL.has(run.status);
    if (!item) {
      if (!active) return;
      await this.stopJob(run.key);
      this.d.store.update(run.key, (r) => {
        r.status = 'aborted';
        r.next = 'none';
        r.history.push({ ts: this.clock.now(), text: 'The card was removed from the board — stopped' });
      });
      return;
    }
    if (this.effects.hasPending(run)) return;
    if (item.lane !== laneForRun(run)) await this.effects.state(run.key, 'state', { stage: run.expected.stage });
    this.projectSubtasks(run);
  }

  /**
   * The task graph's cards follow the run, never the other way round: each keyed subtask card's lane converges to its item's state
   * (a card a person moved is moved back; a card that no longer exists is left alone — never recreated, never an error).
   */
  private projectSubtasks(run: Run): void {
    const g = run.graph;
    if (!g) return;
    for (const it of g.items) {
      if (!it.key) continue;
      const card = this.board.item(it.key);
      if (!card || card.parentId !== run.itemId) continue;
      const want = run.status === 'aborted' && it.state !== 'done' ? 'canceled' : projectItemLane(it);
      if (card.lane === want) continue;
      try {
        this.board.setLane(card.id, want, 'conductor');
      } catch (e) {
        log.warn(`${run.key}: could not move the card of ${it.id}: ${errMsg(e)}`);
      }
    }
  }

  private async maybeClaim(item: WorkItem): Promise<void> {
    const cfg = this.d.getConfig();
    const project = this.board.project(item.projectId);
    const repo = this.resolveRepo(project);
    const seed = {
      key: item.key,
      itemId: item.id,
      title: item.title,
      description: item.description ?? '',
      descHash: sha1(item.description ?? ''),
      repo: repo?.name ?? '',
      branch: '',
      worktree: '',
      baseSha: '',
      loopBudget: cfg.pipeline.maxLoops,
    };
    try {
      this.d.store.create({ ...newRun(seed), untrusted: TAINTED_ACTORS.includes(item.createdBy) ? true : undefined, fastPath: item.createdBy === 'user-ask' ? true : undefined });
    } catch (e) {
      if ((e as { code?: string }).code === 'exists') return;
      throw e;
    }
    log.info(`${item.key}: claimed (${repo?.name ?? 'no repo yet'})`);
    await this.stages.applyStage(item.key, 'planning');
    await this.effects.comment(item.key, 'claimed', `🤖 **Conductor picked this up.** Plan (Claude) → build (Cursor) → independent verification (Claude).`);
    await this.dependencyNotes(item);
    if (!repo) {
      await this.stages.toNeedsHuman(
        item.key,
        `I could not tell which repository this belongs to. Registered: ${cfg.repos.map((r) => r.name).join(', ') || '(none yet)'}. Set the project's repository, then move the card back to To do.`,
        'plan',
        undefined,
        'no_repo',
      );
    }
    this.changed();
    this.tickSoon();
  }

  /**
   * Slice C (Reviewer R6, A3-3; Security N9): the dependant's card says what it builds without. A dependency pushed only to a conductor/
   * name (not landed) is not on the checkout; a canceled or deleted one's commits are never pushed (Ship pushes only this card's own).
   */
  private async dependencyNotes(item: WorkItem): Promise<void> {
    const lines: string[] = [];
    for (const id of item.dependsOn ?? []) {
      const dep = this.board.item(id);
      const run = dep ? this.d.store.get(dep.key) : undefined;
      if (!dep || dep.lane === 'canceled' || run?.status === 'aborted') lines.push(`${dep?.key ?? 'A dependency'} was canceled or deleted. This card builds on your checkout as it is, and that card’s commits are never pushed: Ship pushes only this card’s own commits.`);
      else if (run?.unlandedPushedTo) lines.push(`${dep.key} was not landed on your checkout; it was pushed only to ${run.unlandedPushedTo}. This card builds without that change.`);
    }
    if (!lines.length) return;
    const text = lines.slice(0, 6).join(' ');
    this.d.store.update(item.key, (r) => {
      r.history.push({ ts: this.clock.now(), text: truncate(text, 600) });
      Effects.enqueue(r, 'dependency-note', { kind: 'comment', payload: { body: `🤖 **About the cards this one depends on** — ${text}` } }, this.secretsFor(r));
    });
    await this.effects.flush(item.key).catch(() => undefined);
  }

  /** The project's repository, or the only registered one. Registered repos only. */
  resolveRepo(project: Project | undefined): RepoConfig | null {
    const repos = this.d.getConfig().repos;
    if (project?.repo) return repos.find((r) => r.name.toLowerCase() === project.repo.toLowerCase()) ?? null;
    return repos.length === 1 ? repos[0]! : null;
  }

  /** The project bound to a registered repo (created on first use). */
  ensureProjectForRepo(repoName: string): Project {
    const existing = this.board.projects().find((p) => p.repo === repoName);
    if (existing) return existing;
    const taken = new Set(this.board.projects().map((p) => p.key));
    return this.board.createProject({ key: deriveProjectKey(repoName, taken), name: repoName, repo: repoName });
  }


  private async park(run: Run): Promise<void> {
    await this.stopJob(run.key);
    this.d.store.update(run.key, (r) => {
      r.parkedFrom = r.status;
      r.status = 'parked';
      r.history.push({ ts: this.clock.now(), text: 'Parked (moved to Backlog) — nothing will run until you move it to To do' });
    });
    await this.effects.state(run.key, 'state', { stage: run.expected.stage });
  }

  private async stopJob(key: string): Promise<void> {
    const j = this.jobs.get(key);
    if (!j) return;
    j.ac.abort();
    await j.promise.catch(() => undefined);
  }

  /** Human move to To do / dashboard Retry. Implements the resume matrix. */
  private async rerunFromHuman(key: string, deferred?: { was: Run['status']; origin?: NextStep }): Promise<void> {
    const run0 = this.d.store.get(key);
    if (!run0) return;
    await this.stopJob(key);
    const cfg = this.d.getConfig();
    const item = this.board.item(run0.itemId);
    // rolling limit on human restarts: even the owner's own automation must not be able to spin this forever
    const nowT = this.clock.now();
    const recent = (run0.restartTimes ?? []).filter((t) => nowT - t < 3_600_000);
    if (recent.length >= 5) {
      this.d.store.update(key, (r) => void (r.restartTimes = recent));
      await this.stages.toNeedsHuman(key, 'This run was restarted 5 times within an hour, so Conductor is pausing it to protect your quota. Wait a while (or fix the underlying problem), then move it to To do again.', run0.next, undefined, 'restart_guard');
      return;
    }
    // `deferred`: a restart the S24 guard held back (Complete auto) is replayed exactly as the person asked for it
    // a card waiting on the Recovery ladder is retried like the stuck card it replaces (needs_human at the ladder's stage)
    const waitingAt = Rec.waiting(run0) && run0.recovery ? run0.recovery.origin : undefined;
    const was = deferred ? deferred.was : waitingAt !== undefined ? 'needs_human' : run0.status === 'parked' ? (run0.parkedFrom ?? 'running') : run0.status;
    const origin: NextStep | undefined = deferred ? deferred.origin : waitingAt !== undefined ? waitingAt : run0.needsHuman?.origin;
    // needs_human on a later stage retries that stage; everything else re-runs from plan
    // …except for an unverified (untrusted) run that no human has approved in v2: it always re-plans, so approval is asked for first
    const unapproved = run0.untrusted === true && !run0.approvedBy;
    const retryStage = !unapproved && was === 'needs_human' && origin && ['build', 'verify', 'plan_review'].includes(origin) ? origin : null;
    const keepCommits = retryStage !== null || was === 'ready' || was === 'finished' || was === 'aborted';
    if (run0.worktree) {
      const repo0 = cfg.repos.find((r) => r.name === run0.repo);
      try {
        // never back up / reset a foreign checkout (B-2); an unregistered repository means ownership cannot be proven ⇒ touch nothing
        if (!repo0) throw new Error(`repository "${run0.repo}" is not registered, so ownership of ${run0.worktree} cannot be verified`);
        await W.assertOwnedWorktree(repo0, run0.key, run0.worktree, cfg.worktreeRoot);
        await W.backupRefs(run0.worktree, run0.key, run0.rev); // recoverable copy first, always
        // Never hard-reset the repository's own checkout. A private conductor worktree can still be reset.
        if (!keepCommits && !(await W.isRepoCheckout(repo0.path, run0.worktree))) await W.resetToBase(run0.worktree, run0.baseSha);
      } catch (e) {
        log.warn(`${key}: backup/reset skipped: ${errMsg(e)}`);
      }
    }
    const repo = run0.repo ? null : this.resolveRepo(item ? this.board.project(item.projectId) : undefined);
    const { obsolete, superseded } = retryStage ? { obsolete: [], superseded: [] } : this.replanTargets(run0);
    this.d.store.update(key, (r) => {
      const now = this.clock.now();
      r.restartTimes = [...recent, nowT];
      r.offline = undefined; // a human restart is a fresh start for the offline caps
      r.agentRuns = 0; // a human restart is a fresh budget (otherwise the per-card cap becomes a dead end)
      r.resolverUsed = 0; // ...and a fresh resolver budget: give_up is terminal only until a person acts (extensions stay once per card)
      r.resolverRounds = undefined;
      r.resolverCauseUsed = undefined;
      r.resolverRuns = 0;
      r.resolverActive = undefined;
      r.buildFails = 0;
      r.limitStreak = 0;
      r.limitEpisode = 0;
      r.limitPauses = 0; // B3b: a human restart resets the paused-episode cap, as it resets limitEpisode
      r.limitPausedEpisode = undefined;
      r.pauseKind = undefined;
      r.strip = undefined;
      r.stripNote = undefined;
      r.recovery = undefined; // a person's restart is the only thing (with a changed description, A3) that resets the Recovery ladder (N3)
      r.moved = undefined;
      if (item) {
        r.title = item.title;
        r.description = item.description ?? '';
        r.descHash = sha1(item.description ?? '');
      }
      if (repo) r.repo = repo.name;
      r.status = 'queued';
      r.needsHuman = undefined;
      r.pausedUntil = undefined;
      r.pauseReason = undefined;
      r.parkedFrom = undefined;
      r.expected = {};
      r.lastError = undefined;
      if (retryStage) {
        r.next = retryStage;
        if (retryStage === 'verify' && r.loop >= r.loopBudget) r.loopBudget += cfg.pipeline.maxLoops;
        if (retryStage === 'build' && r.graph?.final === 'pending') {
          // only the tasks that failed or were blocked by a failure run again; finished tasks (and their commits) are kept
          for (const it of r.graph.items) {
            if (it.state !== 'failed' && it.state !== 'blocked') continue;
            it.state = 'pending';
            it.loop = 1;
            it.loopBudget = cfg.pipeline.maxLoops;
            it.feedback = undefined;
            it.note = undefined;
            it.floor = undefined;
            it.startHead = undefined;
            it.nonce = undefined;
          }
          r.commitNote = undefined;
        }
        r.history.push({ ts: now, text: `Retrying ${retryStage} (requested by you)` });
      } else {
        Engine.applyReplan(r, cfg, keepCommits, superseded);
        r.feedback = undefined;
        r.history.push({ ts: now, text: `Re-planning from scratch (rev ${r.rev}) — requested by you` });
      }
    });
    await this.finishReplan(key, run0.rev, superseded, obsolete);
    if (!this.d.store.get(key)!.repo) {
      await this.stages.toNeedsHuman(key, `Still no repository for this card. Registered: ${cfg.repos.map((r) => r.name).join(', ') || '(none)'}. Set the project's repository and move it back to To do.`, 'plan', undefined, 'no_repo');
      return;
    }
    await this.stages.applyStage(key, retryStage === 'build' ? 'building' : retryStage === 'verify' ? 'verifying' : 'planning');
    this.tickSoon();
  }

  /**
   * R-fresh (plan Rev 2, B1/N4/N5/N8): a NEW plan revision on the current branch tip, through the same restart block as a person's restart.
   * Never resets or cleans the person's checkout (the commits already landed stay) and never touches `restartTimes`. Renews the per-attempt
   * budgets (agent runs, loops, heal budgets); never the resolver's per-card / pair / cause caps, its hourly cap or the once-per-card
   * extensions. The plan prompt gets a FIXED engine note (R-split from the 2nd fresh start); the stop's own text goes in as fenced data.
   * The card's current text is taken, and a tainted author always marks it untrusted again.
   */
  private async freshStart(key: string): Promise<void> {
    const run0 = this.d.store.get(key);
    if (!run0 || !Rec.waiting(run0) || !run0.recovery) return;
    const item = this.board.item(run0.itemId);
    const now = this.clock.now();
    if (!item) {
      this.d.store.update(key, (r) => {
        r.status = 'aborted';
        r.next = 'none';
        r.pauseKind = undefined;
        r.pausedUntil = undefined;
        r.history.push({ ts: now, text: 'The card was removed from the board — stopped' });
      });
      return;
    }
    const cfg = this.d.getConfig();
    const rec = run0.recovery;
    const counted = rec.code !== 'integrity'; // a description change is new input, not a retry: it does not count toward the cooldown
    const n = rec.freshStarts + (counted ? 1 : 0);
    const split = counted && rec.freshStarts >= Rec.SPLIT_FROM;
    const note = Rec.freshNote(rec.code, n, split);
    const { obsolete, superseded } = this.replanTargets(run0);
    const secrets = this.secretsFor(run0);
    const text = `R-fresh: planning again (fresh start ${n}${split ? ', split into smaller tasks' : ''}) — ${rec.lastReason}`;
    this.d.store.update(key, (r) => {
      if (!Rec.waiting(r)) return; // a person acted meanwhile
      r.agentRuns = 0;
      r.buildFails = 0;
      r.emptyRetries = undefined;
      r.scopeRevertsUsed = undefined;
      r.installWaits = undefined;
      r.integrityReplans = undefined;
      r.strip = undefined; // Slice B: a fresh start drops an unfinished strip (its folder is removed by the build that stopped)
      r.stripNote = undefined;
      // N4: resolverUsed / resolverRounds / resolverCauseUsed / resolverExtended / resolverRuns stay as they are (lifetime limits per card)
      const desc = item.description ?? '';
      if (sha1(desc) !== r.descHash || item.title !== r.title) {
        r.title = item.title;
        r.description = desc;
        r.descHash = sha1(desc);
      }
      if (item.createdBy === undefined || TAINTED_ACTORS.includes(item.createdBy)) r.untrusted = true; // N8: re-derived from the card (an unknown author counts as tainted), never cleared here
      r.approvedBy = undefined;
      r.approvedBulk = undefined;
      r.holdReasons = undefined;
      r.risks = undefined;
      r.forcedHold = undefined;
      Engine.applyReplan(r, cfg, true, superseded); // keepCommits: the person's checkout is never reset (B1)
      r.freshNote = note;
      r.feedback = rec.reason ? truncate(redact(rec.reason, secrets), 2000) : undefined;
      r.status = 'queued';
      r.pauseKind = undefined;
      r.pausedUntil = undefined;
      r.pauseReason = undefined;
      r.needsHuman = undefined;
      r.moved = undefined;
      r.recovery = Rec.freshStarted(r.recovery, { now, counted, text, code: rec.code });
      r.history.push({ ts: now, text });
    });
    await this.finishReplan(key, run0.rev, superseded, obsolete);
    await this.stages.applyStage(key, 'planning');
    this.tickSoon();
  }

  /**
   * The restart block shared by a person's restart (`rerunFromHuman`) and the Recovery ladder's R-fresh (extracted once, not copied; B1):
   * the bug cards to close and the subtask cards a re-plan supersedes (card ids resolved now — the keys are all in the run records).
   */
  private replanTargets(run0: Run): { obsolete: Run['bugs']; superseded: { effKey: string; id: string; rev: number }[] } {
    const obsolete = run0.bugs.filter((b) => b.status === 'open' && b.itemId);
    const superseded = !run0.graph
      ? []
      : run0.graph.items.flatMap((it) => {
          const card = it.key ? this.board.item(it.key) : undefined;
          return card && card.parentId === run0.itemId ? [{ effKey: `subtask-cancel:${run0.graph!.rev}:${it.id}`, id: card.id, rev: run0.graph!.rev }] : [];
        });
    // cards whose creation effect applied but whose key the graph never recorded (crash/transient window) are found through the effect's refId
    if (run0.graph) {
      for (const [ek, rec] of Object.entries(run0.effects)) {
        if (!ek.startsWith(`subtask:${run0.graph.rev}:`) || rec.status !== 'done' || !rec.refId) continue;
        const card = this.board.item(rec.refId);
        const id = ek.split(':')[2]!;
        if (card && card.parentId === run0.itemId && !superseded.some((c) => c.id === card.id)) superseded.push({ effKey: `subtask-cancel:${run0.graph.rev}:${id}`, id: card.id, rev: run0.graph.rev });
      }
    }
    return { obsolete, superseded };
  }

  /** The re-plan part of the restart block, inside the caller's single run write: a new plan revision; the commits are kept unless reset. */
  private static applyReplan(r: Run, cfg: Config, keepCommits: boolean, superseded: { effKey: string; id: string; rev: number }[]): void {
    r.rev += 1;
    r.next = 'plan';
    r.loop = 1;
    r.loopBudget = cfg.pipeline.maxLoops;
    if (!keepCommits) {
      r.commitSha = undefined; // work was reset to base: the old commit no longer exists on the branch
      r.landedShas = undefined;
      r.shipSha = undefined;
      r.shipBase = undefined;
    }
    r.shipHold = undefined;
    r.shipUnblockedAt = undefined;
    r.planApproved = false;
    r.planReviewDone = false;
    r.planReviewRounds = 0;
    r.commitNote = undefined;
    r.verdict = null;
    for (const b of r.bugs) if (b.status === 'open') b.status = 'closed';
    for (const [ek, rec] of Object.entries(r.effects)) if (ek.startsWith(`subtask:${r.rev - 1}:`) && rec.status === 'pending') rec.status = 'done'; // never create cards for a discarded graph
    r.graph = undefined;
    for (const c of superseded) Effects.enqueue(r, c.effKey, { kind: 'subtask-cancel', payload: { itemId: c.id, rev: c.rev } });
  }

  /** The board effects of a re-plan, after its run write. */
  private async finishReplan(key: string, rev0: number, superseded: { effKey: string; id: string; rev: number }[], obsolete: Run['bugs']): Promise<void> {
    if (superseded.length) await this.effects.flush(key);
    if (obsolete.length) {
      const rev = this.d.store.get(key)?.rev ?? rev0 + 1;
      for (const b of obsolete) await this.effects.close(key, `bugclose:${b.fp}:rerun${rev}`, b.itemId!, 'done');
    }
  }

  // ───────────────────────── scheduling ─────────────────────────
  private roleFor(run: Run): Role | null {
    return Rec.roleOf(run); // one definition, shared with the Recovery ladder's R-switch
  }

  /** The run waits only when EVERY account that may take its next step is at a usage limit (v1 semantics, chain- and account-aware). */
  private blockedByPause(run: Run, statesFor: (role: Role) => States = (role) => this.routeStates(role)): { until: number } | null {
    const role = this.roleFor(run);
    if (!role) return null;
    const r = route({ role, complexity: run.complexity, roles: this.d.getConfig().roles, states: statesFor(role), now: this.clock.now(), label: providerLabel, rule: effectiveLimitRule(this.d.getConfig()), banned: this.bannedIn(run.repo) });
    return !r.ok && r.kind === 'paused' ? { until: r.pauseUntil } : null;
  }
  /** Who would take the run's next step right now (for the "continues on …" line). */
  private nextLabel(run: Run, statesFor: (role: Role) => States): string | null {
    const role = this.roleFor(run);
    if (!role) return null;
    const r = route({ role, complexity: run.complexity, roles: this.d.getConfig().roles, states: statesFor(role), now: this.clock.now(), label: providerLabel, rule: effectiveLimitRule(this.d.getConfig()), banned: this.bannedIn(run.repo) });
    return r.ok ? this.d.agents.accountLabel(r.candidates[0]!.id, r.candidates[0]!.account) : null;
  }
  /** B3c: a limit pause (also records written before M8-3 without a kind, unless they are offline pauses). A `recovery` wait is never one (C11). */
  private static limitPaused(r: Run): boolean {
    return r.status === 'paused' && (r.pauseKind === 'limit' || (r.pauseKind === undefined && r.pauseReason !== 'offline'));
  }

  schedule(): void {
    if (this.globalPaused) return;
    const cfg = this.d.getConfig();
    const now = this.clock.now();
    // N4: the router's states (incl. modelOffered per account) are computed ONCE per tick per role, never per run
    const byRole = new Map<Role, States>();
    const statesFor = (role: Role): States => {
      let st = byRole.get(role);
      if (!st) {
        st = this.routeStates(role);
        byRole.set(role, st);
      }
      return st;
    };
    const runs = this.d.store.list().sort((a, b) => a.createdAt - b.createdAt);
    for (const r of runs) {
      if (r.status === 'failed') {
        const n = this.failCounts.get(r.key) ?? 0;
        if (now - r.updatedAt > Math.min(10 * 60_000, 30_000 * 2 ** n)) {
          this.d.store.update(r.key, (x) => void (x.status = 'queued'));
        }
      }
    }
    // no push starvation: a repository with a card Ship may push now (the kickShip rule) starts no new agent job until Ship has run there.
    // A held card in its retry wait does not count, so a hold that never clears cannot stop the builds.
    const shipWaits = this.shipDueRepos();
    for (const r of this.d.store.list().sort((a, b) => a.createdAt - b.createdAt)) {
      if (this.jobs.size >= cfg.pipeline.maxParallel) break;
      if (this.jobs.has(r.key)) continue;
      if (this.shipping.has(r.repo)) continue; // Ship is between its last check and the push in this repository
      if (shipWaits.has(r.repo)) continue;
      const limitPaused = Engine.limitPaused(r);
      // offline pauses keep their own timer; a LIMIT pause is re-routed on every tick regardless of pausedUntil (a reset, an added or signed-in
      // account, a reorder or a rule change resumes it at once — §2.3 auto-resume)
      const waitingPause = r.status === 'paused' && !limitPaused && (r.pausedUntil ?? 0) > now;
      if (r.status !== 'queued' && r.status !== 'paused') continue;
      // Recovery ladder: a waiting card is never started from here. Only `recoveryTick`'s passed check makes it queued again (C11).
      if (Rec.waiting(r)) continue;
      if (this.repoQuarantined(r.repo)) continue; // A2-1: no agent job starts in a quarantined repository
      const blocked = this.blockedByPause(r, statesFor);
      if (blocked) {
        if (r.status !== 'paused') {
          this.d.store.update(r.key, (x) => {
            x.status = 'paused';
            x.pausedUntil = blocked.until;
            x.pauseReason = 'Waiting for the usage limit to reset';
            x.pauseKind = 'limit';
          });
        } else if (limitPaused && r.pausedUntil !== blocked.until) {
          this.d.store.update(r.key, (x) => void (x.pausedUntil = blocked.until));
        }
        continue;
      }
      if (waitingPause) continue;
      if (limitPaused) {
        const who = this.nextLabel(r, statesFor);
        if (who) this.d.store.update(r.key, (x) => void x.history.push({ ts: now, text: `${r.key} continues on ${who}` }));
      }
      this.startJob(r.key);
    }
  }

  private startJob(key: string): void {
    const ac = new AbortController();
    this.d.store.update(key, (r) => {
      r.status = 'running';
      r.pausedUntil = undefined;
      r.pauseReason = undefined;
      r.pauseKind = undefined;
      r.stageStartedAt = this.clock.now();
    });
    const promise = this.runJob(key, ac)
      .catch((e) => this.failRun(key, e))
      .finally(() => {
        this.jobs.delete(key);
        this.jobAccount.delete(key);
        this.changed();
        this.tickSoon();
      });
    this.jobs.set(key, { ac, promise });
    this.changed();
  }

  private async runJob(key: string, ac: AbortController): Promise<void> {
    await this.snapshotIdentity(key); // before any agent of this run starts
    const owed = this.d.store.get(key)?.pendingResolve;
    if (owed) {
      // A3: a stop that waited behind the resolver's hourly cap gets its resolver look now; declined ⇒ its own rung (toNeedsHuman decides)
      this.d.store.update(key, (r) => void (r.pendingResolve = undefined));
      await this.stages.toNeedsHuman(key, owed.reason, owed.origin, undefined, undefined, owed.code as Rec.RecoveryCode);
    }
    for (let i = 0; ; i++) {
      const run = this.d.store.get(key);
      if (!run || ac.signal.aborted || run.status !== 'running') return;
      // a graph-less run keeps today's 60; a task graph scales with its size, up to a hard ceiling
      if (i >= (run.graph ? graphBudgets(run.graph.items.length, this.d.getConfig().pipeline.maxAgentRunsPerIssue).iterationCap : 60)) break;
      switch (run.next) {
        case 'plan':
          await this.stages.plan(key);
          break;
        case 'plan_review':
          await this.stages.planReview(key);
          break;
        case 'build':
          await this.stages.build(key);
          break;
        case 'verify':
          await this.stages.verify(key);
          break;
        default:
          return;
      }
    }
    await this.stages.toNeedsHuman(key, 'The pipeline made no progress after many iterations — stopping to protect your quota.', this.d.store.get(key)?.next ?? 'none', undefined, 'human_hold', 'iteration_cap');
  }

  private failRun(key: string, e: unknown): void {
    const n = (this.failCounts.get(key) ?? 0) + 1;
    this.failCounts.set(key, n);
    const msg = truncate(redact(errMsg(e), this.d.secrets?.() ?? []), 400);
    log.error(`${key}: stage crashed: ${msg}`);
    this.emit(key, { agent: 'conductor', stage: 'engine', kind: 'error', text: `Internal error: ${msg}` });
    if (n >= 4) {
      void this.stages.toNeedsHuman(key, `Conductor hit an internal error four times: ${msg}`, this.d.store.get(key)?.next ?? 'none', undefined, 'human_hold', 'crash_cap');
      return;
    }
    this.d.store.update(key, (r) => {
      r.status = 'failed';
      r.lastError = msg;
      r.history.push({ ts: this.clock.now(), text: `Internal error (will retry): ${truncate(msg, 120)}` });
    });
  }

  // ───────────────────────── human commands (dashboard / API) ─────────────────────────
  /**
   * The ONLY way a human moves a card that has a run (condition K2): the run record changes first, the card's lane follows
   * from it. Humans may set backlog / todo / done / canceled; Conductor owns active / needs_you / review.
   */
  async applyHumanMove(key: string, lane: string): Promise<void> {
    if (!(HUMAN_MOVES as readonly string[]).includes(lane)) {
      throw new EngineError('bad_lane', `You can move cards to ${HUMAN_MOVES.join(', ')} only — Conductor owns the other lanes.`);
    }
    const asked = this.board.item(key); // accept a key or an id; the run is always looked up by the card's KEY
    const run = this.d.store.get(asked?.key ?? key);
    if (!run) {
      const item = asked;
      if (!item) throw new EngineError('missing', 'Unknown card.');
      if (item.kind === 'subtask' && item.createdBy === 'conductor' && item.parentId && this.d.store.list().some((r) => r.itemId === item.parentId && r.graph)) {
        throw new EngineError('managed', 'This task follows its plan and is moved by Conductor. Use the parent card to retry or stop the work.');
      }
      try {
        this.board.user.moveLane(item.id, lane);
      } catch (e) {
        if (e instanceof BoardError) throw new EngineError(e.code, e.message);
        throw e;
      }
      this.tickSoon();
      return;
    }
    key = run.key;
    const s = run.status;
    switch (lane as HumanMove) {
      case 'backlog':
        if (s === 'parked') return;
        if (s === 'finished' || s === 'aborted') throw new EngineError('bad_state', 'This card is already finished or canceled — use Retry to run it again.');
        await this.park(run);
        break;
      case 'todo':
        if (s === 'failed') {
          this.d.store.update(key, (r) => {
            r.status = 'queued';
            r.lastError = undefined;
            r.history.push({ ts: this.clock.now(), text: 'Retrying after an internal error (requested by you)' });
          });
          this.failCounts.delete(key);
        } else {
          this.failCounts.delete(key);
          await this.rerunFromHuman(key);
        }
        break;
      case 'done':
        if (s === 'finished') return;
        if (s === 'aborted') throw new EngineError('bad_state', 'This card was canceled — it cannot be marked done.');
        await this.stopJob(key);
        this.d.store.update(key, (r) => {
          r.status = 'finished';
          r.next = 'none';
          r.history.push({ ts: this.clock.now(), text: 'Marked done by you' });
        });
        await this.effects.state(key, 'state', { stage: run.expected.stage });
        break;
      case 'canceled':
        if (s === 'aborted') return;
        if (s === 'finished') throw new EngineError('bad_state', 'This card is already done.');
        await this.abort(key);
        break;
    }
    this.changed();
    this.tickSoon();
  }

  /** `rev` (when given) must be the current plan revision: an approval for a replaced plan is refused. */
  approve(key: string, by: 'human' | 'auto' = 'human', rev?: number, confirmRisks = false, bulk = false): void {
    const run = this.d.store.get(key);
    if (!run || run.status !== 'awaiting_approval') throw new EngineError('bad_state', 'This run is not waiting for approval.');
    if (rev !== undefined && rev !== run.rev) throw new EngineError('stale', 'This plan was replaced by a newer revision — review it and approve again.');
    if (by === 'human' && run.risks?.length && !confirmRisks) throw new EngineError('confirm_required', `This plan includes risky steps (${run.risks.map((x) => x.rule).join(', ')}). Confirm that you understand them to approve.`);
    this.stages.markApproved(key, by, bulk);
    this.tickSoon();
  }

  async retry(key: string): Promise<void> {
    const run = this.d.store.get(key);
    if (!run) throw new EngineError('missing', 'Unknown run.');
    if (!['needs_human', 'failed', 'ready', 'aborted', 'finished', 'parked', 'paused', 'awaiting_approval'].includes(run.status)) {
      throw new EngineError('bad_state', 'This run is already working.');
    }
    this.failCounts.delete(key);
    if (run.status === 'parked') {
      throw new EngineError('bad_state', 'This card is parked in Backlog. Move it to To do to continue — Conductor never moves your cards out of Backlog itself.');
    }
    if (run.status === 'ready' && run.shipHold && !run.pushedAt && this.shipEffective()) {
      // Retry on a card Ship is holding runs Ship again; it does not re-plan finished work
      await this.snapshotIdentity(key, true); // a person's own action: the identity is read now if none was recorded
      this.d.store.update(key, (r) => {
        r.shipHold = undefined;
        r.history.push({ ts: this.clock.now(), text: 'Trying the push again (requested by you)' });
      });
      this.changed();
      this.tickSoon();
      return;
    }
    if (run.status === 'failed') {
      // an internal hiccup: retry the same step, don't throw the work away
      this.d.store.update(key, (r) => {
        r.status = 'queued';
        r.lastError = undefined;
        r.history.push({ ts: this.clock.now(), text: 'Retrying after an internal error (requested by you)' });
      });
      this.tickSoon();
      return;
    }
    await this.rerunFromHuman(key);
  }

  /** D5: a registered repository as the ban store names it — its REAL path is the key (Reviewer A2-2); null when it is not registered. */
  private repoId(name: string): RepoId | null {
    const repo = this.d.getConfig().repos.find((r) => r.name === name);
    if (!repo) return null;
    let path: string;
    try {
      path = realpathSync(repo.path);
    } catch {
      path = resolvePath(repo.path);
    }
    return { name: repo.name, path };
  }
  private bannedIn(name: string): ProviderId[] {
    const id = this.repoId(name);
    return id ? this.bans.banned(id) : this.bans.isCorrupt() ? [...PROVIDER_IDS] : [];
  }
  /** A repository whose git settings were not confirmed restored after a tamper (A2-1): no agent job starts and nothing is pushed there. */
  private repoQuarantined(name: string): boolean {
    const id = this.repoId(name);
    return id ? this.bans.quarantined(id) !== null : false;
  }
  /** Ship pushes nothing in a quarantined repository, nor anywhere while the ban file is unreadable (its quarantines cannot be known). */
  private shipBlocked(name: string): boolean {
    return this.repoQuarantined(name) || this.bans.isCorrupt();
  }

  /**
   * A2-1: each quarantined repository gets a cheap compare (at most once a minute): the live git settings/hooks against the fingerprint from
   * before the run that tampered. Equal ⇒ released. Never re-runs a restore and never starts an agent. Also writes a ban record a failed write
   * left in memory.
   */
  private async quarantineTick(): Promise<void> {
    this.bans.flush();
    const now = this.clock.now();
    for (const id of this.bans.quarantinedRepos()) {
      const q = this.bans.quarantined(id);
      if (!q) continue;
      if (now - (this.quarantineChecked.get(id.path) ?? 0) < 60_000) continue;
      this.quarantineChecked.set(id.path, now);
      const repo = this.d.getConfig().repos.find((r) => this.repoId(r.name)?.path === id.path);
      if (!repo) continue;
      try {
        if (sameFingerprint(metaFingerprint(await snapshotGitMeta(repo.path)), q.fingerprint)) {
          this.bans.release(id);
          log.info(`${repo.name}: git settings match their pre-run state again; quarantine released`);
          this.changed();
        }
      } catch (e) {
        log.warn(`${repo.name}: quarantine check failed: ${errMsg(e)}`);
      }
    }
  }
  private quarantineChecked = new Map<string, number>();
  /** Complete auto as seen on the previous tick (undefined at start: the first tick counts as a switch on). */
  private lastCompleteAuto: boolean | undefined;

  /**
   * Complete auto only, each tick (no agent here):
   * - C7: on the switch from Per settings (or at start), engine-made `needs_human` cards go back on the Recovery ladder;
   * - plan item 5 (A1, N8): every plan waiting for approval is approved at once, at the rev just read, by the Complete auto decision,
   *   recorded as automatic and bulk ("approved automatically by Complete auto", never a person's approval).
   */
  private completeAutoSweep(): void {
    const on = effectiveRecovery(this.d.getConfig());
    const edge = on && this.lastCompleteAuto !== true;
    this.lastCompleteAuto = on;
    if (!on) return;
    for (const r of this.d.store.list()) {
      if (edge && r.status === 'needs_human') this.stages.reenterLadder(r.key);
      if (r.status !== 'awaiting_approval') continue;
      const rev = this.stages.completeAutoApproves(r.key); // synchronous: no await between this check and the approval
      if (rev === null) continue;
      this.approve(r.key, 'auto', rev, false, true);
      this.d.store.update(r.key, (x) => void x.history.push({ ts: this.clock.now(), text: 'Plan approved automatically by Complete auto (it was waiting for approval)' }));
    }
  }

  /**
   * A3: when a repository becomes quarantined, a job already running there (another card) is stopped cleanly: the abort goes through its
   * envelope (git settings restored against ITS own snapshot), its attempt is refunded, and it waits queued (the scheduler skips the repo).
   */
  private async haltRepoJobs(repo: string, exceptKey: string): Promise<void> {
    for (const k of [...this.jobs.keys()]) {
      if (k === exceptKey) continue;
      const run = this.d.store.get(k);
      if (!run || run.repo !== repo) continue;
      await this.stopJob(k);
      const after = this.d.store.get(k);
      if (!after || after.status !== 'running') continue;
      this.d.store.update(k, (x) => {
        x.agentRuns = Math.max(0, x.agentRuns - 1);
        x.status = 'queued';
        x.history.push({ ts: this.clock.now(), text: `Stopped: ${repo} is quarantined after a tool tampered with it. This card continues when the repository is released.` });
      });
    }
  }

  /** D5: every recorded tamper count and ban (repository, tool). Read-only view for the dashboard/API. */
  toolBans(): ReturnType<ToolBans['list']> {
    return this.bans.list();
  }
  /** A2-1: the quarantined repositories (name, since, the tool and tamper code). Read-only view for the dashboard/API. */
  quarantines(): { repo: string; since: number; provider: ProviderId; code: string; key: string }[] {
    return this.bans.quarantinedRepos().flatMap((id) => {
      const q = this.bans.quarantined(id);
      return q ? [{ repo: id.name, since: q.since, provider: q.provider, code: q.code, key: q.key }] : [];
    });
  }

  /**
   * A PERSON releases a quarantined repository (dashboard/API only, same checks as every mutation): they accept the repository's git settings
   * and hooks as they are now. Never the resolver, the ladder, the importer or a backup restore.
   */
  releaseQuarantine(repo: string): void {
    const id = this.repoId(repo);
    if (!id) throw new EngineError('bad_repo', 'Unknown repository.');
    let done: boolean;
    try {
      done = this.bans.release(id);
    } catch (e) {
      throw new EngineError('bad_state', errMsg(e));
    }
    if (!done) throw new EngineError('missing', 'That repository is not quarantined.');
    log.info(`quarantine released by a person: ${repo}`);
    this.changed();
    this.tickSoon();
  }

  /**
   * D5: a PERSON lifts a tool's ban in one repository (dashboard/API only, behind the server's loopback, Host/Origin and CSRF checks). Never
   * called by the resolver, the Recovery ladder, the importer or a backup restore. The tool's count starts again from zero.
   */
  liftToolBan(repo: string, provider: ProviderId): void {
    const id = this.repoId(repo);
    if (!id) throw new EngineError('bad_repo', 'Unknown repository.');
    if (!(PROVIDER_IDS as readonly string[]).includes(provider)) throw new EngineError('bad_request', 'Unknown tool.');
    let lifted: boolean;
    try {
      lifted = this.bans.lift(id, provider, this.clock.now());
    } catch (e) {
      throw new EngineError('bad_state', errMsg(e));
    }
    if (!lifted) throw new EngineError('missing', 'That tool has no tamper record in this repository.');
    log.info(`tool ban lifted by a person: ${provider} in ${repo}`);
    this.changed();
    this.tickSoon();
  }

  resume(key: string): void {
    const run = this.d.store.get(key);
    if (!run) throw new EngineError('missing', 'Unknown run.');
    if (Rec.waiting(run)) {
      // a Recovery-ladder wait: "Resume now" runs the cheap check now (it never starts an agent past a check that fails)
      this.d.store.update(key, (r) => {
        if (!Rec.waiting(r) || !r.recovery) return;
        r.recovery = { ...r.recovery, nextAt: this.clock.now() };
        r.pausedUntil = r.recovery.nextAt;
        r.history.push({ ts: this.clock.now(), text: 'Checking again now (requested by you)' });
      });
    } else if (run.status === 'paused') {
      // M8-3: clear ONLY the pauses of the accounts this run's role may use (chain tools + its complexity pick), never everyone's
      const role = this.roleFor(run);
      const cfg = this.d.getConfig();
      const tools = new Set<ProviderId>(role ? [...cfg.roles[role].providers, ...Object.values(cfg.roles[role].autoByComplexity ?? {})] : PROVIDER_IDS);
      for (const k of [...this.pauses.keys()]) if (tools.has(k.slice(0, k.indexOf(':')) as ProviderId)) this.pauses.delete(k);
      this.d.store.update(key, (r) => {
        r.status = 'queued';
        r.pausedUntil = undefined;
        r.history.push({ ts: this.clock.now(), text: 'Resumed manually' });
      });
    } else if (run.status === 'parked') {
      throw new EngineError('bad_state', 'This card is parked in Backlog. Move it to To do to continue — Conductor never moves your cards out of Backlog itself.');
    } else throw new EngineError('bad_state', 'Nothing to resume.');
    this.tickSoon();
  }

  async abort(key: string): Promise<void> {
    const run = this.d.store.get(key);
    if (!run) throw new EngineError('missing', 'Unknown run.');
    if (run.status === 'finished' || run.status === 'aborted') return; // already over: nothing to stop
    await this.stopJob(key);
    this.d.store.update(key, (r) => {
      r.status = 'aborted';
      r.next = 'none';
      r.history.push({ ts: this.clock.now(), text: 'Aborted from the dashboard' });
      Effects.enqueue(r, 'state', { kind: 'state', payload: { stage: r.expected.stage } });
      Effects.enqueue(r, `abort:${this.clock.now()}`, { kind: 'comment', payload: { body: '🤖 **Conductor stopped** this run at your request. Move the card to **To do** to start it again.' } });
    });
    await this.effects.flush(key);
    this.changed();
  }

  // ───────────────────────── Ship (Complete auto pushes) ─────────────────────────
  private readonly remoteCache = new Map<string, { at: number; ok: boolean; remote: string }>();
  /**
   * The git identity of the person, read ONCE before the first agent runs for this run and stored on it. Ship signs with this snapshot and never
   * with whatever the worktree's config says later. `force` is only for a person's own Retry on a card that has no snapshot yet.
   */
  private async snapshotIdentity(key: string, force = false): Promise<void> {
    const run = this.d.store.get(key);
    if (!run || run.shipIdentity || (!force && run.agentRuns > 0)) return;
    if (this.busyRepos().has(run.repo)) return; // N12: never read while an agent runs in this repository
    const repo = this.d.getConfig().repos.find((r) => r.name === run.repo);
    if (!repo) return;
    try {
      const name = (await git(repo.path, ['config', '--get', 'user.name'])).stdout.trim();
      const email = (await git(repo.path, ['config', '--get', 'user.email'])).stdout.trim();
      if (name && email && name.length <= 200 && email.length <= 200 && !/[\u0000-\u001f]/.test(name + email)) this.d.store.update(key, (r) => void (r.shipIdentity ??= { name, email }));
    } catch (e) {
      log.warn(`${key}: could not read the git identity: ${errMsg(e)}`);
    }
  }

  /**
   * Dependants wait for a card to be PUSHED, but only while that can actually happen: Ship is in effect, the dependency is a top-level card with a
   * run in the dependant's repository that has commits to ship, and nobody (Ship hold, a person) has released it. Anything else is today's rule (Done).
   */
  private dependencyShipped(dep: WorkItem, dependant: WorkItem): boolean {
    if (dep.parentId) return true;
    const run = this.d.store.get(dep.key);
    if (!run) return true;
    // S13 (Reviewer B4.5): a change that could not be landed holds its dependants until it lands or is pushed (whatever the push mode)
    if (run.unlanded && !run.pushedAt && run.status === 'ready') return false;
    if (!this.shipEffective()) return true;
    const want = this.resolveRepo(this.board.project(dependant.projectId));
    if (!want || run.repo !== want.name) return true;
    if (run.status !== 'ready' || run.answered || !run.commitSha) return true; // marked done by a person, an answer, nothing to ship
    if (run.pushedAt) return true;
    if (run.shipHold || run.shipUnblockedAt) return true; // held (remote missing, scan, identity, ...) or released by a person: never a deadlock
    if (!this.remoteUsable(want)) return true; // nowhere to push (no remote, or this repository never pushes): Done-gating, never a deadlock
    return false;
  }

  /** The repository has a push remote that git can resolve. Cached for 30 s; a repository set to never push, or without that remote, is not usable. */
  private remoteUsable(repo: RepoConfig): boolean {
    const remote = pushRemoteOf(repo);
    if (!remote) return false;
    const hit = this.remoteCache.get(repo.name);
    if (hit && hit.remote === remote && this.clock.now() - hit.at < 30_000) return hit.ok;
    const r = spawnSync('git', ['remote', 'get-url', remote], { cwd: repo.path, timeout: 5000, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    const ok = r.status === 0 && r.stdout.trim().length > 0;
    this.remoteCache.set(repo.name, { at: this.clock.now(), ok, remote });
    return ok;
  }

  /** A person lets the dependants of a finished, not-yet-pushed card start now. Recorded on the card. Nothing is pushed. */
  async unblockDependants(key: string): Promise<void> {
    const run = this.d.store.get(key);
    if (!run) throw new EngineError('missing', 'Unknown run.');
    if (!this.shipEffective()) throw new EngineError('bad_state', 'Auto push is not in effect, so dependants are not waiting for a push.');
    if (run.status !== 'ready' || run.pushedAt || run.answered || !run.commitSha) throw new EngineError('bad_state', 'Only a finished card that has not been pushed holds its dependants.');
    if (run.shipUnblockedAt) return;
    const secrets = this.secretsFor(run);
    this.d.store.update(key, (r) => {
      r.shipUnblockedAt = this.clock.now();
      r.history.push({ ts: this.clock.now(), text: 'Dependants released by you before this card was pushed' });
      Effects.enqueue(r, 'ship-unblock', { kind: 'comment', payload: { body: '🤖 **Dependants released** — you let the cards that depend on this one start before it is pushed. They build on the code already on your checkout.' } }, secrets);
    });
    await this.effects.flush(key).catch(() => undefined);
    this.changed();
    this.tickSoon();
  }

  /** Start the single Ship worker if a finished card is waiting to be pushed. Level-triggered: cheap when nothing is due. */
  private kickShip(): void {
    if (this.shipWorker || this.globalPaused || !this.shipEffective()) return;
    const busy = this.busyRepos();
    const due = this.shipDueRuns()
      .filter((r) => !this.jobs.has(r.key) && !busy.has(r.repo))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => r.key);
    if (!due.length) return;
    this.shipWorker = (async () => {
      for (const key of due) {
        try {
          await this.shipOne(key);
        } catch (e) {
          log.warn(`${key}: ship failed: ${errMsg(e)}`);
          // a fixed-reason hold of kind `other`: the retry wait applies, so an error that repeats cannot keep the job-start gate shut
          await this.shipHolds(key, 'Ship stopped on an unexpected error, so nothing was pushed. Conductor tries again in a few minutes; Retry tries now.', 'other').catch(() => undefined);
        }
      }
    })().finally(() => {
      this.shipWorker = null;
      this.changed();
      this.tickSoon();
    });
  }

  /**
   * Cards Ship may push now: pushing is in effect, the repository has a push remote, the card is Ready, not pushed, not an answer, has a commit,
   * and has no hold or its retry wait is over. (kickShip also skips a card or repository with a job running.)
   */
  private shipDueRuns(): Run[] {
    if (!this.shipEffective()) return [];
    const now = this.clock.now();
    const pushing = new Set(this.d.getConfig().repos.filter((r) => pushRemoteOf(r) !== null).map((r) => r.name)); // a repository set to never push is never tried
    return this.d.store.list().filter((r) => pushing.has(r.repo) && !this.shipBlocked(r.repo) && r.status === 'ready' && !r.pushedAt && !r.answered && !!r.commitSha && (!r.shipHold || now >= (r.shipHold.nextAt ?? r.shipHold.at + SHIP_RETRY_MS)));
  }

  /** Repositories where a card waits for Ship right now (the job-start gate in `schedule`). */
  private shipDueRepos(): Set<string> {
    return new Set(this.shipDueRuns().map((r) => r.repo));
  }

  /** Repositories with an agent job running (an unknown job key counts as every repository). A builder shares .git/config and .git/hooks with Ship. */
  private busyRepos(): Set<string> {
    const out = new Set<string>();
    for (const k of this.jobs.keys()) {
      const r = this.d.store.get(k);
      if (!r) return new Set(this.d.getConfig().repos.map((x) => x.name));
      out.add(r.repo);
    }
    return out;
  }

  /** Record that Ship is holding a finished card. The card stays Ready (never failed); one board comment per distinct reason. */
  private async shipHolds(key: string, reasonRaw: string, kind: HoldKind = 'other'): Promise<void> {
    const run = this.d.store.get(key);
    if (!run) return;
    const secrets = this.secretsFor(run);
    const reason = truncate(redact(reasonRaw, secrets), 600);
    this.d.store.update(key, (r) => {
      // Slice C (B3): the card stays Ready and Ship tries again by itself; the backoff (2, 5, 15, then every 60 min) lives in the hold
      const attempts = (r.shipHold?.attempts ?? 0) + 1;
      const now = this.clock.now();
      r.shipHold = { reason, at: now, kind: kind === 'scan_findings' ? 'scan_findings' : 'other', attempts, nextAt: now + Rec.BACKOFF_MIN[Math.min(Rec.BACKOFF_MIN.length - 1, attempts - 1)]! * 60_000 };
      r.history.push({ ts: this.clock.now(), text: `Not pushed yet: ${truncate(reason, 200)}` });
      Effects.enqueue(r, `ship-hold:${sha1(reason)}`, { kind: 'comment', payload: { body: `🤖 **Not pushed yet** — ${reason}\n\nThe card stays done and nothing was pushed. Conductor tries again by itself (after 2, 5 and 15 minutes, then every hour); **Retry** tries now.` } }, secrets);
    });
    this.emit(key, { agent: 'conductor', stage: 'engine', kind: 'note', text: `Ship is holding the push: ${reason}` });
    await this.effects.flush(key).catch(() => undefined);
  }

  /**
   * The resolver host for a Ship hold: ONLY a hold whose code-set kind is `scan_findings` (the resolver re-checks it, an allow-list). It runs
   * as a registered engine job for that card, so `busyRepos()` holds its repository: no Ship push there and no Ship `beforePush` pass while it
   * runs. The card stays Ready; the stop choke point never parks a Ship-origin stop. Called after the Ship call has returned (outside its window).
   */
  private startShipResolve(key: string): void {
    const run = this.d.store.get(key);
    if (!run || this.jobs.has(key) || run.status !== 'ready' || run.shipHold?.kind !== 'scan_findings') return;
    const reason = run.shipHold.reason;
    const ac = new AbortController();
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const promise = gate
      .then(() => this.stages.toNeedsHuman(key, reason, 'ship', undefined, SHIP_SCAN_CAUSE))
      .catch((e) => log.warn(`${key}: push-hold resolver failed: ${errMsg(e)}`))
      .finally(() => {
        this.jobs.delete(key);
        this.jobAccount.delete(key);
        this.changed();
        this.tickSoon();
      });
    this.jobs.set(key, { ac, promise }); // registered BEFORE it starts
    this.changed();
    go();
  }

  /**
   * Ready → Ship → Pushed for one card (Complete auto), or the manual Push click (`manual`: a done card, any mode). Both run the same Ship: scan, identity
   * snapshot, target rules (the checked-out branch, else conductor/…), merge/foreign-commit holds. The ship() call persists the sha it scanned (and any
   * author/message replacements) BEFORE it pushes, so a crash in between re-runs as a no-op and never re-amends. A hold never fails the card.
   * Returns the hold reason (a manual click shows it; the automatic path also records it on the card), or null.
   */
  private async shipOne(key: string, manual = false): Promise<string | null> {
    let run = this.d.store.get(key);
    if (!run || (manual ? run.status !== 'ready' && run.status !== 'finished' : run.status !== 'ready') || run.pushedAt || run.answered || !run.commitSha || (!manual && !this.shipEffective())) return null;
    const cfg = this.d.getConfig();
    const hold = async (reason: string, kind: HoldKind = 'other'): Promise<string> => {
      if (!manual) {
        await this.shipHolds(key, reason, kind);
        if (kind === 'scan_findings') this.startShipResolve(key);
      }
      return reason;
    };
    const repo = cfg.repos.find((r) => r.name === run!.repo);
    if (!repo) return hold('This card’s repository is not registered, so nothing is pushed.');
    // A2-1: a repository whose git settings were not confirmed restored after a tamper never pushes (automatic or by a person)
    if (this.shipBlocked(repo.name)) return manual ? 'Nothing is pushed: this repository is quarantined (after a tool tampered with it, its git settings or hooks do not match their earlier state yet), or the tool-ban file cannot be read.' : null;
    const remote = pushRemoteOf(repo);
    if (!remote) return manual ? hold('This repository is set to never push (no push remote).') : null; // per-repo kill switch
    // A builder shares .git/config and .git/hooks with the push (they are only reverted after the agent ends). Never push while one runs; Ship runs again later.
    if (this.busyRepos().has(run.repo)) return manual ? 'An agent is working in this repository right now. Try again when it has finished.' : null;
    if (manual && !run.shipIdentity) {
      await this.snapshotIdentity(key, true); // a person's own click: read the identity now if none was recorded
      run = this.d.store.get(key) ?? run;
    }
    // D4 (Slice C; Reviewer C1/C3, Security N12/R1): the signer is the snapshot taken before any agent ran. When it is missing or unusable,
    // automatic Ship signs with the person's own developerIdentity when one is set, else with the fixed fallback identity. Never a live
    // re-read after agents ran, never while an agent runs here (checked just above), never written to git config.
    const dev = cfg.developerIdentity ?? null;
    let identity: { name: string; email: string } | null = run.shipIdentity ?? null;
    let fallbackIdentity = false;
    if (!identity || !checkPerson(identity.name, identity.email, dev).ok) {
      if (manual) {
        if (!identity) return hold('No git name and email were recorded before the build started. Set git user.name and user.email to your own name, then press Retry on this card.');
      } else if (validDeveloperIdentity(dev)) identity = { name: dev.name.trim(), email: dev.email.trim() };
      else {
        identity = { ...FALLBACK_IDENTITY };
        fallbackIdentity = true;
      }
    }
    const metaBefore = await snapshotGitMeta(repo.path).catch(() => null);
    if (!metaBefore) return hold('Could not read the repository’s git settings, so nothing is pushed.');

    // Conductor-recorded commits of every card in this repository, and who owns each. Cards that are not finished (or were canceled) do not
    // count: their commits can sit below this one, and then Ship says whose they are instead of pushing them.
    const recorded: string[] = [];
    const owners: Record<string, string> = {};
    // Slice C (C4, N9, N13): this card's own commits (never one another run records as its own build), and the cards that will never finish
    const mine = new Set<string>();
    const theirs = new Set<string>();
    const deadOwners: string[] = [];
    const isSha = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x);
    for (const r of this.d.store.list()) {
      if (r.repo !== run.repo) continue;
      const shas = [r.commitSha, r.shipSha, ...(r.graph?.items ?? []).map((i) => i.commitSha), ...(r.landedShas ?? []), ...(r.unlanded?.shas ?? [])].filter(isSha);
      const handedOver = r.key === key || r.status === 'ready' || r.status === 'finished';
      for (const sha of shas) {
        owners[sha] ??= r.key;
        if (handedOver) recorded.push(sha);
        if (r.key === key) mine.add(sha);
      }
      if (r.key !== key) for (const x of [r.commitSha, r.pushedSha, ...(r.graph?.items ?? []).map((i) => i.commitSha), ...(r.unlanded?.shas ?? [])]) if (isSha(x)) theirs.add(x);
      if (r.key !== key && r.status === 'aborted') deadOwners.push(r.key);
    }
    const own = [...mine].filter((x) => !theirs.has(x));

    // a credential-shaped fixture is rewritten once: first by the builder (a normal build step), then folded into the commit that introduced it
    let builderRewrite: string[] | null = null;
    const fixtureRewrite = async (ctx: { repoRoot: string; commits: string[]; files: string[] }): Promise<FixtureEdits | null> => {
      const paths = ctx.files.filter((f) => !f.startsWith('('));
      if (!paths.length || paths.length !== ctx.files.length || !paths.every((f) => testOrFixturePath(f))) return null; // only credential shapes in test/fixture files
      if ((this.d.store.get(key)?.shipFixtureRewrites ?? 0) < 1) {
        builderRewrite = paths;
        return null;
      }
      const tipSha = this.d.store.get(key)?.commitSha;
      if (!tipSha) return null;
      const edits: FixtureEdits = {};
      for (const short of ctx.commits) {
        const full = (await git(ctx.repoRoot, ['rev-parse', '--verify', '--quiet', `${short}^{commit}`])).stdout.trim();
        if (!/^[0-9a-f]{40}$/.test(full)) continue;
        for (const path of paths) {
          const at = await git(ctx.repoRoot, ['show', `${full}:${path}`], { maxBytes: 4 * 1024 * 1024 });
          if (at.code !== 0) continue; // the commit does not carry this file
          const now = await git(ctx.repoRoot, ['show', `${tipSha}:${path}`], { maxBytes: 4 * 1024 * 1024 });
          const content: string | null = now.code === 0 ? now.stdout : null;
          if (content !== null && (content.includes('\0') || now.stdoutTruncated)) continue;
          if (content === at.stdout) continue;
          (edits[full] ??= {})[path] = content;
        }
      }
      return Object.keys(edits).length ? edits : null;
    };

    // Slice B item 12 (N10): a secret in commits already on the person's branch. Engine code (never the builder) removes it from what is
    // pushed: a flagged file is set to its state before the run in every pushed commit (left out when the run added it); a secret-bearing file
    // name is renamed; a secret-bearing message is replaced. The cleaned copy goes ONLY to the conductor/ fallback; the scan runs again.
    const secretFix = !manual && run.shipSecretFix === true && effectiveRecovery(cfg);
    const envEntries = [...(this.d.secrets?.() ?? []).map((value) => ({ name: 'SECRET', value, multiline: false })), ...this.envEntriesFor(repo, true)];
    let excluded: { dropped: string[]; kept: string[] } | null = null;
    const secretExclude = async (ctx: { repoRoot: string; commits: string[]; files: string[]; range: string[]; unscannable?: string[] }): Promise<FixtureEdits | null> => {
      const out = await shipExcludeEdits(ctx.repoRoot, ctx, envEntries);
      excluded = { dropped: out.dropped, kept: out.kept };
      return out.edits;
    };
    const safeMessage = (sha: string, message: string): string | null =>
      scanTextHit(message, envEntries) ? `${run!.key}: Conductor change (message replaced: it contained a secret-looking value)` : null;

    const unlanded = run.unlanded && run.unlanded.sha === run.commitSha ? run.unlanded : undefined;
    const out = await ship({
      repoRoot: repo.path,
      remote,
      key: run.key,
      // B-3: identity fields flagged by the scan are re-authored to the signer (the fallback when the signer itself hits)
      ...(secretFix ? { forceFallback: true, messageFor: safeMessage, identityHit: (text: string) => scanTextHit(text, envEntries) } : {}),
      // S13 (N14): a change that is not on the person's branch goes only to a conductor/ name, never the branch they track
      ...(unlanded ? { forceFallback: true } : {}),
      // C2 / C4 / N9 / H7: the saved name first; this card's own commits only when the range holds foreign work; squash past 500
      ...(run.shipTarget ? { savedTarget: run.shipTarget } : {}),
      ...(manual ? {} : { own, deadOwners, squash: true }),
      ...(fallbackIdentity ? { fallbackIdentity: true } : {}),
      tip: run.shipSha && run.shipBase === run.commitSha ? run.shipSha : run.commitSha, // the scanned (possibly re-authored) commit, while the card's own commit is unchanged
      recordedShas: recorded,
      owners,
      identity,
      developerIdentity: cfg.developerIdentity ?? null,
      envEntries,
      ...(manual ? {} : { fixtureRewrite: secretFix ? secretExclude : fixtureRewrite }), // the builder-rewrite loop is Complete auto only
      beforePush: async () => {
        this.shipping.add(run!.repo); // synchronously before the busy re-check: nothing can start between the check and the push
        if (this.busyRepos().has(run!.repo)) return 'An agent started working in this repository while Ship was checking, so nothing was pushed. Ship tries again later.';
        const now = await snapshotGitMeta(repo.path);
        const moved = diffGitMeta(metaBefore, now);
        if (moved.length) await revertGitMeta(metaBefore).catch(() => []); // undo it, so the next attempt does not take the planted state as its baseline
        return moved.length ? `The repository’s git settings or hooks changed while Ship was checking (${moved.slice(0, 4).join(', ')}), so nothing was pushed. Review them, then press Retry.` : null;
      },
      persist: (p) => {
        const map = p.replacements;
        const secretsNow = this.secretsFor(run!);
        for (const r of this.d.store.list()) {
          if (r.repo !== run!.repo) continue;
          const touches = (sha?: string): boolean => !!sha && map[sha] !== undefined;
          const mine = r.key === key;
          const involved = mine || touches(r.commitSha) || (r.graph?.items ?? []).some((i) => touches(i.commitSha)) || (r.landedShas ?? []).some((x) => touches(x));
          if (!involved) continue;
          this.d.store.update(r.key, (x) => {
            // commitSha / item commitSha stay the LOCAL commits (they are on the checkout; build, verify and graph recovery rely on that).
            // Replacements live only in shipSha / landedShas, and the old commits stay recorded (a sibling's range replays through them to the same new commits).
            const landed = new Set(x.landedShas ?? []);
            for (const sha of [...Object.values(map), ...(mine ? p.range : [])]) landed.add(sha);
            x.landedShas = [...landed].slice(-500);
            if (mine) {
              x.shipSha = p.sha;
              x.shipBase = x.commitSha;
              if (p.fallback) x.shipTarget = p.target; // C2: saved BEFORE the push and reused on every retry
              if (Object.keys(map).length) {
                x.history.push({ ts: this.clock.now(), text: `Ship rewrote ${Object.keys(map).length} unpushed commit(s) so they carry your name and no agent trailers (your checkout is unchanged)` });
                Effects.enqueue(x, `ship-rewrite:${p.sha}`, { kind: 'comment', payload: { body: `🤖 **Commits adjusted before pushing** — ${Object.keys(map).length} unpushed commit(s) now carry your git name, and agent trailers were removed from their messages. Your local branch was not changed.` } }, secretsNow);
              }
            }
          });
        }
      },
    }).finally(() => this.shipping.delete(run!.repo));

    if (!out.ok) {
      // a credential shape in a test/fixture file: one builder rewrite (Complete auto), which comes back through Verify to Ship
      const rewritePaths = builderRewrite as string[] | null;
      if (rewritePaths && (this.d.store.get(key)?.shipFixtureRewrites ?? 0) < 1) {
        this.d.store.update(key, (r) => {
          r.shipSha = undefined;
          r.shipBase = undefined;
          r.shipFixtureRewrites = (r.shipFixtureRewrites ?? 0) + 1;
          r.fixtureRewriteNote = fixtureRewriteNote(rewritePaths);
          r.next = 'build';
          r.status = 'queued';
          r.shipHold = undefined;
          r.history.push({ ts: this.clock.now(), text: `Complete auto: the push scan found credential-shaped text in ${rewritePaths.slice(0, 6).join(', ')}; asking the builder once to replace it with placeholders (nothing is pushed)` });
        });
        this.emit(key, { agent: 'conductor', stage: 'engine', kind: 'note', text: `The push scan found credential-shaped text in ${rewritePaths.slice(0, 6).join(', ')}. Complete auto is rewriting it once; nothing is pushed.` });
        await this.stages.applyStage(key, 'building');
        this.tickSoon();
        return null;
      }
      return hold(out.hold.reason, out.hold.kind);
    }

    const pushedSha = out.prepared.sha;
    const secrets = this.secretsFor(this.d.store.get(key) ?? run);
    this.d.store.update(key, (r) => {
      r.pushedAt = this.clock.now();
      r.pushedSha = pushedSha;
      r.pushedBranch = out.prepared.target;
      r.shipSha = pushedSha;
      r.shipHold = undefined;
      const where = `${remote}/${out.prepared.target}`;
      r.history.push({ ts: this.clock.now(), text: out.pushed ? `Pushed ${pushedSha.slice(0, 7)} to ${where}` : `Already on ${where} (${pushedSha.slice(0, 7)}) — nothing to push` });
      Effects.enqueue(r, `ship-pushed:${pushedSha}`, { kind: 'comment', payload: { body: `🤖 **Pushed** — ${out.pushed ? 'pushed' : 'already on'} \`${pushedSha.slice(0, 12)}\` ${out.pushed ? 'to' : 'at'} \`${where}\`. Cards that depend on this one can start.` } }, secrets);
      // Reviewer B-1: the card names the files whose edits were NOT pushed (the pushed copy is incomplete; the local branch keeps them)
      const ex = excluded as { dropped: string[]; kept: string[] } | null;
      if (ex && ex.dropped.length) {
        const note = `To keep a secret-looking value out of the push, these files were pushed as they were before (their changes are only on your local branch): ${ex.dropped.slice(0, 8).join(', ')}.`;
        r.history.push({ ts: this.clock.now(), text: redact(note, secrets) });
        Effects.enqueue(r, `ship-dropped:${pushedSha}`, { kind: 'comment', payload: { body: `🤖 **Left out of the push** — ${note}` } }, secrets);
      }
      // Slice C: what this push was, in fixed sentences (names and short ids only, never a value)
      const notes: string[] = [];
      const pr = out.prepared;
      notes.push(pr.signedAsFallback ? 'Signed as the fallback identity TechTeamConductor <support@bargainn.io>, because no usable git name and email were recorded before the build.' : fallbackIdentity ? '' : identity && run!.shipIdentity && identity.name === run!.shipIdentity.name && identity.email === run!.shipIdentity.email ? 'Signed with your git identity recorded before the build.' : 'Signed with your developer identity from the settings.');
      if (pr.leftOut?.length) notes.push(`Only this card’s own commits were pushed, put on the remote branch as new commits; left out: ${pr.leftOut.slice(0, 8).join(', ')}${pr.leftOut.length > 8 ? ` and ${pr.leftOut.length - 8} more` : ''}.`);
      if (pr.squashed) notes.push(`${pr.squashed} commits were squashed into one commit per card (each keeps its ticket key).`);
      if (pr.reauthored?.length) notes.push(`The author and committer of ${pr.reauthored.slice(0, 8).join(', ')} carried a secret-looking value and were replaced with the push identity. Your local branch still has them: rotate that credential.`);
      if (unlanded) notes.push(`Not landed on your checkout; pushed only to ${out.prepared.target}. Cards that depend on this one build without this change.`);
      for (const n of notes.filter(Boolean)) r.history.push({ ts: this.clock.now(), text: truncate(redact(n, secrets), 400) });
      if (unlanded) {
        r.unlandedPushedTo = out.prepared.target;
        r.unlanded = undefined;
        Effects.enqueue(r, `ship-unlanded:${pushedSha}`, { kind: 'comment', payload: { body: `🤖 **Not landed; pushed to \`${out.prepared.target}\`** — this change could not be put on your checkout, so it was pushed only to that conductor/ branch. Cards that depend on this one build without it.` } }, secrets);
      }
    });
    if (unlanded) await this.stages.releaseUnlanded(repo, unlanded).catch((e) => log.warn(`${key}: could not remove the unlanded pin: ${errMsg(e)}`));
    await this.effects.flush(key).catch(() => undefined);
    this.changed();
    return null;
  }

  /**
   * The manual Push click: a thin trigger for Ship (same scan, identity snapshot, target rules and holds). It never commits, amends or switches branches.
   * In Complete auto Done → Pushed is automatic, so the click is refused. A hold comes back as the error text.
   */
  async push(key: string): Promise<void> {
    const run = this.d.store.get(key);
    if (!run) throw new EngineError('missing', 'Unknown run.');
    if (run.status !== 'ready' && run.status !== 'finished') throw new EngineError('bad_state', 'Only a done card can be pushed.');
    if (run.pushedAt && run.pushedSha) return;
    if (completeAutoOwnsPush(this.d.getConfig())) throw new EngineError('bad_state', 'Complete auto pushes finished cards by itself. If a push is held, the card says why and Retry tries again.');
    if (!this.d.getConfig().repos.some((r) => r.name === run.repo)) throw new EngineError('bad_repo', 'This card’s repository is not registered.');
    const hold = await this.shipOne(key, true);
    if (hold) throw new EngineError('push_failed', hold);
    this.changed();
  }

  async cleanup(key: string): Promise<void> {
    const run = this.d.store.get(key);
    if (!run) throw new EngineError('missing', 'Unknown run.');
    if (!['ready', 'finished', 'aborted'].includes(run.status)) throw new EngineError('bad_state', 'Only finished runs can be cleaned up.');
    const repo = this.d.getConfig().repos.find((r) => r.name === run.repo);
    if (repo && run.worktree) {
      await W.assertOwnedWorktree(repo, run.key, run.worktree, this.d.getConfig().worktreeRoot).catch((e) => {
        throw new EngineError('foreign_worktree', errMsg(e));
      });
      if (await W.isRepoCheckout(repo.path, run.worktree)) {
        this.d.store.update(key, (r) => {
          r.worktree = '';
          r.history.push({ ts: this.clock.now(), text: 'Left the commits on the repository’s current branch' });
        });
        return;
      }
      const { branchKept } = await W.removeWorktree(repo.path, run.worktree, run.branch, { deleteBranch: true }); // git refuses to delete an unmerged branch: the work is kept
      this.d.store.update(key, (r) => {
        r.worktree = '';
        r.history.push({ ts: this.clock.now(), text: branchKept ? 'Worktree removed (the branch is kept: it is not merged yet)' : 'Worktree removed (merged branch deleted)' });
      });
    }
  }

  setPaused(paused: boolean, reason?: string): void {
    this.globalPaused = paused;
    this.pauseReason = paused ? reason ?? 'Paused from the dashboard' : undefined;
    this.changed();
    if (!paused) this.tickSoon();
  }

  async createTask(input: { title: string; description?: string; repo?: string }): Promise<{ key: string; url: string }> {
    const cfg = this.d.getConfig();
    const repoName = input.repo?.trim();
    if (repoName && !cfg.repos.some((r) => r.name === repoName)) throw new EngineError('bad_repo', `"${repoName}" is not a registered repository.`);
    if (!repoName && cfg.repos.length !== 1) throw new EngineError('bad_repo', 'Choose which repository this task is for.');
    const repo = repoName ?? cfg.repos[0]!.name;
    const project = this.ensureProjectForRepo(repo);
    try {
      const item = this.board.user.createItem({ projectId: project.id, title: input.title.trim().slice(0, 200), description: input.description ?? '', lane: 'todo' });
      this.tickSoon();
      return { key: item.key, url: '' };
    } catch (e) {
      if (e instanceof BoardError) throw new EngineError(e.code, e.message);
      throw e;
    }
  }

  // ───────────────────────── introspection ─────────────────────────
  status() {
    const now = this.clock.now();
    // compat: a provider counts as paused only while ALL its enabled accounts are, until the earliest of them
    const pp: Partial<Record<ProviderId, { until: number; reason: string }>> = {};
    const cfg = this.d.getConfig();
    for (const a of PROVIDER_IDS) {
      const ids = (cfg.accounts?.[a] ?? [{ id: DEFAULT_ACCOUNT }]).map((m) => m.id).filter((id) => id === DEFAULT_ACCOUNT || (a !== 'codex' && !this.accountUnavailable.has(`${a}:${id}`)));
      const ps = ids.map((id) => this.activePause(`${a}:${id}`));
      if (ps.length && ps.every((p) => p !== null)) pp[a] = (ps as { until: number; reason: string }[]).reduce((x, y) => (y.until < x.until ? y : x));
    }
    const claudeHead = cfg.accounts?.claude?.[0]?.id ?? DEFAULT_ACCOUNT;
    const storageProblem = this.effects.storageProblem();
    return {
      paused: this.globalPaused,
      pauseReason: this.pauseReason,
      providerPause: pp,
      running: this.jobs.size,
      maxParallel: this.d.getConfig().pipeline.maxParallel,
      lastPollAt: this.lastPollAt,
      offline: this.probe.last()?.state === 'offline' && this.clock.now() - (this.probe.last()?.at ?? 0) < 60_000,
      lastPollError: storageProblem,
      storageProblem,
      bannedTools: this.bans.list().filter((b) => b.banned).length,
      safetyProblems: [...this.bans.problems(), ...this.bans.quarantinedRepos().map((r) => `${r.name} is quarantined: a tool changed its git settings or hooks and Conductor could not confirm they are back. No agent runs and nothing is pushed there until they match their earlier state again.`)],
      pollSeconds: TICK_MS / 1000,
      ignored: [...this.ignored],
      now,
      quota: { claude: this.quotaMap.get(`claude:${claudeHead}`) },
    };
  }
  isRunning(key: string): boolean {
    return this.jobs.has(key);
  }
}

export class EngineError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
  }
}
