// Slice B (no-human-stops plan Rev 2 items 11–12; Security N10, N11; Reviewer R4, A3-1): strip a secret BEFORE it is landed.
// Engine code only. The build folder's OWN commits (from the attempt base, the tip of the person's branch when the folder was opened)
// are rebuilt with plumbing (Reviewer R4): a flagged file takes its fixed tip content in every commit (the fix is folded into the commit
// that introduced the value), a secret-style or too-large file is left out, a file whose NAME carries a value is renamed, a message or
// author field that carries one is replaced with a fixed one. Nothing is ever rewritten that is on the person's branch, on any local or
// remote branch or tag (N10). The scan stays the only gate: the rebuilt range is scanned again and must pass (N11).

import { createHash } from 'node:crypto';
import { git } from '../git/exec.ts';
import { applyEdits, safeEditPath, type FixtureEdits } from '../git/ship.ts';
import { FINDING, scanRangeFindings, scanTextHit, type ScanEnvEntry } from '../git/branchscan.ts';

const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_RANGE = 200;

export interface Hit {
  sha: string;
  file: string;
  what: string;
}
export type PathAction = 'tip' | 'drop' | { rename: string };
export interface FoldPlan {
  paths: Record<string, PathAction>;
  /** Replace the message and the author/committer of every rebuilt commit (a value was found in those fields). */
  meta?: { message: string; name: string; email: string };
}

/** The build folder's own commits `base..head` with structured findings (fail closed: a scan error is `ok: false`). */
export async function ownFindings(cwd: string, base: string, head: string, entries: readonly ScanEnvEntry[]): Promise<{ ok: true; hits: Hit[]; truncated: boolean } | { ok: false; why: string }> {
  if (!SHA_RE.test(base) || !SHA_RE.test(head)) return { ok: false, why: 'the commit range is not usable' };
  if (base === head) return { ok: true, hits: [], truncated: false };
  const r = await scanRangeFindings(cwd, head, [base], entries);
  return r.ok ? { ok: true, hits: r.findings, truncated: r.truncated } : { ok: false, why: r.reason };
}

/** 1-based line numbers in `text` that the scan hits (file:line for the builder's fix task; the value itself is never returned). */
export function hitLines(text: string, entries: readonly ScanEnvEntry[]): number[] {
  const out: number[] = [];
  text.split('\n').forEach((l, i) => {
    if (scanTextHit(l, entries)) out.push(i + 1);
  });
  return out.slice(0, 20);
}

async function show(cwd: string, rev: string, path: string): Promise<string | null> {
  const r = await git(cwd, ['show', `${rev}:${path}`], { maxBytes: 5 * 1024 * 1024 });
  if (r.code !== 0 || r.stdoutTruncated || r.stdout.includes('\0')) return null;
  return r.stdout;
}
async function exists(cwd: string, rev: string, path: string): Promise<boolean> {
  return (await git(cwd, ['cat-file', '-e', `${rev}:${path}`])).code === 0;
}

/** Paths in `sha` whose NAME carries a value the scan hits (the scan only says "a file name"; the names are found here, never shown). */
export async function secretNamedPaths(cwd: string, sha: string, entries: readonly ScanEnvEntry[]): Promise<string[]> {
  const r = await git(cwd, ['diff-tree', '-r', '--root', '--no-commit-id', '--no-renames', '--name-only', '-z', sha], { maxBytes: 8 * 1024 * 1024 });
  if (r.code !== 0) return [];
  return r.stdout.split('\0').filter((p) => p && scanTextHit(p, entries));
}

/** A neutral replacement name next to the original (keeps a plain extension): `renamed-by-conductor-<hash>.<ext>`. */
export function safeName(path: string): string {
  const i = path.lastIndexOf('/');
  const dir = i >= 0 ? path.slice(0, i + 1) : '';
  const base = i >= 0 ? path.slice(i + 1) : path;
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(base)?.[1];
  const h = createHash('sha256').update(path).digest('hex').slice(0, 10);
  return `${dir}renamed-by-conductor-${h}${ext ? `.${ext}` : ''}`;
}

/**
 * N10: a commit may be rewritten only when it is on NO branch, remote-tracking branch or tag, and not on the person's checked-out HEAD.
 * Returns a reason when any commit of the range is protected.
 */
export async function protectedCommit(cwd: string, range: readonly string[], personHead: string): Promise<string | null> {
  if (!SHA_RE.test(personHead)) return 'your checked-out commit could not be read';
  for (const c of range) {
    if ((await git(cwd, ['merge-base', '--is-ancestor', c, personHead])).code === 0) return `commit ${c.slice(0, 8)} is on your checked-out branch`;
    const refs = await git(cwd, ['for-each-ref', '--format=%(refname)', '--contains', c, 'refs/heads', 'refs/remotes', 'refs/tags']);
    if (refs.code !== 0) return 'the branches containing a commit could not be listed';
    if (refs.stdout.trim()) return `commit ${c.slice(0, 8)} is on a branch or a remote`;
  }
  return null;
}

/**
 * Rebuild `base..head` (oldest first) with plumbing, applying `plan` to every commit. A commit that becomes empty is dropped. Returns the
 * new tip (it equals `base` when nothing is left). The folder's checkout, index and every ref are untouched.
 */
export async function foldRange(cwd: string, base: string, head: string, plan: FoldPlan, personHead: string): Promise<{ ok: true; tip: string } | { ok: false; why: string }> {
  if (!SHA_RE.test(base) || !SHA_RE.test(head)) return { ok: false, why: 'the commit range is not usable' };
  const listed = await git(cwd, ['rev-list', '--topo-order', '--reverse', '--parents', `--max-count=${MAX_RANGE + 1}`, head, '--not', base]);
  if (listed.code !== 0) return { ok: false, why: 'the commit range could not be listed' };
  const rows = listed.stdout.split('\n').map((l) => l.trim().split(' ')).filter((x) => x[0]);
  if (!rows.length || rows.length > MAX_RANGE) return { ok: false, why: 'the commit range is empty or too long' };
  if (rows.some((x) => x.length !== 2)) return { ok: false, why: 'the range holds a merge or root commit' };
  const range = rows.map((x) => x[0]!);
  // Security B-1: the person's HEAD must be known; an unreadable one never skips the check (fail closed)
  if (!SHA_RE.test(personHead)) return { ok: false, why: 'your checked-out commit could not be read, so nothing is rewritten' };
  const guard = await protectedCommit(cwd, range, personHead);
  if (guard) return { ok: false, why: `${guard}, so it is never rewritten` };
  for (const p of Object.keys(plan.paths)) if (!safeEditPath(p)) return { ok: false, why: 'a flagged path cannot be edited safely' };
  // a flagged file takes its content at the (fixed) head in EVERY commit: the fix is folded into the commit that introduced the value
  const tipContent: Record<string, string | null> = {};
  for (const [p, a] of Object.entries(plan.paths)) {
    if (a !== 'tip') continue;
    if (!(await exists(cwd, head, p))) tipContent[p] = null;
    else {
      const t = await show(cwd, head, p);
      if (t === null) return { ok: false, why: 'a flagged file is not text' };
      tipContent[p] = t;
    }
  }
  let parent = base;
  for (const c of range) {
    const edits: Record<string, string | null> = {};
    for (const [p, a] of Object.entries(plan.paths)) {
      const here = await exists(cwd, c, p);
      if (a === 'tip') {
        if (here) edits[p] = tipContent[p]!; // null = gone at head: gone everywhere
      } else if (a === 'drop') {
        if (here) edits[p] = null;
      } else if (here) {
        const t = await show(cwd, c, p);
        if (t === null) return { ok: false, why: 'a file to rename is not text' };
        if (!safeEditPath(a.rename)) return { ok: false, why: 'the new file name cannot be used' };
        edits[p] = null;
        edits[a.rename] = t;
      }
    }
    const treeNow = (await git(cwd, ['rev-parse', `${c}^{tree}`])).stdout.trim();
    if (!SHA_RE.test(treeNow)) return { ok: false, why: 'a commit tree could not be read' };
    const tree = Object.keys(edits).length ? await applyEdits(cwd, treeNow, edits) : treeNow;
    if (!tree) return { ok: false, why: 'the files could not be changed in a commit' };
    const parentTree = (await git(cwd, ['rev-parse', `${parent}^{tree}`])).stdout.trim();
    if (tree === parentTree) continue; // the fix commit (and any commit left empty) drops out
    const info = await git(cwd, ['log', '--no-walk', '--no-color', '--format=%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%B', c]);
    const f = info.stdout.replace(/\n$/, '').split('\x1f');
    if (info.code !== 0 || f.length < 7) return { ok: false, why: 'a commit could not be read' };
    const env = plan.meta
      ? { GIT_AUTHOR_NAME: plan.meta.name, GIT_AUTHOR_EMAIL: plan.meta.email, GIT_AUTHOR_DATE: f[2]!, GIT_COMMITTER_NAME: plan.meta.name, GIT_COMMITTER_EMAIL: plan.meta.email, GIT_COMMITTER_DATE: f[5]! }
      : { GIT_AUTHOR_NAME: f[0]!, GIT_AUTHOR_EMAIL: f[1]!, GIT_AUTHOR_DATE: f[2]!, GIT_COMMITTER_NAME: f[3]!, GIT_COMMITTER_EMAIL: f[4]!, GIT_COMMITTER_DATE: f[5]! };
    const message = plan.meta ? plan.meta.message : f.slice(6).join('\x1f');
    const made = await git(cwd, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', parent, '-F', '-'], { env, input: message });
    const sha = made.stdout.trim();
    if (made.code !== 0 || !SHA_RE.test(sha)) return { ok: false, why: 'a rebuilt commit could not be written' };
    parent = sha;
  }
  return { ok: true, tip: parent };
}

/** The fold plan for the folder's own findings (the head content of flagged files must already be clean). */
export async function planFor(cwd: string, hits: readonly Hit[], entries: readonly ScanEnvEntry[], meta: FoldPlan['meta']): Promise<{ ok: true; plan: FoldPlan; large: string[] } | { ok: false; why: string }> {
  const paths: Record<string, PathAction> = {};
  const large: string[] = [];
  let metaHit = false;
  for (const h of hits) {
    if (h.file === FINDING.merge || h.file === FINDING.unknown) return { ok: false, why: 'a merge commit or an unreadable change cannot be stripped' };
    if (h.file === FINDING.meta) metaHit = true;
    else if (h.file === FINDING.nameValue) for (const p of await secretNamedPaths(cwd, h.sha, entries)) paths[p] = { rename: safeName(p) };
    else if (h.what === FINDING.large) {
      paths[h.file] = 'drop';
      large.push(h.file);
    } else if (h.what === FINDING.secretName) paths[h.file] = 'drop';
    else if (!(h.file in paths)) paths[h.file] = 'tip';
  }
  return { ok: true, plan: { paths, ...(metaHit ? { meta } : {}) }, large };
}

/**
 * Slice B item 12 (Reviewer B-1): the edits that keep a scanned value out of what Ship pushes, over the push `range` (oldest first). A flagged
 * file takes the local TIP's content in every pushed commit when that blob scans clean (the card's legitimate edits are kept); otherwise
 * its content at the RANGE BASE (the parent of the oldest pushed commit: what the remote already has), or it is left out when it did not
 * exist there. A file name that carries a value is renamed; a commit whose message carries one gets an (empty) edit so the replay replaces
 * its message. `dropped` names the files whose edits are NOT pushed (for the card note).
 */
export async function shipExcludeEdits(
  repoRoot: string,
  ctx: { commits: string[]; files: string[]; range: string[]; unscannable?: string[] },
  entries: readonly ScanEnvEntry[],
): Promise<{ edits: FixtureEdits | null; dropped: string[]; kept: string[] }> {
  const range = ctx.range.filter((x) => SHA_RE.test(x));
  if (!range.length) return { edits: null, dropped: [], kept: [] };
  const anchor = (await git(repoRoot, ['rev-parse', '--verify', '--quiet', `${range[0]}^`])).stdout.trim();
  const tip = range[range.length - 1]!;
  const real = ctx.files.filter((f) => !f.startsWith('('));
  const named = ctx.files.includes(FINDING.nameValue);
  const meta = ctx.files.includes(FINDING.meta);
  const flagged = new Set<string>();
  for (const sh of ctx.commits) {
    const full = (await git(repoRoot, ['rev-parse', '--verify', '--quiet', `${sh}^{commit}`])).stdout.trim();
    if (SHA_RE.test(full)) flagged.add(full);
  }
  const target: Record<string, string | null> = {};
  const dropped: string[] = [];
  const kept: string[] = [];
  const unscannable = new Set(ctx.unscannable ?? []);
  for (const p of real) {
    // Reviewer R5: a file too large to scan is never kept from the tip (it would be too large again): it is pushed as it was before
    const atTip = !unscannable.has(p) && (await exists(repoRoot, tip, p)) ? await show(repoRoot, tip, p) : null;
    if (atTip !== null && !scanTextHit(atTip, entries)) {
      target[p] = atTip; // the tip is clean: every pushed commit carries the fixed content, the card's edits included
      kept.push(p);
      continue;
    }
    target[p] = SHA_RE.test(anchor) && (await exists(repoRoot, anchor, p)) ? await show(repoRoot, anchor, p) : null;
    dropped.push(p);
  }
  const edits: FixtureEdits = {};
  for (const sha of range) {
    for (const p of real) if (await exists(repoRoot, sha, p)) (edits[sha] ??= {})[p] = target[p] ?? null;
    if (named) {
      for (const p of await secretNamedPaths(repoRoot, sha, entries)) {
        const at = await show(repoRoot, sha, p);
        if (at === null) continue;
        (edits[sha] ??= {})[p] = null;
        edits[sha]![safeName(p)] = at;
      }
    }
    if (meta && flagged.has(sha)) edits[sha] ??= {}; // the replay replaces the message (messageFor)
  }
  return { edits: Object.keys(edits).length ? edits : null, dropped, kept };
}
