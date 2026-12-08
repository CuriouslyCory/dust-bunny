import { parseLoadout } from './keepsakes.js';

export const SNAPSHOT_VERSION = 1;

/**
 * Body cap for `PUT /api/saved-run`. Measured: a snapshot is about 1.3–1.6 KB, and the list of
 * absorbed fixed Debris placements adds at most ~2.5 KB (the Solar System's 661, all absorbed), so
 * a Run through every Area stays under 8 KB. The cap leaves room and stays well under the 64 KB a
 * `keepalive` request may carry.
 */
export const MAX_SAVED_RUN_BYTES = 32_768;

const MAX_ID_LENGTH = 200;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function isSavedRunId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH;
}

export function snapshotVersion(raw: unknown): number | null {
  return isObj(raw) && Number.isInteger(raw.version) && (raw.version as number) >= 1 ? (raw.version as number) : null;
}

export function isNewerSnapshot(raw: unknown): boolean {
  const v = snapshotVersion(raw);
  return v !== null && v > SNAPSHOT_VERSION;
}

const MIGRATIONS: Record<number, (s: Record<string, unknown>) => Record<string, unknown>> = {};

export function migrateRunSnapshot(raw: unknown): Record<string, unknown> | null {
  const v = snapshotVersion(raw);
  if (v === null || !isObj(raw)) return null;
  if (v >= SNAPSHOT_VERSION) return raw;
  let s: Record<string, unknown> = structuredClone(raw);
  for (let at = v; at < SNAPSHOT_VERSION; at++) {
    const step = MIGRATIONS[at];
    if (!step) return null;
    s = { ...step(s), version: at + 1 };
  }
  return s;
}

export interface SavedRunUpload {
  runKey: string;
  lease: string;
  prevLease?: string;
  snapshot: Record<string, unknown>;
  version: number;
  ledger?: boolean;
}

export type SavedRunCheck<T> = { ok: true; value: T } | { ok: false; message: string; field?: string };

const fail = (message: string, field?: string): { ok: false; message: string; field?: string } => ({ ok: false, message, field });

export function validateSavedRunUpload(body: unknown): SavedRunCheck<SavedRunUpload> {
  if (!isObj(body)) return fail('Body must be an object.');
  if (!isSavedRunId(body.runKey)) return fail('runKey must be a non-empty string.', 'runKey');
  if (!isSavedRunId(body.lease)) return fail('lease must be a non-empty string.', 'lease');
  if (body.prevLease !== undefined && !isSavedRunId(body.prevLease)) return fail('prevLease must be a non-empty string.', 'prevLease');
  if (body.ledger !== undefined && typeof body.ledger !== 'boolean') return fail('ledger must be a boolean.', 'ledger');
  const version = snapshotVersion(body.snapshot);
  if (version === null) return fail('snapshot must be a Run snapshot with a version.', 'snapshot');
  const snapshot = migrateRunSnapshot(body.snapshot);
  if (!snapshot) return fail(`snapshot version ${version} can't be read.`, 'snapshot');
  if (snapshot.runKey !== undefined && snapshot.runKey !== body.runKey) return fail("snapshot.runKey doesn't match runKey.", 'snapshot.runKey');
  if (version <= SNAPSHOT_VERSION) {
    if (typeof snapshot.characterId !== 'string') return fail('snapshot.characterId must be a string.', 'snapshot.characterId');
    if (typeof snapshot.savedAt !== 'number' || !Number.isFinite(snapshot.savedAt)) return fail('snapshot.savedAt must be a number.', 'snapshot.savedAt');
    if (!isObj(snapshot.stats)) return fail('snapshot.stats must be an object.', 'snapshot.stats');
    if (parseLoadout(snapshot.characterId, snapshot.loadout) === null) return fail('snapshot.loadout is not a valid Loadout.', 'snapshot.loadout');
  }
  return {
    ok: true,
    value: {
      runKey: body.runKey,
      lease: body.lease,
      ...(body.prevLease !== undefined ? { prevLease: body.prevLease as string } : {}),
      snapshot,
      version: Math.max(version, SNAPSHOT_VERSION),
      ...(body.ledger === true ? { ledger: true } : {}),
    },
  };
}

export interface SavedRunClaim {
  runKey: string;
  lease: string;
  newLease?: string;
  prevLease?: string;
}

export function validateSavedRunClaim(body: unknown, needNewLease: boolean): SavedRunCheck<SavedRunClaim> {
  if (!isObj(body)) return fail('Body must be an object.');
  if (!isSavedRunId(body.runKey)) return fail('runKey must be a non-empty string.', 'runKey');
  if (!isSavedRunId(body.lease)) return fail('lease must be a non-empty string.', 'lease');
  if (needNewLease && !isSavedRunId(body.newLease)) return fail('newLease must be a non-empty string.', 'newLease');
  if (body.prevLease !== undefined && !isSavedRunId(body.prevLease)) return fail('prevLease must be a non-empty string.', 'prevLease');
  return {
    ok: true,
    value: {
      runKey: body.runKey,
      lease: body.lease,
      ...(needNewLease ? { newLease: body.newLease as string } : {}),
      ...(body.prevLease !== undefined ? { prevLease: body.prevLease as string } : {}),
    },
  };
}

export interface ServerSavedRun {
  runKey: string;
  lease: string;
  version: number | null;
  snapshot: Record<string, unknown> | null;
  updatedAt: string;
}
