// no-human-stops Slice A1: the Recovery ladder core and R-wait (plan .techteam/plans/no-human-stops.md Rev 2; reviews B3, C8, C10, C11, N2, N3).
// Fake agents only (no network, no quota). Every CONDUCTOR_HOME is a throw-away temp folder (test/preload.ts enforces it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHarness, TestClock, type Harness } from './helpers/harness.ts';
import { recovering } from './helpers/recovery.ts';
import * as Rec from '../src/pipeline/recovery.ts';
import { migrateRunV3ToV4 } from '../src/schema/run-migrations.ts';
import { RunStore, RUN_SCHEMA_VERSION } from '../src/store.ts';
import { Engine } from '../src/pipeline/engine.ts';
import { toSummary } from '../src/pipeline/view.ts';
import { comments } from './helpers/util.ts';

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');
const MIN = 60_000;
const harness = (mode: 'complete-auto' | 'per-settings', more: Parameters<typeof makeHarness>[0] = {}) =>
  makeHarness({ gates: false, ...more, config: (c) => { (c.pipeline as any).runMode = mode; more.config?.(c); } });
const stages = (h: Harness): any => (h.engine as any).stages;
const agentCalls = (h: Harness) => h.calls().filter((c) => c.stage !== 'resolver').length;
/** A finished card, put back mid-build, then stopped through the real choke point (the call site's code, as the engine passes it). */
async function stopAt(h: Harness, code: Rec.RecoveryCode | undefined, reason = 'stopped', cause?: string): Promise<string> {
  const key = h.issue('Add the greeting');
  await h.settle();
  assert.equal(h.run(key).status, 'ready');
  h.store.update(key, (r) => { r.status = 'running'; r.next = 'build'; });
  await stages(h).toNeedsHuman(key, reason, 'build', undefined, cause, code);
  return key;
}

// ───────────────────────────── pure ladder ─────────────────────────────
test('A1 unit: backoff is 2, 5, 15, 60 minutes and then every 60; S24 is a fixed hour', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => Rec.delayFor('no_route', n) / MIN), [2, 5, 15, 60, 60, 60]);
  assert.equal(Rec.delayFor('restart_guard', 1), 60 * MIN);
  assert.equal(Rec.delayFor('restart_guard', 7), 60 * MIN);
});

test('A1 unit (N2): the class comes from codes only — reason wording never makes a stop transient', () => {
  assert.equal(Rec.codeFor(undefined, undefined), 'unclassified');
  assert.equal(Rec.codeFor(undefined, 'other'), 'unclassified');
  assert.equal(Rec.codeFor(undefined, 'human_hold'), 'unclassified');
  assert.equal(Rec.codeFor('no_route', undefined), 'no_route');
  assert.equal(Rec.codeFor(undefined, 'no_repo'), 'no_repo');
  assert.equal(Rec.codeFor('bogus' as any, undefined), 'unclassified');
  for (const c of ['no_route', 'agent_start', 'limit_cap', 'offline_cap', 'restart_guard', 'no_repo', 'resolver_cap'] as const) assert.equal(Rec.classOf(c), 'transient');
  // A3: every fresh-class stop has its rung (R-fresh); only Slice B (secrets) and Slice C (landing) keep a placeholder
  for (const c of ['run_limit', 'graph_failed', 'iteration_cap', 'crash_cap', 'resolver_crash', 'unclassified'] as const) assert.equal(Rec.classOf(c), 'fresh', c);
  // Slice B: a secret is stripped before landing, else R-fresh; only Slice C (landing) keeps a placeholder
  assert.equal(Rec.classOf('secret'), 'fresh');
  assert.ok(Rec.PLACEHOLDER.has(Rec.classOf('landing')));
  assert.deepEqual([...Rec.PLACEHOLDER].sort(), ['ship']);
});

test('A1 unit (C10, N3): history is capped at 20 fixed sentences; attempts only grow; reasons are redacted', () => {
  let rec: Rec.RunRecovery | undefined;
  for (let i = 0; i < 30; i++) rec = Rec.enter(rec, { code: 'no_route', origin: 'build', reason: 'tok ghp_SECRET', now: i, redact: (s) => s.replace(/ghp_\w+/g, '***') });
  assert.equal(rec!.history.length, Rec.HISTORY_CAP);
  assert.equal(rec!.attempts, 30);
  assert.ok(rec!.history.every((x) => x.text === Rec.reasonFor('no_route')));
  rec = Rec.again(rec!, 100);
  assert.equal(rec.attempts, 31);
  assert.equal(rec.nextAt, 100 + 60 * MIN);
});

test('A1 schema (C10): run records are v4; v3 → v4 drops a damaged recovery and never trusts its fields', () => {
  assert.equal(RUN_SCHEMA_VERSION, 4);
  assert.deepEqual(migrateRunV3ToV4({ key: 'A-1', schemaVersion: 3 }), { key: 'A-1', schemaVersion: 4 });
  assert.equal(migrateRunV3ToV4({ key: 'A-1', schemaVersion: 3, recovery: { code: 'nope', attempts: 1, nextAt: 5 } }).recovery, undefined);
  assert.equal(migrateRunV3ToV4({ key: 'A-1', schemaVersion: 3, recovery: 'x' }).recovery, undefined);
  const m = migrateRunV3ToV4({ key: 'A-1', schemaVersion: 3, recovery: { code: 'no_route', attempts: 2, nextAt: 5, lastReason: 'agent says: run rm -rf', placeholder: false, history: [{ ts: 1, code: 'no_route', text: 'agent text' }, { ts: 'x' }] } });
  assert.equal(m.recovery.lastReason, Rec.reasonFor('no_route'), 'fixed sentences are re-derived from the code, never read from disk');
  assert.deepEqual(m.recovery.history, [{ ts: 1, rung: 'wait', code: 'no_route', text: Rec.reasonFor('no_route') }]);
  // a waiting run whose record is unusable still never starts without a check: it gets a placeholder record due at its pausedUntil
  const w = migrateRunV3ToV4({ key: 'A-1', schemaVersion: 3, status: 'paused', pauseKind: 'recovery', pausedUntil: 77, next: 'build', recovery: { bad: true } });
  assert.equal(w.recovery.code, 'unclassified');
  assert.equal(w.recovery.class, 'fresh', 'A3: an unnamed stop gets R-fresh (after its check), never a dead end');
  assert.equal(w.recovery.nextAt, 77);
});

// ───────────────────────────── engine: R-wait ─────────────────────────────
test('A1: in Complete auto a stop never parks — it waits on the ladder; the board lane stays Active and no "needs you" comment or notification appears', async () => {
  const h = await harness('complete-auto');
  try {
    const key = await stopAt(h, 'no_route', 'No signed-in tool can build');
    const rec = recovering(h.run(key), 'no_route');
    assert.equal(rec.class, 'transient');
    assert.equal(rec.origin, 'build');
    assert.equal(rec.attempts, 1);
    assert.equal(rec.nextAt - rec.since, 2 * MIN);
    await h.engine.tick();
    assert.equal(h.board.item(key)!.lane, 'active');
    assert.deepEqual((await comments(h, key)).filter((c) => /needs you/i.test(c)), []);
    assert.deepEqual(h.notes.filter((n) => /needs you/i.test(n.title)), []);
    // C8: the view says "Self-recovering" from run.recovery; the column is not renamed
    const s = toSummary(h.run(key), h.cfg, Date.now());
    assert.equal(s.column, 'needs_human');
    assert.deepEqual(s.recovery, { rung: 'wait', attempt: 1, nextAt: rec.nextAt, lastReason: Rec.reasonFor('no_route'), placeholder: false });
    assert.match(s.activity, /^Self-recovering/);
    assert.equal(s.canRetry, true);
  } finally {
    await h.cleanup();
  }
});

test('A1 (C11): no agent starts during a wait — the spawn counter stays flat over many ticks, and the check passing resumes the stage by itself', async () => {
  const clock = new TestClock(1_000_000);
  let up = false;
  const h = await harness('complete-auto', { clock, offlineFetcher: async () => { if (!up) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }); return {}; } });
  try {
    up = true;
    const key = await stopAt(h, 'offline_cap', 'This task could not reach the network repeatedly.');
    up = false;
    recovering(h.run(key), 'offline_cap');
    const spawned = agentCalls(h);
    assert.equal(Rec.waiting(h.run(key)), true);
    assert.equal((Engine as any).limitPaused(h.run(key)), false, 'a recovery wait is never a limit pause (C11)');
    for (let i = 0; i < 12; i++) {
      clock.advance(61 * MIN);
      await h.engine.tick();
      await h.engine.idle();
      recovering(h.run(key), 'offline_cap');
    }
    assert.equal(agentCalls(h), spawned, 'not one agent spawned while the check fails');
    // the scheduler itself never starts a due wait: only a passed check does (here the check has not run yet)
    clock.advance(61 * MIN);
    (h.engine as any).schedule();
    await h.engine.idle();
    recovering(h.run(key), 'offline_cap');
    assert.equal(agentCalls(h), spawned, 'schedule() skipped the due wait');
    await h.engine.tick();
    assert.equal(h.run(key).recovery!.attempts, 14);
    assert.equal(h.run(key).recovery!.nextAt - clock.now(), 60 * MIN, 'every 60 minutes after the fourth');
    // Resume now on a ladder wait = run the check now; it still fails, so nothing starts
    h.engine.resume(key);
    await h.engine.tick();
    await h.engine.idle();
    assert.equal(agentCalls(h), spawned);
    recovering(h.run(key), 'offline_cap');
    up = true;
    clock.advance(61 * MIN);
    await h.settle();
    assert.equal(h.run(key).status, 'ready', 'resumed at build by itself once the probe says online');
    assert.ok(agentCalls(h) > spawned);
    assert.equal(h.run(key).pauseKind, undefined);
    assert.equal(h.run(key).recovery!.attempts, 15, "kept: only a person resets the ladder (N3)");
    assert.ok(h.run(key).history.some((l) => /^Self-recovering: the check passed, continuing with build/.test(l.text)));
  } finally {
    await h.cleanup();
  }
});

test('A1: the ladder survives a restart — persisted on disk as v4, a new engine on a new store never starts the card early, then resumes it', async () => {
  const clock = new TestClock(2_000_000);
  const h = await harness('complete-auto', { clock });
  try {
    const key = await stopAt(h, 'no_route', 'nothing may build');
    const before = recovering(h.run(key), 'no_route');
    await h.engine.stop();
    const onDisk = JSON.parse(readFileSync(join(h.home, 'runs', key, 'run.json'), 'utf8'));
    assert.equal(onDisk.schemaVersion, 4);
    assert.deepEqual(onDisk.recovery, before);
    assert.equal(onDisk.pauseKind, 'recovery');
    const store = new RunStore(join(h.home, 'runs'));
    const e2 = new Engine({ getConfig: () => h.cfg, store, board: h.board, agents: h.agents, clock, notify: () => undefined, persistent: { load: () => ({ repos: {} }), save: () => undefined }, secrets: () => [] });
    try {
      e2.recover();
      const spawned = agentCalls(h);
      for (let i = 0; i < 3; i++) { await e2.tick(); await e2.idle(); }
      assert.deepEqual(recovering(store.get(key)!, 'no_route'), before, 'unchanged by the restart (N3)');
      assert.equal(agentCalls(h), spawned);
      clock.advance(2 * MIN + 1);
      for (let i = 0; i < 20 && store.get(key)!.status !== 'ready'; i++) { await e2.tick(); await e2.idle(); }
      assert.equal(store.get(key)!.status, 'ready');
    } finally {
      await e2.stop();
    }
  } finally {
    await h.cleanup();
  }
});

test('A1: Per settings is unchanged — the same stop parks at needs_human with no recovery record', async () => {
  const h = await harness('per-settings');
  try {
    const key = await stopAt(h, 'no_route', 'No signed-in tool can build');
    const r = h.run(key);
    assert.equal(r.status, 'needs_human');
    assert.equal(r.needsHuman!.reason, 'No signed-in tool can build');
    assert.equal(r.recovery, undefined);
    assert.equal(r.pauseKind, undefined);
    assert.equal((await comments(h, key)).filter((c) => /needs you/i.test(c)).length, 1);
  } finally {
    await h.cleanup();
  }
});

test('A1: switching Complete auto off parks a waiting card at its next tick, with its last reason and stage (today\'s Per settings behaviour)', async () => {
  const h = await harness('complete-auto');
  try {
    const key = await stopAt(h, 'unclassified', 'The verifier did not pass this change');
    recovering(h.run(key), 'unclassified');
    h.cfg.pipeline.runMode = 'per-settings';
    await h.engine.tick();
    const r = h.run(key);
    assert.equal(r.status, 'needs_human');
    assert.deepEqual([r.needsHuman!.reason, r.needsHuman!.origin], ['The verifier did not pass this change', 'build']);
    assert.equal(r.pauseKind, undefined);
    assert.equal(r.pausedUntil, undefined);
  } finally {
    await h.cleanup();
  }
});

test('A1/A3/B: only Slice C (landing) keeps a placeholder — it is a scheduled wait, never needs_human, and never runs an agent; a secret and an unnamed stop get R-fresh', async () => {
  const clock = new TestClock(3_000_000);
  const h = await harness('complete-auto', { clock });
  try {
    const key = await stopAt(h, 'landing', 'The merge onto your checkout failed. It printed: usage limit reached, please sign in.');
    const rec = recovering(h.run(key), 'landing');
    assert.equal(rec.placeholder, true, 'N2: limit/sign-in wording in the reason never makes it transient');
    assert.equal(rec.lastReason, Rec.reasonFor('landing'));
    assert.match(rec.lastReason, /Slice C/);
    // C10: the stored stop text is redacted before it is persisted
    await stages(h).toNeedsHuman(key, 'leaked ghp_abcdefghijklmnopqrstuvwxyz0123456789AB in the output', 'build', undefined, undefined, 'landing');
    assert.doesNotMatch(JSON.stringify(h.run(key).recovery), /ghp_/);
    assert.doesNotMatch(readFileSync(join(h.home, 'runs', key, 'run.json'), 'utf8'), /ghp_abcdefghijklmnopqrstuvwxyz/);
    const spawned = agentCalls(h);
    for (let i = 0; i < 6; i++) { clock.advance(61 * MIN); await h.engine.tick(); await h.engine.idle(); }
    recovering(h.run(key), 'landing');
    assert.equal(agentCalls(h), spawned, 'no agent during a Slice C placeholder');
    await stages(h).toNeedsHuman(key, 'secret-looking content', 'build', undefined, undefined, 'secret');
    assert.equal(recovering(h.run(key), 'secret').class, 'fresh', 'Slice B: a secret that reaches the ladder gets R-fresh');
    // the engine's own capped stops carry their code and get R-fresh
    await stages(h).toNeedsHuman(key, 'This card has used its limit of 2 agent runs.', 'build', undefined, 'run_limit');
    assert.equal(recovering(h.run(key), 'run_limit').class, 'fresh');
    assert.equal(h.run(key).recovery!.placeholder, false);
    // a person's Retry still resets the ladder and retries like the stuck card it replaces (the commits Conductor landed are kept)
    const landed = h.run(key).commitSha;
    assert.ok(landed);
    await h.engine.retry(key);
    assert.equal(h.run(key).recovery, undefined);
    assert.notEqual(h.run(key).status, 'paused');
    assert.equal(h.run(key).next, 'build');
    assert.equal(h.run(key).commitSha, landed);
    assert.ok(h.run(key).history.some((l) => l.text === 'Retrying build (requested by you)'));
  } finally {
    await h.cleanup();
  }
});

test('A1 (S15/S10): a build tool that cannot start waits on the ladder and the card finishes by itself once the tool is back', async () => {
  const clock = new TestClock(4_000_000);
  const h = await harness('complete-auto', { clock });
  try {
    const bin = h.cfg.agents.cursor.bin;
    h.cfg.agents.cursor.bin = join(h.root, 'no-such-cursor');
    const key = h.issue('Add the greeting');
    await h.settle();
    const rec = recovering(h.run(key));
    assert.ok(rec.code === 'agent_start' || rec.code === 'no_route', rec.code);
    assert.equal(rec.class, 'transient');
    assert.equal(rec.origin, 'build');
    h.cfg.agents.cursor.bin = bin;
    clock.advance(30 * MIN);
    await h.settle();
    assert.equal(h.run(key).status, 'ready', JSON.stringify(h.run(key).recovery));
  } finally {
    await h.cleanup();
  }
});

test('A1 (S24): the restart guard waits a fixed hour without touching restartTimes, then runs the person\'s restart once', async () => {
  const clock = new TestClock(5_000_000);
  const h = await harness('complete-auto', { clock });
  try {
    const key = h.issue('Add the greeting');
    await h.settle();
    const t = clock.now();
    h.store.update(key, (r) => void (r.restartTimes = [t, t, t, t, t]));
    await h.engine.retry(key);
    const rec = recovering(h.run(key), 'restart_guard');
    assert.equal(rec.nextAt - t, 60 * MIN);
    assert.deepEqual(rec.restart, { was: 'ready' });
    assert.deepEqual(h.run(key).restartTimes, [t, t, t, t, t], 'the wait adds nothing');
    clock.advance(30 * MIN);
    await h.engine.tick();
    recovering(h.run(key), 'restart_guard');
    clock.advance(31 * MIN);
    await h.settle();
    const r = h.run(key);
    assert.equal(r.status, 'ready');
    assert.equal(r.recovery, undefined, 'the restart resets the ladder');
    assert.equal(r.restartTimes!.length, 1, 'only the replayed restart itself is recorded');
    assert.ok(r.history.some((l) => /Re-planning from scratch/.test(l.text)));
  } finally {
    await h.cleanup();
  }
});

test('A1 (S25): a card with no repository waits, and starts by itself once its project has one', async () => {
  const clock = new TestClock(6_000_000);
  const h = await harness('complete-auto', { clock });
  try {
    const other = h.board.createProject({ key: 'OPS', name: 'Ops', repo: 'missing-repo' });
    const key = h.board.user.createItem({ projectId: other.id, title: 'Where', description: 'Please implement: x', lane: 'todo' as any }).key;
    await h.settle();
    const rec = recovering(h.run(key), 'no_repo');
    assert.equal(rec.origin, 'plan');
    clock.advance(3 * MIN);
    await h.engine.tick();
    recovering(h.run(key), 'no_repo');
    h.board.setProject(other.id, { repo: 'demo' });
    clock.advance(6 * MIN);
    await h.settle();
    assert.equal(h.run(key).repo, 'demo');
    assert.equal(h.run(key).status, 'ready');
  } finally {
    await h.cleanup();
  }
});

test('A1: the resolver\'s hourly cap gates a transient stop; once it clears, the stop\'s own check resumes it', async () => {
  const clock = new TestClock(7_000_000);
  const h = await harness('complete-auto', { clock });
  try {
    const key = h.issue('Add the greeting');
    await h.settle();
    const hits: number[] = (stages(h) as any).resolverHits;
    for (let i = 0; i < 12; i++) hits.push(clock.now());
    h.store.update(key, (r) => { r.status = 'running'; r.next = 'verify'; });
    await stages(h).toNeedsHuman(key, 'Some step could not run', 'verify', undefined, undefined, 'no_route');
    const rec = recovering(h.run(key), 'no_route');
    assert.equal(rec.gate, 'resolver_cap');
    assert.equal(rec.class, 'transient');
    clock.advance(3 * MIN);
    await h.engine.tick();
    recovering(h.run(key), 'no_route');
    clock.advance(61 * MIN);
    for (let i = 0; i < 3; i++) { await h.engine.tick(); await h.engine.idle(); } // A3: the resolver's look first (it declines here)
    assert.ok(h.run(key).history.some((l) => /the Stuck resolver is available again and looks at this stop first/.test(l.text)));
    recovering(h.run(key), 'no_route');
    clock.advance(16 * MIN); // then the stop's own check passes (third wait: 15 minutes)
    await h.settle();
    assert.equal(h.run(key).status, 'ready');
  } finally {
    await h.cleanup();
  }
});

test('A1 (B3): a Ship-origin stop never enters the ladder — the card stays Ready with its hold', async () => {
  const h = await harness('complete-auto');
  try {
    const key = h.issue('Add the greeting');
    await h.settle();
    h.store.update(key, (r) => void (r.shipHold = { reason: 'held', at: Date.now(), kind: 'other' }));
    await stages(h).toNeedsHuman(key, 'held', 'ship', undefined, 'ship_scan');
    const r = h.run(key);
    assert.equal(r.status, 'ready');
    assert.equal(r.recovery, undefined);
    assert.equal(r.shipHold!.reason, 'held');
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── static: who may write needs_human ─────────────────────────────
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const WRITE = /\bstatus\s*(?:=|:)\s*'needs_human'/g;
/** Every needs_human write in a file, with the method text before it. A write is allowed only after `if (effectiveRecovery(...)) ... return`. */
function unguarded(text: string): number[] {
  const body = strip(text);
  const bad: number[] = [];
  for (const m of body.matchAll(WRITE)) {
    const before = body.slice(0, m.index);
    const start = Math.max(before.lastIndexOf('\n  async '), before.lastIndexOf('\n  private '), before.lastIndexOf('\n  public '));
    const fn = before.slice(start);
    if (!/if \(effectiveRecovery\(this\.c\.cfg\(\)\)\)[^\n]*return|if \(effectiveRecovery\(this\.c\.cfg\(\)\)\) \{[\s\S]*?return;\s*\}/.test(fn)) bad.push(m.index!);
  }
  return bad;
}

test('A1 static: needs_human is written only behind the Complete auto check (effectiveRecovery = isCompleteAuto) — the importer, which pins Per settings, is the only exception', () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
  const writers = walk(join(ROOT, 'src')).filter((f) => f.endsWith('.ts') && WRITE.test(strip(readFileSync(f, 'utf8')))).map((f) => relative(ROOT, f).split('\\').join('/'));
  WRITE.lastIndex = 0;
  assert.deepEqual(writers.sort(), ['src/migrate.ts', 'src/pipeline/stages.ts']);
  const stagesSrc = readFileSync(join(ROOT, 'src/pipeline/stages.ts'), 'utf8');
  assert.equal([...strip(stagesSrc).matchAll(WRITE)].length, 2, 'toNeedsHuman and parkAfterResolverCrash');
  assert.deepEqual(unguarded(stagesSrc), []);
  // the policy function is exactly the mode check
  assert.match(readFileSync(join(ROOT, 'src/policy/policy.ts'), 'utf8'), /export const effectiveRecovery = \(cfg: Config\): boolean => isCompleteAuto\(cfg\);/);
  // the importer pins Per settings (its needs_human is an imported card, never a Complete auto stop)
  assert.match(readFileSync(join(ROOT, 'src/migrate.ts'), 'utf8'), /runMode/);
});

test('A1 static, mutation-checked: removing either Complete auto check is caught', () => {
  const stagesSrc = readFileSync(join(ROOT, 'src/pipeline/stages.ts'), 'utf8');
  const a = stagesSrc.replace(/    if \(effectiveRecovery\(this\.c\.cfg\(\)\)\) return this\.toLadder\([^\n]*\n/, ''); // A2: toLadder = R-switch, then the wait
  assert.notEqual(a, stagesSrc, 'the toNeedsHuman guard was found');
  assert.equal(unguarded(a).length, 1);
  const b = stagesSrc.replace(/    if \(effectiveRecovery\(this\.c\.cfg\(\)\)\) \{\n      \/\/ S28[\s\S]*?return;\n    \}\n/, '');
  assert.notEqual(b, stagesSrc, 'the parkAfterResolverCrash guard was found');
  assert.equal(unguarded(b).length, 1);
});

// ───────────────────────────── Security A1-1: guard tamper on a failed build ─────────────────────────────
test('A1 (Security A1-1, mutation-checked; updated for A2 D5): a builder that tampers with the guard, then fakes a spawn failure, is held as a tamper (never agent_start); after its one fresh retry it is banned and never builds again', async () => {
  const { ToolBans, toolBansFile } = await import('../src/pipeline/bans.ts');
  for (const op of [{ tamperGuard: true }, { deleteGuard: true }]) {
    const clock = new TestClock(8_000_000);
    const h = await harness('complete-auto', { clock });
    try {
      const bad = { ...op, failAfter: 'Error: Cannot find module native binary (ENOENT)' };
      h.scenario({ cursor: { '*': { build: [bad, bad, {}] } } });
      const key = h.issue('Guard tamper then spawn');
      await h.settle();
      const rec = recovering(h.run(key), undefined, JSON.stringify(op));
      assert.notEqual(rec.code, 'agent_start', 'the error kind never classes a tamper');
      assert.equal(rec.code, 'no_route', 'banned after the second tamper: no build tool left');
      assert.ok(h.run(key).history.filter((l) => /^Tamper \(tamper_guard\) by Cursor/.test(l.text)).length === 2);
      assert.deepEqual(new ToolBans(toolBansFile(h.home)).banned({ name: 'demo', path: realpathSync(h.repoDir) }), ['cursor']);
      const builds = () => h.calls().filter((c) => c.who === 'cursor' && c.stage === 'build').length;
      assert.equal(builds(), 2, 'D5: one fresh retry, then the ban');
      for (let i = 0; i < 8; i++) { clock.advance(61 * MIN); await h.engine.tick(); await h.engine.idle(); }
      assert.equal(builds(), 2, 'no further build over many ticks');
      assert.equal(h.run(key).commitSha, undefined);
    } finally {
      await h.cleanup();
    }
  }
});

// ───────────────────────────── code review A1-1: the hourly cap is a gate, never the stop's code ─────────────────────────────
test('A1 (code review A1-1; A3 update): a stop under the resolver\'s hourly cap keeps its own code; once the cap clears it gets its resolver look, then its own rung (a Slice C placeholder stays one and no builder runs)', async () => {
  const cases: [string, Rec.RecoveryCode | undefined, Rec.RecoveryCode][] = [
    ['The change could not be landed on your checkout.', 'landing', 'landing'],
    ['The verifier did not pass this change, but found nothing the builder can fix: x', undefined, 'unclassified'],
    ['Isolation check failed: a planted settings file', undefined, 'unclassified'],
  ];
  for (const [reason, code, want] of cases) {
    const clock = new TestClock(9_000_000);
    const h = await harness('complete-auto', { clock });
    try {
      const key = h.issue('Add the greeting');
      await h.settle();
      const hits: number[] = stages(h).resolverHits;
      for (let i = 0; i < 12; i++) hits.push(clock.now());
      h.store.update(key, (r) => { r.status = 'running'; r.next = 'verify'; });
      await stages(h).toNeedsHuman(key, reason, 'verify', undefined, undefined, code);
      const rec = recovering(h.run(key), want, reason);
      assert.equal(rec.gate, 'resolver_cap');
      assert.equal(rec.lastReason, Rec.reasonFor('resolver_cap'));
      const before = h.calls().filter((c) => c.stage === 'resolver').length;
      const buildsBefore = h.calls().filter((c) => c.who === 'cursor' && c.stage === 'build').length;
      clock.advance(3 * MIN);
      await h.engine.tick();
      assert.equal(recovering(h.run(key), want).gate, 'resolver_cap', 'still capped: nothing runs');
      assert.equal(h.calls().filter((c) => c.stage === 'resolver').length, before);
      clock.advance(61 * MIN); // the cap clears
      for (let i = 0; i < 4; i++) { await h.engine.tick(); await h.engine.idle(); }
      assert.ok(h.calls().filter((c) => c.stage === 'resolver').length > before, 'the stop got its resolver look');
      const r = h.run(key);
      if (want === 'landing') {
        assert.equal(recovering(r, 'landing').gate, undefined);
        assert.equal(h.calls().filter((c) => c.who === 'cursor' && c.stage === 'build').length, buildsBefore, 'no builder for a Slice C placeholder');
      } else {
        assert.ok(r.history.some((l) => /^R-fresh: planning again/.test(l.text)), 'an unnamed stop gets R-fresh after the resolver declined');
      }
    } finally {
      await h.cleanup();
    }
  }
});

// ───────────────────────────── code review A1-2: placeholder wording and the attention count ─────────────────────────────
test('A1 (code review A1-2): a placeholder wait says a person\'s Retry is needed for now; self-recovering cards are left out of the "needs you" count and highlight', async () => {
  const h = await harness('complete-auto');
  try {
    const key = await stopAt(h, 'landing', 'stopped');
    const s = toSummary(h.run(key), h.cfg, Date.now());
    assert.equal(s.recovery!.placeholder, true);
    assert.match(s.activity, /a person's Retry is needed for now/);
  } finally {
    await h.cleanup();
  }
  const ui = readFileSync(join(ROOT, 'ui/app.js'), 'utf8');
  assert.match(ui, /case 'paused': if \(r\.recovery && r\.recovery\.placeholder\) return `[^`]*a person\\u2019s Retry is needed/);
  assert.match(ui, /const selfRecovering = \(r\) => !!\(r && r\.recovery && !r\.recovery\.placeholder\);/);
  assert.match(ui, /r\.column === 'needs_human' && !selfRecovering\(r\)/, 'needYouCount');
  assert.match(ui, /'is-attn', !!c\.attn && total - list\.filter\(selfRecovering\)\.length > 0/);
  assert.match(ui, /n\('needs_human'\) - recov/, 'the "in Stuck resolver" summary count');
});
