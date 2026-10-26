// no-human-stops Slice A2: R-switch and the D5 tamper ban (plan Rev 2 N6/B2/D5; Reviewer R1–R3; Security R3, A1-2).
// Fake agents only (no network, no quota). Every CONDUCTOR_HOME is a throw-away temp folder (test/preload.ts enforces it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHarness, TestClock, type Harness } from './helpers/harness.ts';
import { recovering } from './helpers/recovery.ts';
import * as Rec from '../src/pipeline/recovery.ts';
import { route, type ProviderState, type States } from '../src/agents/routing.ts';
import { defaultRoles } from '../src/agents/roles.ts';
import { ToolBans, toolBansFile, BAN_AFTER } from '../src/pipeline/bans.ts';
import { RunStore } from '../src/store.ts';
import { Engine } from '../src/pipeline/engine.ts';

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');
const MIN = 60_000;
const harness = (mode: 'complete-auto' | 'per-settings', more: Parameters<typeof makeHarness>[0] = {}) =>
  makeHarness({ gates: false, ...more, config: (c) => { (c.pipeline as any).runMode = mode; more.config?.(c); } });
const builds = (h: Harness) => h.calls().filter((c) => c.who === 'cursor' && c.stage === 'build').length;
const bansOf = (h: Harness) => new ToolBans(toolBansFile(h.home));
/** The ban store keys a repository by its real path (Reviewer A2-2). */
const rid = (h: Harness) => ({ name: 'demo', path: realpathSync(h.repoDir) });
const asideDirs = (h: Harness) => {
  const d = join(h.root, 'worktrees', 'demo');
  return existsSync(d) ? readdirSync(d).filter((n) => /\.discarded-\d+$/.test(n)) : [];
};

// ───────────────────────────── pure: route() and the switch states ─────────────────────────────
const st = (over: Partial<ProviderState> & { build?: boolean; tierOf?: ProviderState['tier'] }): ProviderState => ({
  caps: { readOnly: true, build: over.build ?? false, buildIsolationVerified: over.build ?? false },
  tier: over.tierOf ?? 'verified',
  installed: true,
  auth: 'ok',
  pausedUntil: null,
});
const STATES: States = { claude: st({ tierOf: 'verified' }), cursor: st({ tierOf: 'partial', build: true }), codex: st({ tierOf: 'unverified', build: true }) } as States;

test('A2 unit (D5, mutation-checked): a banned tool is never a candidate for a write-capable role; read-only roles ignore the ban', () => {
  const roles = { ...defaultRoles(), implementation: { providers: ['cursor', 'codex'] as any }, debugging: { providers: ['cursor'] as any }, planning: { providers: ['cursor', 'claude'] as any } } as any;
  const imp = route({ role: 'implementation', roles, states: STATES, now: 0, banned: ['cursor'] });
  assert.ok(imp.ok);
  assert.deepEqual(imp.candidates.map((c) => c.id), ['codex']);
  assert.ok(imp.skipped.some((s) => s.id === 'cursor' && s.kind === 'banned'));
  const dbg = route({ role: 'debugging', roles, states: STATES, now: 0, banned: ['cursor'] });
  assert.equal(dbg.ok, false, 'nothing left: zero spawns');
  const comp = route({ role: 'implementation', complexity: 'S', roles: { ...roles, implementation: { providers: ['codex'], autoByComplexity: { S: 'cursor' } } }, states: STATES, now: 0, banned: ['cursor'] });
  assert.ok(comp.ok && comp.candidates.every((c) => c.id !== 'cursor'), 'the complexity pick is banned too');
  const plan = route({ role: 'planning', roles, states: STATES, now: 0, banned: ['cursor'] });
  assert.ok(plan.ok && plan.candidates[0]!.id === 'cursor', 'read-only roles are not affected');
});

test('A2 unit (B2, mutation-checked): the switch states drop avoided tools and everything below the highest tier tried — never a weaker provider', () => {
  const fromClaude = Rec.switchStates(STATES, [{ role: 'planning', id: 'claude', tier: 'verified' }], 'planning')!;
  assert.deepEqual(Object.keys(fromClaude), [], 'nothing as strong as Claude is left: no switch');
  const fromCursor = Rec.switchStates(STATES, [{ role: 'planning', id: 'cursor', tier: 'partial' }], 'planning')!;
  assert.deepEqual(Object.keys(fromCursor).sort(), ['claude'], 'Claude (stronger) yes, Codex (weaker) no');
  assert.equal(Rec.switchStates(STATES, [{ role: 'verification', id: 'cursor', tier: 'partial' }], 'planning'), null, 'another role is not affected');
  const build = Rec.switchStates(STATES, [{ role: 'build', id: 'cursor', tier: 'partial' }], 'debugging')!;
  assert.ok(!('cursor' in build), 'a build avoid covers every write-capable role');
  assert.equal(Rec.switchStates(STATES, [{ role: 'build', id: 'cursor', tier: 'partial' }], 'planning'), null);
});

test('A2 unit (R1, R3): the ban store is keyed by repo and TOOL, persisted, bans at the second tamper, lifts to zero; a damaged file is never read as "no bans"', async () => {
  const h = await harness('per-settings');
  try {
    const f = toolBansFile(h.home);
    const b = new ToolBans(f);
    const demo = rid(h);
    assert.deepEqual(b.record(demo, 'cursor', 'tamper_guard', 1), { tampers: 1, banned: false, newlyBanned: false, persisted: true });
    assert.deepEqual(b.record(demo, 'cursor', 'tamper_git_meta', 2), { tampers: 2, banned: true, newlyBanned: true, persisted: true });
    assert.equal(BAN_AFTER, 2);
    assert.deepEqual(new ToolBans(f).banned(demo), ['cursor'], 'survives a reload');
    assert.deepEqual(new ToolBans(f).banned({ name: 'demo', path: '/somewhere/else' }), [], 'another folder reusing the name does not inherit it (A2-2)');
    assert.deepEqual(new ToolBans(f).banned({ name: 'renamed', path: demo.path }), ['cursor'], 'the same folder under a new name keeps it (A2-2)');
    assert.throws(() => b.record(demo, 'cursor', 'isolation_pre' as any, 3), /not a tamper code/);
    assert.ok(b.lift(demo, 'cursor', 4));
    assert.deepEqual(new ToolBans(f).banned(demo), []);
    assert.equal(new ToolBans(f).tampers(demo, 'cursor'), 0);
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── engine: R-switch ─────────────────────────────
test('A2 (R-switch): a read-only stage that fails twice on Cursor moves to Claude (a stronger tier) and the card finishes by itself', async () => {
  const h = await harness('complete-auto', { config: (c) => { c.roles.planning.providers = ['cursor', 'claude']; } });
  try {
    h.scenario({ cursor: { '*': { plan: [{ error: 'boom' }, { error: 'boom' }] } } });
    const key = h.issue('Add the greeting');
    await h.settle();
    const r = h.run(key);
    assert.equal(r.status, 'ready', JSON.stringify(r.recovery));
    assert.ok(r.history.some((l) => /^R-switch: Cursor could not finish this step \(agent_failed\); Claude takes it over\./.test(l.text)));
    assert.deepEqual(r.recovery!.avoid, [{ role: 'planning', id: 'cursor', tier: 'partial' }]);
    assert.ok(h.calls().some((c) => c.who === 'claude' && c.stage === 'plan'));
  } finally {
    await h.cleanup();
  }
});

test('A2 (R-switch, mutation-checked; A3 update): a switch never goes to a weaker provider — Claude failing twice is not handed to Cursor; with no candidate the card gets R-fresh instead', async () => {
  const h = await harness('complete-auto');
  try {
    assert.deepEqual(h.cfg.roles.planning.providers, ['claude', 'cursor']);
    h.scenario({ claude: { '*': { plan: [{ error: 'boom' }, { error: 'boom' }] } } });
    const key = h.issue('Add the greeting');
    await h.settle();
    const r = h.run(key);
    const rec = recovering(r, 'agent_failed'); // the fake keeps failing: after one fresh start it waits for the 30-minute cooldown
    assert.equal(rec.freshStarts, 1);
    assert.ok(r.history.some((l) => /^R-fresh: planning again \(fresh start 1\) — The tool failed twice/.test(l.text)));
    assert.ok(!h.calls().some((c) => c.who === 'cursor' && c.stage === 'plan'), 'Cursor (partial) never took over from Claude (verified)');
  } finally {
    await h.cleanup();
  }
});

test('A2 (Per settings unchanged): an agent-quality stop parks as before; no switch', async () => {
  const h = await harness('per-settings', { config: (c) => { c.roles.planning.providers = ['cursor', 'claude']; } });
  try {
    h.scenario({ cursor: { '*': { plan: [{ error: 'boom' }, { error: 'boom' }] } } });
    const key = h.issue('Add the greeting');
    await h.settle();
    assert.equal(h.run(key).status, 'needs_human');
    assert.equal(h.run(key).recovery, undefined);
    assert.ok(!h.calls().some((c) => c.who === 'claude' && c.stage === 'plan'));
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── engine: D5 ─────────────────────────────
test('A2 (D5, R2, mutation-checked): a single build tool gets ONE retry in a new folder, the second tamper bans it, the card waits — and the ban holds across a restart and for a new card', async () => {
  const clock = new TestClock(10_000_000);
  const h = await harness('complete-auto', { clock });
  try {
    // the new card (ENG-2) builds cleanly once the ban is lifted (Slice B B-5: it no longer adopts ENG-1's landed commit as its own)
    h.scenario({ cursor: { 'ENG-1': { build: [{ tamperGuard: true }, { tamperGuard: true }, {}] }, '*': { build: [{}] } } });
    const key = h.issue('Guard tamper');
    await h.settle();
    assert.equal(builds(h), 2, 'the first tamper got one fresh retry, the second banned the tool');
    assert.equal(bansOf(h).tampers(rid(h), 'cursor'), 2);
    assert.deepEqual(bansOf(h).banned(rid(h)), ['cursor']);
    const rec = recovering(h.run(key), 'no_route');
    assert.equal(rec.class, 'transient');
    assert.equal(asideDirs(h).length, 2, 'both tampered folders were moved aside, never deleted');
    assert.equal(h.run(key).commitSha, undefined);
    assert.ok(h.run(key).history.some((l) => /^Tamper \(tamper_guard\) by Cursor: this attempt was discarded and its folder kept aside\. Tamper 1 of 2/.test(l.text)));
    assert.ok(h.run(key).history.some((l) => /Cursor is now banned from writing code in demo; only a person can lift that\./.test(l.text)));
    for (let i = 0; i < 4; i++) { clock.advance(61 * MIN); await h.engine.tick(); await h.engine.idle(); }
    assert.equal(builds(h), 2, 'the waiting card never builds with the banned tool');
    recovering(h.run(key), 'no_route');
    // a restart: a new engine on a new store reads the ban from its own file, and a NEW card never builds with the tool
    await h.engine.stop();
    const store = new RunStore(join(h.home, 'runs'));
    const e2 = new Engine({ getConfig: () => h.cfg, store, board: h.board, agents: h.agents, clock, notify: () => undefined, persistent: { load: () => ({ repos: {} }), save: () => undefined }, secrets: () => [] });
    try {
      e2.recover();
      const k2 = h.issue('A new card');
      for (let i = 0; i < 30 && store.get(k2)?.status !== 'paused'; i++) { await e2.tick(); await e2.idle(); }
      recovering(store.get(k2)!, 'no_route');
      assert.equal(builds(h), 2, 'banned across a restart and for a new card');
      // only a person lifts it; the waiting cards then build by themselves
      e2.liftToolBan('demo', 'cursor');
      clock.advance(61 * MIN);
      for (let i = 0; i < 40 && (store.get(key)!.status !== 'ready' || store.get(k2)!.status !== 'ready'); i++) { await e2.tick(); await e2.idle(); clock.advance(3 * MIN); }
      assert.equal(store.get(k2)!.status, 'ready');
      assert.ok(builds(h) > 2);
    } finally {
      await e2.stop();
    }
  } finally {
    await h.cleanup();
  }
});

test('A2 (Security A1-2, mutation-checked): a tamper on the THROWN and ABORTED builder exit paths is typed and counted', async () => {
  for (const [name, after] of [['thrown', 'throw'], ['aborted', 'aborted']] as const) {
    const h = await harness('complete-auto');
    try {
      h.scenario({ cursor: { '*': { build: [name === 'thrown' ? { tamperGit: true } : { tamperGuard: true }, {}] } } });
      const real = h.agents.provider('cursor').build!.run;
      let n = 0;
      h.agents._testMutate('cursor', (p) => {
        p.build!.run = async (req, prep) => {
          const res = await real(req, prep);
          if (n++ > 0) return res; // only the first attempt crashes / is stopped
          if (after === 'throw') throw new Error('provider crashed after the builder ran');
          return { ok: false, text: '', exitCode: null, errorKind: 'aborted', error: 'aborted' } as any;
        };
      });
      const key = h.issue(`Tamper then ${name}`);
      await h.settle();
      assert.equal(bansOf(h).tampers(rid(h), 'cursor'), 1, name);
      assert.ok(h.run(key).history.some((l) => new RegExp(`^Tamper \\(${name === 'thrown' ? 'tamper_git_meta' : 'tamper_guard'}\\) by Cursor`).test(l.text)), name);
      assert.equal(h.run(key).status, 'ready', `${name}: the clean retry in a new folder finished`);
    } finally {
      await h.cleanup();
    }
  }
});

test('A2 (R3, mutation-checked): an isolation failure BEFORE the tool starts is a wait and never counts toward a ban; after it ran, it is a tamper', async () => {
  for (const [exitCode, counted] of [[null, 0], [1, BAN_AFTER]] as const) {
    const h = await harness('complete-auto');
    try {
      h.agents._testMutate('cursor', (p) => {
        p.build!.run = async () => ({ ok: false, text: '', exitCode, errorKind: 'isolation', error: 'the account folder failed its safety check' }) as any;
      });
      const key = h.issue('Isolation');
      await h.settle(20);
      assert.equal(bansOf(h).tampers(rid(h), 'cursor'), counted, `exitCode ${exitCode}`);
      recovering(h.run(key), exitCode === null ? 'isolation_pre' : 'no_route'); // after it ran: one retry, then banned, then the card waits
    } finally {
      await h.cleanup();
    }
  }
});

test('A2 (Per settings): a tamper still parks exactly as before — and it is still counted and its folder kept aside', async () => {
  const h = await harness('per-settings');
  try {
    h.scenario({ cursor: { '*': { build: [{ tamperGuard: true }] } } });
    const key = h.issue('Guard tamper');
    await h.settle();
    assert.equal(h.run(key).status, 'needs_human');
    assert.match(h.run(key).needsHuman!.reason, /tampered with the no-push guard/);
    assert.equal(builds(h), 1);
    assert.equal(bansOf(h).tampers(rid(h), 'cursor'), 1);
    assert.equal(asideDirs(h).length, 1);
  } finally {
    await h.cleanup();
  }
});

// ───────────────────────────── static: who may touch a ban ─────────────────────────────
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const srcFiles = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? srcFiles(join(d, n)) : [join(d, n)])).filter((f) => f.endsWith('.ts'));
const rel = (f: string) => relative(ROOT, f).split('\\').join('/');

test('A2 static (R1, Security R3): the resolver can never reach a ban; only the person API lifts one; only bans.ts touches the file; the importer and restore never do', () => {
  const resolver = strip(readFileSync(join(ROOT, 'src/pipeline/resolver.ts'), 'utf8'));
  assert.doesNotMatch(resolver, /ban|tool-bans|recordTamper|liftToolBan|ToolBans/i);
  const stages = readFileSync(join(ROOT, 'src/pipeline/stages.ts'), 'utf8');
  const host = stages.slice(stages.indexOf('private resolverHost(): ResolverHost {'), stages.indexOf('async parkAfterResolverCrash('));
  assert.ok(host.length > 100);
  assert.doesNotMatch(strip(host), /bannedFor|recordTamper|liftToolBan|bans/, 'the resolver host gets no ban power');
  const files = srcFiles(join(ROOT, 'src'));
  const lifters = files.filter((f) => /\.lift\(|liftToolBan\(/.test(strip(readFileSync(f, 'utf8')))).map(rel).sort();
  assert.deepEqual(lifters, ['src/pipeline/engine.ts', 'src/server/api.ts']);
  const api = strip(readFileSync(join(ROOT, 'src/server/api.ts'), 'utf8'));
  assert.equal((api.match(/liftToolBan\(/g) ?? []).length, 1);
  assert.match(api, /method === 'POST' && path === '\/api\/tool-bans\/lift'/);
  const engine = strip(readFileSync(join(ROOT, 'src/pipeline/engine.ts'), 'utf8'));
  assert.equal((engine.match(/this\.bans\.lift\(/g) ?? []).length, 1, 'only liftToolBan lifts');
  const writers = files.filter((f) => /tool-bans\.json|toolBansFile|new ToolBans/.test(strip(readFileSync(f, 'utf8')))).map(rel).sort();
  assert.deepEqual(writers, ['src/pipeline/bans.ts', 'src/pipeline/engine.ts']);
  for (const f of ['src/migrate.ts', 'src/runtime.ts', 'src/schema/backup.ts']) assert.doesNotMatch(readFileSync(join(ROOT, f), 'utf8'), /ban/i, f);
  // no run record carries the ban
  const types = strip(readFileSync(join(ROOT, 'src/types.ts'), 'utf8'));
  const runIface = types.slice(types.indexOf('export interface Run {'), types.indexOf('\n}\n', types.indexOf('export interface Run {')));
  assert.ok(runIface.length > 1000);
  assert.doesNotMatch(runIface, /banned|tampers/);
});

test('A2 static (D5): every route() a run\'s stage uses passes the repository\'s bans', () => {
  for (const f of ['src/pipeline/stages.ts', 'src/pipeline/graph-build.ts', 'src/pipeline/engine.ts']) {
    const text = strip(readFileSync(join(ROOT, f), 'utf8'));
    for (const m of text.matchAll(/route\(\{[^\n]*/g)) {
      if (/accountsGate|role, roles: this\.d\.getConfig\(\)\.roles, states: this\.routeStates\(role\), now: this\.clock\.now\(\), label: providerLabel, rule: effectiveLimitRule\(this\.d\.getConfig\(\)\) \}\)/.test(m[0])) continue; // home requests: no repository
      assert.match(m[0], /banned: /, `${f}: ${m[0].slice(0, 120)}`);
    }
  }
});

// ───────────────────────────── A2 checkpoint fixes ─────────────────────────────
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { git as tgit } from './helpers/harness.ts';

test('A2-1 (mutation-checked): an unconfirmed restore quarantines the whole repository — no new job, no push — and matching settings release it; the card continues with no Retry', async () => {
  const clock = new TestClock(20_000_000);
  const h = await harness('complete-auto', { clock });
  const gitDir = join(h.repoDir, '.git');
  try {
    h.scenario({ cursor: { 'ENG-1': { build: [{}] }, 'ENG-2': { build: [{ tamperGit: true }, {}, {}] } } });
    const done = h.issue('A finished card');
    await h.settle();
    assert.equal(h.run(done).status, 'ready');
    const real = h.agents.provider('cursor').build!.run;
    let first = true;
    h.agents._testMutate('cursor', (p) => {
      p.build!.run = async (req, prep) => {
        const res = await real(req, prep);
        if (first && /ENG-2/.test(req.cwd)) {
          chmodSync(gitDir, 0o555); // the builder makes .git unwritable: Conductor's restore of .git/config cannot land
          first = false;
        }
        return res;
      };
    });
    const key = h.issue('Tamper, restore blocked');
    await h.settle();
    const id = rid(h);
    assert.ok(bansOf(h).quarantined(id), 'the repository is quarantined');
    recovering(h.run(key), 'tamper');
    assert.match(JSON.stringify((h.engine as any).status().safetyProblems), /demo is quarantined/);
    // another card in the same repository never starts an agent job
    const before = h.calls().length;
    const other = h.issue('Another card');
    for (let i = 0; i < 4; i++) { clock.advance(61 * MIN); await h.engine.tick(); await h.engine.idle(); }
    assert.equal(h.calls().length, before, 'no agent job started in the quarantined repository');
    assert.equal(h.run(other).status, 'queued');
    // Ship pushes nothing there, automatic or by a person
    const msg = await (h.engine as any).shipOne(done, true);
    assert.match(String(msg), /^Nothing is pushed: this repository is quarantined/);
    assert.ok(!(h.engine as any).shipDueRuns().some((r: any) => r.repo === 'demo'));
    // a person repairs the settings: the cheap compare (never a restore) releases the repository and both cards finish by themselves
    chmodSync(gitDir, 0o755);
    tgit(h.repoDir, 'config', '--local', '--unset-all', 'core.hookspath');
    tgit(h.repoDir, 'config', '--local', '--unset-all', 'alias.pwn');
    for (let i = 0; i < 40 && (h.run(key).status !== 'ready' || h.run(other).status !== 'ready'); i++) { clock.advance(3 * MIN); await h.engine.tick(); await h.engine.idle(); }
    assert.equal(bansOf(h).quarantined(id), null, 'released');
    assert.equal(h.run(key).status, 'ready', 'continued with no Retry');
    assert.equal(h.run(other).status, 'ready');
    assert.equal(bansOf(h).tampers(id, 'cursor'), 1);
  } finally {
    try { chmodSync(gitDir, 0o755); } catch { /* */ }
    await h.cleanup();
  }
});

test('A2-1c: a tampered folder that cannot be moved aside is kept untouched, and the fresh attempt runs in a NEW build-<n> folder', async () => {
  const h = await harness('complete-auto');
  try {
    h.scenario({ cursor: { '*': { build: [{ tamperGuard: true }, {}] } } });
    const real = h.agents.provider('cursor').build!.run;
    let first = true;
    h.agents._testMutate('cursor', (p) => {
      p.build!.run = async (req, prep) => {
        const res = await real(req, prep);
        if (first) spawnSync('git', ['worktree', 'lock', req.cwd], { cwd: h.repoDir }); // a locked worktree cannot be moved
        first = false;
        return res;
      };
    });
    const key = h.issue('Tamper, move blocked');
    await h.settle();
    assert.equal(h.run(key).status, 'ready', JSON.stringify(h.run(key).recovery));
    const cwds = h.calls().filter((c) => c.who === 'cursor' && c.stage === 'build').map((c) => String(c.cwd));
    assert.equal(cwds.length, 2);
    assert.match(cwds[0]!, /ENG-1--build$/);
    assert.match(cwds[1]!, /ENG-1--build-2$/, 'a new, unused folder');
    assert.ok(existsSync(cwds[0]!), 'the tampered folder is kept, never deleted');
    assert.deepEqual(h.run(key).keptBuildFolders, [cwds[0]]);
    assert.equal(asideDirs(h).length, 0);
  } finally {
    await h.cleanup();
  }
});

test('A2-2 (Security, mutation-checked): if the tamper cannot be written, the folder is still moved aside, the card waits, and the tool never builds again uncounted', async () => {
  const clock = new TestClock(30_000_000);
  const h = await harness('complete-auto', { clock });
  const f = toolBansFile(h.home);
  try {
    mkdirSync(f); // a directory where the file goes: every write fails
    writeFileSync(join(f, 'x'), 'x');
    h.scenario({ cursor: { '*': { build: [{ tamperGuard: true }, {}] } } });
    const key = h.issue('Tamper, ban write fails');
    await h.settle();
    recovering(h.run(key), 'tamper');
    assert.equal(builds(h), 1);
    assert.equal(asideDirs(h).length, 1, 'still moved aside');
    assert.match(JSON.stringify((h.engine as any).status().safetyProblems), /could not be written/);
    for (let i = 0; i < 6; i++) { clock.advance(61 * MIN); await h.engine.tick(); await h.engine.idle(); }
    assert.equal(builds(h), 1, 'never built again while the tamper is not on disk');
    rmSync(f, { recursive: true, force: true }); // the disk problem is fixed
    for (let i = 0; i < 30 && h.run(key).status !== 'ready'; i++) { clock.advance(61 * MIN); await h.engine.tick(); await h.engine.idle(); }
    assert.equal(bansOf(h).tampers(rid(h), 'cursor'), 1, 'the tamper is on disk before the tool builds again');
    assert.equal(h.run(key).status, 'ready');
    assert.equal(builds(h), 2);
  } finally {
    await h.cleanup();
  }
});

test('A2-4: a corrupt tool-ban file keeps the engine up, names the file in one error, keeps read-only work running, and lets no tool write code or push', async () => {
  const clock = new TestClock(40_000_000);
  const h = await harness('complete-auto', { clock });
  try {
    await h.engine.stop();
    writeFileSync(toolBansFile(h.home), '{not json');
    const store = new RunStore(join(h.home, 'runs'));
    const e2 = new Engine({ getConfig: () => h.cfg, store, board: h.board, agents: h.agents, clock, notify: () => undefined, persistent: { load: () => ({ repos: {} }), save: () => undefined }, secrets: () => [] });
    try {
      const problems: string[] = (e2 as any).status().safetyProblems;
      assert.equal(problems.length, 1);
      assert.ok(problems[0]!.includes(toolBansFile(h.home)), 'the file is named');
      const key = h.issue('Corrupt bans');
      for (let i = 0; i < 30 && store.get(key)?.status !== 'paused'; i++) { await e2.tick(); await e2.idle(); }
      assert.ok(h.calls().some((c) => c.who === 'claude' && c.stage === 'plan'), 'read-only work ran');
      assert.equal(builds(h), 0, 'no tool wrote code');
      recovering(store.get(key)!, 'no_route');
      assert.throws(() => e2.liftToolBan('demo', 'cursor'), /cannot be read/);
      assert.equal(readFileSync(toolBansFile(h.home), 'utf8'), '{not json', 'the damaged file is left for a person');
    } finally {
      await e2.stop();
    }
  } finally {
    await h.cleanup();
  }
});

test('A2-3: under Per settings, a tamper that bans the tool parks with text that names the ban and how to lift it', async () => {
  const h = await harness('per-settings');
  try {
    h.scenario({ cursor: { '*': { build: [{ tamperGuard: true }, { tamperGuard: true }] } } });
    const key = h.issue('Guard tamper twice');
    await h.settle();
    assert.equal(h.run(key).status, 'needs_human');
    assert.doesNotMatch(h.run(key).needsHuman!.reason, /banned/, 'one tamper: not banned yet');
    h.store.update(key, (r) => void (r.restartTimes = []));
    await h.engine.retry(key);
    await h.settle();
    const reason = h.run(key).needsHuman!.reason;
    assert.match(reason, /Cursor is now banned from writing code in the repository "demo" after tampering twice/);
    assert.match(reason, /POST \/api\/tool-bans\/lift with \{"repo": "demo", "provider": "cursor"\}/);
  } finally {
    await h.cleanup();
  }
});
