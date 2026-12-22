import { redis, isRedisAvailable } from "../db/redis.js";

const MAX_L1_CACHE_ENTRIES = 2_000;

interface L1CacheEntry {
  serialized: string;
  expiresAt: number | null;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export class CacheService {
  private readonly l1 = new Map<string, L1CacheEntry>();

  private getL1<T>(key: string): T | null {
    const entry = this.l1.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.l1.delete(key);
      return null;
    }
    // Refresh insertion order for lightweight LRU eviction
    this.l1.delete(key);
    this.l1.set(key, entry);
    try {
      return JSON.parse(entry.serialized) as T;
    } catch {
      this.l1.delete(key);
      return null;
    }
  }

  private setL1(key: string, serialized: string, ttlSeconds?: number): void {
    if (this.l1.size >= MAX_L1_CACHE_ENTRIES && !this.l1.has(key)) {
      const oldestKey = this.l1.keys().next().value;
      if (oldestKey !== undefined) {
        this.l1.delete(oldestKey);
      }
    }
    const expiresAt = ttlSeconds && ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : null;
    this.l1.set(key, { serialized, expiresAt });
  }

  /**
   * Retrieves an item from cache, parsing JSON automatically.
   * Uses Redis when connected, or bounded in-memory L1 TTL cache when Redis is offline.
   */
  async get<T>(key: string): Promise<T | null> {
    if (!isRedisAvailable()) {
      return this.getL1<T>(key);
    }

    try {
      const data = await redis.get(key);
      if (!data) return null;
      return JSON.parse(data) as T;
    } catch (err: any) {
      console.warn(`[CacheService] Failed to read key "${key}":`, err.message);
      return this.getL1<T>(key);
    }
  }

  /**
   * Stores a value in Redis (or in-memory L1 fallback when Redis is offline) with an optional TTL (in seconds).
   */
  async set(key: string, value: any, ttlSeconds?: number): Promise<void> {
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch (err: any) {
      console.warn(`[CacheService] Failed to serialize key "${key}":`, err.message);
      return;
    }

    if (!isRedisAvailable()) {
      this.setL1(key, serialized, ttlSeconds);
      return;
    }

    try {
      if (ttlSeconds && ttlSeconds > 0) {
        await redis.set(key, serialized, "EX", ttlSeconds);
      } else {
        await redis.set(key, serialized);
      }
    } catch (err: any) {
      console.warn(`[CacheService] Failed to set key "${key}":`, err.message);
      this.setL1(key, serialized, ttlSeconds);
    }
  }

  /**
   * Deletes a single key from Redis and L1 fallback.
   */
  async del(key: string): Promise<void> {
    this.l1.delete(key);
    if (!isRedisAvailable()) return;

    try {
      await redis.del(key);
    } catch (err: any) {
      console.warn(`[CacheService] Failed to delete key "${key}":`, err.message);
    }
  }

  /**
   * Invalidates all keys matching a pattern (e.g. "omni:announcements:*").
   * Uses SCAN for non-blocking iteration on Redis and regex scan on L1 fallback.
   */
  async invalidatePattern(pattern: string): Promise<void> {
    if (this.l1.size > 0) {
      const regex = globToRegExp(pattern);
      for (const key of this.l1.keys()) {
        if (regex.test(key)) {
          this.l1.delete(key);
        }
      }
    }

    if (!isRedisAvailable()) return;

    try {
      let cursor = "0";
      do {
        const [nextCursor, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
        cursor = nextCursor;
        if (keys.length > 0) {
          await redis.del(...keys);
        }
      } while (cursor !== "0");
    } catch (err: any) {
      console.warn(`[CacheService] Failed to invalidate pattern "${pattern}":`, err.message);
    }
  }

  /**
   * Cache-Aside Helper: Attempts to read from cache first.
   * On cache miss, executes the fetcher function, caches the result, and returns it.
   */
  async getOrSet<T>(key: string, fetcher: () => Promise<T>, ttlSeconds: number = 300): Promise<T> {
    const cached = await this.get<T>(key);
    if (cached !== null && cached !== undefined) {
      return cached;
    }

    const freshData = await fetcher();
    if (freshData !== null && freshData !== undefined) {
      await this.set(key, freshData, ttlSeconds);
    }
    return freshData;
  }
}

export const cacheService = new CacheService();
