import { startSources, stopSources } from './immich/source-service.js';
/*
    Foldergram - Local-only photo and video gallery
    Copyright (C) 2026 Sajjad Ali

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published
    by the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU Affero General Public License for more details.

    You should have received a copy of the GNU Affero General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { createServer } from "node:http";

import { appConfig } from "./config/env.js";
import { createApp } from "./app.js";
import { authService } from "./services/auth-service.js";
import { initializeAdminPassword } from "./services/initial-admin-password.js";
import { databaseManager } from "./db/database.js";
import { collectionRepository, scanRunRepository } from "./db/repositories.js";
import { log } from "./services/log-service.js";
import { stopHeicProcessing } from "./services/heic/service.js";
import { hlsCache } from "./services/hls-cache.js";
import { permanentDeletionService } from "./services/permanent-deletion-service.js";
import { scannerService } from "./services/scanner-service.js";
import { watcherService } from "./services/watcher-service.js";

function logServerReady(): void {
  if (!appConfig.isDevelopment) {
    log.info(`HTTP server listening on http://localhost:${appConfig.port}`);
    return;
  }

  const firstClientPort = appConfig.devClientPorts[0] ?? appConfig.devClientPort;
  const lastClientPort = appConfig.devClientPorts.at(-1) ?? appConfig.devClientPort;
  const clientPortRange =
    firstClientPort === lastClientPort ? String(firstClientPort) : `${firstClientPort}-${lastClientPort}`;

  log.table(
    "Development server ready",
    [
      ["API", `http://localhost:${appConfig.port}`],
      ["Health", `http://localhost:${appConfig.port}/api/health`],
      ["Client ports", clientPortRange]
    ],
    "success"
  );
}

async function bootstrap(): Promise<void> {
  initializeAdminPassword(authService, appConfig.initialAdminPassword, appConfig.initialAdminPasswordFile);
  try {
    await permanentDeletionService.recoverPendingDeletions();
  } catch (error) {
    // Recovery is best-effort. A broken deletion journal must never make the
    // entire gallery unavailable; the pending operation remains quarantined
    // and is exposed through the admin status response.
    log.error("Permanent deletion recovery failed; server startup will continue", error);
  }
  scanRunRepository.recoverInterrupted();
  const app = createApp();
  const server = createServer(app);
  const portVariableName = appConfig.nodeEnv === "production" ? "SERVER_PORT" : "DEV_SERVER_PORT";
  collectionRepository.ensureDefaultCollection();
  const repairedCollectionMemberships = collectionRepository.repairDefaultMemberships();
  if (repairedCollectionMemberships > 0) {
    log.info(`Repaired ${repairedCollectionMemberships} saved collection memberships`);
  }

  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      log.error(
        `Port ${appConfig.port} is already in use`,
        `Another server is already listening on that port. Stop it first or change ${portVariableName} for this runtime.`,
      );
    } else {
      log.error("HTTP server failed to start", error.message);
    }

    process.exitCode = 1;
  });

  server.listen(appConfig.port, () => {
    logServerReady();
    void hlsCache.recover().catch(() => log.info("HLS cache startup failed. Check its storage configuration."));
    void startSources().catch(() => log.info("Immich source startup failed; local content remains available. Check source configuration."));
    const startupAction = scannerService.handleStartup("startup");
    if (startupAction === "blocked") {
      log.info("Gallery watcher deferred until the library rebuild completes");
      return;
    }

    if (startupAction === "idle" && appConfig.isDevelopment && appConfig.galleryWatchEnabled) {
      log.info(
        "Gallery watcher idle until a user-triggered scan or rebuild starts it",
      );
    }
  });

  async function shutdown(signal: string): Promise<void> {
    log.info(`Received ${signal}, shutting down`);
    stopSources();
    scannerService.stopActiveOperationForShutdown();
    await Promise.all([watcherService.stop(), stopHeicProcessing(), hlsCache.stop()]);
    server.close(() => {
      databaseManager.close();
      process.exit(0);
    });
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void bootstrap().catch((error: unknown) => {
  log.error("Server startup failed", error);
  process.exitCode = 1;
});
