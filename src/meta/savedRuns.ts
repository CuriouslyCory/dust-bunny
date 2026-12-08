import type { RunSnapshot, SnapshotAccountTag } from '../game/snapshot';
import { isNewerSnapshot, newHandoffId, parseRunSnapshot } from '../game/snapshot';
import type { AccountClient } from '../net/account';
import { pickCreditStats, salvageCreditStats, type CreditStats, type RunCredit } from '../shared/runCredit';
import type { ServerSavedRun } from '../shared/savedRun';
import { createJsonCaller, SavedRunAuthError, SavedRunNetError, type JsonCallerOptions } from './accountHttp';
import type { MetaProgress, RunAward, RunCreditInput } from './meta';
import { repairLoadout } from './hoard';
import { createRunCreditApi, RunCreditQueue, type CreditOutcome, type RunCreditApi } from './runCredits';
import { browserStorage, browserStorageEvents, type KeyValueStorage, type StorageEventSource } from './save';
import { type VersionedFormat, VersionedStore } from './versionedStore';
import {
  pausedRunState,
  SuspendedRunStore,
  takeBackPausedRun,
  watchSuspendedRunStorage,
  withSavedRunLock,
  type LockManagerLike,
  type PausedRunState,
} from './suspendedRun';
import type { KeepsakeRef } from '../data/keepsakes';
import { apiUrl } from '../platform';

export { SavedRunAuthError, SavedRunNetError } from './accountHttp';


export type PutResult =
  | { ok: true; credits: RunCredit[] }
  /** `carriedOn`: another device holds this Run, or it ended. `newer`: a newer build's Run is stored and kept. `rejected`: 400/413. */
  | { ok: false; reason: 'carriedOn' | 'newer' | 'rejected' };

export type TakeResult = { taken: true; snapshot: Record<string, unknown> | null } | { taken: false; savedRun: ServerSavedRun | null };

export interface SavedRunApi {
  get(): Promise<ServerSavedRun | null>;
  put(body: { runKey: string; lease: string; prevLease?: string; snapshot: unknown; ledger: true }, keepalive?: boolean): Promise<PutResult>;
  take(body: { runKey: string; lease: string; newLease: string }): Promise<TakeResult>;
}

export type SavedRunApiOptions = JsonCallerOptions & { baseUrl?: string };

export function createSavedRunApi(opts: SavedRunApiOptions = {}): SavedRunApi {
  const baseUrl = opts.baseUrl ?? apiUrl('/api/saved-run');
  const call = createJsonCaller(opts);
  return {
    async get() {
      const r = await call('GET', baseUrl);
      if (r.status !== 200) throw new SavedRunNetError(`saved-run ${r.status}`);
      return (r.body.savedRun as ServerSavedRun | null) ?? null;
    },
    async put(body, keepalive = false) {
      const r = await call('PUT', baseUrl, body, keepalive);
      if (r.status === 200) return { ok: true, credits: Array.isArray(r.body.credits) ? (r.body.credits as RunCredit[]) : [] };
      if (r.status === 409) return { ok: false, reason: r.body.error === 'newer_saved_run' ? 'newer' : 'carriedOn' };
      return { ok: false, reason: 'rejected' };
    },
    async take(body) {
      const r = await call('POST', baseUrl, body);
      if (r.status === 200) return { taken: true, snapshot: (r.body.snapshot as Record<string, unknown> | null) ?? null };
      if (r.status === 409) return { taken: false, savedRun: (r.body.savedRun as ServerSavedRun | undefined) ?? null };
      throw new SavedRunNetError(`saved-run ${r.status}`);
    },
  };
}


interface Live {
  runKey: string;
  leases: string[];
  /** The server has confirmed this page's claim at least once (an upload or a take). */
  confirmed: boolean;
  localOnly: boolean;
}

type Op = { kind: 'put'; runKey: string; snapshot: RunSnapshot } | { kind: 'take'; runKey: string };

export type CreditState =
  | { state: 'credited'; award: RunAward | null }
  | { state: 'pending' }
  | { state: 'refused'; why: 'carriedOn' | 'elsewhere' | 'rejected' };

export const KNOWN_RUNS_KEY = 'dust-bunny:known-runs:v1';
export const KNOWN_RUNS_VERSION = 1;
export const KNOWN_RUNS_MAX = 20;

/** A Run the server knows from this device, and the leases it may hold it under (oldest first; empty: unknown). */
export interface KnownRun {
  runKey: string;
  leases: string[];
}

const KNOWN_RUNS_FORMAT: VersionedFormat<KnownRun[]> = {
  key: KNOWN_RUNS_KEY,
  version: KNOWN_RUNS_VERSION,
  empty: () => [],
  parse: (file) => {
    const known: KnownRun[] = [];
    for (const k of Array.isArray(file.known) ? (file.known as unknown[]) : []) {
      if (typeof k === 'string') known.push({ runKey: k, leases: [] });
      else if (typeof k === 'object' && k !== null && typeof (k as KnownRun).runKey === 'string') {
        const leases = Array.isArray((k as KnownRun).leases) ? (k as KnownRun).leases.filter((l): l is string => typeof l === 'string') : [];
        known.push({ runKey: (k as KnownRun).runKey, leases });
      }
    }
    return known;
  },
  serialize: (known) => ({ known }),
};

export interface TitleSync {
  /** The server copy was mirrored from another device (or another page) just now. */
  fromAccount: string | null;
  /** The Account holds a saved Run from a newer build: an update is needed to resume it. */
  newerOnAccount: boolean;
  /** The server couldn't be reached: the device slot is shown as it is. */
  offline: boolean;
}

export type SavedRunsMeta = Pick<MetaProgress, 'awardRun' | 'credited' | 'creditedRunsKnown' | 'data'> & Partial<Pick<MetaProgress, 'pinCreditedRuns'>>;

export interface SavedRunsOptions {
  /** Where the device slot, the known Runs and the waiting claims live (null: memory only, lost with the page). */
  storage: KeyValueStorage | null;
  api: SavedRunApi;
  creditApi: RunCreditApi;
  meta: SavedRunsMeta;
  /** Where other tabs' `storage` events arrive (the slot and the claims follow them; null: none). */
  events?: StorageEventSource | null;
  /** Web Locks for the saved Run lock (default: `navigator.locks` where available; null: none, takes run at once). */
  locks?: LockManagerLike | null;
  /** First retry delay (ms); doubles up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
  hidden?: () => boolean;
}

/** Where a title Resume run or New run ended up. `lost`: the Run on screen isn't the slot's (or this page's) any more: refresh. */
export type ResumeResult = 'mine' | 'lost' | 'failed';
export type AbandonResult = 'done' | 'lost' | 'failed';

function uploadable(s: RunSnapshot): RunSnapshot {
  const { account: _account, ...rest } = s;
  return rest as RunSnapshot;
}

function leasesOf(tag: SnapshotAccountTag): string[] {
  return tag.prevLease ? [tag.prevLease, tag.lease] : [tag.lease];
}

/** `{ lease, prevLease? }` for a claim or an upload, from the leases the server may hold (oldest first). */
function leaseFields(leases: readonly string[]): { lease: string; prevLease?: string } {
  return { lease: leases[leases.length - 1]!, ...(leases.length > 1 ? { prevLease: leases[0] } : {}) };
}

/**
 * The stats a Run is credited with: the bounded subset of its own (`pickCreditStats`; a Run's own
 * stats always pass). Only a stored copy with broken stats falls back to salvaging what reads
 * (`salvageCreditStats`): never zeros for a real Run. The results screen computes its pending
 * "+X Fluff" from this, so it shows what the claim sends.
 */
export function creditStatsOf(stats: unknown): CreditStats {
  return pickCreditStats(stats) ?? salvageCreditStats(stats);
}

export class SavedRuns {
  private userId: string | null = null;
  private gen = 0;
  private live: Live | null = null;
  /** Waiting server work, one per Run (a later one supersedes an earlier one), sent one at a time. */
  private ops = new Map<string, Op>();
  private inFlight: Op | null = null;
  private attempt = 0;
  private sweepAfter = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lostListeners = new Set<(runKey: string) => void>();
  private userListeners = new Set<(userId: string | null) => void>();
  /** What this page's ended Runs were credited (or refused), for `creditOf`; cleared on a new Run. */
  private awards = new Map<string, RunAward>();
  private refused = new Map<string, 'carriedOn' | 'elsewhere' | 'rejected'>();
  private already = new Set<string>();
  private readonly known: VersionedStore<KnownRun[]>;
  private waiters: (() => void)[] = [];
  private titleBusy = 0;
  private titleEpoch = 0;
  private paused = new Map<string, RunSnapshot>();
  private readonly api: SavedRunApi;
  private readonly store: SuspendedRunStore;
  private readonly meta: SavedRunsMeta;
  private readonly locks: LockManagerLike | null | undefined;
  readonly slot: SuspendedRunStore;
  readonly credits: RunCreditQueue;
  private readonly retryMs: number;
  private readonly maxRetryMs: number;
  private readonly hidden: () => boolean;
  title: TitleSync = { fromAccount: null, newerOnAccount: false, offline: false };

  constructor(opts: SavedRunsOptions) {
    this.api = opts.api;
    this.store = this.slot = new SuspendedRunStore(opts.storage);
    watchSuspendedRunStorage(this.slot, opts.events);
    this.meta = opts.meta;
    this.locks = opts.locks;
    this.retryMs = opts.retryMs ?? 1000;
    this.maxRetryMs = opts.maxRetryMs ?? 30_000;
    this.credits = new RunCreditQueue({ api: opts.creditApi, storage: opts.storage, events: opts.events, meta: opts.meta, retryMs: opts.retryMs, maxRetryMs: opts.maxRetryMs });
    this.hidden = opts.hidden ?? (() => typeof document !== 'undefined' && document.hidden);
    this.known = new VersionedStore(opts.storage, KNOWN_RUNS_FORMAT);
    this.credits.onCredit((o) => this.settle(o));
  }

  private settle(o: CreditOutcome): void {
    if (o.award) this.awards.set(o.runKey, o.award);
    else if (o.refused) this.refused.set(o.runKey, o.refused);
    else this.already.add(o.runKey);
  }

  //

  private readKnown(): KnownRun[] {
    return this.known.read().value;
  }

  private know(runKey: string, leases: readonly string[]): void {
    const known = this.readKnown();
    const have = known.find((k) => k.runKey === runKey);
    if (have && have.leases.length === leases.length && have.leases.every((l, i) => l === leases[i])) return;
    this.known.write([...known.filter((k) => k.runKey !== runKey), { runKey, leases: [...leases] }].slice(-KNOWN_RUNS_MAX));
  }

  private rememberLeases(live: Live): void {
    if (!live.localOnly && this.knows(live.runKey)) this.know(live.runKey, live.leases);
  }

  knows(runKey: string): boolean {
    return this.readKnown().some((k) => k.runKey === runKey);
  }

  private knownLeases(runKey: string): string[] | null {
    const leases = this.readKnown().find((k) => k.runKey === runKey)?.leases;
    return leases?.length ? leases : null;
  }

  get signedIn(): boolean {
    return this.userId !== null;
  }

  get pending(): number {
    return this.ops.size + (this.inFlight ? 1 : 0);
  }

  setUser(userId: string | null): void {
    if (userId === this.userId) return;
    this.userId = userId;
    this.gen++;
    this.live = null;
    this.ops.clear();
    this.attempt = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.title = { fromAccount: null, newerOnAccount: false, offline: false };
    this.awards.clear();
    this.refused.clear();
    this.already.clear();
    this.store.setViewer(userId);
    this.credits.setUser(userId);
    for (const fn of this.userListeners) fn(userId);
  }

  forgetAccount(userId: string): void {
    if (this.slot.peekAny()?.account?.userId === userId) this.slot.clear();
    this.credits.forget(userId);
  }

  onUser(fn: (userId: string | null) => void): () => void {
    this.userListeners.add(fn);
    return () => this.userListeners.delete(fn);
  }

  onLost(fn: (runKey: string) => void): () => void {
    this.lostListeners.add(fn);
    return () => this.lostListeners.delete(fn);
  }


  newRun(): boolean {
    this.live = null;
    this.awards.clear();
    this.refused.clear();
    this.already.clear();
    const s = this.store.takeIf();
    if (s) this.creditQuit(s);
    return s !== null;
  }

  save(snapshot: RunSnapshot): Promise<void> {
    return this.locked(() => void this.write(snapshot));
  }

  pause(snapshot: RunSnapshot, handoffId: string): void {
    this.paused.set(handoffId, snapshot);
    void this.locked(() => this.writePaused(handoffId));
  }

  pauseWaiting(handoffId: string): boolean {
    return this.paused.has(handoffId);
  }

  dropPause(handoffId: string): void {
    this.paused.delete(handoffId);
  }

  pausedState(handoffId: string, runKey: string): PausedRunState {
    return pausedRunState(this.store, handoffId, runKey);
  }

  takeBack(handoffId: string, runKey: string): Promise<PausedRunState> {
    return this.locked(() => {
      this.writePaused(handoffId);
      const st = takeBackPausedRun(this.store, handoffId, runKey);
      if (st === 'mine') this.takenBack(runKey);
      return st;
    });
  }

  private writePaused(handoffId: string): void {
    const s = this.paused.get(handoffId);
    if (!s) return;
    this.paused.delete(handoffId);
    this.write(s, handoffId);
  }

  private write(snapshot: RunSnapshot, handoffId?: string): boolean {
    if (handoffId !== undefined) snapshot.handoffId = handoffId;
    this.tag(snapshot);
    const { stored, replaced } = this.store.replace(snapshot);
    if (replaced) this.creditQuit(replaced);
    this.stored(snapshot);
    return stored;
  }

  private locked<T>(fn: () => T | Promise<T>): Promise<T> {
    return (withSavedRunLock(fn, this.locks) as Promise<T>).catch(fn);
  }

  private tag(snapshot: RunSnapshot): void {
    if (!this.userId) {
      delete snapshot.account;
      return;
    }
    const live = this.liveFor(snapshot.runKey);
    snapshot.account = { userId: this.userId, lease: live.leases[live.leases.length - 1]!, ...(live.leases.length > 1 ? { prevLease: live.leases[0] } : {}), synced: false };
  }

  private liveFor(runKey: string): Live {
    if (this.live?.runKey !== runKey) this.live = { runKey, leases: [newHandoffId()], confirmed: false, localOnly: false };
    return this.live;
  }

  private stored(snapshot: RunSnapshot): void {
    if (!this.userId || !snapshot.account) return;
    if (this.live?.runKey === snapshot.runKey && this.live.localOnly) return;
    this.queue({ kind: 'put', runKey: snapshot.runKey, snapshot });
  }

  private takenBack(runKey: string): void {
    if (!this.userId) return;
    const live = this.live;
    if (!live || live.runKey !== runKey || live.localOnly) return;
    if (live.leases.length === 1) live.leases.push(newHandoffId());
    this.queue({ kind: 'take', runKey });
    this.rememberLeases(live);
  }

  private nextWake(ms = Infinity): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = Number.isFinite(ms) ? setTimeout(done, ms) : null;
      function done(): void {
        if (t) clearTimeout(t);
        resolve();
      }
      this.waiters.push(done);
    });
  }

  private async settled(runKey: string | null, drop: boolean, deadline = Infinity): Promise<boolean> {
    for (;;) {
      if (drop && runKey !== null) this.ops.delete(runKey);
      const busy = runKey === null ? this.pending > 0 : this.ops.has(runKey) || this.inFlight?.runKey === runKey;
      if (!busy) return true;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await this.nextWake(left);
    }
  }

  private wake(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }


  ended(e: RunCreditInput): RunAward | null {
    const live = this.live?.runKey === e.runKey ? this.live : null;
    if (live) this.live = null;
    const userId = this.userId;
    if (!userId) return this.local(e);
    const known = live ? !live.localOnly : this.knows(e.runKey);
    const award = known ? null : this.local(e);
    const slot = this.store.peek();
    const tag = slot?.runKey === e.runKey && slot.account?.userId === userId ? slot.account : null;
    const leases = live?.leases ?? this.knownLeases(e.runKey) ?? (tag ? leasesOf(tag) : [newHandoffId()]);
    this.credits.claim({ userId, runKey: e.runKey, ...leaseFields(leases), reason: e.reason, stats: creditStatsOf(e.stats), ...(known ? {} : { local: true }) });
    return award;
  }

  private local(e: RunCreditInput): RunAward | null {
    const award = this.meta.awardRun(e, { ledger: this.userId !== null });
    if (award) this.awards.set(e.runKey, award);
    return award;
  }

  creditOf(runKey: string): CreditState {
    const award = this.awards.get(runKey);
    if (award) return { state: 'credited', award };
    const why = this.refused.get(runKey);
    if (why) return { state: 'refused', why };
    return this.already.has(runKey) ? { state: 'credited', award: null } : { state: 'pending' };
  }

  deferred(runKey: string): boolean {
    return this.creditOf(runKey).state === 'pending' && this.credits.has(runKey);
  }

  private creditQuit(s: RunSnapshot): void {
    const e: RunCreditInput = { runKey: s.runKey, reason: 'quit', stats: s.stats };
    const userId = this.userId;
    const tag = s.account;
    if (!userId) {
      this.meta.awardRun(e, { ledger: false });
      return;
    }
    if (tag && tag.userId !== userId) return;
    if (!tag) this.meta.awardRun(e);
    const leases = this.live?.runKey === s.runKey ? this.live.leases : tag ? leasesOf(tag) : [newHandoffId()];
    this.credits.claim({ userId, runKey: s.runKey, ...leaseFields(leases), reason: 'quit', stats: creditStatsOf(s.stats), ...(tag ? {} : { local: true }) });
  }


  async syncTitle(timeoutMs = 6000): Promise<TitleSync> {
    const userId = this.userId;
    const gen = this.gen;
    if (!userId) return (this.title = { fromAccount: null, newerOnAccount: false, offline: false });
    const offline = (): TitleSync => (gen === this.gen ? (this.title = { ...this.title, offline: true }) : this.title);
    const deadline = Date.now() + timeoutMs;
    let row: ServerSavedRun | null;
    for (;;) {
      if (!(await this.settled(null, false, deadline))) return offline();
      if (gen !== this.gen) return this.title;
      if (this.titleBusy > 0) {
        const left = deadline - Date.now();
        if (left <= 0) return offline();
        await this.nextWake(left);
        continue;
      }
      const epoch = this.titleEpoch;
      try {
        row = await this.api.get();
      } catch {
        return offline();
      }
      if (gen !== this.gen) return this.title;
      if (this.pending === 0 && epoch === this.titleEpoch) break;
    }
    void this.credits.sweep();
    const view: TitleSync = { fromAccount: null, newerOnAccount: false, offline: false };
    const local = this.store.peek();
    const mine = local?.account?.userId === userId ? local.account : null;
    const sameHolder = (lease: string): boolean => !!mine && leasesOf(mine).includes(lease);
    if (this.live && row?.runKey === this.live.runKey && this.live.leases.includes(row.lease)) return (this.title = view);

    if (row?.snapshot && isNewerSnapshot(row.snapshot)) {
      view.newerOnAccount = true;
      return (this.title = view);
    }
    const server = row?.snapshot ? parseRunSnapshot(row.snapshot) : null;
    if (row && server) {
      if (local && local.runKey === row.runKey && sameHolder(row.lease) && local.savedAt > server.savedAt) {
        this.reupload(local);
      } else if (local && local.runKey === row.runKey && local.handoffId === server.handoffId && local.savedAt === server.savedAt && mine?.lease === row.lease) {
        if (!mine.synced) this.store.markSynced(row.runKey, row.lease);
      } else {
        if (local && local.runKey !== row.runKey) this.creditQuit(local);
        const copy: RunSnapshot = { ...server, account: { userId, lease: row.lease, synced: true } };
        this.store.save(copy);
        if (!(local && local.runKey === row.runKey && sameHolder(row.lease))) view.fromAccount = row.runKey;
      }
      return (this.title = view);
    }
    // No stored copy on the server (no row, or a device is playing the Run it holds).
    if (local) {
      if (row && row.runKey === local.runKey && !sameHolder(row.lease)) this.store.clear();
      else if (row && row.runKey === local.runKey) this.reupload(local);
      else if (mine?.synced) this.store.clear();
      else this.reupload(local);
    }
    return (this.title = view);
  }

  private reupload(local: RunSnapshot): void {
    if (!this.userId) return;
    const copy = structuredClone(local);
    const tag = copy.account?.userId === this.userId ? copy.account : null;
    copy.account = { userId: this.userId, lease: tag?.lease ?? newHandoffId(), ...(tag?.prevLease ? { prevLease: tag.prevLease } : {}), synced: false };
    if (!tag) this.store.save(copy);
    this.queue({ kind: 'put', runKey: copy.runKey, snapshot: copy });
  }

  resume(runKey: string, start: (snapshot: RunSnapshot, loadout: KeepsakeRef[]) => void, ready: () => boolean = () => true): Promise<ResumeResult> {
    const shown = this.store.peek();
    if (shown?.runKey !== runKey) return Promise.resolve('lost');
    const startShown = (): boolean => {
      const s = ready() ? this.store.takeIf(runKey) : null;
      if (!s) return false;
      start(s, repairLoadout(s.characterId, s.loadout, this.meta.data.characters[s.characterId]));
      return true;
    };
    return this.locked(() => this.resumeShown(shown, startShown));
  }

  private async resumeShown(shown: RunSnapshot, start: () => boolean): Promise<ResumeResult> {
    const tag = shown.account;
    if (!this.userId || !tag || tag.userId !== this.userId) {
      if (!start()) return 'failed';
      this.live = null;
      return 'mine';
    }
    const gen = this.gen;
    return this.titleAction(() => this.resumeHeld(shown, start, gen));
  }

  private async resumeHeld(shown: RunSnapshot, start: () => boolean, gen: number): Promise<ResumeResult> {
    const settled = await this.settledTag(shown, gen);
    if (typeof settled === 'string') return settled;
    const leases = leasesOf(settled);
    const take = { runKey: shown.runKey, lease: leases[0]!, newLease: leases[1] ?? newHandoffId() };
    try {
      const res = await this.api.take(take);
      if (gen !== this.gen) return 'failed';
      if (!res.taken && !(settled.synced === false && (!res.savedRun || res.savedRun.runKey !== shown.runKey))) {
        if (this.store.peek()?.runKey === shown.runKey) this.store.clear();
        return 'lost';
      }
      if (!start()) {
        this.putBack(shown, take.newLease);
        return 'failed';
      }
      this.live = { runKey: shown.runKey, leases: [take.newLease], confirmed: true, localOnly: false };
      this.know(shown.runKey, this.live.leases);
      return 'mine';
    } catch (err) {
      if (err instanceof SavedRunAuthError || gen !== this.gen) return 'failed';
      if (!start()) return 'failed';
      this.live = { runKey: shown.runKey, leases: [take.lease, take.newLease], confirmed: settled.synced, localOnly: false };
      this.queue({ kind: 'take', runKey: shown.runKey });
      return 'mine';
    }
  }

  private putBack(shown: RunSnapshot, lease: string): void {
    if (!this.userId) return;
    const copy: RunSnapshot = { ...structuredClone(shown), account: { userId: this.userId, lease, synced: false } };
    if (this.store.peek()?.runKey === shown.runKey) this.store.save(copy);
    this.queue({ kind: 'put', runKey: copy.runKey, snapshot: copy });
  }

  abandon(runKey: string, ready: () => boolean = () => true): Promise<AbandonResult> {
    const shown = this.store.peek();
    if (shown?.runKey !== runKey) return Promise.resolve('lost');
    const abandonShown = (): boolean => {
      const s = ready() ? this.store.takeIf(runKey) : null;
      if (s) this.creditQuit(s);
      return s !== null;
    };
    return this.locked(() => this.abandonShown(shown, abandonShown));
  }

  private async abandonShown(shown: RunSnapshot, abandonLocal: () => boolean): Promise<AbandonResult> {
    const tag = shown.account;
    if (!this.userId || !tag || tag.userId !== this.userId) return abandonLocal() ? 'done' : 'failed';
    const gen = this.gen;
    return this.titleAction(async () => {
      const nowTag = await this.settledTag(shown, gen);
      if (typeof nowTag === 'string') return nowTag;
      return abandonLocal() ? 'done' : 'failed';
    });
  }

  private async titleAction<T>(fn: () => Promise<T>): Promise<T> {
    this.titleBusy++;
    this.titleEpoch++;
    try {
      return await fn();
    } finally {
      this.titleBusy--;
      this.titleEpoch++;
      this.wake();
    }
  }

  private async settledTag(shown: RunSnapshot, gen: number): Promise<SnapshotAccountTag | 'lost' | 'failed'> {
    await this.settled(shown.runKey, true);
    if (gen !== this.gen) return 'failed';
    const now = this.store.peek();
    if (now?.runKey !== shown.runKey) return 'lost';
    return now.account?.userId === this.userId ? now.account : shown.account!;
  }


  private queue(op: Op): void {
    const live = this.live?.runKey === op.runKey ? this.live : null;
    this.know(op.runKey, live ? live.leases : op.kind === 'put' && op.snapshot.account ? leasesOf(op.snapshot.account) : []);
    this.ops.delete(op.runKey);
    this.ops.set(op.runKey, op);
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.attempt = 0;
    }
    this.pump();
  }

  private pump(): void {
    if (this.inFlight || this.timer || !this.userId) return;
    const next = this.ops.values().next();
    if (next.done) {
      if (this.sweepAfter) {
        this.sweepAfter = false;
        void this.credits.sweep();
      }
      return;
    }
    const op = next.value;
    this.ops.delete(op.runKey);
    this.inFlight = op;
    const gen = this.gen;
    void this.send(op, gen)
      .then(() => {
        if (gen === this.gen) this.attempt = 0;
      })
      .catch((err: unknown) => {
        if (gen !== this.gen) return;
        if (err instanceof SavedRunAuthError) return; // signed out elsewhere: the Account client will say so
        this.sweepAfter = true;
        if (!this.ops.has(op.runKey)) this.ops.set(op.runKey, op);
        const delay = Math.min(this.maxRetryMs, this.retryMs * 2 ** this.attempt++);
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, delay);
      })
      .finally(() => {
        this.inFlight = null;
        this.pump();
        this.wake();
      });
  }

  private async send(op: Op, gen: number): Promise<void> {
    const live = this.live?.runKey === op.runKey ? this.live : null;
    if (op.kind === 'take') {
      if (!live || live.leases.length < 2) return;
      const [lease, newLease] = live.leases as [string, string];
      const res = await this.api.take({ runKey: op.runKey, lease, newLease });
      if (gen !== this.gen || this.live !== live) return;
      if (res.taken || (!live.confirmed && (!res.savedRun || res.savedRun.runKey !== op.runKey))) {
        live.leases = [newLease];
        live.confirmed = true;
        this.rememberLeases(live);
      } else this.lose(op.runKey, live.leases);
      return;
    }
    const tag = op.snapshot.account;
    if (!tag) return;
    const leases = live ? [...live.leases] : leasesOf(tag);
    const lease = leases[leases.length - 1]!;
    const res = await this.api.put({ runKey: op.runKey, ...leaseFields(leases), snapshot: uploadable(op.snapshot), ledger: true }, this.hidden());
    if (gen !== this.gen) return;
    if (res.ok) {
      if (live && this.live === live) {
        const at = live.leases.indexOf(lease);
        live.leases = at < 0 ? [lease] : live.leases.slice(at);
        if (live.leases.length === 1 && this.ops.get(op.runKey)?.kind === 'take') live.leases.push(newHandoffId());
        live.confirmed = true;
        this.rememberLeases(live);
      }
      this.store.markSynced(op.runKey, lease);
      for (const credit of res.credits) this.credits.apply(credit);
    } else if (res.reason === 'carriedOn') {
      this.lose(op.runKey, leases);
    } else if (live && this.live === live) {
      live.localOnly = true;
    }
  }

  private lose(runKey: string, leases: string[]): void {
    if (this.live?.runKey === runKey) this.live = null;
    this.ops.delete(runKey);
    const local = this.store.peek();
    if (local?.runKey === runKey && local.account && leases.includes(local.account.lease)) this.store.clear();
    for (const fn of this.lostListeners) fn(runKey);
    this.wake();
  }

  flush(): void {
    for (const handoffId of [...this.paused.keys()]) this.writePaused(handoffId);
    if (!this.userId) return;
    for (const op of this.ops.values()) {
      if (op.kind !== 'put' || !op.snapshot.account) continue;
      const live = this.live?.runKey === op.runKey ? this.live : null;
      const leases = live ? live.leases : leasesOf(op.snapshot.account);
      void this.api.put({ runKey: op.runKey, ...leaseFields(leases), snapshot: uploadable(op.snapshot), ledger: true }, true).catch(() => undefined);
    }
    this.credits.flush();
  }
}

let singleton: SavedRuns | null = null;

export function getSavedRuns(meta: SavedRunsMeta): SavedRuns {
  singleton ??= new SavedRuns({ storage: browserStorage(), api: createSavedRunApi(), creditApi: createRunCreditApi(), meta, events: browserStorageEvents() });
  return singleton;
}

export function installSavedRuns(runs: SavedRuns, account: AccountClient): void {
  account.subscribe((s) => runs.setUser(s.status === 'signedIn' ? (s.user?.id ?? null) : null));
  account.onDeleted((userId) => runs.forgetAccount(userId));
  if (typeof window === 'undefined') return;
  window.addEventListener('pagehide', () => runs.flush());
  window.addEventListener('online', () => runs.credits.replay());
}
