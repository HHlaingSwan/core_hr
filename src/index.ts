import { buildApp } from "./app.js";
import { config } from "./config/index.js";
import { queueService } from "./services/queue.service.js";

async function main() {
  const app = buildApp();

  // Initialize background push notification BullMQ worker
  queueService.startWorker();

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
