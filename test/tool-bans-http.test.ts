// No-human-stops follow-up F1 (Reviewer F1-a/b/c, Security FS-1): GET /api/tool-bans is reachable through the real server, returns only what
// the dashboard needs, and lift/release stay behind the CSRF header. Demo runtime on a throw-away home; nothing reaches the network.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDemo, type DemoHandle } from '../src/demo.ts';
import { toolBansFile } from '../src/pipeline/bans.ts';

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');
let demo: DemoHandle;
let port = 0;
let csrf = '';
let repo = { name: '', path: '' };
// built from pieces so no scanner reading this file sees a credential-shaped literal
const CRED_URL = 'https://user:' + 'pw-secret-1234' + '@git.example.test/';

async function raw(path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { ...opts.headers } }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: t }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}
const mut = (extra: Record<string, string> = {}) => ({ 'content-type': 'application/json', 'x-conductor-csrf': csrf, 'sec-fetch-site': 'same-origin', ...extra });

before(async () => {
  demo = await startDemo({ port: 0, pollMs: 60_000, delayMs: 15 });
  port = demo.rt.server.listeningPort;
  csrf = JSON.parse((await raw('/api/state')).text).csrf;
  const r = demo.rt.cfgRef.current.repos[0]!;
  repo = { name: r.name, path: r.path };
  const bans = (demo.rt.engine as any).bans;
  bans.record(repo, 'cursor', 'tamper_git_meta', Date.now());
  bans.record(repo, 'cursor', 'tamper_guard', Date.now());
  bans.quarantine(repo, { since: Date.now(), key: 'ENG-7', provider: 'cursor', code: 'tamper_git_meta', fingerprint: { config: [[`url.${CRED_URL}.insteadof`, ['https://github.com/']]], hooks: [['pre-push', 'deadbeef']] } });
});
after(async () => {
  await demo.close();
  rmSync(demo.home, { recursive: true, force: true });
});

test('F1 / FS-1: GET /api/tool-bans answers 200 through the real server with bans and quarantines, and never a fingerprint, git settings, hooks or a path', async () => {
  const res = await raw('/api/tool-bans', { headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' } });
  assert.equal(res.status, 200, res.text);
  const body = JSON.parse(res.text);
  assert.ok(Array.isArray(body.bans) && Array.isArray(body.quarantines));
  assert.deepEqual(Object.keys(body).sort(), ['bans', 'quarantines']);
  const ban = body.bans.find((b: any) => b.repo === repo.name && b.provider === 'cursor');
  assert.ok(ban, res.text);
  assert.deepEqual([ban.tampers, ban.banned], [2, true]);
  assert.deepEqual(Object.keys(ban).sort(), ['banned', 'bannedAt', 'kinds', 'lastAt', 'provider', 'repo', 'tampers']);
  const q = body.quarantines.find((x: any) => x.repo === repo.name);
  assert.ok(q, res.text);
  assert.deepEqual(Object.keys(q).sort(), ['code', 'key', 'provider', 'repo', 'since']);
  assert.equal(q.key, 'ENG-7');
  for (const bad of ['fingerprint', '"config"', '"hooks"', '"path"', 'insteadof', 'pw-secret-1234', 'deadbeef', repo.path, toolBansFile()]) assert.ok(!res.text.includes(bad), `the body must not carry ${bad}`);
});

test('F1-c: lift and release are each refused without the CSRF header, and work with it', async () => {
  const noCsrf = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const lift = JSON.stringify({ repo: repo.name, provider: 'cursor' });
  const release = JSON.stringify({ repo: repo.name });
  assert.equal((await raw('/api/tool-bans/lift', { method: 'POST', headers: noCsrf, body: lift })).status, 403);
  assert.equal((await raw('/api/tool-bans/release', { method: 'POST', headers: noCsrf, body: release })).status, 403);
  assert.equal((await raw('/api/tool-bans/lift', { method: 'POST', headers: mut({ 'x-conductor-csrf': 'wrong' }), body: lift })).status, 403);
  let body = JSON.parse((await raw('/api/tool-bans')).text);
  assert.equal(body.bans.find((b: any) => b.repo === repo.name).banned, true, 'nothing was lifted without the header');
  assert.equal(body.quarantines.length, 1, 'nothing was released without the header');
  assert.equal((await raw('/api/tool-bans/lift', { method: 'POST', headers: mut(), body: lift })).status, 200);
  assert.equal((await raw('/api/tool-bans/release', { method: 'POST', headers: mut(), body: release })).status, 200);
  body = JSON.parse((await raw('/api/tool-bans')).text);
  assert.equal(body.bans.find((b: any) => b.repo === repo.name).banned, false);
  assert.equal(body.quarantines.length, 0);
});

test('F1-b static: no GET route appears after the GET block\'s closing 404 in route()', () => {
  const src = readFileSync(join(ROOT, 'src/server/api.ts'), 'utf8');
  const start = src.indexOf("    if (method === 'GET') {");
  assert.ok(start > 0, 'the GET block exists');
  const close = src.indexOf("throw new ApiFail(404, 'not_found', 'No such endpoint.');", start);
  assert.ok(close > start);
  const end = src.indexOf('\n  }\n', close); // the end of route()
  const after = src.slice(close, end > close ? end : undefined);
  assert.doesNotMatch(after, /method === 'GET'|method == 'GET'|'GET' === method/, 'a GET route after the GET block can never be reached');
  assert.match(src.slice(start, close), /path === '\/api\/tool-bans'/, 'GET /api/tool-bans is inside the GET block');
});
