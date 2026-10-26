// Ship: the ONLY push path (the engine's Done -> Pushed and the manual click both come here). The builder never pushes.
//
// Target = the branch checked out in repoRoot, read ONCE at the start of prepareShip and re-verified (name and HEAD) immediately before the push.
// Refused as a direct target: detached HEAD, the remote's live default branch, protected names, invalid refs, and a non-fast-forward.
// Then (bounded, never force) the commit goes to conductor/<sanitised branch | KEY> by sha. The user's checkout, index and local branch are never touched.
//
// Two phases so the engine can persist between them (a crash after prepare re-runs as a no-op, never re-amends):
//   prepareShip  read branch -> validate remote/target -> developer identity -> reauthor + message cleanup -> (fixture fixup) -> scan -> final sha X
//   pushShip     push exactly X (pinned argv, no force, no +refspec, no --no-verify) to refs/heads/<target>
// Nothing here writes the board or the run. Every expected refusal is returned as { ok: false, hold: { reason } } (redacted, never a URL).
// Rewrites happen with plumbing (merge-tree + commit-tree) onto a Conductor-owned ref: the user's checkout, index and branch are never touched.
import { createHash } from 'node:crypto';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redact } from '../redact.ts';
import { git } from './exec.ts';
import { withRepoLock } from './worktree.ts';
import { AGENT_TERMS, FALLBACK_IDENTITY, checkPerson, cleanRemoteText, isAgentIdentity, isFallbackIdentity } from './push-ticket.ts';
import type { Person } from './push-ticket.ts';
/** The identity checks the engine needs to choose a signer (D4), re-exported so the engine never imports push-ticket.ts (static test). */
export { FALLBACK_IDENTITY, checkPerson, validDeveloperIdentity } from './push-ticket.ts';

const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_RANGE = 500;
/** H7: past this even a per-card squash is not attempted (the range is not read). */
const HARD_RANGE = 5000;
/** C2/N13: conductor/<name>, then <name>-2 … -5. */
export const SUFFIX_MAX = 5;
const NET_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 60_000;
const REJECTED_SEGMENTS = new Set(['main', 'master', 'trunk', 'develop', 'dev', 'head']);

export interface EnvEntry {
  name: string;
  value: string;
  multiline?: boolean;
}
/** `unscannable` (Reviewer R5): files whose change alone is past the scan's output limit. The last step leaves them out of the push. */
export type ScanResult = { ok: true } | { ok: false; reason: string; commits: string[]; files: string[]; unscannable?: string[] };
export type ScanFn = (opts: { repoRoot: string; tip: string; excludeTips: string[]; envEntries: EnvEntry[]; maxCommitBytes?: number }) => Promise<ScanResult>;
/** sha (as it is in the range when asked) -> { repo path -> new content, or null to delete the file }. */
export type FixtureEdits = Record<string, Record<string, string | null>>;
export type FixtureRewriteFn = (ctx: { repoRoot: string; reason: string; commits: string[]; files: string[]; /** Slice B: every commit that would be pushed, oldest first (full ids) */ range: string[]; /** Slice C: files too large to scan */ unscannable?: string[] }) => Promise<FixtureEdits | null>;

export interface ShipInput {
  repoRoot: string;
  /** Validated config value only (repos[].pushRemote). Never run, agent or board text. */
  remote: string;
  /** The ticket key (fallback branch name conductor/<KEY> when the checked-out branch cannot be used). */
  key: string;
  /** Commit to ship. Default HEAD. */
  tip?: string;
  /** Every commit Conductor recorded for these runs (commitSha, landedShas, revert and replacement commits). Anything else in the range holds. */
  recordedShas: readonly string[];
  /** sha -> ticket key, so a hold can say "blocked by KEE-n's commit". */
  owners?: Readonly<Record<string, string>>;
  /** Identity snapshot taken before any agent run. Falls back to live git config. */
  identity?: Person | null;
  /** Person-only override (config). */
  developerIdentity?: Person | null;
  envEntries?: EnvEntry[];
  maxCommitBytes?: number;
  /** Injected scanner. Default: scanPushRange from ./branchscan.ts (lazy import). */
  scan?: ScanFn;
  /** Injected: when the scan names credential-shaped fixtures, returns edits that are folded into the introducing commit. */
  fixtureRewrite?: FixtureRewriteFn;
  /** Runs after persist, immediately BEFORE the push. A string is a hold reason: nothing is pushed (git config/hooks moved, a builder started, ...). */
  beforePush?: () => Promise<string | null> | string | null;
  /**
   * Slice B (N10; the minimal forced-fallback flag that Slice C completes): never push to the checked-out branch, only to the conductor/
   * fallback. Set when the pushed commits are a cleaned copy of commits on the person's branch, so the remote branch they track never moves
   * to history their local branch does not have.
   */
  forceFallback?: boolean;
  /** Slice B: a replacement message for an unpublished Conductor commit whose message carries a secret-looking value (null = keep). */
  messageFor?: (sha: string, message: string) => string | null;
  /**
   * D4 (Slice C): `identity` is the fixed fallback identity. Set by the engine ONLY when the snapshot is missing or unusable, no valid
   * developerIdentity exists and no agent runs in the repository (Security R1). Never written to git config.
   */
  fallbackIdentity?: boolean;
  /** C2: the conductor/ name saved on the run. Retried first, so a crash between persist and push never makes a second name. */
  savedTarget?: string;
  /**
   * C4/N13/N9 (automatic Ship only): this card's own recorded commits. When the range holds a commit Conductor did not make, or one of a
   * card that will never finish (`deadOwners`), only these are replayed, onto the live remote base, and pushed only to conductor/.
   * Membership is `recordedShas` AND this list AND the subject `KEY: ` (never author, committer or trailer alone).
   */
  own?: readonly string[];
  /** Keys of cards that will never finish (canceled or deleted): their commits are left out by the replay, never waited for (N9). */
  deadOwners?: readonly string[];
  /** H7 (automatic Ship only): more than 500 all-recorded commits are squashed per card (each keeps its ticket key). */
  squash?: boolean;
  /**
   * B-3: the scan's own hit test. When the scan flags the author/committer fields of recorded, unpublished commits, both fields become the
   * signer; when the signer itself hits, this push is signed as the fallback identity. Absent = off.
   */
  identityHit?: (text: string) => boolean;
}

/**
 * What kind of hold this is, set in code at each hold site (data only: it grants nothing and changes no push path). `scan_findings` is the
 * push scan having RUN and named files; every other hold is `other`. The Stuck resolver admits `scan_findings` only (an allow-list).
 */
export type HoldKind = 'scan_findings' | 'other';
export interface Hold {
  ok: false;
  hold: { reason: string; kind: HoldKind };
}
export interface Prepared {
  /** The scanned sha. Persist it BEFORE pushShip. */
  sha: string;
  /** Old commit -> commit that replaced it (author, message or fixture rewrite). Persist atomically with commitSha/landedShas. */
  replacements: Record<string, string>;
  remote: string;
  /** The remote branch actually used: the checked-out branch, or the conductor/ fallback. */
  target: string;
  /** The branch checked out when prepare read it (null = detached HEAD) and HEAD's sha then. pushShip re-verifies both. */
  checkedOut: string | null;
  headSha: string | null;
  /** target is the conductor/ fallback, not the checked-out branch. */
  fallback: boolean;
  /** The remote branch already contains sha: nothing to push. */
  alreadyPublished: boolean;
  /** Commits that will leave the machine, oldest first. */
  range: string[];
  /** C4: the pushed copy is a replay of this card's own commits; these commits in the range were left out (names, never values). */
  leftOut?: string[];
  /** H7: how many commits were squashed per card (0 or absent = none). */
  squashed?: number;
  /** B-3: short ids of recorded commits whose author and committer were re-authored because the scan flagged those fields. */
  reauthored?: string[];
  /** D4: this push is signed as the fallback identity. */
  signedAsFallback?: boolean;
}
export type PrepareResult = { ok: true; prepared: Prepared } | Hold;
export interface PushInput {
  repoRoot: string;
  remote: string;
  target: string;
  sha: string;
  checkedOut: string | null;
  headSha: string | null;
}
export type PushResult = { ok: true; sha: string; pushed: boolean } | Hold;

const hold = (reason: string, kind: HoldKind = 'other'): Hold => ({ ok: false, hold: { reason: redact(reason).slice(0, 600), kind } });
const short = (sha: string): string => sha.slice(0, 8);

// ───────────────────────────── target / remote validation ─────────────────────────────

/** Remote URL that may carry credentials or run code. Plain paths and ssh/scp-style user@host are fine. */
export function unsafeRemoteUrl(url: string): boolean {
  const u = url.trim();
  if (!u || /[\u0000-\u001f\u007f\s]/.test(u) || u.startsWith('-')) return true;
  if (/^[A-Za-z0-9+.-]*::/.test(u) || /^file:/i.test(u)) return true;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(u);
  if (m) {
    const at = m[2]!.lastIndexOf('@');
    if (at >= 0) {
      const userinfo = m[2]!.slice(0, at);
      if (/^(https?|ftps?|git)$/i.test(m[1]!) || userinfo.includes(':')) return true;
    }
  }
  return /[?&](token|access_token|password|auth)=/i.test(u);
}

const PROTECTED_DIRECT = /^(main|master|trunk|develop|dev|head|release.*)$/i;

function plainNameProblem(name: string): string | null {
  if (typeof name !== 'string' || !name) return 'No push branch.';
  if (name.length > 200 || !/^[A-Za-z0-9._/-]+$/.test(name)) return 'The push branch name has characters that are not allowed.';
  if (name.includes('@{') || name.includes('..') || name.includes('//') || name.endsWith('.lock') || name.endsWith('/') || name.endsWith('.') || name.startsWith('/') || name.startsWith('-')) return 'The push branch name is not allowed.';
  if (name.split('/').some((seg) => seg === '' || seg.startsWith('.') || seg.endsWith('.lock'))) return 'The push branch name is not allowed.';
  return null;
}

/** Why the checked-out branch cannot be pushed to directly (a protected name or an invalid ref), or null. The live default branch is checked separately. */
export function directTargetRefusal(name: string): string | null {
  let n = typeof name === 'string' ? name : '';
  while (/^refs\/heads\//i.test(n)) n = n.replace(/^refs\/heads\//i, '');
  const bad = plainNameProblem(n);
  if (bad) return bad;
  if (PROTECTED_DIRECT.test(n)) return 'The checked-out branch is a protected name. Conductor never pushes there.';
  return null;
}

/** The fallback branch name check (prefix required, reserved segments refused). Returns a reason or null. */
export function badTargetName(target: string): string | null {
  if (typeof target !== 'string' || !target) return 'No push branch.';
  if (!target.startsWith('conductor/')) return 'The fallback push branch must start with conductor/.';
  const bad = plainNameProblem(target);
  if (bad) return bad;
  for (const seg of target.split('/')) {
    const s = seg.toLowerCase();
    if (REJECTED_SEGMENTS.has(s) || s.startsWith('release')) return 'The push branch name is reserved. Conductor pushes only to its own conductor/ branch.';
  }
  return null;
}

/** conductor/<sanitised checked-out name>, or conductor/<KEY> when that name is unusable, reserved or there is no branch (detached). */
export function fallbackBranchName(branch: string | null, key: string): string {
  if (branch) {
    const s = branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60);
    const cand = `conductor/${s}`;
    if (s && !badTargetName(cand)) return cand;
  }
  return `conductor/${key}`;
}

export interface Target {
  remote: string;
  target: string;
  /** Live tip of refs/heads/<target> on the remote, or null when the branch does not exist yet. */
  liveTip: string | null;
  /** Live branch tips of the remote (all heads). */
  liveHeads: string[];
  urls: string[];
}

export interface RemoteInfo {
  remote: string;
  urls: string[];
  refs: Map<string, string>;
  heads: string[];
  defaultRef: string;
}

/** The remote name, its URLs (all vetted) and the LIVE ls-remote (the default-branch refusal source). Holds on any problem. */
export async function inspectRemote(repoRoot: string, remote: string): Promise<{ ok: true; info: RemoteInfo } | Hold> {
  if (typeof remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(remote)) return hold('The push remote must be the name of a configured git remote, not a URL.');
  const list = await git(repoRoot, ['remote']);
  if (list.code !== 0 || !list.stdout.split('\n').map((s) => s.trim()).includes(remote)) return hold(`There is no git remote named ${remote.slice(0, 60)}.`);
  const urls: string[] = [];
  for (const args of [['remote', 'get-url', '--all', remote], ['remote', 'get-url', '--push', '--all', remote]]) {
    const r = await git(repoRoot, args);
    if (r.code !== 0 || !r.stdout.trim()) return hold('The push remote has no usable URL.');
    for (const u of r.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
      if (unsafeRemoteUrl(u)) return hold('The push remote URL is not allowed (credentials in the URL, or a scheme that can run code). Use an ssh remote or a credential helper.');
      urls.push(u);
    }
  }
  const ls = await git(repoRoot, ['ls-remote', '--symref', remote], { timeoutMs: NET_TIMEOUT_MS });
  if (ls.code !== 0 || ls.timedOut) return hold(`Could not look up the remote's default branch, so nothing is pushed: ${sanitize(`${ls.stderr}\n${ls.stdout}`, urls) || 'no answer'}`);
  const refs = new Map<string, string>();
  const heads: string[] = [];
  let defaultRef = '';
  for (const line of ls.stdout.split('\n')) {
    const sym = /^ref:\s+(\S+)\s+HEAD$/.exec(line.trim());
    if (sym) {
      defaultRef = sym[1]!;
      continue;
    }
    const m = /^([0-9a-f]{40})\t(\S+)$/.exec(line.trim());
    if (!m) continue;
    refs.set(m[2]!, m[1]!);
    if (m[2]!.startsWith('refs/heads/')) heads.push(m[1]!);
  }
  return { ok: true, info: { remote, urls, refs, heads: [...new Set(heads)], defaultRef } };
}

const isDefaultBranch = (info: RemoteInfo, name: string): boolean => !!info.defaultRef && info.defaultRef.toLowerCase() === `refs/heads/${name}`.toLowerCase();
const targetOf = (info: RemoteInfo, name: string): Target => ({ remote: info.remote, target: name, liveTip: info.refs.get(`refs/heads/${name}`) ?? null, liveHeads: info.heads, urls: info.urls });
const refOk = async (root: string, name: string): Promise<boolean> => (await git(root, ['check-ref-format', '--branch', name])).code === 0;

/** The checked-out branch of repoRoot, or null when detached or unusable. */
async function checkedOutBranch(root: string): Promise<string | null> {
  const r = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const name = r.stdout.trim();
  return r.code === 0 && name ? name : null;
}
async function headSha(root: string): Promise<string | null> {
  const r = (await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).stdout.trim();
  return SHA_RE.test(r) ? r : null;
}

/** Re-validate a CHOSEN target against the live remote (used right before the push). `fallback` targets must carry the conductor/ prefix. */
export async function validateTarget(repoRoot: string, remote: string, target: string, fallback: boolean): Promise<{ ok: true; t: Target } | Hold> {
  const bad = fallback ? badTargetName(target) : directTargetRefusal(target);
  if (bad) return hold(bad);
  if (!(await refOk(repoRoot, target))) return hold('The push branch name is not a valid git branch name.');
  const v = await inspectRemote(repoRoot, remote);
  if (!v.ok) return v;
  if (isDefaultBranch(v.info, target)) return hold('The push branch is the remote default branch. Conductor never pushes there.');
  return { ok: true, t: targetOf(v.info, target) };
}

/** C2/N13: the fallback names in the order they are tried: conductor/<name|KEY>, then -2 … -5. */
export function fallbackCandidates(branch: string | null, key: string): string[] {
  const first = fallbackBranchName(branch, key);
  return [first, ...Array.from({ length: SUFFIX_MAX - 1 }, (_, i) => `${first}-${i + 2}`)];
}

/**
 * Pick the branch to push `tip` to. Direct (the checked-out branch) unless it is detached, protected, invalid, the live default branch, or the remote
 * branch would not fast-forward; then a conductor/ name (C2): a name that already holds `tip` wins (one commit never goes to two names), then
 * the saved name, then the first that is absent on the live remote or a fast-forward. Every name passes the same checks. Never a force; when
 * all five have diverged, it holds and tries again later.
 */
async function chooseTarget(root: string, info: RemoteInfo, branch: string | null, key: string, tip: string, forceFallback = false, saved?: string): Promise<{ ok: true; t: Target; fallback: boolean } | Hold> {
  const contains = async (liveTip: string): Promise<'same' | 'ff' | 'published' | 'diverged'> => {
    if (liveTip === tip) return 'same';
    if (!(await hasObject(root, liveTip))) return 'diverged';
    if (await isAncestor(root, liveTip, tip)) return 'ff';
    if (await isAncestor(root, tip, liveTip)) return 'published';
    // the same tree under rewritten commits (our own earlier push of the re-authored range, rerun from the unrewritten tip): not a divergence
    const a = (await git(root, ['rev-parse', '--verify', '--quiet', `${liveTip}^{tree}`])).stdout.trim();
    const b = (await git(root, ['rev-parse', '--verify', '--quiet', `${tip}^{tree}`])).stdout.trim();
    if (SHA_RE.test(a) && a === b) return 'published';
    return 'diverged';
  };
  if (!forceFallback && branch && !directTargetRefusal(branch) && !isDefaultBranch(info, branch) && (await refOk(root, branch))) {
    const t = targetOf(info, branch);
    if (!t.liveTip || (await contains(t.liveTip)) !== 'diverged') return { ok: true, t, fallback: false };
  }
  if (!/^[A-Za-z][A-Za-z0-9]{0,15}-\d{1,9}$/.test(key)) return hold('The ticket key is not usable for a fallback branch name, so nothing is pushed.');
  const names: string[] = [];
  for (const n of fallbackCandidates(branch, key)) if (!badTargetName(n) && !isDefaultBranch(info, n) && (await refOk(root, n))) names.push(n);
  if (!names.length) return hold('No safe branch to push to was found. Nothing was pushed.');
  const state = new Map<string, 'free' | 'same' | 'ff' | 'published' | 'diverged'>();
  for (const n of names) {
    const live = targetOf(info, n).liveTip;
    state.set(n, live ? await contains(live) : 'free');
  }
  const holds = names.find((n) => state.get(n) === 'same' || state.get(n) === 'published');
  const usable = (n: string): boolean => state.get(n) === 'free' || state.get(n) === 'ff';
  const pick = holds ?? (saved && names.includes(saved) && usable(saved) ? saved : names.find(usable));
  if (!pick) return hold(`The remote branches ${names[0]} and ${names.length > 1 ? `${names[1]} … ${names[names.length - 1]}` : 'its suffix names'} all have commits Conductor does not have, so none of them is a fast-forward. Nothing was forced. Conductor tries again later.`);
  return { ok: true, t: targetOf(info, pick), fallback: true };
}

function sanitize(text: string, urls: readonly string[]): string {
  let out = text;
  for (const u of urls) if (u) out = out.split(u).join('<remote>');
  return cleanRemoteText(redact(out));
}

// ───────────────────────────── identity and messages ─────────────────────────────

const TRAILER_KEYS = /^\s*(co-authored-by|signed-off-by|reviewed-by|helped-by|generated-by)\s*:/i;
const AGENT_BOILERPLATE = /^\s*(?:🤖\s*)?(built by conductor|generated (?:with|by)\b.*|created (?:with|by)\b.*(claude|cursor|conductor|codex|copilot|gemini))/i;

function trailerIsAgent(line: string): boolean {
  if (AGENT_BOILERPLATE.test(line) && /(conductor|claude|cursor|codex|copilot|gemini|anthropic|openai|techteam)/i.test(line)) return true;
  if (!TRAILER_KEYS.test(line)) return false;
  const low = line.toLowerCase();
  return AGENT_TERMS.some((t) => low.includes(t));
}

/** Remove agent trailers ("Built by Conductor", Co-Authored-By an agent, "Generated with ..."). Other text is untouched. */
export function cleanMessage(message: string): string {
  const kept = message.replace(/\r\n/g, '\n').split('\n').filter((l) => !trailerIsAgent(l));
  const text = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return `${text || 'Update'}\n`;
}
const TICKET_KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,15}-\d{1,9}$/;
const ANY_KEY_PREFIX_RE = /^\s*[A-Za-z][A-Za-z0-9]{0,15}-\d{1,9}:/;
/** True when the subject (first line) starts with some ticket key (`KEY-n:`), whichever one. */
export const subjectHasAnyKey = (message: string): boolean => ANY_KEY_PREFIX_RE.test(message);
/** True when the subject (first line) starts with `KEY:`. */
export const subjectHasKey = (message: string, key: string): boolean => message.replace(/^\s+/, '').startsWith(`${key}:`);
/** Prepend `KEY: ` to the subject when it is missing. Everything else is untouched. */
export function withTicketKey(message: string, key: string | null | undefined): string {
  if (!key || !TICKET_KEY_RE.test(key) || subjectHasKey(message, key)) return message;
  return `${key}: ${message.replace(/^\s+/, '')}`;
}
export const messageHasAgentTrailer = (message: string): boolean => message.split('\n').some(trailerIsAgent);

interface Info {
  sha: string;
  parents: string[];
  an: string;
  ae: string;
  ad: string;
  cn: string;
  ce: string;
  cd: string;
  message: string;
}

async function infoOf(repoRoot: string, shas: string[]): Promise<Info[] | null> {
  if (shas.length === 0) return [];
  const out: Info[] = [];
  for (const sha of shas) {
    const r = await git(repoRoot, ['log', '--no-walk', '--no-color', '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%B', sha]);
    if (r.code !== 0) return null;
    const f = r.stdout.replace(/\n$/, '').split('\x1f');
    if (f.length < 9) return null;
    out.push({ sha: f[0]!, parents: f[1]!.split(' ').filter(Boolean), an: f[2]!, ae: f[3]!, ad: f[4]!, cn: f[5]!, ce: f[6]!, cd: f[7]!, message: f.slice(8).join('\x1f') });
  }
  return out;
}

// ───────────────────────────── range, replay ─────────────────────────────

async function rangeOf(repoRoot: string, tip: string, exclude: string[]): Promise<string[] | null> {
  const r = await git(repoRoot, ['rev-list', '--topo-order', '--reverse', tip, '--not', ...exclude]);
  if (r.code !== 0) return null;
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

async function hasObject(repoRoot: string, sha: string): Promise<boolean> {
  return (await git(repoRoot, ['cat-file', '-e', `${sha}^{commit}`])).code === 0;
}

async function isAncestor(repoRoot: string, a: string, b: string): Promise<boolean> {
  return (await git(repoRoot, ['merge-base', '--is-ancestor', a, b])).code === 0;
}

export function safeEditPath(p: string): boolean {
  if (!p || p.startsWith('/') || p.startsWith('-') || p.includes('\0') || p.includes('\\')) return false;
  if (p.split('/').some((s) => s === '..' || s === '' || s === '.git')) return false;
  return !(p === '.conductor' || p.startsWith('.conductor/') || p.startsWith('.cursor/'));
}

export async function applyEdits(repoRoot: string, tree: string, edits: Record<string, string | null>): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-ship-'));
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    if ((await git(repoRoot, ['read-tree', tree], { env })).code !== 0) return null;
    for (const [path, content] of Object.entries(edits)) {
      if (!safeEditPath(path)) return null;
      const cur = await git(repoRoot, ['ls-files', '-s', '--', path], { env });
      const mode = cur.stdout.split(' ')[0] ?? '';
      if (mode === '120000' || mode === '160000') return null;
      if (content === null) {
        if ((await git(repoRoot, ['update-index', '--force-remove', '--', path], { env })).code !== 0) return null;
        continue;
      }
      const blob = await git(repoRoot, ['hash-object', '-w', '--stdin'], { env, input: content });
      if (blob.code !== 0 || !SHA_RE.test(blob.stdout.trim())) return null;
      const add = await git(repoRoot, ['update-index', '--add', '--cacheinfo', `${mode || '100644'},${blob.stdout.trim()},${path}`], { env });
      if (add.code !== 0) return null;
    }
    const wrote = await git(repoRoot, ['write-tree'], { env });
    return wrote.code === 0 && SHA_RE.test(wrote.stdout.trim()) ? wrote.stdout.trim() : null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface Replayed {
  tip: string;
  map: Record<string, string>;
  /** B-3: commits whose author and committer were re-authored because the scan flagged those fields (old ids). */
  reauthored: string[];
}

/**
 * Rebuild the range (oldest first) with plumbing only. A commit is rewritten when its author or committer is an agent, its
 * message carries an agent trailer, it has fixture edits, or its parent changed. Dates are preserved, so a rerun makes the same shas.
 * Returns an error string when a replay step cannot be done cleanly (the caller holds).
 */
async function replay(
  repoRoot: string,
  infos: Info[],
  person: Person,
  developer: Person | null | undefined,
  edits: FixtureEdits,
  keyFor?: (sha: string, message: string) => string | null,
  messageFor?: (sha: string, message: string) => string | null,
  /** `onto` (C4): rebuild every commit onto this base (a live remote tip), oldest first. `reauthor` (B-3): set both identity fields to `person`. */
  opts?: { onto?: string; reauthor?: (c: Info) => boolean },
): Promise<Replayed | string> {
  const map: Record<string, string> = {};
  const reauthored: string[] = [];
  let newParent: string | null = opts?.onto ?? null;
  let changed = !!opts?.onto;
  for (const c of infos) {
    const oldParent = c.parents[0]!;
    const forced = opts?.reauthor?.(c) === true;
    if (forced) reauthored.push(c.sha);
    const authorAgent = forced || isAgentIdentity(c.an, c.ae, developer, person);
    const committerAgent = forced || isAgentIdentity(c.cn, c.ce, developer, person);
    const replaced = messageFor?.(c.sha, c.message) ?? null;
    const msg = withTicketKey(cleanMessage(replaced ?? c.message), keyFor?.(c.sha, c.message));
    const dirty = msg.trimEnd() !== c.message.replace(/\r\n/g, '\n').trimEnd();
    const edit = edits[c.sha];
    const own = authorAgent || committerAgent || dirty || !!edit;
    if (!own && !changed) {
      newParent = c.sha;
      continue;
    }
    const base: string = newParent ?? oldParent;
    let tree: string;
    if (base === oldParent) {
      tree = (await git(repoRoot, ['rev-parse', `${c.sha}^{tree}`])).stdout.trim();
    } else {
      const mt = await git(repoRoot, ['merge-tree', '--write-tree', `--merge-base=${oldParent}`, base, c.sha]);
      if (mt.code !== 0) return opts?.onto ? `commit ${short(c.sha)} conflicts with the remote branch` : `commit ${short(c.sha)} no longer applies cleanly after an earlier commit was rewritten`;
      tree = mt.stdout.split('\n')[0]!.trim();
    }
    if (!SHA_RE.test(tree)) return `could not rebuild commit ${short(c.sha)}`;
    if (edit) {
      const t2 = await applyEdits(repoRoot, tree, edit);
      if (!t2) return `could not apply the fixture rewrite to commit ${short(c.sha)}`;
      tree = t2;
    }
    const env = {
      GIT_AUTHOR_NAME: authorAgent ? person.name : c.an,
      GIT_AUTHOR_EMAIL: authorAgent ? person.email : c.ae,
      GIT_AUTHOR_DATE: c.ad,
      GIT_COMMITTER_NAME: committerAgent ? person.name : c.cn,
      GIT_COMMITTER_EMAIL: committerAgent ? person.email : c.ce,
      GIT_COMMITTER_DATE: c.cd,
    };
    const made = await git(repoRoot, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', base, '-F', '-'], { env, input: msg });
    const sha = made.stdout.trim();
    if (made.code !== 0 || !SHA_RE.test(sha)) return `could not write the rebuilt commit for ${short(c.sha)}`;
    newParent = sha;
    if (sha !== c.sha) {
      map[c.sha] = sha;
      changed = true;
    }
  }
  return { tip: newParent ?? infos[infos.length - 1]!.sha, map, reauthored };
}

/**
 * H7 (C4, N13): squash a range that is ALL recorded, per card: each run of consecutive commits of one card becomes one commit with that
 * card's ticket key, the final tree of the run, the signer as author and committer, and the last commit's dates (a rerun makes the same ids).
 */
async function squashPerCard(repoRoot: string, infos: Info[], person: Person, keyOf: (sha: string) => string): Promise<Replayed | string> {
  const map: Record<string, string> = {};
  let parent = infos[0]!.parents[0]!;
  for (let i = 0; i < infos.length; ) {
    const k = keyOf(infos[i]!.sha);
    let j = i;
    while (j + 1 < infos.length && keyOf(infos[j + 1]!.sha) === k) j++;
    const group = infos.slice(i, j + 1);
    const last = group[group.length - 1]!;
    const tree = (await git(repoRoot, ['rev-parse', `${last.sha}^{tree}`])).stdout.trim();
    if (!SHA_RE.test(tree)) return `could not read commit ${short(last.sha)}`;
    const subject = cleanMessage(group[0]!.message).split('\n')[0]!.replace(/^\s*[A-Za-z][A-Za-z0-9]{0,15}-\d{1,9}:\s*/, '');
    const msg = `${k}: ${subject} (${group.length} commits squashed by Conductor)\n`;
    const env = { GIT_AUTHOR_NAME: person.name, GIT_AUTHOR_EMAIL: person.email, GIT_AUTHOR_DATE: last.ad, GIT_COMMITTER_NAME: person.name, GIT_COMMITTER_EMAIL: person.email, GIT_COMMITTER_DATE: last.cd };
    const made = await git(repoRoot, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', parent, '-F', '-'], { env, input: msg });
    const sha = made.stdout.trim();
    if (made.code !== 0 || !SHA_RE.test(sha)) return `could not write the squashed commit for ${k}`;
    for (const c of group) map[c.sha] = sha;
    parent = sha;
    i = j + 1;
  }
  return { tip: parent, map, reauthored: [] };
}

const tempRef = (remote: string, target: string): string => `refs/conductor/ship/${createHash('sha256').update(`${remote}\0${target}`).digest('hex').slice(0, 24)}`;

// ───────────────────────────── prepare ─────────────────────────────

async function defaultScan(): Promise<ScanFn | null> {
  try {
    const m = (await import('./branchscan.ts')) as unknown as { scanPushRange?: ScanFn };
    return typeof m.scanPushRange === 'function' ? m.scanPushRange : null;
  } catch {
    return null;
  }
}

/** Violations that stop a push: merge/root commits, agent identity (author AND committer), agent trailers. First one wins. */
function rangeProblem(infos: Info[], developer: Person | null | undefined, owners: Readonly<Record<string, string>>, back: Record<string, string>, signer: Person): string | null {
  for (const c of infos) {
    const who = nameOf(c.sha, owners, back);
    if (c.parents.length !== 1) return `${who} is a ${c.parents.length === 0 ? 'root' : 'merge'} commit. Conductor does not push merge commits.`;
    if (isAgentIdentity(c.an, c.ae, developer, signer) || isAgentIdentity(c.cn, c.ce, developer, signer)) return `${who} still carries an agent name as author or committer. Set git user.name/user.email to your own name.`;
    if (messageHasAgentTrailer(c.message)) return `${who} has an agent trailer in its message.`;
  }
  return null;
}

function nameOf(sha: string, owners: Readonly<Record<string, string>>, back: Record<string, string>): string {
  const key = owners[sha] ?? owners[back[sha] ?? ''];
  return key ? `${key}'s commit ${short(sha)}` : `commit ${short(sha)}`;
}

async function prepareUnlocked(input: ShipInput): Promise<PrepareResult> {
  let root: string;
  try {
    root = await realpath(input.repoRoot);
  } catch {
    return hold('The repository path is not available.');
  }
  // the checked-out branch is read ONCE, here; pushShip re-verifies it (and HEAD) immediately before the push
  const branch = await checkedOutBranch(root);
  const head = await headSha(root);
  const insp = await inspectRemote(root, input.remote);
  if (!insp.ok) return insp;
  const tipRef = (await git(root, ['rev-parse', '--verify', '--quiet', `${input.tip ?? 'HEAD'}^{commit}`])).stdout.trim();
  if (!SHA_RE.test(tipRef)) return hold('There is nothing to ship: the commit to push does not exist.');
  const owners = input.owners ?? {};
  const recorded = new Set(input.recordedShas.filter((s) => SHA_RE.test(s)));
  const dead = new Set(input.deadOwners ?? []);
  let forced = input.forceFallback === true;
  // only LIVE ls-remote tips that exist locally bound the range. A tracking ref can be stale (branch deleted or purged on the remote), and
  // excluding through it would push commits that were never scanned.
  const publishedTips: string[] = [];
  for (const s of insp.info.heads) if (SHA_RE.test(s) && !publishedTips.includes(s) && (await hasObject(root, s))) publishedTips.push(s);

  const back: Record<string, string> = {};
  const replacements: Record<string, string> = {};
  const fold = (map: Record<string, string>): void => {
    for (const [o, n] of Object.entries(map)) {
      const origin = Object.keys(replacements).find((k) => replacements[k] === o) ?? o;
      replacements[origin] = n;
      back[n] = origin;
    }
  };
  const extra: Pick<Prepared, 'leftOut' | 'squashed' | 'reauthored' | 'signedAsFallback'> = {};

  // where `tip` goes, and the commits that would leave the machine. Idempotent: the remote branch already holds `tip` (a crash after the push, a second click).
  type Placed = { t: Target; fallback: boolean; exclude: string[]; range: string[] };
  const place = async (tip: string): Promise<Placed | Hold | { published: Prepared }> => {
    const chosen = await chooseTarget(root, insp.info, branch, input.key, tip, forced, input.savedTarget);
    if (!chosen.ok) return chosen;
    const t = chosen.t;
    if (t.liveTip && (t.liveTip === tip || ((await hasObject(root, t.liveTip)) && (await isAncestor(root, tip, t.liveTip))))) {
      return { published: { sha: tip, replacements: { ...replacements }, remote: t.remote, target: t.target, checkedOut: branch, headSha: head, fallback: chosen.fallback, alreadyPublished: true, range: [], ...extra } };
    }
    const local = t.liveTip ? await hasObject(root, t.liveTip) : false;
    const exclude = t.liveTip && local ? [t.liveTip] : publishedTips;
    const range = await rangeOf(root, tip, exclude);
    if (!range) return hold('Could not work out which commits would be pushed.');
    return { t, fallback: chosen.fallback, exclude, range };
  };
  const placed = async (tip: string): Promise<{ p: Placed; infos: Info[] } | Hold | { published: Prepared }> => {
    const p = await place(tip);
    if ('published' in p || !('t' in p)) return p;
    if (p.range.length > MAX_RANGE && input.squash !== true) return hold(`More than ${MAX_RANGE} commits would be pushed. Ship holds.`);
    if (p.range.length > HARD_RANGE) return hold(`More than ${HARD_RANGE} commits would be pushed. Ship holds.`);
    const infos = await infoOf(root, p.range);
    if (!infos) return hold('Could not read the commits that would be pushed.');
    return { p, infos };
  };
  const finish = (r: { p: Placed; infos: Info[] } | Hold | { published: Prepared }): PrepareResult | null => {
    if ('published' in r) return { ok: true, prepared: r.published };
    if ('ok' in r) return r;
    return null;
  };

  let tip = tipRef;
  let cur = await placed(tip);
  const early = finish(cur);
  if (early) return early;
  let { p, infos } = cur as { p: Placed; infos: Info[] };

  // 1. identity: the developer, from the snapshot taken before any agent ran (or, engine-decided, the D4 fallback). Never a live re-read here.
  const me = input.identity ? checkPerson(input.identity.name, input.identity.email, input.developerIdentity, { fallback: input.fallbackIdentity === true }) : await live(root, input.developerIdentity);
  if (!me.ok) return hold(me.detail);
  let signer: Person = me.person;
  // B-3: a signer that itself hits the scan is unusable under D4: this push is signed as the fixed, value-free fallback
  if (input.identityHit && input.identityHit(`${signer.name}\n${signer.email}`)) signer = { ...FALLBACK_IDENTITY };
  if (isFallbackIdentity(signer.name, signer.email)) extra.signedAsFallback = true;
  const developer = input.developerIdentity;

  // UNPUBLISHED commits Conductor recorded whose subject lacks the ticket key get `KEY: ` prepended by the replay. Never a published or non-Conductor commit.
  // The owning card's key when known. A recorded commit with no known owner (e.g. a replacement sha from an earlier pass) already
  // carrying some ticket key is left alone, so a rerun never double-prefixes.
  const keyFor = (sha: string, message: string): string | null => {
    if (!recorded.has(sha) && !recorded.has(back[sha] ?? '')) return null;
    const owner = owners[sha] ?? owners[back[sha] ?? ''];
    if (owner) return owner;
    return subjectHasAnyKey(message) ? null : input.key;
  };
  // B-3: only commits the scan flagged for their identity fields, only recorded (never a commit Conductor did not make), only when they hit
  const flaggedIdentity = new Set<string>();
  const reauthor = (c: Info): boolean => !!input.identityHit && flaggedIdentity.has(c.sha) && (recorded.has(c.sha) || recorded.has(back[c.sha] ?? '')) && input.identityHit(`${c.an}\n${c.ae}\n${c.cn}\n${c.ce}`);

  // 2. every commit in the range must be one Conductor recorded (H6, H6b). Automatic Ship (C4, N9, N13): when one is not — a commit of the
  // person's, a merge, or one of a card that will never finish — ONLY this card's own commits are replayed onto the live remote base, with
  // plumbing (no index or checkout of the person's), and the copy goes only to a conductor/ name. A card that is still working is waited for.
  const notMine = (c: Info): boolean => c.parents.length !== 1 || !recorded.has(c.sha);
  if (infos.some(notMine)) {
    const waitFor = infos.find((c) => notMine(c) && c.parents.length === 1 && owners[c.sha] && !dead.has(owners[c.sha]!));
    if (!input.own || waitFor) {
      for (const c of waitFor ? [waitFor] : infos) {
        if (c.parents.length !== 1) return hold(`${nameOf(c.sha, owners, {})} is a ${c.parents.length === 0 ? 'root' : 'merge'} commit. Conductor does not push merge commits.`);
        if (!recorded.has(c.sha)) {
          if (owners[c.sha]) return hold(`Blocked by ${nameOf(c.sha, owners, {})}: its card is not finished (or was canceled), and its commit is on the branch below this one. It is pushed only once that card is done.`);
          return hold(`${nameOf(c.sha, owners, {})} is not one Conductor made. Conductor never pushes work you did not hand over. Push or move it first.`);
        }
      }
    }
    const ownSet = new Set((input.own ?? []).filter((s) => SHA_RE.test(s)));
    const mine = infos.filter((c) => c.parents.length === 1 && recorded.has(c.sha) && ownSet.has(c.sha) && subjectHasKey(c.message, input.key));
    if (!mine.length) return hold(`None of the commits that would be pushed is ${input.key}'s own, so nothing is pushed. Conductor tries again later.`);
    const base = await replayBase(root, insp.info, branch, tip);
    if (!base) return hold('There is no branch on the remote to put this card’s own commits on, so nothing is pushed. Conductor tries again later.');
    const keep = new Set(mine.map((c) => c.sha));
    extra.leftOut = infos.filter((c) => !keep.has(c.sha)).map((c) => nameOf(c.sha, owners, {})).slice(0, 20);
    const out = await replay(root, mine, signer, developer, {}, keyFor, input.messageFor, { onto: base, reauthor });
    if (typeof out === 'string') return hold(`This card’s own commits could not be put on the remote branch without a conflict (${out}). Nothing was dropped and nothing was pushed. Conductor tries again when the remote branch moves.`);
    fold(out.map);
    for (const n of Object.values(out.map)) recorded.add(n);
    tip = out.tip;
    forced = true; // N13: a replayed copy goes only to a conductor/ name
    cur = await placed(tip);
    const e2 = finish(cur);
    if (e2) return e2;
    ({ p, infos } = cur as { p: Placed; infos: Info[] });
    if (infos.some(notMine)) return hold('The replayed commits still include one Conductor did not make, so nothing is pushed.');
  }

  // 3. H7: more than 500 commits, all recorded: squash per card (each pushed commit keeps its own ticket key). Never over a foreign commit.
  if (infos.length > MAX_RANGE) {
    if (infos.some(notMine)) return hold(`More than ${MAX_RANGE} commits would be pushed and not all of them are Conductor’s, so they are not squashed. Ship holds.`);
    for (const c of infos) for (const pub of publishedTips) if (pub === c.sha || (await isAncestor(root, c.sha, pub))) return hold(`${nameOf(c.sha, owners, back)} is already on the remote, so it cannot be squashed.`);
    const keyOf = (sha: string): string => owners[sha] ?? owners[back[sha] ?? ''] ?? input.key;
    const sq = await squashPerCard(root, infos, signer, keyOf);
    if (typeof sq === 'string') return hold(sq);
    fold(sq.map);
    for (const n of Object.values(sq.map)) recorded.add(n);
    extra.squashed = infos.length;
    tip = sq.tip;
    cur = await placed(tip);
    const e3 = finish(cur);
    if (e3) return e3;
    ({ p, infos } = cur as { p: Placed; infos: Info[] });
  }
  const t = p.t;
  const exclude = p.exclude;

  // 4. reauthor + message cleanup. Only commits that need it; only unpublished ones; never the checked-out branch.
  const lacksKey = (c: Info): boolean => {
    const k = keyFor(c.sha, c.message);
    return !!k && TICKET_KEY_RE.test(k) && !subjectHasKey(c.message, k);
  };
  const needs = (list: Info[]): Info[] => list.filter((c) => isAgentIdentity(c.an, c.ae, developer, signer) || isAgentIdentity(c.cn, c.ce, developer, signer) || messageHasAgentTrailer(c.message) || lacksKey(c));
  let finalTip = tip;
  const rewrite = async (edits: FixtureEdits): Promise<string | null> => {
    const pending = needs(infos).concat(infos.filter((c) => edits[c.sha] || reauthor(c)));
    for (const c of pending) {
      for (const pub of publishedTips) if (pub === c.sha || (await isAncestor(root, c.sha, pub))) return `${nameOf(c.sha, owners, back)} is already on the remote, so it cannot be rewritten.`;
    }
    const out = await replay(root, infos, signer, developer, edits, keyFor, input.messageFor, { reauthor });
    if (typeof out === 'string') return out;
    if (out.reauthored.length) extra.reauthored = [...new Set([...(extra.reauthored ?? []), ...out.reauthored.map(short)])];
    fold(out.map);
    for (const n of Object.values(out.map)) if (recorded.has(back[n] ?? '')) recorded.add(n);
    finalTip = out.tip;
    const again = await rangeOf(root, finalTip, exclude);
    const info2 = again ? await infoOf(root, again) : null;
    if (!info2) return 'Could not re-read the commits after rewriting them.';
    infos = info2;
    return null;
  };
  if (needs(infos).length) {
    const err = await rewrite({});
    if (err) return hold(err);
  }
  let problem = rangeProblem(infos, developer, owners, back, signer);
  if (problem) return hold(problem);

  // 5. scan the final range (the range that is pushed). Fail closed: an unavailable scanner is a hold.
  const scan = input.scan ?? (await defaultScan());
  if (!scan) return hold('The push scan is not available, so nothing is pushed.');
  const runScan = async (): Promise<ScanResult> => {
    try {
      return await scan({ repoRoot: root, tip: finalTip, excludeTips: exclude, envEntries: input.envEntries ?? [], ...(input.maxCommitBytes ? { maxCommitBytes: input.maxCommitBytes } : {}) });
    } catch (e) {
      return { ok: false, reason: `the scan failed to run (${e instanceof Error ? e.message.slice(0, 120) : 'error'})`, commits: [], files: [] };
    }
  };
  let scanned = await runScan();
  if (!scanned.ok && input.fixtureRewrite) {
    // B-3: the scan named the identity fields of these commits
    if (input.identityHit && scanned.files.includes('(commit message or author fields)')) {
      for (const sh of scanned.commits) {
        const full = (await git(root, ['rev-parse', '--verify', '--quiet', `${sh}^{commit}`])).stdout.trim();
        if (SHA_RE.test(full)) flaggedIdentity.add(full);
      }
    }
    // fixup the introducing Conductor-only commit; the secret commit leaves the range
    let edits: FixtureEdits | null = null;
    try {
      edits = await input.fixtureRewrite({ repoRoot: root, reason: redact(scanned.reason), commits: scanned.commits, files: scanned.files, range: infos.map((c) => c.sha), unscannable: scanned.unscannable ?? [] });
    } catch {
      edits = null;
    }
    const inRange = new Set(infos.map((c) => c.sha));
    if (edits && Object.keys(edits).length && Object.keys(edits).every((s) => inRange.has(s))) {
      const err = await rewrite(edits);
      if (err) return hold(err);
      problem = rangeProblem(infos, developer, owners, back, signer);
      if (problem) return hold(problem);
      scanned = await runScan();
    }
  }
  if (!scanned.ok) {
    const names = scanned.commits.slice(0, 5).map((s) => nameOf(s, owners, back));
    return hold(`Blocked by ${names.length ? names.join(', ') : 'the push scan'}: ${scanned.reason}`, scanned.files.length > 0 ? 'scan_findings' : 'other');
  }

  // 6. the sha that was scanned is the sha that is pushed
  const again = (await git(root, ['rev-parse', '--verify', '--quiet', `${finalTip}^{commit}`])).stdout.trim();
  if (again !== finalTip) return hold('The commit to push changed while it was being checked. Nothing was pushed.');
  const ref = await git(root, ['update-ref', tempRef(t.remote, t.target), finalTip]);
  if (ref.code !== 0) return hold('Could not record the commit to push.');
  return { ok: true, prepared: { sha: finalTip, replacements, remote: t.remote, target: t.target, checkedOut: branch, headSha: head, fallback: p.fallback, alreadyPublished: false, range: infos.map((c) => c.sha), ...extra } };
}

/**
 * C4: the base a replay goes onto, always a LIVE remote tip that exists locally (never a tracking ref): the checked-out branch's, else the
 * remote default branch's, else the newest live branch tip the commit already builds on.
 */
async function replayBase(root: string, info: RemoteInfo, branch: string | null, tip: string): Promise<string | null> {
  const cands = [branch ? info.refs.get(`refs/heads/${branch}`) : undefined, info.defaultRef ? info.refs.get(info.defaultRef) : undefined];
  for (const c of cands) if (c && SHA_RE.test(c) && (await hasObject(root, c))) return c;
  let best: string | null = null;
  for (const h of info.heads) {
    if (!SHA_RE.test(h) || !(await hasObject(root, h)) || !(await isAncestor(root, h, tip))) continue;
    if (!best || (await isAncestor(root, best, h))) best = h;
  }
  return best;
}

async function live(root: string, dev: Person | null | undefined): Promise<ReturnType<typeof checkPerson>> {
  const name = (await git(root, ['config', '--get', 'user.name'])).stdout.trim();
  const email = (await git(root, ['config', '--get', 'user.email'])).stdout.trim();
  return checkPerson(name, email, dev);
}

/**
 * Re-run the push scan over the commits that would leave the machine, for callers that just changed commits (the Stuck resolver after an exclude,
 * rewrite or revert). Same range rule as prepareShip (bounded by the live remote tip of the checked-out branch, else every published head that exists
 * locally) and fail-closed: an unavailable scanner, an unreachable remote or a scan that throws is { ok: false }.
 */
export async function rescanRange(input: { repoRoot: string; remote: string; tip: string; envEntries?: EnvEntry[]; maxCommitBytes?: number; scan?: ScanFn }): Promise<ScanResult> {
  const fail = (reason: string): ScanResult => ({ ok: false, reason: redact(reason).slice(0, 300), commits: [], files: [] });
  let root: string;
  try {
    root = await realpath(input.repoRoot);
  } catch {
    return fail('the repository path is not available');
  }
  if (!SHA_RE.test(input.tip) || !(await hasObject(root, input.tip))) return fail('the commit to scan does not exist');
  const insp = await inspectRemote(root, input.remote);
  if (!insp.ok) return fail(insp.hold.reason);
  const branch = await checkedOutBranch(root);
  const own = branch ? insp.info.refs.get(`refs/heads/${branch}`) : undefined;
  const exclude: string[] = [];
  if (own && (await hasObject(root, own))) exclude.push(own);
  else for (const h of insp.info.heads) if (await hasObject(root, h)) exclude.push(h);
  const scan = input.scan ?? (await defaultScan());
  if (!scan) return fail('the push scan is not available');
  try {
    return await scan({ repoRoot: root, tip: input.tip, excludeTips: exclude, envEntries: input.envEntries ?? [], ...(input.maxCommitBytes ? { maxCommitBytes: input.maxCommitBytes } : {}) });
  } catch (e) {
    return fail(`the scan failed to run (${e instanceof Error ? e.message.slice(0, 120) : 'error'})`);
  }
}

// ───────────────────────────── push ─────────────────────────────

/** The one pinned argv. Exported for the argv test; `-c` options come BEFORE `push`. */
export function pushArgv(remote: string, sha: string, target: string): string[] {
  return [
    '-c', 'push.pushOption=', '-c', 'push.default=nothing', '-c', 'push.followTags=false',
    'push', '--no-force-with-lease', '--no-follow-tags', '--no-recurse-submodules', '--no-tags',
    remote, `${sha}:refs/heads/${target}`,
  ];
}

async function pushUnlocked(input: PushInput): Promise<PushResult> {
  let root: string;
  try {
    root = await realpath(input.repoRoot);
  } catch {
    return hold('The repository path is not available.');
  }
  const sha = input.sha;
  if (!SHA_RE.test(sha)) return hold('The commit to push is not a valid commit id.');
  const fallback = input.target.startsWith('conductor/') && input.target !== input.checkedOut;
  const v = await validateTarget(root, input.remote, input.target, fallback);
  if (!v.ok) return v;
  const t = v.t;
  const now = (await git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])).stdout.trim();
  if (now !== sha) return hold('The commit to push is not in this repository. Nothing was pushed.');
  const prepared = (await git(root, ['rev-parse', '--verify', '--quiet', tempRef(t.remote, t.target)])).stdout.trim();
  if (prepared !== sha) return hold('That commit was not the one that passed the push scan. Nothing was pushed.');
  if (t.liveTip && (t.liveTip === sha || ((await hasObject(root, t.liveTip)) && (await isAncestor(root, sha, t.liveTip))))) return { ok: true, sha, pushed: false };
  // immediately before the push: the checked-out branch and HEAD are what prepare saw (the user switched, committed or reset => hold, retry later)
  if ((await checkedOutBranch(root)) !== input.checkedOut || (await headSha(root)) !== input.headSha) return hold('The checked-out branch or its tip changed while the push was being prepared. Nothing was pushed. Conductor tries again later.');
  if (t.liveTip && !(t.liveTip === sha || ((await hasObject(root, t.liveTip)) && (await isAncestor(root, t.liveTip, sha))))) return hold('The remote branch moved and the push is no longer a fast-forward. Nothing was forced. Conductor tries again later.');
  const out = await git(root, pushArgv(t.remote, sha, t.target), { timeoutMs: PUSH_TIMEOUT_MS });
  if (out.code !== 0) {
    const why = sanitize(`${out.stderr}\n${out.stdout}`, t.urls);
    if (/non-fast-forward|fetch first|rejected/i.test(why)) return hold(`The remote branch has commits Conductor does not have, so it is not a fast-forward. Nothing was forced. ${why}`);
    return hold(out.timedOut ? 'The push timed out.' : why ? `The push did not finish: ${why}` : 'The push did not finish.');
  }
  return { ok: true, sha, pushed: true };
}

// ───────────────────────────── public API (serialized per repo) ─────────────────────────────

export async function prepareShip(input: ShipInput): Promise<PrepareResult> {
  return withRepoLock(await keyOf(input.repoRoot), () => prepareUnlocked(input));
}

export async function pushShip(input: PushInput): Promise<PushResult> {
  return withRepoLock(await keyOf(input.repoRoot), () => pushUnlocked(input));
}

/**
 * Prepare, let the engine persist (`persist` runs after the scan and BEFORE the push; if it throws, nothing is pushed), then push.
 * `replacements` and `sha` are in `prepared`.
 */
export async function ship(input: ShipInput & { persist?: (p: Prepared) => Promise<void> | void }): Promise<({ ok: true; prepared: Prepared; pushed: boolean } | Hold)> {
  return withRepoLock(await keyOf(input.repoRoot), async () => {
    const prep = await prepareUnlocked(input);
    if (!prep.ok) return prep;
    if (input.persist) {
      try {
        await input.persist(prep.prepared);
      } catch {
        return hold('Could not record the commit to push, so nothing was pushed.');
      }
    }
    if (prep.prepared.alreadyPublished) return { ok: true, prepared: prep.prepared, pushed: false };
    if (input.beforePush) {
      let why: string | null;
      try {
        why = await input.beforePush();
      } catch {
        why = 'The last check before pushing could not run.';
      }
      if (why) return hold(why);
    }
    const res = await pushUnlocked({ repoRoot: input.repoRoot, remote: input.remote, target: prep.prepared.target, sha: prep.prepared.sha, checkedOut: prep.prepared.checkedOut, headSha: prep.prepared.headSha });
    if (!res.ok) return res;
    return { ok: true, prepared: prep.prepared, pushed: res.pushed };
  });
}

async function keyOf(repoRoot: string): Promise<string> {
  try {
    return await realpath(repoRoot);
  } catch {
    return repoRoot;
  }
}
