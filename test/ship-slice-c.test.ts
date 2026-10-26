// Slice C (no-human-stops plan Rev 2 items 14–16; Reviewer C1, C2, C4, R5; Security N9, N12, N13, R1, B-3): real temp repos and a BARE
// temp remote only. Nothing here can reach a real remote. SHIP_IMPL lets the mutation runner point these tests at a broken copy of ship.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isolateGitHome, makeRepo, sg, sgt, sgTry } from './helpers/tmp-repo.ts';
import { FALLBACK_IDENTITY, checkPerson, isAgentIdentity } from '../src/git/push-ticket.ts';
import { scanPushRange, scanTextHit, TOO_LARGE_TO_SCAN } from '../src/git/branchscan.ts';
import { shipExcludeEdits } from '../src/pipeline/strip.ts';
import type { FixtureRewriteFn, ScanFn } from '../src/git/ship.ts';

isolateGitHome();
const ship = (await import(process.env.SHIP_IMPL ?? '../src/git/ship.ts')) as typeof import('../src/git/ship.ts');

const TARGET = 'work/ship';
const ADA = { name: 'Ada Lovelace', email: 'ada@example.test' };
const AGENT = { name: 'Conductor', email: 'conductor@localhost' };
// built from pieces so no scanner reading this file sees a token-shaped literal
const TOKEN = 'ghp_' + 'Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8';
let tick = 0;

function commitAs(dir: string, who: { name: string; email: string }, msg: string, file: string, content: string): string {
  execFileSync('sh', ['-c', `mkdir -p "$(dirname "${file}")" && printf %s "$CONTENT" > "${file}"`], { cwd: dir, env: { ...process.env, CONTENT: content } });
  const d = `2026-01-02T03:${String(Math.floor(tick / 60) % 60).padStart(2, '0')}:${String(tick++ % 60).padStart(2, '0')}+00:00`;
  const env = { ...process.env, GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email, GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d, GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['add', '-A'], { cwd: dir, env });
  execFileSync('git', ['commit', '-q', '-m', msg], { cwd: dir, env });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env, encoding: 'utf8' }).trim();
}

const okScan: ScanFn = async () => ({ ok: true });
function repo() {
  const r = makeRepo({ withRemote: true });
  sg(r.dir, ['config', 'user.name', ADA.name]);
  sg(r.dir, ['config', 'user.email', ADA.email]);
  sg(r.dir, ['checkout', '-q', '-b', TARGET]);
  return { dir: r.dir, remote: r.remote! };
}
/** True when the bare remote has this object at all (in any pushed ref's history). */
const remoteHas = (remote: string, sha: string): boolean => sgTry(remote, ['cat-file', '-e', `${sha}^{commit}`]).code === 0;
const remoteLog = (remote: string, ref: string): string[] => sgt(remote, ['log', '--format=%an <%ae>|%cn <%ce>|%s', `refs/heads/main..refs/heads/${ref}`]).split('\n').filter(Boolean);
const reason = (x: { ok: boolean; hold?: { reason: string } }): string => (x.ok ? '' : x.hold!.reason);
const remoteBranches = (remote: string): string[] => sgt(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']).split('\n').filter(Boolean).sort();

// ───────────────────────────── 1. fallback identity (D4; C1, N12, R1) ─────────────────────────────
describe('Slice C: the fallback identity is exact and only the signer', () => {
  it('checkPerson accepts the exact pair ONLY on the fallback path; near-miss pairs are refused on every path', () => {
    assert.equal(checkPerson(FALLBACK_IDENTITY.name, FALLBACK_IDENTITY.email, null, { fallback: true }).ok, true);
    assert.equal(checkPerson(FALLBACK_IDENTITY.name, FALLBACK_IDENTITY.email, null).ok, false, 'not on the snapshot path');
    for (const [n, e] of [['TechTeamConductor2', 'support@bargainn.io'], ['techteamconductor', 'support@bargainn.io'], ['TECHTEAMCONDUCTOR', 'support@bargainn.io'], ['TechTeamConductor', 'support@bargainn.com'], ['TechTeamConductor', 'Support@bargainn.io'], ['Claude', 'support@bargainn.io'], ['TechTeam Conductor', 'support@bargainn.io']]) {
      assert.equal(checkPerson(n!, e!, null, { fallback: true }).ok, false, `${n} <${e}>`);
    }
  });
  it('isAgentIdentity: the exact pair is not an agent only when the signer is the fallback; with the person signing it is still an agent', () => {
    assert.equal(isAgentIdentity(FALLBACK_IDENTITY.name, FALLBACK_IDENTITY.email), true);
    assert.equal(isAgentIdentity(FALLBACK_IDENTITY.name, FALLBACK_IDENTITY.email, null, ADA), true);
    assert.equal(isAgentIdentity(FALLBACK_IDENTITY.name, FALLBACK_IDENTITY.email, null, FALLBACK_IDENTITY), false);
    for (const [n, e] of [['TechTeamConductor2', 'support@bargainn.io'], ['techteamconductor', 'support@bargainn.io'], ['TechTeamConductor', 'other@bargainn.io'], ['Claude', 'support@bargainn.io']]) {
      assert.equal(isAgentIdentity(n!, e!, null, FALLBACK_IDENTITY), true, `${n} <${e}>`);
    }
  });
  it('a push signed as the fallback carries it as author and committer; without the engine\'s fallback flag it holds', async () => {
    const w = repo();
    const c = commitAs(w.dir, AGENT, 'KEE-1: add f', 'src/f.js', 'export const f = 1;\n');
    const base = { repoRoot: w.dir, remote: 'origin', key: 'KEE-1', recordedShas: [c], owners: { [c]: 'KEE-1' }, scan: okScan, identity: { ...FALLBACK_IDENTITY } };
    const refused = await ship.ship(base);
    assert.equal(refused.ok, false);
    assert.match(reason(refused), /looks like an agent/);
    const res = await ship.ship({ ...base, fallbackIdentity: true });
    assert.equal(res.ok, true, reason(res));
    if (!res.ok) return;
    assert.equal(res.prepared.signedAsFallback, true);
    assert.deepEqual(remoteLog(w.remote, TARGET), ['TechTeamConductor <support@bargainn.io>|TechTeamConductor <support@bargainn.io>|KEE-1: add f']);
    assert.equal(sgTry(w.dir, ['config', '--get', 'user.name']).stdout.trim(), ADA.name, 'never written to git config');
  });
  it('R1: with the person signing, a commit authored as TechTeamConductor is rewritten to the person', async () => {
    const w = repo();
    const c = commitAs(w.dir, FALLBACK_IDENTITY, 'KEE-1: add f', 'src/f.js', 'export const f = 1;\n');
    const res = await ship.ship({ repoRoot: w.dir, remote: 'origin', key: 'KEE-1', recordedShas: [c], owners: { [c]: 'KEE-1' }, scan: okScan, identity: ADA });
    assert.equal(res.ok, true, reason(res));
    assert.deepEqual(remoteLog(w.remote, TARGET), [`${ADA.name} <${ADA.email}>|${ADA.name} <${ADA.email}>|KEE-1: add f`]);
    assert.equal(remoteHas(w.remote, c), false);
  });
});

// ───────────────────────────── 2. B-3: identity fields flagged by the scan ─────────────────────────────
describe('Slice C (B-3): a secret in the author or committer of recorded commits is re-authored to the signer', () => {
  const flaggedEdits: FixtureRewriteFn = async (ctx) => {
    const out: Record<string, Record<string, string | null>> = {};
    for (const s of ctx.commits) out[sgt(ctx.repoRoot, ['rev-parse', s])] = {};
    return out;
  };
  it('only the flagged commit is re-authored (to the person), the copy goes to conductor/, and the rescan passes', async () => {
    const w = repo();
    const BOB = { name: 'Bob Builder', email: 'bob@example.test' };
    const clean = commitAs(w.dir, BOB, 'KEE-1: first', 'src/a.js', 'export const a = 1;\n');
    const dirty = commitAs(w.dir, { name: `Dev ${TOKEN}`, email: 'dev@example.test' }, 'KEE-1: second', 'src/b.js', 'export const b = 2;\n');
    const res = await ship.ship({
      repoRoot: w.dir, remote: 'origin', key: 'KEE-1', recordedShas: [clean, dirty], owners: { [clean]: 'KEE-1', [dirty]: 'KEE-1' }, identity: ADA,
      scan: scanPushRange, envEntries: [], forceFallback: true, fixtureRewrite: flaggedEdits, identityHit: (t) => scanTextHit(t, []),
    });
    assert.equal(res.ok, true, reason(res));
    if (!res.ok) return;
    assert.equal(res.prepared.target, 'conductor/work-ship');
    assert.deepEqual(res.prepared.reauthored, [dirty.slice(0, 8)]);
    assert.deepEqual(remoteLog(w.remote, 'conductor/work-ship'), [`${ADA.name} <${ADA.email}>|${ADA.name} <${ADA.email}>|KEE-1: second`, `${BOB.name} <${BOB.email}>|${BOB.name} <${BOB.email}>|KEE-1: first`]);
    assert.equal(remoteHas(w.remote, clean), true, 'the clean commit is pushed as it was');
    assert.equal(remoteHas(w.remote, dirty), false);
    assert.doesNotMatch(sgt(w.remote, ['log', '--format=%an %ae %cn %ce %B', 'refs/heads/conductor/work-ship']), /ghp_/);
  });
  it('a value only in the message of a flagged commit replaces the message and never re-authors it (the author is kept)', async () => {
    const w = repo();
    const BOB = { name: 'Bob Builder', email: 'bob@example.test' };
    const c = commitAs(w.dir, BOB, `KEE-1: uses ${TOKEN}`, 'src/b.js', 'export const b = 2;\n');
    const res = await ship.ship({
      repoRoot: w.dir, remote: 'origin', key: 'KEE-1', recordedShas: [c], owners: { [c]: 'KEE-1' }, identity: ADA, scan: scanPushRange, envEntries: [], forceFallback: true,
      fixtureRewrite: flaggedEdits, identityHit: (t) => scanTextHit(t, []), messageFor: (_s, m) => (scanTextHit(m, []) ? 'KEE-1: message replaced' : null),
    });
    assert.equal(res.ok, true, reason(res));
    if (!res.ok) return;
    assert.deepEqual(res.prepared.reauthored ?? [], []);
    assert.deepEqual(remoteLog(w.remote, 'conductor/work-ship'), [`${BOB.name} <${BOB.email}>|${BOB.name} <${BOB.email}>|KEE-1: message replaced`]);
  });
  it('a signer that itself hits the scan signs as the fallback (accepted because it is the signer)', async () => {
    const w = repo();
    const dirty = commitAs(w.dir, { name: `Dev ${TOKEN}`, email: 'dev@example.test' }, 'KEE-1: change', 'src/b.js', 'export const b = 2;\n');
    const hit = (t: string): boolean => scanTextHit(t, []) || t.includes(ADA.email);
    const res = await ship.ship({ repoRoot: w.dir, remote: 'origin', key: 'KEE-1', recordedShas: [dirty], owners: { [dirty]: 'KEE-1' }, identity: ADA, scan: scanPushRange, envEntries: [], forceFallback: true, fixtureRewrite: flaggedEdits, identityHit: hit });
    assert.equal(res.ok, true, reason(res));
    if (!res.ok) return;
    assert.equal(res.prepared.signedAsFallback, true);
    assert.deepEqual(remoteLog(w.remote, 'conductor/work-ship'), ['TechTeamConductor <support@bargainn.io>|TechTeamConductor <support@bargainn.io>|KEE-1: change']);
  });
});

// ───────────────────────────── 3. suffix names (C2, N13) ─────────────────────────────
describe('Slice C (C2): conductor/<name>, then -2 … -5', () => {
  /** A diverged commit on the remote under `name` (never an ancestor of anything local). */
  function divergedOn(w: { dir: string; remote: string }, name: string): void {
    const other = makeRepo({ withRemote: false });
    sg(other.dir, ['remote', 'add', 'origin', w.remote]);
    sg(other.dir, ['commit', '-q', '--allow-empty', '-m', `someone else ${name}`]);
    sg(other.dir, ['push', '-q', 'origin', `HEAD:refs/heads/${name}`]);
  }
  it('a diverged name is skipped; the saved name is reused after a crash between persist and push; a commit never goes to two names', async () => {
    const w = repo();
    const c = commitAs(w.dir, ADA, 'KEE-1: add f', 'src/f.js', 'export const f = 1;\n');
    divergedOn(w, 'conductor/work-ship');
    const base = { repoRoot: w.dir, remote: 'origin', key: 'KEE-1', recordedShas: [c], owners: { [c]: 'KEE-1' }, scan: okScan, identity: ADA, forceFallback: true };
    // crash: prepare persisted the target, the push never happened
    const p1 = await ship.prepareShip(base);
    assert.equal(p1.ok, true, reason(p1));
    if (!p1.ok) return;
    assert.equal(p1.prepared.target, 'conductor/work-ship-2');
    const saved = p1.prepared.target;
    // meanwhile the first name is deleted on the remote (free again): the retry keeps the saved name, never a second one
    sg(w.remote, ['update-ref', '-d', 'refs/heads/conductor/work-ship']);
    const r2 = await ship.ship({ ...base, savedTarget: saved });
    assert.equal(r2.ok, true, reason(r2));
    if (!r2.ok) return;
    assert.equal(r2.prepared.target, saved);
    // a third run (a crash after the push) is a no-op on the SAME name, even when the saved name is not passed
    const r3 = await ship.ship({ ...base, savedTarget: 'conductor/work-ship-4' });
    assert.equal(r3.ok, true, reason(r3));
    if (!r3.ok) return;
    assert.equal(r3.prepared.target, saved);
    assert.equal(r3.prepared.alreadyPublished, true);
    const holding = remoteBranches(w.remote).filter((b) => sgTry(w.remote, ['merge-base', '--is-ancestor', c, `refs/heads/${b}`]).code === 0);
    assert.deepEqual(holding, [saved], 'one name only');
  });
  it('all five names diverged: it holds and says it tries again (never a force)', async () => {
    const w = repo();
    const c = commitAs(w.dir, ADA, 'KEE-1: add f', 'src/f.js', 'export const f = 1;\n');
    for (const n of ship.fallbackCandidates(TARGET, 'KEE-1')) divergedOn(w, n);
    assert.equal(ship.fallbackCandidates(TARGET, 'KEE-1').length, 5);
    const res = await ship.ship({ repoRoot: w.dir, remote: 'origin', key: 'KEE-1', recordedShas: [c], owners: { [c]: 'KEE-1' }, scan: okScan, identity: ADA, forceFallback: true });
    assert.equal(res.ok, false);
    assert.match(reason(res), /none of them is a fast-forward.*tries again later/);
    assert.equal(remoteHas(w.remote, c), false);
  });
});

// ───────────────────────────── 4. replay of this card's own commits (C4, N9, N13) ─────────────────────────────
describe('Slice C (C4, N13, N9): the replay pushes only this card\'s own recorded commits', () => {
  it('a commit of the person\'s and a canceled card\'s commit below are left out; the own commit is replayed onto the live base and goes to conductor/', async () => {
    const w = repo();
    const person = commitAs(w.dir, { name: `Ada ${TOKEN}`, email: ADA.email }, 'my own work', 'notes.txt', 'mine\n');
    const canceled = commitAs(w.dir, AGENT, 'KEE-2: canceled work', 'src/x.js', 'export const x = 1;\n');
    const own = commitAs(w.dir, AGENT, 'KEE-1: add f', 'src/f.js', 'export const f = 1;\n');
    const base = {
      repoRoot: w.dir, remote: 'origin', key: 'KEE-1', scan: okScan, identity: ADA,
      recordedShas: [own], owners: { [own]: 'KEE-1', [canceled]: 'KEE-2' }, deadOwners: ['KEE-2'],
    };
    // the manual path (no `own`): today's hold, nothing pushed
    const manual = await ship.ship(base);
    assert.equal(manual.ok, false);
    assert.match(reason(manual), /not one Conductor made/);
    const res = await ship.ship({ ...base, own: [own] });
    assert.equal(res.ok, true, reason(res));
    if (!res.ok) return;
    assert.equal(res.prepared.target, 'conductor/work-ship');
    assert.deepEqual(res.prepared.range.length, 1);
    assert.equal(res.prepared.leftOut!.length, 2);
    assert.equal(remoteHas(w.remote, person), false, 'the person\'s commit never leaves');
    assert.equal(remoteHas(w.remote, canceled), false, 'the canceled card\'s commit never leaves');
    assert.deepEqual(remoteLog(w.remote, 'conductor/work-ship'), [`${ADA.name} <${ADA.email}>|${ADA.name} <${ADA.email}>|KEE-1: add f`]);
    assert.equal(sgt(w.remote, ['rev-parse', 'refs/heads/conductor/work-ship^']), sgt(w.remote, ['rev-parse', 'refs/heads/main']), 'replayed onto the live remote base');
    assert.equal(sgt(w.remote, ['show', 'refs/heads/conductor/work-ship:src/f.js']), 'export const f = 1;');
    assert.equal(sgTry(w.remote, ['cat-file', '-e', 'refs/heads/conductor/work-ship:src/x.js']).code, 128, 'no canceled change in the pushed tree');
    assert.equal(sgt(w.dir, ['rev-parse', 'HEAD']), own, 'the checkout is untouched');
  });
  it('membership is recorded AND this card\'s own list AND the subject key: another card\'s key, or a recorded commit not on the own list, is never replayed', async () => {
    const w = repo();
    const person = commitAs(w.dir, ADA, 'my own work', 'notes.txt', 'mine\n');
    const other = commitAs(w.dir, AGENT, 'KEE-9: another card', 'src/o.js', 'export const o = 9;\n');
    const stray = commitAs(w.dir, AGENT, 'KEE-1: recorded by another run', 'src/s.js', 'export const s = 1;\n');
    const own = commitAs(w.dir, AGENT, 'KEE-1: add f', 'src/f.js', 'export const f = 1;\n');
    const res = await ship.ship({ repoRoot: w.dir, remote: 'origin', key: 'KEE-1', scan: okScan, identity: ADA, recordedShas: [other, stray, own], owners: { [own]: 'KEE-1', [other]: 'KEE-1', [stray]: 'KEE-1' }, own: [other, own] });
    assert.equal(res.ok, true, reason(res));
    assert.equal(remoteHas(w.remote, person), false);
    assert.equal(sgTry(w.remote, ['cat-file', '-e', 'refs/heads/conductor/work-ship:src/o.js']).code, 128, 'another card\'s change never leaves');
    assert.equal(sgTry(w.remote, ['cat-file', '-e', 'refs/heads/conductor/work-ship:src/s.js']).code, 128, 'a commit not on this card\'s own list never leaves');
    assert.equal(sgt(w.remote, ['show', 'refs/heads/conductor/work-ship:src/f.js']), 'export const f = 1;');
  });
  it('a card that is still working is waited for (H6b), never replayed around', async () => {
    const w = repo();
    const working = commitAs(w.dir, AGENT, 'KEE-2: still working', 'src/x.js', 'export const x = 1;\n');
    const own = commitAs(w.dir, AGENT, 'KEE-1: add f', 'src/f.js', 'export const f = 1;\n');
    const res = await ship.ship({ repoRoot: w.dir, remote: 'origin', key: 'KEE-1', scan: okScan, identity: ADA, recordedShas: [own], owners: { [own]: 'KEE-1', [working]: 'KEE-2' }, own: [own] });
    assert.equal(res.ok, false);
    assert.match(reason(res), /Blocked by KEE-2/);
    assert.equal(remoteBranches(w.remote).join(','), 'main');
  });
  it('a conflict with the remote base drops nothing and pushes nothing; it says it tries again when the remote moves', async () => {
    const w = repo();
    const person = commitAs(w.dir, ADA, 'my own work', 'src/f.js', 'person\n');
    const own = commitAs(w.dir, AGENT, 'KEE-1: edit f', 'src/f.js', 'card\n');
    const res = await ship.ship({ repoRoot: w.dir, remote: 'origin', key: 'KEE-1', scan: okScan, identity: ADA, recordedShas: [own], owners: { [own]: 'KEE-1' }, own: [own] });
    assert.equal(res.ok, false);
    assert.match(reason(res), /without a conflict.*Nothing was dropped.*tries again when the remote branch moves/);
    assert.equal(remoteBranches(w.remote).join(','), 'main');
    assert.equal(remoteHas(w.remote, person), false);
  });
});

// ───────────────────────────── 5. squash per card (H7; C4, N13) ─────────────────────────────
describe('Slice C (H7): more than 500 recorded commits are squashed per card, each keeping its key', () => {
  it('two cards, 502 commits: two pushed commits with their own keys, the signer, and the final tree', async () => {
    const w = repo();
    const shas: string[] = [];
    const owners: Record<string, string> = {};
    // plumbing commits (fast): 301 for KEE-1, then 201 for KEE-2
    let parent = sgt(w.dir, ['rev-parse', 'HEAD']);
    const tree0 = sgt(w.dir, ['rev-parse', 'HEAD^{tree}']);
    for (let i = 0; i < 502; i++) {
      const k = i < 301 ? 'KEE-1' : 'KEE-2';
      const blob = sgt(w.dir, ['hash-object', '-w', '--stdin'], `n = ${i}\n`);
      const idx = sgt(w.dir, ['mktree'], `100644 blob ${blob}\tcount-${k}.txt\n`);
      // keep the base tree's files: graft the new file next to them
      const tree = sgt(w.dir, ['mktree'], sg(w.dir, ['ls-tree', tree0]).replace(/\n$/, '') + `\n040000 tree ${idx}\tcount-${k}\n`);
      parent = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', `${k}: step ${i}`], { cwd: w.dir, env: { ...process.env, GIT_AUTHOR_NAME: AGENT.name, GIT_AUTHOR_EMAIL: AGENT.email, GIT_COMMITTER_NAME: AGENT.name, GIT_COMMITTER_EMAIL: AGENT.email, GIT_AUTHOR_DATE: '2026-01-02T03:04:05+00:00', GIT_COMMITTER_DATE: '2026-01-02T03:04:05+00:00' }, encoding: 'utf8' }).trim();
      shas.push(parent);
      owners[parent] = k;
    }
    sg(w.dir, ['reset', '-q', '--hard', parent]);
    const base = { repoRoot: w.dir, remote: 'origin', key: 'KEE-2', scan: okScan, identity: ADA, recordedShas: shas, owners };
    const held = await ship.ship(base);
    assert.equal(held.ok, false, 'without the engine\'s squash flag it holds as before');
    assert.match(reason(held), /More than 500 commits/);
    const res = await ship.ship({ ...base, squash: true });
    assert.equal(res.ok, true, reason(res));
    if (!res.ok) return;
    assert.equal(res.prepared.squashed, 502);
    const log = remoteLog(w.remote, TARGET);
    assert.equal(log.length, 2);
    assert.match(log[0]!, new RegExp(`^${ADA.name} <${ADA.email}>\\|${ADA.name} <${ADA.email}>\\|KEE-2: step 301 \\(201 commits squashed by Conductor\\)$`));
    assert.match(log[1]!, /\|KEE-1: step 0 \(301 commits squashed by Conductor\)$/);
    assert.equal(sgt(w.remote, ['rev-parse', `refs/heads/${TARGET}^{tree}`]), sgt(w.dir, ['rev-parse', 'HEAD^{tree}']), 'the final tree is unchanged');
    assert.equal(sgt(w.remote, ['rev-parse', `refs/heads/${TARGET}~1^{tree}`]), sgt(w.dir, ['rev-parse', `${shas[300]}^{tree}`]), 'each card keeps its own tree');
  });
});

// ───────────────────────────── 6. H8: a change too large to scan (Reviewer R5) ─────────────────────────────
describe('Slice C (Reviewer R5): scan output past its limit inside one commit', () => {
  it('the commit is scanned file by file; a file whose change alone is past the limit is named, and the exclusion leaves it out', async () => {
    const w = repo();
    const before = commitAs(w.dir, ADA, 'KEE-1: base', 'data/big.txt', 'small\n');
    const c = commitAs(w.dir, AGENT, 'KEE-1: change', 'src/a.js', `${'// a\n'.repeat(60)}`);
    // the same commit also grows data/big.txt past the limit on its own
    execFileSync('sh', ['-c', `printf '%s' "$C" > data/big.txt && git add -A && git commit -q --amend --no-edit`], { cwd: w.dir, env: { ...process.env, C: 'x'.repeat(3000) + '\n', GIT_AUTHOR_NAME: AGENT.name, GIT_AUTHOR_EMAIL: AGENT.email, GIT_COMMITTER_NAME: AGENT.name, GIT_COMMITTER_EMAIL: AGENT.email } });
    const amended = sgt(w.dir, ['rev-parse', 'HEAD']);
    assert.notEqual(amended, c);
    const whole = await scanPushRange({ repoRoot: w.dir, tip: amended, excludeTips: [before], envEntries: [], maxCommitBytes: 2000 });
    assert.equal(whole.ok, false);
    if (whole.ok) return;
    assert.deepEqual(whole.files, ['data/big.txt']);
    assert.deepEqual(whole.unscannable, ['data/big.txt']);
    assert.match(whole.reason, new RegExp(TOO_LARGE_TO_SCAN));
    // a commit whose patch is past the limit only as a whole is scanned file by file and passes
    commitAs(w.dir, AGENT, 'KEE-1: two halves', 'src/h1.js', 'a'.repeat(700) + '\n');
    const two = commitAs(w.dir, AGENT, 'KEE-1: two halves', 'src/h2.js', 'b'.repeat(700) + '\n');
    sg(w.dir, ['reset', '-q', '--soft', 'HEAD~2']);
    sg(w.dir, ['commit', '-q', '-m', 'KEE-1: two halves']);
    const both = sgt(w.dir, ['rev-parse', 'HEAD']);
    assert.notEqual(both, two);
    const ok = await scanPushRange({ repoRoot: w.dir, tip: both, excludeTips: [amended], envEntries: [], maxCommitBytes: 1200 });
    assert.equal(ok.ok, true, ok.ok ? '' : ok.reason);
    const all = await scanPushRange({ repoRoot: w.dir, tip: both, excludeTips: [amended], envEntries: [], maxCommitBytes: 600 });
    assert.equal(all.ok, false, 'each half alone is past this limit');
    if (!all.ok) assert.deepEqual(all.unscannable?.sort(), ['src/h1.js', 'src/h2.js']);
    const ex = await shipExcludeEdits(w.dir, { commits: [amended.slice(0, 10)], files: whole.files, range: [amended], unscannable: whole.unscannable }, []);
    assert.deepEqual(ex.dropped, ['data/big.txt'], 'never kept from the tip');
    assert.equal(ex.edits![amended]!['data/big.txt'], 'small\n', 'pushed as it was before');
  });
});
