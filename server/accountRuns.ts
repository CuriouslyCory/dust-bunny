import { pickCreditStats, salvageCreditStats, type CreditStats, type RunCredit, type RunCreditClaim, type RunCreditReason } from '../src/shared/runCredit.js';
import { migrateRunSnapshot, type SavedRunUpload, type ServerSavedRun } from '../src/shared/savedRun.js';

export const HOLDER_RETENTION_DAYS = 90;
export const HOLDER_KEEP = 200;
export const CREDIT_RATE_LIMIT = { max: 30, windowSec: 600 };
export const CREDIT_KEEP = 1000;


export interface SlotRow {
  runKey: string;
  lease: string;
  snapshot: Record<string, unknown> | null;
  version: number | null;
  ended: boolean;
  updatedAt: Date | string;
}

export type SlotWrite = Omit<SlotRow, 'updatedAt'>;

export interface HolderRow {
  lease: string;
  ended: boolean;
}

export interface NewCredit {
  runKey: string;
  lease: string | null;
  reason: RunCreditReason;
  stats: CreditStats;
}

export interface AccountRunRows {
  slot(): Promise<SlotRow | null>;
  writeSlot(slot: SlotWrite): Promise<void>;
  holder(runKey: string): Promise<HolderRow | null>;
  writeHolder(runKey: string, holder: HolderRow): Promise<void>;
  pruneHolders(days: number, keep: number): Promise<void>;
  credit(runKey: string): Promise<RunCredit | null>;
  insertCredit(credit: NewCredit): Promise<RunCredit | null>;
  recentCredits(windowSec: number): Promise<{ count: number; oldest: Date | null }>;
  pruneCredits(keep: number): Promise<void>;
  credits(limit: number): Promise<RunCredit[]>;
}

export interface AccountRunStore {
  write<T>(userId: string, fn: (rows: AccountRunRows) => Promise<T>): Promise<T>;
  read<T>(userId: string, fn: (rows: AccountRunRows) => Promise<T>): Promise<T>;
}


export type StoreResult =
  | { ok: true; replaced: { runKey: string; snapshot: Record<string, unknown> } | null; credits: RunCredit[] }
  | { ok: false; reason: 'run_ended' | 'carried_on' | 'newer_saved_run' };

export type TakeResult =
  | { ok: true; snapshot: Record<string, unknown> | null; version: number | null }
  | { ok: false; reason: 'carried_on'; savedRun: ServerSavedRun | null };

export interface EndResult {
  ok: true;
  deleted: boolean;
  snapshot: Record<string, unknown> | null;
}

export type ClaimResult =
  | { ok: true; credit: RunCredit; created: boolean }
  | { ok: false; reason: 'run_ended' | 'carried_on' }
  | { ok: false; reason: 'rate_limited'; retryAfterSec: number };

export interface ServerAccountRuns {
  savedRun(userId: string): Promise<ServerSavedRun | null>;
  store(userId: string, upload: SavedRunUpload): Promise<StoreResult>;
  take(userId: string, body: { runKey: string; lease: string; newLease: string }): Promise<TakeResult>;
  end(userId: string, body: { runKey: string; lease: string; prevLease?: string }): Promise<EndResult>;
  claim(userId: string, claim: RunCreditClaim): Promise<ClaimResult>;
  credits(userId: string, limit: number): Promise<RunCredit[]>;
}

function readSnapshot(raw: Record<string, unknown> | null): Record<string, unknown> | null {
  return raw === null ? null : migrateRunSnapshot(raw);
}

function toSavedRun(slot: SlotRow): ServerSavedRun {
  const snapshot = readSnapshot(slot.snapshot);
  return {
    runKey: slot.runKey,
    lease: slot.lease,
    version: snapshot ? (slot.version ?? null) : null,
    snapshot,
    updatedAt: new Date(slot.updatedAt).toISOString(),
  };
}

const holds = (lease: string, caller: { lease: string; prevLease?: string | undefined }): boolean => lease === caller.lease || lease === caller.prevLease;

function holderRefusal(holder: HolderRow | null, caller: { lease: string; prevLease?: string | undefined }): 'run_ended' | 'carried_on' | null {
  if (holder?.ended) return 'run_ended';
  if (holder && !holds(holder.lease, caller)) return 'carried_on';
  return null;
}

function slotRefusal(slot: SlotRow, caller: { lease: string; prevLease?: string | undefined }): 'run_ended' | 'carried_on' | null {
  if (slot.ended) return 'run_ended';
  if (!holds(slot.lease, caller)) return 'carried_on';
  return null;
}

async function endOnEmptySlot(rows: AccountRunRows, slot: SlotRow | null, runKey: string, lease: string): Promise<void> {
  if (slot && !(slot.ended && slot.runKey !== runKey)) return;
  await rows.writeSlot({ runKey, lease, snapshot: null, version: null, ended: true });
}

const pruneHolders = (rows: AccountRunRows): Promise<void> => rows.pruneHolders(HOLDER_RETENTION_DAYS, HOLDER_KEEP);

async function recordCredit(rows: AccountRunRows, credit: NewCredit): Promise<{ credit: RunCredit; created: boolean }> {
  const inserted = await rows.insertCredit(credit);
  if (inserted) {
    await rows.pruneCredits(CREDIT_KEEP);
    return { credit: inserted, created: true };
  }
  const existing = await rows.credit(credit.runKey);
  if (!existing) throw new Error('run_credits: insert did nothing and no row found');
  return { credit: existing, created: false };
}

async function creditRateWait(rows: AccountRunRows, now: number): Promise<number | null> {
  const recent = await rows.recentCredits(CREDIT_RATE_LIMIT.windowSec);
  if (recent.count < CREDIT_RATE_LIMIT.max) return null;
  const oldest = recent.oldest ? new Date(recent.oldest).getTime() : now;
  return Math.max(1, Math.ceil((oldest + CREDIT_RATE_LIMIT.windowSec * 1000 - now) / 1000));
}

export interface AccountRunsOptions {
  now?: () => number;
}

export function createAccountRuns(store: AccountRunStore, opts: AccountRunsOptions = {}): ServerAccountRuns {
  const now = opts.now ?? Date.now;
  return {
    savedRun: (userId) =>
      store.read(userId, async (rows) => {
        const slot = await rows.slot();
        return slot && !slot.ended ? toSavedRun(slot) : null;
      }),

    store: (userId, upload) =>
      store.write(userId, async (rows): Promise<StoreResult> => {
        const { runKey, lease, snapshot, version, ledger } = upload;
        if (await rows.credit(runKey)) return { ok: false, reason: 'run_ended' };
        const holder = await rows.holder(runKey);
        const byHolder = holderRefusal(holder, upload);
        if (byHolder) return { ok: false, reason: byHolder };
        const old = await rows.slot();
        if (old && old.runKey === runKey) {
          const bySlot = slotRefusal(old, upload);
          if (bySlot) return { ok: false, reason: bySlot };
        } else if (old && old.snapshot !== null && (old.version ?? 0) > version) {
          return { ok: false, reason: 'newer_saved_run' };
        }
        await rows.writeSlot({ runKey, lease, snapshot, version, ended: false });
        await rows.writeHolder(runKey, { lease, ended: false });
        await pruneHolders(rows);
        if (!old) return { ok: true, replaced: null, credits: [] };
        const replacedSnapshot = old.runKey !== runKey && old.snapshot !== null ? readSnapshot(old.snapshot) : null;
        const replaced = replacedSnapshot ? { runKey: old.runKey, snapshot: replacedSnapshot } : null;
        const credits: RunCredit[] = [];
        if (replaced) {
          await rows.writeHolder(old.runKey, { lease: old.lease, ended: true });
          if (ledger) {
            const stats = pickCreditStats(replacedSnapshot?.stats) ?? salvageCreditStats(replacedSnapshot?.stats);
            credits.push((await recordCredit(rows, { runKey: old.runKey, lease: old.lease, reason: 'quit', stats })).credit);
          }
        }
        return { ok: true, replaced, credits };
      }),

    take: (userId, { runKey, lease, newLease }) =>
      store.write(userId, async (rows): Promise<TakeResult> => {
        const slot = await rows.slot();
        const takeable = slot !== null && slot.runKey === runKey && holds(slot.lease, { lease, prevLease: newLease }) && !slot.ended && !(await rows.credit(runKey));
        if (!takeable) return { ok: false, reason: 'carried_on', savedRun: slot ? toSavedRun(slot) : null };
        await rows.writeSlot({ runKey, lease: newLease, snapshot: null, version: null, ended: false });
        const holder = await rows.holder(runKey);
        await rows.writeHolder(runKey, { lease: newLease, ended: holder?.ended ?? false });
        const snapshot = readSnapshot(slot.snapshot);
        return { ok: true, snapshot, version: snapshot ? slot.version : null };
      }),

    end: (userId, { runKey, lease, prevLease }) =>
      store.write(userId, async (rows): Promise<EndResult> => {
        const slot = await rows.slot();
        const inSlot = slot !== null && slot.runKey === runKey && holds(slot.lease, { lease, prevLease }) && !slot.ended;
        if (inSlot) await rows.writeSlot({ runKey, lease: slot.lease, snapshot: null, version: null, ended: true });
        const holder = await rows.holder(runKey);
        if (inSlot || (holder !== null && !holder.ended && holds(holder.lease, { lease, prevLease }))) {
          await rows.writeHolder(runKey, { lease, ended: true });
          await pruneHolders(rows);
          return { ok: true, deleted: true, snapshot: inSlot ? readSnapshot(slot.snapshot) : null };
        }
        await endOnEmptySlot(rows, slot, runKey, lease);
        if (!holder) {
          await rows.writeHolder(runKey, { lease, ended: true });
          await pruneHolders(rows);
        }
        return { ok: true, deleted: false, snapshot: null };
      }),

    claim: (userId, claim) =>
      store.write(userId, async (rows): Promise<ClaimResult> => {
        const { runKey, lease, reason, stats } = claim;
        const existing = await rows.credit(runKey);
        if (existing) return { ok: true, credit: existing, created: false };
        const byHolder = holderRefusal(await rows.holder(runKey), claim);
        if (byHolder) return { ok: false, reason: byHolder };
        const wait = await creditRateWait(rows, now());
        if (wait !== null) return { ok: false, reason: 'rate_limited', retryAfterSec: wait };
        const slot = await rows.slot();
        if (slot && slot.runKey === runKey) {
          const bySlot = slotRefusal(slot, claim);
          if (bySlot) return { ok: false, reason: bySlot };
          await rows.writeSlot({ runKey, lease: slot.lease, snapshot: null, version: null, ended: true });
        } else {
          await endOnEmptySlot(rows, slot, runKey, lease);
        }
        await rows.writeHolder(runKey, { lease, ended: true });
        await pruneHolders(rows);
        return { ok: true, ...(await recordCredit(rows, { runKey, lease, reason, stats })) };
      }),

    credits: (userId, limit) => store.read(userId, (rows) => rows.credits(limit)),
  };
}
