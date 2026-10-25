// The Recovery ladder (Complete auto only; engine code, never the resolver). Plan: .techteam/plans/no-human-stops.md, Slice A1.
// In Complete auto a stop never parks at `needs_human`: the card waits on `run.recovery` (status `paused`, pauseKind `recovery`) and
// the engine runs a cheap check (routing state, the repository, the network probe, a counter) when `nextAt` is due. No agent starts
// during a wait. The class of a stop comes ONLY from a code set by the engine at the call site, never from agent or reason text (N2).

import type { NextStep, Run, RunStatus } from '../types.ts';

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
  | 'unclassified'; // every other stop until A2/A3 name it

/** transient = R-wait (A1). The other classes are handled by later slices; until then they wait on a placeholder (see `PLACEHOLDER`). */
export type RecoveryClass = 'transient' | 'switch' | 'fresh' | 'secret' | 'tamper' | 'unclassified';

export interface RecoveryHistory {
  ts: number;
  rung: 'wait';
  code: RecoveryCode;
  /** A fixed engine sentence (never agent text), redacted before it is stored. */
  text: string;
}

export interface RunRecovery {
  rung: 'wait';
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
  unclassified: 'This stop has no automatic recovery step yet. The card waits without running agents.',
});

// A2/A3 PLACEHOLDER: every class other than `transient` waits here with a fixed reason. Its check never passes, so no agent starts and the
// card is never parked. A2 (R-switch, D5 ban) and A3 (R-fresh, R-split, the remaining stop ids) replace this with their own rungs.
export const PLACEHOLDER: ReadonlySet<RecoveryClass> = new Set<RecoveryClass>(['switch', 'fresh', 'secret', 'tamper', 'unclassified']);

const RESUMABLE: ReadonlySet<NextStep> = new Set<NextStep>(['plan', 'plan_review', 'build', 'verify']);
export const resumable = (s: NextStep | undefined): s is NextStep => !!s && RESUMABLE.has(s);

export const classOf = (code: RecoveryCode): RecoveryClass => CLASS[code] ?? 'unclassified';
export const reasonFor = (code: RecoveryCode): string => REASON[code] ?? REASON.unclassified;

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
  return {
    rung: 'wait',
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
      .map((h) => ({ ts: h.ts as number, rung: 'wait' as const, code: h.code as RecoveryCode, text: reasonFor(h.code as RecoveryCode) }))
      .slice(-HISTORY_CAP),
    ...(code === 'restart_guard' && x.restart && typeof x.restart === 'object' && typeof (x.restart as any).was === 'string' && STATUSES.has((x.restart as any).was)
      ? { restart: { was: (x.restart as any).was as RunStatus, ...(resumable((x.restart as any).origin) || (x.restart as any).origin === 'approval' ? { origin: (x.restart as any).origin as NextStep } : {}) } }
      : {}),
    ...(gate ? { gate } : {}),
  };
}

const STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'awaiting_approval', 'needs_human', 'paused', 'parked', 'ready', 'aborted', 'failed', 'finished']);
