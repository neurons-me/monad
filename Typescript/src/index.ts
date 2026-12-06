import type { Server } from "node:http";
import { createMonadApp, type MonadApp } from "./app.js";
import {
  bootstrapMonad,
  type MonadBootstrapResult,
  type MonadLogger,
  type MonadOptions,
  type MonadRuntimeConfig,
} from "./bootstrap.js";
import type {
  SelfNodeConfig,
  SelfSurfaceCapacity,
  SelfSurfaceTrust,
  SelfSurfaceType,
} from "./http/selfMapping.js";
import { getKernelStateDir } from "./kernel/manager.js";
import { setupPersistence } from "./kernel/persist.js";
import { readMonadIndexEntry, touchSelfMonadLastSeen } from "./kernel/monadIndex.js";
import { announceToSurface } from "./http/meshAnnounce.js";
import { startNetGetMonadRegistration, type MonadNetGetRegistration } from "./runtime/netgetRegistration.js";
import { attachNrpWebSocketServer } from "./http/nrpHandler.js";

/**
 * Options for starting a complete monad.ai HTTP daemon.
 */
export interface StartMonadOptions extends MonadOptions {
  /** Disable periodic snapshot persistence when set to `false`. */
  setupPersistence?: boolean;
}

/**
 * Handles returned by {@link startMonad}.
 */
export interface StartMonadResult {
  app: MonadApp;
  server: Server;
  bootstrap: MonadBootstrapResult;
}

function resolveLogger(logger: MonadLogger | false | undefined): MonadLogger | null {
  if (logger === false) return null;
  return logger || console;
}

function printStartupBanner(bootstrap: MonadBootstrapResult, logger: MonadLogger): void {
  const { config, rebuiltProjectedClaims, seededSemanticBootstrap } = bootstrap;

  if (rebuiltProjectedClaims > 0) {
    logger.log(`↺ Rebuilt ${rebuiltProjectedClaims} projected user pointers into root namespaces`);
  }
  if (seededSemanticBootstrap > 0) {
    logger.log(`∷ Prepared ${seededSemanticBootstrap} system bootstrap memories in ${config.localNamespaceRoot}`);
  }

  const self = config.selfNodeConfig;
  const endpoint = self?.endpoint || `http://localhost:${config.port}`;
  const identity = self?.identity || config.localNamespaceRoot;

  logger.log(`\n🚀 Monad.ai surface running at: ${endpoint}`);
  logger.log("\n∴ Rootspace / Common Ground");
  logger.log(`  - Current surface: ${identity}`);
  logger.log(`  - Local rootspace: ${config.localNamespaceRoot}`);
  logger.log("  - Host header selects the namespace being served.");
  logger.log("  - Rootspace authority can read/write the place itself.");
  logger.log("  - Personal authority mounts into the place by claim proof.");
  logger.log("\n∴ Semantic Surface");
  logger.log(`  - State Dir:       ${getKernelStateDir()}`);
  logger.log("  - Read namespace:  GET  /<path>");
  logger.log("  - Write namespace: POST /");
  logger.log("  - Blocks:          GET  /blocks");
  logger.log("  - Provider boot:   GET  /__provider");
  logger.log("  - Provider read:   GET  /__provider/resolve?path=profile/name");
  logger.log("  - Surface status:  GET  /__surface");
  logger.log("\n🔐 Authority / Claims");
  logger.log("  - Claim namespace: POST /claims");
  logger.log("  - Sign in:         POST /claims/signIn");
  logger.log("  - Kernel claim:    POST /me/kernel:claim/<full-namespace>");
  logger.log("\n🌐 Namespace Addressing  (local-first — domain is just addressing)");
  logger.log(`  - ${config.localNamespaceRoot.padEnd(30)}-> rootspace (this surface)`);
  logger.log(`  - username.${config.localNamespaceRoot.padEnd(19)}-> personal namespace mounted here`);
  logger.log(`  - localhost                   -> ${config.localNamespaceRoot}`);
  logger.log(`  - username.localhost          -> username.${config.localNamespaceRoot}`);
  logger.log(`  - localhost/@username         -> username.${config.localNamespaceRoot}`);
  logger.log("  (public domain — optional, routes to same surface when DNS points here)");
  logger.log("  - cleaker.me / neurons.me / <your-domain>  -> same namespace, public address");
  if (config.selfNodeConfig) {
    logger.log("\n🪞 Self Mapping");
    logger.log(`  - Identity:       ${config.selfNodeConfig.identity}`);
    logger.log(`  - Tags:           ${config.selfNodeConfig.tags.join(", ") || "(none)"}`);
    logger.log(`  - Endpoint:       ${config.selfNodeConfig.endpoint}`);
    logger.log(`  - Config Path:    ${config.selfNodeConfig.configPath}`);
  }
  logger.log("\n🌐 Mesh Surface");
  logger.log("  - Announce in:    POST /.mesh/announce  (other monads register here)");
  logger.log("  - Announce out:   MONAD_SURFACE_URL=" + (process.env.MONAD_SURFACE_URL || "(not set — local only)"));
  logger.log("\n🔎 Namespace Reads");
  logger.log("  - Resolve path:   GET  /<any/path>   e.g. /profile/displayName");
  logger.log("");
}

/**
 * Boots the monad runtime, creates the Express app, starts listening, and
 * schedules the local monad heartbeat.
 */
export async function startMonad(options: StartMonadOptions = {}): Promise<StartMonadResult> {
  const app = await createMonadApp(options);
  const { config } = app.monad;

  if (options.setupPersistence !== false) {
    setupPersistence();
  }

  const logger = resolveLogger(options.logger);
  let netgetRegistration: MonadNetGetRegistration | null = null;
  const server = app.listen(Number(config.port), config.listenHost, () => {
    if (logger) printStartupBanner(app.monad, logger);
    netgetRegistration = startNetGetMonadRegistration(app.monad, logger);
    if (netgetRegistration && logger) {
      logger.log(`  - NetGet registry: ${netgetRegistration.endpoint}`);
    }
  });

  attachNrpWebSocketServer(server);

  server.once("close", () => {
    void netgetRegistration?.stop();
  });

  const selfMonadId = config.selfNodeConfig?.monadId || process.env.MONAD_ID || "";
  if (selfMonadId) {
    const heartbeat = setInterval(() => touchSelfMonadLastSeen(selfMonadId), 30_000);
    heartbeat.unref();
  }

  // Outgoing surface announce — registers this monad in a remote mesh surface.
  // MONAD_SURFACE_URL=https://cleaker.me  (or sui-macbook.local, neurons.me, etc.)
  // MONAD_ANNOUNCE_INTERVAL_MS (default 30000)
  const surfaceUrl = process.env.MONAD_SURFACE_URL || "";
  if (selfMonadId && surfaceUrl) {
    if (logger && /^(127\.|::1$|localhost$)/.test(config.listenHost)) {
      logger.warn(
        `[monad] announcing to ${surfaceUrl} while listening on ${config.listenHost} only: the announced endpoint ` +
          `(${config.selfNodeConfig?.endpoint || "?"}) must be something that fronts this monad, or set MONAD_LISTEN_HOST.`,
      );
    }
    const intervalMs = Math.max(10_000, parseInt(process.env.MONAD_ANNOUNCE_INTERVAL_MS || "30000", 10));

    // Announce on startup (after server is listening), then on interval.
    server.once("listening", () => {
      const privateKeyPem = config.selfNodeConfig?.privateKey;
      const entry = readMonadIndexEntry(selfMonadId);
      if (entry) {
        announceToSurface(surfaceUrl, entry, privateKeyPem);
        const announceInterval = setInterval(() => {
          const current = readMonadIndexEntry(selfMonadId);
          if (current) announceToSurface(surfaceUrl, current, privateKeyPem);
        }, intervalMs);
        announceInterval.unref();
      }
    });
  }

  return {
    app,
    server,
    bootstrap: app.monad,
  };
}

export { createMonadApp, bootstrapMonad };
export {
  announceClaimedNamespaces,
  findMonadByName,
  findMonadByNameAsync,
  findMonadsForNamespace,
  findMonadsForNamespaceAsync,
  listMonadIndex,
  listMonadIndexAsync,
  readMonadIndexEntry,
  seedSelfMonadIndexEntry,
  touchSelfMonadLastSeen,
  writeMonadIndexEntry,
  type MonadIndexEntry,
} from "./kernel/monadIndex.js";
export {
  DEFAULT_STALE_MS,
  matchesMeshSelector,
  selectMeshClaimant,
  type MeshRunnerUp,
  type MeshSelection,
} from "./kernel/meshSelect.js";
export {
  DEFAULT_WEIGHTS,
  GLOBAL_BACKGROUND_SHARE,
  LEARNING_RATE,
  NAMESPACE_MATURITY_SAMPLES,
  WEIGHT_MIN,
  getWeightReport,
  readAdaptiveWeights,
  resolveAdaptiveWeights,
  updateAdaptiveWeights,
  type AdaptiveWeightUpdateOptions,
  type WeightHealth,
  type WeightReport,
} from "./kernel/adaptiveWeights.js";
export {
  computeScore,
  computeScoreDetailed,
  readClaimMeta,
  recordForwardResult,
  writeClaimMeta,
  type ClaimMeta,
  type ScoreBreakdown,
  type Scorer,
  type ScorerBreakdown,
  type ScoringContext,
  type ScoringMode,
} from "./kernel/scoring.js";
export {
  correlateOutcome,
  recordDecision,
  type DecisionEntry,
} from "./kernel/decisionLog.js";
export {
  NRP_TEST_CATALOG,
  type NrpTestCatalogEntry,
} from "./testing/nrpTestCatalog.js";
// Programmatic process management — the same functions the `monads` CLI
// itself is built on (src/cli/runtime.ts), now available to any consumer
// that wants to spawn/supervise its own monad instance instead of
// reimplementing PID files, port allocation, and health checks (confirmed
// pattern: netget does exactly this for its own domain-registry data).
export {
  describeMonadEnv,
  readMonadEnv,
  writeMonadEnv,
} from "./cli/monadEnv.js";
export {
  getMonadRuntimeDir,
  getMonadStatus,
  getMonadsHome,
  listMonadRecords,
  listRunningMonads,
  normalizeMonadName,
  pauseMonadProcess,
  readLogTail,
  readMonadRecord,
  restartMonadProcess,
  resumeMonadProcess,
  startExistingMonadProcess,
  startMonadProcess,
  stopMonadProcess,
  deleteMonadProcess,
  followMonadLogs,
  type ExistingMonadProcessOptions,
  type FollowMonadLogsOptions,
  type MonadRecord,
  type MonadRecordStatus,
  type MonadRuntimeStatus,
  type StartMonadCliOptions,
  type StopMonadProcessOptions,
} from "./cli/runtime.js";
export type {
  MonadApp,
  MonadBootstrapResult,
  MonadLogger,
  MonadOptions,
  MonadRuntimeConfig,
  SelfNodeConfig,
  SelfSurfaceCapacity,
  SelfSurfaceTrust,
  SelfSurfaceType,
};
// Installation-authorization: the local-only, single-use proof that a
// never-yet-bootstrapped gatewayId's first owner was actually established
// through THIS installation's own authorized setup (netget's setup-code
// ceremony), not merely by holding a valid namespace claim + key under this
// monad's shared root. Issued by whichever process owns the target monad's
// stateDir (netget, for the monad it spawned via startMonadProcess() —
// see gatewaySetupSession.ts); consumed only by that same monad's own
// bootstrapGatewayAuthority(). See claim/installationAuthorization.ts's own
// header comment for the full design and its concurrency/durability
// guarantees.
export {
  getInstallationAuthorizationPath,
  issueInstallationAuthorization,
  readInstallationAuthorization,
  type InstallationAuthorizationError,
  type InstallationAuthorizationRecord,
  type InstallationAuthorizationResult,
  type InstallationAuthorizationStatus,
} from "./claim/installationAuthorization.js";

// The credential of the machine's own callers (the gateway module, the netget CLI),
// and the branch it alone may write. See http/internalToken.ts.
export {
  INTERNAL_TOKEN_HEADER,
  INTERNAL_TOKEN_FILE,
  ensureInternalToken,
  internalTokenPath,
  isGatewayRoutingRecordPath,
  isInternalRequest,
  readInternalTokenFile,
} from "./http/internalToken.js";

// The gateway's main server as a path of the namespace (netget.main.server.name):
// its path, the validation of what is declared there, and the guard on who
// may write it. See claim/mainServer.ts.
export {
  MAIN_SERVER_GATEWAY_PATH,
  MAIN_SERVER_NAME_PATH,
  isMainServerReservedPath,
  normalizeMainServerName,
} from "./claim/mainServer.js";
