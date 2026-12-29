import { createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

interface CacheEntry<V> {
  value: V;
  expiresAt: number;
}

export class TtlCache<V> {
  private readonly store = new Map<string, CacheEntry<V>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;

  constructor(options: { maxEntries?: number; defaultTtlMs?: number } = {}) {
    this.maxEntries = options.maxEntries ?? 250;
    this.defaultTtlMs = options.defaultTtlMs ?? 5 * 60_000;
  }

  get(key: string): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh LRU position
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, ttlMs = this.defaultTtlMs): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  async getOrSet(key: string, loader: () => Promise<V>, ttlMs = this.defaultTtlMs): Promise<V> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const value = await loader();
    this.set(key, value, ttlMs);
    return value;
  }

  clear(): void {
    this.store.clear();
  }
}

interface DiskCachePayload<V> {
  v: 1;
  expiresAt: number;
  value: V;
}

function defaultResponseCacheDir(namespace: string): string {
  const xdgCache = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(xdgCache, "research-mcp", "responses", namespace);
}

/**
 * Lightweight, concurrency-safe cross-process disk TTL cache for CLI invocations
 * and parallel multi-agent swarms. Uses atomic temp-file + rename writes and
 * fails open on any I/O error so it never breaks a live query.
 */
export class DiskTtlCache<V> {
  private readonly dir: string;
  private readonly defaultTtlMs: number;
  private readonly enabled: boolean;

  constructor(options: {
    namespace: string;
    defaultTtlMs: number;
    dir?: string;
    enabled?: boolean;
  }) {
    this.dir = options.dir ?? defaultResponseCacheDir(options.namespace);
    this.defaultTtlMs = options.defaultTtlMs;
    const envDisabled =
      process.env.RESEARCH_MCP_NO_DISK_CACHE === "1" ||
      process.env.RESEARCH_MCP_NO_DISK_CACHE?.toLowerCase() === "true" ||
      process.env.VITEST === "true";
    this.enabled = options.enabled ?? !envDisabled;
  }

  private filePathFor(key: string): string {
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
    return join(this.dir, `${hash}.json`);
  }

  async get(key: string): Promise<V | undefined> {
    if (!this.enabled) return undefined;
    const path = this.filePathFor(key);
    try {
      const raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw) as DiskCachePayload<V>;
      if (parsed?.v !== 1 || typeof parsed.expiresAt !== "number") return undefined;
      if (Date.now() > parsed.expiresAt) {
        await unlink(path).catch(() => undefined);
        return undefined;
      }
      return parsed.value;
    } catch {
      return undefined;
    }
  }

  async set(key: string, value: V, ttlMs = this.defaultTtlMs): Promise<void> {
    if (!this.enabled) return;
    const path = this.filePathFor(key);
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    const payload: DiskCachePayload<V> = {
      v: 1,
      expiresAt: Date.now() + ttlMs,
      value,
    };
    try {
      await mkdir(this.dir, { recursive: true });
      await writeFile(tmp, JSON.stringify(payload), "utf8");
      await rename(tmp, path);
    } catch {
      await unlink(tmp).catch(() => undefined);
    }
  }
}
