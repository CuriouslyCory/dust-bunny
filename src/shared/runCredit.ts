import { SCORE_TIER_MIN_RADII } from './score.js';

export type RunCreditReason = 'died' | 'victory' | 'quit';

export const MAX_RUN_CREDIT_BYTES = 8_192;
export const RUN_CREDIT_LIST_LIMIT = 20;
export const RUN_CREDIT_LIST_MAX = 50;
export const CREDITED_RUNS_MAX = 100;
export const MAX_RUN_KEY_LENGTH = 128;
/**
 * Bounds on the stats subset (they stop garbage, not cheating: the game runs on the client). Radii
 * are real centimetres, so the ceiling is the Universe's last tier start times ten (the same as
 * `PROGRESS_BOUNDS.bestRadius`): a Galaxy Run passes 1e20 and a Universe Run 2.8e25.
 */
export const CREDIT_STATS_BOUNDS = {
  tier: 100,
  count: 100_000_000,
  radius: SCORE_TIER_MIN_RADII[SCORE_TIER_MIN_RADII.length - 1]! * 10,
  areas: 16,
  id: 40,
} as const;

/** One Area of the Run, as `fluffRadiusTerm` (src/meta/fluff.ts) reads it. */
export interface CreditAreaStats {
  area: string;
  radiusIn: number;
  maxRadius: number;
  debrisAbsorbed: number;
  cleared: boolean;
}

export interface CreditStats {
  characterId?: string;
  difficulty?: string;
  maxRadius: number;
  debrisAbsorbed: number;
  tierReached: number;
  area?: string;
  houseCleared?: boolean;
  neighborhoodCleared?: boolean;
  cityCleared?: boolean;
  regionCleared?: boolean;
  continentCleared?: boolean;
  globeCleared?: boolean;
  solarSystemCleared?: boolean;
  galaxyCleared?: boolean;
  universeCleared?: boolean;
  areas?: CreditAreaStats[];
}

const CLEARED_FLAGS = ['houseCleared', 'neighborhoodCleared', 'cityCleared', 'regionCleared', 'continentCleared', 'globeCleared', 'solarSystemCleared', 'galaxyCleared', 'universeCleared'] as const;

export interface RunCreditClaim {
  runKey: string;
  lease: string;
  prevLease?: string;
  reason: RunCreditReason;
  stats: CreditStats;
}

export interface RunCredit {
  id: number;
  runKey: string;
  reason: RunCreditReason;
  stats: CreditStats;
  creditedAt: string;
}

export type RunCreditCheck<T> = { ok: true; value: T } | { ok: false; message: string; field?: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
const fail = (message: string, field?: string): { ok: false; message: string; field?: string } => ({ ok: false, message, field });

export function isRunKey(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_RUN_KEY_LENGTH;
}

export function isRunCreditReason(v: unknown): v is RunCreditReason {
  return v === 'died' || v === 'victory' || v === 'quit';
}

export function pickCreditStats(raw: unknown): CreditStats | null {
  if (!isObj(raw)) return null;
  if (!isNum(raw.maxRadius, CREDIT_STATS_BOUNDS.radius) || !isNum(raw.debrisAbsorbed, CREDIT_STATS_BOUNDS.count) || !isNum(raw.tierReached, CREDIT_STATS_BOUNDS.tier)) return null;
  const out: CreditStats = { maxRadius: raw.maxRadius, debrisAbsorbed: raw.debrisAbsorbed, tierReached: raw.tierReached };
  const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= CREDIT_STATS_BOUNDS.id;
  if (id(raw.characterId)) out.characterId = raw.characterId;
  if (id(raw.difficulty)) out.difficulty = raw.difficulty;
  if (id(raw.area)) out.area = raw.area;
  for (const flag of CLEARED_FLAGS) if (raw[flag] === true) out[flag] = true;
  if (Array.isArray(raw.areas)) {
    if (raw.areas.length > CREDIT_STATS_BOUNDS.areas) return null;
    const areas: CreditAreaStats[] = [];
    for (const a of raw.areas as unknown[]) {
      if (!isObj(a) || !id(a.area)) return null;
      if (!isNum(a.radiusIn, CREDIT_STATS_BOUNDS.radius) || !isNum(a.maxRadius, CREDIT_STATS_BOUNDS.radius) || !isNum(a.debrisAbsorbed, CREDIT_STATS_BOUNDS.count)) return null;
      areas.push({ area: a.area, radiusIn: a.radiusIn, maxRadius: a.maxRadius, debrisAbsorbed: a.debrisAbsorbed, cleared: a.cleared === true });
    }
    out.areas = areas;
  }
  return out;
}

export function salvageCreditStats(raw: unknown): CreditStats {
  const src = isObj(raw) ? raw : {};
  const num = (v: unknown, max: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : 0);
  const out: CreditStats = {
    maxRadius: num(src.maxRadius, CREDIT_STATS_BOUNDS.radius),
    debrisAbsorbed: num(src.debrisAbsorbed, CREDIT_STATS_BOUNDS.count),
    tierReached: num(src.tierReached, CREDIT_STATS_BOUNDS.tier),
  };
  const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= CREDIT_STATS_BOUNDS.id;
  if (id(src.characterId)) out.characterId = src.characterId;
  if (id(src.difficulty)) out.difficulty = src.difficulty;
  if (id(src.area)) out.area = src.area;
  for (const flag of CLEARED_FLAGS) if (src[flag] === true) out[flag] = true;
  if (Array.isArray(src.areas)) {
    const areas: CreditAreaStats[] = [];
    for (const a of src.areas as unknown[]) {
      if (areas.length === CREDIT_STATS_BOUNDS.areas) break;
      if (!isObj(a) || !id(a.area)) continue;
      areas.push({ area: a.area, radiusIn: num(a.radiusIn, CREDIT_STATS_BOUNDS.radius), maxRadius: num(a.maxRadius, CREDIT_STATS_BOUNDS.radius), debrisAbsorbed: num(a.debrisAbsorbed, CREDIT_STATS_BOUNDS.count), cleared: a.cleared === true });
    }
    if (areas.length) out.areas = areas;
  }
  return out;
}

export function validateRunCreditClaim(body: unknown): RunCreditCheck<RunCreditClaim> {
  if (!isObj(body)) return fail('Body must be an object.');
  if (!isRunKey(body.runKey)) return fail('runKey must be a non-empty string.', 'runKey');
  if (!isRunKey(body.lease)) return fail('lease must be a non-empty string.', 'lease');
  if (body.prevLease !== undefined && !isRunKey(body.prevLease)) return fail('prevLease must be a non-empty string.', 'prevLease');
  if (!isRunCreditReason(body.reason)) return fail('reason must be died, victory or quit.', 'reason');
  const stats = pickCreditStats(body.stats);
  if (!stats) return fail('stats must hold maxRadius, debrisAbsorbed and tierReached in range.', 'stats');
  return { ok: true, value: { runKey: body.runKey, lease: body.lease, ...(body.prevLease !== undefined ? { prevLease: body.prevLease as string } : {}), reason: body.reason, stats } };
}

export function validateCreditedRuns(raw: unknown): { ok: true; value: string[] | undefined } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false, message: 'creditedRuns must be an array of Run keys.' };
  if (raw.length > CREDITED_RUNS_MAX) return { ok: false, message: `creditedRuns holds more than ${CREDITED_RUNS_MAX} keys.` };
  const out: string[] = [];
  for (const k of raw as unknown[]) {
    if (!isRunKey(k)) return { ok: false, message: 'creditedRuns must be an array of Run keys.' };
    if (!out.includes(k)) out.push(k);
  }
  return { ok: true, value: out };
}

export function sameCreditedRuns(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === undefined || b === undefined) return true;
  return a.length === b.length && a.every((k) => b.includes(k));
}
