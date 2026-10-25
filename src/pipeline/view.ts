import { providerLabel } from '../agents/providers/registry.ts';
import type {
  ApiGraph, ApiGraphProgress, ProviderId, ApiRunDetail, ApiRunSummary, ApiSession, BoardColumn, Config, GateComparison, GateRun, Plan, PlanReview, Run, SessionRec, Verdict,
} from '../types.ts';
import type { RunStore } from '../store.ts';
import { fmtDuration, isUuid, shellQuote, truncate } from '../util.ts';
import { isReady, nextBuildRole } from './graph.ts';
import { effectiveShip } from '../policy/policy.ts';

export function columnOf(run: Run): BoardColumn {
  if (run.pushedAt && (run.status === 'ready' || run.status === 'finished')) return 'pushed';
  switch (run.status) {
    case 'queued':
      return 'queued';
    case 'running':
      if (run.next === 'plan_review') return 'plan_ready';
      return run.stage === 'build' ? 'building' : run.stage === 'verify' ? 'verifying' : 'planning';
    case 'awaiting_approval':
      return 'plan_ready';
    // The Stuck resolver column absorbs the old Paused column (internal id stays `needs_human`).
    // A parked run shows here too, but its board lane stays `backlog` (the lane is stored, never derived from this).
    case 'needs_human':
    case 'paused':
    case 'parked':
    case 'failed':
      return 'needs_human';
    case 'ready':
      return 'ready';
    default:
      return 'closed';
  }
}

export function workingAgent(run: Run, cfg: Config): ProviderId | null {
  if (run.status !== 'running') return null;
  const live = [...run.sessions].reverse().find((s) => s.status === 'running');
  if (live) return live.agent;
  switch (run.next) {
    case 'plan':
      return cfg.roles.planning.providers[0] ?? null;
    case 'plan_review':
      return cfg.roles.review.providers[0] ?? null;
    case 'verify':
      return cfg.roles.verification.providers[0] ?? null;
    case 'build': {
      const gr = nextBuildRole(run.graph);
      if (gr !== undefined) return gr ? cfg.roles[gr].providers[0] ?? null : null;
      return cfg.roles[run.loop > 1 || run.bugs.some((b) => b.status === 'open') ? 'debugging' : 'implementation'].providers[0] ?? null;
    }
    default:
      return null;
  }
}

const STAGE_VERB: Record<string, string> = { plan: 'planning', plan_review: 'reviewing the plan', build: 'building', verify: 'verifying' };

export function activityOf(run: Run, cfg: Config, now: number): string {
  if (run.pushedAt && (run.status === 'ready' || run.status === 'finished')) return `Pushed to ${(run as { pushedBranch?: string }).pushedBranch || run.branch || 'the current branch'}`;
  const since = run.stageStartedAt ? ` · ${fmtDuration(now - run.stageStartedAt)}` : '';
  switch (run.status) {
    case 'queued':
      return 'Waiting for a free slot';
    case 'running': {
      const a = workingAgent(run, cfg);
      const stage = run.next === 'plan_review' ? 'plan_review' : run.stage ?? 'plan';
      return a ? `${providerLabel(a)} is ${STAGE_VERB[stage] ?? stage}${since}` : `Preparing the workspace${since}`;
    }
    case 'awaiting_approval':
      return 'Plan review — needs your approval';
    case 'needs_human':
      return run.needsHuman ? truncate(run.needsHuman.reason.replace(/\s+/g, ' '), 200) : 'Stuck resolver';
    case 'paused':
      if (run.pauseKind === 'recovery' && run.recovery?.placeholder) return `Waiting without running agents — a person's Retry is needed for now: ${truncate(run.recovery.lastReason, 160)}`;
      if (run.pauseKind === 'recovery' && run.recovery) return `Self-recovering — next check ${new Date(run.recovery.nextAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}: ${truncate(run.recovery.lastReason, 160)}`;
      return `Waiting for the usage limit — the resolver will resume it (${new Date(run.pausedUntil ?? now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}: ${truncate(run.pauseReason ?? 'usage limit', 120)})`;
    case 'parked':
      return 'Parked by you — move it to To do';
    case 'ready':
      return run.unverified ? 'Done — not verified by tests' : 'Done';
    case 'failed':
      return `Internal error — retrying (${truncate(run.lastError ?? '', 100)})`;
    case 'aborted':
      return 'Stopped';
    default:
      return 'Done';
  }
}

export function graphProgress(run: Run): ApiGraphProgress | undefined {
  const items = run.graph?.items;
  if (!items?.length) return undefined;
  const n = (s: string) => items.filter((i) => i.state === s).length;
  return { total: items.length, done: n('done'), running: n('running'), failed: n('failed'), blocked: n('blocked') };
}

export function toGraph(run: Run): ApiGraph | null {
  const g = run.graph;
  if (!g) return null;
  return {
    rev: g.rev,
    final: g.final,
    items: g.items.map((i) => ({
      id: i.id,
      key: i.key,
      title: i.title,
      role: i.role,
      objective: i.objective,
      dependsOn: [...i.dependsOn],
      files: [...i.files],
      criteria: [...i.criteria],
      state: isReady(i, g.items) ? 'ready' : i.state,
      loop: i.loop,
      loopBudget: i.loopBudget,
      commitSha: i.commitSha ?? null,
      note: i.note ? truncate(i.note, 600) : null,
    })),
  };
}

export function toSummary(run: Run, cfg: Config, now: number): ApiRunSummary {
  const st = run.status;
  return {
    key: run.key,
    title: run.title,
    url: '', // cards have no external page (kept for API compatibility; removed from the UI in M1c)
    repo: run.repo,
    status: st,
    column: columnOf(run),
    stage: run.stage,
    next: run.next,
    activity: activityOf(run, cfg, now),
    agent: workingAgent(run, cfg),
    loop: run.loop,
    maxLoops: run.loopBudget,
    rev: run.rev,
    branch: run.branch,
    startedAt: run.createdAt,
    updatedAt: run.updatedAt,
    stageStartedAt: run.stageStartedAt ?? null,
    pausedUntil: run.pausedUntil ?? null,
    needsHuman: run.needsHuman ? { reason: run.needsHuman.reason, origin: run.needsHuman.origin } : null,
    unverified: run.unverified,
    costUsd: Math.round(run.costUsd * 10000) / 10000,
    bugsOpen: run.bugs.filter((b) => b.status === 'open').length,
    verdict: run.verdict,
    canApprove: st === 'awaiting_approval',
    canRetry: ['needs_human', 'failed', 'ready', 'aborted', 'finished', 'parked'].includes(st) || (st === 'paused' && run.pauseKind === 'recovery'),
    canAbort: ['queued', 'running', 'awaiting_approval', 'needs_human', 'paused', 'parked', 'failed'].includes(st),
    canCleanup: ['ready', 'finished', 'aborted'].includes(st) && !!run.worktree,
    canPark: !['finished', 'aborted', 'parked'].includes(st),
    canFinish: !['finished', 'aborted'].includes(st),
    canPush: (st === 'ready' || st === 'finished') && !run.pushedAt,
    shipHold: st === 'ready' && !run.pushedAt && run.shipHold ? { reason: run.shipHold.reason } : null,
    shipUnblocked: !!run.shipUnblockedAt,
    canUnblockDependants: st === 'ready' && !run.pushedAt && !run.answered && !!run.commitSha && !run.shipUnblockedAt && effectiveShip(cfg),
    ...(run.graph ? { taskProgress: graphProgress(run) } : {}),
    // M8-4 (C4/N3c/N3e): only meaningful while waiting. ABSENT on the run counts as forced (a run held before M8-4) — fail closed.
    forcedHold: st === 'awaiting_approval' ? run.forcedHold !== false : false,
    risky: st === 'awaiting_approval' ? (run.risks?.length ?? 0) > 0 : false,
    // M8-3: labels only (never a path); `moved.reason` keeps the real skip kind (N5)
    account: run.account ? { provider: run.account.provider, id: run.account.id, name: run.account.name } : null,
    moved: run.moved ? { kind: run.moved.kind, restarted: run.moved.restarted, note: run.moved.note, at: run.moved.at, ...(run.moved.reason ? { reason: run.moved.reason } : {}) } : null,
    // Recovery ladder: only while the card waits on it (fixed sentences and counters; the stop's own text stays in the timeline)
    recovery: st === 'paused' && run.pauseKind === 'recovery' && run.recovery
      ? { rung: run.recovery.rung, attempt: run.recovery.attempts, nextAt: run.recovery.nextAt, lastReason: run.recovery.lastReason, placeholder: run.recovery.placeholder }
      : null,
  };
}

export function resumeCommand(run: Run, s: SessionRec): string {
  if (!isUuid(s.id) || !run.worktree) return '';
  // Codex stages run `--ephemeral` in a private home: there is no session to resume
  const bin = s.agent === 'claude' ? 'claude' : s.agent === 'cursor' ? 'agent' : null;
  if (!bin) return '';
  return `cd ${shellQuote(run.worktree)} && ${bin} --resume ${s.id}`;
}

export function toDetail(store: RunStore, run: Run, cfg: Config, now: number): ApiRunDetail {
  const base = toSummary(run, cfg, now);
  const plan = store.readArtifact<Plan | null>(run.key, `plan-${run.rev}.json`, null);
  const verdicts: { loop: number; verdict: Verdict }[] = [];
  const loops: { loop: number; run: GateRun; comparison: GateComparison }[] = [];
  for (let n = 1; n <= Math.max(run.loop, 1); n++) {
    const v = store.readArtifact<Verdict | null>(run.key, `verdict-${n}.json`, null);
    if (v) verdicts.push({ loop: n, verdict: v });
    const g = store.readArtifact<{ run: GateRun; comparison: GateComparison } | null>(run.key, `gates-${n}.json`, null);
    if (g) loops.push({ loop: n, run: g.run, comparison: g.comparison });
  }
  const sessions: ApiSession[] = run.sessions.map((s) => ({ ...s, resumeCommand: resumeCommand(run, s) }));
  return {
    ...base,
    notes: [], // filled in by the API (the board owns comments)
    description: run.description,
    worktree: run.worktree,
    baseSha: run.baseSha,
    commitSha: run.commitSha ?? null,
    landedShas: run.landedShas ?? [],
    complexity: run.complexity ?? null,
    sessions,
    plan,
    planMarkdown: store.readArtifact<string | null>(run.key, `plan-${run.rev}.md`, null),
    planReview: store.readArtifact<PlanReview | null>(run.key, `review-${run.rev}.json`, null),
    verdicts,
    gates: { baseline: store.readArtifact<GateRun | null>(run.key, 'baseline.json', null), loops },
    bugs: run.bugs,
    timeline: run.history,
    diffStat: store.readArtifact<string | null>(run.key, 'diffstat.txt', null),
    noPushEnvOnly: run.guardEnvOnly, // API name kept (derived view of the generic guard field)
    unverifiedWhy: run.unverifiedWhy ?? null,
    holdReasons: run.status === 'awaiting_approval' ? run.holdReasons ?? [] : [],
    risks: run.status === 'awaiting_approval' ? run.risks ?? [] : [],
    graph: toGraph(run),
  };
}
