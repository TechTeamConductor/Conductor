// Complete auto gaps (plan .techteam/plans/complete-auto-gaps.md, Rev 2): the pure rules and the code-side allow-lists, with fake hosts and
// throw-away repositories only (no agents, no network). Mutation tests for Security S3, S4 and S7 load a deliberately broken copy of one
// module and show that a test here sees the difference.
//   T1 notes-exemption negatives (pure + on a real diff), S1/S2/R3 symlink and gitlink, S3 renames, S3b trust
//   T6 run-limit admission (explicit cause only, once, RESOLVER_MAX_AGENT_RUNS)
//   T7 Ship-hold admission (scan_findings only, default deny) and the per-cause action allow-list (S6, R3: give_up always allowed)
//   T10 labels: `file too large:` moves out of secret_scan, `staged diff too large to scan for secrets` stays, signed-in is sign-in
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { notesExempt, postBuildProblem, exemptPaths, type NotesCtx } from '../src/pipeline/envelope.ts';
import { admission, classifyCause, resolve, validateAction } from '../src/pipeline/resolver.ts';
import * as L from '../src/pipeline/resolver-limits.ts';
import { notesExemptionOn } from '../src/policy/policy.ts';
import { TAINTED_ACTORS } from '../src/board/types.ts';
import { KEY, act, cfgOf, setup } from './helpers/resolver-host.ts';
import { isolateGitHome, makeRepo, sg, sgt, tmpDir } from './helpers/tmp-repo.ts';
import type { ScanFn } from '../src/git/ship.ts';

isolateGitHome();
const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');

// ───────────────────────────── a broken copy of one module (relative imports pointed at the real files) ─────────────────────────────
let n = 0;
async function mutant<T>(rel: string, edit: [string, string][]): Promise<T> {
  const file = join(ROOT, rel);
  let text = readFileSync(file, 'utf8');
  for (const [from, to] of edit) {
    assert.ok(text.includes(from), `the text to mutate is still in ${rel}: ${from.slice(0, 70)}`);
    text = text.replace(from, to);
  }
  text = text.replace(/from '(\.\.?\/[^']+)'/g, (_m, r: string) => `from '${pathToFileURL(resolvePath(dirname(file), r)).href}'`);
  const dir = tmpDir('gaps-mutant');
  const out = join(dir, `mutant-${n++}-${rel.split('/').pop()}`);
  writeFileSync(out, text);
  return (await import(pathToFileURL(out).href)) as T;
}

// ───────────────────────────── item 1: the notes-folder exemption, pure ─────────────────────────────
const ctx = (over: Partial<NotesCtx> = {}): NotesCtx => ({ completeAuto: true, trusted: true, listed: ['.techteam/'], regularFile: true, ...over });

describe('notesExempt (pure)', () => {
  it('a plan-listed regular file under the repo-root .techteam/ passes, in Complete auto, for a trusted run', () => {
    assert.equal(notesExempt('.techteam/project/data-and-api-contracts.md', ctx({ listed: ['.techteam/project/data-and-api-contracts.md'] })), true);
    assert.equal(notesExempt('.techteam/runs/active-run.md', ctx({ listed: ['.techteam'] })), true, 'a directory entry covers the files below it; each path is still judged on its own');
  });

  it('T1 / S1: protected segments below it, other roots, other case, odd segments, unlisted paths are never exempt', () => {
    const listed = ['.techteam', '.TechTeam', 'pkg/.techteam'];
    for (const p of [
      '.techteam/.github/workflows/x.yml', '.techteam/CLAUDE.md', '.techteam/x/AGENTS.md', '.techteam/.claude/settings.json', '.techteam/.husky/pre-commit',
      '.techteam/.gitattributes', '.techteam/.gitignore', '.techteam/.envrc', '.techteam/.npmrc', '.techteam/.mcp.json', '.techteam/.techteam/x.md',
      'pkg/.techteam/x.md', '.TechTeam/x.md', '.TECHTEAM/x.md', '.techteam', '.techteam/', '.techteam//x.md', '.techteam/./x.md', '.techteam/../CLAUDE.md',
      './.techteam/x.md', '/.techteam/x.md', '.techteam/a\\b.md', '.techteam/a\nb.md',
    ]) assert.equal(notesExempt(p, ctx({ listed })), false, p);
    assert.equal(notesExempt('.techteam/notes.md', ctx({ listed: ['src/a.ts'] })), false, 'not covered by a plan entry');
  });

  it('T2 / S3b / S2: Per settings, an untrusted run, or a non-regular file is never exempt', () => {
    const p = '.techteam/notes.md';
    assert.equal(notesExempt(p, ctx({ completeAuto: false })), false);
    assert.equal(notesExempt(p, ctx({ trusted: false })), false);
    assert.equal(notesExempt(p, ctx({ regularFile: false })), false);
  });

  it('S3b: notesExemptionOn is Complete auto, a trusted run, and a card written by an untainted author (an unknown author counts as tainted)', () => {
    const on = cfgOf('complete-auto');
    assert.equal(notesExemptionOn(on, {}, 'user'), true);
    assert.equal(notesExemptionOn(on, { untrusted: true }, 'user'), false);
    assert.equal(notesExemptionOn(on, {}, undefined), false);
    for (const a of TAINTED_ACTORS) assert.equal(notesExemptionOn(on, {}, a), false, a);
    assert.equal(notesExemptionOn(cfgOf('per-settings'), {}, 'user'), false);
  });

  it('exemptPaths: a person keeps the full exemption, every other approval gets only the per-path notes check', () => {
    const plan = { filesToChange: [{ path: '.github/workflows/ci.yml' }, { path: '.techteam/notes.md' }] };
    assert.deepEqual(exemptPaths({ approvedBy: 'human' }, plan, { active: () => true }), { paths: ['.github/workflows/ci.yml', '.techteam/notes.md'], notes: null });
    const auto = exemptPaths({ approvedBy: 'auto' }, plan, { active: () => true });
    assert.deepEqual(auto.paths, []);
    assert.deepEqual(auto.notes?.listed, ['.github/workflows/ci.yml', '.techteam/notes.md']);
    assert.deepEqual(exemptPaths({ approvedBy: 'human', approvedBulk: true }, plan, { active: () => true }).paths, [], 'a bulk approval (also the run-mode switch) is not a person\'s individual approval');
  });
});

// ───────────────────────────── item 1 on a real diff: symlinks, gitlinks, renames, the mode read at check time ─────────────────────────────
function notesRepo(files: Record<string, string> = {}) {
  const r = makeRepo({ files: { 'README.md': '# x\n', '.claude/settings.json': '{}\n', '.techteam/old.md': 'old\n', ...files } });
  return { r, base: r.head() };
}
const scope = (listed: string[], on = true) => ({ notes: { listed, active: () => on } });

describe('postBuildProblem with the notes exemption (real repository)', () => {
  it('a plan-listed regular .techteam file passes; the same change with the exemption inactive (Per settings at check time) is a scope problem', async () => {
    const { r, base } = notesRepo();
    r.write('.techteam/project/notes.md', 'n\n');
    r.commit('notes');
    assert.equal(await postBuildProblem(r.dir, base, [], [], base, scope(['.techteam/project/notes.md'])), null);
    const off = await postBuildProblem(r.dir, base, [], [], base, scope(['.techteam/project/notes.md'], false));
    assert.equal(off?.kind, 'scope');
    assert.deepEqual(off?.paths, ['.techteam/project/notes.md']);
    assert.match(off!.text, /protected files even though the plan listed them: \.techteam\/project\/notes\.md/);
    assert.equal(classifyCause(off!.text), 'scope', 'm1: the new wording still maps to the scope cause');
  });

  it('S2 / R3: a symlink under .techteam/ (added, or a deleted one) and a gitlink are not exempt', async () => {
    const { r, base } = notesRepo();
    symlinkSync('../.claude/settings.json', join(r.dir, '.techteam/link.md'));
    r.commit('link');
    const p = await postBuildProblem(r.dir, base, [], [], base, scope(['.techteam']));
    assert.deepEqual(p?.paths, ['.techteam/link.md'], 'a symlink is not a regular file');
    const { r: r2 } = notesRepo();
    symlinkSync('x', join(r2.dir, '.techteam/l2.md'));
    const withLink = r2.commit('a link in the base');
    sg(r2.dir, ['rm', '-q', '.techteam/l2.md']);
    sg(r2.dir, ['commit', '-q', '-m', 'delete it']);
    const del = await postBuildProblem(r2.dir, withLink, [], [], withLink, scope(['.techteam']));
    assert.deepEqual(del?.paths, ['.techteam/l2.md'], 'deleting a symlink is not exempt either (the base side is checked)');
    const { r: r3, base: b3 } = notesRepo();
    const subDir = join(r3.dir, '.techteam/sub');
    mkdirSync(subDir, { recursive: true });
    sg(subDir, ['init', '-q']);
    writeFileSync(join(subDir, 'x.md'), 'x\n');
    sg(subDir, ['add', '-A']);
    sg(subDir, ['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'sub']);
    sg(r3.dir, ['add', '.techteam/sub']);
    sg(r3.dir, ['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'gitlink']);
    assert.match(sgt(r3.dir, ['ls-tree', 'HEAD', '--', '.techteam/sub']), /^160000 commit/);
    const gl = await postBuildProblem(r3.dir, b3, [], [], b3, scope(['.techteam']));
    assert.ok(gl?.paths.includes('.techteam/sub'), JSON.stringify(gl));
  });

  it('S3: a rename from .claude/x into .techteam/ keeps the source AND the target as violations, even when the plan lists the target', async () => {
    const { r, base } = notesRepo();
    sg(r.dir, ['mv', '.claude/settings.json', '.techteam/s.json']);
    r.commit('rename');
    const p = await postBuildProblem(r.dir, base, [], [], base, scope(['.techteam/s.json']));
    assert.deepEqual(p?.paths.slice().sort(), ['.claude/settings.json', '.techteam/s.json']);
    // a rename inside the notes folder is fine
    const { r: r2, base: b2 } = notesRepo();
    sg(r2.dir, ['mv', '.techteam/old.md', '.techteam/new.md']);
    r2.commit('rename notes');
    assert.equal(await postBuildProblem(r2.dir, b2, [], [], b2, scope(['.techteam'])), null);
  });

  it('S3: a plan listing .techteam as a directory does not wave through .techteam/.claude/settings.json or .techteam/CLAUDE.md', async () => {
    const { r, base } = notesRepo();
    r.write('.techteam/.claude/settings.json', '{"x":1}\n');
    r.write('.techteam/CLAUDE.md', 'rules\n');
    r.write('.techteam/ok.md', 'ok\n');
    r.commit('mixed');
    const p = await postBuildProblem(r.dir, base, [], [], base, scope(['.techteam']));
    assert.deepEqual(p?.paths.slice().sort(), ['.techteam/.claude/settings.json', '.techteam/CLAUDE.md']);
  });

  it('S3 mutation: removing the "protected below .techteam" check, the case-sensitive root, the rename-source rule or the rename-target rule is seen', async () => {
    type Env = typeof import('../src/pipeline/envelope.ts');
    const real = await import('../src/pipeline/envelope.ts');
    // (a) nothing below .techteam/ may be protected on its own
    const a = await mutant<Env>('src/pipeline/envelope.ts', [['  if (W.isProtectedPath(rest)) return false;\n', '']]);
    assert.equal(real.notesExempt('.techteam/CLAUDE.md', ctx({ listed: ['.techteam'] })), false);
    assert.equal(a.notesExempt('.techteam/CLAUDE.md', ctx({ listed: ['.techteam'] })), true, 'the mutant exempts .techteam/CLAUDE.md: the T1 test fails');
    // (b) the root is matched case-sensitively
    const b = await mutant<Env>('src/pipeline/envelope.ts', [['!path.startsWith(NOTES_ROOT)', '!path.toLowerCase().startsWith(NOTES_ROOT)'], ['const rest = path.slice(NOTES_ROOT.length);', 'const rest = path.toLowerCase().slice(NOTES_ROOT.length);']]);
    assert.equal(real.notesExempt('.TechTeam/x.md', ctx({ listed: ['.TechTeam'] })), false);
    assert.equal(b.notesExempt('.TechTeam/x.md', ctx({ listed: ['.TechTeam'] })), true, 'the mutant exempts .TechTeam/x.md');
    // (c) a rename's SOURCE is still judged, (d) the target of a protected, non-exempt source is not exempt
    const renamed = async (mod: Env) => {
      const { r, base } = notesRepo();
      sg(r.dir, ['mv', '.claude/settings.json', '.techteam/s.json']);
      r.commit('rename');
      return mod.postBuildProblem(r.dir, base, [], [], base, scope(['.techteam/s.json']));
    };
    assert.deepEqual((await renamed(real))?.paths.slice().sort(), ['.claude/settings.json', '.techteam/s.json']);
    const c = await mutant<Env>('src/pipeline/envelope.ts', [['diff.files.flatMap((f) => [f.path, ...(f.from ? [f.from] : [])])', 'diff.files.flatMap((f) => [f.path])']]);
    assert.ok(!(await renamed(c))?.paths.includes('.claude/settings.json'), 'without the source rule the deleted .claude source is no longer a violation (never restored): the S3 test fails');
    const d = await mutant<Env>('src/pipeline/envelope.ts', [['exempt.get(f.from) !== true) exempt.set(f.path, false);', 'exempt.get(f.from) !== true) void 0;']]);
    assert.deepEqual((await renamed(d))?.paths, ['.claude/settings.json'], 'without the target rule the copy into .techteam stays: the S3 test fails');
  });
});

// ───────────────────────────── item 3: run limit ─────────────────────────────
describe('run_limit admission (T6, S9)', () => {
  it('past the card cap only an explicit run_limit with the runs extension unused is admitted; never inferred, never twice, never past RESOLVER_MAX_AGENT_RUNS', () => {
    const s = setup();
    const atCap = { ...s.run(), agentRuns: s.cfg.pipeline.maxAgentRunsPerIssue };
    assert.notEqual(admission(s.host, atCap, 'run_limit', 'verify'), null, 'a cause recognised from text gets no bypass');
    assert.equal(admission(s.host, atCap, 'run_limit', 'verify', { runLimitBypass: true }), null);
    assert.notEqual(admission(s.host, atCap, 'other', 'verify', { runLimitBypass: true }), null, 'only the run_limit cause');
    assert.notEqual(admission(s.host, { ...atCap, resolverExtended: { runs: L.EXTEND_RUNS_BY } }, 'run_limit', 'verify', { runLimitBypass: true }), null, 'refused once the extension is used');
    assert.notEqual(admission(s.host, { ...atCap, resolverRuns: L.RESOLVER_MAX_AGENT_RUNS }, 'run_limit', 'verify', { runLimitBypass: true }), null);
  });

  it('resolve: an explicit run_limit asks the host for the bounded call; text that merely says "limit of 10 agent runs" does not', async () => {
    const s = setup({ agentRuns: 10 }, { reply: act({ action: 'extend_budget', kind: 'runs' }) });
    const seen: unknown[] = [];
    const call = s.host.call;
    s.host.call = (k, p, o) => { seen.push(o); return call(k, p, o); };
    assert.equal((await resolve(s.host, KEY, { reason: 'This card has used its limit of 10 agent runs.', origin: 'verify' })).kind, 'skipped');
    assert.equal((await resolve(s.host, KEY, { reason: 'This card has used its limit of 10 agent runs.', origin: 'verify', cause: 'run_limit' })).kind, 'applied');
    assert.deepEqual(seen, [{ atRunLimit: true }]);
    assert.equal(s.run().resolverExtended?.runs, L.EXTEND_RUNS_BY);
    assert.equal(s.run().next, 'verify');
  });

  it('for run_limit only extend_budget{runs} and give_up are accepted', () => {
    const s = setup({ commitSha: 'c'.repeat(40) });
    const v = (j: Record<string, unknown>) => validateAction(act(j), { run: s.run(), cfg: s.cfg, allowed: new Set(['src/a.ts']), cause: 'run_limit' }).ok;
    assert.equal(v({ action: 'extend_budget', kind: 'runs' }), true);
    assert.equal(v({ action: 'give_up', reason: 'x' }), true);
    for (const j of [{ action: 'extend_budget', kind: 'loops' }, { action: 'retry_stage', origin: 'build' }, { action: 'wait', minutes: 5 }, { action: 'replan', feedback: 'x' }, { action: 'revert_paths', paths: ['src/a.ts'] }]) assert.equal(v(j), false, JSON.stringify(j));
  });
});

// ───────────────────────────── item 4: Ship holds ─────────────────────────────
describe('Ship-hold admission and the per-cause allow-list (T7, S4, S6, R3)', () => {
  const readyHeld = (kind: unknown) => setup({ status: 'ready', next: 'none', commitSha: 'c'.repeat(40), shipHold: { reason: 'Blocked by ENG-1: secret scan blocked the push: a.txt', at: 1, ...(kind === undefined ? {} : { kind: kind as 'scan_findings' }) } });

  it('admits ONLY a Ready, unpushed card whose code-set hold kind is scan_findings, from origin ship with the ship cause', () => {
    const ok = readyHeld('scan_findings');
    assert.equal(admission(ok.host, ok.run(), L.SHIP_SCAN_CAUSE, 'ship'), null);
    for (const kind of ['other', undefined, 'scan', 'SCAN_FINDINGS', 1]) {
      const s = readyHeld(kind);
      assert.notEqual(admission(s.host, s.run(), L.SHIP_SCAN_CAUSE, 'ship'), null, String(kind));
    }
    assert.notEqual(admission(ok.host, { ...ok.run(), pushedAt: 1 }, L.SHIP_SCAN_CAUSE, 'ship'), null);
    assert.notEqual(admission(ok.host, { ...ok.run(), status: 'needs_human' }, L.SHIP_SCAN_CAUSE, 'ship'), null);
    assert.notEqual(admission(ok.host, ok.run(), 'secret_scan', 'ship'), null, 'origin ship needs the ship cause');
    assert.notEqual(admission(ok.host, ok.run(), L.SHIP_SCAN_CAUSE, 'verify'), null, 'the ship cause needs origin ship');
    assert.notEqual(admission(ok.host, ok.run(), 'other', 'build'), null, 'a Ready card is still refused for every other stop');
    const per = setup({ status: 'ready', next: 'none', commitSha: 'c'.repeat(40), shipHold: { reason: 'x', at: 1, kind: 'scan_findings' } }, { cfg: cfgOf('per-settings') });
    assert.notEqual(admission(per.host, per.run(), L.SHIP_SCAN_CAUSE, 'ship'), null, 'Per settings never resolves');
  });

  it('S6: for the ship cause only exclude_from_push, retry_stage{ship} and give_up; every other action is refused in code', () => {
    const s = readyHeld('scan_findings');
    const v = (j: Record<string, unknown>) => validateAction(act(j), { run: s.run(), cfg: s.cfg, allowed: new Set(['test/a.test.mjs']), cause: L.SHIP_SCAN_CAUSE }).ok;
    assert.equal(v({ action: 'exclude_from_push', paths: ['test/a.test.mjs'] }), true);
    assert.equal(v({ action: 'retry_stage', origin: 'ship' }), true);
    assert.equal(v({ action: 'give_up', reason: 'x' }), true, 'R3: give_up is always allowed');
    for (const j of [
      { action: 'retry_stage', origin: 'verify' }, { action: 'retry_stage', origin: 'build' }, { action: 'replan', feedback: 'x' },
      { action: 'rebuild', bugs: [{ title: 't', detail: 'd' }] }, { action: 'revert_paths', paths: ['test/a.test.mjs'] }, { action: 'extend_budget', kind: 'runs' },
      { action: 'extend_budget', kind: 'loops' }, { action: 'switch_route', role: 'implementation', provider: 'cursor' }, { action: 'wait', minutes: 5 },
      { action: 'accept_baseline' }, { action: 'rewrite_to_placeholder', paths: ['test/a.test.mjs'] },
    ]) assert.equal(v(j), false, JSON.stringify(j));
    for (const cause of Object.keys(L.CAUSE_ACTIONS)) assert.ok(L.CAUSE_ACTIONS[cause]!.includes('give_up'), `R3: give_up under ${cause}`);
  });

  it('S6b: the hold is re-checked inside the write that applies the action; a hold refreshed meanwhile means nothing is applied', async () => {
    const s = readyHeld('scan_findings');
    s.state.reply = () => {
      s.store.update(KEY, (r) => void (r.shipHold = { reason: 'a new attempt', at: 2, kind: 'scan_findings' }));
      return { kind: 'ok', json: act({ action: 'retry_stage', origin: 'ship' }) };
    };
    const out = await resolve(s.host, KEY, { reason: 'held', origin: 'ship', cause: L.SHIP_SCAN_CAUSE });
    assert.equal(out.kind, 'declined');
    assert.equal(s.run().status, 'ready');
    assert.equal(s.run().next, 'none');
    assert.deepEqual(s.run().shipHold, { reason: 'a new attempt', at: 2, kind: 'scan_findings' });
    assert.equal(s.run().resolverActive, undefined);
  });

  it('C1 / C2: retry_stage{ship} queues the Ready card for Verify (then Ship); nothing ever stores next = ship', async () => {
    const s = readyHeld('scan_findings');
    s.state.reply = { kind: 'ok', json: act({ action: 'retry_stage', origin: 'ship' }) };
    assert.equal((await resolve(s.host, KEY, { reason: 'held', origin: 'ship', cause: L.SHIP_SCAN_CAUSE })).kind, 'applied');
    assert.deepEqual([s.run().status, s.run().next, s.run().shipHold], ['queued', 'verify', undefined]);
    const src = readFileSync(join(ROOT, 'src/pipeline/resolver.ts'), 'utf8') + readFileSync(join(ROOT, 'src/pipeline/stages.ts'), 'utf8') + readFileSync(join(ROOT, 'src/pipeline/engine.ts'), 'utf8');
    assert.doesNotMatch(src, /\.next\s*=\s*'ship'/, 'C2: no code path stores next = ship');
  });

  it('S4 mutation: admitting any hold kind but scan_findings is seen by the admission test', async () => {
    type R = typeof import('../src/pipeline/resolver.ts');
    const m = await mutant<R>('src/pipeline/resolver.ts', [["if (run.shipHold?.kind !== 'scan_findings') return", 'if (false) return']]);
    const s = readyHeld('other');
    assert.notEqual(admission(s.host, s.run(), L.SHIP_SCAN_CAUSE, 'ship'), null);
    assert.equal(m.admission(s.host, s.run(), L.SHIP_SCAN_CAUSE, 'ship'), null, 'the mutant admits an `other` hold: the admission test fails');
  });
});

// ───────────────────────────── item 4: the hold kind is set by ship.ts in code ─────────────────────────────
function shipWorld() {
  const r = makeRepo({ withRemote: true });
  sg(r.dir, ['config', 'user.name', 'Ada Lovelace']);
  sg(r.dir, ['config', 'user.email', 'ada@example.test']);
  sg(r.dir, ['checkout', '-q', '-b', 'work/ship']);
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Ada Lovelace', GIT_AUTHOR_EMAIL: 'ada@example.test', GIT_COMMITTER_NAME: 'Ada Lovelace', GIT_COMMITTER_EMAIL: 'ada@example.test' };
  mkdirSync(join(r.dir, 'test'), { recursive: true });
  writeFileSync(join(r.dir, 'test/a.test.mjs'), 'export const x = 1;\n');
  execFileSync('git', ['add', '-A'], { cwd: r.dir, env });
  execFileSync('git', ['commit', '-q', '-m', 'KEE-1: add'], { cwd: r.dir, env });
  const sha = sgt(r.dir, ['rev-parse', 'HEAD']);
  return { r, sha, base: { repoRoot: r.dir, remote: 'origin', key: 'KEE-1', recordedShas: [sha], owners: { [sha]: 'KEE-1' } } };
}

describe('ship.ts hold kinds (S4: set in code, default other)', () => {
  type Ship = typeof import('../src/git/ship.ts');
  const kindOf = async (mod: Ship, over: Record<string, unknown>) => {
    const w = shipWorld();
    const res = await mod.prepareShip({ ...w.base, ...over } as Parameters<Ship['prepareShip']>[0]);
    assert.equal(res.ok, false, 'held');
    return res.ok ? null : res.hold.kind;
  };
  const findings: ScanFn = async () => ({ ok: false, reason: 'secret scan blocked the push: test/a.test.mjs (credential-shaped value)', commits: [], files: ['test/a.test.mjs'] });
  const noFiles: ScanFn = async () => ({ ok: false, reason: 'secret scan could not complete (x); nothing is treated as safe', commits: [], files: [] });
  const throws: ScanFn = async () => { throw new Error('boom'); };

  it('only a scan that RAN and named files is scan_findings; a scan that could not complete or failed to run, and every other hold, is other', async () => {
    const ship = await import('../src/git/ship.ts');
    assert.equal(await kindOf(ship, { scan: findings }), 'scan_findings');
    assert.equal(await kindOf(ship, { scan: noFiles }), 'other');
    assert.equal(await kindOf(ship, { scan: throws }), 'other');
    assert.equal(await kindOf(ship, { remote: 'nope', scan: findings }), 'other', 'no such remote');
    assert.equal(await kindOf(ship, { recordedShas: [], scan: findings }), 'other', 'a commit Conductor did not make');
    assert.equal(await kindOf(ship, { remote: 'https://example.com/x.git', scan: findings }), 'other', 'a URL as the remote');
  });

  it('S4 mutation: marking every scan failure as scan_findings is seen by the hold-kind test', async () => {
    const m = await mutant<Ship>('src/git/ship.ts', [["scanned.files.length > 0 ? 'scan_findings' : 'other'", "'scan_findings'"]]);
    assert.equal(await kindOf(m, { scan: noFiles }), 'scan_findings', 'the mutant admits a scan that could not complete: the test above fails');
    const m2 = await mutant<Ship>('src/git/ship.ts', [["const hold = (reason: string, kind: HoldKind = 'other')", "const hold = (reason: string, kind: HoldKind = 'scan_findings')"]]);
    assert.equal(await kindOf(m2, { remote: 'nope', scan: findings }), 'scan_findings', 'the mutant makes every other hold admissible: the test above fails');
  });
});

// ───────────────────────────── item 9: labels ─────────────────────────────
describe('cause labels (T10, M4, S13)', () => {
  it('the commit guard\'s fixed large-file wording is large_file; the staged-diff refusal and a secret whose path says "too large" stay secret_scan', () => {
    assert.equal(classifyCause('Conductor refused to commit: file too large: assets/big.bin (12.0 MB > 5.0 MB). Nothing was committed.'), 'large_file');
    assert.equal(classifyCause('Conductor refused to commit: file too large: a.bin (6.0 MB > 5.0 MB)\nfile too large: b.bin (7.0 MB > 5.0 MB). Nothing was committed.'), 'large_file');
    assert.equal(classifyCause('Conductor refused to commit: staged diff too large to scan for secrets. Nothing was committed.'), 'secret_scan');
    assert.equal(classifyCause('Conductor refused to commit: secret-looking content in added lines: file too large: x (1.0 KB > 0.5 KB). Nothing was committed.'), 'secret_scan');
    assert.equal(classifyCause('Conductor refused to commit: secret-like file name: .env\nfile too large: a.bin (6.0 MB > 5.0 MB). Nothing was committed.'), 'secret_scan');
    assert.equal(classifyCause('Conductor refused to commit: secret-looking content in added lines: src/too large.md. Nothing was committed.'), 'secret_scan');
  });

  it('"No signed-in account" is the sign-in label (agent_start); a label change only', () => {
    assert.equal(classifyCause('No signed-in account is available for implementation.'), 'agent_start');
    assert.ok(!L.NON_RESOLVABLE_CAUSES.includes('agent_start'));
    assert.ok(!Object.hasOwn(L.CAUSE_ACTIONS, 'agent_start') && !Object.hasOwn(L.CAUSE_ACTIONS, 'large_file'), 'no new action becomes reachable');
  });
});
