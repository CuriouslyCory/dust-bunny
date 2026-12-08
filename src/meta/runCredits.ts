import { pickCreditStats, RUN_CREDIT_LIST_LIMIT, type CreditStats, type RunCredit, type RunCreditReason } from '../shared/runCredit';
import { createJsonCaller, SavedRunAuthError, type JsonCallerOptions } from './accountHttp';
import { fluffForRun } from './fluff';
import type { MetaProgress, RunAward } from './meta';
import type { KeyValueStorage, SaveStorageEvent, StorageEventSource } from './save';
import { type VersionedFormat, VersionedStore } from './versionedStore';
import { apiUrl } from '../platform';

export const RUN_CREDITS_KEY = 'dust-bunny:run-credits:v1';
export const RUN_CREDITS_VERSION = 1;
export const SETTLED_CLAIMS_MAX = 20;

export interface PendingClaim {
  userId: string;
  runKey: string;
  lease: string;
  prevLease?: string;
  reason: RunCreditReason;
  stats: CreditStats;
  at: number;
  local?: boolean;
}

export type ClaimBody = Pick<PendingClaim, 'runKey' | 'lease' | 'prevLease' | 'reason' | 'stats'>;

export interface SettledClaim {
  userId: string;
  runKey: string;
  reason: RunCreditReason;
  fluff: number;
  outcome: 'credited' | 'carriedOn' | 'elsewhere' | 'rejected';
  at: number;
}

export type ClaimResult = { ok: true; credit: RunCredit | null; created: boolean } | { ok: false; reason: 'carriedOn' | 'runEnded' | 'rejected' };

export interface RunCreditApi {
  claim(body: ClaimBody, keepalive?: boolean): Promise<ClaimResult>;
  list(limit?: number): Promise<RunCredit[]>;
}

export function createRunCreditApi(opts: JsonCallerOptions & { baseUrl?: string } = {}): RunCreditApi {
  const baseUrl = opts.baseUrl ?? apiUrl('/api/run-credit');
  const call = createJsonCaller(opts);
  const toCredit = (raw: unknown): RunCredit | null => {
    const r = raw as Partial<RunCredit> | null;
    const stats = pickCreditStats(r?.stats);
    if (!r || typeof r.runKey !== 'string' || typeof r.reason !== 'string' || !stats) return null;
    return { id: Number(r.id), runKey: r.runKey, reason: r.reason, stats, creditedAt: String(r.creditedAt ?? '') };
  };
  return {
    async claim(body, keepalive = false) {
      const r = await call('POST', baseUrl, body, keepalive);
      if (r.status === 200) return { ok: true, credit: toCredit(r.body.credit), created: r.body.created === true };
      if (r.status === 409) return { ok: false, reason: r.body.error === 'run_ended' ? 'runEnded' : 'carriedOn' };
      return { ok: false, reason: 'rejected' };
    },
    async list(limit = RUN_CREDIT_LIST_LIMIT) {
      const r = await call('GET', `${baseUrl}?limit=${limit}`);
      if (r.status !== 200) throw new SavedRunAuthError(`run-credit ${r.status}`);
      const raw = Array.isArray(r.body.credits) ? (r.body.credits as unknown[]) : [];
      return raw.map(toCredit).filter((c): c is RunCredit => c !== null);
    },
  };
}

export interface CreditOutcome {
  runKey: string;
  reason: RunCreditReason;
  fluff: number;
  award: RunAward | null;
  already?: boolean;
  refused?: 'carriedOn' | 'elsewhere' | 'rejected';
}

export interface RunCreditQueueOptions {
  api: RunCreditApi;
  storage: KeyValueStorage | null;
  events?: StorageEventSource | null;
  meta: Pick<MetaProgress, 'awardRun' | 'credited' | 'creditedRunsKnown'> & Partial<Pick<MetaProgress, 'pinCreditedRuns'>>;
  retryMs?: number;
  maxRetryMs?: number;
}

interface StoredClaims {
  version: number;
  claims: PendingClaim[];
  settled: SettledClaim[];
}

type ClaimsFile = Pick<StoredClaims, 'claims' | 'settled'>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isReason = (v: unknown): v is RunCreditReason => v === 'died' || v === 'victory' || v === 'quit';

function readClaim(raw: unknown): PendingClaim | null {
  if (!isObj(raw)) return null;
  const stats = pickCreditStats(raw.stats);
  if (typeof raw.userId !== 'string' || typeof raw.runKey !== 'string' || typeof raw.lease !== 'string' || !stats) return null;
  if (!isReason(raw.reason)) return null;
  return {
    userId: raw.userId,
    runKey: raw.runKey,
    lease: raw.lease,
    ...(typeof raw.prevLease === 'string' ? { prevLease: raw.prevLease } : {}),
    reason: raw.reason,
    stats,
    at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : 0,
    ...(raw.local === true ? { local: true } : {}),
  };
}

function readSettled(raw: unknown): SettledClaim | null {
  if (!isObj(raw)) return null;
  if (typeof raw.userId !== 'string' || typeof raw.runKey !== 'string' || !isReason(raw.reason)) return null;
  const outcome = raw.outcome;
  if (outcome !== 'credited' && outcome !== 'carriedOn' && outcome !== 'elsewhere' && outcome !== 'rejected') return null;
  return {
    userId: raw.userId,
    runKey: raw.runKey,
    reason: raw.reason,
    fluff: typeof raw.fluff === 'number' && Number.isFinite(raw.fluff) ? raw.fluff : 0,
    outcome,
    at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : 0,
  };
}

const CLAIMS_FORMAT: VersionedFormat<ClaimsFile> = {
  key: RUN_CREDITS_KEY,
  version: RUN_CREDITS_VERSION,
  empty: () => ({ claims: [], settled: [] }),
  parse: (o, version) =>
    version > RUN_CREDITS_VERSION
      ? { claims: [], settled: [] }
      : {
          claims: Array.isArray(o.claims) ? (o.claims as unknown[]).map(readClaim).filter((c): c is PendingClaim => c !== null) : [],
          settled: Array.isArray(o.settled) ? (o.settled as unknown[]).map(readSettled).filter((s): s is SettledClaim => s !== null) : [],
        },
  serialize: (file): StoredClaims => ({ version: RUN_CREDITS_VERSION, claims: file.claims, settled: file.settled.slice(-SETTLED_CLAIMS_MAX) }),
};

const sameClaim =(a: Pick<PendingClaim, 'userId' | 'runKey'>, b: Pick<PendingClaim, 'userId' | 'runKey'>): boolean => a.userId === b.userId && a.runKey === b.runKey;

export class RunCreditQueue {
  private userId: string | null = null;
  private gen = 0;
  private readonly file: VersionedStore<ClaimsFile>;
  private sending = false;
  private stopped = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private needsSweep = false;
  private sweeping: Promise<void> | null = null;
  private listeners = new Set<(o: CreditOutcome) => void>();
  private waiters: (() => void)[] = [];
  private watching = new Map<string, RunCreditReason>();
  private announced = new Set<string>();
  private readonly api: RunCreditApi;
  private readonly storage: KeyValueStorage | null;
  private readonly meta: RunCreditQueueOptions['meta'];
  private readonly retryMs: number;
  private readonly maxRetryMs: number;
  private readonly offEvents: () => void = () => undefined;

  constructor(opts: RunCreditQueueOptions) {
    this.api = opts.api;
    this.storage = opts.storage;
    this.file = new VersionedStore(opts.storage, CLAIMS_FORMAT);
    this.meta = opts.meta;
    this.retryMs = opts.retryMs ?? 1000;
    this.maxRetryMs = opts.maxRetryMs ?? 30_000;
    opts.meta.pinCreditedRuns?.(() => this.read().claims.map((c) => c.runKey));
    if (opts.events && opts.storage) {
      const onStorage = (e: SaveStorageEvent) => {
        if (e.key !== null && e.key !== RUN_CREDITS_KEY) return;
        if (e.storageArea != null && e.storageArea !== this.storage) return;
        this.heard();
      };
      opts.events.addEventListener('storage', onStorage);
      this.offEvents = () => opts.events?.removeEventListener('storage', onStorage);
    }
  }

  dispose(): void {
    this.offEvents();
  }


  private read(): ClaimsFile {
    return this.file.read().value;
  }

  private write(file: ClaimsFile): void {
    this.file.write(file);
  }

  private change(fn: (file: ClaimsFile) => ClaimsFile): void {
    this.write(fn(this.read()));
  }

  private mine(): PendingClaim[] {
    const userId = this.userId;
    if (!userId) return [];
    return this.read()
      .claims.filter((c) => c.userId === userId)
      .sort((a, b) => a.at - b.at);
  }


  setUser(userId: string | null): void {
    if (userId === this.userId) return;
    this.userId = userId;
    this.gen++;
    this.watching.clear();
    this.announced.clear();
    this.replay();
  }

  forget(userId: string): void {
    this.change((file) => ({ claims: file.claims.filter((c) => c.userId !== userId), settled: file.settled.filter((s) => s.userId !== userId) }));
  }

  get pending(): number {
    return this.mine().length;
  }

  has(runKey: string): boolean {
    return this.mine().some((c) => c.runKey === runKey);
  }

  claim(c: Omit<PendingClaim, 'at'> & { at?: number }): void {
    const claim: PendingClaim = { ...c, at: c.at ?? Date.now() };
    this.change((file) => ({ claims: [...file.claims.filter((x) => !sameClaim(x, claim)), claim], settled: file.settled.filter((s) => !sameClaim(s, claim)) }));
    if (claim.userId === this.userId) {
      this.watching.set(claim.runKey, claim.reason);
      this.announced.delete(claim.runKey);
    }
    this.replay();
  }

  replay(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.attempt = 0;
    this.stopped = false;
    this.pump();
  }

  private pump(): void {
    if (this.sending || this.timer || this.stopped || !this.userId) return;
    const next = this.mine()[0];
    if (!next) {
      if (this.needsSweep) {
        this.needsSweep = false;
        void this.sweep();
      }
      this.wake();
      return;
    }
    this.watching.set(next.runKey, next.reason);
    this.sending = true;
    const gen = this.gen;
    void this.send(next, gen)
      .then((outcome) => {
        if (gen !== this.gen) return;
        if (outcome === 'retry') {
          this.needsSweep = true;
          const delay = Math.min(this.maxRetryMs, this.retryMs * 2 ** this.attempt++);
          this.timer = setTimeout(() => {
            this.timer = null;
            this.pump();
          }, delay);
        } else if (outcome === 'done') this.attempt = 0;
        else this.stopped = true; // signed out elsewhere: the Account client will say so (setUser replays)
      })
      .finally(() => {
        this.sending = false;
        if (!this.timer) this.pump();
        this.wake();
      });
  }

  private async send(c: PendingClaim, gen: number): Promise<'done' | 'retry' | 'stop'> {
    let res: ClaimResult;
    try {
      res = await this.api.claim({ runKey: c.runKey, lease: c.lease, ...(c.prevLease ? { prevLease: c.prevLease } : {}), reason: c.reason, stats: c.stats });
    } catch (err) {
      return err instanceof SavedRunAuthError ? 'stop' : 'retry';
    }
    if (gen !== this.gen) return 'done';
    let outcome: CreditOutcome;
    if (res.ok) {
      const credit = res.credit ?? { id: 0, runKey: c.runKey, reason: c.reason, stats: c.stats, creditedAt: '' };
      if (!res.credit) console.warn(`[run-credits] the ledger row for ${c.runKey} isn't readable by this build: applied from the claim`);
      const applicable = res.created || this.meta.creditedRunsKnown();
      const award = applicable ? this.meta.awardRun({ runKey: credit.runKey, reason: credit.reason, stats: credit.stats }, { countUniverse: !c.local }) : null;
      outcome = { runKey: c.runKey, reason: credit.reason, fluff: fluffForRun(credit.reason, credit.stats), award, ...(award ? {} : { already: true }) };
    } else {
      if (res.reason === 'rejected') console.error(`[run-credits] claim for ${c.runKey} rejected by the server (400): not credited; the claim is dropped`, c);
      outcome = { runKey: c.runKey, reason: c.reason, fluff: 0, award: null, refused: res.reason === 'runEnded' ? 'elsewhere' : res.reason === 'rejected' ? 'rejected' : 'carriedOn' };
    }
    const settled: SettledClaim = { userId: c.userId, runKey: c.runKey, reason: outcome.reason, fluff: outcome.fluff, outcome: res.ok ? 'credited' : (outcome.refused as SettledClaim['outcome']), at: Date.now() };
    this.change((file) => ({ claims: file.claims.filter((x) => !(sameClaim(x, c) && x.at === c.at)), settled: [...file.settled.filter((s) => !sameClaim(s, c)), settled] }));
    this.notify(outcome);
    return 'done';
  }

  private heard(): void {
    const userId = this.userId;
    if (!userId || this.file.inMemory) return;
    const file = this.read();
    for (const [runKey, reason] of this.watching) {
      if (this.announced.has(runKey) || file.claims.some((c) => c.userId === userId && c.runKey === runKey)) continue;
      const s = file.settled.find((x) => x.userId === userId && x.runKey === runKey);
      if (s) {
        this.notify(s.outcome === 'credited' ? { runKey, reason: s.reason, fluff: s.fluff, award: null, already: true } : { runKey, reason: s.reason, fluff: 0, award: null, refused: s.outcome });
      } else if (this.meta.credited(runKey)) {
        this.notify({ runKey, reason, fluff: 0, award: null, already: true });
      }
    }
    this.wake();
  }

  apply(credit: RunCredit): RunAward | null {
    const award = this.meta.awardRun({ runKey: credit.runKey, reason: credit.reason, stats: credit.stats }, { countUniverse: false });
    if (award) this.notify({ runKey: credit.runKey, reason: credit.reason, fluff: award.fluff, award });
    return award;
  }

  sweep(): Promise<void> {
    if (!this.userId || !this.meta.creditedRunsKnown()) return Promise.resolve();
    if (this.sweeping) return this.sweeping;
    const gen = this.gen;
    this.sweeping = (async () => {
      try {
        const credits = await this.api.list();
        if (gen !== this.gen || !this.meta.creditedRunsKnown()) return;
        for (const c of [...credits].reverse()) if (!this.has(c.runKey)) this.apply(c);
      } catch {
      } finally {
        this.sweeping = null;
        this.wake();
      }
    })();
    return this.sweeping;
  }

  flush(): void {
    for (const c of this.mine()) {
      void this.api.claim({ runKey: c.runKey, lease: c.lease, ...(c.prevLease ? { prevLease: c.prevLease } : {}), reason: c.reason, stats: c.stats }, true).catch(() => undefined);
    }
  }

  onCredit(fn: (o: CreditOutcome) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(o: CreditOutcome): void {
    if (!o.award && this.announced.has(o.runKey)) return;
    this.announced.add(o.runKey);
    for (const fn of this.listeners) fn(o);
  }

  async idle(): Promise<void> {
    while (this.sending || this.sweeping || (this.pending > 0 && !this.timer && !this.stopped)) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  private wake(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }
}
