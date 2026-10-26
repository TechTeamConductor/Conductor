/**
 * Git worktree layer: repo validation, isolated worktrees, dependency install, commit hygiene, diff + scope guard,
 * backup refs (C5), resets, ancestor-instruction scan, builder no-push environment and Cursor deny-rule guard.
 *
 * Erasable TypeScript only; node:* built-ins only; argv-only git calls.
 */
import { ensureRealDir, safeWriteInside } from '../fsutil.ts';
import { access, appendFile, chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { constants as fsc, existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { RepoConfig } from '../types.ts';
import { conductorHome } from '../paths.ts';
import { looksSecret, loadEnvSecrets, redact } from '../redact.ts';
import { sha256, tail } from '../util.ts';
import { git, gitOk, GitError, run, safeEnv } from './exec.ts';
import { testOrFixturePath } from './fixture-hold.ts';

// ───────────────────────────── small helpers ─────────────────────────────

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_REV_RE = /^[^\s\0-]\S*$/; // no whitespace, must not start with '-'
const CONDUCTOR_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Conductor',
  GIT_AUTHOR_EMAIL: 'conductor@localhost',
  GIT_COMMITTER_NAME: 'Conductor',
  GIT_COMMITTER_EMAIL: 'conductor@localhost',
};

function assertKey(key: string): void {
  if (typeof key !== 'string' || !KEY_RE.test(key) || key.includes('..') || key.endsWith('.') || key.endsWith('.lock')) {
    throw new Error(`invalid run key ${JSON.stringify(key)} (expected letters, digits, '.', '_' or '-')`);
  }
}
function assertRev(rev: string, what = 'revision'): void {
  if (typeof rev !== 'string' || rev.length === 0 || !SAFE_REV_RE.test(rev) || rev.includes('\0')) {
    throw new Error(`invalid ${what} ${JSON.stringify(String(rev).slice(0, 80))}`);
  }
}

/**
 * v2-wide namespace (review K5): branches, base/backup refs and the default worktree folder are all DISTINCT from v1's
 * (`conductor/…`, `refs/conductor/…`, `.conductor-worktrees`), so v1 and v2 can run on the same repository — even for the same
 * card key — without ever sharing or deleting each other's checkout, branch or refs.
 */
export const BRANCH_PREFIX = 'conductor-v2/';
export const REF_PREFIX = 'refs/conductor-v2/';
export const DEFAULT_WORKTREE_DIR = '.conductor-v2-worktrees';
export const branchFor = (key: string): string => `${BRANCH_PREFIX}${key.toLowerCase()}`;
export const baseRefFor = (key: string): string => `${REF_PREFIX}${key}/base`;

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

/** realpath that tolerates a not-yet-existing tail (resolves the deepest existing ancestor). */
async function realpathLoose(p: string): Promise<string> {
  const abs = resolve(p);
  try {
    return await realpath(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(await realpathLoose(parent), basename(abs));
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function topLevel(worktree: string): Promise<string> {
  return gitOk(worktree, ['rev-parse', '--show-toplevel']);
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  const r = await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.code === 0;
}
async function resolveCommit(cwd: string, ref: string): Promise<string> {
  assertRev(ref);
  const r = await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (r.code !== 0 || !r.stdout.trim()) throw new Error(`cannot resolve ${JSON.stringify(ref)} to a commit in ${cwd}`);
  return r.stdout.trim();
}

// ───────────────────────────── per-repo mutex ─────────────────────────────

const repoLocks = new Map<string, Promise<void>>();

/** In-process mutex keyed by an arbitrary string (the repo realpath). FIFO; a throwing task never wedges the queue. */
export async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => mine);
  repoLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(key) === chained) repoLocks.delete(key);
  }
}

// ───────────────────────────── inspectRepo ─────────────────────────────

export interface RepoInfo {
  root: string;
  head: string;
  currentBranch: string | null;
  remotes: string[];
  defaultBranch: string;
}

export async function inspectRepo(path: string): Promise<RepoInfo> {
  if (typeof path !== 'string' || path.trim() === '') throw new Error('repository path is empty');
  let real: string;
  try {
    real = await realpath(resolve(path));
  } catch {
    throw new Error(`path does not exist: ${path}`);
  }
  const st = await stat(real);
  if (!st.isDirectory()) throw new Error(`not a directory: ${path}`);
  if (real === '/' || dirname(real) === real) throw new Error('refusing to use "/" as a repository');

  const homes = new Set<string>();
  for (const h of [process.env.HOME, homedir()]) if (h) homes.add(await realpathLoose(h));
  if (homes.has(real)) throw new Error('refusing to use the home directory as a repository');

  const condHomes = new Set<string>();
  for (const c of [conductorHome(), join(homedir(), '.conductor'), join(homedir(), '.conductor-v2')]) condHomes.add(await realpathLoose(c));
  for (const c of condHomes) {
    if (isInside(c, real)) throw new Error(`refusing to use a path inside the Conductor home (${c})`);
  }

  const bare = await git(real, ['rev-parse', '--is-bare-repository']);
  if (bare.code !== 0) throw new Error(`not a git repository: ${path}`);
  if (bare.stdout.trim() === 'true') throw new Error(`bare repositories are not supported (no work tree): ${path}`);
  const inside = await git(real, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') throw new Error(`not inside a git work tree: ${path}`);

  const topRaw = await gitOk(real, ['rev-parse', '--show-toplevel']);
  const top = await realpath(topRaw);
  if (top !== real) throw new Error(`path is not the repository root (root is ${top}): ${path}`);

  const headRes = await git(real, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (headRes.code !== 0 || !headRes.stdout.trim()) throw new Error(`repository has no commits yet: ${path}`);
  const head = headRes.stdout.trim();

  const br = await git(real, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const currentBranch = br.code === 0 && br.stdout.trim() ? br.stdout.trim() : null;
  const remotes = (await gitOk(real, ['remote'])).split('\n').map((s) => s.trim()).filter(Boolean);
  const defaultBranch = await detectDefaultBranch(real, currentBranch);
  return { root: real, head, currentBranch, remotes, defaultBranch };
}

async function detectDefaultBranch(root: string, currentBranch: string | null): Promise<string> {
  const o = await git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (o.code === 0) {
    const name = o.stdout.trim().replace(/^origin\//, '');
    if (name) {
      if (await refExists(root, `refs/heads/${name}`)) return name;
      if (await refExists(root, `refs/remotes/origin/${name}`)) return `origin/${name}`;
    }
  }
  for (const c of ['main', 'master']) {
    if (await refExists(root, `refs/heads/${c}`)) return c;
  }
  return currentBranch ?? 'HEAD';
}

// ───────────────────────────── worktree listing ─────────────────────────────

export interface WorktreeInfo {
  path: string;
  head: string | null;
  branch: string | null; // full ref, e.g. refs/heads/conductor-v2/eng-1
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  bare: boolean;
}

export async function listWorktrees(repoRoot: string): Promise<WorktreeInfo[]> {
  const r = await git(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
  if (r.code !== 0) throw new GitError(`git worktree list failed: ${redact(r.stderr)}`, r.code, r.stderr, ['worktree', 'list']);
  const blocks: string[][] = [];
  let cur: string[] = [];
  for (const f of r.stdout.split('\0')) {
    if (f === '') {
      if (cur.length) blocks.push(cur);
      cur = [];
    } else cur.push(f);
  }
  if (cur.length) blocks.push(cur);
  const out: WorktreeInfo[] = [];
  for (const b of blocks) {
    const info: WorktreeInfo = { path: '', head: null, branch: null, detached: false, locked: false, prunable: false, bare: false };
    for (const f of b) {
      if (f.startsWith('worktree ')) info.path = f.slice(9);
      else if (f.startsWith('HEAD ')) info.head = f.slice(5);
      else if (f.startsWith('branch ')) info.branch = f.slice(7);
      else if (f === 'detached') info.detached = true;
      else if (f === 'bare') info.bare = true;
      else if (f === 'locked' || f.startsWith('locked ')) info.locked = true;
      else if (f === 'prunable' || f.startsWith('prunable ')) info.prunable = true;
    }
    if (info.path) out.push(info);
  }
  return out;
}

// ───────────────────────────── exclude + copyFiles ─────────────────────────────

/** Resolve the SHARED exclude file (`info/exclude` lives in the common git dir, so it applies to every worktree). */
async function sharedExcludePath(repoRoot: string): Promise<string> {
  const p = await gitOk(repoRoot, ['rev-parse', '--git-path', 'info/exclude']);
  return resolve(repoRoot, p);
}

/** Append missing patterns to the shared exclude file. Idempotent. */
export async function addToSharedExclude(repoRoot: string, patterns: string[]): Promise<string[]> {
  const file = await sharedExcludePath(repoRoot);
  await mkdir(dirname(file), { recursive: true });
  let current = '';
  try {
    current = await readFile(file, 'utf8');
  } catch {
    /* not there yet */
  }
  const have = new Set(current.split(/\r?\n/).map((l) => l.trim()));
  const missing = [...new Set(patterns)].filter((p) => !have.has(p));
  if (missing.length === 0) return [];
  let add = '';
  if (current.length > 0 && !current.endsWith('\n')) add += '\n';
  if (!have.has('# conductor')) add += '# conductor\n';
  add += missing.join('\n') + '\n';
  await appendFile(file, add);
  return missing;
}

function validateCopyFile(rel: string): string {
  if (typeof rel !== 'string' || rel.trim() === '' || rel.includes('\0')) throw new Error(`invalid copyFiles entry ${JSON.stringify(rel)}`);
  if (isAbsolute(rel) || rel.startsWith('~')) throw new Error(`copyFiles entry must be relative to the repository: ${rel}`);
  const segs = rel.split(/[\\/]+/).filter((s) => s !== '' && s !== '.');
  if (segs.length === 0) throw new Error(`invalid copyFiles entry ${JSON.stringify(rel)}`);
  if (segs.includes('..')) throw new Error(`copyFiles entry escapes the repository (contains ".."): ${rel}`);
  if (segs[0] === '.git') throw new Error(`copyFiles entry may not touch .git: ${rel}`);
  return segs.join('/');
}

async function copyUntrackedFiles(
  repoRoot: string,
  wt: string,
  files: string[],
): Promise<{ copied: string[]; skipped: { file: string; reason: string }[]; present: string[] }> {
  const copied: string[] = [];
  const skipped: { file: string; reason: string }[] = [];
  const present: string[] = []; // untracked files that exist in the worktree (copied now or earlier)
  const realRepo = await realpath(repoRoot);
  const realWt = await realpath(wt);
  for (const rel of files) {
    const src = join(repoRoot, rel);
    let st;
    try {
      st = await lstat(src);
    } catch {
      skipped.push({ file: rel, reason: 'missing in main checkout' });
      continue;
    }
    if (st.isSymbolicLink()) {
      skipped.push({ file: rel, reason: 'symlink' });
      continue;
    }
    if (!st.isFile()) {
      skipped.push({ file: rel, reason: 'not a regular file' });
      continue;
    }
    const realSrc = await realpath(src);
    if (!isInside(realRepo, realSrc)) {
      skipped.push({ file: rel, reason: 'resolves outside the repository' });
      continue;
    }
    const tracked = await git(repoRoot, ['ls-files', '--error-unmatch', '--', rel]);
    if (tracked.code === 0) {
      skipped.push({ file: rel, reason: 'tracked (never overwritten)' });
      continue;
    }
    const dest = join(wt, rel);
    await mkdir(dirname(dest), { recursive: true });
    const realDestDir = await realpath(dirname(dest));
    if (!isInside(realWt, realDestDir)) {
      skipped.push({ file: rel, reason: 'destination escapes the worktree' });
      continue;
    }
    if (await exists(dest)) {
      skipped.push({ file: rel, reason: 'already present' });
      present.push(rel);
      continue;
    }
    await copyFile(src, dest, fsc.COPYFILE_EXCL);
    await chmod(dest, st.mode & 0o777);
    copied.push(rel);
    present.push(rel);
  }
  return { copied, skipped, present };
}

// ───────────────────────────── createWorktree ─────────────────────────────

export interface CreatedWorktree {
  path: string;
  branch: string;
  baseSha: string;
  /** Additive: false when an existing worktree was reused. */
  created: boolean;
  copied: string[];
  skipped: { file: string; reason: string }[];
}

export async function createWorktree(opts: {
  repo: RepoConfig;
  key: string;
  worktreeRoot?: string;
  baseRef?: string;
}): Promise<CreatedWorktree> {
  const { repo, key } = opts;
  assertKey(key);
  if (!NAME_RE.test(repo.name)) throw new Error(`invalid repo name ${JSON.stringify(repo.name)}`);
  const copyList = (repo.copyFiles ?? []).map(validateCopyFile); // validate BEFORE touching anything

  const repoRoot = await realpath(repo.path);
  return withRepoLock(repoRoot, async () => {
    const root = opts.worktreeRoot ?? join(dirname(repo.path), DEFAULT_WORKTREE_DIR);
    const wtPath = join(root, repo.name, key);
    const branch = branchFor(key);
    const branchRef = `refs/heads/${branch}`;

    await git(repoRoot, ['worktree', 'prune']);
    const wtReal = await realpathLoose(wtPath);
    const registered = (await listWorktrees(repoRoot)).find((w) => w.path === wtReal || w.path === wtPath);

    let baseSha: string;
    let created = false;
    if (registered) {
      if (registered.branch !== branchRef) {
        throw new Error(`worktree ${wtPath} exists on ${registered.branch ?? 'a detached HEAD'}, expected ${branch}`);
      }
      baseSha = await recordedBase(repoRoot, key, branch, repo.baseBranch);
    } else {
      if (await exists(wtPath)) {
        let entries: string[] = [];
        try {
          entries = await readdir(wtPath);
        } catch {
          entries = ['?']; // not a directory
        }
        if (entries.length > 0) {
          throw new Error(`${wtPath} exists and is not a registered worktree of ${repo.name}; refusing to overwrite`);
        }
      }
      await mkdir(dirname(wtPath), { recursive: true });
      if (await refExists(repoRoot, branchRef)) {
        // branch survived a removed worktree: re-attach it (keeps committed work)
        baseSha = await recordedBase(repoRoot, key, branch, repo.baseBranch);
        await gitOk(repoRoot, ['worktree', 'add', '--', wtPath, branch]);
      } else {
        baseSha = await resolveCommit(repoRoot, opts.baseRef ?? repo.baseBranch);
        await gitOk(repoRoot, ['worktree', 'add', '-b', branch, '--', wtPath, baseSha]);
        await gitOk(repoRoot, ['update-ref', baseRefFor(key), baseSha]);
        created = true;
      }
    }

    ensureRealDir(wtPath, '.conductor'); // a repo-tracked symlink here is replaced, never followed (B-1)
    const copy = await copyUntrackedFiles(repoRoot, wtPath, copyList);
    await addToSharedExclude(repoRoot, ['/.conductor/', 'node_modules', ...copy.present.map((f) => '/' + f)]);
    return { path: wtPath, branch, baseSha, created, copied: copy.copied, skipped: copy.skipped };
  });
}

/**
 * Use the checkout the repository already has. The branch stays whatever is checked out there.
 * No `conductor-v2/<key>` branch and no second worktree: a later card sees the earlier card's commits.
 */
export async function useCurrentCheckout(opts: { repo: RepoConfig; key: string }): Promise<CreatedWorktree> {
  assertKey(opts.key);
  const repo = opts.repo;
  if (!NAME_RE.test(repo.name)) throw new Error(`invalid repo name ${JSON.stringify(repo.name)}`);
  const copyList = repo.copyFiles.map(validateCopyFile);
  const repoRoot = await realpath(repo.path);
  return withRepoLock(repoRoot, async () => {
    const head = await git(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (head.code !== 0 || !head.stdout.trim()) {
      throw new Error('this repository is not on a branch; Conductor stays on the current branch and will not create one');
    }
    const branch = head.stdout.trim();
    const recorded = await git(repoRoot, ['rev-parse', '--verify', '--quiet', `${baseRefFor(opts.key)}^{commit}`]);
    const haveRecord = recorded.code === 0 && recorded.stdout.trim() !== '';
    const baseSha = haveRecord ? recorded.stdout.trim() : await gitOk(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (!haveRecord) await gitOk(repoRoot, ['update-ref', baseRefFor(opts.key), baseSha]);
    ensureRealDir(repoRoot, '.conductor');
    await addToSharedExclude(repoRoot, ['/.conductor/', 'node_modules', '/.cursor/cli.json', ...copyList.map((f) => '/' + f)]);
    return { path: repoRoot, branch, baseSha, created: false, copied: [], skipped: [] };
  });
}

const SLOT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;

/** Directory for one in-flight build. Detached: no `conductor-v2/<key>` branch is created. */
export function detachedBuildPath(repo: RepoConfig, key: string, slot: string, worktreeRoot?: string): string {
  assertKey(key);
  if (!SLOT_RE.test(slot)) throw new Error(`invalid build slot ${JSON.stringify(slot)}`);
  if (!NAME_RE.test(repo.name)) throw new Error(`invalid repo name ${JSON.stringify(repo.name)}`);
  const root = worktreeRoot ?? join(dirname(repo.path), DEFAULT_WORKTREE_DIR);
  return join(root, repo.name, `${key}--${slot}`);
}

/**
 * A detached worktree at `sha`, for one build. Replaces a previous directory at `dest`.
 * Does not create a branch. Copies the repo's untracked `copyFiles` the same way a card checkout does.
 */
export async function openDetachedBuild(repo: RepoConfig, dest: string, sha: string): Promise<void> {
  assertRev(sha, 'commit');
  const copyList = (repo.copyFiles ?? []).map(validateCopyFile);
  const repoRoot = await realpath(repo.path);
  await withRepoLock(repoRoot, async () => {
    await removeDetachedUnlocked(repoRoot, dest);
    await mkdir(dirname(dest), { recursive: true });
    await gitOk(repoRoot, ['worktree', 'add', '--detach', '--', dest, sha]);
    ensureRealDir(dest, '.conductor');
    await copyUntrackedFiles(repoRoot, dest, copyList);
    // The builder's deny rule lives in the temporary directory (prepare writes it there). The checkout the run records
    // also gets it, so the rule is still present after that directory is removed, and it stays git-excluded.
    await writeCursorGuard(repoRoot);
  });
}

async function removeDetachedUnlocked(repoRoot: string, dest: string): Promise<void> {
  const all = await listWorktrees(repoRoot);
  const main = all[0];
  const real = await realpathLoose(dest);
  const reg = all.find((w) => w.path === real || w.path === dest);
  if (reg) {
    if (main && reg.path === main.path) throw new Error('refusing to remove the main working tree');
    await gitOk(repoRoot, ['worktree', 'remove', '--force', '--', reg.path]);
  } else if (await exists(dest)) {
    await rm(dest, { recursive: true, force: true });
  }
  await git(repoRoot, ['worktree', 'prune']);
}

/**
 * D5 / N7: move a detached build directory aside (`git worktree move`), never delete it. The new name is next to it, suffixed
 * `.discarded-<n>`; it is never a builder folder again (`detachedBuildPath` never names it). Returns the new path.
 */
export async function moveDetachedAside(repoRoot: string, dest: string): Promise<string> {
  const root = await realpath(repoRoot);
  return withRepoLock(root, async () => {
    const all = await listWorktrees(root);
    const main = all[0];
    const real = await realpathLoose(dest);
    const reg = all.find((w) => w.path === real || w.path === dest);
    if (!reg) throw new Error('the build folder is not a registered worktree');
    if (main && reg.path === main.path) throw new Error('refusing to move the main working tree');
    for (let n = 1; n < 1000; n++) {
      const to = `${reg.path}.discarded-${n}`;
      if (await exists(to)) continue;
      await gitOk(root, ['worktree', 'move', '--', reg.path, to]);
      return to;
    }
    throw new Error('too many discarded build folders');
  });
}

/** Remove a detached build directory. Never deletes a branch. */
export async function removeDetachedBuild(repoRoot: string, dest: string): Promise<void> {
  const root = await realpath(repoRoot);
  await withRepoLock(root, () => removeDetachedUnlocked(root, dest));
}

export interface DirtyEntry {
  /** Index column (staged state) and work-tree column of `git status --porcelain`. */
  x: string;
  y: string;
  path: string;
  /** Rename/copy source. */
  from?: string;
}

/** Parse `git status --porcelain -z` (renames carry the source as the next field). Never trims or unquotes: paths are raw. */
export function parsePorcelainZ(out: string): DirtyEntry[] {
  const f = out.split('\0');
  const entries: DirtyEntry[] = [];
  for (let i = 0; i < f.length; i++) {
    const rec = f[i]!;
    if (rec.length < 4) continue;
    const x = rec[0]!;
    const y = rec[1]!;
    const path = rec.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      entries.push({ x, y, path, from: f[i + 1] ?? '' });
      i++;
    } else entries.push({ x, y, path });
  }
  return entries;
}

function conductorOwned(path: string): boolean {
  return path === '.conductor' || path.startsWith('.conductor/') || path === '.cursor' || path.startsWith('.cursor/');
}

const foldPath = (p: string): string => p.normalize('NFC').toLowerCase().replace(/\/+$/, '');

/**
 * The first dirty path of the checkout that the incoming commits would touch, or null when the merge cannot collide.
 * Only Conductor's own `.conductor`/`.cursor` entries are exempt. A STAGED change (index column) always blocks: an index
 * entry can make a fast-forward or cherry-pick refuse or fold unrelated state into the result. Work-tree-only edits and
 * untracked files block only when they are the same path as, inside, or a parent directory of an incoming path
 * (NFC-normalised, case-insensitive). Conductor never stashes, resets or deletes the user's files.
 */
export function dirtCollides(entries: readonly DirtyEntry[], incoming: ReadonlySet<string>): string | null {
  const inc = [...incoming].map(foldPath);
  const hits = (p: string): boolean => {
    const d = foldPath(p);
    return inc.some((i) => i === d || i.startsWith(d + '/') || d.startsWith(i + '/'));
  };
  for (const e of entries) {
    const paths = [e.path, ...(e.from ? [e.from] : [])];
    if (paths.every(conductorOwned)) continue;
    if (e.x === '!' ) continue;
    const staged = e.x !== ' ' && e.x !== '?';
    if (staged || e.x === 'U' || e.y === 'U') return e.path;
    for (const p of paths) if (!conductorOwned(p) && hits(p)) return p;
  }
  return null;
}

/** Every path any commit in `merge-base(HEAD, sha)..sha` changes, deletions and both sides of renames included. Null = could not tell. */
async function incomingPaths(root: string, sha: string): Promise<Set<string> | null> {
  const mb = await git(root, ['merge-base', 'HEAD', sha]);
  const range = mb.code === 0 && mb.stdout.trim() ? [`${mb.stdout.trim()}..${sha}`] : [sha];
  const list = await git(root, ['rev-list', '--reverse', ...range]);
  if (list.code !== 0) return null;
  const out = new Set<string>();
  for (const c of list.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
    const d = await git(root, ['diff-tree', '-r', '-m', '--root', '--no-commit-id', '--name-only', '--no-renames', '-z', c], { maxBytes: 16 * 1024 * 1024 });
    if (d.code !== 0 || d.stdoutTruncated) return null;
    for (const p of d.stdout.split('\0')) if (p) out.add(p);
  }
  return out;
}

/**
 * Merge `sha` onto the branch checked out at `repoRoot`. One merge at a time.
 * A conflict aborts the merge and leaves the other commits in place.
 * Fast-forwards when it can, so a single build stays that commit.
 */
/**
 * `opts.own` (Security C-2): this build's own vetted commits. When given, the branch is fast-forwarded ONLY when every commit between it and
 * `sha` is one of them; otherwise only these commits (oldest first) are rebuilt on top of the branch with plumbing (merge-tree + commit-tree,
 * all or nothing) and the branch is fast-forwarded to that copy. A commit that is not this build's (one the person reset or amended away)
 * is never put back. Without `opts` the behaviour is unchanged.
 */
export async function mergeOntoCurrent(repoRoot: string, sha: string, opts?: { own?: readonly string[] }): Promise<{ ok: true; sha: string } | { ok: false; detail: string }> {
  assertRev(sha, 'commit');
  const root = await realpath(repoRoot);
  return withRepoLock(root, async () => {
    const branch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (branch.code !== 0 || !branch.stdout.trim()) return { ok: false, detail: 'the checkout is not on a branch, so this build was not merged' };
    const name = branch.stdout.trim();
    const anc = await git(root, ['merge-base', '--is-ancestor', sha, 'HEAD']);
    if (anc.code === 0) return { ok: true, sha }; // already there: report THE COMMIT, never HEAD (HEAD may be a commit the person made on top)
    const st = await git(root, ['status', '--porcelain', '-z', '--untracked-files=all'], { maxBytes: 16 * 1024 * 1024 });
    if (st.code !== 0 || st.stdoutTruncated) return { ok: false, detail: `the current checkout's state could not be read, so this build was not merged onto ${name}` };
    const entries = parsePorcelainZ(st.stdout);
    if (entries.some((e) => !(conductorOwned(e.path) && (!e.from || conductorOwned(e.from))))) {
      const incoming = await incomingPaths(root, sha);
      if (!incoming) return { ok: false, detail: `the changes in this build could not be listed, so it was not merged onto ${name}` };
      const hit = dirtCollides(entries, incoming);
      if (hit) return { ok: false, detail: `the current checkout has uncommitted changes to ${JSON.stringify(hit)}, which this build also changes, so it was not merged onto ${name}` };
    }
    const cfg = ['-c', 'commit.gpgsign=false'];
    const nm = await git(root, ['config', '--get', 'user.name']);
    const em = await git(root, ['config', '--get', 'user.email']);
    if (nm.code !== 0 || !nm.stdout.trim()) cfg.push('-c', 'user.name=Conductor', '-c', 'user.email=conductor@localhost');
    else if (em.code !== 0 || !em.stdout.trim()) cfg.push('-c', 'user.email=conductor@localhost');
    if (opts?.own) {
      const own = new Set(opts.own);
      const between = (await gitOk(root, ['rev-list', '--reverse', '--topo-order', '--max-count=501', sha, '--not', 'HEAD'])).split('\n').map((x) => x.trim()).filter(Boolean);
      const isFf = (await git(root, ['merge-base', '--is-ancestor', 'HEAD', sha])).code === 0;
      if (between.length > 500) return { ok: false, detail: `too many commits lie between ${name} and this build, so it was not merged` };
      if (isFf && between.every((x) => own.has(x))) {
        const ff = await git(root, [...cfg, 'merge', '--ff-only', sha]);
        if (ff.code === 0) return { ok: true, sha: (await gitOk(root, ['rev-parse', 'HEAD'])).trim() };
        return { ok: false, detail: `this build could not be fast-forwarded onto ${name}; the other files on that branch were left as they are` };
      }
      const picks = between.filter((x) => own.has(x));
      if (!picks.includes(sha)) return { ok: false, detail: `the commits between ${name} and this build are not all this build's own, so it was not merged onto ${name}` };
      const head = (await gitOk(root, ['rev-parse', 'HEAD'])).trim();
      let tip = head;
      for (const c of picks) {
        const parent = (await gitOk(root, ['rev-parse', `${c}^`])).trim();
        const mt = await git(root, ['merge-tree', '--write-tree', `--merge-base=${parent}`, tip, c]);
        const tree = mt.stdout.split('\n')[0]!.trim();
        if (mt.code !== 0 || !/^[0-9a-f]{40}$/.test(tree)) return { ok: false, detail: `merging this build onto ${name} conflicted; the other files on that branch were left as they are` };
        if (tree === (await gitOk(root, ['rev-parse', `${tip}^{tree}`])).trim()) continue; // already on the branch
        const f = (await gitOk(root, ['log', '-1', '--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B', c])).split('\0');
        const env = { GIT_AUTHOR_NAME: f[0]!, GIT_AUTHOR_EMAIL: f[1]!, GIT_AUTHOR_DATE: f[2]!, GIT_COMMITTER_NAME: f[3]!, GIT_COMMITTER_EMAIL: f[4]!, GIT_COMMITTER_DATE: f[5]! };
        const made = await git(root, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', tip, '-F', '-'], { env, input: f.slice(6).join('\0').replace(/\n$/, '') + '\n' });
        if (made.code !== 0 || !/^[0-9a-f]{40}$/.test(made.stdout.trim())) return { ok: false, detail: `this build could not be put on ${name}; the other files on that branch were left as they are` };
        tip = made.stdout.trim();
      }
      if (tip === head) return { ok: true, sha }; // the changes are already on the branch; the build's own commit, not HEAD
      const ff = await git(root, [...cfg, 'merge', '--ff-only', tip]);
      if (ff.code !== 0) return { ok: false, detail: `this build could not be put on ${name}; the other files on that branch were left as they are` };
      return { ok: true, sha: (await gitOk(root, ['rev-parse', 'HEAD'])).trim() };
    }
    const ff = await git(root, [...cfg, 'merge', '--ff-only', sha]);
    if (ff.code === 0) return { ok: true, sha: (await gitOk(root, ['rev-parse', 'HEAD'])).trim() };
    // A sibling build already moved the branch. Replay this commit on top so the branch stays a straight line.
    const picked = await git(root, [...cfg, 'cherry-pick', sha]);
    if (picked.code !== 0) {
      const text = `${picked.stdout}\n${picked.stderr}`;
      await git(root, ['cherry-pick', '--abort']);
      if (/empty/i.test(text)) return { ok: true, sha }; // the changes are already on the branch; again the build's own commit, not HEAD
      return { ok: false, detail: `merging this build onto ${name} conflicted; the other files on that branch were left as they are` };
    }
    return { ok: true, sha: (await gitOk(root, ['rev-parse', 'HEAD'])).trim() };
  });
}

/** True when `worktreePath` is the repository's own checkout (the branch it already has). */
export async function isRepoCheckout(repoPath: string, worktreePath: string): Promise<boolean> {
  try {
    return (await realpath(repoPath)) === (await realpath(worktreePath));
  } catch {
    return false;
  }
}

async function recordedBase(repoRoot: string, key: string, branch: string, baseBranch: string): Promise<string> {
  const ref = await git(repoRoot, ['rev-parse', '--verify', '--quiet', `${baseRefFor(key)}^{commit}`]);
  if (ref.code === 0 && ref.stdout.trim()) return ref.stdout.trim();
  const mb = await git(repoRoot, ['merge-base', baseBranch, branch]);
  if (mb.code === 0 && mb.stdout.trim()) return mb.stdout.trim();
  return gitOk(repoRoot, ['rev-parse', '--verify', `${branch}^{commit}`]);
}

// ───────────────────────────── dependencies ─────────────────────────────

const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb'];

export async function detectSetupCommand(repoPath: string): Promise<string | null> {
  const pkgPath = join(repoPath, 'package.json');
  if (!existsSync(pkgPath)) return null;
  const has = (f: string): boolean => existsSync(join(repoPath, f));
  if (has('pnpm-lock.yaml')) return 'pnpm install --frozen-lockfile';
  if (has('bun.lock') || has('bun.lockb')) return 'bun install --frozen-lockfile';
  if (has('yarn.lock')) return has('.yarnrc.yml') ? 'yarn install --immutable' : 'yarn install --frozen-lockfile';
  if (has('package-lock.json') || has('npm-shrinkwrap.json')) return 'npm ci';
  // no lockfile: only install when there is something to install, and never write a lockfile into the worktree
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    const n = (k: string): number => Object.keys((pkg[k] as object | undefined) ?? {}).length;
    if (n('dependencies') + n('devDependencies') + n('optionalDependencies') > 0) {
      return 'npm install --no-package-lock --no-audit --no-fund';
    }
  } catch {
    /* unreadable package.json: no install */
  }
  return null;
}

/** sha256 over the JS lockfiles present in `wt` (carry-forward C2: re-install when this changes). */
export async function lockfileHash(wt: string): Promise<string> {
  const parts: Buffer[] = [];
  for (const f of LOCKFILES) {
    try {
      const buf = await readFile(join(wt, f));
      parts.push(Buffer.from(`${f}\0`), buf, Buffer.from('\0'));
    } catch {
      /* absent */
    }
  }
  return sha256(Buffer.concat(parts));
}

export async function installDeps(
  wt: string,
  repo: RepoConfig,
  o: { env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; output: string }> {
  const cmd = repo.setup ?? (await detectSetupCommand(wt));
  if (!cmd) return { ok: true, output: 'no setup command (no package.json)' };
  const pass: Record<string, string> = {};
  for (const name of repo.envPassthrough ?? []) {
    const v = process.env[name];
    if (typeof v === 'string') pass[name] = v;
  }
  const secrets = loadEnvSecrets((repo.copyFiles ?? []).map((f) => join(wt, f)));
  const r = await run('sh', ['-c', cmd], {
    cwd: wt,
    env: safeEnv({ CI: 'true', ...pass, ...(o.env ?? {}) }),
    timeoutMs: o.timeoutMs ?? 10 * 60_000,
    signal: o.signal,
    maxBytes: 2 * 1024 * 1024,
  });
  const body = [r.stdout, r.stderr].filter(Boolean).join('\n');
  const note = r.timedOut ? '\n[setup timed out]' : r.aborted ? '\n[setup aborted]' : '';
  return { ok: r.code === 0 && !r.timedOut && !r.aborted, output: tail(redact(body, secrets), 16 * 1024) + note };
}

// ───────────────────────────── temp-index snapshots (no mutation of the real index) ─────────────────────────────

/**
 * Write a tree object describing the COMPLETE working state (tracked changes + untracked, non-ignored files)
 * using a private copy of the index, so the real index/working tree are never touched.
 */
async function snapshotTree(top: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-idx-'));
  const idx = join(dir, 'index');
  const env = { GIT_INDEX_FILE: idx };
  try {
    let seeded = false;
    try {
      const real = resolve(top, await gitOk(top, ['rev-parse', '--git-path', 'index']));
      await copyFile(real, idx);
      seeded = true;
    } catch {
      /* no index yet / split index: rebuild from HEAD */
    }
    if (!seeded) await gitOk(top, ['read-tree', 'HEAD'], { env });
    const add = await git(top, ['add', '-A'], { env });
    if (add.code !== 0) {
      // copied index may be unusable (e.g. split index): rebuild once from HEAD
      await rm(idx, { force: true });
      await gitOk(top, ['read-tree', 'HEAD'], { env });
      await gitOk(top, ['add', '-A'], { env });
    }
    return await gitOk(top, ['write-tree'], { env });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ───────────────────────────── commitAll ─────────────────────────────

export type CommitResult =
  | { ok: true; sha: string; files: string[] }
  | { ok: false; reason: 'nothing' | 'guard' | 'hook' | 'error'; detail: string; files?: string[]; /** guard only: what was found per path (code constants) */ found?: GuardFinding[] };
/** Slice B: a commit-guard refusal per path. `large` is NOT a secret (Reviewer A3-1). `diff` = the staged diff was too large to scan. */
export interface GuardFinding {
  path: string;
  kind: 'name' | 'large' | 'content' | 'diff';
}

const SECRET_NAME_RE = [/^\.env/i, /\.pem$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i, /\.key$/i, /\.p12$/i, /\.pfx$/i];
const ENV_EXAMPLE_RE = /^\.env(\..+)?\.(example|sample|template|dist|defaults)$/i;
const IDENTITY_ERR_RE = /(please tell me who you are|author identity unknown|empty ident name|unable to auto-detect email)/i;

function fmtBytes(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`;
}

export async function commitAll(o: {
  worktree: string;
  message: string;
  maxFileBytes?: number;
  identity?: { name: string; email: string };
  /** Additive: exact secret values to redact from hook output (e.g. loadEnvSecrets of copied env files). */
  secrets?: string[];
  /** Additive: commit (hook) timeout; default 5 minutes. */
  commitTimeoutMs?: number;
  /** Auto push in effect: credential-shaped text in test/fixture paths does not refuse the LOCAL commit (Ship's scan catches it). Nothing else changes. */
  deferFixtureShapes?: boolean;
}): Promise<CommitResult> {
  const wt = o.worktree;
  const maxFileBytes = o.maxFileBytes ?? 5 * 1024 * 1024;
  const secrets = o.secrets ?? [];
  const unstage = async (): Promise<void> => {
    await git(wt, ['reset', '-q']);
  };
  try {
    const top = await topLevel(wt);
    const add = await git(top, ['add', '-A']);
    if (add.code !== 0) {
      await unstage();
      return { ok: false, reason: 'error', detail: `git add failed: ${redact(tail(add.stderr.trim(), 800), secrets)}` };
    }
    // A repo that tracks `.conductor` as a symlink must not have that replacement committed (B-1). The checkout keeps a
    // real directory; the product commit does not delete the link. Ignored copies were never staged, so a miss here is fine.
    await git(top, ['reset', '-q', '--', '.conductor', '.cursor']);

    // staged files (name-status so deletions are exempt from content/name guards)
    const ns = await git(top, ['diff', '--cached', '--name-status', '-z', '--no-renames']);
    const staged: { status: string; path: string }[] = [];
    const f = ns.stdout.split('\0').filter((s) => s !== '');
    for (let i = 0; i + 1 < f.length; i += 2) staged.push({ status: f[i]!, path: f[i + 1]! });
    if (staged.length === 0) return { ok: false, reason: 'nothing', detail: 'no changes to commit' };
    const files = staged.map((s) => s.path);

    // ── guard ──
    const problems: string[] = [];
    const bad = new Set<string>();
    const found: GuardFinding[] = [];
    for (const s of staged) {
      if (s.status.startsWith('D')) continue;
      const base = basename(s.path);
      if (SECRET_NAME_RE.some((re) => re.test(base)) && !ENV_EXAMPLE_RE.test(base)) {
        problems.push(`secret-like file name: ${s.path}`);
        bad.add(s.path);
        found.push({ path: s.path, kind: 'name' });
      }
      try {
        const st = await lstat(join(top, s.path));
        if (st.isFile() && st.size > maxFileBytes) {
          problems.push(`file too large: ${s.path} (${fmtBytes(st.size)} > ${fmtBytes(maxFileBytes)})`);
          bad.add(s.path);
          found.push({ path: s.path, kind: 'large' });
        }
      } catch {
        /* vanished: ignore */
      }
    }
    const patch = await git(top, ['-c', 'core.quotePath=false', 'diff', '--cached', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'], {
      maxBytes: 64 * 1024 * 1024,
    });
    if (patch.code === 0) {
      if (patch.stdoutTruncated) {
        problems.push('staged diff too large to scan for secrets');
        for (const p of files) bad.add(p);
        found.push({ path: '', kind: 'diff' });
      } else {
        for (const [path, added] of addedTextByFile(patch.stdout)) {
          if (looksSecret(added) && !(o.deferFixtureShapes && testOrFixturePath(path))) {
            problems.push(`secret-looking content in added lines: ${path}`);
            bad.add(path);
            found.push({ path, kind: 'content' });
          }
        }
      }
    }
    if (problems.length > 0) {
      await unstage();
      return { ok: false, reason: 'guard', detail: problems.join('\n'), files: [...bad], found };
    }

    // ── commit (repo hooks DO run; never --no-verify) ──
    const cfg: string[] = ['-c', 'commit.gpgsign=false'];
    const idn = o.identity ?? { name: 'Conductor', email: 'conductor@localhost' };
    const nm = await git(top, ['config', '--get', 'user.name']);
    const em = await git(top, ['config', '--get', 'user.email']);
    if (nm.code !== 0 || !nm.stdout.trim()) cfg.push('-c', `user.name=${idn.name}`);
    if (em.code !== 0 || !em.stdout.trim()) cfg.push('-c', `user.email=${idn.email}`);

    const before = (await git(top, ['rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim();
    const c = await git(top, [...cfg, 'commit', '-q', '-m', o.message], { timeoutMs: o.commitTimeoutMs ?? 5 * 60_000, maxBytes: 1024 * 1024 });
    if (c.code === 0 && !c.timedOut) {
      const sha = await gitOk(top, ['rev-parse', 'HEAD']);
      return { ok: true, sha, files };
    }
    const out = redact([c.stdout, c.stderr].filter(Boolean).join('\n').trim(), secrets);
    const after = (await git(top, ['rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim();
    await unstage();
    const hooks = await activeCommitHooks(top);
    const timeoutNote = c.timedOut ? `commit timed out after ${Math.round((o.commitTimeoutMs ?? 5 * 60_000) / 1000)}s\n` : '';
    if (!IDENTITY_ERR_RE.test(out) && hooks.length > 0 && after === before) {
      return { ok: false, reason: 'hook', detail: tail(timeoutNote + out, 8 * 1024) || 'commit hook failed (no output)', files };
    }
    return { ok: false, reason: 'error', detail: tail(timeoutNote + out, 8 * 1024) || `git commit failed (exit ${c.code})`, files };
  } catch (e) {
    try {
      await unstage();
    } catch {
      /* ignore */
    }
    return { ok: false, reason: 'error', detail: redact(e instanceof Error ? e.message : String(e), secrets) };
  }
}

/** Added lines per file from a `-U0` patch (no `+` prefix, joined by newlines). */
function addedTextByFile(patch: string): Map<string, string> {
  const map = new Map<string, string[]>();
  let cur: string | null = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      cur = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).replace(/\t$/, ''); // git appends a TAB after paths containing spaces
      cur = p === '/dev/null' ? null : p.startsWith('b/') ? p.slice(2) : p;
      if (cur !== null && !map.has(cur)) map.set(cur, []);
      continue;
    }
    if (line.startsWith('--- ') || cur === null) continue;
    if (line.startsWith('+')) map.get(cur)!.push(line.slice(1));
  }
  const out = new Map<string, string>();
  for (const [k, v] of map) out.set(k, v.join('\n'));
  return out;
}

async function activeCommitHooks(top: string): Promise<string[]> {
  const r = await git(top, ['rev-parse', '--git-path', 'hooks']);
  if (r.code !== 0) return [];
  const dir = resolve(top, r.stdout.trim());
  const found: string[] = [];
  for (const h of ['pre-commit', 'prepare-commit-msg', 'commit-msg']) {
    try {
      await access(join(dir, h), fsc.X_OK);
      found.push(h);
    } catch {
      /* no such executable hook */
    }
  }
  return found;
}

// ───────────────────────────── diff + scope guard ─────────────────────────────

export interface DiffFile {
  path: string;
  status: string;
  /** Additive: previous path for renames/copies. */
  from?: string;
}
export const PATCH_CAP_BYTES = 2 * 1024 * 1024;

/**
 * Diff of the COMPLETE current state (committed + staged + unstaged + untracked non-ignored) against `baseSha`.
 * Computed through a private temp index: the worktree's real index is never modified.
 */
export async function diffAgainst(worktree: string, baseSha: string): Promise<{ stat: string; patch: string; files: DiffFile[] }> {
  assertRev(baseSha, 'base sha');
  const top = await topLevel(worktree);
  const tree = await snapshotTree(top);
  const common = ['--no-color', '--no-ext-diff', '--no-textconv', '-M', '--src-prefix=a/', '--dst-prefix=b/'];
  const [statR, nsR, patchR] = await Promise.all([
    git(top, ['diff', '--stat=160', ...common, baseSha, tree]),
    git(top, ['diff', '--name-status', '-z', ...common, baseSha, tree]),
    git(top, ['diff', ...common, baseSha, tree], { maxBytes: 64 * 1024 * 1024 }),
  ]);
  for (const r of [statR, nsR, patchR]) {
    if (r.code !== 0) throw new GitError(`git diff failed: ${redact(tail(r.stderr.trim(), 500))}`, r.code, r.stderr, ['diff']);
  }
  const files: DiffFile[] = [];
  const f = nsR.stdout.split('\0').filter((s) => s !== '');
  for (let i = 0; i < f.length; ) {
    const st = f[i]!;
    const kind = st.charAt(0);
    if (kind === 'R' || kind === 'C') {
      files.push({ status: kind, from: f[i + 1]!, path: f[i + 2]! });
      i += 3;
    } else {
      files.push({ status: kind, path: f[i + 1]! });
      i += 2;
    }
  }
  let patch = patchR.stdout;
  if (Buffer.byteLength(patch) > PATCH_CAP_BYTES) {
    let cut = Buffer.from(patch).subarray(0, PATCH_CAP_BYTES).toString('utf8');
    const nl = cut.lastIndexOf('\n');
    if (nl > 0) cut = cut.slice(0, nl + 1);
    patch = `${cut}\n[patch truncated at ${PATCH_CAP_BYTES / 1024 / 1024} MB; full diff: git diff ${baseSha}]\n`;
  }
  return { stat: redact(statR.stdout), patch: redact(patch), files };
}

const PROTECTED_DIR_SEGMENTS = new Set(['.claude', '.cursor', '.codex', '.agents', '.husky', '.techteam', '.conductor', '.devcontainer', '.vscode']);
// instruction/config files that tools auto-load or execute (security review M6)
const PROTECTED_FILE_NAMES = new Set(['.mcp.json', 'agents.md', 'agents.override.md', 'claude.md', 'claude.local.md', 'gemini.md', '.envrc', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnpmfile.cjs', '.cursorrules', '.windsurfrules', 'lefthook.yml', '.pre-commit-config.yaml']);

/** Exported for display only (M8-6: brief files flagged before Send) — no logic change. */
export function isProtectedPath(p: string): boolean {
  const segs = p.split('/').filter((s) => s !== '' && s !== '.');
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!.toLowerCase(); // case-insensitive: macOS volumes are
    if (s.startsWith('.git')) return true; // .git, .gitignore, .gitattributes, .gitmodules, .github, …
    if (PROTECTED_DIR_SEGMENTS.has(s)) return true;
    if (i === segs.length - 1 && PROTECTED_FILE_NAMES.has(s)) return true;
  }
  return false;
}

/**
 * Files that touch agent/CI/instruction configuration (any depth) and are not covered by the approved plan.
 * `allowedPaths` match exactly or as a directory prefix.
 */
export function diffScopeViolations(files: string[], allowedPaths: string[]): string[] {
  const allowed = allowedPaths.map((a) => a.replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of files) {
    const f = raw.replace(/^\.\//, '');
    if (seen.has(f)) continue;
    if (!isProtectedPath(f)) continue;
    if (allowed.some((a) => f === a || f.startsWith(a + '/'))) continue;
    seen.add(f);
    out.push(f);
  }
  return out;
}

// ───────────────────────────── C2: revert out-of-scope paths ─────────────────────────────

interface RawEntry {
  status: string;
  srcMode: string;
  dstMode: string;
  paths: string[];
}

/** `git diff --raw -z -M` records: `:src dst srcsha dstsha STATUS\0path[\0path2]\0`. */
function parseRawZ(out: string): RawEntry[] {
  const f = out.split('\0');
  const res: RawEntry[] = [];
  for (let i = 0; i < f.length; i++) {
    const head = f[i]!;
    if (!head.startsWith(':')) continue;
    const m = /^:(\d+) (\d+) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(head);
    if (!m) continue;
    const two = m[3] === 'R' || m[3] === 'C';
    res.push({ status: m[3]!, srcMode: m[1]!, dstMode: m[2]!, paths: two ? [f[i + 1] ?? '', f[i + 2] ?? ''] : [f[i + 1] ?? ''] });
    i += two ? 2 : 1;
  }
  return res;
}

function revertablePath(p: string): boolean {
  if (!p || p.startsWith('/') || p.includes('\0') || p.includes('\\')) return false;
  const segs = p.split('/');
  return !segs.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git');
}

/**
 * Put `paths` (and the other side of any rename that involves one of them) back to what `base` had, in `worktree`, and stage the
 * result. Added paths are removed, modified/deleted ones are restored, a rename source is restored and its target removed. Nothing
 * is committed here. Refuses (changes nothing) for symlinks, submodule links, type changes, odd paths, a worktree that is the
 * repository's own checkout, or a path that escapes the worktree.
 */
export async function revertPathsTo(
  worktree: string,
  base: string,
  paths: readonly string[],
  opts: { repoRoot: string },
): Promise<{ ok: true; reverted: string[] } | { ok: false; detail: string }> {
  assertRev(base, 'base');
  const top = await realpath(await topLevel(worktree));
  if (top === (await realpath(opts.repoRoot))) return { ok: false, detail: 'refusing to revert files in the repository checkout itself' };
  const raw = await git(top, ['diff', '--raw', '-z', '-M', '--no-color', '--no-ext-diff', base, 'HEAD'], { maxBytes: 16 * 1024 * 1024 });
  if (raw.code !== 0 || raw.stdoutTruncated) return { ok: false, detail: 'the changed files could not be listed' };
  const want = new Set(paths);
  const todo: { op: 'remove' | 'restore'; path: string }[] = [];
  const seen = new Set<string>();
  for (const e of parseRawZ(raw.stdout)) {
    if (!e.paths.some((p) => want.has(p))) continue;
    if (e.status === 'T') return { ok: false, detail: `${e.paths[0]} changed type, so it is not reverted automatically` };
    if ([e.srcMode, e.dstMode].some((m) => m === '120000' || m === '160000')) return { ok: false, detail: `${e.paths[e.paths.length - 1]} is a symlink or submodule link, so it is not reverted automatically` };
    const add = (op: 'remove' | 'restore', p: string): void => {
      if (!seen.has(p)) {
        seen.add(p);
        todo.push({ op, path: p });
      }
    };
    if (e.status === 'A') add('remove', e.paths[0]!);
    else if (e.status === 'R') {
      add('restore', e.paths[0]!);
      add('remove', e.paths[1]!);
    } else if (e.status === 'C') add('remove', e.paths[1]!);
    else add('restore', e.paths[0]!); // M, D
  }
  for (const w of want) if (!seen.has(w)) return { ok: false, detail: `${w} is not part of the build's changes` };
  for (const t of todo) {
    if (!revertablePath(t.path)) return { ok: false, detail: `the path ${JSON.stringify(t.path)} is not one Conductor will revert automatically` };
    const parent = await realpathLoose(dirname(join(top, t.path)));
    if (parent !== top && !parent.startsWith(top + sep)) return { ok: false, detail: `the path ${JSON.stringify(t.path)} leads outside the build directory` };
    try {
      const st = await lstat(join(top, t.path));
      if (st.isSymbolicLink()) return { ok: false, detail: `${t.path} is a symlink, so it is not reverted automatically` };
    } catch {
      /* absent is fine (deleted files are restored) */
    }
  }
  for (const t of todo) {
    const r =
      t.op === 'remove'
        ? await git(top, ['--literal-pathspecs', 'rm', '-f', '-q', '--', t.path])
        : await git(top, ['--literal-pathspecs', 'checkout', base, '--', t.path]);
    if (r.code !== 0) return { ok: false, detail: `could not revert ${t.path}: ${tail(r.stderr.trim(), 200)}` };
  }
  return { ok: true, reverted: todo.map((t) => t.path) };
}

// ───────────────────────────── backup refs (C5) + resets ─────────────────────────────

async function putRef(cwd: string, base: string, sha: string, same: (existingSha: string) => Promise<boolean>): Promise<string> {
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const cur = await git(cwd, ['rev-parse', '--verify', '--quiet', name]);
    if (cur.code !== 0) {
      await gitOk(cwd, ['update-ref', name, sha, '']); // create-only: expected old value is "absent"
      return name;
    }
    if (await same(cur.stdout.trim())) return name;
  }
  throw new Error(`too many backup refs for ${base}`);
}

/**
 * Create a stash-compatible commit for the COMPLETE uncommitted state, or null when the tree is clean.
 *
 * Mechanism (documented choice): `git stash create` records tracked changes (index + worktree) but ignores
 * untracked files, so untracked, non-ignored files are added as the stash's THIRD parent (a root commit built from a
 * temporary index) — exactly the layout `git stash push --include-untracked` produces. The result therefore works with
 * a plain `git stash apply <sha>` (restores tracked AND untracked work). Ignored files (node_modules, env copies) are
 * deliberately not captured: they survive `resetToBase` anyway.
 */
async function createStashCommit(top: string, message: string): Promise<string | null> {
  const env = CONDUCTOR_IDENTITY;
  const created = (await gitOk(top, ['stash', 'create', message], { env })).trim();
  const lsr = await git(top, ['ls-files', '-z', '--others', '--exclude-standard']);
  const untracked = lsr.stdout.split('\0').filter((p) => p !== '' && !p.endsWith('/'));

  let uCommit: string | null = null;
  if (untracked.length > 0) {
    const dir = await mkdtemp(join(tmpdir(), 'conductor-bk-'));
    try {
      const ienv = { ...env, GIT_INDEX_FILE: join(dir, 'index') };
      await gitOk(top, ['update-index', '--add', '-z', '--stdin'], { env: ienv, input: untracked.join('\0') + '\0' });
      const utree = await gitOk(top, ['write-tree'], { env: ienv });
      uCommit = await gitOk(top, ['commit-tree', utree, '-m', `untracked files for: ${message}`], { env });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  if (!created && !uCommit) return null;
  if (created && !uCommit) return created;

  const headTree = await gitOk(top, ['rev-parse', 'HEAD^{tree}']);
  let tree: string;
  let p1: string;
  let p2: string;
  if (created) {
    const parts = (await gitOk(top, ['rev-list', '--parents', '-n', '1', created])).split(/\s+/);
    p1 = parts[1]!;
    p2 = parts[2]!;
    tree = await gitOk(top, ['rev-parse', `${created}^{tree}`]);
  } else {
    p1 = await gitOk(top, ['rev-parse', 'HEAD']);
    p2 = await gitOk(top, ['commit-tree', headTree, '-p', p1, '-m', `index on: ${message}`], { env });
    tree = headTree;
  }
  return gitOk(top, ['commit-tree', tree, '-p', p1, '-p', p2, '-p', uCommit!, '-m', message], { env });
}

/**
 * Carry-forward C5. Writes `refs/conductor-v2/<key>/prev-<rev>` at HEAD and, when the working tree has uncommitted
 * changes (tracked OR untracked), `refs/conductor-v2/<key>/stash-<rev>` (a stash-format commit, see `createStashCommit`).
 * Never overwrites an existing, different backup: a numeric suffix (`-2`, `-3`, …) is added instead; the returned
 * names are authoritative. Recover with `git stash apply <stashRef>` / `git checkout <headRef>`.
 */
export async function backupRefs(worktree: string, key: string, rev: number): Promise<{ headRef: string; stashRef: string | null }> {
  assertKey(key);
  if (!Number.isInteger(rev) || rev < 0) throw new Error(`invalid rev ${rev}`);
  const top = await topLevel(worktree);
  const head = await gitOk(top, ['rev-parse', 'HEAD']);
  const headRef = await putRef(top, `${REF_PREFIX}${key}/prev-${rev}`, head, async (existing) => existing === head);

  const stash = await createStashCommit(top, `conductor backup ${key} rev ${rev}`);
  let stashRef: string | null = null;
  if (stash) {
    const newTree = await gitOk(top, ['rev-parse', `${stash}^{tree}`]);
    const newU = await git(top, ['rev-parse', '--verify', '--quiet', `${stash}^3^{tree}`]);
    stashRef = await putRef(top, `${REF_PREFIX}${key}/stash-${rev}`, stash, async (existing) => {
      // same backup content ⇒ reuse (idempotent re-run); compare tracked tree, base commit and untracked tree
      const t = await git(top, ['rev-parse', '--verify', '--quiet', `${existing}^{tree}`]);
      const p = await git(top, ['rev-parse', '--verify', '--quiet', `${existing}^1`]);
      const u = await git(top, ['rev-parse', '--verify', '--quiet', `${existing}^3^{tree}`]);
      return t.stdout.trim() === newTree && p.stdout.trim() === head && u.stdout.trim() === newU.stdout.trim();
    });
  }
  return { headRef, stashRef };
}

/** True when `worktree` is a repository's MAIN working tree (the person's own checkout), not a linked worktree. */
export async function isMainCheckout(worktree: string): Promise<boolean> {
  try {
    const dir = (await git(worktree, ['rev-parse', '--path-format=absolute', '--git-dir'])).stdout.trim();
    const common = (await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
    if (!dir || !common) return true; // cannot tell: treat as the person's
    return (await realpath(dir)) === (await realpath(common));
  } catch {
    return true;
  }
}

/**
 * `reset --hard` + `clean -fd`. Ignored files (node_modules, copied env files, .conductor/) survive. Call `backupRefs` FIRST.
 * NEVER on a repository's own (main) checkout: those are the person's files, untracked ones included. The guard lives here so no caller can skip it.
 */
export async function resetToCommit(worktree: string, sha: string): Promise<void> {
  assertRev(sha, 'commit');
  const top = await topLevel(worktree);
  if (await isMainCheckout(top)) throw new GitError('refusing to reset or clean a repository’s own checkout', 1, '', ['reset', '--hard']);
  const commit = await resolveCommit(top, sha);
  await gitOk(top, ['reset', '--hard', '-q', commit]);
  await gitOk(top, ['clean', '-fdq']);
}
export async function resetToBase(worktree: string, baseSha: string): Promise<void> {
  return resetToCommit(worktree, baseSha);
}

// ───────────────────────────── removal ─────────────────────────────

/** The folder `createWorktree` derives for a card — the only place a v2 run may work. */
export function expectedWorktreePath(repo: { name: string; path: string }, key: string, worktreeRoot?: string): string {
  return join(worktreeRoot ?? join(dirname(repo.path), DEFAULT_WORKTREE_DIR), repo.name, key);
}

/**
 * A run's `worktree` field is only trusted when it is exactly where v2 would have created it AND that checkout is on v2's branch for
 * the key (security review B-2: a run record carrying a v1 checkout path must never make v2 plan/build/reset/delete inside it).
 * Throws a human-readable error otherwise.
 */
export async function assertOwnedWorktree(repo: { name: string; path: string }, key: string, worktreePath: string, worktreeRoot?: string): Promise<void> {
  if (existsSync(worktreePath) && (await lstat(worktreePath)).isSymbolicLink()) {
    throw new Error(`${worktreePath} is a symbolic link, not a checkout Conductor may use; refusing to touch it`);
  }
  const repoRoot = await realpathLoose(repo.path);
  const have = await realpathLoose(worktreePath);
  // The repository's own checkout is the place a card works: whichever branch is already checked out there.
  if (have === repoRoot) {
    const head = await git(worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (head.code !== 0) throw new Error(`the checkout at ${worktreePath} is detached; Conductor stays on the current branch and will not touch it`);
    return;
  }
  const want = await realpathLoose(expectedWorktreePath(repo, key, worktreeRoot));
  if (have !== want) throw new Error(`the recorded worktree is not the one Conductor v2 created for this card (${worktreePath}); refusing to touch it`);
  if (existsSync(worktreePath)) {
    const head = await git(worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (head.code !== 0) throw new Error(`the checkout at ${worktreePath} is on a detached HEAD, not ${branchFor(key)}; refusing to touch it`);
    if (head.stdout.trim() !== branchFor(key)) throw new Error(`the checkout at ${worktreePath} is on branch ${head.stdout.trim()}, not ${branchFor(key)}; refusing to touch it`);
  }
}

export async function removeWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  o: { deleteBranch?: boolean; force?: boolean } = {},
): Promise<{ branchKept: boolean }> {
  // validate the branch name BEFORE anything is removed: a foreign branch must never cost the user a checkout (B-2)
  if (o.deleteBranch && !branch.startsWith(BRANCH_PREFIX)) throw new Error(`refusing to delete non-conductor branch ${JSON.stringify(branch)}`);
  const root = await realpath(repoRoot);
  let branchKept = false;
  await withRepoLock(root, async () => {
    const real = await realpathLoose(worktreePath);
    const all = await listWorktrees(root);
    const main = all[0];
    const reg = all.find((w) => w.path === real || w.path === worktreePath);
    if (reg) {
      if (main && reg.path === main.path) throw new Error('refusing to remove the main working tree');
      await gitOk(root, ['worktree', 'remove', '--force', '--', reg.path]);
    } else if (await exists(worktreePath)) {
      throw new Error(`${worktreePath} is not a registered worktree of ${repoRoot}; refusing to delete it`);
    }
    await git(root, ['worktree', 'prune']);
    if (o.deleteBranch) {
      if (!branch.startsWith(BRANCH_PREFIX)) throw new Error(`refusing to delete non-conductor branch ${JSON.stringify(branch)}`);
      assertRev(branch, 'branch');
      if (await refExists(root, `refs/heads/${branch}`)) {
        const r = await git(root, ['branch', o.force ? '-D' : '-d', '--', branch]);
        // git refuses to delete a branch that is not fully merged: that is the intended safety net (the work is kept), not a failure
        if (r.code !== 0 && !/not fully merged/i.test(r.stderr + r.stdout)) throw new Error(`git branch ${o.force ? '-D' : '-d'} failed: ${(r.stderr || r.stdout).trim()}`);
        branchKept = r.code !== 0;
      }
    }
  });
  return { branchKept };
}

// ───────────────────────────── instruction-file ancestors ─────────────────────────────

const ANCESTOR_FILES = ['AGENTS.md', 'agents.override.md', 'CLAUDE.md', 'CLAUDE.local.md', 'GEMINI.md'];
const ANCESTOR_DIRS = [join('.claude', 'rules'), join('.cursor', 'rules'), '.codex', '.agents'];

/** Instruction files/dirs in EVERY ancestor directory above `path` (not `path` itself). Absolute paths. */
export async function scanAncestors(path: string): Promise<string[]> {
  const start = await realpathLoose(path);
  const found: string[] = [];
  let dir = dirname(start);
  for (;;) {
    for (const f of ANCESTOR_FILES) {
      const p = join(dir, f);
      try {
        if ((await stat(p)).isFile()) found.push(p);
      } catch {
        /* absent */
      }
    }
    for (const d of ANCESTOR_DIRS) {
      const p = join(dir, d);
      try {
        if ((await stat(p)).isDirectory()) found.push(p);
      } catch {
        /* absent */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

// ───────────────────────────── builder no-push environment ─────────────────────────────

export const PUSH_DISABLED_URL = 'conductor-push-disabled://';

/**
 * Environment ADDITIONS for the builder agent: neutralises `remote.<name>.pushurl` for every remote, blanks
 * `credential.helper`, disables ssh/askpass. Does NOT stop an explicit-URL push to a local path (see tests);
 * the Cursor deny rule (`writeCursorGuard`) is the layer for that.
 */
export async function agentGitEnv(repoRoot: string): Promise<Record<string, string>> {
  const remotes = (await gitOk(repoRoot, ['remote'])).split('\n').map((s) => s.trim()).filter(Boolean);
  const env: Record<string, string> = {};
  let n = 0;
  for (const name of remotes) {
    env[`GIT_CONFIG_KEY_${n}`] = `remote.${name}.pushurl`;
    env[`GIT_CONFIG_VALUE_${n}`] = PUSH_DISABLED_URL;
    n++;
  }
  env[`GIT_CONFIG_KEY_${n}`] = 'credential.helper';
  env[`GIT_CONFIG_VALUE_${n}`] = '';
  n++;
  env.GIT_CONFIG_COUNT = String(n);
  env.GIT_SSH_COMMAND = '/usr/bin/false';
  env.GIT_ASKPASS = '/usr/bin/false';
  env.SSH_ASKPASS = '/usr/bin/false';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CONFIG_GLOBAL = '/dev/null'; // the user's global git config (aliases, includes, credential helpers) is not the agent's business
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

// ───────────────────────────── Cursor deny-rule guard ─────────────────────────────

/**
 * Live-proven (Cursor 2026.10.19, --force): `Shell(git:push*)` alone stops `git push …` but NOT wrappers combined with an
 * explicit URL (`env git push <path>`, `/usr/bin/git push …`, `git -c k=v push …`, `sh -c 'git push …'` all succeeded).
 * The wider patterns below blocked every one of those. Known trade-off: a git command whose text contains "push"
 * (e.g. a commit message) is blocked too — Conductor does the committing. Other interpreters (python, node, …) are
 * not enumerable: this is defence in depth under a same-user threat model, not a sandbox.
 */
export const CURSOR_GUARD_DENY = [
  'Shell(git:push*)',
  'Shell(git:*push*)',
  'Shell(git:*send-pack*)',
  'Shell(ssh:*)',
  'Shell(nc:*)',
  'Shell(/usr/bin/git:*push*)',
  'Shell(/opt/homebrew/bin/git:*push*)',
  'Shell(/usr/local/bin/git:*push*)',
  'Shell(env:*git*)',
  'Shell(sh:*git*push*)',
  'Shell(bash:*git*push*)',
  'Shell(gh:*)',
  'Shell(security:*)',
  'Shell(osascript:*)',
  'Shell(sudo:*)',
];
/** `allow` MUST be present (empty): Cursor's schema requires both arrays (proven live). */
export const CURSOR_GUARD_JSON = JSON.stringify({ permissions: { allow: [], deny: CURSOR_GUARD_DENY } });

export async function writeCursorGuard(worktree: string): Promise<{ written: boolean; envOnly: boolean; sha256: string | null }> {
  const top = await topLevel(worktree);
  const file = join(top, '.cursor', 'cli.json');
  const tracked = await git(top, ['ls-files', '--error-unmatch', '--', '.cursor/cli.json']);
  if (tracked.code === 0) return { written: false, envOnly: true, sha256: null }; // the repo's own file: never overwrite
  // Untracked (ours from an earlier loop, or planted): REWRITE it every build so a tampered/loosened copy never survives (M7),
  // and never write through a symlink (M9).
  safeWriteInside(top, '.cursor/cli.json', CURSOR_GUARD_JSON);
  await addToSharedExclude(top, ['/.cursor/cli.json']);
  return { written: true, envOnly: false, sha256: sha256(CURSOR_GUARD_JSON) };
}

export async function checkCursorGuard(worktree: string, expectedSha256: string | null): Promise<{ ok: boolean; detail: string }> {
  if (expectedSha256 === null) return { ok: true, detail: 'no cli.json guard was written (env-only no-push)' };
  const file = join(worktree, '.cursor', 'cli.json');
  let buf: Buffer;
  try {
    buf = await readFile(file);
  } catch {
    return { ok: false, detail: '.cursor/cli.json deny rule is missing (deleted during the build)' };
  }
  const now = sha256(buf);
  if (now !== expectedSha256) return { ok: false, detail: '.cursor/cli.json deny rule was modified during the build' };
  return { ok: true, detail: 'cli.json deny rule unchanged' };
}
