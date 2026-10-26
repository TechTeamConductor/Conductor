import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { rm } from 'node:fs/promises';
import { FINDING, scanTextHit } from '../git/branchscan.ts';
import { foldRange, hitLines, ownFindings, planFor, protectedCommit } from './strip.ts';
import { randomUUID } from 'node:crypto';
import type {
  AgentResult, Bug, BugRec, GateComparison, GateDef, GateResult, GateRun, ItemRun, LimitInfo, NextStep, Plan,
  PlanReview, RepoConfig, Run, SessionRec, StageName, Verdict,
} from '../types.ts';
import type { EmitEvent } from '../agents/claude.ts';
import type { Schema } from '../agents/json.ts';
import { validateSchema } from '../agents/json.ts';
import { toolEnv } from '../agents/env.ts';
import { redact } from '../redact.ts';
import { errMsg, fmtDuration, sha1, sha256, truncate } from '../util.ts';
import { logger } from '../log.ts';
import * as W from '../git/worktree.ts';
import { safeWriteInside } from '../fsutil.ts';
import * as G from '../git/gates.ts';
import { git, gitOk } from '../git/exec.ts';
import { scanBranchForSecrets } from '../git/branchscan.ts';
import type { StageKey } from '../board/lanes.ts';
import type { WorkItem } from '../board/index.ts';
import { Effects } from './effects.ts';
import { EMPTY_ATTEMPT_NOTE } from './selfheal.ts';
import { decideApproval, decidedByRunMode, effectiveNoGates, effectiveRecovery, effectiveFirstPlanHold, effectiveFixtureRewrite, effectiveHeal, effectiveListedHeal, effectivePolicy, effectiveLiftsHolds, notesExemptionOn } from '../policy/policy.ts';
import { TAINTED_ACTORS } from '../board/types.ts';
import { RESOLVER_MAX_AGENT_RUNS } from './resolver-limits.ts';
import { projectKeyOf } from '../context/service.ts';
import { buildGraph, graphBudgets, isGraphPlan, itemsOf, sanitizeLine, topoOrder, validateTaskGraph } from './graph.ts';
import { GraphBuilder } from './graph-build.ts';
import { exemptPaths, isTamper, planListed, postBuildChecks, postBuildProblem, runBuild, type BuildInput, type Exemption, type TamperCode } from './envelope.ts';
import { BAN_AFTER } from './bans.ts';
import { providerLabel } from '../agents/providers/registry.ts';
import type { ProviderId } from '../agents/providers/types.ts';
import type { Role } from '../agents/roles.ts';
import type { Consumer } from '../context/pack.ts';
import { OFFLINE_EPISODE_CAP, OFFLINE_RUN_CEILING_MS, backoffFor } from '../net/offline.ts';
import { route, type States } from '../agents/routing.ts';
import type { MetaFingerprint } from '../git/meta.ts';
import { DEFAULT_ACCOUNT, type AccountRef } from '../accounts/types.ts';
import type { PipelineCtx } from './context.ts';
import { ITEM_NOTE_SCHEMA, PLAN_REVIEW_SCHEMA, PLAN_SCHEMA, VERDICT_SCHEMA } from './schemas.ts';
import { HIDDEN_SOURCE, SECRET_SOURCE_RE, conventionsBlock, fence, loadTemplate, planToMarkdown, preamble, render, taskBlock } from './prompts.ts';
import { resolve as resolveStuck, type ResolverHost } from './resolver.ts';
import { RESOLVER_SCHEMA } from './schemas.ts';
import * as Rec from './recovery.ts';
import type { RecoveryCode } from './recovery.ts';

const log = logger('stages');
const PROTECTED = '.claude/**, .cursor/**, .codex/**, .agents/**, .mcp.json, AGENTS.md, agents.override.md, CLAUDE.md, GEMINI.md, .github/**, .husky/**, .git*, .techteam/**, .conductor/**';

type ReadOnlyStage = 'plan' | 'plan_review' | 'verify';
/** What a read-only call asks the run to do when it cannot continue (applied at once, or deferred so concurrent calls make ONE transition). */
export type Hold = { type: 'human'; reason: string; origin: NextStep; /** Set by the call site when it knows the cause (e.g. `run_limit`); never parsed from text. */ cause?: string; /** Recovery-ladder code set by the call site from engine facts (never from text). */ ladder?: RecoveryCode } | { type: 'pause'; limit: LimitInfo; role?: Role } | { type: 'offline'; message: string };
type Called = { kind: 'ok'; json: unknown; result: AgentResult; agent: ProviderId } | { kind: 'stop'; hold?: Hold };

/** Eligibility for the Quick Ask fast path is decided on the PLANNER's plan: small, ≤ 3 files, plain relative paths, nothing protected or secret-looking. */
export function fastPathEligible(plan: Plan): boolean {
  if (plan.complexity !== 'S' || plan.deliverable === 'answer' || isGraphPlan(plan)) return false;
  const files = plan.filesToChange.map((f) => f.path);
  if (files.length === 0 || files.length > 3) return false;
  if (files.some((f) => !/^[A-Za-z0-9._@+\-][A-Za-z0-9._@+/\- ]{0,300}$/.test(f) || f.startsWith('/') || f.split('/').some((x) => x === '..' || x === '.' || x === '' || /^\.git/i.test(x)) || /(^|\/)\.env|\.(pem|key)$|id_rsa|credentials/i.test(f))) return false;
  return W.diffScopeViolations(files, []).length === 0;
}

/** More tasks than this in one plan always waits for a human (even with automatic approval). */
const GRAPH_BIG_ITEMS = 8;

/** The text of a subtask card: what the task is, never anything a builder would take as an instruction (the card is for people). */
function describeItem(it: ItemRun): string {
  const code = (s: string) => `\`${s.replace(/`/g, "'")}\``;
  const lines = [
    `**${it.id}** · ${it.role}`,
    '',
    sanitizeLine(it.objective, 1_200),
    '',
    it.dependsOn.length ? `**Depends on:** ${it.dependsOn.join(', ')}` : '',
    it.files.length ? `**Files:** ${it.files.slice(0, 12).map((f) => code(sanitizeLine(f, 120))).join(', ')}${it.files.length > 12 ? ` … (+${it.files.length - 12})` : ''}` : '',
    it.criteria.length ? `**Acceptance criteria:** ${it.criteria.join(', ')}` : '',
    '',
    '_This card is managed by Conductor from the plan — it follows the work; moving it by hand has no effect. Use the parent card to retry or stop._',
  ];
  return lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n').trim();
}

export function normalizeTitle(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').replace(/[^\p{L}\p{N} ]/gu, '').trim();
}
export function bugFingerprint(b: Pick<Bug, 'title' | 'file'>): string {
  return sha1(`${normalizeTitle(b.title)}|${(b.file ?? '').toLowerCase()}`).slice(0, 16);
}

function readConventions(root: string): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const p = join(root, name);
    try {
      if (!existsSync(p)) continue;
      const st = lstatSync(p);
      if (!st.isFile() || st.size > 256 * 1024) continue; // never follow symlinks out of the worktree
      out.push({ name, text: readFileSync(p, 'utf8').slice(0, 16_000) });
    } catch {
      /* unreadable: skip */
    }
  }
  return out;
}

export class Stages {
  private c: PipelineCtx;
  private graphs: GraphBuilder;
  constructor(ctx: PipelineCtx) {
    this.c = ctx;
    this.graphs = new GraphBuilder({
      c: ctx,
      run: (k) => this.run(k),
      repo: (r) => this.repo(r),
      patch: (k, fn) => this.patch(k, fn),
      note: (k, st, t) => this.note(k, st, t),
      toNeedsHuman: (k, reason, origin, comment, cause, ladder) => this.toNeedsHuman(k, reason, origin, comment, cause, ladder),
      pauseForLimit: (k, l, role) => this.onLimitHit(k, l, role),
      finishSession: (k, res) => this.finishSession(k, res),
      refundIfLimit: (k, res) => this.refundIfLimit(k, res),
      emitter: (k, st, loop, rev) => this.emitter(k, st, loop, rev),
      runAllGates: (k, repo, defs, cwd) => this.runAllGates(k, repo, defs, cwd),
      reinstallIfLockChanged: (k, st, cwd) => this.reinstallIfLockChanged(k, st, cwd),
      hasUncommitted: (wt) => this.hasUncommitted(wt),
      writePromptAudit: (k, name, text) => this.writePromptAudit(k, name, text),
      runsLimit: (r) => this.runsLimit(r),
      scopeRevertHook: (k, listed) => this.scopeRevertHook(k, listed),
      exemption: (k, plan) => this.exemption(k, plan),
      land: (k, repoPath, sha, base, folder) => this.land(k, repoPath, sha, base, folder),
      markOwn: (k, cwd, base, head) => this.markOwn(k, cwd, base, head),
      callAnalysis: async (k, prompt, role, label) => {
        const called = await this.callReadOnly(k, 'plan', prompt, ITEM_NOTE_SCHEMA, this.run(k).worktree, (j) => validateSchema(ITEM_NOTE_SCHEMA, j), { role, label, defer: true });
        return called.kind === 'ok' ? { kind: 'ok', json: called.json } : { kind: 'stop', hold: called.hold };
      },
      applyHold: (k, hold) => this.applyHold(k, hold),
      statesFor: (r, role) => this.statesFor(r, role),
      onTamper: (k, o) => this.onTamper(k, o),
      buildPath: (r, repo, slot) => this.buildPath(r, repo, slot),
      stripSecrets: (k, o) => this.stripSecrets(k, o),
      looksOffline: (res) => this.looksOffline(res),
      refundRun: (k) => this.patch(k, (r) => void (r.agentRuns = Math.max(0, r.agentRuns - 1))),
      analysisSlot: (k) => ctx.analysisSlot(ctx.signal(k)),
      buildSlot: (k) => ctx.buildSlot(ctx.signal(k)),
      projectBlocks: (k, consumer, files) => this.projectBlocks(k, consumer, files),
      protectedPaths: PROTECTED,
    });
  }

  /**
   * The project-context blocks of a prompt, fenced as data: deterministic facts recomputed from git at the run's base commit (and, for
   * read-only stages only, previously completed tasks). A builder never receives history, summaries or anything an agent wrote.
   */
  async projectBlocks(key: string, consumer: Consumer, files: string[] = []): Promise<{ projectFacts: string; projectHistory: string; projectNotes: string }> {
    const run = this.run(key);
    let b: { facts: string; history: string; notes: string };
    try {
      b = await this.c.context.blocks(run, this.repo(run), consumer, files);
    } catch (e) {
      // the context engine is an aid: whatever goes wrong inside it, the stage simply runs without the block
      log.warn(`${key}: project context unavailable: ${errMsg(e)}`);
      b = { facts: '', history: '', notes: '' };
    }
    return {
      projectFacts: b.facts ? fence('project-facts', b.facts, 40_000) : '',
      projectHistory: consumer === 'readonly' && b.history ? fence('project-history', b.history, 8_000) : '',
      projectNotes: consumer === 'readonly' && b.notes ? fence('project-notes', b.notes, 4_000) : '',
    };
  }

  /** Fast-path runs skipped plan review, so the build may touch ONLY the files the plan listed (every path). Null = fine. */
  private async fastPathScopeProblem(run: Run, plan: Plan, headSha: string): Promise<string | null> {
    if (!run.fastPath) return null;
    const files = (await gitOk(run.worktree, ['diff', '--name-only', '-z', run.baseSha, headSha]).catch(() => '')).split('\0').filter(Boolean);
    const planSet = new Set(plan.filesToChange.map((f) => f.path.replace(/^\.\//, '')));
    const extra = files.filter((f) => !planSet.has(f));
    return extra.length ? `This fast-path change touched files the plan did not list: ${extra.slice(0, 6).join(', ')}. Review them (they are committed on the branch), then continue.` : null;
  }

  /**
   * C2: what the envelope may do when a build touched protected files the plan did not list. Complete auto only, a reviewed (non
   * fast-path) plan only, once per run. `allow` reserves the budget at once (parallel graph items share it); a failed revert still parks.
   */
  scopeRevertHook(key: string, listed: string[]): NonNullable<BuildInput['scopeRevert']> {
    return {
      key,
      listed,
      healListed: () => effectiveListedHeal(this.c.cfg()),
      allow: () => {
        const r = this.run(key);
        if (r.fastPath || !effectiveHeal(this.c.cfg(), 'scope_revert', r.scopeRevertsUsed)) return false;
        this.patch(key, (x) => void (x.scopeRevertsUsed = (x.scopeRevertsUsed ?? 0) + 1));
        return true;
      },
      onReverted: ({ paths, backupRef, originalSha }) => {
        this.recordLanded(key, [originalSha]);
        const secrets = this.c.secretsFor(this.run(key));
        // the same split as the scope check: files the plan did not list, and protected files the plan listed but may not change
        const unlisted = paths.filter((p) => !planListed(p, listed));
        const listedHere = paths.filter((p) => planListed(p, listed));
        const parts = [
          unlisted.length ? `files the plan did not list (${redact(unlisted.slice(0, 6).join(', '), secrets)})` : '',
          listedHere.length ? `protected files even though the plan listed them (${redact(listedHere.slice(0, 6).join(', '), secrets)})` : '',
        ].filter(Boolean);
        const text = `Complete auto reverted ${parts.join(' and ')}. The build's original commit is kept as ${backupRef} in the repository.`;
        this.patch(key, (r) => {
          r.history.push({ ts: this.c.clock.now(), text });
          Effects.enqueue(r, `scope-revert:${r.scopeRevertsUsed ?? 1}`, { kind: 'comment', payload: { body: `🤖 **Out-of-scope files reverted** — ${text}` } }, secrets);
        });
        this.note(key, 'build', text);
        void this.c.effects.flush(key).catch(() => undefined);
      },
    };
  }

  /** `exemptPaths` for this run, with the notes-folder exemption asked when the scope check runs (mode, trust and card author read then). */
  exemption(key: string, plan: Plan): Exemption {
    const run = this.run(key);
    return exemptPaths(run, plan, { active: () => notesExemptionOn(this.c.cfg(), this.c.store.get(key) ?? { untrusted: true }, this.c.board.item(run.itemId)?.createdBy) });
  }

  /** Remember commits Conductor itself put on the checkout: Ship pushes only commits it can find here (anything else is somebody's own work). */
  recordLanded(key: string, shas: readonly string[]): void {
    const ok = shas.filter((x) => /^[0-9a-f]{40}$/.test(x));
    if (!ok.length) return;
    this.patch(key, (r) => {
      const set = new Set(r.landedShas ?? []);
      for (const x of ok) set.add(x);
      r.landedShas = [...set].slice(-500);
    });
  }

  /**
   * `mergeOntoCurrent`, remembering every commit it lands (the chain it fast-forwards over, the commit itself, and the resulting tip).
   * N14: when it does not land, the person's checkout (branch, HEAD, index and status) is compared with what it was before;
   * `checkoutChanged` reports a difference. Conductor never repairs the checkout itself.
   */
  async land(key: string, repoPath: string, sha: string, from: string | { vetted: readonly string[] }, folder = ''): Promise<Awaited<ReturnType<typeof W.mergeOntoCurrent>> & { checkoutChanged?: boolean }> {
    // Security C-2: this build's commits are ONLY those from the base its build folder was opened at (never `--not HEAD`: the person may have
    // reset or amended their branch meanwhile), and only when every one passes the ownership rule. `mergeOntoCurrent` then fast-forwards only
    // over these, else puts only these on top. A commit the person reset away is never put back, recorded, pushed or re-keyed.
    const own = await this.ownCommits(key, repoPath, sha, from, folder);
    const oldHead = (await gitOk(repoPath, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    const before = await this.checkoutProbe(repoPath);
    const landed = await W.mergeOntoCurrent(repoPath, sha, { own });
    // `landed.sha` is the commit this build became (itself, or its copy on top) and never a commit of the person's
    if (landed.ok) {
      const made = /^[0-9a-f]{40}$/.test(oldHead) && landed.sha !== sha ? (await gitOk(repoPath, ['rev-list', '--max-count=200', landed.sha, '--not', oldHead]).catch(() => '')).split('\n').map((x) => x.trim()).filter(Boolean) : [];
      this.recordLanded(key, [...own, ...made, landed.sha]);
    }
    else if (before === null || (await this.checkoutProbe(repoPath)) !== before) return { ...landed, checkoutChanged: true };
    return landed;
  }

  /** C-1/C-2: the commits of `sha` that are this build's own: from its build folder's base and all passing `conductorMade`, or a vetted list. */
  private async ownCommits(key: string, repoPath: string, sha: string, from: string | { vetted: readonly string[] }, folder: string): Promise<string[]> {
    if (typeof from !== 'string') return [...from.vetted];
    const run = this.run(key);
    if (!/^[0-9a-f]{40}$/.test(from) || !(await this.conductorMade(repoPath, from, sha, run.rev, run.key, folder))) return [];
    return (await gitOk(repoPath, ['rev-list', '--max-count=200', sha, '--not', from]).catch(() => '')).split('\n').map((x) => x.trim()).filter((x) => /^[0-9a-f]{40}$/.test(x));
  }

  /**
   * Builder self-commits in this run's own build folder (`base..head`, opened by this run) carry no Conductor marker. Before they are landed
   * they are rebuilt with plumbing (same trees and parents, dates kept) so each carries `<KEY>: ` and this run's marker; a merge is left as
   * it is (it then fails the ownership rule). Only ever the folder's own range, never a commit of the person's.
   */
  async markOwn(key: string, cwd: string, base: string, head: string): Promise<string> {
    const run = this.run(key);
    const rows = (await gitOk(cwd, ['rev-list', '--reverse', '--topo-order', '--parents', '--max-count=200', head, '--not', base]).catch(() => '')).split('\n').map((l) => l.trim().split(' ')).filter((x) => x[0]);
    if (!rows.length || rows.some((r) => r.length !== 2)) return head;
    const marker = /\n\nBuilt by Conductor \([^)\n]{1,80}\)\. Plan rev (\d{1,6})\.(\n|$)/;
    // Security C-3: never stamp a commit this run did not make in its own folder. The whole range is refused (head returned unchanged, so the
    // ownership rule fails and the card re-plans) when any commit is on a branch, remote-tracking branch or tag or the person's HEAD, is
    // recorded or owned by another run, or already carries another card's key or a marker of another plan revision.
    const range = rows.map((r) => r[0]!);
    const personHead = (await gitOk(run.worktree, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    if (await protectedCommit(cwd, range, personHead)) return head;
    if (await this.outsideBase(cwd, base, head)) return head; // FS-4: only commits built on this folder's own base
    if (await this.reachableElsewhere(cwd, base, head, cwd, run.key)) return head; // follow-up F2: another build folder's or a v2 ref's commit
    const others = new Set<string>();
    for (const r of this.c.store.list()) {
      if (r.key === run.key) continue;
      for (const x of [r.commitSha, r.shipSha, r.pushedSha, ...(r.landedShas ?? []), ...(r.unlanded?.shas ?? []), ...(r.graph?.items ?? []).map((i) => i.commitSha)]) if (typeof x === 'string') others.add(x);
    }
    for (const c of range) {
      if (others.has(c)) return head;
      const msg = (await gitOk(cwd, ['log', '-1', '--format=%B', c]).catch(() => '')).replace(/^\s+/, '');
      if (/^[A-Za-z][A-Za-z0-9]{0,15}-\d{1,9}:/.test(msg) && !msg.startsWith(`${run.key}: `)) return head;
      const m = marker.exec(`${msg.replace(/\s+$/, '')}\n`);
      if (m && (Number(m[1]) < 1 || Number(m[1]) > run.rev || !msg.startsWith(`${run.key}: `))) return head;
    }
    let parent = base;
    let changed = false;
    for (const [c, p] of rows as [string, string][]) {
      const f = (await gitOk(cwd, ['log', '-1', '--format=%T%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B', c])).split('\0');
      let msg = f.slice(7).join('\0').replace(/\s+$/, '');
      if (!msg.startsWith(`${run.key}: `)) msg = `${run.key}: ${msg.replace(/^\s+/, '') || 'builder commit'}`;
      if (!marker.test(`${msg}\n`)) msg = `${msg}\n\nBuilt by Conductor (builder commit). Plan rev ${run.rev}.`;
      if (!changed && p === parent && `${msg}\n` === `${f.slice(7).join('\0').replace(/\s+$/, '')}\n`) {
        parent = c;
        continue;
      }
      changed = true;
      const env = { GIT_AUTHOR_NAME: f[1]!, GIT_AUTHOR_EMAIL: f[2]!, GIT_AUTHOR_DATE: f[3]!, GIT_COMMITTER_NAME: f[4]!, GIT_COMMITTER_EMAIL: f[5]!, GIT_COMMITTER_DATE: f[6]! };
      const made = await git(cwd, ['-c', 'commit.gpgsign=false', 'commit-tree', f[0]!, '-p', parent, '-F', '-'], { env, input: `${msg}\n` });
      if (made.code !== 0 || !/^[0-9a-f]{40}$/.test(made.stdout.trim())) return head;
      parent = made.stdout.trim();
    }
    return parent;
  }

  /** Follow-up F2: the tips every other folder and v2 ref holds (see `reachableElsewhere`), or null when any part cannot be read (refuse). */
  private async heldTips(cwd: string, ownFolder: string, key: string, real: (p: string) => string): Promise<Set<string> | null> {
    const tips = new Set<string>();
    const wl = await git(cwd, ['worktree', 'list', '--porcelain']);
    if (wl.code !== 0 || !wl.stdout.trim()) return null;
    const blocks = wl.stdout.split('\n\n').map((b) => b.split('\n').filter(Boolean)).filter((b) => b.length);
    const main = real((blocks[0]?.find((l) => l.startsWith('worktree ')) ?? '').slice('worktree '.length));
    if (!main) return null;
    const skip = new Set([real(ownFolder), main].filter(Boolean));
    const registered = new Set<string>();
    for (const b of blocks) {
      const path = real((b.find((l) => l.startsWith('worktree ')) ?? '').slice('worktree '.length));
      if (!path) return null;
      registered.add(path);
      if (skip.has(path) || b.includes('bare')) continue;
      const head = (b.find((l) => l.startsWith('HEAD ')) ?? '').slice('HEAD '.length).trim();
      if (!/^[0-9a-f]{40}$/.test(head) || /^0{40}$/.test(head)) return null; // registered, HEAD unreadable (git shows zeros): fail closed
      tips.add(head);
    }
    // the engine's own records of every folder in this repository (never a path an agent chose), the start commits of task folders
    const cfgRepos = this.c.cfg().repos.filter((r) => real(r.path) === main);
    for (const repo of cfgRepos) {
      for (const r of this.c.store.list()) {
        if (r.repo !== repo.name) continue;
        const folders = [this.buildPath(r, repo, 'build'), ...(r.graph?.items ?? []).map((it) => this.buildPath(r, repo, it.id)), ...(r.keptBuildFolders ?? []), ...(r.unlanded ? [r.unlanded.folder] : [])];
        for (const f of folders) {
          const rp = real(f);
          if (!f || skip.has(rp) || registered.has(rp) || !existsSync(f)) continue; // a registered folder was read above; a gone one protects nothing
          const head = (await git(f, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).stdout.trim();
          if (/^[0-9a-f]{40}$/.test(head)) tips.add(head);
        }
        for (const it of r.graph?.items ?? []) if (typeof it.startHead === 'string' && /^[0-9a-f]{40}$/.test(it.startHead) && !skip.has(real(this.buildPath(r, repo, it.id)))) tips.add(it.startHead);
      }
    }
    const refs = await git(cwd, ['for-each-ref', '--format=%(objectname) %(refname)', W.REF_PREFIX]);
    if (refs.code !== 0) return null;
    // this card's own refs that point at a commit the engine already recorded as this card's (a scope-revert backup of the build it then
    // landed) hold nothing foreign; every other v2 ref, this card's discarded-attempt backups included, protects what it reaches
    const me = key ? this.c.store.get(key) : null;
    const mine = new Set([me?.commitSha, ...(me?.landedShas ?? []), ...(me?.unlanded?.shas ?? [])].filter((x): x is string => typeof x === 'string'));
    for (const l of refs.stdout.split('\n')) {
      const [sha, ref] = l.trim().split(' ');
      if (!sha || !/^[0-9a-f]{40}$/.test(sha)) continue;
      if (key && ref?.startsWith(`${W.REF_PREFIX}${key}/`) && mine.has(sha)) continue;
      tips.add(sha);
    }
    return tips;
  }

  /**
   * Follow-up F2 (Reviewer F2-a/b/c, Security FS-2/FS-3), shared by `markOwn`, `conductorMade` and `ownCommits`: true (refuse) when any commit
   * of `base..tip` is reachable from ANOTHER build folder or a v2 ref. The folders are the UNION of the engine's own records (every run's
   * build and task folders, kept, unlanded and tamper-discarded ones, this card's own earlier ones included) and `git worktree list`; the
   * refs are every `refs/conductor-v2/*` (other cards' backups and pins, this card's discarded-attempt backups). Only the folder the range
   * is being judged in (`ownFolder`) and the person's checkout are left out. Fail closed: a worktree list, ref list or reachability check
   * that cannot run refuses; a registered folder whose HEAD cannot be read refuses; a recorded folder that is not registered and cannot be
   * read protects nothing (FS-3).
   */
  async reachableElsewhere(cwd: string, base: string, tip: string, ownFolder: string, key = ''): Promise<boolean> {
    try {
      const real = (p: string): string => {
        try {
          return realpathSync(p);
        } catch {
          return p;
        }
      };
      // The snapshot of folders, HEADs and refs is read under the repository lock that opening, moving aside and removing a build folder take
      // (follow-up root cause: a sibling folder caught half removed, its HEAD listed as zeros, made a sound range look unreadable and refused).
      const common = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (common.code !== 0 || !common.stdout.trim()) return true;
      const lockKey = real(dirname(common.stdout.trim()));
      const tips = await W.withRepoLock(lockKey, () => this.heldTips(cwd, ownFolder, key, real));
      if (!tips) return true;
      tips.delete(base);
      if (!tips.size) return false;
      // Security FS-4: whether a tip reaches a range commit, whatever base that tip's folder was opened on (never `--ancestry-path`, which
      // misses a commit built on an older base). A range commit reachable from a tip has a root of the range below it that the tip also
      // reaches, so each root is tested against each tip.
      const roots = await this.rangeRoots(cwd, base, tip);
      if (!roots) return true;
      for (const r of roots) {
        for (const t of tips) {
          const anc = await git(cwd, ['merge-base', '--is-ancestor', r, t]);
          if (anc.code === 0) return true;
          if (anc.code !== 1) return true; // the check could not run: fail closed
        }
      }
      return false;
    } catch {
      return true;
    }
  }

  /** The commits of `base..tip` whose parents are all outside the range (the oldest ones), or null when the range cannot be listed. */
  private async rangeRoots(cwd: string, base: string, tip: string): Promise<string[] | null> {
    const listed = await git(cwd, ['rev-list', '--parents', '--max-count=201', tip, '--not', base]);
    if (listed.code !== 0) return null;
    const rows = listed.stdout.split('\n').map((l) => l.trim().split(' ')).filter((x) => x[0]);
    if (rows.length > 200) return null;
    const inRange = new Set(rows.map((r) => r[0]!));
    return rows.filter((r) => r.slice(1).every((p) => !inRange.has(p))).map((r) => r[0]!);
  }

  /**
   * Security FS-4: true (refuse) when any commit of `base..tip` does not descend from `base` (checked on the range's roots: the rest descend
   * from them). A folder this run opened at `base` cannot honestly hold such a commit, and stamping it would re-parent its whole tree.
   * Fail closed.
   */
  async outsideBase(cwd: string, base: string, tip: string): Promise<boolean> {
    try {
      const roots = await this.rangeRoots(cwd, base, tip);
      if (!roots) return true;
      for (const r of roots) if ((await git(cwd, ['merge-base', '--is-ancestor', base, r])).code !== 0) return true;
      return false;
    } catch {
      return true;
    }
  }

  /** N14: reads the person's checkout as a fingerprint (read only). A field so a unit test can feed a differing state (Reviewer M19). */
  checkoutProbe: (repoPath: string) => Promise<string | null> = checkoutState;

  /**
   * S13 (Reviewer B4, Security N14 and R2), Complete auto: the change could not be landed on the person's checkout. It is pinned by
   * refs/conductor-v2/<KEY>/unlanded (created only if missing; a later fix of THIS card moves it only from the sha it recorded), the
   * build folder is kept, and verify runs there. Ship pushes it only to a conductor/ name. Dependants wait until it lands or is pushed.
   * The person's checkout is never touched; a change seen there during the failed landing is reported, never repaired. Per settings parks.
   */
  private async notLanded(key: string, repo: RepoConfig, sha: string, buildWt: string, base: string, landed: { detail: string; checkoutChanged?: boolean }): Promise<void> {
    if (!effectiveRecovery(this.c.cfg())) return this.toNeedsHuman(key, landed.detail, 'build', undefined, undefined, 'landing');
    const run = this.run(key);
    // Security C-1: this card's commits are ONLY those from the base the build folder was opened at, and each must pass the Slice B ownership
    // rule (one parent, this run's marker, this card's key, owned by no other run). Never `--not HEAD`: the person may have reset, amended or
    // switched branches meanwhile, and their commits must never be claimed. Anything else: nothing is pinned, the card is planned again.
    if (!/^[0-9a-f]{40}$/.test(base) || !(await this.conductorMade(repo.path, base, sha, run.rev, run.key, buildWt))) {
      return this.toNeedsHuman(key, `${landed.detail}; the commits to keep could not all be shown to be this run's own, so nothing is pinned`, 'build', undefined, undefined, 'unclassified');
    }
    const ref = unlandedRef(run.key);
    const prev = run.unlanded?.ref === ref && /^[0-9a-f]{40}$/.test(run.unlanded.sha) ? run.unlanded.sha : ZERO_SHA;
    const pin = await git(repo.path, ['update-ref', '-m', `conductor ${run.key} not landed`, ref, sha, prev]);
    if (pin.code !== 0) return this.toNeedsHuman(key, `${landed.detail}; the commit could not be pinned`, 'build', undefined, undefined, 'landing');
    const chain = (await gitOk(repo.path, ['rev-list', '--max-count=200', sha, '--not', base]).catch(() => '')).split('\n').map((x) => x.trim()).filter((x) => /^[0-9a-f]{40}$/.test(x));
    const secrets = this.c.secretsFor(run);
    const text = `Not landed on your checkout (${landed.detail}). Kept as ${ref} with its build folder; verified there. ${this.c.shipEffective() ? 'Ship pushes it only to a conductor/ branch' : 'It lands by itself once your branch can take it'}; cards that depend on this one wait until then.${landed.checkoutChanged ? ' Your checkout changed while Conductor tried to land it; Conductor did not repair it, check it yourself.' : ''}`;
    this.patch(key, (r) => {
      const shas = new Set([...(r.unlanded?.shas ?? []), ...chain, sha]);
      r.unlanded = { sha, shas: [...shas].slice(-500), folder: buildWt, ref, at: this.c.clock.now() };
      r.commitSha = sha;
      r.commitNote = undefined;
      r.strip = undefined;
      r.stripNote = undefined;
      r.next = 'verify';
      r.history.push({ ts: this.c.clock.now(), text: truncate(redact(text, secrets), 600) });
      Effects.enqueue(r, `unlanded:${sha}`, { kind: 'comment', payload: { body: `🤖 **Not landed on your checkout** — ${text}` } }, secrets);
    });
    this.note(key, 'build', redact(text, secrets));
    await this.c.effects.flush(key).catch(() => undefined);
  }

  /** Land `sha` or, when that fails (or the card already has a change that is not landed), pin it (S13). Returns the landed commit, or null. */
  private async landOrPin(key: string, repo: RepoConfig, sha: string, buildWt: string, base: string): Promise<string | null> {
    if (this.run(key).unlanded && effectiveRecovery(this.c.cfg())) {
      // a fix of a change that is not landed is never cherry-picked on its own (it would leave the earlier commits behind): it moves the pin
      await this.notLanded(key, repo, sha, buildWt, base, { detail: 'the earlier change of this card is not landed yet' });
      return null;
    }
    const landed = await this.land(key, repo.path, sha, base, buildWt);
    if (landed.ok) return landed.sha;
    await this.notLanded(key, repo, sha, buildWt, base, landed);
    return null;
  }

  /** S13: the change was landed or pushed: delete the pin (only while it still points at this commit) and the kept build folder. */
  async releaseUnlanded(repo: RepoConfig, u: { sha: string; folder: string; ref: string }): Promise<void> {
    await git(repo.path, ['update-ref', '-d', u.ref, u.sha]);
    await W.removeDetachedBuild(repo.path, u.folder).catch(() => undefined);
  }

  /**
   * S13 when Ship does not push this repository: try landing again (no agent). A fast-forward, or a single commit picked on top. Otherwise it
   * waits and tries again (2, 5, 15, then every 60 minutes). Never touches a checkout that is not on a branch or has colliding changes.
   */
  async retryLanding(key: string): Promise<void> {
    const run = this.run(key);
    const u = run.unlanded;
    if (!u || run.status !== 'ready' || run.pushedAt) return;
    const repo = this.repo(run);
    const ff = (await git(repo.path, ['merge-base', '--is-ancestor', 'HEAD', u.sha])).code === 0;
    // Security C-1: a fast-forward only over this card's vetted commits (never a commit the person reset or amended away); otherwise only
    // when the card's single commit is picked on top
    const between = (await gitOk(repo.path, ['rev-list', '--max-count=501', u.sha, '--not', 'HEAD']).catch(() => '')).split('\n').map((x) => x.trim()).filter(Boolean);
    const vetted = new Set(u.shas);
    const safe = between.length === 0 || (between.length <= 500 && (ff ? between.every((x) => vetted.has(x)) : between.filter((x) => vetted.has(x)).length === 1 && between.includes(u.sha)));
    const landed = safe ? await this.land(key, repo.path, u.sha, { vetted: u.shas }) : null;
    if (!landed || !landed.ok) {
      this.patch(key, (r) => {
        if (!r.unlanded) return;
        const tries = (r.unlanded.tries ?? 0) + 1;
        r.unlanded.tries = tries;
        r.unlanded.nextAt = this.c.clock.now() + Rec.BACKOFF_MIN[Math.min(Rec.BACKOFF_MIN.length - 1, tries - 1)]! * 60_000;
      });
      return;
    }
    this.patch(key, (r) => {
      r.commitSha = landed.sha;
      r.unlanded = undefined;
      r.history.push({ ts: this.c.clock.now(), text: `Landed on your checkout now (${landed.sha.slice(0, 7)}); the pin and its build folder are removed.` });
    });
    await this.releaseUnlanded(repo, u).catch(() => undefined);
  }

  /** The agent-run budget of a run: a task graph scales it with the amount of work (never past the hard ceiling). */
  runsLimit(run: Run): number {
    const base = this.c.cfg().pipeline.maxAgentRunsPerIssue;
    const extra = run.resolverExtended?.runs ?? 0; // the resolver's one bounded extension (a code constant, once per card)
    return (run.graph ? graphBudgets(run.graph.items.length, base).runsLimit : base) + extra;
  }

  // ───────────────────────── helpers ─────────────────────────
  private run(key: string): Run {
    const r = this.c.store.get(key);
    if (!r) throw new Error(`run ${key} vanished`);
    return r;
  }
  private repo(run: Run): RepoConfig {
    const r = this.c.cfg().repos.find((x) => x.name === run.repo);
    if (!r) throw new Error(`repository "${run.repo}" is not registered any more`);
    return r;
  }
  private patch(key: string, fn: (r: Run) => void): Run {
    return this.c.store.update(key, fn);
  }
  private note(key: string, stage: StageName | 'engine', text: string): void {
    this.c.emit(key, { agent: 'conductor', stage, kind: 'note', text });
  }

  /** Project the stage label (and the lane derived from the run's status) onto the board card. */
  async applyStage(key: string, stage: StageKey): Promise<void> {
    try {
      await this.c.effects.state(key, 'state', { stage });
    } catch (e) {
      log.warn(`${key}: could not update the board stage "${stage}": ${errMsg(e)}`);
    }
  }

  /** A question was answered: ready + the answer comment + the board projection in ONE run write (K1). */
  private async deliverAnswer(key: string, rev: number, answer: string): Promise<void> {
    const secrets = this.c.secretsFor(this.run(key));
    const run = this.patch(key, (r) => {
      r.answered = true;
      r.status = 'ready';
      r.next = 'none';
      r.needsHuman = undefined;
      r.history.push({ ts: this.c.clock.now(), text: 'Answered (no code change needed)' });
      Effects.enqueue(r, 'state', { kind: 'state', payload: { stage: 'ready' } }, secrets);
      Effects.enqueue(r, `answer:${rev}`, { kind: 'comment', payload: { body: `🤖 **Answer** — no code change was needed\n\n${truncate(answer, 24_000)}` } }, secrets);
    });
    await this.c.effects.flush(key);
    this.c.notify(`${key} answered`, truncate(run.title, 80));
  }

  /**
   * THE choke point for every stop. Complete auto only, the Stuck resolver gets one look first (resolver.ts): an applied action leaves the
   * run running/queued with `next` set and returns here WITHOUT any stuck card, comment or notification (callers `return` this call, so
   * they do not continue their own flow). Anything else (not eligible, give_up, invalid, model failure) parks exactly as before, with the
   * resolver's analysis appended. `cause` names what stopped the run when the caller knows it; otherwise it is recognised from the wording.
   */
  async toNeedsHuman(key: string, reasonRaw: string, origin: NextStep, commentRaw?: string, cause?: string, ladder?: RecoveryCode): Promise<void> {
    let analysis = '';
    let hourlyCap = false;
    try {
      const out = await resolveStuck(this.resolverHost(), key, { reason: reasonRaw, origin, ...(cause ? { cause } : {}) });
      if (out.kind === 'applied' && origin === 'ship' && out.action === 'exclude_from_push') await this.noteLeftOutOfPush(key, out.paths ?? []);
      if (out.kind === 'applied' || out.kind === 'handled') return;
      if (out.kind === 'declined') analysis = out.analysis;
      if (out.kind === 'skipped' && out.refused === 'hourly_cap') hourlyCap = true;
    } catch (e) {
      log.warn(`${key}: resolver failed: ${errMsg(e)}`); // never blocks the park below
    }
    // a Ship hold (origin `ship`) never parks: the card stays Ready with its hold, Ship tries again later and Retry tries now
    if (origin === 'ship') {
      if (effectiveRecovery(this.c.cfg())) await this.shipSecretFix(key); // Slice B item 12: the engine's own exclusion, next Ship pass
      return;
    }
    // Complete auto: no stop waits for a person. The card waits on the Recovery ladder instead (the class comes from codes, never from text).
    // the resolver's hourly cap is a gate in front of the stop's own code, never a replacement for it (code review A1-1)
    if (effectiveRecovery(this.c.cfg())) return this.toLadder(key, reasonRaw, origin, Rec.codeFor(ladder, cause), hourlyCap);
    const now = this.c.clock.now();
    const secrets = this.c.secretsFor(this.run(key));
    const reason = redact(reasonRaw, secrets); // agent/gate text can carry secrets into the UI, notifications and the board (H3)
    const comment0 = commentRaw === undefined ? undefined : redact(commentRaw, secrets);
    const comment = analysis ? `${comment0 ?? reason}\n\n**Resolver analysis:** ${truncate(redact(analysis, secrets), 600)}` : comment0;
    const body = `🤖 **Conductor needs you**\n\n${comment ?? reason}\n\n_To retry: move this card back to **To do** (or use Retry in the dashboard). Anything you add as a comment is included in the next attempt._`;
    const run = this.patch(key, (r) => {
      r.status = 'needs_human';
      r.needsHuman = { reason: truncate(reason, 600), origin, at: now, code: Rec.codeFor(ladder, cause) };
      r.next = 'none';
      r.history.push({ ts: now, text: `Needs you: ${truncate(reason, 200)}` });
      // K1: the status change and its board effects are ONE write — a crash can never leave "needs you" without its explanation
      Effects.enqueue(r, 'state', { kind: 'state', payload: { stage: 'needs_human' } }, secrets);
      Effects.enqueue(r, `needs:${now}`, { kind: 'comment', payload: { body } }, secrets);
    });
    this.c.emit(key, { agent: 'conductor', stage: run.stage ?? 'engine', kind: 'error', text: `Needs human: ${reason}` });
    await this.c.effects.flush(key);
    this.c.notify(`${key} needs you`, truncate(reason, 160));
  }

  /**
   * Complete auto: an agent-quality stop (switch class) first tries R-switch; anything else, or a switch with no candidate, waits on the ladder.
   * The hourly-cap gate blocks a switch too (the stop waits behind the gate with its own code).
   */
  private async toLadder(key: string, reasonRaw: string, origin: NextStep, code: RecoveryCode, hourlyCap: boolean): Promise<void> {
    if (Rec.classOf(code) === 'cancel') return this.cancelQuietly(key);
    if (!hourlyCap && Rec.classOf(code) === 'switch' && (await this.trySwitch(key, origin, code))) return;
    // a switch with no candidate, and every fresh-class stop, waits for R-fresh (its cooldown); the engine performs the fresh start
    return this.enterRecovery(key, reasonRaw, origin, code, undefined, hourlyCap ? 'resolver_cap' : undefined);
  }

  /** S1 (Complete auto): the card was deleted — the run stops quietly (no card, comment or notification), and nothing is pushed for it. */
  private cancelQuietly(key: string): void {
    this.patch(key, (r) => {
      r.status = 'aborted';
      r.next = 'none';
      r.pauseKind = undefined;
      r.pausedUntil = undefined;
      r.pauseReason = undefined;
      r.history.push({ ts: this.c.clock.now(), text: 'The card was removed from the board — stopped' });
    });
  }


  /**
   * The route states a run's stage uses for `role`: the R-switch states (avoided tools out, nothing below the highest tier already tried) when
   * a route over them exists, else the plain states. Banned tools are excluded by `route()` itself (every write-capable role).
   */
  private statesFor(run: Run, role: Role): States {
    const plain = this.c.routeStates(role);
    const sw = Rec.switchStates(plain, run.recovery?.avoid, role);
    if (!sw) return plain;
    const rt = route({ role, complexity: run.complexity, roles: this.c.cfg().roles, states: sw, now: this.c.clock.now(), label: providerLabel, rule: this.c.limitRule(), banned: this.c.bannedFor(run.repo) });
    return rt.ok || rt.kind === 'paused' ? sw : plain;
  }

  /**
   * R-switch (N6 / B2): move this stage off the tool that just failed, to a candidate `route()` returns for the role over the switch states
   * (build-verified, eligible, same isolation tier or higher, never banned). Builds switch only at an attempt boundary, never while a
   * hook-rejected build folder is being reused, and only after a backup of that folder; the next attempt then runs the full `runBuild` path.
   * Returns false (⇒ the ladder's wait) when there is no such candidate. Engine facts only: the tool is the one the run recorded.
   */
  private async trySwitch(key: string, origin: NextStep, code: RecoveryCode): Promise<boolean> {
    const run = this.run(key);
    if (!Rec.resumable(origin) || (run.status !== 'running' && run.status !== 'queued')) return false;
    const role = Rec.roleOf(run, origin);
    const failed = run.account?.provider;
    if (!role || !failed) return false;
    if (origin === 'build' && run.commitNote) return false; // C11: never switch while a build folder is reused
    const plain = this.c.routeStates(role);
    const tier = plain[failed]?.tier;
    if (!tier) return false;
    const entry: Rec.AvoidEntry = { role, id: failed, tier };
    const sw = Rec.switchStates(plain, [...(run.recovery?.avoid ?? []), entry], role)!;
    const rt = route({ role, complexity: run.complexity, roles: this.c.cfg().roles, states: sw, now: this.c.clock.now(), label: providerLabel, rule: this.c.limitRule(), banned: this.c.bannedFor(run.repo) });
    if (!rt.ok) return false;
    const to = rt.candidates[0]!.id;
    if (origin === 'build') {
      // a backup of the attempt first (fail closed: no backup ⇒ no switch)
      const repo = this.repo(run);
      const wt = this.buildPath(run, repo, 'build');
      if (existsSync(wt)) {
        try {
          await W.backupRefs(wt, run.key, run.rev);
        } catch (e) {
          log.warn(`${key}: no switch, the attempt could not be backed up: ${errMsg(e)}`);
          return false;
        }
      }
    }
    const now = this.c.clock.now();
    const text = `R-switch: ${providerLabel(failed)} could not finish this step (${code}); ${providerLabel(to)} takes it over.`;
    const secrets = this.c.secretsFor(run);
    this.patch(key, (r) => {
      r.recovery = Rec.stepped(r.recovery, { code, origin, now, text, avoid: entry, redact: (t) => redact(t, secrets) });
      r.next = origin;
      r.buildFails = 0;
      r.history.push({ ts: now, text });
    });
    this.note(key, origin as StageName, text);
    return true;
  }

  /**
   * D5 (user decision, Reviewer R1–R3, Security R3): a typed tamper from the envelope. Every tamper counts toward the per-repo, per-TOOL ban
   * (engine-owned state). The attempt is discarded: its folder is backed up and moved aside, never deleted and never a builder folder again.
   * Per settings: the card parks as before. Complete auto: the git settings must be confirmed restored, else the card waits with no agent;
   * then the build starts again in a NEW folder, on another build-eligible tool when one exists (avoid), or on the same tool once more (it is
   * not banned yet). A second tamper bans the tool in that repository; with no tool left the build route is empty and the card waits.
   */
  async onTamper(key: string, o: { provider: ProviderId; code: TamperCode; reason: string; metaRestored?: boolean; metaBefore?: MetaFingerprint; buildWt: string }): Promise<void> {
    const run0 = this.run(key);
    const repo = this.repo(run0);
    const label = providerLabel(o.provider);
    // 1. count it. A failed write never loses it: the store keeps it in memory, bans the tool in memory, and writes it later (Security A2-2)
    const unconfirmed = o.metaRestored !== true;
    // Security A2-4: a marker on the run record FIRST, so a tamper record or quarantine that never reaches the ban file is re-applied at the
    // next engine start (idempotent by this id); it is cleared once both are on disk
    const tid = `${key}:${run0.rev}:${o.code}:${randomUUID()}`; // unique per tamper (a fake clock must never merge two)
    this.patch(key, (r) => void (r.pendingSafety = { id: tid, repo: run0.repo, provider: o.provider, code: o.code, at: this.c.clock.now(), ...(unconfirmed && o.metaBefore ? { fingerprint: o.metaBefore } : {}) }));
    let counted: { tampers: number; banned: boolean; newlyBanned: boolean; persisted: boolean };
    try {
      counted = this.c.recordTamper(run0.repo, o.provider, o.code, tid);
    } catch (e) {
      log.error(`${key}: the tamper could not be recorded: ${errMsg(e)}`);
      counted = { tampers: 0, banned: true, newlyBanned: false, persisted: false };
    }
    // 2. not confirmed restored: the whole repository is held (no agent job, no push) until its git settings match the pre-run fingerprint
    //    again. The restore is never re-run automatically (Security A2-1; Lead ruling).
    let quarantineSaved = true;
    if (unconfirmed && o.metaBefore) quarantineSaved = this.c.quarantineRepo(run0.repo, { key, provider: o.provider, code: o.code, fingerprint: o.metaBefore });
    if (counted.persisted && quarantineSaved) this.patch(key, (r) => void (r.pendingSafety = undefined));
    // 3. discard the attempt: back up, then move the folder aside. Never deleted. A folder that cannot be moved stays where it is, is never a
    //    builder folder again, and the next attempt uses a new build-<n> folder. Only a failed backup blocks, and only as a wait.
    const present = existsSync(o.buildWt);
    let backedUp = true;
    if (present) {
      try {
        await W.backupRefs(o.buildWt, run0.key, run0.rev);
      } catch (e) {
        backedUp = false;
        log.warn(`${key}: backup of the tampered attempt failed: ${errMsg(e)} (the folder is kept as it is)`);
      }
    }
    let aside: string | null = null;
    if (present && backedUp) {
      try {
        aside = await W.moveDetachedAside(repo.path, o.buildWt);
      } catch (e) {
        log.warn(`${key}: could not move the tampered folder aside: ${errMsg(e)} (it is kept where it is; the next attempt uses a new folder)`);
      }
    }
    const keep = present && !aside;
    const now = this.c.clock.now();
    const banLine = counted.banned ? `${label} is now banned from writing code in ${run0.repo}; only a person can lift that.` : `Tamper ${counted.tampers} of ${BAN_AFTER} for ${label} in ${run0.repo}.`;
    const text = `Tamper (${o.code}) by ${label}: this attempt was discarded${aside ? ' and its folder kept aside' : keep ? ' and its folder kept where it is' : ''}. ${banLine}${unconfirmed ? ` The git settings could not be confirmed restored, so ${run0.repo} is quarantined: no agent runs and nothing is pushed there until they match their earlier state.` : ''}`;
    this.patch(key, (r) => {
      r.history.push({ ts: now, text });
      if (keep) r.keptBuildFolders = [...new Set([...(r.keptBuildFolders ?? []), o.buildWt])].slice(-50);
      if (!backedUp) r.tamperBackupPending = o.buildWt;
    });
    this.note(key, 'build', text);
    if (!effectiveRecovery(this.c.cfg())) {
      // Per settings parks as before; the text names the ban and how to lift it (Reviewer A2-3)
      const lift = counted.banned ? `\n\n${label} is now banned from writing code in the repository "${run0.repo}" after tampering twice. Only a person can lift it: POST /api/tool-bans/lift with {"repo": "${run0.repo}", "provider": "${o.provider}"} (see docs/API.md).` : '';
      const quarantined = unconfirmed ? `\n\nConductor could not confirm the git settings and hooks are back as before, so "${run0.repo}" is quarantined: no agent runs and nothing is pushed there until they match their earlier state.` : '';
      return this.toNeedsHuman(key, `${o.reason}${lift}${quarantined}`, 'build');
    }
    const run = this.run(key);
    if (run.status !== 'running' && run.status !== 'queued') return; // stopped meanwhile (a person aborted it): the ban is recorded, nothing restarts
    const tier = this.c.routeStates('implementation')[o.provider]?.tier ?? 'unverified';
    const secrets = this.c.secretsFor(run);
    this.patch(key, (r) => {
      r.recovery = Rec.stepped(r.recovery, { code: 'tamper', origin: 'build', now, text, avoid: { role: 'build', id: o.provider, tier }, redact: (t) => redact(t, secrets) });
      r.next = 'build';
      r.buildFails = 0;
    });
    // the D5 path continues at once only when everything is settled; otherwise the card waits on cheap checks (no agent) — `tamperCleared`
    if (this.c.repoQuarantined(run0.repo) || !counted.persisted || !backedUp) return this.enterRecovery(key, o.reason, 'build', 'tamper');
  }

  /**
   * The cheap check of a `tamper` wait (no agent): a pending ban record is written, a failed backup is tried again (then the folder is moved
   * aside, or kept), and the repository is no longer quarantined (Engine.quarantineTick compares fingerprints; it never re-runs a restore).
   */
  async tamperCleared(key: string): Promise<boolean> {
    if (!this.c.flushBans()) return false;
    if (this.run(key).pendingSafety) this.patch(key, (r) => void (r.pendingSafety = undefined)); // everything is on disk now (A2-4)
    const run = this.run(key);
    const pending = run.tamperBackupPending;
    if (pending) {
      if (existsSync(pending)) {
        try {
          await W.backupRefs(pending, run.key, run.rev);
        } catch {
          return false;
        }
        let moved = false;
        try {
          await W.moveDetachedAside(this.repo(run).path, pending);
          moved = true;
        } catch {
          /* kept where it is (already listed in keptBuildFolders) */
        }
        this.patch(key, (r) => {
          r.tamperBackupPending = undefined;
          r.history.push({ ts: this.c.clock.now(), text: `The tampered attempt is backed up now${moved ? ' and its folder kept aside' : ''}.` });
        });
      } else this.patch(key, (r) => void (r.tamperBackupPending = undefined));
    }
    return !this.c.repoQuarantined(run.repo);
  }

  /**
   * The build folder for `slot`: the usual `<key>--<slot>`, unless a tampered folder had to be kept there; then the first `<slot>-<n>` that is
   * not kept (a NEW folder; a kept one is never a builder folder again).
   */
  buildPath(run: Run, repo: RepoConfig, slot: string): string {
    const kept = new Set(run.keptBuildFolders ?? []);
    let p = W.detachedBuildPath(repo, run.key, slot, this.c.cfg().worktreeRoot);
    for (let n = 2; kept.has(p) && n < 1000; n++) p = W.detachedBuildPath(repo, run.key, `${slot}-${n}`, this.c.cfg().worktreeRoot);
    return p;
  }

  /**
   * Recovery ladder (Complete auto): the card waits (status `paused`, pauseKind `recovery`, `pausedUntil = recovery.nextAt`) instead of
   * parking. ONE write; the board lane stays Active. The engine's cheap check (`Engine.recoveryTick`) decides when it continues; nothing
   * starts an agent before that. `extra` lets a caller clear its own marker in the same write.
   */
  private enterRecovery(key: string, reasonRaw: string, origin: NextStep, code: RecoveryCode, extra?: (r: Run) => void, gate?: 'resolver_cap'): void {
    const now = this.c.clock.now();
    const secrets = this.c.secretsFor(this.run(key));
    const red = (t: string): string => redact(t, secrets);
    const run = this.patch(key, (r) => {
      extra?.(r);
      const resumeAt: NextStep = code === 'no_repo' ? 'plan' : Rec.resumable(origin) ? origin : Rec.resumable(r.next) ? r.next : 'none';
      // S24: the restart the guard holds back, as the person asked for it (a card already on the ladder counts as the stuck card it replaces)
      const onLadder = Rec.waiting(r) && r.recovery ? r.recovery.origin : undefined;
      const was = onLadder !== undefined ? 'needs_human' : r.status === 'parked' ? r.parkedFrom ?? 'running' : r.status;
      const asked = onLadder !== undefined ? onLadder : r.needsHuman?.origin;
      const rec = Rec.enter(r.recovery, { code, origin: resumeAt, reason: truncate(red(reasonRaw), 600), now, redact: red, restart: { was, ...(asked ? { origin: asked } : {}) }, ...(gate ? { gate } : {}) });
      r.recovery = rec;
      r.status = 'paused';
      r.pauseKind = 'recovery';
      r.pausedUntil = rec.nextAt;
      r.pauseReason = truncate(rec.lastReason, 300);
      if (resumeAt !== 'none') r.next = resumeAt;
      r.needsHuman = undefined;
      r.history.push({ ts: now, text: `Self-recovering (wait, attempt ${rec.attempts}): ${rec.lastReason}` });
    });
    this.c.emit(key, { agent: 'conductor', stage: run.stage ?? 'engine', kind: 'note', text: `Self-recovering: ${run.recovery!.lastReason} Next check ${new Date(run.recovery!.nextAt).toLocaleString()}.` });
  }

  /**
   * Complete auto was switched off while the card waited on the ladder: it parks as `needs_human` with its last reason (today's Per settings
   * behaviour). Goes through toNeedsHuman, so the park write stays behind its `effectiveRecovery` (Complete auto) check.
   */
  async parkFromRecovery(key: string): Promise<void> {
    const r0 = this.run(key);
    if (!Rec.waiting(r0) || !r0.recovery) return;
    const rec = r0.recovery;
    this.patch(key, (r) => {
      r.status = 'queued'; // transient, same tick: the park below follows at once (the scheduler runs after this poll)
      r.pauseKind = undefined;
      r.pausedUntil = undefined;
      r.pauseReason = undefined;
    });
    await this.toNeedsHuman(key, rec.reason || rec.lastReason, rec.origin);
  }

  /**
   * C7: Per settings → Complete auto. A `needs_human` card made by this engine goes back on the Recovery ladder at its own code (a person's
   * park, status `parked`, is never touched; an imported v1 card is not engine-made and keeps waiting for a person).
   */
  reenterLadder(key: string): boolean {
    const r0 = this.run(key);
    if (r0.status !== 'needs_human' || !r0.needsHuman || (r0.legacy && 'v1Key' in r0.legacy) || !effectiveRecovery(this.c.cfg())) return false;
    const nh = r0.needsHuman;
    const code = Rec.codeFor(nh.code as RecoveryCode | undefined, undefined);
    this.patch(key, (r) => void r.history.push({ ts: this.c.clock.now(), text: 'Complete auto is on: this card goes back on the Recovery ladder' }));
    if (Rec.classOf(code) === 'cancel') {
      this.cancelQuietly(key);
      return true;
    }
    this.enterRecovery(key, nh.reason, nh.origin, code);
    return true;
  }

  /** Resolver calls across all cards in the last hour (the cheap check of a `resolver_cap` wait). */
  resolverHourly(now: number): number {
    return this.resolverHost().hourly.count(now);
  }

  /**
   * Slice B item 12 (N10, B5): the push scan found a value in commits already on the person's branch, and the resolver did not clear it.
   * The next Ship pass removes it from what is pushed (engine code) and pushes the cleaned copy ONLY to the conductor/ fallback. The card
   * says, once and without the value, that the person's local history keeps it and the credential must be rotated.
   */
  private async shipSecretFix(key: string): Promise<void> {
    const run = this.run(key);
    if (run.status !== 'ready' || run.pushedAt || run.shipHold?.kind !== 'scan_findings' || run.shipSecretFix) return;
    const secrets = this.c.secretsFor(run);
    const text = 'A secret-looking value is in commits already on your local branch. Conductor pushes a cleaned copy (without it) only to a conductor/ branch. Your local branch and its history still contain the value: rotate that credential, and do not push or merge that branch by hand. Only the pushed history is clean.';
    this.patch(key, (r) => {
      r.shipSecretFix = true;
      r.shipHold = undefined; // Ship tries again now, with the exclusion
      r.history.push({ ts: this.c.clock.now(), text });
      Effects.enqueue(r, 'ship-secret-fix', { kind: 'comment', payload: { body: `🤖 **Secret kept out of the push** — ${text}` } }, secrets);
    });
    await this.c.effects.flush(key).catch(() => undefined);
    this.c.tickSoon();
  }

  /**
   * After the resolver left files out of the push (a Ship scan hold): the pushed commits no longer carry them, but the person's local branch
   * still does. One board comment and one history line, written in code from the paths and short commit ids only, redacted.
   */
  private async noteLeftOutOfPush(key: string, paths: string[]): Promise<void> {
    const run = this.run(key);
    const repoPath = this.c.cfg().repos.find((x) => x.name === run.repo)?.path;
    let shas: string[] = [];
    if (repoPath && paths.length && /^[0-9a-f]{40}$/.test(run.baseSha) && run.commitSha && /^[0-9a-f]{40}$/.test(run.commitSha)) {
      const out = await gitOk(repoPath, ['--literal-pathspecs', 'log', '--no-color', '--format=%h', `${run.baseSha}..${run.commitSha}`, '--', ...paths]).catch(() => '');
      shas = out.split('\n').map((x) => x.trim()).filter((x) => /^[0-9a-f]{4,40}$/.test(x)).slice(0, 10);
    }
    const secrets = this.c.secretsFor(run);
    const files = redact(paths.slice(0, 6).join(', '), secrets);
    const where = shas.length ? `commit(s) ${shas.join(', ')}` : 'its commits';
    const text = `Complete auto left ${files} out of the push. Your local branch still has them in ${where}. Do not push or merge that branch by hand until you have removed them.`;
    this.patch(key, (r) => {
      r.history.push({ ts: this.c.clock.now(), text });
      Effects.enqueue(r, `ship-exclude:${r.resolverUsed ?? 0}`, { kind: 'comment', payload: { body: `🤖 **Left out of the push** — ${text}` } }, secrets);
    });
    await this.c.effects.flush(key).catch(() => undefined);
  }

  /** Resolver calls across all cards in the last hour (in memory). */
  private resolverHits: number[] = [];

  /** The narrow view of the stage runner the resolver gets: no config writers, lanes, identity or push. */
  private resolverHost(): ResolverHost {
    const hits = this.resolverHits;
    return {
      cfg: () => this.c.cfg(),
      run: (k) => this.run(k),
      patch: (k, fn) => this.patch(k, fn),
      now: () => this.c.clock.now(),
      secrets: (r) => this.c.secretsFor(r),
      scanEntries: (r) => this.c.scanEntriesFor(r),
      repoPath: (r) => this.c.cfg().repos.find((x) => x.name === r.repo)?.path ?? null,
      readArtifact: (k, name, fallback) => this.c.store.readArtifact(k, name, fallback),
      call: async (k, prompt, o) => {
        const run = this.run(k);
        const called = await this.callReadOnly(k, 'plan', prompt, RESOLVER_SCHEMA, run.worktree, (j) => validateSchema(RESOLVER_SCHEMA, j), { role: 'planning', label: 'resolver', defer: true, runLimitBypass: o?.atRunLimit === true });
        if (called.kind === 'ok') return { kind: 'ok', json: called.json };
        const hold = called.hold;
        if (!hold) return { kind: 'handled' }; // aborted
        if (hold.type === 'human') return { kind: 'failed', reason: hold.reason };
        // a Ready card (a Ship hold) is never moved to paused: it keeps its hold, and the account's pause is already recorded
        if (this.run(k).status === 'ready') return { kind: 'failed', reason: hold.type === 'offline' ? 'no network' : 'a usage limit' };
        await this.applyHold(k, hold); // a usage limit or a lost network is a real pause, not a stuck card
        return { kind: 'handled' };
      },
      enginePaused: () => this.c.enginePaused?.() ?? false,
      hourly: {
        count: (now) => {
          while (hits.length && now - hits[0]! >= 3_600_000) hits.shift();
          return hits.length;
        },
        record: (now) => void hits.push(now),
      },
      pauseAccount: (ref, until, reason) => this.c.providerPause({ provider: ref.provider as ProviderId, id: ref.id }, until, reason),
      runsLimit: (r) => this.runsLimit(r),
      aborted: (k) => this.c.signal(k).aborted,
      note: (k, text) => this.note(k, 'engine', text),
    };
  }

  /**
   * Crash recovery (`Engine.recover`): a run found with the resolver marker set was stopped mid-resolution. The counters are already spent
   * (never refunded), so the resolver does NOT run again for that event. A Ship-hold resolve (origin `ship`): the marker is cleared and the
   * card stays Ready with its hold. Otherwise, once per run, the STOPPED stage is re-queued in the same synchronous write that clears the
   * marker (a repeat stop goes through toNeedsHuman again and the normal caps decide); a second crash parks the run as stuck.
   */
  async parkAfterResolverCrash(key: string): Promise<void> {
    const r0 = this.c.store.get(key);
    const marker = r0?.resolverActive;
    if (!r0 || !marker) return;
    const now = this.c.clock.now();
    if (marker.origin === 'ship') {
      this.patch(key, (r) => {
        r.resolverActive = undefined;
        r.history.push({ ts: now, text: 'Conductor stopped while the Stuck resolver looked at the push hold; the card stays done with its hold' });
      });
      return;
    }
    const stage = marker.origin;
    if ((r0.resolverCrashRequeues ?? 0) < 1 && (stage === 'plan' || stage === 'plan_review' || stage === 'build' || stage === 'verify')) {
      this.patch(key, (r) => {
        r.resolverActive = undefined;
        r.resolverCrashRequeues = (r.resolverCrashRequeues ?? 0) + 1;
        r.status = 'queued';
        r.next = stage;
        r.history.push({ ts: now, text: `Conductor stopped while the Stuck resolver was working; running ${stage} again once` });
      });
      return;
    }
    const reason = 'Conductor stopped while the Stuck resolver was working on this card. The resolver does not run twice for the same stop, so it needs a person.';
    if (effectiveRecovery(this.c.cfg())) {
      // S28 in Complete auto: the ladder, never a park; the marker is cleared in the same write
      this.enterRecovery(key, reason, marker.origin, 'resolver_crash', (r) => void (r.resolverActive = undefined));
      return;
    }
    const secrets = this.c.secretsFor(r0);
    const body = `🤖 **Conductor needs you**\n\n${reason}\n\n_To retry: move this card back to **To do** (or use Retry in the dashboard). Anything you add as a comment is included in the next attempt._`;
    this.patch(key, (r) => {
      r.resolverActive = undefined;
      r.status = 'needs_human';
      r.needsHuman = { reason, origin: marker.origin, at: now };
      r.next = 'none';
      r.history.push({ ts: now, text: `Needs you: ${reason}` });
      Effects.enqueue(r, 'state', { kind: 'state', payload: { stage: 'needs_human' } }, secrets);
      Effects.enqueue(r, `needs:${now}`, { kind: 'comment', payload: { body } }, secrets);
    });
    await this.c.effects.flush(key).catch(() => undefined);
    this.c.notify(`${key} needs you`, truncate(reason, 160));
  }

  /**
   * Complete auto, once per run: a credential shape that appears only in tests or fixtures is rewritten in place instead of
   * stopping. The scan still ran; a second failure, a secret file name, or the same shape outside tests still needs a person.
   * Returns true when the run stays on `build`.
   */
  private scheduleFixtureRewrite(key: string, reason: string, commitSha?: string): boolean {
    const rw = effectiveFixtureRewrite(this.c.cfg(), this.run(key).secretFixtureRewrites, reason);
    if (!rw) return false;
    this.patch(key, (r) => {
      r.secretFixtureRewrites = rw.nextUsed;
      r.fixtureRewriteNote = rw.note;
      if (commitSha) r.commitSha = commitSha;
      r.next = 'build';
      r.history.push({ ts: this.c.clock.now(), text: `Complete auto: rewriting credential-shaped text in ${rw.paths.join(', ')} (local worktree only; nothing is pushed)` });
    });
    this.note(key, 'build', `Complete auto is rewriting credential-shaped text in ${rw.paths.join(', ')}. The change stays on this machine; nothing is pushed.`);
    return true;
  }

  /** A candidate hit a usage limit but the chain moved on: remember the pause (on THAT account) so later stages skip it until it resets. */
  recordLimitPause(limit: LimitInfo): void {
    // the account comes from the candidate the CALLER ran, never from provider output (§2.3); a missing one is a programming error
    if (!limit.account) throw new Error('usage-limit pause without an account');
    const now = this.c.clock.now();
    const until = limit.resetsAt && limit.resetsAt > now ? limit.resetsAt : now + 15 * 60_000;
    this.c.providerPause({ provider: limit.provider, id: limit.account }, until, limit.message);
  }

  /** "Claude" with one sign-in; "Claude · Work" with several (labels only). */
  private who(ref: AccountRef): string {
    return this.c.agents.accountLabel(ref.provider, ref.id);
  }

  /**
   * M8-3 `onLimitHit` (was pauseForLimit): record the ACCOUNT's pause, re-route the role under `effectiveLimitRule`; a candidate the rule
   * allows ⇒ the stage starts again at once on it (same `next`, `moved.restarted`); none ⇒ pause until the route's earliest reset — with a
   * known reset time we wait for it, with an unknown one we back off 15 m → 6 h. One board comment and one notification per limit
   * *episode*; only episodes that END IN A PAUSE count toward the cap (B3b); rejected attempts never count toward the run budget.
   */
  async onLimitHit(key: string, limit: LimitInfo, role?: Role): Promise<void> {
    if (!limit.account) throw new Error('usage-limit pause without an account');
    const now = this.c.clock.now();
    const before = this.run(key);
    const ref: AccountRef = { provider: limit.provider, id: limit.account };
    const who = this.who(ref);
    const streak = (before.limitStreak ?? 0) + 1;
    const episode = streak === 1 ? (before.limitEpisode ?? 0) + 1 : before.limitEpisode ?? 1;
    const known = !!limit.resetsAt && limit.resetsAt > now;
    const backoffMin = Math.min(360, 15 * 2 ** (streak - 1));
    const until = known ? limit.resetsAt! : now + backoffMin * 60_000;
    this.c.providerPause(ref, until, limit.message);
    const cfg = this.c.cfg();
    const rt = role ? route({ role, complexity: before.complexity, roles: cfg.roles, states: this.statesFor(before, role), now, label: providerLabel, rule: this.c.limitRule(), banned: this.c.bannedFor(before.repo) }) : null;
    const next = rt?.ok ? rt.candidates[0]! : null;
    if (next && next.crossOnLimit) {
      // restart at once on the next account / chain tool the rule allows (the attempt was refunded by the caller)
      const nextWho = this.who({ provider: next.id, id: next.account });
      const kind = next.id === ref.provider ? 'account' : 'tool';
      const note = `${who} reached its usage limit — this step starts again on ${nextWho}.`;
      this.patch(key, (r) => {
        r.status = 'queued';
        r.limitStreak = streak;
        r.limitEpisode = episode;
        r.moved = { kind, restarted: true, note, at: now, reason: 'limit' };
        r.history.push({ ts: now, text: note });
      });
      this.c.emit(key, { agent: 'conductor', stage: this.run(key).stage ?? 'engine', kind: 'note', text: note });
      if (streak === 1) {
        const tier = kind === 'tool' ? this.tierSentence(next.id) : '';
        await this.c.effects.comment(key, `limit:ep${episode}`, `🤖 **${who} reached its usage limit; this step continued on ${nextWho}.**${tier} Nothing is lost.`);
        this.c.notify('Usage limit reached', `${who} — continuing on ${nextWho}`);
      }
      this.c.tickSoon();
      return;
    }
    const pauseUntil = rt && !rt.ok && rt.kind === 'paused' ? rt.pauseUntil : until;
    // B3b: an episode that ends in a pause is counted once; more than 6 of them ⇒ a human looks (a provider faking limits cannot stall forever)
    const pauses = (before.limitPauses ?? 0) + (before.limitPausedEpisode === episode ? 0 : 1);
    if (pauses > 6) {
      return this.toNeedsHuman(key, `This task has hit a usage limit ${pauses - 1} separate times. Check your ${who} plan limits, then move it to To do to retry.`, before.next, undefined, undefined, 'limit_cap');
    }
    this.patch(key, (r) => {
      r.status = 'paused';
      r.pausedUntil = pauseUntil;
      r.pauseReason = truncate(limit.message, 300);
      r.pauseKind = 'limit';
      r.limitStreak = streak;
      r.limitEpisode = episode;
      r.limitPauses = pauses;
      r.limitPausedEpisode = episode;
      if (streak === 1) r.history.push({ ts: now, text: `Paused: ${limit.provider} usage limit — resuming automatically` });
    });
    this.c.emit(key, { agent: limit.provider, stage: this.run(key).stage ?? 'engine', kind: 'error', text: `Usage limit reached — paused until ${new Date(pauseUntil).toLocaleString()}` });
    if (streak === 1) {
      const knownAt = pauseUntil > now && (known || pauseUntil !== until);
      await this.c.effects.comment(
        key,
        `limit:ep${episode}`,
        `🤖 **Paused — ${who} usage limit reached.** Conductor will resume automatically${knownAt ? ` after ${new Date(pauseUntil).toLocaleString()}` : ' (it retries with growing gaps until the limit lifts)'}. Nothing is lost.`,
      );
      this.c.notify('Usage limit reached', `${limit.provider} — Conductor resumes automatically`);
    }
  }

  /** The isolation-tier sentence of the fallback comment (kept when a limit episode comment replaces it). */
  private tierSentence(id: ProviderId): string {
    const tier = this.c.routeStates()[id]?.tier;
    return tier === 'partial' ? " It ran in ask mode, which has weaker isolation than Claude's fail-closed tool lock-down." : tier === 'unverified' ? ' Its isolation has not been verified on this machine.' : '';
  }

  /**
   * A CLI that is offline usually HANGS rather than printing a network error: a timeout or generic failure while the probe says "offline"
   * is a network failure (plan §2b-3a). Only the probe's verdict counts — never the CLI's or the model's words.
   */
  async looksOffline(res: AgentResult): Promise<boolean> {
    if (res.ok || !(res.errorKind === 'timeout_idle' || res.errorKind === 'timeout_hard' || res.errorKind === 'agent')) return false;
    return (await this.c.networkState()) === 'offline';
  }

  /**
   * The network is unreachable: pause (never fail), refund the attempt (done by the caller), back off 30 s → 5 min, and resume by itself when
   * the engine's probe says the network is back. One comment and one notification per episode; a cumulative 24 h ceiling and an episode cap
   * keep a CLI that keeps reporting network errors from pausing and resuming forever.
   */
  async pauseForOffline(key: string, message: string): Promise<void> {
    const now = this.c.clock.now();
    const before = this.run(key);
    const o = before.offline ?? { episodes: 0, streak: 0, totalMs: 0 };
    const streak = o.streak + 1;
    const episodes = streak === 1 ? o.episodes + 1 : o.episodes;
    if (episodes > OFFLINE_EPISODE_CAP || o.totalMs >= OFFLINE_RUN_CEILING_MS) {
      return this.toNeedsHuman(key, `This task could not reach the network ${episodes > OFFLINE_EPISODE_CAP ? 'repeatedly' : 'for 24 hours in total'}. Check your connection, then move it to To do to retry.`, before.next, undefined, undefined, 'offline_cap');
    }
    const wait = backoffFor(streak);
    this.patch(key, (r) => {
      r.status = 'paused';
      r.pausedUntil = now + wait;
      r.pauseReason = 'offline';
      r.pauseKind = 'offline';
      r.offline = { episodes, streak, totalMs: o.totalMs + wait, pausedAt: now };
      if (streak === 1) r.history.push({ ts: now, text: 'Paused: no network — resuming automatically when it is back' });
    });
    this.c.emit(key, { agent: 'conductor', stage: this.run(key).stage ?? 'engine', kind: 'error', text: `No network — ${truncate(redact(message, this.c.secretsFor(this.run(key))), 200)}` });
    if (streak === 1) {
      await this.c.effects.comment(key, `offline:ep${episodes}`, '🤖 **Paused — no network.** Conductor resumes automatically when the connection is back. Board, notes, history, project context and gates keep working offline.');
      this.c.notify('Offline', `${key} is waiting for the network`);
    }
  }

  private recordSession(key: string, rec: Omit<SessionRec, 'status'> & { status?: SessionRec['status'] }): void {
    this.patch(key, (r) => {
      if (!r.sessions.some((s) => s.id === rec.id)) r.sessions.push({ status: 'running', ...rec });
    });
  }
  private finishSession(key: string, res: AgentResult): void {
    if (!res.sessionId) return;
    const status: SessionRec['status'] = res.ok ? 'ok' : res.errorKind === 'limit' ? 'limit' : res.errorKind === 'aborted' ? 'aborted' : res.errorKind?.startsWith('timeout') ? 'timeout' : 'error';
    this.patch(key, (r) => {
      const s = r.sessions.find((x) => x.id === res.sessionId);
      if (s) {
        s.status = status;
        s.endedAt = this.c.clock.now();
        s.costUsd = res.costUsd;
        s.model = res.model ?? s.model;
        s.cliVersion = res.cliVersion ?? s.cliVersion;
      }
      if (typeof res.costUsd === 'number') r.costUsd += res.costUsd;
      if (res.ok) {
        r.limitStreak = 0;
        if (r.offline) r.offline.streak = 0;
      }
    });
  }
  /**
   * A limit-rejected attempt did no work: it must not eat the per-card run budget. Nor does an attempt whose agent process never ran
   * (`notStarted`, set by the adapter for a missing binary, a spawn error or no provider: A3, a CLI that stays broken never quietly uses up
   * the card's runs). A start or sign-in failure detected from the output of a process that DID run is counted (Security A3-1).
   */
  private refundIfLimit(key: string, res: AgentResult): void {
    if (!res.ok && (res.errorKind === 'limit' || res.errorKind === 'network' || res.notStarted === true)) this.patch(key, (r) => void (r.agentRuns = Math.max(0, r.agentRuns - 1)));
  }
  private emitter(key: string, stage: StageName, loop: number, rev: number): (ev: EmitEvent) => void {
    return (ev) => {
      this.c.emit(key, ev);
      if (ev.sessionId && ev.agent !== 'conductor') {
        this.recordSession(key, { id: ev.sessionId, agent: ev.agent, stage, loop, rev, startedAt: this.c.clock.now() });
      }
    };
  }

  /**
   * Every stage start re-checks that the card is still the one the human approved: the plan and its acceptance criteria were
   * written against the description text and the builder reads a snapshot, so a description edit halts the run at the next
   * stage boundary (restart re-plans).
   */
  private integrity(run: Run): { item: WorkItem | null; problem: string | null } {
    const item = this.c.board.item(run.itemId) ?? null;
    if (!item) return { item: null, problem: 'The card for this run no longer exists on the board.' };
    if (sha1(item.description ?? '') !== run.descHash) {
      return { item, problem: 'The card description changed after Conductor started it. Move the card back to To do to re-plan with the new text.' };
    }
    return { item, problem: null };
  }

  /**
   * Complete auto, once per run: the card description changed BEFORE anything was built (no commit, no task graph). The run takes the new
   * text and plans again from scratch: approval is decided again (the old approval is cleared), no budget is reset, and the person's restart
   * path is not used. A deleted card, anything already built, or a second change still holds. Returns true when the run re-plans.
   */
  private integrityReplan(key: string, item: WorkItem | null): boolean {
    const run = this.run(key);
    if (!item || run.commitSha || run.graph || !effectiveHeal(this.c.cfg(), 'integrity_replan', run.integrityReplans)) return false;
    this.patch(key, (r) => {
      r.integrityReplans = (r.integrityReplans ?? 0) + 1;
      r.title = item.title;
      r.description = item.description ?? '';
      r.descHash = sha1(item.description ?? '');
      if (TAINTED_ACTORS.includes(item.createdBy)) r.untrusted = true; // re-derived from the card; never cleared here
      r.rev += 1;
      r.next = 'plan';
      r.loop = 1;
      r.planApproved = false;
      r.approvedBy = undefined;
      r.approvedBulk = undefined;
      r.planReviewDone = false;
      r.planReviewRounds = 0;
      r.holdReasons = undefined;
      r.risks = undefined;
      r.forcedHold = undefined;
      r.verdict = null;
      r.feedback = undefined;
      r.history.push({ ts: this.c.clock.now(), text: `Complete auto: the card description changed before anything was built; planning again with the new text (rev ${r.rev})` });
    });
    this.note(key, 'plan', 'The card description changed before anything was built. Complete auto is planning again with the new text, once.');
    return true;
  }

  /**
   * One read-only agent call with validation, one corrective retry, hang/max-turn retry, limit pausing and
   * the per-card agent-run cap. Returns {kind:'stop'} after it has already moved the run to paused/needs_human/aborted.
   */
  private async callReadOnly(
    key: string,
    stage: ReadOnlyStage,
    prompt: string,
    schema: Schema,
    cwd: string,
    validate: (json: unknown) => string[],
    opts: { role?: Role; label?: string; defer?: boolean; /** The resolver's own call for an explicit `run_limit` stop: bounded by RESOLVER_MAX_AGENT_RUNS instead of the card cap. */ runLimitBypass?: boolean } = {},
  ): Promise<Called> {
    const stop = async (hold?: Hold): Promise<Called> => {
      if (opts.defer) return { kind: 'stop', hold };
      await this.applyHold(key, hold);
      return { kind: 'stop' };
    };
    let corrective = '';
    let retried = false;
    let turnsFactor = 1;
    const startRuns = this.run(key).agentRuns;
    const cap = (run: Run): number => (opts.runLimitBypass ? Math.max(this.runsLimit(run), startRuns + Math.max(0, RESOLVER_MAX_AGENT_RUNS - (run.resolverRuns ?? 0))) : this.runsLimit(run));
    for (let attempt = 0; attempt < 4; attempt++) {
      const run = this.run(key);
      if (this.c.signal(key).aborted) return stop();
      if (run.agentRuns >= cap(run)) {
        return stop({ type: 'human', reason: `This card has used its limit of ${this.runsLimit(run)} agent runs. Review the work so far, then move it back to To do to continue.`, origin: run.next, cause: 'run_limit' });
      }
      this.patch(key, (r) => {
        r.agentRuns += 1;
      });
      const cfg = this.c.cfg();
      await this.c.freshHealth();
      const role: Role = opts.role ?? (stage === 'plan' ? 'planning' : stage === 'plan_review' ? 'review' : 'verification');
      const res = await this.c.agents.readOnly({
        role,
        complexity: run.complexity,
        states: this.statesFor(run, role),
        rule: this.c.limitRule(),
        onCandidate: (ref) => this.c.noteCandidate(key, ref),
        onLimit: (info) => this.recordLimitPause(info),
        stage,
        cwd,
        prompt: prompt + corrective,
        schema,
        name: `conductor ${key} ${stage}`,
        onEvent: this.emitter(key, stage, run.loop, run.rev),
        signal: this.c.signal(key),
        secrets: this.c.secretsFor(run),
        maxTurnsFactor: turnsFactor,
      });
      if (await this.looksOffline(res)) res.errorKind = 'network';
      const merged = await this.limitEpisodeFromHops(key, stage, res);
      this.finishSession(key, res);
      this.refundIfLimit(key, res);
      if (res.fellBack && res.from && res.from !== res.agent && !merged) {
        // a visible, durable trace on the card when a read-only step ran on a different (possibly weaker-isolation) provider than configured
        await this.c.effects.comment(key, `fallback:${stage}:${run.loop}:${res.agent}`, `🤖 **${providerLabel(res.agent)} did the ${stage.replace('_', ' ')} step instead of ${providerLabel(res.from)}.**${this.tierSentence(res.agent)}`);
      }
      if (res.moved) this.patch(key, (r) => void (r.moved = { kind: res.moved!.kind, restarted: false, note: truncate(res.moved!.note, 300), at: this.c.clock.now(), ...(res.moved!.reason ? { reason: res.moved!.reason } : {}) }));
      if (res.quota) this.c.recordQuota({ provider: res.agent, id: res.account ?? DEFAULT_ACCOUNT }, res.quota);
      this.writePromptAudit(key, `${opts.label ?? stage}-${run.loop}-${attempt}`, prompt + corrective);
      if (res.ok) {
        const errs = validate(res.json);
        if (!errs.length) return { kind: 'ok', json: res.json, result: res, agent: res.agent };
        if (!retried) {
          retried = true;
          corrective = `\n\n## Your previous reply was rejected\nIt did not match the required format:\n${errs.slice(0, 8).map((e) => `- ${e}`).join('\n')}\nReturn a corrected JSON object.`;
          this.note(key, stage, `Reply failed validation (${errs[0]}) — asking once more.`);
          continue;
        }
        return stop({ type: 'human', reason: `The ${res.agent} reply kept failing validation: ${errs[0]}`, origin: run.next, ladder: 'agent_reply' });
      }
      switch (res.errorKind) {
        case 'limit':
          return stop({ type: 'pause', role, limit: { ...(res.limit ?? { resetsAt: null, message: res.error ?? 'limit' }), provider: res.agent, account: res.account ?? DEFAULT_ACCOUNT } });
        case 'aborted':
          return stop();
        case 'network':
          return stop({ type: 'offline', message: res.error ?? 'network unreachable' });
        case 'auth': // not signed in: another attempt cannot help — say how to sign in (the message carries the exact command)
        case 'spawn':
          return stop({ type: 'human', reason: res.error ?? 'agent could not start', origin: run.next, ladder: 'agent_start' });
        case 'isolation': // may follow a spawn (an added account folder): never a transient wait (A2): it gets the generic R-fresh
          return stop({ type: 'human', reason: res.error ?? 'agent could not start', origin: run.next });
        case 'max_turns':
          if (!retried) {
            retried = true;
            turnsFactor = 1.5;
            this.note(key, stage, 'Hit the turn cap — retrying once with a higher cap.');
            continue;
          }
          return stop({ type: 'human', reason: 'The agent ran out of turns twice. The task may be too large — consider splitting the card.', origin: run.next, ladder: 'agent_reply' });
        case 'parse':
          if (!retried) {
            retried = true;
            corrective = '\n\n## Your previous reply was rejected\nNo JSON object could be found. Reply with ONLY the fenced ```json block.';
            continue;
          }
          return stop({ type: 'human', reason: res.error ?? 'could not parse the agent reply', origin: run.next, ladder: 'agent_reply' });
        default: // timeouts and generic agent errors: one more attempt, then a human
          if (!retried) {
            retried = true;
            this.note(key, stage, `${res.agent} failed (${truncate(res.error ?? '', 160)}) — retrying once.`);
            continue;
          }
          return stop({ type: 'human', reason: `${res.agent} failed twice: ${truncate(res.error ?? 'unknown error', 300)}`, origin: run.next, ladder: 'agent_failed' });
      }
    }
    return stop({ type: 'human', reason: 'The agent could not produce a valid reply.', origin: this.run(key).next });
  }

  /** Apply what a read-only call asked for (nothing for an abort). */
  async applyHold(key: string, hold: Hold | undefined): Promise<void> {
    if (!hold) return;
    if (hold.type === 'human') return this.toNeedsHuman(key, hold.reason, hold.origin, undefined, hold.cause, hold.ladder);
    if (hold.type === 'offline') return this.pauseForOffline(key, hold.message);
    return this.onLimitHit(key, hold.limit, hold.role);
  }

  /**
   * B3a: a read-only call that switched account/tool on a LIMIT and then produced a result opens ONE episode — one board comment (merged with
   * the fallback comment when the tool changed) and one notify. Later hops of the same episode add history lines only. A call that ENDS in a
   * limit leaves the episode to `onLimitHit` (its pause comment says what happened). Returns true when the fallback comment was merged.
   */
  private async limitEpisodeFromHops(key: string, stage: ReadOnlyStage, res: { ok: boolean; errorKind?: string; agent: ProviderId; account?: string; from?: ProviderId; fellBack?: boolean; hops?: { from: AccountRef; to: AccountRef; kind: string }[] }): Promise<boolean> {
    const hops = (res.hops ?? []).filter((h) => h.kind === 'limit');
    if (!hops.length) return false;
    const now = this.c.clock.now();
    const to: AccountRef = { provider: res.agent, id: res.account ?? DEFAULT_ACCOUNT };
    this.patch(key, (r) => {
      for (const h of hops) r.history.push({ ts: now, text: `${this.who(h.from)} reached its usage limit — continued on ${this.who(h.to)}` });
    });
    if (res.errorKind === 'limit') return false;
    const before = this.run(key);
    const opening = (before.limitStreak ?? 0) === 0;
    const episode = opening ? (before.limitEpisode ?? 0) + 1 : before.limitEpisode ?? 1;
    this.patch(key, (r) => {
      r.limitStreak = (r.limitStreak ?? 0) + hops.length;
      r.limitEpisode = episode;
    });
    const toolChanged = !!(res.fellBack && res.from && res.from !== res.agent);
    if (!opening) return toolChanged;
    const fromWho = this.who(hops[0]!.from);
    const toWho = this.who(to);
    const fallback = toolChanged ? ` ${providerLabel(res.agent)} did the ${stage.replace('_', ' ')} step instead of ${providerLabel(res.from!)}.${this.tierSentence(res.agent)}` : '';
    await this.c.effects.comment(key, `limit:ep${episode}`, `🤖 **${fromWho} reached its usage limit; this step continued on ${toWho}.**${fallback}`);
    this.c.notify('Usage limit reached', `${fromWho} — continuing on ${toWho}`);
    return toolChanged;
  }

  private writePromptAudit(key: string, name: string, text: string): void {
    try {
      this.c.store.writeText(key, `prompt-${name}.md`, redact(text, this.c.secretsFor(this.run(key))));
    } catch {
      /* audit only */
    }
  }

  // ───────────────────────── workspace ─────────────────────────
  /** Create/reuse the worktree, install deps, record the baseline gate run (once). */
  private async ensureWorkspace(key: string): Promise<boolean> {
    let run = this.run(key);
    const repo = this.repo(run);
    const cfg = this.c.cfg();
    if (run.worktree && existsSync(run.worktree)) {
      // Only the repository checkout, or a checkout this run already opened for this card.
      try {
        await W.assertOwnedWorktree(repo, run.key, run.worktree, cfg.worktreeRoot);
      } catch (e) {
        if (!effectiveRecovery(cfg)) {
          await this.toNeedsHuman(key, errMsg(e), 'plan');
          return false;
        }
        // S2 (C6, N7): the recorded folder is not Conductor's: it is never touched; the run uses the repository's current checkout again
        this.note(key, 'plan', 'The recorded worktree is not one Conductor owns, so it is left alone and the current checkout is used instead.');
        run = this.patch(key, (r) => {
          r.worktree = '';
          r.branch = '';
        });
      }
    }
    if (!run.worktree || !existsSync(run.worktree)) {
      this.note(key, 'plan', `Using the current branch of ${repo.name}…`);
      let wt: Awaited<ReturnType<typeof W.useCurrentCheckout>>;
      try {
        wt = await W.useCurrentCheckout({ repo, key: run.key });
      } catch (e) {
        if (!effectiveRecovery(cfg)) throw e;
        await this.toNeedsHuman(key, errMsg(e), 'plan', undefined, undefined, 'checkout'); // e.g. a detached checkout: R-wait (C6)
        return false;
      }
      run = this.patch(key, (r) => {
        r.worktree = wt.path;
        r.branch = wt.branch;
        r.baseSha = r.baseSha || wt.baseSha;
      });
      const anc = await W.scanAncestors(wt.path);
      if (anc.length) this.note(key, 'plan', `Heads-up: instruction files exist above the worktree and may be read by Cursor: ${anc.slice(0, 3).join(', ')}`);
    }
    // dependencies
    const lock = await W.lockfileHash(run.worktree);
    if (run.lockfileHash !== lock) {
      this.note(key, 'plan', 'Installing dependencies…');
      const inst = await W.installDeps(run.worktree, repo, { env: toolEnv(repo.envPassthrough), timeoutMs: cfg.pipeline.timeoutsMin.gate * 60_000, signal: this.c.signal(key) });
      if (!inst.ok) {
        if (this.c.signal(key).aborted) return false;
        if (effectiveRecovery(cfg) && (run.installWaits ?? 0) >= 3) {
          // S3 (C5): after three waits the run goes on without the install, with a visible note (gates may fail for that reason)
          this.note(key, 'plan', 'Installing dependencies failed three times, so Conductor continues without the install. Gates may fail for that reason.');
          this.patch(key, (r) => {
            r.lockfileHash = lock;
            r.history.push({ ts: this.c.clock.now(), text: 'Continuing without installing dependencies (it failed three times)' });
          });
        } else {
          if (effectiveRecovery(cfg)) this.patch(key, (r) => void (r.installWaits = (r.installWaits ?? 0) + 1));
          await this.toNeedsHuman(key, `Installing dependencies failed in the worktree. Fix the repo's setup command, then move the card back to To do.\n\n\`\`\`\n${truncate(inst.output.slice(-1500), 1500)}\n\`\`\``, 'plan', undefined, undefined, 'install_failed');
          return false;
        }
      } else {
        this.patch(key, (r) => {
          r.lockfileHash = lock;
          r.installWaits = undefined;
        });
      }
    }
    // baseline gates (once per run)
    if (!this.c.store.readArtifact<GateRun | null>(key, 'baseline.json', null) && repo.gates.length) {
      this.note(key, 'plan', `Running baseline quality gates (${repo.gates.map((g) => g.name).join(', ')})…`);
      const base = await this.runAllGates(key, repo, repo.gates);
      if (this.c.signal(key).aborted) return false;
      this.c.store.writeArtifact(key, 'baseline.json', base);
    }
    return true;
  }

  /** Dependencies are re-installed before gates run when the lockfile changed since the last install (a failure is a visible note, not a stop). */
  private async reinstallIfLockChanged(key: string, stage: StageName, cwd?: string): Promise<void> {
    const run = this.run(key);
    const repo = this.repo(run);
    const cfg = this.c.cfg();
    const dir = cwd ?? run.worktree;
    const lock = await W.lockfileHash(dir);
    if (run.lockfileHash && run.lockfileHash !== lock) {
      const inst = await W.installDeps(dir, repo, { env: toolEnv(repo.envPassthrough), timeoutMs: cfg.pipeline.timeoutsMin.gate * 60_000, signal: this.c.signal(key) });
      if (inst.ok) this.patch(key, (r) => void (r.lockfileHash = lock));
      else this.note(key, stage, `Re-installing dependencies failed (${truncate(inst.output.slice(-200), 200)}) — gates may fail for that reason.`);
    }
  }

  private async runAllGates(key: string, repo: RepoConfig, defs: GateDef[], cwd?: string): Promise<GateRun> {
    const run = this.run(key);
    const dir = cwd ?? run.worktree;
    const o = { cwd: dir, env: toolEnv(repo.envPassthrough), timeoutMs: this.c.cfg().pipeline.timeoutsMin.gate * 60_000, signal: this.c.signal(key), secrets: this.c.secretsFor(run) };
    const results: GateResult[] = [];
    for (const def of defs) {
      let r = await G.runGate(def, o);
      if (r.exitCode !== 0 && !this.c.signal(key).aborted) r = await G.rerunFlaky(def, o, r); // flake guard
      results.push(r);
      this.c.emit(key, { agent: 'conductor', stage: 'verify', kind: 'note', ok: r.exitCode === 0, text: `gate ${def.name}: ${r.exitCode === 0 ? 'pass' : r.timedOut ? 'timeout' : `fail (${r.failureCount ?? '?'} failure${r.failureCount === 1 ? '' : 's'})`}` });
    }
    let sha = '';
    try {
      sha = await gitOk(dir, ['rev-parse', 'HEAD']);
    } catch {
      /* ignore */
    }
    return { at: this.c.clock.now(), sha, results };
  }

  // ───────────────────────── PLAN ─────────────────────────
  async plan(key: string): Promise<void> {
    let run = this.run(key);
    this.patch(key, (r) => {
      r.stage = 'plan';
      r.stageStartedAt = this.c.clock.now();
    });
    await this.applyStage(key, 'planning');
    if (!(await this.ensureWorkspace(key))) return;
    run = this.run(key);
    const { item, problem } = this.integrity(run);
    if (problem) {
      if (this.integrityReplan(key, item)) return;
      return this.toNeedsHuman(key, problem, 'plan', undefined, undefined, item ? 'integrity' : 'card_deleted');
    }
    const repo = this.repo(run);
    const comments = item ? this.c.board.comments(item.id).filter((c) => c.author === 'user').slice(-20).map((c) => truncate(c.body, 2000)) : [];
    // keep the stored project context fresh without ever holding the run up (cheap no-op when nothing changed)
    void Promise.resolve().then(() => this.c.context.refresh(run, repo)).catch(() => undefined);
    const prompt = render(loadTemplate('plan'), {
      ...(await this.projectBlocks(key, 'readonly')),
      preamble: preamble('plan'),
      key: run.key,
      task: taskBlock({ key: run.key, title: run.title, description: run.description, comments }),
      // R-fresh (N5): the fixed engine note is plain text; anything agent-derived stays inside the fence as data
      feedback: [run.freshNote ?? '', run.feedback ? fence('plan-feedback', run.feedback, 8000) : ''].filter(Boolean).join('\n\n'),
      rev: String(run.rev),
      baseSha: run.baseSha.slice(0, 12),
      branch: run.branch,
      gates: repo.gates.length ? repo.gates.map((g) => `\`${g.cmd}\``).join(', ') : '(none detected)',
      maxItems: String(this.c.cfg().pipeline.maxItems),
      conventions: conventionsBlock(readConventions(run.worktree)),
    });
    const called = await this.callReadOnly(key, 'plan', prompt, PLAN_SCHEMA, run.worktree, (j) => {
      const errs = validateSchema(PLAN_SCHEMA, j);
      const p = j as Plan;
      if (!errs.length && p.blocked?.is && !(p.blocked.questions?.length > 0)) errs.push('$.blocked.questions: required when blocked.is is true');
      if (!errs.length && p.deliverable === 'answer' && !String(p.answer ?? '').trim()) errs.push('$.answer: required when deliverable is "answer"');
      if (!errs.length && p.deliverable !== 'answer' && !(p.filesToChange?.length > 0)) errs.push('$.deliverable: this plan changes no files — if the task is a question or analysis, set "deliverable" to "answer" and put the full answer in "answer"; otherwise list the files to change');
      if (!errs.length && p.deliverable !== 'answer' && !(p.acceptanceCriteria?.length > 0)) errs.push('$.acceptanceCriteria: needs at least 1 item for a code change');
      // Slice B (item 9): a new plan must state its Secrets line (old plan files on disk default to "none included")
      if (!errs.length && (!p.secrets || typeof p.secrets !== 'object' || typeof p.secrets.included !== 'boolean' || !Array.isArray(p.secrets.sources))) errs.push('$.secrets: required — {"included": false, "sources": [names of the environment or config entries the change reads credentials from]}; the plan shows the line "Secrets: none included; credentials are read from <names>"');
      if (!errs.length && !(p.secrets?.sources ?? []).every((n) => typeof n === 'string' && SECRET_SOURCE_RE.test(n))) errs.push('$.secrets.sources: list environment or config NAMES only (letters, digits, _ . -), never a value');
      if (!errs.length) errs.push(...validateTaskGraph(p, { maxItems: this.c.cfg().pipeline.maxItems })); // a malformed decomposition goes back to the planner once (corrective re-ask), then to a human
      return errs;
    });
    if (called.kind === 'stop') return;
    const plan = called.json as Plan;
    const secretsForRun = this.c.secretsFor(run);
    plan.summary = redact(plan.summary, secretsForRun);
    // Security B-2: a "name" the secret detector flags (e.g. a token) is hidden, never stored, shown or logged
    if (plan.secrets) plan.secrets = { included: plan.secrets.included === true, sources: plan.secrets.sources.map((n) => (scanTextHit(n, this.c.scanEntriesFor(run)) || redact(n, secretsForRun) !== n ? HIDDEN_SOURCE : n)).slice(0, 20) };
    if (plan.answer) plan.answer = redact(plan.answer, secretsForRun);
    for (const it of itemsOf(plan)) {
      // agent-derived strings of the decomposition are redacted once, here, before they reach any artifact, card or prompt
      it.title = redact(String(it.title ?? ''), secretsForRun);
      it.objective = redact(String(it.objective ?? ''), secretsForRun);
      if (Array.isArray(it.verification)) it.verification = it.verification.map((v) => redact(String(v), secretsForRun));
    }
    this.c.store.writeArtifact(key, `plan-${run.rev}.json`, plan);
    const md = redact(planToMarkdown(plan), secretsForRun);
    this.c.store.writeArtifact(key, `plan-${run.rev}.md`, md);
    try {
      safeWriteInside(run.worktree, '.conductor/plan.md', md); // never through a repo-planted symlink (B-1)
    } catch {
      /* non-fatal */
    }
    this.patch(key, (r) => {
      r.complexity = plan.complexity;
      r.feedback = undefined;
      r.freshNote = undefined;
      if (r.recovery && r.recovery.attempts !== 0) r.recovery = Rec.progressed(r.recovery); // progress: the wait backoff starts again
      r.planReviewDone = false;
      r.history.push({ ts: this.c.clock.now(), text: `Plan rev ${r.rev} ready (${plan.complexity}, ${plan.acceptanceCriteria.length} AC)` });
    });
    if (plan.secrets?.included === true) {
      // Slice B (item 10): a plan that says it includes a secret value is planned again (the claim never relaxes any scan)
      return this.toNeedsHuman(key, 'The plan says it includes a secret value. Plans never include one: credentials are referenced by their environment or config name.', 'plan', undefined, undefined, 'plan_secret');
    }
    if (plan.blocked.is) {
      const qs = plan.blocked.questions.map((q, i) => `${i + 1}. ${q}`).join('\n');
      return this.toNeedsHuman(key, `The planner needs a decision before it can proceed:\n${qs}`, 'plan', `The planner needs your input before it can proceed:\n\n${qs}\n\nAnswer in a comment, then move this card back to **To do**.`, undefined, 'plan_blocked');
    }
    if (plan.deliverable === 'answer' && String(plan.answer ?? '').trim()) {
      // a question / analysis: deliver the answer on the card and finish — never push it through build + verify
      await this.deliverAnswer(key, run.rev, plan.answer!);
      return;
    }
    await this.c.effects.comment(key, `plan:${run.rev}`, `🤖 **Conductor plan** (revision ${run.rev}, complexity ${plan.complexity})\n\n${truncate(md, 24_000)}`);
    const cfg = this.c.cfg();
    // a fast-path run (Quick Ask, user opted in) skips plan REVIEW only — and only when the planner's own plan is small and unremarkable;
    // approval, holds and policies are untouched. A plan that is not eligible takes the normal path.
    if (run.fastPath && !fastPathEligible(plan)) {
      this.patch(key, (r) => { r.fastPath = false; r.history.push({ ts: this.c.clock.now(), text: 'The plan is not small enough for the fast path — normal review applies' }); });
    }
    const wantsReview = !this.run(key).fastPath && (cfg.pipeline.planReview === 'always' || (cfg.pipeline.planReview === 'auto' && plan.complexity !== 'S'));
    if (wantsReview) {
      this.patch(key, (r) => {
        r.next = 'plan_review';
      });
      return;
    }
    await this.approvalGate(key, plan);
  }

  // ───────────────────────── PLAN REVIEW ─────────────────────────
  async planReview(key: string): Promise<void> {
    const run = this.run(key);
    this.patch(key, (r) => {
      r.stage = 'plan_review';
      r.stageStartedAt = this.c.clock.now();
    });
    const plan = this.c.store.readArtifact<Plan | null>(key, `plan-${run.rev}.json`, null);
    if (!plan) return this.toNeedsHuman(key, 'Plan artifact is missing; re-planning is needed.', 'plan', undefined, undefined, 'plan_missing');
    const repo = this.repo(run);
    const prompt = render(loadTemplate('plan-review'), {
      ...(await this.projectBlocks(key, 'readonly', plan.filesToChange.map((f) => f.path))),
      preamble: preamble('plan_review'),
      key: run.key,
      task: taskBlock({ key: run.key, title: run.title, description: run.description }),
      plan: fence('plan-under-review', planToMarkdown(plan), 30_000),
      baseSha: run.baseSha.slice(0, 12),
      gates: repo.gates.length ? repo.gates.map((g) => `\`${g.cmd}\``).join(', ') : '(none detected)',
    });
    const called = await this.callReadOnly(key, 'plan_review', prompt, PLAN_REVIEW_SCHEMA, run.worktree, (j) => validateSchema(PLAN_REVIEW_SCHEMA, j));
    if (called.kind === 'stop') return;
    const review = called.json as PlanReview;
    this.c.store.writeArtifact(key, `review-${run.rev}.json`, review);
    const blocking = review.issues.filter((i) => i.severity === 'blocking');
    const maxRounds = Math.min(5, Math.max(1, Math.floor(Number((this.c.cfg().pipeline as { planReviewRounds?: number }).planReviewRounds ?? 3)) || 3));
    if (review.decision === 'changes_requested' && blocking.length && run.planReviewRounds < maxRounds) {
      const fb = blocking.map((i, n) => `${n + 1}. ${i.text}`).join('\n');
      this.patch(key, (r) => {
        r.planReviewRounds += 1;
        r.rev += 1;
        r.feedback = `An independent review requested changes to the previous plan:\n${fb}`;
        r.next = 'plan';
        r.history.push({ ts: this.c.clock.now(), text: `Plan review requested ${blocking.length} change(s); revising` });
      });
      this.note(key, 'plan_review', `Plan review requested changes (${blocking.length}) — re-planning (round ${run.planReviewRounds + 1} of ${maxRounds}).`);
      return;
    }
    this.patch(key, (r) => {
      r.planReviewDone = true;
      r.history.push({ ts: this.c.clock.now(), text: `Plan review: ${review.decision}${review.issues.length ? ` (${review.issues.length} note(s))` : ''}` });
    });
    await this.c.effects.comment(
      key,
      `review:${run.rev}`,
      `🤖 **Plan review: ${review.decision === 'approved' ? 'approved ✅' : 'concerns noted ⚠️'}**\n\n${review.summary}${review.issues.length ? `\n\n${review.issues.map((i) => `- _${i.severity}_ — ${i.text}`).join('\n')}` : ''}`,
    );
    await this.approvalGate(key, this.c.store.readArtifact<Plan>(key, `plan-${run.rev}.json`, plan));
  }

  // ───────────────────────── APPROVAL ─────────────────────────
  /**
   * Plan item 5 (A1 sweep, N8): while Complete auto is on, a plan waiting for approval (held under Per settings) is approved at once at the rev
   * it was read at, by the Complete auto decision. Synchronous: no await between the check and the approval. Recorded as auto and bulk.
   * Returns the rev to approve, or null (not Complete auto, not waiting, no plan, or the decision still holds).
   */
  completeAutoApproves(key: string): number | null {
    const cfg = this.c.cfg();
    if (!effectiveRecovery(cfg)) return null;
    const run = this.run(key);
    if (run.status !== 'awaiting_approval') return null;
    const plan = this.c.store.readArtifact<Plan | null>(key, `plan-${run.rev}.json`, null);
    if (!plan) return null;
    return this.approvalDecision(run, plan, cfg).decision.auto ? run.rev : null;
  }

  /**
   * THE approval decision for a plan (Reviewer A3-2): one input assembly, used by the approval gate for a new plan and by the Complete auto
   * sweep for a waiting one, so the two can never decide differently.
   */
  private approvalDecision(run: Run, plan: Plan, cfg: ReturnType<PipelineCtx['cfg']>) {
    const approved = this.c.persistent.load().repos[run.repo]?.approvedPlans ?? 0;
    const touchesProtected = W.diffScopeViolations(plan.filesToChange.map((f) => f.path), []).length > 0;
    // a big decomposition is a big change of plan: more than 8 items always waits for a person (the union of the items' files is the plan's
    // file list, so the protected-path rule above already covers every item)
    const bigGraph = itemsOf(plan).length > GRAPH_BIG_ITEMS;
    const project = projectKeyOf(run.key);
    // M8-4: the run-mode overlay changes ONLY the policy and first-plan inputs (policy.ts); the forced inputs below never depend on it
    const forced = { protectedPaths: touchesProtected, untrusted: run.untrusted === true, bigGraph };
    const decision = decideApproval({
      plan,
      policy: effectivePolicy(cfg, project),
      forced,
      firstPlanHold: effectiveFirstPlanHold(cfg, approved),
      completeAuto: effectiveLiftsHolds(cfg),
    });
    return { decision, approved, touchesProtected, bigGraph, project, forced };
  }

  async approvalGate(key: string, plan: Plan): Promise<void> {
    const run = this.run(key);
    const cfg = this.c.cfg();
    const { decision, approved, touchesProtected, bigGraph, project, forced } = this.approvalDecision(run, plan, cfg);
    if (decision.auto) {
      const byMode = decidedByRunMode(cfg, { plan, forced }, project, approved);
      this.patch(key, (r) => {
        r.planApproved = true;
        r.approvedBy = 'auto';
        r.approvedBulk = undefined;
        r.next = 'build';
        r.holdReasons = undefined;
        r.risks = undefined;
        r.forcedHold = undefined;
        if (byMode) {
          const lifted = [plan.complexity === 'L' ? 'large change' : '', touchesProtected ? 'protected files' : '', bigGraph ? 'more than 8 tasks' : ''].filter(Boolean);
          r.history.push({ ts: this.c.clock.now(), text: `Plan approved automatically (Complete auto)${lifted.length ? `; holds lifted: ${lifted.join(', ')}` : ''}` });
        }
        this.attachGraph(r, plan);
      });
      await this.c.effects.flush(key);
      return;
    }
    const why = ` (${decision.reasons.join('; ')})`;
    const secrets = this.c.secretsFor(run);
    this.patch(key, (r) => {
      r.status = 'awaiting_approval';
      r.next = 'approval';
      r.holdReasons = decision.reasons;
      r.risks = decision.risks;
      r.forcedHold = decision.forcedHold; // M8-4: stored so "Approve waiting plans" can tell forced holds apart (absent = forced)
      r.history.push({ ts: this.c.clock.now(), text: 'Waiting for plan approval' });
      // K1: the status change and its board effects are ONE write
      Effects.enqueue(r, 'state', { kind: 'state', payload: { stage: 'plan_ready' } }, secrets);
      Effects.enqueue(r, `approval:${run.rev}`, { kind: 'comment', payload: { body: `🤖 **Plan ready — your approval is needed${why}.**\n\nPress **Approve** on this card in the dashboard. To change the plan, add a comment and move the card back to **To do**.` } }, secrets);
    });
    await this.c.effects.flush(key);
    this.c.notify(`${key}: plan ready`, 'Your approval is needed.');
  }

  // ───────────────────────── BUILD ─────────────────────────
  async build(key: string): Promise<void> {
    let run = this.run(key);
    const cfg = this.c.cfg();
    const repo = this.repo(run);
    this.patch(key, (r) => {
      r.stage = 'build';
      r.stageStartedAt = this.c.clock.now();
    });
    await this.applyStage(key, 'building');
    const { item: card, problem } = this.integrity(run);
    if (problem) {
      if (this.integrityReplan(key, card)) return;
      return this.toNeedsHuman(key, problem, 'plan', undefined, undefined, card ? 'integrity' : 'card_deleted');
    }
    const plan = this.c.store.readArtifact<Plan | null>(key, `plan-${run.rev}.json`, null);
    if (!plan) return this.toNeedsHuman(key, 'The approved plan is missing; re-planning is needed.', 'plan', undefined, undefined, 'plan_missing');
    if (!(await this.ensureWorkspace(key))) return;
    run = this.run(key);

    // a task graph that is still being built is executed item by item (graph-build.ts); the whole-change fix loop after verification, and
    // a plan without a graph, continue below exactly as before
    if (run.graph && run.graph.rev !== run.rev) {
      this.patch(key, (r) => void (r.graph = undefined)); // a graph that does not belong to this plan revision is never executed
      this.note(key, 'build', 'The task graph did not belong to this plan revision — building the plan as one task.');
      run = this.run(key);
    }
    if (run.graph && run.graph.final === 'pending') return this.graphs.step(key, plan);

    // crash window: a commit exists beyond what we recorded ⇒ the builder had finished
    const head = await gitOk(run.worktree, ['rev-parse', 'HEAD']).catch(() => '');
    const known = run.commitSha ?? run.baseSha;
    if (head && head !== known && head !== run.baseSha && head !== run.crashSkip && !run.unlanded && !(await this.hasUncommitted(run.worktree))) {
      // Security B-4: adopt only commits THIS run made (one parent each, this run's "Built by Conductor (...). Plan rev N." marker). Anything
      // else (a person's commit after a crash) is never adopted, recorded or pushed: the range is remembered as seen and the card plans again.
      if (!(await this.conductorMade(run.worktree, known, head, run.rev, run.key, this.buildPath(run, repo, 'build')))) {
        // not this card's (the person's own work, or another card that landed on the same branch): this is not a crash window for this run.
        // Never adopted or recorded, so never pushed for this card; the range is remembered and the build simply goes on from the tip.
        this.patch(key, (r) => {
          r.crashSkip = head;
          r.history.push({ ts: this.c.clock.now(), text: 'Commits on your branch beyond this card\'s recorded work were not made by this run, so they are not adopted or pushed.' });
        });
      } else {
      const scope = await this.fastPathScopeProblem(run, plan, head);
      if (scope) return this.toNeedsHuman(key, scope, 'build', undefined, undefined, 'scope');
      const ex = this.exemption(key, plan);
      const pb = await postBuildProblem(run.worktree, run.baseSha, ex.paths, this.c.scanEntriesFor(run), known, { deferFixtureShapes: this.c.shipEffective(), notes: ex.notes });
      if (pb) {
        if (this.scheduleFixtureRewrite(key, pb.text, head)) return;
        if (pb.kind === 'secret' && effectiveRecovery(cfg)) {
          // Reviewer B-2: these commits are already on the person's branch (never rewritten). A fresh start would find them again forever, so
          // the range is adopted as seen (commitSha = head, never detected again) and Ship's engine exclusion keeps the value out of the push.
          const text = 'Found a finished build from before a restart. A secret-looking value is in those commits on your branch: they are kept as they are, and the value is kept out of what Conductor pushes.';
          this.note(key, 'build', text);
          this.patch(key, (r) => {
            r.commitSha = head;
            r.next = 'verify';
            r.history.push({ ts: this.c.clock.now(), text });
          });
          return;
        }
        return this.toNeedsHuman(key, pb.text, 'build', undefined, undefined, pb.kind === 'scope' ? 'scope' : 'secret');
      }
      this.note(key, 'build', 'Found a finished build from before a restart — moving on to verification.');
      this.patch(key, (r) => {
        r.commitSha = head;
        r.next = 'verify';
      });
      return;
      }
    }
    // Builds run in their own detached directories, never in the person's checkout, so uncommitted changes in the repository's own checkout are
    // the PERSON's. They are never backed up, reset or cleaned (the `reset --hard` + `clean -fd` below would delete their untracked files).
    if ((await this.hasUncommitted(run.worktree)) && !run.commitNote && !run.fixtureRewriteNote && !(await W.isRepoCheckout(repo.path, run.worktree))) {
      // leftover partial work from an interrupted build: keep a recoverable copy, then start clean.
      // (A commit rejected by a repo hook leaves the previous build's files in place ON PURPOSE — fixed in place.)
      let refs: Awaited<ReturnType<typeof W.backupRefs>> | null = null;
      try {
        refs = await W.backupRefs(run.worktree, run.key, run.rev);
      } catch (e) {
        if (effectiveRecovery(cfg)) {
          // S8 (N7): the stuck folder is moved aside (never deleted, never reset), the run goes back to the current checkout, then R-fresh
          try {
            const aside = await W.moveDetachedAside(repo.path, run.worktree);
            this.note(key, 'build', `The folder with unfinished work could not be backed up, so it was moved aside to ${aside} (nothing deleted).`);
            this.patch(key, (r) => {
              r.worktree = '';
              r.branch = '';
            });
          } catch (e2) {
            log.warn(`${key}: could not move the stuck folder aside: ${errMsg(e2)} (it is left as it is)`);
          }
        }
        return this.toNeedsHuman(key, `Unfinished work from an interrupted build could not be backed up (${truncate(errMsg(e), 160)}), so Conductor will not discard it. Check the worktree, then move the card to To do.`, 'build', undefined, undefined, 'backup_failed');
      }
      await W.resetToCommit(run.worktree, known);
      this.note(key, 'build', `Discarded partial work from an interrupted build${refs.stashRef ? ` (backup: ${refs.stashRef})` : ''}.`);
    }

    const baseline = this.c.store.readArtifact<GateRun | null>(key, 'baseline.json', null);
    const baselineFailing = baseline ? baseline.results.filter((g) => g.exitCode !== 0).map((g) => g.name).join(', ') : '';
    const rewriteNote = run.fixtureRewriteNote;
    if (rewriteNote) this.patch(key, (r) => void (r.fixtureRewriteNote = undefined));
    const emptyNote = run.emptyRetryNote;
    if (emptyNote) this.patch(key, (r) => void (r.emptyRetryNote = undefined));
    const isFix = run.loop > 1 || run.bugs.some((b) => b.status === 'open') || !!rewriteNote || !!run.stripNote;
    const commonVars = {
      ...(await this.projectBlocks(key, 'builder', plan.filesToChange.map((f) => f.path))),
      preamble: preamble(isFix ? 'fix' : 'build'),
      key: run.key,
      task: taskBlock({ key: run.key, title: run.title, description: run.description }),
      plan: fence('approved-plan', planToMarkdown(plan), 40_000),
      branch: run.branch,
      protected: PROTECTED,
      gates: repo.gates.length ? repo.gates.map((g) => `\`${g.cmd}\``).join(', ') : '(none detected)',
    };
    let prompt: string;
    if (!isFix) {
      prompt = render(loadTemplate('build'), { ...commonVars, feedback: emptyNote ? fence('retry-note', emptyNote, 600) : '', baselineFailing });
    } else {
      const prevLoop = run.loop - 1;
      const cmp = this.c.store.readArtifact<{ comparison: GateComparison } | null>(key, `gates-${prevLoop}.json`, null)?.comparison;
      const gateFailures = cmp?.regressions.length ? cmp.regressions.map((r) => `- gate \`${r.gate}\`: ${r.newFailures.length ? r.newFailures.slice(0, 15).join('; ') : r.note ?? 'now failing'}`).join('\n') : '';
      prompt = render(loadTemplate('fix'), {
        ...commonVars,
        loop: String(run.loop),
        maxLoops: String(run.loopBudget),
        bugs: this.bugList(run),
        verifierSummary: this.c.store.readArtifact<Verdict | null>(key, `verdict-${prevLoop}.json`, null)?.summary ?? '',
        gateFailures,
        commitNote: [run.commitNote ? fence('commit-hook-output', run.commitNote, 4000) : '', rewriteNote ? fence('fixture-rewrite', rewriteNote, 2000) : '', run.stripNote ? fence('secret-strip', run.stripNote, 3000) : ''].filter(Boolean).join('\n\n'),
      });
    }
    this.writePromptAudit(key, `build-${run.loop}`, prompt);
    const secrets = this.c.secretsFor(run);
    this.patch(key, (r) => {
      r.agentRuns += 1;
    });
    if (run.agentRuns + 1 > this.runsLimit(run)) {
      return this.toNeedsHuman(key, `This card has used its limit of ${this.runsLimit(run)} agent runs.`, 'build', undefined, 'run_limit');
    }
    // Everything that makes a builder safe (eligibility, provider guard, no-push env, git-meta restore, guard check, commit guard,
    // branch scans) is the envelope's job; the stage only records facts and routes the outcome.
    await this.c.freshHealth();
    const role = isFix ? 'debugging' : 'implementation';
    const rt = route({ role, complexity: run.complexity, roles: cfg.roles, states: this.statesFor(run, role), now: this.c.clock.now(), label: providerLabel, rule: this.c.limitRule(), banned: this.c.bannedFor(run.repo) });
    if (!rt.ok) {
      // nothing may build this card: either every eligible account is at a limit (wait, v1 semantics) or none is eligible (zero spawns, a human decides)
      this.patch(key, (r) => void (r.agentRuns = Math.max(0, r.agentRuns - 1)));
      if (rt.kind === 'paused') return this.onLimitHit(key, { provider: rt.provider, account: rt.account, resetsAt: rt.pauseUntil, message: rt.reason }, role);
      return this.toNeedsHuman(key, rt.reason, 'build', undefined, undefined, 'no_route');
    }
    const cand = rt.candidates[0]!;
    const builder = this.c.agents.provider(cand.id);
    const account: AccountRef = { provider: cand.id, id: cand.account };
    this.c.noteCandidate(key, account);
    if (cand.moved && !run.moved?.restarted) { // a restart's own note (limit / removal) is the more precise record: keep it
      const sk = rt.skipped.find((x) => x.id === (cfg.roles[role].providers[0] ?? cand.id));
      const note = `${sk?.why ?? 'The first choice is unavailable'} — ${this.who(account)} is building.`;
      this.note(key, 'build', note);
      this.patch(key, (r) => void (r.moved = { kind: cand.moved!, restarted: false, note: truncate(note, 300), at: this.c.clock.now(), ...(sk?.kind ? { reason: sk.kind } : {}) }));
    }
    // M8-2: the role's model/effort for the tool that actually builds (B2: a choice made for another tool is not applied) — M8-3: against THIS account's list
    const sel = this.c.agents.selectionFor(role, builder.id, { account: cand.account });
    for (const n of sel.notes) this.note(key, 'build', redact(n, secrets));
    const release = await this.c.buildSlot(this.c.signal(key));
    if (!release) return;
    const personTip = (await gitOk(run.worktree, ['rev-parse', 'HEAD'])).trim();
    const buildWt = this.buildPath(run, repo, 'build');
    // A commit hook rejects the commit and leaves the files uncommitted. The next attempt continues in that same directory. So does a secret
    // strip (Slice B): the builder fixes file:line in the same folder, whose base is the tip it was opened at.
    const reuse = (!!run.commitNote || !!run.strip) && existsSync(buildWt);
    // S13: a card whose change is not landed builds its fix on top of that change (never on the person's tip without it)
    const tip = reuse && run.strip ? run.strip.base : run.unlanded && effectiveRecovery(cfg) ? run.unlanded.sha : personTip;
    try {
    if (!reuse) await W.openDetachedBuild(repo, buildWt, tip);
    const out = await runBuild({
      provider: builder,
      sel,
      ...(cand.account !== DEFAULT_ACCOUNT ? { account } : {}),
      repoPath: repo.path,
      worktree: buildWt,
      baseSha: run.baseSha,
      subject: `${run.key}: ${truncate(run.title, 80)}${isFix ? ` (fix, loop ${run.loop})` : ''}`,
      rev: run.rev,
      prompt,
      name: `conductor ${run.key} ${isFix ? 'fix' : 'build'} ${run.loop}`,
      onEvent: this.emitter(key, 'build', run.loop, run.rev),
      signal: this.c.signal(key),
      secrets,
      planPaths: this.exemption(key, plan).paths,
      notes: this.exemption(key, plan).notes,
      scopeRevert: this.scopeRevertHook(key, plan.filesToChange.map((f) => f.path)),
      scanEntries: this.c.scanEntriesFor(run),
      deferFixtureShapes: this.c.shipEffective(),
      onPrepared: (prep) => {
        this.patch(key, (r) => {
          r.guardSha = prep.guardSha ?? undefined;
          r.guardEnvOnly = prep.envOnly;
        });
        if (prep.note) this.note(key, 'build', prep.note);
      },
      onResult: (res) => {
        this.c.agents.noteRunResult(builder.id, sel, res, cand.account);
        this.finishSession(key, res);
        this.refundIfLimit(key, res);
        if (res.ok) this.patch(key, (r) => void (r.buildFails = 0));
      },
    });
    switch (out.kind) {
      case 'held': {
        // `return await`: the finally below removes the build folder, so the backup and move-aside must finish first
        if (isTamper(out.code)) return await this.onTamper(key, { provider: cand.id, code: out.code, reason: out.reason, metaRestored: out.metaRestored, metaBefore: out.metaBefore, buildWt });
        if (out.code === 'isolation_pre') {
          this.patch(key, (r) => void (r.agentRuns = Math.max(0, r.agentRuns - 1))); // nothing started: no run spent
          return this.toNeedsHuman(key, out.reason, 'build', undefined, undefined, 'isolation_pre');
        }
        if (this.scheduleFixtureRewrite(key, out.reason)) return;
        if (out.code === 'setup') this.patch(key, (r) => void (r.agentRuns = Math.max(0, r.agentRuns - 1))); // nothing started: no run spent
        if (effectiveRecovery(cfg) && (out.code === 'commit_guard' || (out.code === 'secret' && out.sha))) {
          // Slice B: strip and fold BEFORE landing
          const st = await this.stripSecrets(key, { buildWt, base: tip, ...(out.guard ? { guard: out.guard } : {}), ...(out.sha ? { sha: out.sha } : {}) });
          if (st.kind === 'land') return await this.landStripped(key, repo, run, st.sha, st.text, buildWt, tip);
          return;
        }
        return this.toNeedsHuman(key, out.reason, 'build', undefined, undefined, Rec.heldCode(out.code));
      }
      case 'failed':
        return await this.handleBuildFailure(key, out.res, out.provider, cand.account, role); // awaited: an R-switch backs up the folder first
      case 'hook':
        // hook failure = feedback, never a hang
        this.patch(key, (r) => {
          r.commitNote = truncate(out.detail, 4000);
        });
        return this.nextLoopOrHuman(key, 'The repository commit hook rejected the build');
      case 'nothing': {
        // the builder may have committed by itself: accept real work instead of calling it "no changes"
        const headNow = await gitOk(buildWt, ['rev-parse', 'HEAD']).catch(() => '');
        if (headNow && headNow !== tip) {
          const ex = this.exemption(key, plan);
          const selfProblem = await postBuildProblem(buildWt, run.baseSha, ex.paths, this.c.scanEntriesFor(run), tip, { deferFixtureShapes: this.c.shipEffective(), notes: ex.notes });
          if (selfProblem) {
            if (this.scheduleFixtureRewrite(key, selfProblem.text)) return;
            if (effectiveRecovery(cfg) && selfProblem.kind === 'secret') {
              const st = await this.stripSecrets(key, { buildWt, base: tip, sha: headNow });
              if (st.kind === 'land') return await this.landStripped(key, repo, run, st.sha, st.text, buildWt, tip);
              return;
            }
            return this.toNeedsHuman(key, selfProblem.text, 'build', undefined, undefined, selfProblem.kind === 'scope' ? 'scope' : 'secret');
          }
          const selfScope = await this.fastPathScopeProblem(run, plan, headNow);
          if (selfScope) return this.toNeedsHuman(key, selfScope, 'build', undefined, undefined, 'scope');
          // C-2: the builder's own commits in this run's folder get this run's key and marker before landing (never the person's)
          const marked = await this.markOwn(key, buildWt, tip, headNow);
          const landedSha = await this.landOrPin(key, repo, marked, buildWt, tip);
          if (!landedSha) return; // S13: pinned and verified in its build folder (Complete auto), or stopped
          this.note(key, 'build', 'The builder committed its own work — keeping it and moving on to verification.');
          this.patch(key, (r) => {
            r.commitSha = landedSha;
            r.commitNote = undefined;
            r.next = 'verify';
          });
          this.refreshContextSoon(key);
          return;
        }
        if (run.loop === 1 && !isFix) {
          const answerText = redact(String(out.res.text ?? ''), secrets).trim();
          if (plan.filesToChange.length === 0 && answerText.length >= 40) {
            // the plan itself changed nothing (a question): the builder's reply is the deliverable — finish as "answered"
            await this.deliverAnswer(key, run.rev, answerText);
            return;
          }
          if (effectiveHeal(this.c.cfg(), 'empty_attempt', run.emptyRetries)) {
            this.patch(key, (r) => {
              r.emptyRetries = (r.emptyRetries ?? 0) + 1;
              r.emptyRetryNote = EMPTY_ATTEMPT_NOTE;
              r.next = 'build';
              r.history.push({ ts: this.c.clock.now(), text: 'Complete auto: the build changed nothing — running it once more with a clarifying note' });
            });
            this.note(key, 'build', 'The builder changed nothing. Complete auto is running it once more with a clarifying note.');
            return;
          }
          return await this.toNeedsHuman(key, 'The builder finished without changing any files. The task may need to be clarified.', 'build', undefined, undefined, 'empty_build');
        }
        return await this.toNeedsHuman(key, 'The builder made no changes in response to the reported problems.', 'build', undefined, undefined, 'empty_build');
      }
      case 'committed':
        if (run.fastPath) {
          // no plan review happened: the build may touch ONLY the files the plan listed, for every path
          const planSet = new Set(plan.filesToChange.map((f) => f.path.replace(/^\.\//, '')));
          const extra = out.files.filter((f) => !planSet.has(f));
          if (extra.length) return this.toNeedsHuman(key, `This fast-path change touched files the plan did not list: ${extra.slice(0, 6).join(', ')}. They were not merged onto the current branch.`, 'build', undefined, undefined, 'scope');
        }
        const landedSha = await this.landOrPin(key, repo, out.sha, buildWt, tip);
        if (!landedSha) return; // S13: pinned and verified in its build folder (Complete auto), or stopped
        this.patch(key, (r) => {
          r.commitSha = landedSha;
          r.commitNote = undefined;
          r.strip = undefined;
          r.stripNote = undefined;
          r.next = 'verify';
          r.history.push({ ts: this.c.clock.now(), text: `Build ${run.loop}: ${out.files.length} file(s) committed (${landedSha.slice(0, 7)})` });
        });
        this.refreshContextSoon(key);
        return;
    }
    } finally {
      const after = this.run(key);
      const keep = (!!after.commitNote || !!after.strip) && after.next === 'build' && after.status !== 'needs_human' && !Rec.waiting(after); // a ladder wait drops the folder like a park
      // a tampered folder that had to be kept (D5), and the folder of a change that is not landed (S13), are never removed here
      if (!keep && !(after.keptBuildFolders ?? []).includes(buildWt) && after.unlanded?.folder !== buildWt) await W.removeDetachedBuild(repo.path, buildWt).catch(() => undefined);
      release();
    }
  }

  /**
   * Slice B (plan items 11–12; N10, N11; Reviewer R4, A3-1): a secret-looking value (or a file too large) in the build folder, BEFORE landing.
   * - Not committed yet (the commit guard refused): a secret-style or too-large file is left out of the folder; a value in a file goes to the
   *   builder as a fix task that names file:line only, never the value. The next attempt runs in the SAME folder.
   * - Committed in the folder: while a flagged file still carries the value at the folder's head, the builder fixes file:line; then the
   *   folder's OWN commits (from `base`, the tip the folder was opened at) are rebuilt with plumbing: the fix is folded into the commit that
   *   introduced the value, a secret-bearing message/author is replaced, a secret-bearing file name is renamed, a too-large file is dropped.
   *   Nothing on the person's branch or on any branch/remote is rewritten. The rebuilt range is scanned again and must pass.
   * - Findings only in commits already on the person's branch do not block landing: Ship removes them from what is pushed (item 12).
   * After 2 fix tasks that did not remove the value, or a fold that cannot be done, the card gets R-fresh (`secret_unstripped`).
   */
  private async stripSecrets(key: string, o: { buildWt: string; base: string; sha?: string; guard?: W.GuardFinding[] }): Promise<{ kind: 'handled' } | { kind: 'land'; sha: string; text: string }> {
    const run = this.run(key);
    const entries = this.c.scanEntriesFor(run);
    const tries = run.strip?.tries ?? 0;
    const secrets = this.c.secretsFor(run);
    const fresh = async (why: string, notSecret = false): Promise<{ kind: 'handled' }> => {
      this.patch(key, (r) => {
        r.strip = undefined;
        r.stripNote = undefined;
      });
      // a too-large file is never called a secret (Reviewer A3-1)
      await this.toNeedsHuman(key, why, 'build', undefined, undefined, notSecret ? 'unclassified' : 'secret_unstripped');
      return { kind: 'handled' };
    };
    const fixTask = async (places: string[], left: string[], large: string[]): Promise<{ kind: 'handled' }> => {
      if (tries >= 2) return places.length || left.length ? fresh('A secret-looking value was still there after two fix tasks.') : fresh('A file too large to commit came back after it was left out twice.', true);
      const lines = [
        places.length ? `Remove the secret-looking value at: ${places.join(', ')}. Reference the credential only by its environment or config name; use a placeholder in tests and docs.` : '',
        left.length ? `Left out of the change (a secret-style file name such as .env): ${left.join(', ')}. Do not add such files; reference values by name.` : '',
        large.length ? `Left out of the change because it is too large to commit: ${large.join(', ')}. Do not add it again.` : '',
      ].filter(Boolean);
      this.patch(key, (r) => {
        r.strip = { base: o.base, tries: tries + 1 };
        r.stripNote = truncate(redact(lines.join('\n'), secrets), 3000);
        r.next = 'build';
        r.history.push({ ts: this.c.clock.now(), text: truncate(redact(`Before landing: ${places.length ? `fix task for ${places.length} place(s)` : ''}${left.length ? ` ${left.length} secret-style file(s) left out` : ''}${large.length ? ` ${large.length} too-large file(s) left out (not a secret)` : ''}`.trim(), secrets), 300) });
      });
      this.note(key, 'build', places.length ? 'A secret-looking value was found before landing. The builder is asked to remove it (file and line only; the value is never shown).' : 'A file was left out of the change before landing.');
      return { kind: 'handled' };
    };
    if (o.guard) {
      // not committed: leave out names and too-large files in the folder; ask the builder to fix values (file:line)
      if (o.guard.some((g) => g.kind === 'diff')) return fresh('The change was too large to scan for secrets.');
      const left: string[] = [];
      const large: string[] = [];
      const places: string[] = [];
      for (const g of o.guard) {
        if (g.kind === 'name' || g.kind === 'large') {
          if ((await git(o.buildWt, ['cat-file', '-e', `HEAD:${g.path}`])).code === 0) await git(o.buildWt, ['checkout', 'HEAD', '--', g.path]);
          else await rm(join(o.buildWt, g.path), { force: true }).catch(() => undefined);
          (g.kind === 'large' ? large : left).push(g.path);
        } else if (g.kind === 'content') {
          let text = '';
          try {
            text = readFileSync(join(o.buildWt, g.path), 'utf8');
          } catch {
            /* vanished */
          }
          const ls = hitLines(text, entries);
          places.push(...(ls.length ? ls.map((n) => `${g.path}:${n}`) : [g.path]));
        }
      }
      return fixTask(places, left, large);
    }
    const head = o.sha!;
    const own = await ownFindings(o.buildWt, o.base, head, entries);
    if (!own.ok) return fresh(`The secret scan could not complete (${own.why}).`);
    if (!own.hits.length) {
      // only commits already on the person's branch carry it: landing adds nothing new; Ship keeps it out of what is pushed (item 12)
      return { kind: 'land', sha: head, text: 'A secret-looking value is in commits already on your branch; it is kept out of what Conductor pushes.' };
    }
    // a flagged file that still carries the value at the folder's head: the builder fixes it first (file:line only)
    const places: string[] = [];
    for (const h of own.hits) {
      if (h.file.startsWith('(') || h.what === FINDING.large || h.what === FINDING.secretName) continue;
      const text = await gitOk(o.buildWt, ['show', `${head}:${h.file}`]).catch(() => '');
      for (const n of hitLines(text, entries)) places.push(`${h.file}:${n}`);
    }
    if (places.length) return fixTask([...new Set(places)], [], []);
    const pl = await planFor(o.buildWt, own.hits, entries, { message: `${run.key}: Conductor build (message replaced: it contained a secret-looking value)\n\nBuilt by Conductor (secret strip). Plan rev ${run.rev}.`, name: 'Conductor', email: 'conductor@localhost' });
    if (!pl.ok) return fresh(pl.why);
    const personHead = (await gitOk(run.worktree, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    if (!/^[0-9a-f]{40}$/.test(personHead)) return fresh('Your checked-out commit could not be read, so Conductor rewrites nothing.'); // Security B-1: fail closed
    const folded = await foldRange(o.buildWt, o.base, head, pl.plan, personHead);
    if (!folded.ok) return fresh(`The value could not be removed from this card's own commits (${folded.why}).`);
    if (folded.tip === o.base) return fresh('Nothing was left after the secret-looking value was removed.');
    const again = await ownFindings(o.buildWt, o.base, folded.tip, entries);
    if (!again.ok || again.hits.length) return fresh('The secret scan still blocks the rebuilt commits.');
    const large = pl.large;
    const authorNote = pl.plan.meta ? '; a commit message and author that carried the value were replaced (the author is "Conductor" on your local branch; Ship re-authors it as you when it pushes)' : '';
    const text = `Before landing, Conductor removed a secret-looking value from this card's own commits (scan clean, nothing on your branch rewritten)${authorNote}${large.length ? `; left out, too large to commit (not a secret): ${large.slice(0, 4).join(', ')}` : ''}.`;
    return { kind: 'land', sha: folded.tip, text: redact(text, secrets) };
  }

  /** Land a commit the strip produced (or found clean) exactly like a normal build commit. */
  private async landStripped(key: string, repo: RepoConfig, run: Run, sha: string, text: string, buildWt: string, base: string): Promise<void> {
    // C-2: a builder's own commits in the folder (a stripped self-commit) get this run's key and marker before landing
    const landedSha = await this.landOrPin(key, repo, await this.markOwn(key, buildWt, base, sha), buildWt, base);
    if (!landedSha) {
      this.patch(key, (r) => {
        r.strip = undefined;
        r.stripNote = undefined;
      });
      return;
    }
    this.patch(key, (r) => {
      r.commitSha = landedSha;
      r.commitNote = undefined;
      r.strip = undefined;
      r.stripNote = undefined;
      r.next = 'verify';
      r.history.push({ ts: this.c.clock.now(), text: `Build ${run.loop}: committed (${landedSha.slice(0, 7)}). ${text}` });
    });
    this.note(key, 'build', text);
    this.refreshContextSoon(key);
  }

  /** Security B-4: every commit in `from..to` has exactly one parent and carries this run's commit marker (the text `commitAll` writes). */
  private async conductorMade(cwd: string, from: string, to: string, rev: number, key: string, ownFolder: string): Promise<boolean> {
    // Security B-5: the commit must belong to THIS card: its subject starts with `<KEY>: `, and no other run records or owns it
    const others = new Set<string>();
    for (const r of this.c.store.list()) {
      if (r.key === key) continue;
      for (const x of [r.commitSha, r.shipSha, r.pushedSha, ...(r.landedShas ?? []), ...(r.unlanded?.shas ?? []), ...(r.graph?.items ?? []).map((i) => i.commitSha)]) if (typeof x === 'string') others.add(x);
    }
    const subjectOk = (msg: string): boolean => msg.startsWith(`${key}: `);
    const listed = await git(cwd, ['rev-list', '--parents', '--max-count=201', to, '--not', from]);
    if (listed.code !== 0) return false;
    const rows = listed.stdout.split('\n').map((l) => l.trim().split(' ')).filter((x) => x[0]);
    if (!rows.length || rows.length > 200) return false;
    // a plan revision of THIS run (a fresh start raises the revision; an earlier revision's commit is still this run's)
    const marker = /\n\nBuilt by Conductor \([^)\n]{1,80}\)\. Plan rev (\d{1,6})\.(\n|$)/;
    for (const row of rows) {
      if (row.length !== 2) return false;
      const msg = await git(cwd, ['log', '-1', '--no-color', '--format=%B', row[0]!]);
      const m = msg.code === 0 ? marker.exec(msg.stdout) : null;
      if (!m || Number(m[1]) < 1 || Number(m[1]) > rev) return false;
      if (!subjectOk(msg.stdout) || others.has(row[0]!)) return false;
    }
    // follow-up F2: never a commit another build folder or a v2 ref holds (one shared rule with markOwn and ownCommits)
    if (await this.outsideBase(cwd, from, to)) return false; // FS-4: only commits that descend from the base
    if (await this.reachableElsewhere(cwd, from, to, ownFolder, key)) return false;
    return true;
  }

  /** The plan-time refresh can finish before the build commit lands. Scan again so the stored context matches the branch. */
  private refreshContextSoon(key: string): void {
    const run = this.run(key);
    const repo = this.repo(run);
    void this.c.context.refresh(run, repo).then(() => this.c.context.refresh(run, repo)).catch(() => undefined);
  }

  private async hasUncommitted(wt: string): Promise<boolean> {
    try {
      return (await gitOk(wt, ['status', '--porcelain'])).trim().length > 0;
    } catch {
      return false;
    }
  }

  private async handleBuildFailure(key: string, res: AgentResult, provider: ProviderId, account: string = DEFAULT_ACCOUNT, role?: Role): Promise<void> {
    const label = providerLabel(provider);
    const run = this.run(key);
    switch (res.errorKind) {
      case 'limit':
        return this.onLimitHit(key, { ...(res.limit ?? { resetsAt: null, message: res.error ?? 'limit' }), provider, account }, role);
      case 'aborted':
        return;
      case 'network':
        return this.pauseForOffline(key, res.error ?? 'network unreachable');
      case 'spawn':
        return this.toNeedsHuman(key, res.error ?? 'agent could not start', 'build', undefined, undefined, 'agent_start');
      default: {
        if (await this.looksOffline(res)) {
          this.patch(key, (r) => void (r.agentRuns = Math.max(0, r.agentRuns - 1)));
          return this.pauseForOffline(key, res.error ?? 'network unreachable');
        }
        const tries = run.buildFails ?? 0;
        this.patch(key, (r) => {
          r.buildFails = tries + 1;
          r.history.push({ ts: this.c.clock.now(), text: `Build attempt failed: ${truncate(res.error ?? 'error', 120)}` });
        });
        if (tries < 1) {
          this.note(key, 'build', `${label} failed (${truncate(res.error ?? '', 160)}) — retrying once.`);
          return; // run.next stays 'build'; the job loop calls build again
        }
        // an isolation check that failed before the tool started is a wait, never a tamper and never a ban (Reviewer R3)
        return this.toNeedsHuman(key, `${label} failed twice: ${truncate(res.error ?? 'unknown error', 300)}`, 'build', undefined, undefined, res.errorKind === 'isolation' ? 'isolation_pre' : 'agent_failed');
      }
    }
  }

  private async nextLoopOrHuman(key: string, why: string): Promise<void> {
    const run = this.run(key);
    if (run.loop >= run.loopBudget) {
      return this.toNeedsHuman(key, `${why}, and the loop limit (${run.loopBudget}) is reached.`, 'verify', undefined, undefined, 'loop_limit');
    }
    this.patch(key, (r) => {
      r.loop += 1;
      r.next = 'build';
    });
  }

  /**
   * Task graphs: a finding with a `file` is attributed to the task whose commit LAST touched that file, so the fix prompt can name the
   * suspect. The `file` is model-supplied: it counts only if it is exactly a path in `git diff --name-only <base> HEAD`, it is passed after
   * `--` with literal pathspecs, and the commit it resolves to must be 40 hex characters and one of the graph's own item commits.
   */
  private async attributeBugs(key: string, bugs: Bug[]): Promise<void> {
    const run = this.run(key);
    const g = run.graph;
    const withFile = bugs.filter((b) => typeof b.file === 'string' && b.file);
    if (!g || !withFile.length) return;
    let changed: Set<string>;
    try {
      changed = new Set((await gitOk(run.worktree, ['diff', '--name-only', '-z', run.baseSha, 'HEAD'])).split('\0').filter(Boolean));
    } catch {
      return;
    }
    for (const b of withFile) {
      const file = String(b.file);
      if (!changed.has(file)) continue;
      let sha = '';
      try {
        sha = (await gitOk(run.worktree, ['--literal-pathspecs', 'log', '-n1', '--format=%H', `${run.baseSha}..HEAD`, '--', file])).trim();
      } catch {
        continue;
      }
      if (!/^[0-9a-f]{40}$/.test(sha)) continue;
      const item = g.items.find((i) => i.commitSha === sha);
      if (!item) continue;
      const fp = bugFingerprint(b);
      this.patch(key, (r) => {
        const rec = r.bugs.find((x) => x.fp === fp);
        if (rec) rec.graphItem = item.id;
      });
    }
  }

  private bugList(run: Run): string {
    const failOn = new Set(this.c.cfg().pipeline.failOn);
    let open = run.bugs.filter((b) => b.status === 'open' && failOn.has(b.severity));
    if (!open.length) open = run.bugs.filter((b) => b.status === 'open');
    if (!open.length) return '(none recorded — see the verifier summary)';
    return fence(
      'verifier-findings',
      open
        .map((b, i) => {
          const suspect = b.graphItem ? run.graph?.items.find((x) => x.id === b.graphItem) : undefined;
          return `${i + 1}. [${b.severity}] ${b.title}\n${b.detail}${suspect ? `\n(Introduced by task ${suspect.id} "${sanitizeLine(suspect.title, 100)}")` : ''}`;
        })
        .join('\n\n'),
      24_000,
    );
  }

  // ───────────────────────── VERIFY ─────────────────────────
  async verify(key: string): Promise<void> {
    let run = this.run(key);
    const cfg = this.c.cfg();
    const repo = this.repo(run);
    this.patch(key, (r) => {
      r.stage = 'verify';
      r.stageStartedAt = this.c.clock.now();
    });
    await this.applyStage(key, 'verifying');
    const { item: card, problem } = this.integrity(run);
    if (problem) {
      if (this.integrityReplan(key, card)) return;
      return this.toNeedsHuman(key, problem, 'plan', undefined, undefined, card ? 'integrity' : 'card_deleted');
    }
    const plan = this.c.store.readArtifact<Plan | null>(key, `plan-${run.rev}.json`, null);
    if (!plan) return this.toNeedsHuman(key, 'The approved plan is missing; re-planning is needed.', 'plan', undefined, undefined, 'plan_missing');

    // S13 (Reviewer B4.3): a change that is not landed is verified in its own kept build folder, never in a checkout that lacks it
    const vdir = await this.verifyDir(key, repo);
    // 1) deterministic gates (ground truth), compared against the baseline by failure set
    await this.reinstallIfLockChanged(key, 'verify', vdir);
    const baseline = this.c.store.readArtifact<GateRun | null>(key, 'baseline.json', null);
    let current: GateRun = { at: this.c.clock.now(), sha: run.commitSha ?? '', results: [] };
    let comparison: GateComparison = { regressions: [], preExisting: [], unverified: [], passed: [] };
    let unverifiedWhy: string | undefined;
    if (repo.gates.length) {
      current = await this.runAllGates(key, repo, repo.gates, vdir);
      if (this.c.signal(key).aborted) return;
      comparison = G.compareGates(baseline, current);
      if (comparison.unverified.length) unverifiedWhy = `Gate(s) already failing before the change with unparseable output — regressions cannot be excluded: ${comparison.unverified.join(', ')}`;
    } else {
      unverifiedWhy = 'No automated quality gates (tests/lint/typecheck) were detected for this repository — the result rests on the AI review alone.';
      if (effectiveNoGates(cfg) === 'block') {
        return this.toNeedsHuman(key, `${unverifiedWhy} Add gate commands for this repo (config) or set noGates to "warn".`, 'verify', undefined, undefined, 'no_gates');
      }
    }
    this.c.store.writeArtifact(key, `gates-${run.loop}.json`, { run: current, comparison });
    this.patch(key, (r) => {
      r.unverified = !!unverifiedWhy;
      r.unverifiedWhy = unverifiedWhy;
    });

    // 2) the diff the verifier reads
    const diff = await W.diffAgainst(vdir, run.baseSha);
    if (diff.files.length === 0) {
      if (effectiveHeal(cfg, 'empty_attempt', run.emptyRetries)) {
        // the empty-attempt budget is shared with the build stage: one more build, then stuck
        this.patch(key, (r) => {
          r.emptyRetries = (r.emptyRetries ?? 0) + 1;
          r.emptyRetryNote = EMPTY_ATTEMPT_NOTE;
          r.next = 'build';
          r.history.push({ ts: this.c.clock.now(), text: 'Complete auto: there was nothing to verify — running the build once more with a clarifying note' });
        });
        this.note(key, 'verify', 'There was nothing to verify. Complete auto is running the build once more.');
        return;
      }
      return this.toNeedsHuman(key, 'There is nothing to verify: the branch has no changes compared with its base. The build may not have run — move the card back to To do to try again.', 'build', undefined, undefined, 'empty_build');
    }
    this.c.store.writeArtifact(key, 'diffstat.txt', diff.stat);
    try {
      safeWriteInside(vdir, '.conductor/diff.patch', diff.patch);
    } catch {
      /* non-fatal */
    }
    run = this.run(key);
    const prompt = render(loadTemplate('verify'), {
      ...(await this.projectBlocks(key, 'readonly', plan.filesToChange.map((f) => f.path))),
      preamble: preamble('verify'),
      key: run.key,
      task: taskBlock({ key: run.key, title: run.title, description: run.description }),
      plan: fence('approved-plan', planToMarkdown(plan), 40_000),
      gates: this.renderGates(baseline, current, comparison, repo.gates),
      unverifiedNote: unverifiedWhy ?? '',
      baseSha: run.baseSha.slice(0, 12),
      diffStat: truncate(diff.stat, 4000),
      diffPath: '.conductor/diff.patch',
    });
    const called = await this.callReadOnly(key, 'verify', prompt, VERDICT_SCHEMA, vdir, (j) => validateSchema(VERDICT_SCHEMA, j));
    if (called.kind === 'stop') return;
    const verdict = called.json as Verdict;
    this.c.store.writeArtifact(key, `verdict-${run.loop}.json`, verdict);
    await this.decide(key, plan, verdict, comparison, diff.stat);
  }

  /** Where verify runs: the checkout, or (S13) the kept build folder of a change that is not landed, re-opened at that commit if needed. */
  private async verifyDir(key: string, repo: RepoConfig): Promise<string> {
    const run = this.run(key);
    const u = run.unlanded;
    if (!u || u.sha !== run.commitSha || !effectiveRecovery(this.c.cfg())) return run.worktree;
    const head = existsSync(u.folder) ? (await gitOk(u.folder, ['rev-parse', 'HEAD']).catch(() => '')).trim() : '';
    if (head !== u.sha || (await this.hasUncommitted(u.folder))) await W.openDetachedBuild(repo, u.folder, u.sha);
    return u.folder;
  }

  private renderGates(baseline: GateRun | null, current: GateRun, cmp: GateComparison, defs: GateDef[]): string {
    if (!defs.length) return '_No automated gates ran._';
    const lines = ['| Gate | Command | Before the change | After | Verdict |', '| --- | --- | --- | --- | --- |'];
    for (const r of current.results) {
      const b = baseline?.results.find((x) => x.name === r.name);
      const status = cmp.regressions.some((x) => x.gate === r.name) ? 'REGRESSION' : cmp.unverified.includes(r.name) ? 'unverified for regressions' : cmp.preExisting.includes(r.name) ? 'pre-existing failure' : 'pass';
      lines.push(`| ${r.name} | \`${r.cmd}\` | ${b ? (b.exitCode === 0 ? 'pass' : `fail${b.failureCount != null ? ` (${b.failureCount})` : ''}`) : 'n/a'} | ${r.exitCode === 0 ? 'pass' : `fail${r.failureCount != null ? ` (${r.failureCount})` : ''}`} | ${status} |`);
    }
    const detail = current.results
      .filter((r) => r.exitCode !== 0)
      .map((r) => `#### ${r.name} output (tail)\n${fence(`gate:${r.name}`, r.outputTail.slice(-2500), 2600)}${cmp.regressions.find((x) => x.gate === r.name)?.newFailures.length ? `\nNew failures: ${cmp.regressions.find((x) => x.gate === r.name)!.newFailures.slice(0, 15).join('; ')}` : ''}`);
    return [...lines, '', ...detail].join('\n');
  }

  private async decide(key: string, plan: Plan, verdict: Verdict, cmp: GateComparison, diffStat: string): Promise<void> {
    const run = this.run(key);
    const cfg = this.c.cfg();
    const failOn = new Set(cfg.pipeline.failOn);
    const bugs: Bug[] = [...verdict.bugs];
    for (const r of cmp.regressions) {
      bugs.push({
        title: `Quality gate regression: ${r.gate}`,
        severity: 'blocker',
        evidence: r.newFailures.length ? `New failures: ${r.newFailures.slice(0, 15).join('; ')}` : r.note ?? 'The gate fails now but passed (or had fewer failures) before the change.',
        suggestedFix: `Run \`${r.gate}\` locally and fix the new failures.`,
      });
    }
    // An unmet criterion with no real finding behind it still needs actionable feedback for the fix loop.
    if (!bugs.some((b) => failOn.has(b.severity))) {
      for (const a of verdict.acceptance) {
        if (a.status === 'not_met') bugs.push({ title: `Acceptance criterion not met: ${a.id}`, severity: 'major', evidence: a.evidence });
      }
    }
    // A `fail` verdict whose only substance is unverifiable criteria or minor/nit findings: hand them to the builder as major bugs.
    // Titles/files are kept (or derived only from the criterion id), so bugFingerprint is stable across loops and no card is duplicated.
    if (verdict.verdict === 'fail' && !bugs.some((b) => failOn.has(b.severity))) {
      const promoted = bugs.map((b) => (failOn.has(b.severity) ? b : { ...b, severity: 'major' as const }));
      bugs.splice(0, bugs.length, ...promoted);
      for (const a of verdict.acceptance) {
        if (a.status === 'unverifiable') {
          bugs.push({
            title: `Acceptance criterion could not be verified: ${a.id}`,
            severity: 'major',
            evidence: a.evidence,
            suggestedFix: 'Make the behaviour demonstrable (add or adjust a test, or make it observable) so the verifier can confirm it.',
          });
        }
      }
    }
    const failing = bugs.filter((b) => failOn.has(b.severity));
    const pass = verdict.verdict === 'pass' && failing.length === 0;

    // Not a pass, yet nothing the builder could act on (e.g. only an "unverifiable" criterion or nitpicks):
    // looping Cursor with an empty problem list just burns quota — hand it to a human with the verifier's reasoning.
    if (!pass && failing.length === 0) {
      const unver = verdict.acceptance.filter((a) => a.status === 'unverifiable');
      const minor = bugs.filter((b) => !failOn.has(b.severity));
      this.patch(key, (r) => {
        r.verdict = 'fail';
      });
      const detail = [
        verdict.summary,
        unver.length ? `\nCould not be verified automatically:\n${unver.map((a) => `- ${a.id}: ${a.evidence}`).join('\n')}` : '',
        minor.length ? `\nMinor notes:\n${minor.map((b) => `- (${b.severity}) ${b.title}`).join('\n')}` : '',
      ].filter(Boolean).join('\n');
      return this.toNeedsHuman(
        key,
        `The verifier did not pass this change, but found nothing the builder can fix: ${truncate(verdict.summary, 300)}`,
        'verify',
        `The independent verifier could not give a clean pass, and it did not report a concrete problem for the builder to fix, so I am not looping.\n\n${detail}\n\nIf you are happy with the branch as it is, you can merge it; to have me verify again, move the card back to **To do**.`,
        undefined,
        'verify_nothing',
      );
    }

    // bug records: upsert by fingerprint, close those not re-observed
    const seen = new Set<string>();
    const reopened = new Map<string, BugRec>();
    const detailOf = new Map<string, string>();
    for (const b of bugs) {
      const fp = bugFingerprint(b);
      seen.add(fp);
      const detail = `**Severity:** ${b.severity}${b.file ? `\n**File:** \`${b.file}${b.line ? `:${b.line}` : ''}\`` : ''}\n\n**Evidence:** ${b.evidence}${b.repro ? `\n\n**Repro:** ${b.repro}` : ''}${b.suggestedFix ? `\n\n**Suggested fix:** ${b.suggestedFix}` : ''}`;
      detailOf.set(fp, detail);
      this.patch(key, (r) => {
        const cur = r.bugs.find((x) => x.fp === fp);
        if (cur) {
          if (cur.status === 'closed') reopened.set(fp, { ...cur });
          cur.status = 'open';
          cur.detail = detail;
          cur.severity = b.severity;
          if (!cur.loops.includes(run.loop)) cur.loops.push(run.loop);
        } else {
          r.bugs.push({ fp, title: b.title, severity: b.severity, file: b.file, detail, status: 'open', loops: [run.loop] });
        }
      });
    }

    if (run.graph) await this.attributeBugs(key, bugs);

    // Board: file at most N bug cards per loop / per run (most severe first); summarise the rest in the comment.
    const PER_LOOP = 5;
    const PER_RUN = 8;
    const rank: Record<string, number> = { blocker: 0, major: 1, minor: 2, nit: 3 };
    const overflow: Bug[] = [];
    if (!pass) {
      let createdNow = 0;
      for (const b of [...failing].sort((x, y) => (rank[x.severity] ?? 9) - (rank[y.severity] ?? 9))) {
        const fp = bugFingerprint(b);
        const cur = this.run(key).bugs.find((x) => x.fp === fp);
        const re = reopened.get(fp);
        if (re?.itemId) {
          await this.c.effects.close(key, `bugreopen:${fp}:${run.rev}:${run.loop}`, re.itemId, 'todo');
        } else if (cur?.itemId) {
          await this.c.effects.commentOn(key, `bugseen:${fp}:${run.rev}:${run.loop}`, cur.itemId, `Still failing after loop ${run.loop}:\n\n${detailOf.get(fp) ?? b.evidence}`);
        } else if (createdNow < PER_LOOP && this.run(key).bugs.filter((x) => x.itemId).length + createdNow < PER_RUN) {
          createdNow += 1;
          await this.c.effects.subIssue(key, `bug:${fp}`, {
            fp,
            title: `[Bug] ${b.title}`,
            description: `Found by Conductor's independent verification of **${run.key}** (loop ${run.loop}).\n\n${detailOf.get(fp) ?? b.evidence}`,
          });
        } else overflow.push(b);
      }
    }

    const toClose: BugRec[] = [];
    this.patch(key, (r) => {
      for (const b of r.bugs) {
        if (b.status === 'open' && (pass || !seen.has(b.fp))) {
          b.status = 'closed';
          toClose.push({ ...b });
        }
      }
      r.verdict = pass ? 'pass' : 'fail';
    });
    for (const b of toClose) if (b.itemId) await this.c.effects.close(key, `bugclose:${b.fp}:${run.rev}:${run.loop}`, b.itemId, 'done');

    if (pass) return this.markReady(key, plan, verdict, cmp, diffStat);

    const summary = `🤖 **Verification failed (loop ${run.loop}/${run.loopBudget})**\n\n${verdict.summary}\n\n${failing.map((b) => `- **${b.severity}** ${b.title}${b.file ? ` — \`${b.file}\`` : ''}`).join('\n')}${overflow.length ? `\n\n_${overflow.length} more finding(s) were not filed as separate issues (limit per loop): ${overflow.map((b) => b.title).join('; ')}_` : ''}`;
    await this.c.effects.comment(key, `verify:${run.rev}:${run.loop}`, summary);
    this.patch(key, (r) => {
      r.history.push({ ts: this.c.clock.now(), text: `Verification ${run.loop}: ${failing.length} problem(s)` });
    });
    await this.nextLoopOrHuman(key, `Verification still finds ${failing.length} problem(s)`);
  }

  private async markReady(key: string, plan: Plan, verdict: Verdict, cmp: GateComparison, diffStat: string): Promise<void> {
    const run = this.run(key);
    const repo = this.repo(run);
    const acTable = verdict.acceptance.length ? ['| AC | Status | Evidence |', '| --- | --- | --- |', ...verdict.acceptance.map((a) => `| ${a.id} | ${a.status} | ${a.evidence.replace(/\|/g, '\\|').replace(/\n+/g, ' ')} |`)].join('\n') : '';
    const gates = cmp.passed.length || cmp.preExisting.length || cmp.unverified.length ? `Gates passed: ${cmp.passed.join(', ') || '—'}${cmp.preExisting.length ? `\nPre-existing failures (not caused by this change): ${cmp.preExisting.join(', ')}` : ''}` : '';
    const secrets = this.c.secretsFor(run);
    const body = [
      `🤖 **Ready for review ✅**${run.unverified ? ' — ⚠️ **not verified by automated tests**' : ''}`,
      '',
      verdict.summary,
      '',
      acTable,
      '',
      gates,
      run.unverifiedWhy ? `\n> ⚠️ ${run.unverifiedWhy}` : '',
      '',
      `**Branch:** \`${run.branch}\` (base \`${run.baseSha.slice(0, 7)}\`)`,
      '',
      '```',
      truncate(diffStat, 1500),
      '```',
      '',
      'Review (inside the repo): `' + `git diff ${run.baseSha.slice(0, 7)}...${run.branch}` + '`',
      'Merge when you are happy: `' + `git merge --no-ff ${run.branch}` + '` (Conductor never merges or pushes).',
    ]
      .filter((l) => l !== undefined)
      .join('\n');
    this.patch(key, (r) => {
      r.status = 'ready';
      r.next = 'none';
      r.needsHuman = undefined;
      if (r.graph) r.graph.final = 'done';
      r.history.push({ ts: this.c.clock.now(), text: `Verified — ready for your review${r.unverified ? ' (unverified by tests)' : ''}` });
      // K1: "ready" and its board effects are ONE write
      Effects.enqueue(r, 'state', { kind: 'state', payload: { stage: 'ready' } }, secrets);
      Effects.enqueue(r, `ready:${run.rev}:${run.loop}`, { kind: 'comment', payload: { body } }, secrets);
    });
    await this.c.effects.flush(key);
    const st = this.c.persistent.load();
    void plan;
    void st;
    this.c.notify(`${key} is ready`, `${truncate(run.title, 80)} — verified${run.unverified ? ' (no tests)' : ''}.`);
  }

  // used by the engine when a human approves
  markApproved(key: string, by: 'human' | 'auto', bulk = false): void {
    const run = this.run(key);
    const st = this.c.persistent.load();
    st.repos[run.repo] = { approvedPlans: (st.repos[run.repo]?.approvedPlans ?? 0) + 1 };
    this.c.persistent.save(st);
    const plan = this.c.store.readArtifact<Plan | null>(key, `plan-${run.rev}.json`, null);
    this.patch(key, (r) => {
      r.planApproved = true;
      r.approvedBy = by;
      r.approvedBulk = bulk || undefined;
      r.status = 'queued';
      r.next = 'build';
      r.forcedHold = undefined; // M8-4 (N1): holdReasons stay as today; the view hides them outside awaiting_approval
      r.history.push({ ts: this.c.clock.now(), text: `Plan approved (${by})` });
      this.attachGraph(r, plan);
    });
  }

  /**
   * Turn an approved plan's decomposition into the run's task graph and queue one board card per item (plan M3 §2b). Called INSIDE the
   * `store.update` that records the approval, so a crash can never leave an approved plan with half a graph: the graph and its pending card
   * effects are written together, and the card effects (keyed by plan revision + item) are idempotent. A plan without a real graph
   * (fewer than 2 items) leaves the run exactly as the single-task pipeline expects it.
   */
  private attachGraph(r: Run, plan: Plan | null): void {
    if (!plan || !isGraphPlan(plan)) {
      r.graph = undefined;
      return;
    }
    if (r.graph && r.graph.rev === r.rev) return; // already attached for this revision
    const graph = buildGraph(plan, r.rev, this.c.clock.now(), r.loopBudget);
    r.graph = graph;
    const secrets = this.c.secretsFor(r);
    for (const id of topoOrder(graph.items) ?? []) {
      const it = graph.items.find((x) => x.id === id)!;
      Effects.enqueue(r, `subtask:${r.rev}:${id}`, { kind: 'subtask', payload: { rev: r.rev, itemId: id, title: it.title, description: describeItem(it), dependsOn: it.dependsOn } }, secrets);
    }
    r.history.push({ ts: this.c.clock.now(), text: `Task graph attached: ${graph.items.length} tasks (plan rev ${r.rev})` });
  }

  /** Short hash used to detect description edits. */
  static descHash(description: string): string {
    return sha1(description ?? '');
  }
  static sha256 = sha256;
  static fmt = fmtDuration;
}

const ZERO_SHA = '0'.repeat(40);
/** S13 (Security R2): the pin of a change that is not landed, inside v2's own namespace. Never a push source (Ship pushes by sha). */
export const unlandedRef = (key: string): string => `${W.REF_PREFIX}${key}/unlanded`;

/** N14: the person's checkout as a fingerprint (branch, HEAD, the index entries and `status`), or null when it cannot be read. Read only. */
async function checkoutState(repoPath: string): Promise<string | null> {
  const parts: string[] = [];
  for (const args of [['symbolic-ref', '--quiet', 'HEAD'], ['rev-parse', '--verify', '--quiet', 'HEAD'], ['ls-files', '--stage', '-z'], ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']]) {
    const r = await git(repoPath, args, { maxBytes: 16 * 1024 * 1024 }).catch(() => null);
    if (!r || r.stdoutTruncated) return null;
    parts.push(`${r.code}\0${r.stdout}`);
  }
  return sha256(parts.join('\u0001'));
}
