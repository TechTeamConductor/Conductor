// no-human-stops Slice B (secrets; plan Rev 2 items 9–13; Security N10, N11; Reviewer R4, A3-1). Fake agents only, a BARE temp remote only,
// throw-away CONDUCTOR_HOMEs. Every pushed commit is scanned: no value ever reaches pushed history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git as tgit, makeHarness, type Harness } from './helpers/harness.ts';
import { recovering } from './helpers/recovery.ts';
import { isolateGitHome } from './helpers/tmp-repo.ts';
import { comments } from './helpers/util.ts';
import { foldRange, protectedCommit, safeName, shipExcludeEdits } from '../src/pipeline/strip.ts';
import { secretsLine } from '../src/pipeline/prompts.ts';

isolateGitHome();
const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');
// built from pieces so no scanner reading this file sees a token-shaped literal
const TOKEN = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const BRANCH = 'feature/work';

async function world(): Promise<{ h: Harness; bare: string }> {
  const h = await makeHarness({ gates: false, config: (c) => { c.pipeline.runMode = 'complete-auto'; c.pipeline.completeAutoPushAck = 1700000000000; } });
  tgit(h.repoDir, 'config', 'user.name', 'Ada Lovelace');
  tgit(h.repoDir, 'config', 'user.email', 'ada@example.test');
  const bare = join(h.root, 'remote.git');
  tgit(h.repoDir, 'init', '--bare', '-q', bare);
  tgit(h.repoDir, 'remote', 'add', 'origin', bare);
  tgit(h.repoDir, 'push', '-q', 'origin', 'main');
  tgit(h.repoDir, 'fetch', '-q', 'origin');
  tgit(h.repoDir, 'checkout', '-q', '-b', BRANCH);
  return { h, bare };
}
async function until(h: Harness, ok: () => boolean, ticks = 120): Promise<void> {
  for (let i = 0; i < ticks && !ok(); i++) {
    await h.engine.tick();
    await h.engine.idle();
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(ok(), `until: not reached: ${JSON.stringify(h.store.list().map((r) => [r.key, r.status, r.next, r.recovery?.code]))}`);
}
/** Everything that left the machine: every commit on the bare remote — contents, messages, authors and file names. */
function pushedHistory(bare: string): string {
  const refs = tgit(bare, 'for-each-ref', '--format=%(refname)');
  if (!refs) return '';
  return [
    tgit(bare, 'log', '--all', '-p', '--no-color', '--format=%an %ae %cn %ce%n%B'),
    tgit(bare, 'log', '--all', '--name-only', '--format=%H'),
  ].join('\n');
}
const builds = (h: Harness) => h.calls().filter((c) => c.who === 'cursor' && c.stage === 'build').length;
const lines = (h: Harness, key: string) => h.run(key).history.map((l) => l.text);

test('B: a secret in source code (committed by the builder) is removed before landing — fix task with file:line, fold, rescan — and never reaches pushed history', async () => {
  const { h, bare } = await world();
  try {
    h.scenario({ cursor: { '*': { build: [{ files: { 'src/leak.mjs': `export const token = "${TOKEN}";\n` }, commitSelf: true }, { files: { 'src/leak.mjs': 'export const token = process.env.API_TOKEN;\n' } }] } } });
    const key = h.issue('Use the API');
    await until(h, () => !!h.store.get(key)?.pushedAt, 160);
    assert.ok(lines(h, key).some((l) => l === 'Before landing: fix task for 1 place(s)'));
    const prompt = readFileSync(join(h.home, 'runs', key, 'prompt-build-1.md'), 'utf8');
    assert.match(prompt, /Remove the secret-looking value at: src\/leak\.mjs:1\./, 'file:line only');
    assert.doesNotMatch(prompt, new RegExp(TOKEN), 'never the value');
    assert.ok(lines(h, key).some((l) => /removed a secret-looking value from this card's own commits/.test(l)));
    assert.doesNotMatch(pushedHistory(bare), new RegExp(TOKEN));
    assert.equal(tgit(h.repoDir, 'log', '--format=%H', '-S', TOKEN, BRANCH), '', 'it never landed on the person\'s branch either');
    assert.equal(h.run(key).pushedBranch, BRANCH, 'nothing on the person\'s branch needed cleaning: the normal target');
  } finally {
    await h.cleanup();
  }
});

test('B: a secret in a commit message is replaced in the card\'s own commits before landing (the author too); nothing pushed carries it', async () => {
  const { h, bare } = await world();
  try {
    h.scenario({ cursor: { '*': { build: [{ files: { 'src/ok.mjs': 'export const ok = 1;\n' }, commitSelf: true, commitMessage: `add ok (token ${TOKEN})` }] } } });
    const key = h.issue('A message');
    await until(h, () => !!h.store.get(key)?.pushedAt, 160);
    assert.doesNotMatch(pushedHistory(bare), new RegExp(TOKEN));
    assert.equal(tgit(h.repoDir, 'log', '--format=%H', `--grep=${TOKEN}`, BRANCH), '');
    // Reviewer B-4: the card says the author was replaced locally and that Ship re-authors it at push
    assert.ok(lines(h, key).some((l) => /the author is "Conductor" on your local branch; Ship re-authors it as you when it pushes/.test(l)));
  } finally {
    await h.cleanup();
  }
});

test('B: a secret in a file NAME is renamed in the card\'s own commits before landing; no pushed name carries it', async () => {
  const { h, bare } = await world();
  try {
    h.scenario({ cursor: { '*': { build: [{ files: { [`notes/${TOKEN}.txt`]: 'hello\n', 'src/ok.mjs': 'export const ok = 1;\n' }, commitSelf: true }] } } });
    const key = h.issue('A name');
    await until(h, () => !!h.store.get(key)?.pushedAt, 160);
    const pushed = pushedHistory(bare);
    assert.doesNotMatch(pushed, new RegExp(TOKEN));
    assert.match(pushed, /notes\/renamed-by-conductor-[0-9a-f]{10}\.txt/);
    assert.equal(safeName(`notes/${TOKEN}.txt`).includes(TOKEN), false);
  } finally {
    await h.cleanup();
  }
});

test('B (mutation-checked fold): a secret in a file edited again by later commits is gone from EVERY commit; the fix commit is folded into the one that introduced it', async () => {
  const { h, bare } = await world();
  try {
    h.scenario({ cursor: { '*': { build: [
      { files: { 'src/a.mjs': `export const a = "${TOKEN}";\nexport const b = 1;\n` }, commitSelf: true },
      { files: { 'src/a.mjs': 'export const a = process.env.A;\nexport const b = 2;\n' }, commitSelf: true, commitMessage: 'edit a again' },
    ] } } });
    const key = h.issue('Edited twice');
    await until(h, () => !!h.store.get(key)?.pushedAt, 160);
    const base = h.run(key).baseSha;
    const own = tgit(h.repoDir, 'rev-list', `${base}..${BRANCH}`).split('\n').filter(Boolean);
    for (const c of own) assert.doesNotMatch(tgit(h.repoDir, 'show', '--no-color', c), new RegExp(TOKEN), c);
    assert.doesNotMatch(pushedHistory(bare), new RegExp(TOKEN));
    assert.match(tgit(h.repoDir, 'show', `${BRANCH}:src/a.mjs`), /process\.env\.A/);
    assert.ok(!lines(h, key).some((l) => /^R-fresh/.test(l)), 'folded on the first attempt (no fresh start needed)');
    assert.ok(lines(h, key).some((l) => /removed a secret-looking value from this card's own commits/.test(l)));
  } finally {
    await h.cleanup();
  }
});

test('B: a builder that keeps the value gets two fix tasks, then R-fresh (never parked, never committed)', async () => {
  const { h, bare } = await world();
  try {
    h.scenario({ cursor: { '*': { build: [{ files: { 'src/leak.mjs': `export const token = "${TOKEN}";\n` } }] } } });
    const key = h.issue('Keeps leaking');
    await h.settle();
    const r = h.run(key);
    assert.equal(r.needsHuman, undefined);
    const ls = lines(h, key);
    const freshAt = ls.findIndex((l) => /^R-fresh: planning again \(fresh start 1\) — A secret-looking value could not be removed in two tries/.test(l));
    assert.ok(freshAt > 0, 'R-fresh after the strips');
    assert.equal(ls.slice(0, freshAt).filter((l) => /^Before landing: fix task/.test(l)).length, 2, 'exactly two fix tasks before it');
    assert.ok(builds(h) >= 3);
    assert.equal(tgit(h.repoDir, 'log', '--all', '--format=%H', '-S', TOKEN), '', 'never committed');
    assert.equal(pushedHistory(bare).includes(TOKEN), false);
    recovering(h.run(key));
  } finally {
    await h.cleanup();
  }
});

test('B (Reviewer A3-1): a file too large to commit is left out — never called a secret — and the rest lands', async () => {
  const h = await makeHarness({ gates: false, config: (c) => { c.pipeline.runMode = 'complete-auto'; } });
  try {
    h.scenario({ cursor: { '*': { build: [{ files: { 'src/ok.mjs': 'export const ok = 1;\n' }, bigFile: { path: 'data/big.bin.txt', bytes: 6 * 1024 * 1024 } }, { files: { 'src/ok.mjs': 'export const ok = 2;\n' } }] } } });
    const key = h.issue('Big file');
    await h.settle();
    const r = h.run(key);
    assert.equal(r.status, 'ready', JSON.stringify(r.recovery));
    const line = lines(h, key).find((l) => /too-large file/.test(l))!;
    assert.ok(line, 'left out, with a note');
    assert.match(line, /\(not a secret\)/);
    assert.doesNotMatch(line.replace('(not a secret)', ''), /secret/i);
    assert.equal(tgit(h.repoDir, 'ls-tree', '-r', '--name-only', 'HEAD').includes('data/big.bin.txt'), false, 'not committed');
  } finally {
    await h.cleanup();
  }
});

test('B (items 9, 10): a plan reply without the secrets claim is rejected (corrective re-ask); the plan shows the Secrets line', async () => {
  const h = await makeHarness({ gates: false, config: (c) => { c.pipeline.runMode = 'complete-auto'; } });
  try {
    const noSecrets = {
      summary: 'Implement it.', blocked: { is: false, questions: [] }, assumptions: [], currentState: 'x', expectedState: 'y',
      acceptanceCriteria: [{ id: 'AC1', text: 'works', verification: 'node --test' }], filesToChange: [{ path: 'feature-eng-1.mjs', action: 'create', change: 'c', reason: 'AC1' }],
      steps: ['s'], testing: { commands: ['npm test'], cases: ['c'] }, risks: [], coverage: [{ requirement: 'r', change: 'c', verification: 'v' }], complexity: 'S',
    };
    h.scenario({ claude: { '*': { plan: [{ raw: noSecrets }, { json: { secrets: { included: false, sources: ['API_TOKEN'] } } }] } } });
    const key = h.issue('Secrets line');
    await h.settle();
    assert.equal(h.run(key).status, 'ready');
    assert.ok(h.run(key).history.length > 0);
    const md = readFileSync(join(h.home, 'runs', key, 'plan-1.md'), 'utf8');
    assert.match(md, /^Secrets: none included; credentials are read from `API_TOKEN`$/m);
    const calls = h.calls().filter((c) => c.who === 'claude' && c.stage === 'plan').length;
    assert.equal(calls, 2, 'the reply without the claim was rejected once');
    assert.equal(secretsLine({}), 'Secrets: none included; credentials are read from none', 'old plan files default to none');
    assert.equal(secretsLine({ secrets: { included: false, sources: ['ok_NAME', 'sk-live value!'] } }), 'Secrets: none included; credentials are read from `ok_NAME`', 'only name-shaped sources are shown');
  } finally {
    await h.cleanup();
  }
  const prompts = ['plan.md', 'plan-review.md', 'build.md', 'build-item.md', 'fix.md'].map((f) => readFileSync(join(ROOT, 'prompts', f), 'utf8'));
  for (const p of prompts.slice(0, 1).concat(prompts.slice(2))) assert.match(p, /Never hard-code a credential, token, key, password or `\.env` value anywhere/);
  assert.match(prompts[0]!, /Secrets: none included; credentials are read from <names>/);
  assert.match(prompts[1]!, /A plan without that line[\s\S]*?has a blocking problem/);
});

test('B (item 10): a plan that says it includes a secret value is planned again', async () => {
  const h = await makeHarness({ gates: false, config: (c) => { c.pipeline.runMode = 'complete-auto'; } });
  try {
    h.scenario({ claude: { '*': { plan: [{ json: { secrets: { included: true, sources: [] } } }, { json: {} }] } } });
    const key = h.issue('Included');
    await h.settle();
    assert.equal(h.run(key).status, 'ready');
    assert.ok(lines(h, key).some((l) => /^R-fresh: planning again \(fresh start 1\) — The plan said it includes a secret value/.test(l)));
  } finally {
    await h.cleanup();
  }
});

test('B (N10, mutation-checked): a commit on the person\'s branch, on any branch or on a remote is never rewritten', async () => {
  const h = await makeHarness({ gates: false });
  try {
    const repo = h.repoDir;
    const base = tgit(repo, 'rev-parse', 'HEAD');
    tgit(repo, 'checkout', '-q', '--detach');
    execFileSync('sh', ['-c', `echo "t = ${TOKEN}" > s.txt && git add s.txt && git -c user.name=A -c user.email=a@a commit -q -m leak`], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    const c = tgit(repo, 'rev-parse', 'HEAD');
    // on no branch: allowed
    assert.equal(await protectedCommit(repo, [c], base), null);
    const ok = await foldRange(repo, base, c, { paths: { 's.txt': 'drop' } }, base);
    assert.ok(ok.ok);
    // on a local branch: refused
    tgit(repo, 'branch', 'keep-it', c);
    assert.match(String(await protectedCommit(repo, [c], base)), /on a branch or a remote/);
    const no = await foldRange(repo, base, c, { paths: { 's.txt': 'drop' } }, base);
    assert.equal(no.ok, false);
    tgit(repo, 'branch', '-D', 'keep-it');
    // on a remote-tracking ref: refused
    tgit(repo, 'update-ref', 'refs/remotes/origin/x', c);
    assert.equal((await foldRange(repo, base, c, { paths: { 's.txt': 'drop' } }, base)).ok, false);
    tgit(repo, 'update-ref', '-d', 'refs/remotes/origin/x');
    // the person's checked-out HEAD: refused
    assert.match(String(await protectedCommit(repo, [c], c)), /on your checked-out branch/);
  } finally {
    await h.cleanup();
  }
});

test('B (Security B-1): an unreadable person HEAD never skips the protection check — the fold is refused', async () => {
  const h = await makeHarness({ gates: false });
  try {
    const repo = h.repoDir;
    const base = tgit(repo, 'rev-parse', 'HEAD');
    tgit(repo, 'checkout', '-q', '--detach');
    execFileSync('sh', ['-c', 'echo x > s.txt && git add s.txt && git -c user.name=A -c user.email=a@a commit -q -m c'], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    const c = tgit(repo, 'rev-parse', 'HEAD');
    const r = await foldRange(repo, base, c, { paths: { 's.txt': 'drop' } }, '');
    assert.equal(r.ok, false);
    assert.match(String(!r.ok && r.why), /could not be read/);
    assert.match(String(await protectedCommit(repo, [c], 'not-a-sha')), /could not be read/);
  } finally {
    await h.cleanup();
  }
});

test('B (Security B-2): a value-shaped "name" in secrets.sources is hidden — never stored, shown or logged', async () => {
  const h = await makeHarness({ gates: false, config: (c) => { c.pipeline.runMode = 'complete-auto'; } });
  try {
    h.scenario({ claude: { '*': { plan: [{ json: { secrets: { included: false, sources: ['API_TOKEN', TOKEN] } } }] } } });
    const key = h.issue('Value as a name');
    await h.settle();
    assert.equal(h.run(key).status, 'ready');
    const md = readFileSync(join(h.home, 'runs', key, 'plan-1.md'), 'utf8');
    assert.match(md, /^Secrets: none included; credentials are read from `API_TOKEN`, \(hidden\)$/m);
    const runDir = join(h.home, 'runs', key);
    for (const f of ['plan-1.md', 'plan-1.json', 'run.json']) assert.doesNotMatch(readFileSync(join(runDir, f), 'utf8'), new RegExp(TOKEN), f);
    for (const c of await comments(h, key)) assert.doesNotMatch(c, new RegExp(TOKEN), 'no card comment carries it');
    for (const ev of h.store.readEvents(key, 0, 2000).events) assert.doesNotMatch(String(ev.text ?? ''), new RegExp(TOKEN), 'no log line carries it');
  } finally {
    await h.cleanup();
  }
});

test('B (Reviewer B-1): the Ship exclusion restores from the RANGE BASE (an earlier card\'s value is gone from every pushed commit), and keeps a clean tip\'s edits', async () => {
  const h = await makeHarness({ gates: false });
  try {
    const repo = h.repoDir;
    const sh = (cmd: string) => execFileSync('sh', ['-c', cmd], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@a', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@a' } });
    const base = tgit(repo, 'rev-parse', 'HEAD');
    sh(`printf 'k = "${TOKEN}"\\n' > f.txt && git add f.txt && git commit -q -m earlier-card`);
    const c1 = tgit(repo, 'rev-parse', 'HEAD');
    sh(`printf 'k = "${TOKEN}"\\nmore\\n' > f.txt && git add f.txt && git commit -q -m this-card`);
    const c2 = tgit(repo, 'rev-parse', 'HEAD');
    // the tip still carries it: restore from the range base (the parent of the oldest pushed commit) — the file did not exist there
    const a = await shipExcludeEdits(repo, { commits: [c1.slice(0, 10)], files: ['f.txt'], range: [c1, c2] }, []);
    assert.deepEqual(a.dropped, ['f.txt']);
    assert.deepEqual(a.edits, { [c1]: { 'f.txt': null }, [c2]: { 'f.txt': null } }, 'gone from every pushed commit, the earlier card\'s included');
    void base;
    // a later fix made the tip clean: every pushed commit takes the tip's content (the card's edits are kept)
    sh("printf 'k = process.env.K\\nmore\\n' > f.txt && git add f.txt && git commit -q -m fixed");
    const c3 = tgit(repo, 'rev-parse', 'HEAD');
    const b = await shipExcludeEdits(repo, { commits: [c1.slice(0, 10)], files: ['f.txt'], range: [c1, c2, c3] }, []);
    assert.deepEqual(b.kept, ['f.txt']);
    assert.deepEqual(b.dropped, []);
    for (const c of [c1, c2, c3]) assert.equal(b.edits![c]!['f.txt'], 'k = process.env.K\nmore\n');
  } finally {
    await h.cleanup();
  }
});

test('B (Reviewer B-2): a secret in the crash-window range is adopted as seen — no fresh-start loop — the card finishes and the value is in no pushed commit', async () => {
  const { h, bare } = await world();
  try {
    const key = h.issue('Crash window');
    await until(h, () => !!h.store.get(key)?.pushedAt, 160);
    // an interrupted build that had already landed a commit carrying a value on the person's branch
    execFileSync('sh', ['-c', `printf 'export const t = "${TOKEN}";\\n' > crash.mjs && git add crash.mjs && git commit -q -m "ENG-1: finished before a restart" -m "Built by Conductor (Cursor). Plan rev 1."`], { cwd: h.repoDir, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    h.store.update(key, (r) => { r.status = 'queued'; r.next = 'build'; r.commitSha = undefined; r.pushedAt = undefined; r.pushedSha = undefined; r.pushedBranch = undefined; r.shipSha = undefined; r.shipBase = undefined; });
    await until(h, () => !!h.store.get(key)?.pushedAt, 200);
    const r = h.run(key);
    assert.ok(lines(h, key).some((l) => /A secret-looking value is in those commits on your branch: they are kept as they are/.test(l)));
    assert.ok(!lines(h, key).some((l) => /^R-fresh/.test(l)), 'no fresh start');
    assert.equal(r.needsHuman, undefined);
    assert.match(r.pushedBranch ?? '', /^conductor\//);
    assert.doesNotMatch(pushedHistory(bare), new RegExp(TOKEN));
    assert.ok(lines(h, key).some((l) => /these files were pushed as they were before[^:]*: crash\.mjs/.test(l)), 'the card names the dropped file');
  } finally {
    await h.cleanup();
  }
});

test('B (Security B-4, B-5, mutation-checked): a commit after a crash that is not THIS card\'s — the person\'s, another card\'s subject, or one another run records — is never adopted and never pushed', async () => {
  const MARK = 'Built by Conductor (Cursor). Plan rev 1.';
  const cases = [
    { name: 'person', subject: 'my own change', body: '', content: 'export const mine = 1;\\n', other: false },
    { name: 'person with a secret', subject: 'my own secret change', body: '', content: `export const t = "${TOKEN}";\\n`, other: false },
    { name: 'another card (marker, other key)', subject: 'ENG-9: another card work', body: MARK, content: 'export const other = 1;\\n', other: false },
    { name: 'another run records it', subject: 'ENG-1: looks like mine', body: MARK, content: 'export const owned = 1;\\n', other: true },
  ];
  for (const c of cases) {
    const { h, bare } = await world();
    try {
      const key = h.issue('Crash window, not mine');
      await until(h, () => !!h.store.get(key)?.pushedAt, 160);
      const pushedBefore = tgit(bare, 'rev-parse', `refs/heads/${BRANCH}`);
      const msgArgs = c.body ? `-m "${c.subject}" -m "${c.body}"` : `-m "${c.subject}"`;
      execFileSync('sh', ['-c', `printf '${c.content}' > mine.mjs && git add mine.mjs && git commit -q ${msgArgs}`], { cwd: h.repoDir, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
      const mine = tgit(h.repoDir, 'rev-parse', 'HEAD');
      if (c.other) {
        // another (finished, cancelled) run already records this commit as its own
        const { newRun } = await import('../src/store.ts');
        h.store.create({ ...newRun({ key: 'ENG-7', itemId: 'gone', title: 'other', description: '', descHash: 'x', repo: 'demo', branch: BRANCH, worktree: '', baseSha: '', loopBudget: 3 } as any), status: 'aborted', landedShas: [mine], commitSha: mine } as any);
      }
      h.store.update(key, (r) => { r.status = 'queued'; r.next = 'build'; r.commitSha = undefined; r.pushedAt = undefined; r.pushedSha = undefined; r.pushedBranch = undefined; r.shipSha = undefined; r.shipBase = undefined; });
      for (let i = 0; i < 40; i++) { await h.engine.tick(); await h.engine.idle(); }
      const r = h.run(key);
      assert.ok(lines(h, key).some((l) => /were not made by this run, so they are not adopted or pushed/.test(l)), c.name);
      assert.notEqual(r.commitSha, mine, `${c.name}: never adopted`);
      assert.ok(!(r.landedShas ?? []).includes(mine), `${c.name}: never recorded`);
      assert.equal(r.needsHuman, undefined);
      assert.equal(r.crashSkip, mine);
      // nothing that left the machine contains that commit
      assert.throws(() => execFileSync('git', ['cat-file', '-e', mine], { cwd: bare, stdio: 'ignore' }), Error, `${c.name}: the remote never received it`);
      assert.doesNotMatch(pushedHistory(bare), new RegExp(c.subject));
      assert.equal(tgit(bare, 'rev-parse', `refs/heads/${BRANCH}`), pushedBefore, `${c.name}: the remote branch did not move`);
    } finally {
      await h.cleanup();
    }
  }
});
