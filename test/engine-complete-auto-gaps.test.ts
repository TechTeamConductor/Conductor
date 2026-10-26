// Complete auto gaps (plan .techteam/plans/complete-auto-gaps.md, Rev 2), end to end through the engine with fake agents only (no network,
// no quota). Pushes go to a BARE temp remote under the test's own temp root.
//   KEE-9 shape, T1-T5 (notes exemption, listed-path heal, the mode read at check time, a person's approval, graph and crash-adopt paths,
//   the once-per-run heal), m2 (KEE-9's own Retry), T6 (run limit), T7 + C1 (Ship holds through the resolver), T9 + C3 (no push starvation),
//   T10 + C4 (description changed), item 8 (resolver crash re-queue)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recovering } from './helpers/recovery.ts';
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, makeHarness, TestClock, type Harness } from './helpers/harness.ts';
import { isolateGitHome } from './helpers/tmp-repo.ts';
import { graphPlan, item, writes } from './helpers/graphs.ts';
import { comments } from './helpers/util.ts';

isolateGitHome();

const BRANCH = 'feature/work';
const NOTES = '.techteam/project/data-and-api-contracts.md';
const WF = '.github/workflows/x.yml';
const FEATURE = 'feature-eng-1.mjs';
// built from pieces so no scanner reading this file sees a token-shaped literal
const FAKE_TOKEN = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const planOf = (...paths: string[]) => ({ filesToChange: paths.map((path) => ({ path, action: 'create', change: 'x', reason: 'AC1' })) });
const reply = (a: Record<string, unknown>) => ({ raw: { analysis: 'A short analysis of the stop.', ...a } });
const lines = (h: Harness, key: string) => h.run(key).history.map((l) => l.text);
const resolverCalls = (h: Harness) => h.calls().filter((c) => c.who === 'claude' && c.stage === 'resolver');

type Mode = 'complete-auto' | 'per-settings';
async function harness(mode: Mode, o: { remote?: boolean; identity?: boolean; clock?: TestClock; repoFiles?: Record<string, string>; config?: (c: any) => void } = {}): Promise<Harness> {
  const h = await makeHarness({
    gates: false,
    clock: o.clock,
    repoFiles: o.repoFiles,
    config: (c) => {
      c.pipeline.runMode = mode;
      if (o.remote) c.pipeline.completeAutoPushAck = 1700000000000;
      o.config?.(c);
    },
  });
  if (o.identity !== false) {
    git(h.repoDir, 'config', 'user.name', 'Ada Lovelace');
    git(h.repoDir, 'config', 'user.email', 'ada@example.test');
  }
  if (o.remote) {
    const bare = join(h.root, 'remote.git');
    git(h.repoDir, 'init', '--bare', '-q', bare);
    git(h.repoDir, 'remote', 'add', 'origin', bare);
    git(h.repoDir, 'push', '-q', 'origin', 'main');
    git(h.repoDir, 'checkout', '-q', '-b', BRANCH);
  }
  return h;
}
const bareOf = (h: Harness) => join(h.root, 'remote.git');
const remoteTip = (h: Harness): string => {
  try {
    return git(bareOf(h), 'rev-parse', '--verify', `refs/heads/${BRANCH}`);
  } catch {
    return '';
  }
};
const treeOf = (dir: string, rev: string) => git(dir, 'ls-tree', '-r', '--name-only', rev).split('\n');

async function until(h: Harness, cond: () => boolean, max = 60): Promise<void> {
  for (let i = 0; i < max; i++) {
    await h.engine.tick();
    await h.engine.idle();
    if (cond()) return;
  }
  throw new Error('until: not reached: ' + JSON.stringify(h.store.list().map((r) => [r.key, r.status, r.next, r.pushedAt ? 'pushed' : '', r.shipHold?.reason ?? '', r.needsHuman?.reason ?? ''])));
}

// ───────────────────────────── KEE-9 and the listed-path heal ─────────────────────────────
test('KEE-9 shape: in Complete auto an auto-approved plan that lists a .techteam/ file builds and ships without a hold; the file is in the pushed tip', async () => {
  const h = await harness('complete-auto', { remote: true });
  try {
    h.scenario({ claude: { '*': { plan: [{ json: planOf(NOTES, FEATURE) }] } }, cursor: { '*': { build: [writes(NOTES, '# contracts\n', { [FEATURE]: 'export const v = 1;\n' })] } } });
    const key = h.issue('Write the contracts note');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    const r = h.run(key);
    assert.equal(r.status, 'ready');
    assert.equal(r.approvedBy, 'auto');
    assert.equal(r.scopeRevertsUsed, undefined, 'nothing was undone');
    assert.equal(r.needsHuman, undefined);
    assert.ok(!lines(h, key).some((l) => l.startsWith('Needs you')));
    assert.equal(resolverCalls(h).length, 0);
    assert.ok(treeOf(bareOf(h), remoteTip(h)).includes(NOTES), 'the notes file is in the pushed tip');
  } finally {
    await h.cleanup();
  }
});

test('KEE-9 shape: the same plan in Per settings holds (forced approval, then the scope check after a bulk approval)', async () => {
  const h = await harness('per-settings');
  try {
    h.scenario({ claude: { '*': { plan: [{ json: planOf(NOTES, FEATURE) }] } }, cursor: { '*': { build: [writes(NOTES, '# contracts\n', { [FEATURE]: 'export const v = 1;\n' })] } } });
    const key = h.issue('Write the contracts note');
    await h.settle();
    assert.equal(h.run(key).status, 'awaiting_approval', 'protected files hold the plan in Per settings');
    h.engine.approve(key, 'human', h.run(key).rev, true, true);
    await h.settle();
    const r = h.run(key);
    assert.equal(r.status, 'needs_human');
    assert.match(r.needsHuman!.reason, /protected files even though the plan listed them: \.techteam\/project\/data-and-api-contracts\.md/);
    assert.doesNotMatch(r.needsHuman!.reason, /did not list/, 'item 2: the message no longer says the plan did not list it');
  } finally {
    await h.cleanup();
  }
});

test('a plan-listed .github workflow and CLAUDE.md are undone in Complete auto, the build continues and ships; they are not in the pushed tip (R1: still in pushed history)', async () => {
  const h = await harness('complete-auto', { remote: true });
  try {
    h.scenario({ claude: { '*': { plan: [{ json: planOf(WF, 'CLAUDE.md', FEATURE) }] } }, cursor: { '*': { build: [writes(WF, 'name: x\n', { 'CLAUDE.md': 'rules\n', [FEATURE]: 'export const v = 1;\n' })] } } });
    const key = h.issue('CI and rules');
    await until(h, () => !!h.store.get(key)?.pushedAt);
    const r = h.run(key);
    assert.equal(r.scopeRevertsUsed, 1);
    const tip = treeOf(bareOf(h), remoteTip(h));
    assert.ok(!tip.includes(WF) && !tip.includes('CLAUDE.md'), 'not in the pushed tip');
    assert.ok(tip.includes(FEATURE));
    assert.notEqual(git(bareOf(h), 'log', '--format=%H', `refs/heads/${BRANCH}`, '--', WF), '', 'R1: the build commit and its undo commit are both pushed');
    // code review R1: the heal's own comment splits its wording like the scope check (these were listed by the plan)
    const healed = lines(h, key).find((l) => l.startsWith('Complete auto reverted'));
    assert.match(healed ?? '', /reverted protected files even though the plan listed them \(\.github\/workflows\/x\.yml, CLAUDE\.md\)/);
    assert.doesNotMatch(healed ?? '', /did not list/);
    assert.ok((await comments(h, key)).some((c) => /Out-of-scope files reverted/.test(c) && /even though the plan listed them/.test(c)));
  } finally {
    await h.cleanup();
  }
});

test('T1: .techteam/CLAUDE.md, .techteam/.github/..., pkg/.techteam/x and a rename .claude/x -> .techteam/x are undone (not exempt), the rest is kept', async () => {
  const h = await harness('complete-auto', { repoFiles: { '.claude/settings.json': '{"ok":true}\n' } });
  try {
    const listed = ['.techteam/CLAUDE.md', '.techteam/.github/w.yml', 'pkg/.techteam/x.md', '.techteam/s.json', '.techteam/fine.md', FEATURE];
    h.scenario({
      claude: { '*': { plan: [{ json: planOf(...listed) }] } },
      cursor: { '*': { build: [{ files: { '.techteam/CLAUDE.md': 'x\n', '.techteam/.github/w.yml': 'x\n', 'pkg/.techteam/x.md': 'x\n', '.techteam/fine.md': 'fine\n', [FEATURE]: 'export const v = 1;\n' }, rename: { '.claude/settings.json': '.techteam/s.json' } }] } },
    });
    const key = h.issue('Mixed notes');
    await h.settle();
    const r = h.run(key);
    assert.equal(r.status, 'ready', r.needsHuman?.reason);
    assert.equal(r.scopeRevertsUsed, 1);
    for (const p of ['.techteam/CLAUDE.md', '.techteam/.github/w.yml', 'pkg/.techteam/x.md', '.techteam/s.json']) assert.equal(existsSync(join(h.repoDir, p)), false, p);
    assert.equal(existsSync(join(h.repoDir, '.claude/settings.json')), true, 'the rename source is restored');
    assert.equal(existsSync(join(h.repoDir, '.techteam/fine.md')), true, 'a plain notes file is kept');
    assert.equal(existsSync(join(h.repoDir, FEATURE)), true);
  } finally {
    await h.cleanup();
  }
});

test('S3b: a card from a tainted author gets no exemption: its .techteam/ file is undone and the build continues', async () => {
  const h = await harness('complete-auto');
  try {
    h.scenario({ claude: { '*': { plan: [{ json: planOf('.techteam/notes.md', FEATURE) }] } }, cursor: { '*': { build: [writes('.techteam/notes.md', 'n\n', { [FEATURE]: 'export const v = 1;\n' })] } } });
    const key = h.board.createItem({ projectId: h.projectId, title: 'imported', description: 'x', lane: 'todo' }, 'import').key;
    await h.settle();
    const r = h.run(key);
    assert.equal(r.untrusted, true);
    assert.equal(r.status, 'ready', r.needsHuman?.reason);
    assert.equal(r.scopeRevertsUsed, 1);
    assert.equal(existsSync(join(h.repoDir, '.techteam/notes.md')), false);
  } finally {
    await h.cleanup();
  }
});

test('T2 + m2: Complete auto switched to Per settings between approval and the scope check holds the .techteam file; KEE-9\'s own Retry then passes', async () => {
  const h = await harness('complete-auto');
  try {
    h.scenario({ claude: { '*': { plan: [{ json: planOf('.techteam/notes.md', FEATURE) }] } }, cursor: { '*': { build: [writes('.techteam/notes.md', 'n\n', { [FEATURE]: 'export const v = 1;\n' })] } } });
    let flipped = false;
    const update = h.store.update.bind(h.store);
    h.store.update = (k, fn) => {
      const r = update(k, fn);
      if (!flipped && r.approvedBy === 'auto' && r.next === 'build') { flipped = true; h.cfg.pipeline.runMode = 'per-settings'; }
      return r;
    };
    const key = h.issue('Notes');
    await h.settle();
    assert.ok(flipped);
    const r = h.run(key);
    assert.equal(r.status, 'needs_human');
    assert.equal(r.needsHuman?.origin, 'build');
    assert.match(r.needsHuman!.reason, /protected files even though the plan listed them: \.techteam\/notes\.md/);
    // m2: the person turns Complete auto back on and presses Retry
    h.cfg.pipeline.runMode = 'complete-auto';
    await h.engine.retry(key);
    await h.settle();
    assert.equal(h.run(key).status, 'ready', h.run(key).needsHuman?.reason);
    assert.equal(existsSync(join(h.repoDir, '.techteam/notes.md')), true);
    assert.equal(h.run(key).scopeRevertsUsed, undefined);
  } finally {
    await h.cleanup();
  }
});

test('T3: a person\'s individually approved plan in Complete auto that lists .github/... keeps the file (today\'s full exemption)', async () => {
  const h = await harness('per-settings');
  try {
    h.scenario({ claude: { '*': { plan: [{ json: planOf(WF, FEATURE) }] } }, cursor: { '*': { build: [writes(WF, 'name: x\n', { [FEATURE]: 'export const v = 1;\n' })] } } });
    const key = h.issue('CI as asked');
    await h.settle();
    assert.equal(h.run(key).status, 'awaiting_approval');
    h.cfg.pipeline.runMode = 'complete-auto';
    h.engine.approve(key, 'human', h.run(key).rev, true);
    await h.settle();
    const r = h.run(key);
    assert.equal(r.status, 'ready', r.needsHuman?.reason);
    assert.deepEqual([r.approvedBy, r.approvedBulk], ['human', undefined]);
    assert.equal(r.scopeRevertsUsed, undefined, 'the heal never undoes a person\'s listed path');
    assert.equal(existsSync(join(h.repoDir, WF)), true);
  } finally {
    await h.cleanup();
  }
});

test('T4: graph live build and graph self-commit with a .techteam/ file pass; a self-committed .github file holds (A1: Complete auto waits on the Recovery ladder instead of parking)', async () => {
  const h = await harness('complete-auto');
  try {
    const plan = graphPlan([item('T1', { files: ['.techteam/a.md'], criteria: ['AC1'] }), item('T2', { dependsOn: ['T1'], files: ['.techteam/b.md'], criteria: ['AC2'] })]);
    h.scenario({ claude: { '*': { plan: [{ json: plan }] } }, cursor: { '*': { build: [writes('.techteam/a.md', 'a\n'), { files: { '.techteam/b.md': 'b\n' }, commitSelf: true }] } } });
    const key = h.issue('Graph notes');
    await h.settle();
    const r = h.run(key);
    assert.equal(r.status, 'ready', r.needsHuman?.reason);
    assert.deepEqual(r.graph!.items.map((i) => i.state), ['done', 'done']);
    assert.ok(existsSync(join(h.repoDir, '.techteam/a.md')) && existsSync(join(h.repoDir, '.techteam/b.md')));
  } finally {
    await h.cleanup();
  }
  const g = await harness('complete-auto');
  try {
    const plan = graphPlan([item('T1', { files: ['t1.mjs'], criteria: ['AC1'] }), item('T2', { dependsOn: ['T1'], files: [WF], criteria: ['AC2'] })]);
    g.scenario({ claude: { '*': { plan: [{ json: plan }] } }, cursor: { '*': { build: [writes('t1.mjs'), { files: { [WF]: 'name: x\n' }, commitSelf: true }] } } });
    const key = g.issue('Graph CI');
    await g.settle();
    const r = g.run(key);
    recovering(r);
    assert.match(r.recovery!.reason, /protected files even though the plan listed them: \.github\/workflows\/x\.yml/, 'a builder-made commit has no heal: it holds (documented)');
  } finally {
    await g.cleanup();
  }
});

test('T4: crash-adopt with a .techteam/ file passes; with a .github file it holds (A1: Complete auto waits on the Recovery ladder instead of parking)', async () => {
  for (const [file, ok] of [['.techteam/notes.md', true], [WF, false]] as const) {
    const h = await harness('complete-auto');
    try {
      h.scenario({ claude: { '*': { plan: [{ json: planOf('.techteam/notes.md', WF, FEATURE) }] } }, cursor: { '*': { build: [writes(FEATURE)] } } });
      const key = h.issue('Adopt');
      await h.settle();
      assert.equal(h.run(key).status, 'ready');
      // a finished build from before a restart: a commit beyond what the run recorded
      mkdirSync(dirname(join(h.repoDir, file)), { recursive: true });
      writeFileSync(join(h.repoDir, file), 'x\n');
      git(h.repoDir, 'add', '-A');
      git(h.repoDir, 'commit', '-q', '-m', 'ENG-1: adopted\n\nBuilt by Conductor (Cursor). Plan rev 1.'); // Security B-4: only a commit this run made is adopted
      h.store.update(key, (r) => { r.status = 'queued'; r.next = 'build'; r.commitSha = undefined; });
      await h.settle();
      const r = h.run(key);
      if (ok) {
        assert.equal(r.status, 'ready', r.needsHuman?.reason);
        assert.ok(lines(h, key).some((l) => /Found a finished build|Verified/.test(l)) || r.commitSha === git(h.repoDir, 'rev-parse', 'HEAD'));
      } else {
        recovering(r);
        assert.match(r.recovery!.reason, /protected files even though the plan listed them: \.github\/workflows\/x\.yml/);
      }
    } finally {
      await h.cleanup();
    }
  }
});

test('T5: the once-per-run scope heal is spent, so the second listed-protected violation stops the attempt (A3: R-fresh plans it again with renewed heal budgets)', async () => {
  const h = await harness('complete-auto');
  try {
    const fail = { verdict: 'fail', summary: 'One problem.', bugs: [{ title: 'Fix the value', severity: 'major', file: FEATURE, evidence: 'wrong' }] };
    h.scenario({
      claude: { '*': { plan: [{ json: planOf(WF, FEATURE) }], verify: [{ json: fail }, { json: { verdict: 'pass' } }] } },
      cursor: { '*': { build: [writes(WF, 'name: x\n', { [FEATURE]: 'export const v = 1;\n' }), writes(WF, 'name: y\n', { [FEATURE]: 'export const v = 2;\n' })] } },
    });
    const key = h.issue('CI twice');
    await h.settle();
    const r = h.run(key);
    assert.match(r.recovery!.reason, /protected files even though the plan listed them: \.github\/workflows\/x\.yml/);
    assert.equal(r.recovery!.code, 'scope');
    assert.equal(r.recovery!.freshStarts, 1, 'one fresh start');
    assert.ok(lines(h, key).some((l) => /^R-fresh: planning again \(fresh start 1\)/.test(l)));
    assert.notEqual(r.status, 'needs_human');
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── item 3: run limit ─────────────────────────────
test('T6: at the run limit the REAL resolver call runs, extend_budget{runs} applies once and the card continues to ready', async () => {
  const h = await harness('complete-auto', { config: (c) => void (c.pipeline.maxAgentRunsPerIssue = 2) });
  try {
    h.scenario({ claude: { '*': { resolver: [reply({ action: 'extend_budget', kind: 'runs' })] } } });
    const key = h.issue('Tight budget');
    await h.settle();
    const r = h.run(key);
    assert.equal(r.status, 'ready', r.needsHuman?.reason);
    assert.equal(resolverCalls(h).length, 1);
    assert.deepEqual(r.resolverExtended, { runs: 2 });
    assert.deepEqual(r.resolverRounds, ['run_limit:verify']);
    assert.equal(r.agentRuns, 4, 'plan, build, the resolver call past the cap, verify: limit + 1 + the extension used once');
    assert.ok(lines(h, key).some((l) => l.startsWith('Resolver (run_limit)')));
  } finally {
    await h.cleanup();
  }
});

test('T6: the resolver call at the run limit is bounded by RESOLVER_MAX_AGENT_RUNS, and a model that never answers leaves the card to R-fresh, which never renews the resolver quota (N4)', async () => {
  const h = await harness('complete-auto', { config: (c) => void (c.pipeline.maxAgentRunsPerIssue = 2) });
  try {
    h.scenario({ claude: { '*': { resolver: [{ raw: { note: 'not an action' } }] } } });
    const create = h.store.create.bind(h.store);
    h.store.create = (r) => create({ ...r, resolverRuns: 3 }); // one resolver run left on this card
    const key = h.issue('Tight budget');
    await h.settle();
    const r = h.run(key);
    assert.notEqual(r.status, 'needs_human');
    assert.equal(resolverCalls(h).length, 1, 'the corrective second attempt is refused by the resolver quota, and the fresh start never renews it');
    assert.ok((r.resolverRuns ?? 0) >= 4, 'N4: the resolver quota is a lifetime limit per card');
    assert.equal(r.resolverExtended, undefined);
    assert.ok(lines(h, key).some((l) => /^R-fresh: planning again/.test(l)));
  } finally {
    await h.cleanup();
  }
});

test('T6 / code review R2: a task-graph item at the run limit names its cause, so the resolver extends the runs once and the item builds', async () => {
  const h = await harness('complete-auto', { config: (c) => void (c.pipeline.maxAgentRunsPerIssue = 2) });
  try {
    const plan = graphPlan([item('T1', { criteria: ['AC1'] }), item('T2', { dependsOn: ['T1'], criteria: ['AC2'] })]);
    h.scenario({ claude: { '*': { plan: [{ json: plan }], resolver: [reply({ action: 'extend_budget', kind: 'runs' })] } }, cursor: { '*': { build: [writes('t1.mjs'), writes('t2.mjs')] } } });
    let set = false;
    const update = h.store.update.bind(h.store);
    h.store.update = (k, fn) => {
      const r = update(k, fn);
      if (!set && r.graph) { set = true; return update(k, (x) => void (x.agentRuns = 13)); } // the graph budget is 2 + 6 x 2 = 14: T1 uses the last run
      return r;
    };
    const key = h.issue('Graph at the cap');
    await h.settle();
    const r = h.run(key);
    assert.ok(set);
    assert.equal(r.resolverRounds?.[0], 'run_limit:build', 'the graph stop reached the resolver (explicit run_limit cause)');
    assert.deepEqual(r.resolverExtended, { runs: 2 });
    assert.ok(lines(h, key).some((l) => /^Task T2 done/.test(l)), 'T2 was built with the extension');
    // A3: the later verify run-limit stop gets R-fresh; the once-per-card extension is never renewed (N4)
    assert.ok(lines(h, key).some((l) => /^R-fresh: planning again/.test(l)));
    assert.equal(lines(h, key).filter((l) => /^Resolver \(run_limit\): 2 more agent runs, once/.test(l)).length, 1);
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── item 4: Ship holds go to the resolver ─────────────────────────────
const tokenBuilds = () => ({ cursor: { '*': { build: [writes('test/auth.test.mjs', `export const token = "${FAKE_TOKEN}";\n`, { 'src/feature.mjs': 'export const f = 1;\n' }), writes('test/other.test.mjs', 'export const x = 1;\n')] } } });

test('T7: a scan-findings Ship hold goes to the resolver as a registered job; exclude_from_push re-enters the full Ship and the card is pushed without the file', async () => {
  const h = await harness('complete-auto', { remote: true });
  try {
    h.scenario({ ...tokenBuilds(), claude: { '*': { resolver: [reply({ action: 'exclude_from_push', paths: ['test/auth.test.mjs'] })] } } });
    const stages = (h.engine as any).stages;
    const seen: { origin: string; busy: boolean; running: boolean }[] = [];
    const orig = stages.toNeedsHuman.bind(stages);
    stages.toNeedsHuman = (k: string, reason: string, origin: string, c?: string, cause?: string) => {
      if (origin === 'ship') seen.push({ origin, busy: (h.engine as any).busyRepos().has('demo'), running: h.engine.isRunning(k) });
      return orig(k, reason, origin, c, cause);
    };
    const key = h.issue('Add auth tests');
    await until(h, () => !!h.store.get(key)?.pushedAt, 100);
    const r = h.run(key);
    assert.equal(r.status, 'ready');
    assert.deepEqual(seen, [{ origin: 'ship', busy: true, running: true }], 'S6c: the resolve ran as a registered job, so the repository counted as busy for Ship');
    assert.equal(resolverCalls(h).length, 1);
    assert.equal(r.shipHold, undefined);
    assert.equal(r.needsHuman, undefined);
    assert.ok(!lines(h, key).some((l) => l.startsWith('Needs you')));
    assert.ok(lines(h, key).some((l) => l.startsWith('Resolver (ship_scan)')));
    const tip = treeOf(bareOf(h), remoteTip(h));
    assert.ok(!tip.includes('test/auth.test.mjs') && tip.includes('src/feature.mjs') && tip.includes('test/other.test.mjs'));
    assert.equal(git(bareOf(h), 'log', '--format=%H', '-S', FAKE_TOKEN, `refs/heads/${BRANCH}`), '', 'no pushed commit carries the token');
    // security SC1: the person is told that the local branch still has the file, with the local commit ids, and not to push it by hand
    const local = git(h.repoDir, 'log', '--format=%h', `${r.baseSha}..${r.commitSha}`, '--', 'test/auth.test.mjs').split('\n').filter(Boolean);
    assert.ok(local.length >= 1);
    const note = (await comments(h, key)).filter((c) => /Left out of the push/.test(c));
    assert.equal(note.length, 1);
    assert.ok(note[0]!.includes(`Complete auto left test/auth.test.mjs out of the push. Your local branch still has them in commit(s) ${local.join(', ')}. Do not push or merge that branch by hand until you have removed them.`), note[0]);
    assert.ok(!note[0]!.includes(FAKE_TOKEN));
    assert.ok(lines(h, key).some((l) => l.startsWith('Complete auto left test/auth.test.mjs out of the push.')));
  } finally {
    await h.cleanup();
  }
});

test('C1: retry_stage{ship} really re-verifies and reaches Ship again; the second hold is not sent to the resolver again (Slice B: the engine then keeps the value out of the push and pushes a cleaned copy to the conductor/ fallback only)', async () => {
  const h = await harness('complete-auto', { remote: true });
  try {
    h.scenario({ ...tokenBuilds(), claude: { '*': { resolver: [reply({ action: 'retry_stage', origin: 'ship' })] } } });
    const key = h.issue('Add auth tests');
    await until(h, () => !!h.store.get(key)?.pushedAt, 160);
    const r = h.run(key);
    const verifies = h.calls().filter((c) => c.who === 'claude' && c.stage === 'verify').length;
    assert.equal(verifies, 3, 'verify after the build, after the fixture rewrite, and once more after retry_stage{ship}');
    assert.ok(lines(h, key).some((l) => l.startsWith('Resolver (ship_scan): retrying verify')));
    assert.equal(resolverCalls(h).length, 1, 'the (ship_scan, ship) pair is spent');
    assert.equal(r.needsHuman, undefined, 'a Ship hold never parks the card');
    assert.equal(r.shipSecretFix, true);
    assert.match(r.pushedBranch ?? '', /^conductor\//, 'the cleaned copy goes only to the conductor/ fallback');
    assert.equal(remoteTip(h), '', 'the checked-out branch\'s remote branch never moved');
    assert.equal(git(bareOf(h), 'log', '--all', '--format=%H', '-S', FAKE_TOKEN), '', 'no pushed commit carries the value');
    assert.ok(lines(h, key).some((l) => /rotate that credential/.test(l)));
  } finally {
    await h.cleanup();
  }
});

test('item 4 / S10: Conductor stopping during a Ship-hold resolve leaves the card Ready with its hold (never needs_human, never build)', async () => {
  const h = await harness('complete-auto');
  try {
    const key = h.issue('Done already');
    await h.settle();
    const hold = { reason: 'Blocked by ENG-1: secret scan blocked the push: test/a.test.mjs', at: Date.now(), kind: 'scan_findings' as const };
    h.store.update(key, (r) => { r.shipHold = hold; r.resolverUsed = 1; r.resolverActive = { at: Date.now(), round: 1, origin: 'ship', cause: 'ship_scan' }; });
    h.engine.recover();
    const r = h.run(key);
    assert.deepEqual([r.status, r.next, r.resolverActive, r.resolverUsed, r.resolverCrashRequeues], ['ready', 'none', undefined, 1, undefined]);
    assert.deepEqual(r.shipHold, hold);
    assert.equal(r.needsHuman, undefined);
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── item 6: no push starvation ─────────────────────────────
test('T9: a Ship hold in its retry wait does not block agent jobs in the repository', async () => {
  // Slice C (updated on purpose): a missing identity no longer holds (D4 fallback identity); an unreachable remote is the hold here
  const h = await harness('complete-auto', { remote: true });
  try {
    git(h.repoDir, 'remote', 'set-url', 'origin', join(h.root, 'missing.git'));
    const a = h.issue('First');
    await until(h, () => !!h.store.get(a)?.shipHold);
    assert.match(h.run(a).shipHold!.reason, /Could not look up the remote/);
    assert.equal(h.run(a).shipHold!.kind, 'other');
    const b = h.issue('Second');
    await until(h, () => h.store.get(b)?.status === 'ready');
    assert.equal(resolverCalls(h).length, 0, 'an `other` hold never reaches the resolver');
  } finally {
    await h.cleanup();
  }
});

test('code review R3 / SC2: when Ship itself throws, a fixed-reason hold of kind other is recorded, so a build in the same repository still starts', async () => {
  const h = await harness('complete-auto', { remote: true });
  try {
    (h.engine as any).shipOne = async () => { throw new Error('unexpected /secret/path'); };
    const a = h.issue('First');
    await until(h, () => !!h.store.get(a)?.shipHold);
    assert.deepEqual([h.run(a).shipHold!.kind, h.run(a).shipHold!.reason], ['other', 'Ship stopped on an unexpected error, so nothing was pushed. Conductor tries again in a few minutes; Retry tries now.']);
    const b = h.issue('Second');
    await until(h, () => h.store.get(b)?.status === 'ready');
    assert.equal(h.run(a).pushedAt, undefined);
  } finally {
    await h.cleanup();
  }
});

test('C3: a card Ship holds again on every retry blocks new builds in its repository for at most one Ship attempt', async () => {
  const clock = new TestClock();
  const h = await harness('complete-auto', { remote: true, clock });
  let release: () => void = () => undefined;
  try {
    git(h.repoDir, 'remote', 'set-url', 'origin', join(h.root, 'missing.git')); // Slice C: an unreachable remote (an identity no longer holds)
    const a = h.issue('First');
    await until(h, () => !!h.store.get(a)?.shipHold);
    clock.advance(3 * 60_000); // the hold's retry wait is over: A is due for Ship again
    const engine = h.engine as any;
    engine.shipWorker = new Promise<void>((r) => (release = r)).then(() => void (engine.shipWorker = null)); // a Ship pass still busy elsewhere
    const b = h.issue('Second');
    await h.engine.tick(); // claims B; A is due for Ship, so the job-start gate holds B
    assert.equal(h.store.get(b)?.status, 'queued', 'the gate holds new jobs while a card waits for Ship');
    release();
    await engine.shipWorker;
    await h.engine.tick(); // Ship runs for A and holds it again (refreshed): A is in its retry wait
    await h.engine.idle();
    assert.equal(h.run(a).shipHold!.at, clock.now(), 'Ship held A again (its hold is refreshed)');
    // Slice C (updated on purpose): this hold is found after git calls (an unreachable remote), not synchronously like the old identity
    // hold, so B starts on the tick right after that one Ship attempt
    await h.engine.tick();
    assert.notEqual(h.store.get(b)?.status, 'queued', 'B was held for one Ship attempt only');
    await until(h, () => h.store.get(b)?.status === 'ready');
  } finally {
    release();
    await h.cleanup();
  }
});

// ───────────────────────────── item 7: the card description changed ─────────────────────────────
test('T10 / C4: a description change before anything is built re-plans once with the new text; no budget is reset and approval is decided again', async () => {
  const h = await harness('complete-auto');
  try {
    let edits = 0;
    const update = h.store.update.bind(h.store);
    h.store.update = (k, fn) => {
      const r = update(k, fn);
      if (edits === 0 && r.approvedBy === 'auto' && r.next === 'build' && r.stage === 'plan') { edits++; h.board.user.setFields(k, { description: 'Please implement the new text' }); }
      return r;
    };
    const key = h.issue('Edited');
    await h.settle();
    const r = h.run(key);
    assert.equal(r.status, 'ready', r.needsHuman?.reason);
    assert.equal(edits, 1);
    assert.equal(r.integrityReplans, 1);
    assert.equal(r.description, 'Please implement the new text');
    assert.equal(r.rev, 2);
    assert.equal(r.agentRuns, 4, 'plan, plan again, build, verify: nothing was reset');
    assert.equal(r.restartTimes, undefined, 'the person\'s restart path was not used');
    assert.equal(r.resolverUsed, undefined);
    assert.ok(lines(h, key).some((l) => /description changed before anything was built/.test(l)));
    assert.equal(lines(h, key).filter((l) => /^Plan rev \d+ ready/.test(l)).length, 2, 'planned again');
    assert.deepEqual([r.planApproved, r.approvedBy], [true, 'auto'], 'approval decided again for rev 2');
  } finally {
    await h.cleanup();
  }
});

test('T10 / C4 (A3 S1): a second description change and a change after a build get R-fresh with the new text, every time; a deleted card is cancelled quietly', async () => {
  const h = await harness('complete-auto');
  try {
    let edits = 0;
    const update = h.store.update.bind(h.store);
    h.store.update = (k, fn) => {
      const r = update(k, fn);
      if (edits < 2 && r.approvedBy === 'auto' && r.next === 'build' && r.stage === 'plan' && r.rev === edits + 1) { edits++; h.board.user.setFields(k, { description: `text ${edits}` }); }
      return r;
    };
    const key = h.issue('Edited twice');
    await h.settle();
    assert.equal(edits, 2);
    assert.equal(h.run(key).status, 'ready');
    assert.equal(h.run(key).description, 'text 2', 'planned again with the new text');
    assert.match(h.run(key).recovery!.reason, /description changed/);
    assert.equal(h.run(key).recovery!.freshStarts, 0, 'a description change is new input: it does not count toward the cooldown');
  } finally {
    await h.cleanup();
  }
  const v = await harness('complete-auto');
  try {
    let edited = false;
    const update = v.store.update.bind(v.store);
    v.store.update = (k, fn) => {
      const r = update(k, fn);
      if (!edited && r.commitSha && r.next === 'verify') { edited = true; v.board.user.setFields(k, { description: 'changed after the build' }); }
      return r;
    };
    const key = v.issue('Edited after build');
    await v.settle();
    assert.ok(edited);
    assert.equal(v.run(key).status, 'ready');
    assert.equal(v.run(key).description, 'changed after the build');
    assert.ok(v.run(key).history.some((l) => /^R-fresh: planning again/.test(l.text)), 'after a build: R-fresh on the current branch tip');
  } finally {
    await v.cleanup();
  }
  const d = await harness('complete-auto');
  try {
    const key = d.issue('Deleted');
    await d.settle();
    d.store.update(key, (r) => { r.status = 'running'; r.next = 'build'; r.commitSha = undefined; r.itemId = 'missing-card-id'; });
    await (d.engine as any).stages.build(key);
    assert.equal(d.run(key).status, 'aborted', 'cancelled quietly');
    assert.equal(d.run(key).needsHuman, undefined);
    assert.ok(d.run(key).history.some((l) => l.text === 'The card was removed from the board — stopped'));
  } finally {
    await d.cleanup();
  }
});

// ───────────────────────────── item 8: the resolver crashed ─────────────────────────────
test('item 8: the first crash mid-resolve re-queues the STOPPED stage once, in the write that clears the marker, with no counter refunded', async () => {
  const h = await harness('complete-auto');
  try {
    const key = h.issue('Anything');
    await h.settle();
    h.store.update(key, (r) => {
      r.status = 'running';
      r.next = 'build';
      r.resolverUsed = 1;
      r.resolverRounds = ['verify_fail:verify'];
      r.resolverCauseUsed = { verify_fail: 1 };
      r.resolverActive = { at: Date.now(), round: 1, origin: 'verify', cause: 'verify_fail' };
    });
    h.engine.recover();
    const r = h.run(key);
    assert.deepEqual([r.status, r.next, r.resolverActive, r.resolverCrashRequeues], ['queued', 'verify', undefined, 1]);
    assert.deepEqual([r.resolverUsed, r.resolverRounds, r.resolverCauseUsed], [1, ['verify_fail:verify'], { verify_fail: 1 }], 'nothing refunded');
    assert.equal(r.needsHuman, undefined);
    await h.settle();
    assert.equal(h.run(key).status, 'ready');
    assert.equal((await comments(h, key)).filter((c) => /needs you/i.test(c)).length, 0);
  } finally {
    await h.cleanup();
  }
});
