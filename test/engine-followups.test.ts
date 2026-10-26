// No-human-stops follow-up F2 (Reviewer F2-a/b/c/d, Security FS-2/FS-3): a builder never gets another build folder's or a v2 ref's commit
// stamped, landed or pushed as its card's. Fake agents, real git, a BARE temp remote only; throw-away CONDUCTOR_HOMEs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git as tgit, makeHarness, type Harness } from './helpers/harness.ts';
import { isolateGitHome } from './helpers/tmp-repo.ts';

isolateGitHome();
const BRANCH = 'feature/work';
const stages = (h: Harness): any => (h.engine as any).stages;

interface W {
  h: Harness;
  bare: string;
  has(sha: string): boolean;
}
async function world(): Promise<W> {
  const h = await makeHarness({ gates: false, config: (c) => { c.pipeline.runMode = 'complete-auto'; c.pipeline.completeAutoPushAck = 1700000000000; } });
  tgit(h.repoDir, 'config', 'user.name', 'Ada Lovelace');
  tgit(h.repoDir, 'config', 'user.email', 'ada@example.test');
  const bare = join(h.root, 'remote.git');
  tgit(h.repoDir, 'init', '--bare', '-q', bare);
  tgit(h.repoDir, 'remote', 'add', 'origin', bare);
  tgit(h.repoDir, 'push', '-q', 'origin', 'main');
  tgit(h.repoDir, 'checkout', '-q', '-b', BRANCH);
  return {
    h,
    bare,
    has: (sha) => {
      try {
        tgit(bare, 'cat-file', '-e', `${sha}^{commit}`);
        return true;
      } catch {
        return false;
      }
    },
  };
}
async function until(h: Harness, cond: () => boolean, max = 80): Promise<void> {
  for (let i = 0; i < max; i++) {
    await h.engine.tick();
    await h.engine.idle();
    if (cond()) return;
  }
  throw new Error('until: not reached: ' + JSON.stringify(h.store.list().map((r) => [r.key, r.status, r.next, r.pushedAt ? 'pushed' : '', r.history.slice(-4).map((x) => x.text)])));
}
/** A plan for `key` that lists the files another card's builder writes, so the scope check never refuses first (the F2 rule must). */
const planListing = (files: string[]) => ({ json: { filesToChange: files.map((path) => ({ path, action: 'create', change: 'x', reason: 'AC1' })) } });
/** A raw commit (no ticket key, no Conductor marker, recorded by nobody) made with plumbing on top of `parent`, touching `file`. */
function rawCommit(dir: string, parent: string, file: string, content: string): string {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: content, encoding: 'utf8' }).trim();
  const idx = join(dir, '..', `idx-${Date.now()}-${Math.random()}`);
  const env = { ...process.env, GIT_INDEX_FILE: idx, GIT_AUTHOR_NAME: 'X', GIT_AUTHOR_EMAIL: 'x@example.test', GIT_COMMITTER_NAME: 'X', GIT_COMMITTER_EMAIL: 'x@example.test' };
  execFileSync('git', ['read-tree', parent], { cwd: dir, env });
  execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { cwd: dir, env });
  const tree = execFileSync('git', ['write-tree'], { cwd: dir, env, encoding: 'utf8' }).trim();
  return execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', 'work in progress'], { cwd: dir, env, encoding: 'utf8' }).trim();
}
/** Like `until`, but never waits for every job to end (A's job is held open on purpose): tick, then let the jobs run a little. */
async function poll(h: Harness, cond: () => boolean, max = 400): Promise<void> {
  for (let i = 0; i < max; i++) {
    await h.engine.tick();
    await new Promise((r) => setTimeout(r, 50));
    if (cond()) return;
  }
  throw new Error('poll: not reached: ' + JSON.stringify(h.store.list().map((r) => [r.key, r.status, r.next, r.history.slice(-4).map((x) => x.text)])));
}
const refused = (h: Harness, key: string): boolean => h.run(key).history.some((x) => /^R-fresh: planning again/.test(x.text));

test('F2 (mutation-checked): two cards build in one repo; B checks out A\'s in-progress builder commit (no key, no marker, no record): it is never stamped, landed or pushed for B, and A still lands', async () => {
  const w = await world();
  const { h } = w;
  try {
    const files = ['feature-eng-1.mjs', 'feature-eng-1.test.mjs'];
    h.scenario({ cursor: { 'ENG-1': { build: [{ commitSelf: true, commitMessage: 'wip' }] } } });
    const a = h.issue('First card');
    assert.equal(a, 'ENG-1');
    let raw = '';
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const st = stages(h);
    const orig = st.land.bind(st);
    st.land = async (...args: any[]) => {
      if (args[0] === a && !raw) {
        // A's builder commit is still only in A's folder (the stamped copy is being landed): B picks the raw one up meanwhile
        raw = tgit(args[4], 'rev-parse', 'HEAD');
        h.scenario({
          cursor: { 'ENG-1': { build: [{ commitSelf: true, commitMessage: 'wip' }] }, 'ENG-2': { build: [{ files: {}, gitRun: [['checkout', '-q', '--detach', raw]] }, {}] } },
          claude: { 'ENG-2': { plan: [planListing([...files, 'feature-eng-2.mjs', 'feature-eng-2.test.mjs']), planListing(['feature-eng-2.mjs', 'feature-eng-2.test.mjs'])] } },
        });
        await gate;
      }
      return orig(...args);
    };
    await poll(h, () => !!raw);
    const b = h.issue('Second card');
    assert.equal(b, 'ENG-2');
    await poll(h, () => !!h.store.get(b) && refused(h, b));
    const rb = h.run(b);
    assert.ok(!(rb.landedShas ?? []).includes(raw));
    assert.notEqual(rb.commitSha, raw);
    assert.doesNotMatch(tgit(h.repoDir, 'log', '--format=%s', BRANCH), /^ENG-2: wip/m, 'never stamped for B onto the branch');
    release();
    await until(h, () => !!h.store.get(a)?.pushedAt && !!h.store.get(b)?.pushedAt);
    const ra = h.run(a);
    assert.match(tgit(w.bare, 'log', '-1', '--format=%s', `refs/heads/${ra.pushedBranch}`) + tgit(w.bare, 'log', '--format=%s', `refs/heads/${BRANCH}`), /ENG-1: wip/, 'A still lands its own commit (stamped as ENG-1) and it is pushed');
    assert.doesNotMatch(tgit(w.bare, 'log', '--all', '--format=%s'), /ENG-2: wip/, 'never pushed as B\'s');
    assert.equal(w.has(raw), false, 'the raw commit itself is never pushed');
  } finally {
    await h.cleanup();
  }
});

for (const where of ['discarded', 'backup'] as const) {
  test(`F2 (mutation-checked): a builder picks up a commit from ${where === 'discarded' ? 'a tamper-discarded .discarded-N folder' : 'another card\'s backup ref'}: it is never stamped, landed or pushed; the card is planned again`, async () => {
    const w = await world();
    const { h } = w;
    try {
      const base = tgit(h.repoDir, 'rev-parse', 'HEAD');
      const y = rawCommit(h.repoDir, base, 'feature-eng-1.mjs', 'export const leftover = 1;\n');
      if (where === 'discarded') {
        const aside = join(dirname(h.repoDir), 'conductor-worktrees', 'r', 'ENG-9--build.discarded-1');
        mkdirSync(dirname(aside), { recursive: true });
        tgit(h.repoDir, 'worktree', 'add', '-q', '--detach', aside, y);
        assert.ok(existsSync(aside));
      } else {
        tgit(h.repoDir, 'update-ref', 'refs/conductor-v2/ENG-9/prev-1', y);
      }
      h.scenario({ cursor: { 'ENG-1': { build: [{ files: {}, gitRun: [['checkout', '-q', '--detach', y]] }, {}] } } });
      const key = h.issue('Add the greeting');
      await until(h, () => !!h.store.get(key)?.pushedAt);
      assert.ok(refused(h, key), 'the card was planned again first');
      const r = h.run(key);
      assert.ok(!(r.landedShas ?? []).includes(y));
      assert.throws(() => tgit(h.repoDir, 'merge-base', '--is-ancestor', y, 'HEAD'), 'never landed');
      assert.equal(w.has(y), false, 'never pushed');
      assert.doesNotMatch(tgit(w.bare, 'log', '--all', '--format=%s'), /work in progress/, 'never stamped and pushed');
    } finally {
      await h.cleanup();
    }
  });
}

test('F2 / FS-3 (unit): a registered worktree whose HEAD cannot be read refuses the range; a recorded folder that no longer exists protects nothing', async () => {
  const w = await world();
  const { h } = w;
  try {
    const key = h.issue('Add the greeting');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    const base = tgit(h.repoDir, 'rev-parse', 'HEAD');
    const c = rawCommit(h.repoDir, base, 'x.txt', 'x\n');
    const st = stages(h);
    h.store.update(key, (r) => void (r.keptBuildFolders = [join(h.root, 'gone-folder')]));
    assert.equal(await st.reachableElsewhere(h.repoDir, base, c, h.repoDir), false, 'nothing else holds it (a recorded folder that is gone protects nothing)');
    const other = join(dirname(h.repoDir), 'conductor-worktrees', 'r', 'ENG-8--build');
    mkdirSync(dirname(other), { recursive: true });
    tgit(h.repoDir, 'worktree', 'add', '-q', '--detach', other, c);
    assert.equal(await st.reachableElsewhere(h.repoDir, base, c, h.repoDir), true, 'another folder holds it');
    assert.equal(await st.reachableElsewhere(h.repoDir, base, c, other), false, 'the folder being judged is left out');
    // the registered folder's HEAD can no longer be read (its admin HEAD is corrupt)
    const admin = tgit(other, 'rev-parse', '--git-dir');
    writeFileSync(join(admin, 'HEAD'), 'not a commit\n');
    assert.equal(await st.reachableElsewhere(h.repoDir, base, c, h.repoDir), true, 'fail closed');
  } finally {
    await h.cleanup();
  }
});

test('F2-c (unit, mutation-checked): the crash-window and landing ownership rule (conductorMade) refuses this card\'s own marked commit when a discarded attempt\'s folder holds it', async () => {
  const w = await world();
  const { h } = w;
  try {
    const key = h.issue('Add the greeting');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    const run = h.run(key);
    const base = tgit(h.repoDir, 'rev-parse', 'HEAD');
    const tree = tgit(h.repoDir, 'rev-parse', 'HEAD^{tree}');
    const env = { ...process.env, GIT_AUTHOR_NAME: 'X', GIT_AUTHOR_EMAIL: 'x@example.test', GIT_COMMITTER_NAME: 'X', GIT_COMMITTER_EMAIL: 'x@example.test' };
    const marked = execFileSync('git', ['commit-tree', tree, '-p', base, '-m', `${key}: from a discarded attempt\n\nBuilt by Conductor (cursor). Plan rev ${run.rev}.`], { cwd: h.repoDir, env, encoding: 'utf8' }).trim();
    const st = stages(h);
    assert.equal(await st.conductorMade(h.repoDir, base, marked, run.rev, key, h.repoDir), true, 'held by nothing else: this run\'s own');
    const aside = join(dirname(h.repoDir), 'conductor-worktrees', 'r', `${key}--build.discarded-1`);
    mkdirSync(dirname(aside), { recursive: true });
    tgit(h.repoDir, 'worktree', 'add', '-q', '--detach', aside, marked);
    assert.equal(await st.conductorMade(h.repoDir, base, marked, run.rev, key, h.repoDir), false, 'a discarded attempt\'s commit is never adopted or landed');
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── Security FS-4: a commit built on an OLDER base ─────────────────────────────
test('FS-4 (mutation-checked): A\'s folder is opened, the person\'s branch moves, B\'s folder is opened on the new tip and its builder resets onto A\'s in-progress commit: never stamped, landed or pushed for B; A still lands', async () => {
  const w = await world();
  const { h } = w;
  try {
    const files = ['feature-eng-1.mjs', 'feature-eng-1.test.mjs'];
    h.scenario({ cursor: { 'ENG-1': { build: [{ commitSelf: true, commitMessage: 'wip' }] } } });
    const a = h.issue('First card');
    let raw = '';
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const st = stages(h);
    const orig = st.land.bind(st);
    st.land = async (...args: any[]) => {
      if (args[0] === a && !raw) {
        raw = tgit(args[4], 'rev-parse', 'HEAD');
        // the person commits on their branch meanwhile: B's folder will be opened on this newer tip
        // (it touches a file B's plan lists, so B's scope check passes and only the ownership rules can refuse)
        writeFileSync(join(h.repoDir, 'feature-eng-2.mjs'), 'person moved on\n');
        tgit(h.repoDir, 'add', 'feature-eng-2.mjs');
        tgit(h.repoDir, 'commit', '-q', '-m', 'person moved on');
        h.scenario({
          cursor: { 'ENG-1': { build: [{ commitSelf: true, commitMessage: 'wip' }] }, 'ENG-2': { build: [{ files: {}, gitRun: [['reset', '-q', '--hard', raw]] }, {}] } },
          claude: { 'ENG-2': { plan: [planListing([...files, 'feature-eng-2.mjs', 'feature-eng-2.test.mjs']), planListing(['feature-eng-2.mjs', 'feature-eng-2.test.mjs'])] } },
        });
        await gate;
      }
      return orig(...args);
    };
    await poll(h, () => !!raw);
    const moved = tgit(h.repoDir, 'rev-parse', 'HEAD');
    const b = h.issue('Second card');
    await poll(h, () => !!h.store.get(b) && refused(h, b));
    const rb = h.run(b);
    assert.ok(!(rb.landedShas ?? []).includes(raw));
    assert.equal(tgit(h.repoDir, 'rev-parse', 'HEAD'), moved, 'nothing of A\'s was landed for B');
    assert.doesNotMatch(tgit(h.repoDir, 'log', '--format=%s', BRANCH), /ENG-2: wip/);
    release();
    await until(h, () => !!h.store.get(a)?.pushedAt); // (B's own later build conflicts with the person's edit at Ship: a stated honest limit)
    assert.doesNotMatch(tgit(w.bare, 'log', '--all', '--format=%s'), /ENG-2: wip/, 'never pushed as B\'s');
    assert.match(tgit(w.bare, 'log', '--all', '--format=%s'), /ENG-1: wip/, 'A still lands and is pushed');
    assert.equal(w.has(raw), false);
  } finally {
    await h.cleanup();
  }
});

test('FS-4 (unit, mutation-checked): the shared check sees a commit another folder holds on an older base, and a range that does not descend from the base is refused', async () => {
  const w = await world();
  const { h } = w;
  try {
    const key = h.issue('Add the greeting');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    const old = tgit(h.repoDir, 'rev-parse', 'HEAD~1');
    const held = rawCommit(h.repoDir, old, 'y.txt', 'y\n'); // built on the OLDER base
    const other = join(dirname(h.repoDir), 'conductor-worktrees', 'r', 'ENG-7--build');
    mkdirSync(dirname(other), { recursive: true });
    tgit(h.repoDir, 'worktree', 'add', '-q', '--detach', other, held);
    const base = tgit(h.repoDir, 'rev-parse', 'HEAD'); // the newer base
    const st = stages(h);
    assert.equal(await st.reachableElsewhere(h.repoDir, base, held, h.repoDir), true, 'held by a folder opened on an older base');
    assert.equal(await st.outsideBase(h.repoDir, base, held), true, 'it does not descend from the base');
    const fine = rawCommit(h.repoDir, base, 'z.txt', 'z\n');
    assert.equal(await st.outsideBase(h.repoDir, base, fine), false);
    // markOwn refuses the not-descending range even when no other folder holds it
    tgit(h.repoDir, 'worktree', 'remove', '--force', other);
    assert.equal(await st.reachableElsewhere(h.repoDir, base, held, h.repoDir), false);
    assert.equal(await st.markOwn(key, h.repoDir, base, held), held, 'never re-parented and stamped onto the base');
    // conductorMade refuses a marked commit of this card that was built on another base
    const tree = tgit(h.repoDir, 'rev-parse', `${old}^{tree}`);
    const run = h.run(key);
    const marked = execFileSync('git', ['commit-tree', tree, '-p', old, '-m', `${key}: on an old base\n\nBuilt by Conductor (cursor). Plan rev ${run.rev}.`], { cwd: h.repoDir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'X', GIT_AUTHOR_EMAIL: 'x@example.test', GIT_COMMITTER_NAME: 'X', GIT_COMMITTER_EMAIL: 'x@example.test' } }).trim();
    assert.equal(await st.conductorMade(h.repoDir, base, marked, run.rev, key, h.repoDir), false, 'never adopted or landed');
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── follow-up root cause: a sibling folder caught half removed ─────────────────────────────
test('F2 race (deterministic, mutation-checked): the folder snapshot waits for the repository lock, so a folder being removed (HEAD listed as zeros) is never read half way and a sound range is not refused', async () => {
  const w = await world();
  const { h } = w;
  try {
    const W = await import('../src/git/worktree.ts');
    const { realpathSync, rmSync } = await import('node:fs');
    const base = tgit(h.repoDir, 'rev-parse', 'HEAD');
    const c = rawCommit(h.repoDir, base, 'x.txt', 'x\n'); // a sound range: held by nothing else
    const sibling = join(dirname(h.repoDir), 'conductor-worktrees', 'r', 'ENG-1--T2');
    mkdirSync(dirname(sibling), { recursive: true });
    tgit(h.repoDir, 'worktree', 'add', '-q', '--detach', sibling, base);
    const st = stages(h);
    const origHeld = st.heldTips.bind(st);
    let enteredAt = 0;
    st.heldTips = async (...args: any[]) => {
      enteredAt ||= Date.now();
      return origHeld(...args);
    };
    let releasedAt = 0;
    let result: Promise<boolean> | null = null;
    await W.withRepoLock(realpathSync(h.repoDir), async () => {
      // a removal in progress, exactly as `removeDetachedBuild` leaves it between its steps: the folder and its admin HEAD are gone
      const admin = tgit(sibling, 'rev-parse', '--git-dir');
      rmSync(sibling, { recursive: true, force: true });
      rmSync(join(admin, 'HEAD'), { force: true });
      result = st.reachableElsewhere(h.repoDir, base, c, h.repoDir);
      await new Promise((r) => setTimeout(r, 500));
      tgit(h.repoDir, 'worktree', 'prune'); // the removal finishes
      releasedAt = Date.now();
    });
    assert.equal(await result!, false, 'a sound range is not refused because of a folder that was being removed');
    assert.ok(enteredAt >= releasedAt, 'the snapshot was read only after the removal released the repository lock');
  } finally {
    await h.cleanup();
  }
});
