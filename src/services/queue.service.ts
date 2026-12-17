import { Queue, Worker, Job } from "bullmq";
import { config } from "../config/index.js";
import { isRedisAvailable } from "../db/redis.js";
import { pushService, SendNotificationOptions } from "./push.service.js";

const QUEUE_NAME = "omni_hr_notifications";

// Connection config for BullMQ
const bullmqConnection = {
  host: new URL(config.redisUrl).hostname || "localhost",
  port: parseInt(new URL(config.redisUrl).port || "6379", 10),
  maxRetriesPerRequest: null,
};

let notificationQueue: Queue<SendNotificationOptions> | null = null;
let notificationWorker: Worker<SendNotificationOptions> | null = null;

try {
  notificationQueue = new Queue<SendNotificationOptions>(QUEUE_NAME, {
    connection: bullmqConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 2000,
      },
      removeOnComplete: true,
      removeOnFail: 50,
    },
  });

  notificationQueue.on("error", () => {
    // Suppress unhandled queue connection spam when Redis is offline in dev
  });
} catch (err: any) {
  console.warn("ℹ️ [QueueService] BullMQ queue initialization paused (Redis offline).");
}

export class QueueService {
  /**
   * Initializes the BullMQ background worker.
   */
  startWorker(): void {
    if (notificationWorker) return;

    try {
      notificationWorker = new Worker<SendNotificationOptions>(
        QUEUE_NAME,
        async (job: Job<SendNotificationOptions>) => {
          await pushService.dispatch(job.data);
        },
        {
          connection: bullmqConnection,
          concurrency: 5,
        }
      );

      notificationWorker.on("completed", () => {
        // Job completed cleanly
      });

      notificationWorker.on("failed", (job, err) => {
        console.warn(`⚠️ [QueueWorker] Notification job ${job?.id} failed:`, err.message);
      });

      notificationWorker.on("error", () => {
        // Worker connection handling
      });

      console.log("✓ Push notification BullMQ queue worker initialized.");
    } catch (err: any) {
      console.warn("ℹ️ [QueueService] BullMQ worker startup deferred (Redis offline).");
    }
  }

  /**
   * Enqueues a notification job into Redis / BullMQ.
   * If Redis is offline, gracefully executes asynchronously via local event loop.
   */
  async enqueue(options: SendNotificationOptions): Promise<void> {
    if (isRedisAvailable() && notificationQueue) {
      try {
        await notificationQueue.add("send_notification", options);
        return;
      } catch (err: any) {
        console.warn(`[QueueService] Failed to enqueue to Redis (${err.message}). Falling back to local dispatch.`);
      }
    }

    // Graceful Fallback: Non-blocking asynchronous dispatch
    setImmediate(() => {
      pushService.dispatch(options).catch((err) => {
        console.error("❌ [QueueService Fallback] Direct dispatch failed:", err.message);
      });
    });
  }

  /**
   * Closes queue and worker gracefully during shutdown.
   */
  async close(): Promise<void> {
    if (notificationWorker) {
      try {
        await notificationWorker.close();
      } catch {
        // Ignore worker cleanup errors during shutdown
      } finally {
        notificationWorker = null;
      }
    }
    if (notificationQueue) {
      try {
        await notificationQueue.close();
      } catch {
        // Ignore queue cleanup errors during shutdown
      } finally {
        notificationQueue = null;
      }
    }
  }
}

export const queueService = new QueueService();
