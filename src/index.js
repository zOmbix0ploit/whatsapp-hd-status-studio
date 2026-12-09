import { config } from './config.js';
import { logger } from './utils/logger.js';
import { purgeStaleTmpFiles } from './utils/tempCleanup.js';
import { whatsappClient } from './bot/client.js';
import { createBotMessageHandler } from './bot/handler.js';
import { createAppServer } from './server.js';

async function main() {
  logger.info('Starting StatusHD Studio...');

  // Clean up leftover temporary artifacts from prior runs
  await purgeStaleTmpFiles();

  // Attach WhatsApp incoming message handler
  whatsappClient.setMessageHandler(createBotMessageHandler(whatsappClient));

  // Start Express + WebSocket server
  const server = createAppServer();
  await new Promise((resolve) => {
    server.listen(config.port, '0.0.0.0', () => {
      logger.info({ port: config.port }, `StatusHD Studio listening on http://0.0.0.0:${config.port}`);
      resolve();
    });
  });

  // Start WhatsApp Baileys engine
  whatsappClient.start().catch((err) => {
    logger.error({ err }, 'Initial WhatsApp startup error');
  });

  const gracefulShutdown = async (signal) => {
    logger.info({ signal }, 'Shutting down StatusHD Studio...');
    await whatsappClient.shutdown();
    server.close(() => {
      logger.info('HTTP server closed');
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref?.();
  };

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Fatal startup failure');
  process.exit(1);
});
