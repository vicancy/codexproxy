import { DefaultAzureCredential } from "@azure/identity";
import { loadConfig } from "./config.js";
import { TokenManager } from "./auth.js";
import { createProxyServer } from "./proxy.js";
import { ModelRouteTable } from "./routes.js";
import { CopilotTokenManager } from "./copilot-auth.js";
import { createCopilotClient } from "./copilot.js";

const config = loadConfig();

const logger = {
  info(meta, message) {
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), level: "info", message, ...meta }));
  },
  error(meta, message) {
    console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: "error", message, ...meta }));
  }
};

const tokenManager = config.upstreamProvider === "azure"
  ? new TokenManager({
    credential: new DefaultAzureCredential(),
    scope: config.scope,
    refreshBufferMs: config.tokenRefreshBufferMs,
    logger
  })
  : null;

const copilotClient = config.upstreamProvider === "github-copilot" && config.copilotTransport === "direct"
  ? createCopilotClient({ config, tokenManager: new CopilotTokenManager({ tokenFile: config.copilotTokenFile, logger }) })
  : null;
const routeTable = config.upstreamProvider === "azure"
  ? new ModelRouteTable({ filePath: config.modelRoutesFile, logger }).init()
  : null;
const server = createProxyServer({ config, tokenManager, copilotClient, routeTable, logger });

server.listen(config.listenPort, config.listenHost, () => {
  logger.info(
    {
      listenHost: config.listenHost,
      listenPort: config.listenPort,
      upstreamProvider: config.upstreamProvider,
      upstreamBaseUrl: copilotClient?.baseUrl ?? config.upstreamBaseUrl,
      ...(config.upstreamProvider === "github-copilot" ? { transport: config.copilotTransport } : {}),
      ...(routeTable ? { scope: config.scope, modelRoutesFile: config.modelRoutesFile,
        modelRoutes: Object.fromEntries(routeTable.current()) } : {}),
      upstreamHeadersTimeoutMs: config.upstreamHeadersTimeoutMs,
      upstreamBodyTimeoutMs: config.upstreamBodyTimeoutMs,
      stickyHighModels: config.stickyHighModels
    },
    "Codex proxy listening"
  );
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    logger.info({ signal }, "Received shutdown signal");
    server.closeWebSockets();
    server.close(() => {
      logger.info({}, "Server closed");
      process.exit(0);
    });
  });
}
