import type { KeepsakeRef } from '../data/keepsakes';
import type { AccountClient, AccountState } from '../net/account';
import { compareProgress, isEmptyProgress, mergeUniverses, sameProgress, validateProgress, type Progress } from '../shared/progress';
import { CREDITED_RUNS_MAX } from '../shared/runCredit';
import type { MetaProgress } from './meta';
import { repairLoadout } from './hoard';
import { browserStorage, defaultSave, type KeyValueStorage, type SaveData } from './save';
import { apiUrl } from '../platform';

export const CLOUD_USER_KEY = 'dust-bunny:cloud-user';
export const CLOUD_DIRTY_KEY = 'dust-bunny:cloud-dirty';

export type CloudSaveStatus = 'off' | 'syncing' | 'synced' | 'error';

export interface CloudSaveOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  storage?: KeyValueStorage | null;
  debounceMs?: number;
  retryMs?: number;
}

export function progressOf(d: SaveData, creditedRunsKnown = true): Progress {
  const { runs, wins, bestRadius, bestTier, totalFluffEarned, keepsakesEarned } = d.stats;
  const characters: Progress['characters'] = {};
  for (const [id, c] of Object.entries(d.characters)) characters[id] = { hoard: { ...c.hoard }, bossesBeaten: [...c.bossesBeaten] };
  const loadouts: Record<string, KeepsakeRef[]> = {};
  for (const [id, l] of Object.entries(d.lastLoadout)) if (l.length) loadouts[id] = l.map((k) => ({ type: k.type, rarity: k.rarity }));
  return {
    fluff: d.fluff,
    upgrades: { ...d.upgrades },
    characters,
    loadouts,
    stats: { runs, wins, bestRadius, bestTier, totalFluffEarned, keepsakesEarned },
    universes: d.universes,
    ...(creditedRunsKnown ? { creditedRuns: [...d.creditedRuns] } : {}),
  };
}

const freshProgress = (): Progress => progressOf(defaultSave());

interface ProgressResponse {
  accepted?: boolean;
  progress: Progress | null;
}

class StatusError extends Error {
  constructor(readonly status: number) {
    super(`progress ${status}`);
  }
}

export function createCloudSave(meta: MetaProgress, account: AccountClient, opts: CloudSaveOptions = {}) {
  const baseUrl = opts.baseUrl ?? apiUrl('/api/progress');
  const doFetch = opts.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const storage = opts.storage === undefined ? browserStorage() : opts.storage;
  const debounceMs = opts.debounceMs ?? 1500;
  const retryMs = opts.retryMs ?? 30_000;
  const current = (d: SaveData = meta.data): Progress => {
    const p = progressOf(d, meta.creditedRunsKnown());
    if (p.creditedRuns) p.creditedRuns = meta.trimCreditedRuns(p.creditedRuns);
    return p;
  };
  let waiting = false;

  let status: CloudSaveStatus = 'off';
  const listeners = new Set<(s: CloudSaveStatus) => void>();
  let userId: string | null = null;
  /** connect() finished for userId; until then a retry reconnects instead of uploading. */
  let connected = false;
  let lastSynced: Progress | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();

  function setStatus(s: CloudSaveStatus): void {
    if (s === status) return;
    status = s;
    for (const l of listeners) l(s);
  }

  async function call(init?: RequestInit): Promise<{ accepted: boolean; progress: Progress | null }> {
    const res = await doFetch(baseUrl, { credentials: 'same-origin', ...init, headers: { Accept: 'application/json', ...init?.headers } });
    if (!res.ok) throw new StatusError(res.status);
    const body = (await res.json()) as ProgressResponse;
    if (body.progress === null) return { accepted: body.accepted !== false, progress: null };
    const v = validateProgress(body.progress);
    if (!v.ok) throw new Error(`bad progress: ${v.message}`);
    return { accepted: body.accepted !== false, progress: v.value };
  }

  function storageGet(key: string): string | null {
    try {
      return storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  function storageSet(key: string, value: string): void {
    try {
      storage?.setItem(key, value);
    } catch {
    }
  }

  function setDirty(dirty: boolean): void {
    if (!userId) return;
    const current = storageGet(CLOUD_DIRTY_KEY);
    if (dirty && current !== userId) storageSet(CLOUD_DIRTY_KEY, userId);
    else if (!dirty && current === userId) storageSet(CLOUD_DIRTY_KEY, '');
  }

  function adopt(p: Progress, replace = false): boolean {
    lastSynced = p;
    const seen = current();
    let kept = false;
    meta.store.updateIf((d) => {
      const fresh = current(d);
      const universes = replace ? p.universes : mergeUniverses(d.universes, p.universes);
      if (sameProgress(fresh, { ...p, universes })) {
        if (!fresh.creditedRuns && p.creditedRuns) {
          meta.adoptCreditedRuns(d, p.creditedRuns, replace);
          return true;
        }
        return false;
      }
      const order = compareProgress(fresh, p);
      if (!replace && (order > 0 || (order === 0 && !sameProgress(fresh, seen)))) {
        kept = true;
        return false;
      }
      d.universes = universes;
      d.fluff = p.fluff;
      meta.adoptCreditedRuns(d, p.creditedRuns, replace);
      d.upgrades = { ...p.upgrades };
      d.stats = { ...d.stats, ...p.stats };
      d.characters = {};
      for (const [id, c] of Object.entries(p.characters)) d.characters[id] = { hoard: { ...c.hoard }, bossesBeaten: [...c.bossesBeaten] };
      const loadouts: Record<string, readonly unknown[]> = p.loadouts ?? (replace ? {} : d.lastLoadout);
      d.lastLoadout = {};
      for (const [id, l] of Object.entries(loadouts)) {
        const repaired = repairLoadout(id, l, d.characters[id]);
        if (repaired.length) d.lastLoadout[id] = repaired;
      }
      return true;
    });
    return !kept;
  }

  async function upload(p: Progress): Promise<void> {
    if (meta.saveStatus === 'newer') return;
    if (p.creditedRuns && p.creditedRuns.length > CREDITED_RUNS_MAX) {
      waiting = true;
      setDirty(true);
      schedule(retryMs);
      return;
    }
    waiting = false;
    const res = await call({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
    if (!res.progress) return;
    if (res.accepted) {
      lastSynced = res.progress;
      const { universes } = res.progress;
      if (universes > meta.data.universes) meta.store.update((d) => void (d.universes = Math.max(d.universes, universes)));
      if (sameProgress(current(), res.progress)) setDirty(false);
      else schedule(debounceMs);
    } else if (compareProgress(current(), res.progress) > 0) {
      lastSynced = res.progress;
      schedule(debounceMs);
    } else if (adopt(res.progress)) setDirty(false);
    else schedule(debounceMs);
  }

  function enqueue(step: () => Promise<void>): Promise<void> {
    chain = chain.then(async () => {
      const forUser = userId;
      if (!forUser) return;
      setStatus('syncing');
      try {
        await step();
        if (userId === forUser) setStatus(waiting ? 'syncing' : 'synced');
      } catch (err) {
        console.warn('[cloudSave]', err);
        if (userId !== forUser) return;
        setStatus('error');
        if (err instanceof StatusError && err.status === 401) void account.refresh();
        else schedule(retryMs);
      }
    });
    return chain;
  }

  async function connect(id: string): Promise<void> {
    if (meta.saveStatus === 'newer') return;
    const remote = (await call()).progress;
    if (userId !== id) return;
    const local = current();
    const previous = storageGet(CLOUD_USER_KEY);
    if (previous && previous !== id) {
      adopt(remote ?? freshProgress(), true);
      setDirty(false);
    } else if (!remote) {
      if (!isEmptyProgress(local)) await upload(local);
      else lastSynced = local;
    } else {
      const order = compareProgress(local, remote);
      const unsynced = storageGet(CLOUD_DIRTY_KEY) === id && !sameProgress(local, remote);
      if (order > 0 || (order === 0 && unsynced)) await upload(local);
      else if (adopt(remote)) setDirty(false);
    }
    storageSet(CLOUD_USER_KEY, id);
    if (userId !== id) return;
    connected = true;
    if (lastSynced && !sameProgress(current(), lastSynced)) schedule(debounceMs);
  }

  function pushIfChanged(): Promise<void> {
    return enqueue(async () => {
      const p = current();
      if (lastSynced && sameProgress(p, lastSynced)) return;
      await upload(p);
    });
  }

  function schedule(ms: number): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const id = userId;
      if (!id) return;
      void (connected ? pushIfChanged() : enqueue(() => connect(id)));
    }, ms);
  }

  function onAccount(s: AccountState): void {
    const id = s.status === 'signedIn' ? (s.user?.id ?? null) : null;
    if (id === userId) return;
    userId = id;
    connected = false;
    lastSynced = null;
    if (timer) clearTimeout(timer);
    timer = null;
    if (!id) {
      setStatus('off');
      return;
    }
    void enqueue(() => connect(id));
  }

  const offStore = meta.store.onChange(() => {
    if (!userId) return;
    if (lastSynced && sameProgress(current(), lastSynced)) return;
    setDirty(true);
    if (connected) schedule(debounceMs);
  });
  const offAccount = account.subscribe(onAccount);

  const onPageHide = () => {
    if (!userId || !connected || !lastSynced) return;
    const p = current();
    if (sameProgress(p, lastSynced) || (p.creditedRuns && p.creditedRuns.length > CREDITED_RUNS_MAX)) return;
    void doFetch(baseUrl, { method: 'PUT', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) }).catch(() => undefined);
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('pagehide', onPageHide);

  return {
    get status(): CloudSaveStatus {
      return status;
    },
    onStatus(fn: (s: CloudSaveStatus) => void): () => void {
      listeners.add(fn);
      fn(status);
      return () => listeners.delete(fn);
    },
    async flush(): Promise<boolean> {
      if (!userId) return true;
      if (timer) clearTimeout(timer);
      timer = null;
      await (connected ? pushIfChanged() : enqueue(() => connect(userId!)));
      return connected && status === 'synced' && lastSynced !== null && sameProgress(current(), lastSynced);
    },
    dispose(): void {
      offStore();
      offAccount();
      if (timer) clearTimeout(timer);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('pagehide', onPageHide);
    },
  };
}

export type CloudSave = ReturnType<typeof createCloudSave>;

let singleton: CloudSave | null = null;

export function installCloudSave(meta: MetaProgress, account: AccountClient): CloudSave {
  singleton ??= createCloudSave(meta, account);
  return singleton;
}

export function getCloudSave(): CloudSave | null {
  return singleton;
}
