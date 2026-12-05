import { Redis, type RedisOptions } from "ioredis";
import { config } from "../config/index.js";

let isConnected = false;

const redisOptions: RedisOptions = {
  maxRetriesPerRequest: null, // Required by BullMQ
  enableReadyCheck: false,
  autoResubscribe: true,
  lazyConnect: true, // Don't block application boot if Redis is starting
  retryStrategy(times) {
    if (times > 10) {
      // Slow down retries after 10 failed attempts
      return 10000;
    }
    return Math.min(times * 500, 3000);
  },
};

export const redis = new Redis(config.redisUrl, redisOptions);

redis.on("connect", () => {
  isConnected = true;
  console.log("✓ Connected to Redis cache service.");
});

redis.on("ready", () => {
  isConnected = true;
});

redis.on("error", (err) => {
  if (isConnected) {
    console.warn(`⚠️ [Redis] Connection warning: ${err.message}`);
  }
  isConnected = false;
});

redis.on("close", () => {
  isConnected = false;
});

// Non-blocking initial connection attempt
redis.connect().catch((err) => {
  console.warn(
    `ℹ️ [Redis] Initial connection unavailable (${err.message}). Application will operate with graceful cache-aside fallback.`
  );
  isConnected = false;
});

export function isRedisAvailable(): boolean {
  return isConnected && redis.status === "ready";
}
