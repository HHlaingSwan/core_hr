import { buildApp } from "./app";
import { config } from "./config/index";
import { queueService } from "./services/queue.service";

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
