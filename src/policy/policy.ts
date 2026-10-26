// Approval policy (M6): who has to click. ONE decision function; the envelope and the isolation gates never depend on it.
import type { Config, Plan } from '../types.ts';
import { planFixtureRewrite } from '../git/fixture-hold.ts';
import { HEAL_BUDGET, type HealCause } from '../pipeline/selfheal.ts';
import { RESOLVER_MAX_PER_CARD } from '../pipeline/resolver-limits.ts';
import { riskHits, type RiskHit } from './rules.ts';
import { TAINTED_ACTORS, type Actor } from '../board/types.ts';

export type Policy = 'full-auto' | 'approve-plan' | 'approve-risky' | 'manual-stages';
export const POLICIES: readonly Policy[] = ['full-auto', 'approve-plan', 'approve-risky', 'manual-stages'];
export const isPolicy = (v: unknown): v is Policy => typeof v === 'string' && (POLICIES as readonly string[]).includes(v);

/**
 * M8-4 (C2): the global run mode. EXACT equality only — a missing field or any other value (wrong case, padding, non-string) is
 * Per settings, the safe side.
 */
export const isCompleteAuto = (cfg: Config): boolean => cfg?.pipeline?.runMode === 'complete-auto';

/** The STORED policy of a project: its own setting, else the legacy `planApproval: manual`, else the global default (`full-auto` = v1 behaviour). */
export function storedPolicy(cfg: Config, projectKey: string | null): Policy {
  const own = projectKey ? cfg.projects?.[projectKey]?.policy : undefined;
  if (isPolicy(own)) return own;
  if (cfg.pipeline.planApproval === 'manual') return 'approve-plan';
  return isPolicy(cfg.pipeline.policy) ? cfg.pipeline.policy : 'full-auto';
}

/** The policy that applies right now: `full-auto` under Complete auto (M8-4 overlay; the stored value is never written), else the stored one. */
export function effectivePolicy(cfg: Config, projectKey: string | null): Policy {
  return isCompleteAuto(cfg) ? 'full-auto' : storedPolicy(cfg, projectKey);
}

/** The legacy per-repo "first plan waits" rule (`planApproval: 'first'`), switched off by Complete auto (it is not a forced hold). */
export function effectiveFirstPlanHold(cfg: Config, approvedCount: number): boolean {
  return !isCompleteAuto(cfg) && cfg.pipeline.planApproval === 'first' && approvedCount === 0;
}

/** Complete auto lifts every forced hold. Stages passes this through; it never names the mode itself. */
export const effectiveLiftsHolds = (cfg: Config): boolean => isCompleteAuto(cfg);

/**
 * Complete auto, once: credential-shaped text that is only in tests or fixtures. Callers never name the mode.
 * A secret file name, a copied .env value, or the same shape in any other path returns null.
 */
export function effectiveFixtureRewrite(cfg: Config, used: number | undefined, reason: string) {
  if (!isCompleteAuto(cfg)) return null;
  return planFixtureRewrite(used, reason);
}

/**
 * The person accepted the Complete auto confirm that says it also pushes (`pipeline.completeAutoPushAck`, written only by PUT /api/run-mode with confirm).
 * A config that was already in Complete auto before pushing existed does not push until that is accepted once. Ship never runs without it.
 */
export const pushConsentGiven = (cfg: Config): boolean => typeof cfg?.pipeline?.completeAutoPushAck === 'number' && cfg.pipeline.completeAutoPushAck > 0;

/** Pushing is in effect: Complete auto AND its push confirm accepted. There is no separate switch. Ship, the claim gate and the card's push actions key off this. */
export const effectiveShip = (cfg: Config): boolean => isCompleteAuto(cfg) && pushConsentGiven(cfg);

/** Complete auto pushes finished cards by itself, so the manual Push click is refused there (Done to Pushed is automatic). */
export const completeAutoOwnsPush = (cfg: Config): boolean => isCompleteAuto(cfg);

/** Complete auto only, and only while this cause's budget (one) is unspent. Per settings never heals. Callers never name the mode. */
export function effectiveHeal(cfg: Config, cause: HealCause, used: number | undefined): boolean {
  return isCompleteAuto(cfg) && (used ?? 0) < HEAL_BUDGET[cause];
}

/**
 * The notes-folder exemption (`.techteam/**`, see `notesExempt` in envelope.ts) may apply right now: Complete auto, read when the check runs,
 * and only for a run that is not untrusted and whose card was not written by a tainted actor (an unknown author counts as tainted).
 */
export function notesExemptionOn(cfg: Config, run: { untrusted?: boolean }, createdBy: Actor | undefined): boolean {
  return isCompleteAuto(cfg) && run.untrusted !== true && createdBy !== undefined && !TAINTED_ACTORS.includes(createdBy);
}

/** Complete auto: the scope heal also undoes protected paths the plan listed but may not change. Per settings never heals. */
export const effectiveListedHeal = (cfg: Config): boolean => isCompleteAuto(cfg);

/**
 * Stuck resolver: Complete auto only, and only while this card's invocation budget is unspent. Per settings never resolves.
 * Callers never name the mode (same pattern as `effectiveHeal`).
 */
export function effectiveResolve(cfg: Config, run?: { resolverUsed?: number }): boolean {
  return isCompleteAuto(cfg) && (run?.resolverUsed ?? 0) < RESOLVER_MAX_PER_CARD;
}

/**
 * Recovery ladder (no-human-stops): in Complete auto no stop parks at `needs_human`; the card waits on `run.recovery` instead. Per settings
 * parks as before. Callers never name the mode (same pattern as `effectiveHeal`).
 */
export const effectiveRecovery = (cfg: Config): boolean => isCompleteAuto(cfg);

/** S19 (no-human-stops): `noGates: 'block'` acts as `warn` in Complete auto (the change is pushed marked unverified); Per settings as stored. */
export const effectiveNoGates = (cfg: Config): 'warn' | 'block' => (isCompleteAuto(cfg) ? 'warn' : cfg.pipeline.noGates === 'block' ? 'block' : 'warn');

export interface ApprovalInput {
  plan: Plan;
  policy: Policy;
  /** Forced holds — no policy removes them. */
  forced: { protectedPaths: boolean; untrusted: boolean; bigGraph: boolean };
  /** The per-repo "first plan waits" rule (legacy `planApproval: 'first'`). */
  firstPlanHold: boolean;
  /** Complete auto: every forced hold (large change, protected files, unverified source, big graph) is lifted; the post-build guards still run (see Stages). */
  completeAuto?: boolean;
}
export interface ApprovalDecision {
  auto: boolean;
  /** Human-readable reasons shown on the card. */
  reasons: string[];
  /** Risk-rule hits: approving them needs an explicit confirmation. */
  risks: RiskHit[];
  /** True when the hold is forced (cannot be turned off by any setting). */
  forcedHold: boolean;
}

export function decideApproval(i: ApprovalInput): ApprovalDecision {
  const reasons: string[] = [];
  let forcedHold = false;
  const ca = i.completeAuto === true;
  if (!ca && i.plan.complexity === 'L') { reasons.push('large change'); forcedHold = true; }
  if (!ca && i.forced.protectedPaths) { reasons.push('the plan touches protected files such as CI or agent config'); forcedHold = true; }
  if (!ca && i.forced.untrusted) { reasons.push('the task text came from an unverified source'); forcedHold = true; }
  if (!ca && i.forced.bigGraph) { reasons.push('more than 8 tasks'); forcedHold = true; }
  const risks = riskHits(i.plan); // always computed: a plan held for another reason still shows what it would run
  if (i.policy === 'approve-plan' || i.policy === 'manual-stages') reasons.push('your approval policy asks for every plan');
  if (i.policy === 'approve-risky' && risks.length) reasons.push(`risky: ${risks.map((r) => r.rule).join(', ')}`);
  if (i.firstPlanHold) reasons.push('first plan for this repo');
  const auto = reasons.length === 0;
  return { auto, reasons, risks: auto ? [] : risks, forcedHold };
}

/**
 * M8-4 N8: did Complete auto make the difference? True when the effective decision is `auto` but the STORED settings (the same forced
 * inputs, the stored policy and first-plan rule) would have held the plan. Pure: two `decideApproval` calls; forced inputs are the
 * caller's, unchanged.
 */
export function decidedByRunMode(cfg: Config, input: Omit<ApprovalInput, 'policy' | 'firstPlanHold'>, projectKey: string | null, approvedCount: number): boolean {
  if (!isCompleteAuto(cfg)) return false;
  const effective = decideApproval({ ...input, completeAuto: true, policy: effectivePolicy(cfg, projectKey), firstPlanHold: effectiveFirstPlanHold(cfg, approvedCount) });
  if (!effective.auto) return false;
  const stored = decideApproval({ ...input, completeAuto: false, policy: storedPolicy(cfg, projectKey), firstPlanHold: cfg.pipeline.planApproval === 'first' && approvedCount === 0 });
  return !stored.auto;
}
