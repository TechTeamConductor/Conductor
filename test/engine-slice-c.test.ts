// Slice C (no-human-stops plan Rev 2 items 14–17): the engine side of Ship and S13, with fake agents, real git and a BARE temp remote only.
// Nothing here can reach a real remote. Throw-away CONDUCTOR_HOMEs (the preload enforces it).
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git as tgit, makeHarness, TestClock, type Harness } from './helpers/harness.ts';
import { isolateGitHome } from './helpers/tmp-repo.ts';
import { recovering } from './helpers/recovery.ts';
import * as Rec from '../src/pipeline/recovery.ts';

isolateGitHome();
const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');
const MIN = 60_000;
const BRANCH = 'feature/work';
const ADA = { name: 'Ada Lovelace', email: 'ada@example.test' };
const stages = (h: Harness): any => (h.engine as any).stages;

interface W {
  h: Harness;
  bare: string;
  has(sha: string): boolean;
  branches(): string[];
}
async function world(o: { consent?: boolean; identity?: boolean; clock?: TestClock } = {}): Promise<W> {
  const h = await makeHarness({
    gates: false,
    ...(o.clock ? { clock: o.clock } : {}),
    config: (c) => {
      c.pipeline.runMode = 'complete-auto';
      if (o.consent === false) delete c.pipeline.completeAutoPushAck;
      else c.pipeline.completeAutoPushAck = 1700000000000;
    },
  });
  if (o.identity !== false) {
    tgit(h.repoDir, 'config', 'user.name', ADA.name);
    tgit(h.repoDir, 'config', 'user.email', ADA.email);
  }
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
    branches: () => tgit(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n').filter(Boolean).sort(),
  };
}
async function until(h: Harness, cond: () => boolean, max = 60, clock?: TestClock): Promise<void> {
  for (let i = 0; i < max; i++) {
    if (clock) clock.advance(MIN);
    await h.engine.tick();
    await h.engine.idle();
    if (cond()) return;
  }
  throw new Error('until: not reached: ' + JSON.stringify(h.store.list().map((r) => [r.key, r.status, r.next, r.pushedAt ? 'pushed' : '', r.shipHold?.reason ?? '', r.history.slice(-3).map((x) => x.text)])));
}
const refExists = (dir: string, ref: string): boolean => {
  try {
    tgit(dir, 'rev-parse', '--verify', '--quiet', ref);
    return true;
  } catch {
    return false;
  }
};

// ───────────────────────────── S13: landing failed (B4, N14, R2, R6) ─────────────────────────────
test('S13: a change that cannot be landed is pinned, verified in its kept build folder, pushed ONLY to conductor/, then the pin and folder go; the checkout is untouched; dependants wait and are told', async () => {
  const w = await world();
  const { h } = w;
  try {
    // the person has an uncommitted file the build also writes: landing refuses before touching the checkout
    const first = h.issue('Add the greeting');
    const file = `feature-${first.toLowerCase()}.mjs`;
    writeFileSync(join(h.repoDir, file), 'my own unfinished work\n');
    const state = (): string => [tgit(h.repoDir, 'rev-parse', 'HEAD'), tgit(h.repoDir, 'symbolic-ref', 'HEAD'), tgit(h.repoDir, 'ls-files', '--stage'), tgit(h.repoDir, 'status', '--porcelain=v1', '--untracked-files=all')].join('\n');
    const before = state();
    const second = h.board.user.createItem({ projectId: h.projectId, title: 'second', dependsOn: [h.board.item(first)!.id] }).key;
    let pinnedSeen = false;
    let verifiedIn = '';
    await until(h, () => {
      const r = h.store.get(first);
      if (r?.unlanded) {
        pinnedSeen ||= refExists(h.repoDir, r.unlanded.ref) && tgit(h.repoDir, 'rev-parse', r.unlanded.ref) === r.unlanded.sha;
        verifiedIn = r.unlanded.folder;
        assert.ok(!h.store.get(second), 'the dependant waits while the change is not landed or pushed');
      }
      return !!r?.pushedAt;
    });
    const r = h.run(first);
    assert.ok(pinnedSeen, 'refs/conductor-v2/<KEY>/unlanded pinned the commit');
    assert.match(verifiedIn, /./);
    assert.equal(r.status, 'ready');
    assert.equal(r.unlanded, undefined);
    assert.equal(r.unlandedPushedTo, 'conductor/feature-work');
    assert.equal(r.pushedBranch, 'conductor/feature-work');
    assert.deepEqual(w.branches(), ['conductor/feature-work', 'main'], 'never the branch the person tracks');
    assert.equal(refExists(h.repoDir, `refs/conductor-v2/${first}/unlanded`), false, 'the pin is deleted after the push');
    assert.equal(existsSync(verifiedIn), false, 'the kept build folder is removed after the push');
    assert.equal(state(), before, 'the person\'s checkout (branch, HEAD, index, status) is unchanged');
    assert.equal(readFileSync(join(h.repoDir, file), 'utf8'), 'my own unfinished work\n');
    assert.ok(h.calls().some((c) => c.stage === 'verify'), 'verify ran');
    assert.ok(r.history.some((x) => /Not landed on your checkout/.test(x.text)));
    assert.ok(r.history.some((x) => /pushed only to conductor\/feature-work/.test(x.text)));
    assert.equal(tgit(w.bare, 'log', '-1', '--format=%an <%ae>', 'refs/heads/conductor/feature-work'), `${ADA.name} <${ADA.email}>`);
    // the dependant starts only now and its card says it builds without the change
    await until(h, () => !!h.store.get(second));
    assert.ok(h.run(second).history.some((x) => new RegExp(`${first} was not landed on your checkout; it was pushed only to conductor/feature-work. This card builds without that change.`).test(x.text)));
  } finally {
    await h.cleanup();
  }
});

test('S13 without the push consent: the pin and folder stay, dependants wait, and it lands by itself once the checkout can take it (pin and folder removed)', async () => {
  const clock = new TestClock(10_000_000);
  const w = await world({ consent: false, clock });
  const { h } = w;
  try {
    const key = h.issue('Add the greeting');
    const file = join(h.repoDir, `feature-${key.toLowerCase()}.mjs`);
    writeFileSync(file, 'mine\n');
    const dependant = h.board.user.createItem({ projectId: h.projectId, title: 'second', dependsOn: [h.board.item(key)!.id] }).key;
    await until(h, () => h.store.get(key)?.status === 'ready' && !!h.store.get(key)?.unlanded, 60, clock);
    const u = h.run(key).unlanded!;
    assert.ok(refExists(h.repoDir, u.ref));
    assert.equal(h.run(key).needsHuman, undefined);
    assert.deepEqual(w.branches(), ['main'], 'nothing is pushed without the consent');
    for (let i = 0; i < 3; i++) { await h.engine.tick(); await h.engine.idle(); }
    assert.ok(!h.store.get(dependant), 'the dependant waits until the change lands (no push in this mode)');
    // the person removes their file: the next cheap retry lands it
    const { rmSync } = await import('node:fs');
    rmSync(file);
    await until(h, () => !h.store.get(key)?.unlanded, 30, clock);
    assert.equal(tgit(h.repoDir, 'rev-parse', 'HEAD'), h.run(key).commitSha);
    assert.equal(refExists(h.repoDir, u.ref), false);
    assert.equal(existsSync(u.folder), false);
    await until(h, () => !!h.store.get(dependant), 10, clock);
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── Security C-1: the S13 commit list never claims the person's commits ─────────────────────────────
/** The person's own unpushed commit, made before the card starts (the base the build folder is opened at). */
function personCommit(h: Harness): string {
  writeFileSync(join(h.repoDir, 'mine.txt'), 'my own work\n');
  tgit(h.repoDir, 'add', 'mine.txt');
  tgit(h.repoDir, 'commit', '-q', '-m', 'my own work');
  return tgit(h.repoDir, 'rev-parse', 'HEAD');
}
/** Just before the landing: the person resets, amends or switches branches, then leaves a file the build also writes (landing refuses). */
function moveBeforeLanding(h: Harness, key: string, how: 'reset' | 'amend' | 'switch', collide = true): void {
  const st = stages(h);
  const orig = st.land.bind(st);
  let done = false;
  st.land = async (...args: unknown[]) => {
    if (!done) {
      done = true;
      if (how === 'reset') tgit(h.repoDir, 'reset', '-q', '--hard', 'HEAD~1');
      if (how === 'amend') tgit(h.repoDir, 'commit', '-q', '--amend', '-m', 'my own work, amended');
      if (how === 'switch') tgit(h.repoDir, 'checkout', '-q', '-b', 'other', 'main');
      if (collide) writeFileSync(join(h.repoDir, `feature-${key.toLowerCase()}.mjs`), 'mine\n');
    }
    return orig(...args);
  };
}

for (const how of ['reset', 'amend', 'switch'] as const) {
  test(`Security C-1 (mutation-checked): the person ${how === 'switch' ? 'switches branches' : `${how}s their unpushed commit`} after the build starts and the landing fails: their commit is never recorded, pushed or re-keyed`, async () => {
    const w = await world();
    const { h } = w;
    try {
      const mine = personCommit(h);
      const key = h.issue('Add the greeting');
      moveBeforeLanding(h, key, how);
      let shas: string[] = [];
      await until(h, () => {
        const r = h.store.get(key);
        if (r?.unlanded) shas = r.unlanded.shas;
        return !!r?.pushedAt;
      });
      const r = h.run(key);
      assert.ok(shas.length > 0, 'the change was pinned');
      assert.ok(!shas.includes(mine), 'the person\'s commit is never in the card\'s own list');
      assert.ok(!(r.landedShas ?? []).includes(mine));
      assert.match(r.pushedBranch ?? '', /^conductor\//);
      assert.equal(w.has(mine), false, 'the person\'s commit never leaves');
      assert.doesNotMatch(tgit(w.bare, 'log', '--all', '--format=%s'), /my own work/, 'never pushed, never re-keyed');
      assert.throws(() => tgit(w.bare, 'cat-file', '-e', `refs/heads/${r.pushedBranch}:mine.txt`));
    } finally {
      await h.cleanup();
    }
  });
}

test('Security C-1 (mutation-checked): the landing retry never fast-forwards the person\'s branch over a commit they reset away', async () => {
  const clock = new TestClock(30_000_000);
  const w = await world({ consent: false, clock });
  const { h } = w;
  try {
    const mine = personCommit(h);
    const key = h.issue('Add the greeting');
    moveBeforeLanding(h, key, 'reset');
    await until(h, () => h.store.get(key)?.status === 'ready' && !!h.store.get(key)?.unlanded, 60, clock);
    const head = tgit(h.repoDir, 'rev-parse', 'HEAD');
    const { rmSync } = await import('node:fs');
    rmSync(join(h.repoDir, `feature-${key.toLowerCase()}.mjs`)); // the checkout could take a fast-forward now
    for (let i = 0; i < 8; i++) { clock.advance(61 * MIN); await h.engine.tick(); await h.engine.idle(); }
    assert.equal(tgit(h.repoDir, 'rev-parse', 'HEAD'), head, 'the branch is not moved');
    assert.throws(() => tgit(h.repoDir, 'merge-base', '--is-ancestor', mine, 'HEAD'), 'the reset commit never comes back');
    assert.ok(h.run(key).unlanded, 'it keeps waiting (an honest limit)');
    assert.equal(h.run(key).needsHuman, undefined);
  } finally {
    await h.cleanup();
  }
});

test('Security C-1 (mutation-checked): a commit that fails the ownership rule (no Conductor marker) is never pinned or landed; the card is planned again', async () => {
  const w = await world();
  const { h } = w;
  try {
    const key = h.issue('Add the greeting');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    // a commit on top of the checkout's tip that this run did not make (no marker), as if found in a build folder
    const base = tgit(h.repoDir, 'rev-parse', 'HEAD');
    const tree = tgit(h.repoDir, 'rev-parse', 'HEAD^{tree}');
    const foreign = execFileSync('git', ['commit-tree', tree, '-p', base, '-m', `${key}: not made by this run`], { cwd: h.repoDir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'X', GIT_AUTHOR_EMAIL: 'x@example.test', GIT_COMMITTER_NAME: 'X', GIT_COMMITTER_EMAIL: 'x@example.test' } }).trim();
    writeFileSync(join(h.repoDir, 'dirt.txt'), 'x\n');
    h.store.update(key, (r) => { r.status = 'running'; r.next = 'build'; r.pushedAt = undefined; });
    const repo = h.cfg.repos[0];
    const got = await stages(h).landOrPin(key, repo, foreign, join(h.root, 'no-folder'), base);
    const r = h.run(key);
    assert.equal(got, null);
    assert.equal(r.unlanded, undefined, 'never pinned');
    assert.equal(refExists(h.repoDir, `refs/conductor-v2/${key}/unlanded`), false);
    assert.ok(!(r.landedShas ?? []).includes(foreign), 'never recorded');
    assert.equal(tgit(h.repoDir, 'rev-parse', 'HEAD'), base, 'never landed');
    assert.equal(Rec.classOf(r.recovery!.code), 'fresh', 'the card is planned again');
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── Security C-2: the normal landing never restores a commit the person reset away ─────────────────────────────
for (const how of ['reset', 'amend'] as const) {
  test(`Security C-2 (mutation-checked): the person ${how}s away their commit while the build runs and the landing succeeds: it is never restored, recorded, pushed or given the card key`, async () => {
    const w = await world();
    const { h } = w;
    try {
      const mine = personCommit(h);
      const key = h.issue('Add the greeting');
      moveBeforeLanding(h, key, how, false);
      await until(h, () => !!h.store.get(key)?.pushedAt);
      const r = h.run(key);
      assert.equal(r.unlanded, undefined, 'it landed');
      assert.throws(() => tgit(h.repoDir, 'merge-base', '--is-ancestor', mine, 'HEAD'), 'the commit is not put back on the branch');
      assert.ok(!(r.landedShas ?? []).includes(mine), 'never recorded as Conductor\'s');
      assert.equal(w.has(mine), false, 'never pushed');
      assert.doesNotMatch(tgit(w.bare, 'log', '--all', '--format=%s'), /^my own work$|: my own work$/m, 'never pushed or re-keyed');
      assert.ok(existsSync(join(h.repoDir, `feature-${key.toLowerCase()}.mjs`)), 'the card\'s own change landed');
      if (how === 'reset') assert.equal(existsSync(join(h.repoDir, 'mine.txt')), false, 'the reset file stays gone');
    } finally {
      await h.cleanup();
    }
  });
}

// ───────────────────────────── Security C-3: markOwn never stamps a commit the run did not make ─────────────────────────────
test('Security C-3 (mutation-checked): a builder that moves its folder onto the person\'s local branch: those commits are never stamped, landed or pushed; the card is planned again', async () => {
  const w = await world();
  const { h } = w;
  try {
    // the person's private branch `side`, descending from the build base, touching the very file the plan lists
    tgit(h.repoDir, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(h.repoDir, 'feature-eng-1.mjs'), 'my private work\n');
    tgit(h.repoDir, 'add', '-A');
    tgit(h.repoDir, 'commit', '-q', '-m', 'side work');
    const side = tgit(h.repoDir, 'rev-parse', 'HEAD');
    tgit(h.repoDir, 'checkout', '-q', BRANCH);
    h.scenario({ cursor: { '*': { build: [{ files: {}, gitRun: [['reset', '-q', '--hard', 'side']] }, {}] } } });
    const key = h.issue('Add the greeting');
    assert.equal(key, 'ENG-1');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    const r = h.run(key);
    const hist = r.history.map((x) => x.text);
    assert.ok(hist.some((t) => /^R-fresh: planning again/.test(t)), 'the card was planned again');
    assert.ok(!(r.landedShas ?? []).includes(side));
    assert.equal(w.has(side), false, 'never pushed');
    const pushed = tgit(w.bare, 'log', '--all', '--format=%s%n%b');
    assert.doesNotMatch(pushed, /side work/, 'never stamped and pushed');
    assert.doesNotMatch(tgit(h.repoDir, 'log', BRANCH, '--format=%s'), /side work/, 'never landed on the person\'s branch');
    assert.doesNotMatch(readFileSync(join(h.repoDir, 'feature-eng-1.mjs'), 'utf8'), /my private work/);
  } finally {
    await h.cleanup();
  }
});

test('Security C-3 (mutation-checked): a builder that checks out another card\'s (unlanded) build commit: it is never stamped, landed or pushed as this card\'s', async () => {
  const clock = new TestClock(40_000_000);
  const w = await world({ consent: false, clock });
  const { h } = w;
  try {
    const a = h.issue('First card');
    writeFileSync(join(h.repoDir, `feature-${a.toLowerCase()}.mjs`), 'mine\n'); // A cannot land: it is pinned, on no branch
    await until(h, () => h.store.get(a)?.status === 'ready' && !!h.store.get(a)?.unlanded, 60, clock);
    const x = h.run(a).unlanded!.sha;
    h.scenario({ cursor: { 'ENG-2': { build: [{ files: {}, gitRun: [['checkout', '-q', '--detach', x]] }, {}] }, '*': { build: [{}] } } });
    const b = h.issue('Second card');
    assert.equal(b, 'ENG-2');
    await until(h, () => (h.store.get(b)?.history ?? []).some((t) => /^R-fresh: planning again/.test(t.text)), 60, clock);
    const rb = h.run(b);
    assert.ok(!(rb.landedShas ?? []).includes(x));
    assert.ok(!(rb.unlanded?.shas ?? []).includes(x));
    assert.notEqual(rb.commitSha, x);
    assert.throws(() => tgit(h.repoDir, 'merge-base', '--is-ancestor', x, 'HEAD'), 'never landed');
    assert.doesNotMatch(tgit(h.repoDir, 'log', '--all', '--format=%s'), /^ENG-2: ENG-1/m, 'never stamped with this card\'s key on any ref');
    assert.deepEqual(w.branches(), ['main'], 'nothing pushed');
  } finally {
    await h.cleanup();
  }
});

test('Security C-3 (unit, mutation-checked): markOwn refuses a range with a commit another run records, or one carrying another card\'s key or marker', async () => {
  const w = await world();
  const { h } = w;
  try {
    const key = h.issue('Add the greeting');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    const other = h.issue('Second card');
    await until(h, () => !!h.store.get(other)?.pushedAt);
    const base = tgit(h.repoDir, 'rev-parse', 'HEAD');
    const tree = tgit(h.repoDir, 'rev-parse', 'HEAD^{tree}');
    const mk = (msg: string): string => execFileSync('git', ['commit-tree', tree, '-p', base, '-m', msg], { cwd: h.repoDir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'X', GIT_AUTHOR_EMAIL: 'x@example.test', GIT_COMMITTER_NAME: 'X', GIT_COMMITTER_EMAIL: 'x@example.test' } }).trim();
    // recorded by another run, otherwise looking like a plain builder commit of this card
    const owned = mk(`${key}: builder work`);
    h.store.update(other, (r) => void (r.landedShas = [...(r.landedShas ?? []), owned]));
    assert.equal(await stages(h).markOwn(key, h.repoDir, base, owned), owned, 'another run\'s commit is never stamped');
    // another card's key, recorded by nobody
    const keyed = mk(`${other}: their work`);
    assert.equal(await stages(h).markOwn(key, h.repoDir, base, keyed), keyed, 'another card\'s key is never stamped over');
    // a marker of a plan revision this run never had is refused too
    const later = mk(`${key}: from elsewhere\n\nBuilt by Conductor (cursor). Plan rev 99.`);
    const onTop = execFileSync('git', ['commit-tree', tree, '-p', later, '-m', 'builder work on top'], { cwd: h.repoDir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'X', GIT_AUTHOR_EMAIL: 'x@example.test', GIT_COMMITTER_NAME: 'X', GIT_COMMITTER_EMAIL: 'x@example.test' } }).trim();
    assert.equal(await stages(h).markOwn(key, h.repoDir, base, onTop), onTop, 'a range holding another run\'s marker is refused whole: nothing in it is stamped');
    // a plain builder commit is stamped
    const plain = mk('builder work');
    const stamped = await stages(h).markOwn(key, h.repoDir, base, plain);
    assert.notEqual(stamped, plain, 'a commit made in the folder by this run is stamped');
    assert.match(tgit(h.repoDir, 'log', '-1', '--format=%B', stamped), new RegExp(`^${key}: builder work\\n\\nBuilt by Conductor \\(builder commit\\)\\. Plan rev \\d+\\.`));
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── Reviewer M19: a checkout that differs after a failed landing ─────────────────────────────
test('Reviewer M19 (mutation-checked): a checkout state that differs after a failed landing is reported on the card; nothing is changed or repaired', async () => {
  const w = await world();
  const { h } = w;
  try {
    const key = h.issue('Add the greeting');
    writeFileSync(join(h.repoDir, `feature-${key.toLowerCase()}.mjs`), 'mine\n');
    const state = (): string => [tgit(h.repoDir, 'rev-parse', 'HEAD'), tgit(h.repoDir, 'ls-files', '--stage'), tgit(h.repoDir, 'status', '--porcelain=v1', '--untracked-files=all')].join('\n');
    const before = state();
    let n = 0;
    stages(h).checkoutProbe = async () => `state-${n++}`; // the test hook: every read differs
    await until(h, () => !!h.store.get(key)?.unlanded);
    assert.ok(h.run(key).history.some((x) => /Your checkout changed while Conductor tried to land it; Conductor did not repair it/.test(x.text)));
    assert.equal(state(), before, 'nothing in the checkout was changed or repaired');
    assert.equal(readFileSync(join(h.repoDir, `feature-${key.toLowerCase()}.mjs`), 'utf8'), 'mine\n');
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── N9 / A3-3: a canceled dependency is never pushed ─────────────────────────────
test('N9 (mutation-checked): a card built on a canceled card\'s landed commit pushes only its own commit, to conductor/; the canceled commit never leaves', async () => {
  const w = await world({ consent: false });
  const { h } = w;
  try {
    const a = h.issue('Add the greeting');
    await until(h, () => h.store.get(a)?.status === 'ready');
    const aSha = h.run(a).commitSha!;
    assert.equal(tgit(h.repoDir, 'rev-parse', 'HEAD'), aSha, 'landed on the checkout');
    h.store.update(a, (r) => void (r.status = 'aborted')); // canceled after it landed
    h.cfg.pipeline.completeAutoPushAck = 1700000000000;
    const b = h.issue('Add the farewell');
    await until(h, () => !!h.store.get(b)?.pushedAt);
    const rb = h.run(b);
    assert.equal(rb.pushedBranch, 'conductor/feature-work');
    assert.equal(w.has(aSha), false, 'the canceled card\'s commit is not in the pushed objects');
    assert.equal(w.has(rb.commitSha!), false, 'the own commit is pushed as a replayed copy');
    assert.ok(rb.history.some((x) => new RegExp(`Only this card’s own commits were pushed.*left out: ${a}'s commit`).test(x.text)));
    const tree = tgit(w.bare, 'ls-tree', '-r', '--name-only', 'refs/heads/conductor/feature-work');
    assert.doesNotMatch(tree, new RegExp(`feature-${a.toLowerCase()}`), 'no canceled change in the pushed tree');
    assert.match(tree, new RegExp(`feature-${b.toLowerCase()}`));
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── D4: fallback identity in the engine ─────────────────────────────
test('D4: no usable identity recorded before the build: automatic Ship signs as the fallback identity, says so, and never writes git config', async () => {
  const w = await world({ identity: false });
  const { h } = w;
  try {
    const key = h.issue('Add the greeting');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    const r = h.run(key);
    assert.equal(r.shipIdentity, undefined);
    assert.equal(tgit(w.bare, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', `refs/heads/${r.pushedBranch}`), 'TechTeamConductor <support@bargainn.io>|TechTeamConductor <support@bargainn.io>');
    assert.ok(r.history.some((x) => /Signed as the fallback identity TechTeamConductor <support@bargainn.io>/.test(x.text)));
    assert.throws(() => tgit(h.repoDir, 'config', '--get', 'user.name'), 'git config is never written');
  } finally {
    await h.cleanup();
  }
});

test('D4: a valid snapshot is never replaced by the fallback', async () => {
  const w = await world();
  const { h } = w;
  try {
    const key = h.issue('Add the greeting');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    assert.equal(tgit(w.bare, 'log', '-1', '--format=%an <%ae>', `refs/heads/${h.run(key).pushedBranch}`), `${ADA.name} <${ADA.email}>`);
    assert.ok(h.run(key).history.some((x) => /Signed with your git identity recorded before the build/.test(x.text)));
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── Ship holds auto-retry (B3; H1, H4, H8, H10) ─────────────────────────────
test('every Ship hold keeps the card Ready and retries by itself with the backoff in the hold (2, 5, 15, 60 min); no click is needed', async () => {
  const clock = new TestClock(20_000_000);
  const w = await world({ clock });
  const { h } = w;
  try {
    tgit(h.repoDir, 'remote', 'set-url', 'origin', join(h.root, 'missing.git')); // H4: the remote cannot be reached
    const key = h.issue('Add the greeting');
    await until(h, () => !!h.store.get(key)?.shipHold, 60);
    const h1 = h.run(key).shipHold!;
    assert.equal(h.run(key).status, 'ready');
    assert.equal(h1.attempts, 1);
    assert.equal(h1.nextAt, h1.at + 2 * MIN);
    clock.advance(2 * MIN);
    await h.engine.tick();
    await h.engine.idle();
    const h2 = h.run(key).shipHold!;
    assert.equal(h2.attempts, 2, 'retried by itself');
    assert.equal(h2.nextAt, h2.at + 5 * MIN);
    clock.advance(4 * MIN);
    await h.engine.tick();
    await h.engine.idle();
    assert.equal(h.run(key).shipHold!.attempts, 2, 'not before its backoff');
    tgit(h.repoDir, 'remote', 'set-url', 'origin', w.bare); // the remote is back
    clock.advance(MIN);
    await until(h, () => !!h.store.get(key)?.pushedAt, 10);
    assert.equal(h.run(key).shipHold, undefined);
    assert.equal(h.run(key).needsHuman, undefined);
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── the final table and static checks ─────────────────────────────
test('Slice C table: in Complete auto every ladder code ends recovering with a scheduled check (card_deleted: cancelled quietly) — never needs_human', async () => {
  const clock = new TestClock(50_000_000);
  const h = await makeHarness({ gates: false, clock, config: (c) => void (c.pipeline.runMode = 'complete-auto') });
  try {
    let parked = 0;
    const update = h.store.update.bind(h.store);
    h.store.update = (k, fn) => {
      const r = update(k, fn);
      if (r.status === 'needs_human') parked++;
      return r;
    };
    assert.ok(Rec.CODES.length >= 30);
    for (const code of Rec.CODES) {
      const key = h.issue(`card for ${code}`);
      await h.settle();
      if (code === 'restart_guard') h.store.update(key, (r) => void (r.restartTimes = []));
      h.store.update(key, (r) => { r.status = 'running'; r.next = 'build'; });
      await stages(h).toNeedsHuman(key, `${code}: stopped`, 'build', undefined, undefined, code);
      const r = h.run(key);
      assert.notEqual(r.status, 'needs_human', code);
      if (code === 'card_deleted') continue; // the run is cancelled quietly on its next tick (A3 table)
      recovering(r, undefined, code);
      assert.ok(['transient', 'switch', 'fresh', 'tamper', 'cancel'].includes(Rec.classOf(code)), code);
    }
    assert.equal(parked, 0, 'needs_human was never written');
  } finally {
    await h.cleanup();
  }
});

test('Slice C static: no placeholder wait or "Slice C" stub is left in the engine, the ladder, the view or the UI', () => {
  const files = ['src/pipeline/recovery.ts', 'src/pipeline/engine.ts', 'src/pipeline/stages.ts', 'src/pipeline/graph-build.ts', 'src/pipeline/view.ts', 'src/types.ts', 'ui/app.js'];
  for (const f of files) {
    const src = readFileSync(join(ROOT, f), 'utf8');
    assert.doesNotMatch(src, /RECOVERY_PLACEHOLDER|Rec\.PLACEHOLDER|export const PLACEHOLDER|recovery\.placeholder|rec\.placeholder|placeholder: (true|false|PLACEHOLDER\.has)|SLICE C|S13: Slice C|not built yet/, f);
  }
  const rec = readFileSync(join(ROOT, 'src/pipeline/recovery.ts'), 'utf8');
  assert.match(rec, /export type RecoveryClass = 'transient' \| 'switch' \| 'fresh' \| 'tamper' \| 'cancel';/);
  assert.doesNotMatch(readFileSync(join(ROOT, 'src/pipeline/engine.ts'), 'utf8'), /\.placeholder\b/);
  // every landing failure in a single task goes through the S13 path, never straight to a stop
  const st = readFileSync(join(ROOT, 'src/pipeline/stages.ts'), 'utf8');
  assert.equal((st.match(/'landing'\)/g) ?? []).length, 2, 'only notLanded itself (Per settings park, pin failure) names the landing code');
  assert.ok(readdirSync(join(ROOT, 'src/pipeline')).length > 0);
});
