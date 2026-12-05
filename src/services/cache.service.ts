import { redis, isRedisAvailable } from "../db/redis.js";

export class CacheService {
  /**
   * Retrieves an item from cache, parsing JSON automatically.
   * Returns null if key does not exist or Redis is offline.
   */
  async get<T>(key: string): Promise<T | null> {
    if (!isRedisAvailable()) return null;

    try {
      const data = await redis.get(key);
      if (!data) return null;
      return JSON.parse(data) as T;
    } catch (err: any) {
      console.warn(`[CacheService] Failed to read key "${key}":`, err.message);
      return null;
    }
  }

  /**
   * Stores a value in Redis with an optional TTL (in seconds).
   */
  async set(key: string, value: any, ttlSeconds?: number): Promise<void> {
    if (!isRedisAvailable()) return;

    try {
      const serialized = JSON.stringify(value);
      if (ttlSeconds && ttlSeconds > 0) {
        await redis.set(key, serialized, "EX", ttlSeconds);
      } else {
        await redis.set(key, serialized);
      }
    } catch (err: any) {
      console.warn(`[CacheService] Failed to set key "${key}":`, err.message);
    }
  }

  /**
   * Deletes a single key from Redis.
   */
  async del(key: string): Promise<void> {
    if (!isRedisAvailable()) return;

    try {
      await redis.del(key);
    } catch (err: any) {
      console.warn(`[CacheService] Failed to delete key "${key}":`, err.message);
    }
  }

  /**
   * Invalidates all keys matching a pattern (e.g. "omni:announcements:*").
   * Uses SCAN for non-blocking iteration.
   */
  async invalidatePattern(pattern: string): Promise<void> {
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
   * On cache miss or Redis offline, executes the fetcher function, caches the result, and returns it.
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
