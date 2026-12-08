export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export type StoreStatus = 'ok' | 'newer' | 'unavailable';

export type StoredFound = 'empty' | 'current' | 'migrated' | 'newer' | 'corrupt' | 'memory';

export type MigrationStep = (stored: Record<string, unknown>) => Record<string, unknown>;

export interface VersionedFormat<T, W = T> {
  readonly key: string;
  readonly version: number;
  empty(): T;
  parse(stored: Record<string, unknown>, version: number): T;
  readonly migrations?: Readonly<Record<number, MigrationStep>>;
  serialize?(value: W): object;
}

export interface Decoded<T> {
  value: T;
  found: Exclude<StoredFound, 'memory'>;
  version: number | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function storedVersion(o: Record<string, unknown>): number {
  return typeof o.version === 'number' && Number.isFinite(o.version) ? o.version : 0;
}

export function decodeVersioned<T, W>(format: VersionedFormat<T, W>, raw: string | null | undefined): Decoded<T> {
  if (raw == null || raw === '') return { value: format.empty(), found: 'empty', version: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { value: format.empty(), found: 'corrupt', version: null };
  }
  if (!isObj(parsed)) return { value: format.empty(), found: 'corrupt', version: null };
  const version = storedVersion(parsed);
  if (version > format.version) return { value: format.parse(parsed, version), found: 'newer', version };
  let o = parsed;
  for (let at = Math.floor(version); at < format.version; at++) {
    const step = format.migrations?.[at];
    if (step) o = { ...step(o), version: at + 1 };
  }
  return { value: format.parse(o, format.version), found: version < format.version ? 'migrated' : 'current', version };
}

export function encodeVersioned<T, W>(format: VersionedFormat<T, W>, value: W): string {
  const body = format.serialize ? format.serialize(value) : (value as unknown as object);
  return JSON.stringify({ version: format.version, ...body });
}

function holdsNewer(format: VersionedFormat<unknown, unknown>, raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObj(parsed) && storedVersion(parsed) > format.version;
  } catch {
    return false;
  }
}

export interface Reading<T> {
  value: T;
  status: StoreStatus;
  found: StoredFound;
  raw: string | null | undefined;
}

export interface VersionedStoreOptions {
  memory?: boolean;
}

export class VersionedStore<T, W = T> {
  private memory: { raw: string | null; status: Exclude<StoreStatus, 'ok'> } | null = null;
  private readonly keepMemory: boolean;

  constructor(
    private readonly storage: KeyValueStorage | null,
    readonly format: VersionedFormat<T, W>,
    opts: VersionedStoreOptions = {},
  ) {
    this.keepMemory = opts.memory ?? true;
  }

  get key(): string {
    return this.format.key;
  }

  private readStorage(): string | null | undefined {
    if (!this.storage) return undefined;
    try {
      return this.storage.getItem(this.format.key);
    } catch {
      return undefined;
    }
  }

  read(): Reading<T> {
    if (this.memory) {
      const { value } = decodeVersioned(this.format, this.memory.raw);
      return { value, status: this.memory.status, found: 'memory', raw: this.memory.raw };
    }
    const raw = this.readStorage();
    const { value, found } = decodeVersioned(this.format, raw);
    return { value, status: raw === undefined ? 'unavailable' : found === 'newer' ? 'newer' : 'ok', found, raw };
  }

  get status(): StoreStatus {
    if (this.memory) return this.memory.status;
    const raw = this.readStorage();
    return raw === undefined ? 'unavailable' : holdsNewer(this.format, raw) ? 'newer' : 'ok';
  }

  write(value: W): StoreStatus {
    return this.put(encodeVersioned(this.format, value));
  }

  remove(): StoreStatus {
    return this.put(null);
  }

  dropMemory(): void {
    this.memory = null;
  }

  get inMemory(): boolean {
    return this.memory !== null;
  }

  private put(raw: string | null): StoreStatus {
    const storage = this.storage;
    let status: StoreStatus = 'unavailable';
    if (storage && !holdsNewer(this.format, this.readStorage() ?? null)) {
      try {
        if (raw !== null) storage.setItem(this.format.key, raw);
        else if (storage.removeItem) storage.removeItem(this.format.key);
        else storage.setItem(this.format.key, '');
        this.memory = null;
        return 'ok';
      } catch {
        status = 'unavailable';
      }
    } else if (storage) status = 'newer';
    this.memory = this.keepMemory ? { raw, status } : null;
    return status;
  }
}
