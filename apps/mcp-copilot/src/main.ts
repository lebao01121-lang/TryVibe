import { createLogger } from '@atelier/observability';
import { createChatCryptoEngineFromConfig, loadConfig } from './config.js';
import { createMcpCopilotServer } from './server.js';

const config = loadConfig();
// Fail-closed 3-key chat storage encryption validation at production server boot
const bootChatCrypto = createChatCryptoEngineFromConfig(config);
const logger = createLogger(config.serviceName);
const { server, harness, ensureHydrated, close, prewarmLocalModels } =
  createMcpCopilotServer(config);

server.listen(config.port, config.host, () => {
  logger.info(
    {
      port: config.port,
      host: config.host,
      bffUrl: config.bffUrl,
      aiProvider: config.aiProvider,
      ollamaBaseUrl: config.ollamaBaseUrl,
      ollamaMainModel: harness.ollamaClient.getMainModel(),
      ollamaFastModel: harness.ollamaClient.getFastModel(),
      ollamaChatModel: harness.ollamaClient.getChatModel(),
      ollamaEmbedModel: harness.ollamaClient.getEmbedModel(),
      ollamaEmbedDim: config.ollamaEmbedDim,
      ollamaKeepAlive: config.ollamaKeepAlive,
      ollamaNumCtx: config.ollamaNumCtx,
      ragVectorDbConfigured: Boolean(config.ragVectorDatabaseUrl),
      chatCryptoKeySource: bootChatCrypto.keySource,
      chatCryptoKeyVersion: bootChatCrypto.activeKeyVersion,
      registeredTools: harness.toolRegistry.list().length,
    },
    `@atelier/mcp-copilot (v3.1 Local Ollama) listening on http://${config.host}:${config.port}`,
  );

  // Sequential startup: wait for PGlite persistence/self-heal/seed & telemetry hydration
  // BEFORE firing non-blocking CPU embedding + Ollama model warmup.
  void ensureHydrated()
    .then(async () => {
      if (config.ollamaPrewarmOnStartup !== false) {
        const result = await prewarmLocalModels();
        logger.info(
          {
            skipped: result.skipped,
            chatModel: result.chat?.model ?? null,
            chatWarmed: result.chat?.warmed ?? false,
            chatLatencyMs: result.chat?.latencyMs ?? null,
            embedWarmed: result.embed?.warmed ?? false,
            embedNumGpu: config.ollamaEmbedNumGpu ?? 0,
            latencyMs: result.latencyMs,
          },
          'Local AI pre-warm finished after sequential DB/RAG startup (OLLAMA_PREWARM_ON_STARTUP)',
        );
      }
    })
    .catch(() => undefined);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down @atelier/mcp-copilot cleanly (flushing PGlite db.close)');

  let closedDb = false;
  const finishExit = async (): Promise<void> => {
    if (closedDb) return;
    closedDb = true;
    await close().catch(() => undefined);
    process.exit(0);
  };

  const forceCloseTimer = setTimeout(() => {
    void finishExit();
  }, 1_500);
  forceCloseTimer.unref();

  if (typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections();
  }
  server.close(() => {
    clearTimeout(forceCloseTimer);
    void finishExit();
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
