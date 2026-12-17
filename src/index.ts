import { buildApp } from "./app.js";
import { config } from "./config/index.js";
import { client } from "./db/index.js";
import { redis, isRedisAvailable } from "./db/redis.js";
import { queueService } from "./services/queue.service.js";

async function main() {
  const app = buildApp();

  // Initialize background push notification BullMQ worker
  queueService.startWorker();

  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    app.log.info(`Received ${signal}. Starting graceful shutdown...`);
    let exitCode = 0;

    try {
      await app.close();
    } catch (err) {
      app.log.error(err, "Error closing Fastify server");
      exitCode = 1;
    }

    try {
      await queueService.close();
    } catch (err) {
      app.log.error(err, "Error closing BullMQ queue service");
      exitCode = 1;
    }

    if (isRedisAvailable() || redis.status === "ready" || redis.status === "connect") {
      try {
        await redis.quit();
      } catch (err) {
        app.log.error(err, "Error closing Redis connection");
      }
    } else {
      redis.disconnect();
    }

    try {
      await client.end({ timeout: 5 });
    } catch (err) {
      app.log.error(err, "Error closing PostgreSQL connection pool");
      exitCode = 1;
    }

    process.exit(exitCode);
  };

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });

  try {
    const address = await app.listen({
      port: config.port,
      host: config.host,
    });
    console.log(`🚀 Work Hub Backend Server is running at: ${address}`);
    console.log(`   Healthcheck: ${address}/health`);
    console.log(`   API Base URL: ${address}/api`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

main();
