/**
 * The saved Run slot on this device: one slot in localStorage under `dust-bunny:suspended-run:v1`,
 * holding a `RunSnapshot` (src/game/snapshot.ts). This file holds the slot and its rules; callers
 * go through `SavedRuns` (src/meta/savedRuns.ts), which owns the slot together with the lock, the
 * Account's copy and who credits a Run the slot lets go of.
 *
 * - There is one slot, so the last save wins it (`replace`): a different Run already there (saved
 *   from another tab or window) is handed back to be credited as a quit, once the write has stuck.
 *   Runs are told apart by `RunSnapshot.runKey`; saving the same Run again replaces nothing.
 * - Resume and New run take it (`takeIf`), so a snapshot is resumed or abandoned at most once:
 *   dying after a resume can't be undone by resuming again. Both name the Run the screen showed
 *   (`runKey`) and do nothing if the slot holds another one by then.
 * - Signed in, the slot mirrors the Account's saved Run (docs/adr/0002): every copy written then is
 *   tagged with the Account (`RunSnapshot.account`). A copy tagged for another Account (or any,
 *   signed out) reads as empty (`setViewer`): it is never offered, credited or taken here.
 * - Every tab shares the slot. `watchSuspendedRunStorage` hears other tabs' writes through
 *   `storage` events and tells the `onChange` listeners, marked `external`, so an open title shows
 *   the saved Run as it is.
 * - Pausing stores the Run too, under a fresh `handoffId` the pausing page remembers; unpausing
 *   takes it back only while the slot still holds that id (`takeBackPausedRun`). Until then any
 *   other tab may pick it up with Resume run, and the pausing page steps aside (src/game/handoff.ts).
 *   Takes run under a Web Lock (`withSavedRunLock`).
 * - An older snapshot is migrated as it is read (`parseRunSnapshot`). One from a newer build reads
 *   as empty and is never overwritten or deleted (docs/adr/0001): this page keeps its own writes
 *   in memory instead, and the title says an update is needed (`newer`). Anything else unreadable
 *   reads as empty.
 */
import { parseRunSnapshot, SNAPSHOT_VERSION, type RunSnapshot } from '../game/snapshot';
import type { KeyValueStorage, SaveStorageEvent, StorageEventSource } from './save';
import { type VersionedFormat, VersionedStore } from './versionedStore';

export const SUSPENDED_RUN_KEY = 'dust-bunny:suspended-run:v1';

type Storage = KeyValueStorage;

const SLOT_FORMAT: VersionedFormat<RunSnapshot | null, RunSnapshot> = {
  key: SUSPENDED_RUN_KEY,
  version: SNAPSHOT_VERSION,
  empty: () => null,
  parse: (o) => parseRunSnapshot(o),
};

export interface SuspendedRunChange {
  external: boolean;
}

export class SuspendedRunStore {
  private readonly slot: VersionedStore<RunSnapshot | null, RunSnapshot>;
  private listeners = new Set<(change: SuspendedRunChange) => void>();
  private viewer: string | null = null;

  private readonly memoryOnly: boolean;

  constructor(storage: Storage | null) {
    this.slot = new VersionedStore(storage, SLOT_FORMAT);
    this.memoryOnly = storage === null;
  }

  setViewer(userId: string | null): void {
    if (userId === this.viewer) return;
    this.viewer = userId;
    this.emit({ external: false });
  }

  get newer(): boolean {
    return this.slot.read().found === 'newer';
  }

  private write(value: RunSnapshot | null): void {
    if (value) this.slot.write(value);
    else this.slot.remove();
    this.emit({ external: false });
  }

  private emit(change: SuspendedRunChange): void {
    for (const fn of this.listeners) fn(change);
  }

  storageChanged(): void {
    if (!this.memoryOnly) this.slot.dropMemory();
    this.emit({ external: true });
  }

  get unsaved(): boolean {
    return !this.memoryOnly && this.slot.inMemory;
  }

  dropUnsaved(): void {
    if (!this.unsaved) return;
    this.slot.dropMemory();
    this.emit({ external: false });
  }

  peek(): RunSnapshot | null {
    const s = this.peekAny();
    if (s?.account && s.account.userId !== this.viewer) return null;
    return s;
  }

  peekAny(): RunSnapshot | null {
    return this.slot.read().value;
  }

  get has(): boolean {
    return this.peek() !== null;
  }

  save(snapshot: RunSnapshot): boolean {
    this.write(snapshot);
    return !this.unsaved;
  }

  replace(snapshot: RunSnapshot): { stored: boolean; replaced: RunSnapshot | null } {
    const prev = this.peek();
    const stored = this.save(snapshot);
    return { stored, replaced: stored && prev && prev.runKey !== snapshot.runKey ? prev : null };
  }

  takeIf(runKey?: string): RunSnapshot | null {
    const s = this.peek();
    return s && (runKey === undefined || s.runKey === runKey) ? this.take() : null;
  }

  markSynced(runKey: string, lease: string): boolean {
    const s = this.peek();
    if (!s?.account || s.runKey !== runKey || s.account.lease !== lease || s.account.synced) return false;
    s.account = { userId: s.account.userId, lease, synced: true };
    this.write(s);
    return !this.unsaved;
  }

  take(): RunSnapshot | null {
    const s = this.peek();
    if (s) this.write(null);
    return s;
  }

  clear(): void {
    if (this.slot.inMemory || this.slot.read().raw) this.write(null);
  }

  onChange(fn: (change: SuspendedRunChange) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export function watchSuspendedRunStorage(store: SuspendedRunStore, source: StorageEventSource | null | undefined): () => void {
  if (!source) return () => {};
  const fn = (e: SaveStorageEvent): void => {
    if (e.key === SUSPENDED_RUN_KEY || e.key === null) store.storageChanged();
  };
  source.addEventListener('storage', fn);
  return () => source.removeEventListener('storage', fn);
}


export type PausedRunState = 'mine' | 'carriedOn' | 'replaced';

export function pausedRunState(store: SuspendedRunStore, handoffId: string, runKey: string): PausedRunState {
  const s = store.peek();
  if (s && s.handoffId === handoffId && s.runKey === runKey) return 'mine';
  return s && s.runKey !== runKey ? 'replaced' : 'carriedOn';
}

export function takeBackPausedRun(store: SuspendedRunStore, handoffId: string, runKey: string): PausedRunState {
  const state = pausedRunState(store, handoffId, runKey);
  if (state === 'mine') {
    if (store.unsaved) store.dropUnsaved();
    else store.clear();
  }
  return state;
}

export const SAVED_RUN_LOCK = 'dust-bunny:saved-run';

export interface LockManagerLike {
  request<T>(name: string, callback: () => T | Promise<T>): Promise<T>;
}

function browserLocks(): LockManagerLike | null {
  const nav = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator;
  return nav?.locks && typeof nav.locks.request === 'function' ? nav.locks : null;
}

export function withSavedRunLock<T>(fn: () => T, locks: LockManagerLike | null = browserLocks()): Promise<T> {
  if (!locks) {
    try {
      return Promise.resolve(fn());
    } catch (e) {
      return Promise.reject(e);
    }
  }
  return locks.request(SAVED_RUN_LOCK, fn);
}
