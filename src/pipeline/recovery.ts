// The Recovery ladder (Complete auto only; engine code, never the resolver). Plan: .techteam/plans/no-human-stops.md, Slice A1.
// In Complete auto a stop never parks at `needs_human`: the card waits on `run.recovery` (status `paused`, pauseKind `recovery`) and
// the engine runs a cheap check (routing state, the repository, the network probe, a counter) when `nextAt` is due. No agent starts
// during a wait. The class of a stop comes ONLY from a code set by the engine at the call site, never from agent or reason text (N2).

import type { NextStep, Run, RunStatus } from '../types.ts';
import type { ProviderId } from '../agents/providers/types.ts';
import { ROLE_NEEDS, type Role } from '../agents/roles.ts';
import { tierRank, type States, type Tier } from '../agents/routing.ts';
import { nextBuildRole } from './graph.ts';

/** Engine outcome codes a call site may name. Anything a call site does not name is `unclassified`. */
export type RecoveryCode =
  | 'no_route' // S10: nothing may run this role (no signed-in, eligible route)
  | 'agent_start' // S15: the CLI could not start or is not signed in
  | 'limit_cap' // S22: more than 6 usage-limit pauses
  | 'offline_cap' // S23: the offline caps were hit
  | 'restart_guard' // S24: 5 restarts within an hour
  | 'no_repo' // S25: no repository for the card
  | 'resolver_cap' // used only as a `gate` (the resolver's hourly cap), never as a stop's own code
  | 'run_limit' // S9 (fresh, A3)
  | 'graph_failed' // S21 (fresh, A3)
  | 'iteration_cap' // S26 (fresh, A3)
  | 'crash_cap' // S27 (fresh, A3)
  | 'resolver_crash' // S28 (fresh, A3)
  | 'isolation_pre' // an isolation check failed before the tool started (a wait, never a tamper; Reviewer R3)
  | 'empty_build' // S14 (switch, A2; then fresh, A3)
  | 'agent_failed' // S16 (switch)
  | 'agent_reply' // S17: validation, turn limit or parse failures (switch)
  | 'verify_nothing' // S20 (switch)
  | 'no_gates' // S19 (switch)
  | 'tamper' // D5: the git settings could not be shown to match the snapshot after a tamper (no agent runs in that card)
  | 'unclassified'; // every other stop until A3 / B name it

/** transient = R-wait (A1). The other classes are handled by later slices; until then they wait on a placeholder (see `PLACEHOLDER`). */
export type RecoveryClass = 'transient' | 'switch' | 'fresh' | 'secret' | 'tamper' | 'unclassified';

export interface RecoveryHistory {
  ts: number;
  rung: Rung;
  code: RecoveryCode;
  /** A fixed engine sentence (never agent text), redacted before it is stored. */
  text: string;
}

export type Rung = 'wait' | 'switch';

/** R-switch / D5: a tool this card must not use again for `role` ('build' = every write-capable role), and the tier it ran at. */
export interface AvoidEntry {
  role: Role | 'build';
  id: ProviderId;
  tier: Tier;
}

export interface RunRecovery {
  rung: Rung;
  code: RecoveryCode;
  class: RecoveryClass;
  /** The stage the card resumes at when the check passes (`none` when the stop had no runnable stage). */
  origin: NextStep;
  /** Waits and failed checks on this card. Never reset by a restart, the resolver, a resume or a new stop; only a person's Retry resets it (N3). */
  attempts: number;
  /** Fresh starts used (R-fresh, A3). Always 0 in A1. */
  freshStarts: number;
  /** When the next cheap check runs (epoch ms). Mirrored in `pausedUntil`. */
  nextAt: number;
  /** When this wait began. */
  since: number;
  /** The fixed sentence for this code (shown as the card's last reason). */
  lastReason: string;
  /** What stopped the card: redacted and capped. Kept so a switch to Per settings can park with it. */
  reason: string;
  /** True while the class has no recovery step yet (A2/A3): the check never passes, so no agent runs, and the card is not parked. */
  placeholder: boolean;
  /** Last 20 entries, fixed sentences only. */
  history: RecoveryHistory[];
  /**
   * A gate that runs BEFORE the stop's own rung: `resolver_cap` = the resolver was refused only by its hourly cap. The stop keeps its own
   * `code` and class; when the cap clears the gate is dropped and the code's own check decides (a placeholder stays a placeholder).
   */
  gate?: 'resolver_cap';
  /** S24 only: the person's restart that the guard deferred, replayed as it was asked once the hour is over. */
  restart?: { was: RunStatus; origin?: NextStep };
  /** R-switch / D5 (A2): tools avoided on this card (capped). A switch never goes below the highest tier listed here. */
  avoid?: AvoidEntry[];
}

/** Backoff between cheap checks: 2, 5, 15, 60 minutes, then every 60 minutes. */
export const BACKOFF_MIN: readonly number[] = Object.freeze([2, 5, 15, 60]);
/** S24: the restart guard waits a fixed hour and never adds to `restartTimes`. */
export const RESTART_GUARD_WAIT_MS = 60 * 60_000;
export const HISTORY_CAP = 20;

const CLASS: Readonly<Record<RecoveryCode, RecoveryClass>> = Object.freeze({
  no_route: 'transient',
  agent_start: 'transient',
  limit_cap: 'transient',
  offline_cap: 'transient',
  restart_guard: 'transient',
  no_repo: 'transient',
  resolver_cap: 'transient',
  run_limit: 'fresh',
  graph_failed: 'fresh',
  iteration_cap: 'fresh',
  crash_cap: 'fresh',
  resolver_crash: 'fresh',
  isolation_pre: 'transient',
  empty_build: 'switch',
  agent_failed: 'switch',
  agent_reply: 'switch',
  verify_nothing: 'switch',
  no_gates: 'switch',
  tamper: 'tamper',
  unclassified: 'unclassified',
});

const REASON: Readonly<Record<RecoveryCode, string>> = Object.freeze({
  no_route: 'No signed-in tool can take this step right now. Conductor checks again by itself.',
  agent_start: 'The tool for this step could not start or is not signed in. Conductor checks again by itself.',
  limit_cap: 'This card keeps hitting usage limits. Conductor waits and checks again by itself.',
  offline_cap: 'The network has been unreachable for a long time. Conductor waits and checks again by itself.',
  restart_guard: 'This card was restarted 5 times within an hour. Conductor waits an hour, then restarts it once by itself.',
  no_repo: 'No repository is set for this card. Conductor starts it as soon as its project has one.',
  resolver_cap: 'The Stuck resolver is at its hourly limit. Conductor waits, then tries this step again.',
  run_limit: 'This card used its agent-run limit. It waits for the next recovery step.',
  graph_failed: 'The task graph could not finish. It waits for the next recovery step.',
  iteration_cap: 'The pipeline made no progress after many iterations. It waits for the next recovery step.',
  crash_cap: 'Conductor hit an internal error four times on this card. It waits for the next recovery step.',
  resolver_crash: 'Conductor stopped while the Stuck resolver was working on this card. It waits for the next recovery step.',
  isolation_pre: 'An isolation check failed before the tool started. Conductor checks again by itself.',
  empty_build: 'The builder changed nothing. No other tool of the same or a stronger isolation can take this step, so it waits for the next recovery step.',
  agent_failed: 'The tool failed twice. No other tool of the same or a stronger isolation can take this step, so it waits for the next recovery step.',
  agent_reply: 'The tool kept giving unusable replies. No other tool of the same or a stronger isolation can take this step, so it waits for the next recovery step.',
  verify_nothing: 'The verifier found nothing the builder can fix. No other tool of the same or a stronger isolation can take this step, so it waits for the next recovery step.',
  no_gates: 'No reliable test gates for this repository. No other tool can take this step, so it waits for the next recovery step.',
  tamper: 'A tool changed protected git or guard settings and Conductor could not confirm they are back as before. No agent runs on this card.',
  unclassified: 'This stop has no automatic recovery step yet. The card waits without running agents.',
});

// A3 PLACEHOLDER: every class other than `transient` waits here with a fixed reason once its own rung is spent. Its check never passes, so no
// agent starts and the card is never parked. A2 added R-switch (agent quality, tried first) and D5 (tamper, handled at the build site); a
// switch class with no candidate left, a tamper that could not be shown restored, and fresh/secret/unnamed stops wait here until A3 / B.
export const PLACEHOLDER: ReadonlySet<RecoveryClass> = new Set<RecoveryClass>(['switch', 'fresh', 'secret', 'tamper', 'unclassified']);

const RESUMABLE: ReadonlySet<NextStep> = new Set<NextStep>(['plan', 'plan_review', 'build', 'verify']);
export const resumable = (s: NextStep | undefined): s is NextStep => !!s && RESUMABLE.has(s);

export const classOf = (code: RecoveryCode): RecoveryClass => CLASS[code] ?? 'unclassified';
export const reasonFor = (code: RecoveryCode): string => REASON[code] ?? REASON.unclassified;

/** One R-switch / D5 step on the ladder: the card continues at once (no wait), the tool is avoided, and the step is in the history. */
export function stepped(prev: RunRecovery | undefined, o: { code: RecoveryCode; origin: NextStep; now: number; text: string; avoid?: AvoidEntry; redact: (s: string) => string }): RunRecovery {
  const text = o.redact(o.text);
  const cls = classOf(o.code);
  const avoid = [...(prev?.avoid ?? [])];
  if (o.avoid && !avoid.some((a) => a.role === o.avoid!.role && a.id === o.avoid!.id)) avoid.push(o.avoid);
  return {
    rung: 'switch',
    code: o.code,
    class: cls,
    origin: o.origin,
    attempts: (prev?.attempts ?? 0) + 1,
    freshStarts: prev?.freshStarts ?? 0,
    nextAt: o.now,
    since: o.now,
    lastReason: text,
    reason: prev?.reason ?? '',
    placeholder: PLACEHOLDER.has(cls),
    history: [...(prev?.history ?? []), { ts: o.now, rung: 'switch' as const, code: o.code, text }].slice(-HISTORY_CAP),
    ...(avoid.length ? { avoid: avoid.slice(-AVOID_CAP) } : {}),
  };
}
const AVOID_CAP = 20;

/** The run's role for its next step (the engine's `roleFor`; one definition). */
export function roleOf(run: Pick<Run, 'next' | 'graph' | 'loop' | 'bugs'>, next: NextStep = run.next): Role | null {
  switch (next) {
    case 'plan':
      return 'planning';
    case 'plan_review':
      return 'review';
    case 'verify':
      return 'verification';
    case 'build': {
      const gr = nextBuildRole(run.graph);
      if (gr !== undefined) return gr;
      return run.loop > 1 || run.bugs.some((b) => b.status === 'open') ? 'debugging' : 'implementation';
    }
    default:
      return null;
  }
}

const avoidsRole = (a: AvoidEntry, role: Role): boolean => a.role === role || (a.role === 'build' && ROLE_NEEDS[role].build === true);

/**
 * R-switch (N6 / B2): the route states with this card's avoided tools for `role` taken out, and every tool BELOW the highest tier already
 * tried taken out too, so a switch is never to a weaker provider. Pure. Null when nothing is avoided for this role (use the states as they are).
 */
export function switchStates(states: States, avoid: readonly AvoidEntry[] | undefined, role: Role): States | null {
  const mine = (avoid ?? []).filter((a) => avoidsRole(a, role));
  if (!mine.length) return null;
  const floor = Math.max(...mine.map((a) => tierRank(a.tier)));
  const out: Record<string, States[ProviderId]> = {};
  for (const [id, st] of Object.entries(states)) {
    if (mine.some((a) => a.id === id)) continue;
    if (tierRank(st.tier) < floor) continue;
    out[id] = st;
  }
  return out as States;
}

/** Delay before the check after `attempts` waits (1-based). */
export function delayFor(code: RecoveryCode, attempts: number): number {
  if (code === 'restart_guard') return RESTART_GUARD_WAIT_MS;
  const i = Math.max(0, Math.min(BACKOFF_MIN.length - 1, attempts - 1));
  return BACKOFF_MIN[i]! * 60_000;
}

/**
 * The cause a call site named (`cause`, code-set) or the ladder code it passed. Never parsed from the reason: an unnamed stop is
 * `unclassified` (a placeholder wait), so no wording can turn a stop into a transient wait.
 */
export function codeFor(ladder: RecoveryCode | undefined, cause: string | undefined): RecoveryCode {
  if (ladder && ladder !== 'resolver_cap' && Object.hasOwn(CLASS, ladder)) return ladder; // resolver_cap is a gate only
  if (cause === 'run_limit' || cause === 'graph_failed' || cause === 'restart_guard' || cause === 'no_repo') return cause;
  return 'unclassified';
}

/** The new `run.recovery` for a stop (pure). `reason` must already be redacted. */
export function enter(prev: RunRecovery | undefined, o: { code: RecoveryCode; origin: NextStep; reason: string; now: number; redact: (s: string) => string; restart?: RunRecovery['restart']; gate?: RunRecovery['gate'] }): RunRecovery {
  const attempts = (prev?.attempts ?? 0) + 1;
  const cls = classOf(o.code);
  const lastReason = o.redact(reasonFor(o.gate ?? o.code));
  const nextAt = o.now + delayFor(o.gate ?? o.code, attempts);
  return {
    rung: 'wait',
    code: o.code,
    class: cls,
    origin: o.origin,
    attempts,
    freshStarts: prev?.freshStarts ?? 0,
    nextAt,
    since: o.now,
    lastReason,
    reason: o.reason.slice(0, 600),
    placeholder: PLACEHOLDER.has(cls),
    history: [...(prev?.history ?? []), { ts: o.now, rung: 'wait' as const, code: o.code, text: lastReason }].slice(-HISTORY_CAP),
    ...(o.code === 'restart_guard' && o.restart ? { restart: o.restart } : {}),
    ...(o.gate === 'resolver_cap' ? { gate: o.gate } : {}),
  };
}

/** The gate cleared: the stop's own code decides from now on (its fixed reason is shown again). */
export function ungate(rec: RunRecovery): RunRecovery {
  const { gate: _gate, ...rest } = rec;
  return { ...rest, lastReason: reasonFor(rec.code) };
}

/** A check that did not pass: one more attempt, the next backoff step. */
export function again(rec: RunRecovery, now: number): RunRecovery {
  const attempts = rec.attempts + 1;
  return { ...rec, attempts, nextAt: now + delayFor(rec.gate ?? rec.code, attempts) };
}

/** True while the card is waiting on the ladder (the scheduler never starts it). */
export const waiting = (r: Pick<Run, 'status' | 'pauseKind'>): boolean => r.status === 'paused' && r.pauseKind === 'recovery';

/** Load-time sanitiser (schema v4): a damaged `recovery` is dropped, never trusted. */
export function sanitizeRecovery(raw: unknown): RunRecovery | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const x = raw as Record<string, unknown>;
  const code = typeof x.code === 'string' && Object.hasOwn(CLASS, x.code) ? (x.code as RecoveryCode) : null;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const attempts = num(x.attempts);
  const nextAt = num(x.nextAt);
  if (!code || attempts === null || nextAt === null) return undefined;
  const origin = typeof x.origin === 'string' && (resumable(x.origin as NextStep) || x.origin === 'none') ? (x.origin as NextStep) : 'none';
  const str = (v: unknown, n: number): string => (typeof v === 'string' ? v.slice(0, n) : '');
  const cls = classOf(code);
  const gate = x.gate === 'resolver_cap' ? ('resolver_cap' as const) : undefined;
  const TIERS = ['verified', 'partial', 'unverified', 'blocked'];
  const avoid = (Array.isArray(x.avoid) ? x.avoid : [])
    .filter((a: any) => a && typeof a === 'object' && typeof a.id === 'string' && /^[a-z][a-z0-9-]{0,30}$/.test(a.id) && (a.role === 'build' || Object.hasOwn(ROLE_NEEDS, a.role)) && TIERS.includes(a.tier))
    .map((a: any) => ({ role: a.role as AvoidEntry['role'], id: a.id as ProviderId, tier: a.tier as Tier }))
    .slice(-AVOID_CAP);
  return {
    rung: x.rung === 'switch' ? 'switch' : 'wait',
    code,
    class: cls,
    origin,
    attempts: Math.floor(attempts),
    freshStarts: Math.floor(num(x.freshStarts) ?? 0),
    nextAt,
    since: num(x.since) ?? nextAt,
    lastReason: reasonFor(gate ?? code),
    reason: str(x.reason, 600),
    placeholder: PLACEHOLDER.has(cls),
    history: (Array.isArray(x.history) ? x.history : [])
      .filter((h): h is Record<string, unknown> => !!h && typeof h === 'object' && typeof (h as any).code === 'string' && Object.hasOwn(CLASS, (h as any).code) && num((h as any).ts) !== null)
      .map((h) => ({ ts: h.ts as number, rung: h.rung === 'switch' ? ('switch' as const) : ('wait' as const), code: h.code as RecoveryCode, text: reasonFor(h.code as RecoveryCode) }))
      .slice(-HISTORY_CAP),
    ...(code === 'restart_guard' && x.restart && typeof x.restart === 'object' && typeof (x.restart as any).was === 'string' && STATUSES.has((x.restart as any).was)
      ? { restart: { was: (x.restart as any).was as RunStatus, ...(resumable((x.restart as any).origin) || (x.restart as any).origin === 'approval' ? { origin: (x.restart as any).origin as NextStep } : {}) } }
      : {}),
    ...(gate ? { gate } : {}),
    ...(avoid.length ? { avoid } : {}),
  };
}

const STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'awaiting_approval', 'needs_human', 'paused', 'parked', 'ready', 'aborted', 'failed', 'finished']);
