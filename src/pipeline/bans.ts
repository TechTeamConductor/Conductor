// D5 tool bans and repository quarantines (no-human-stops Slice A2; Reviewer R1, A2-1/2/4; Security R3, A2-1/2). Engine-owned state in its own
// file under CONDUCTOR_HOME, outside every run record: it survives a restart, a deleted or new card, a re-plan and a run-mode switch.
// - A ban is per TOOL (provider id) per repository, never per account. A repository is identified by its REAL PATH (its registered name is
//   kept for display), so re-registering the same folder under a new name keeps the ban, and another folder that reuses a name does not get it.
// - A quarantine holds a repository whose git settings could not be confirmed restored after a tamper: no agent job starts and Ship pushes
//   nothing there until a cheap compare against the pre-run fingerprint matches again. Nothing here ever re-runs a restore.
// - Only engine code records a tamper or a quarantine (from the envelope's typed codes); only a person's dashboard/API action lifts a ban.
// - Fail closed: a corrupt file never reads as "no bans" (every write-capable tool counts as banned everywhere, the file is left as it is and
//   named in one dashboard error); a failed write keeps the change in memory, bans the tool in memory, and is written again on a later tick.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile, errMsg } from '../util.ts';
import { conductorHome } from '../paths.ts';
import type { ProviderId } from '../agents/providers/types.ts';
import { PROVIDER_IDS } from '../agents/providers/registry.ts';
import type { MetaFingerprint } from '../git/meta.ts';
import type { TamperCode } from './envelope.ts';

/** A tool that tampers this many times in one repository is banned there for good (D5). */
export const BAN_AFTER = 2;
const KINDS_CAP = 10;

/** How the engine names a repository to this store. `path` is the real path (the key); `name` is for display only. */
export interface RepoId {
  name: string;
  path: string;
}

export interface ToolBanEntry {
  tampers: number;
  banned: boolean;
  bannedAt?: number;
  lastAt: number;
  /** The last typed tamper codes (code constants only). */
  kinds: TamperCode[];
  /** Set when a person lifted the ban (the count starts again from 0). */
  liftedAt?: number;
  /** Ids of the tampers counted (last few): re-applying a run's not-yet-written marker after a restart never counts one twice. */
  ids?: string[];
}
export interface Quarantine {
  since: number;
  key: string;
  provider: ProviderId;
  code: TamperCode;
  /** The git settings/hooks from before the run that tampered. The repo is released when the live ones match it again. */
  fingerprint: MetaFingerprint;
}
interface RepoEntry {
  name: string;
  tools: Record<string, ToolBanEntry>;
  quarantine?: Quarantine;
}
interface BanFile {
  schemaVersion: 1;
  repos: Record<string, RepoEntry>;
}

const TAMPER: ReadonlySet<string> = new Set(['tamper_git_meta', 'tamper_guard', 'tamper_isolation']);
const PROVIDER_RE = /^[a-z][a-z0-9-]{0,30}$/;

export const toolBansFile = (home: string = conductorHome()): string => join(home, 'tool-bans.json');

function validFingerprint(x: any): x is MetaFingerprint {
  return !!x && Array.isArray(x.config) && Array.isArray(x.hooks)
    && x.config.every((c: any) => Array.isArray(c) && typeof c[0] === 'string' && Array.isArray(c[1]) && c[1].every((v: unknown) => typeof v === 'string'))
    && x.hooks.every((h: any) => Array.isArray(h) && typeof h[0] === 'string' && typeof h[1] === 'string');
}

export class ToolBans {
  private file: string;
  private data: BanFile = { schemaVersion: 1, repos: {} };
  /** Set when the file could not be read: every write-capable tool counts as banned in every repository until a person repairs the file. */
  private corrupt: string | null = null;
  /** The last write failed: the in-memory state is ahead of the file and is written again by `flush()`. */
  private dirty = false;
  private writeError: string | null = null;
  /** Tools banned in memory only, because the tamper that counted them is not on disk yet ("never builds again uncounted"). */
  private memBanned = new Map<string, Set<string>>();

  constructor(file: string = toolBansFile()) {
    this.file = file;
    try {
      this.data = ToolBans.read(file);
    } catch (e) {
      this.corrupt = `${file} cannot be read (${errMsg(e)}). Until it is repaired or removed by a person, no tool may write code in any repository; read-only work goes on.`;
    }
  }

  private static read(file: string): BanFile {
    if (!existsSync(file)) return { schemaVersion: 1, repos: {} };
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || !raw.repos || typeof raw.repos !== 'object') throw new Error('not a tool-ban file');
    const repos: BanFile['repos'] = {};
    for (const [path, ent] of Object.entries(raw.repos as Record<string, any>)) {
      if (!path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path)) throw new Error('a repository key is not an absolute path');
      if (!ent || typeof ent !== 'object' || typeof ent.name !== 'string' || !ent.tools || typeof ent.tools !== 'object') throw new Error('a repository entry is damaged');
      const tools: RepoEntry['tools'] = {};
      for (const [id, e] of Object.entries(ent.tools as Record<string, any>)) {
        if (!PROVIDER_RE.test(id) || !e || typeof e !== 'object') throw new Error('a tool entry is damaged');
        const tampers = Number.isInteger(e.tampers) && e.tampers >= 0 ? e.tampers : BAN_AFTER; // fail closed
        tools[id] = {
          tampers,
          banned: e.banned === true || tampers >= BAN_AFTER,
          ...(typeof e.bannedAt === 'number' ? { bannedAt: e.bannedAt } : {}),
          lastAt: typeof e.lastAt === 'number' ? e.lastAt : 0,
          kinds: (Array.isArray(e.kinds) ? e.kinds : []).filter((k: unknown): k is TamperCode => typeof k === 'string' && TAMPER.has(k)).slice(-KINDS_CAP),
          ...(typeof e.liftedAt === 'number' ? { liftedAt: e.liftedAt } : {}),
          ...(Array.isArray(e.ids) ? { ids: e.ids.filter((x: unknown): x is string => typeof x === 'string' && x.length <= 80).slice(-20) } : {}),
        };
      }
      const q = ent.quarantine;
      if (q !== undefined && !(q && typeof q === 'object' && typeof q.key === 'string' && typeof q.provider === 'string' && TAMPER.has(q.code) && validFingerprint(q.fingerprint))) throw new Error('a quarantine entry is damaged');
      repos[path] = { name: ent.name.slice(0, 100), tools, ...(q ? { quarantine: { since: Number(q.since) || 0, key: q.key, provider: q.provider, code: q.code, fingerprint: q.fingerprint } } : {}) };
    }
    return { schemaVersion: 1, repos };
  }

  /** Write the file; on failure the change stays in memory and `flush()` tries again. Never throws. Never overwrites a corrupt file. */
  private save(): boolean {
    if (this.corrupt) return false;
    try {
      atomicWriteFile(this.file, JSON.stringify(this.data, null, 2) + '\n', 0o600, { durable: true });
      this.dirty = false;
      this.writeError = null;
      this.memBanned.clear(); // every counted tamper is on disk now: the persisted state decides
      return true;
    } catch (e) {
      this.dirty = true;
      this.writeError = `${this.file} could not be written (${errMsg(e)}). Conductor keeps the change in memory and tries again.`;
      return false;
    }
  }

  /** A later tick: write what a failed write left in memory. True when nothing is pending. */
  flush(): boolean {
    return this.dirty ? this.save() : true;
  }
  pendingWrite(): boolean {
    return this.dirty;
  }

  /** Problems a person must see (the dashboard shows them). */
  problems(): string[] {
    return [this.corrupt, this.writeError].filter((x): x is string => !!x);
  }

  private entry(repo: RepoId): RepoEntry {
    const e = (this.data.repos[repo.path] ??= { name: repo.name, tools: {} });
    e.name = repo.name;
    return e;
  }

  /** Engine only: one tamper by `provider` in `repo`. Counted in memory at once; `persisted` false ⇒ the tool is banned in memory until written. */
  record(repo: RepoId, provider: ProviderId, code: TamperCode, at: number, id?: string): { tampers: number; banned: boolean; newlyBanned: boolean; persisted: boolean } {
    if (!TAMPER.has(code)) throw new Error(`not a tamper code: ${code}`);
    const tools = this.entry(repo).tools;
    const prev = tools[provider];
    if (id && prev?.ids?.includes(id)) {
      // already counted (a re-applied marker): only make sure it is on disk
      const persisted = this.flush();
      return { tampers: prev.tampers, banned: prev.banned, newlyBanned: false, persisted };
    }
    const tampers = (prev?.tampers ?? 0) + 1;
    const banned = prev?.banned === true || tampers >= BAN_AFTER;
    tools[provider] = { tampers, banned, ...(banned ? { bannedAt: prev?.bannedAt ?? at } : {}), lastAt: at, kinds: [...(prev?.kinds ?? []), code].slice(-KINDS_CAP), ...(prev?.liftedAt ? { liftedAt: prev.liftedAt } : {}), ...(id || prev?.ids ? { ids: [...(prev?.ids ?? []), ...(id ? [id] : [])].slice(-20) } : {}) };
    const persisted = this.save();
    if (!persisted) {
      const s = this.memBanned.get(repo.path) ?? new Set<string>();
      s.add(provider);
      this.memBanned.set(repo.path, s);
    }
    return { tampers, banned, newlyBanned: banned && prev?.banned !== true, persisted };
  }

  tampers(repo: RepoId, provider: ProviderId): number {
    return this.data.repos[repo.path]?.tools[provider]?.tampers ?? 0;
  }

  /** The tools banned from every write-capable role in `repo` (all tools while the file is corrupt). */
  banned(repo: RepoId): ProviderId[] {
    if (this.corrupt) return [...PROVIDER_IDS];
    const out = new Set<string>(Object.entries(this.data.repos[repo.path]?.tools ?? {}).filter(([, e]) => e.banned).map(([id]) => id));
    for (const id of this.memBanned.get(repo.path) ?? []) out.add(id);
    return [...out] as ProviderId[];
  }

  // ───────── repository quarantine ─────────
  /** True when the quarantine is on disk. */
  quarantine(repo: RepoId, q: Quarantine): boolean {
    const e = this.entry(repo);
    if (!e.quarantine) e.quarantine = q; // the FIRST unconfirmed snapshot is the baseline; a later tamper never replaces it
    return this.save();
  }
  /** (While the file is corrupt no quarantine can be read: the engine then blocks every push and every write-capable tool instead.) */
  quarantined(repo: RepoId): Quarantine | null {
    return this.data.repos[repo.path]?.quarantine ?? null;
  }
  quarantinedRepos(): RepoId[] {
    return Object.entries(this.data.repos).filter(([, e]) => e.quarantine).map(([path, e]) => ({ name: e.name, path }));
  }
  /** Engine (the fingerprints match again) or a person (dashboard/API). False = nothing to release. */
  release(repo: RepoId): boolean {
    if (this.corrupt) throw new Error(this.corrupt);
    const e = this.data.repos[repo.path];
    if (!e?.quarantine) return false;
    delete e.quarantine;
    this.save();
    return true;
  }
  isCorrupt(): boolean {
    return this.corrupt !== null;
  }

  list(): { repo: string; path: string; provider: ProviderId; tampers: number; banned: boolean; bannedAt: number | null; lastAt: number; kinds: TamperCode[] }[] {
    return Object.entries(this.data.repos).flatMap(([path, ent]) => Object.entries(ent.tools).map(([id, e]) => ({ repo: ent.name, path, provider: id as ProviderId, tampers: e.tampers, banned: e.banned, bannedAt: e.bannedAt ?? null, lastAt: e.lastAt, kinds: [...e.kinds] })));
  }

  /** A person's action only (dashboard/API). Lifting clears the count, so the tool again has its two chances. False = nothing to lift. */
  lift(repo: RepoId, provider: ProviderId, at: number): boolean {
    if (this.corrupt) throw new Error(this.corrupt);
    const e = this.data.repos[repo.path]?.tools[provider];
    if (!e) return false;
    this.data.repos[repo.path]!.tools[provider] = { tampers: 0, banned: false, lastAt: e.lastAt, kinds: e.kinds, liftedAt: at };
    this.memBanned.get(repo.path)?.delete(provider);
    if (!this.save()) throw new Error(this.writeError ?? 'the tool-ban file could not be written');
    return true;
  }
}
