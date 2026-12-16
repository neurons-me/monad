import os from "os";
import net from "net";
import path from "path";
import { existsSync } from "fs";
import { rebuildProjectedNamespaceClaims } from "./claim/records.js";
import { ensureRootSemanticBootstrap } from "./claim/semanticBootstrap.js";
import { ensureInternalToken } from "./http/internalToken.js";
import { MAIN_SERVER_NAME_PATH, normalizeMainServerName, seedMainServerName } from "./claim/mainServer.js";
import { hasAnyGatewayOwner } from "./claim/gatewayAuthority.js";
import { getKernel, getKernelStateDir } from "./kernel/manager.js";
import { seedSelfMonadIndexEntry } from "./kernel/monadIndex.js";
import { normalizeNamespaceRootName } from "./namespace/identity.js";
import { freezeSelf } from "./kernel/self.js";
import { assertDeclaredSpacesValid, assertMeCapabilities } from "./runtime/hostResolver.js";
import { loadSelfNodeConfig, readStoredSelfNames, type SelfNodeConfig } from "./http/selfMapping.js";
import { defaultUsageLedger } from "./resources/usageLedger.js";
import { defaultHostTelemetryLedger } from "./resources/hostTelemetryLedger.js";
import { resolveTelemetryIntervalMs } from "./resources/telemetryPolicy.js";
import { addBeforeShutdownSave } from "./kernel/persist.js";

const closeUsageWindowOnShutdown = () => defaultUsageLedger.closeWindowIfActive();
import { hardenClaimStore } from "./claim/manager.js";

export type MonadLogger = Pick<Console, "log" | "warn" | "error">;

export interface MonadOptions {
  port?: string | number;
  /**
   * Address the HTTP server binds. Default 127.0.0.1: the monad is reached through netget (nginx proxies to
   * loopback), never directly. Set MONAD_LISTEN_HOST (or this option) to another address only on purpose.
   */
  listenHost?: string;
  hostname?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  seed?: string;
  namespace?: string;
  stateDir?: string;
  claimDir?: string;
  selfConfigPath?: string;
  selfIdentity?: string;
  selfHostname?: string;
  selfEndpoint?: string;
  selfTags?: string | string[];
  selfType?: string;
  selfTrust?: string;
  selfResources?: string | string[];
  guiPkgDistDir?: string;
  mePkgDistDir?: string;
  cleakerPkgDistDir?: string;
  reactUmdDir?: string;
  reactDomUmdDir?: string;
  routesPath?: string;
  indexPath?: string;
  /**
   * A built front end this monad serves: its index.html for browser requests
   * (with the namespace injected) and its files (/assets/...) as they are.
   * MONAD_FRONTEND_DIR.
   */
  frontendDir?: string;
  /**
   * Packages that add routes to this monad -- each exports mount(app, ctx).
   * The monad never loads anything a request names: only what is listed here
   * or in MONAD_MODULES, by whoever starts it.
   */
  modules?: string | string[];
  /**
   * The domain that administers this gateway, declared in the namespace as
   * netget.main.server.name (claim/mainServer.ts). MONAD_MAIN_SERVER_NAME.
   */
  mainServerName?: string;
  fetchProxyTimeoutMs?: number;
  logger?: MonadLogger | false;
}

export interface MonadRuntimeConfig {
  cwd: string;
  env: NodeJS.ProcessEnv;
  port: string | number;
  /** Address the HTTP server binds (resolveListenHost). */
  listenHost: string;
  nodeHostname: string;
  nodeDisplayName: string;
  fetchProxyTimeoutMs: number;
  mePkgDistDir: string;
  cleakerPkgDistDir: string;
  guiPkgDistDir: string;
  reactUmdDir: string;
  reactDomUmdDir: string;
  routesPath: string;
  indexPath: string;
  /** Built front end served by this monad, or null. */
  frontendDir: string | null;
  /** Packages that mount routes into this monad. */
  modules: string[];
  /** Main server domain to declare in the namespace on start, or null. */
  mainServerName: string | null;
  selfNodeConfig: SelfNodeConfig | null;
  localNamespaceRoot: string;
}

export interface MonadBootstrapResult {
  config: MonadRuntimeConfig;
  kernelStateDir: string;
  rebuiltProjectedClaims: number;
  seededSemanticBootstrap: number;
  /**
   * `true` when the resource usage ledger bridge started successfully.
   * The ledger is the bridge between surface telemetry and the signed semantic
   * ledger — it materialises per-request events and window snapshots so
   * NetGet can aggregate usage and budgets.
   */
  usageLedgerStarted: boolean;
  /**
   * `true` when the host telemetry bridge started successfully — periodic
   * CPU/RAM/storage samples written to surface.host.cpu/memory/storage.
   */
  hostTelemetryLedgerStarted: boolean;
}

function stringifyList(input: string | string[] | undefined): string | undefined {
  if (Array.isArray(input)) return input.join(",");
  return input;
}

/** "a, b,,c" -> ["a", "b", "c"]; nothing -> []. */
export function parseModuleList(value: string | undefined): string[] {
  return String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolvePath(cwd: string, value: string | undefined, fallback: string) {
  return path.resolve(cwd, value || fallback);
}

/** Returns the first candidate path that exists on disk, else the last one. */
function resolveFirstExisting(cwd: string, ...candidates: string[]): string {
  for (const c of candidates) {
    const resolved = path.resolve(cwd, c);
    if (existsSync(resolved)) return c;
  }
  return candidates[candidates.length - 1];
}

function writeEnv(env: NodeJS.ProcessEnv, key: string, value: unknown): void {
  if (value === undefined || value === null || value === "") return;
  env[key] = String(value);
  process.env[key] = String(value);
}

function resolveEnvValue(
  options: MonadOptions,
  env: NodeJS.ProcessEnv,
  key: keyof MonadOptions,
  envKey: string,
): string | undefined {
  const raw = options[key];
  if (Array.isArray(raw)) return raw.join(",");
  if (raw !== undefined && raw !== null && raw !== "") return String(raw);
  return env[envKey];
}

export const DEFAULT_LISTEN_HOST = "127.0.0.1";

/**
 * The address the monad's HTTP server binds. Loopback unless told otherwise: on a shared or public host every route
 * of the monad (control, bulk reads, the bridge) would otherwise be reachable directly, bypassing netget. Only a
 * literal IP or `localhost` is accepted; anything else is a configuration error, not a silent fallback.
 */
export function resolveListenHost(value: string | undefined | null): string {
  const raw = String(value ?? "").trim();
  if (!raw) return DEFAULT_LISTEN_HOST;
  if (raw === "localhost") return raw;
  if (net.isIP(raw.replace(/^\[|\]$/g, ""))) return raw.replace(/^\[|\]$/g, "");
  throw new Error(`MONAD_LISTEN_HOST must be an IP address or "localhost", got ${JSON.stringify(raw)}`);
}

export function resolveMonadRuntimeConfig(options: MonadOptions = {}): MonadRuntimeConfig {
  const sourceEnv = options.env || process.env;
  const env = process.env;
  const cwd = path.resolve(options.cwd || process.cwd());
  const port = options.port || sourceEnv.PORT || 8161;
  const listenHost = resolveListenHost(options.listenHost ?? sourceEnv.MONAD_LISTEN_HOST);
  const nodeHostname = options.hostname || sourceEnv.MONAD_SELF_HOSTNAME || os.hostname();
  const fetchProxyTimeoutMs = Number(options.fetchProxyTimeoutMs || sourceEnv.MONAD_FETCH_TIMEOUT_MS || 15000);

  // First, whether this.me can do what this monad calls at all (an install problem), then whether what is
  // declared is valid (a configuration problem). Two different faults, two different errors.
  assertMeCapabilities();

  // The spaces this monad resolves hosts against are checked BEFORE anything is written to the environment: a
  // rejected start leaves process.env as it found it, and a bad declaration stops here instead of surfacing
  // later on every request. Same list, same rules as the host resolver (see hostResolver.ts).
  assertDeclaredSpacesValid({
    ME_NAMESPACE: resolveEnvValue(options, sourceEnv, "namespace", "ME_NAMESPACE"),
    MONAD_LOCAL_ALIAS_ROOT: env.MONAD_LOCAL_ALIAS_ROOT,
    MONAD_CANONICAL_SPACE: env.MONAD_CANONICAL_SPACE,
  });

  // Who this monad is, once: the root (stated, else localhost), the names derived from it, and the legacy aliases
  // self.json on disk still records (kernel/self.ts). Read from what the process was started with and from that file,
  // frozen before anything below writes to process.env, and never written back. The machine's hostname only ever
  // DERIVES a name; it is never the root. The file is read here, never a request's Host.
  const selfConfigPath = path.resolve(
    cwd,
    String(
      resolveEnvValue(options, sourceEnv, "selfConfigPath", "MONAD_SELF_CONFIG_PATH") ||
        ((resolveEnvValue(options, sourceEnv, "stateDir", "ME_STATE_DIR"))
          ? path.join(String(resolveEnvValue(options, sourceEnv, "stateDir", "ME_STATE_DIR")), "self.json")
          : "env/self.json"),
    ),
  );
  const self = freezeSelf({
    namespace: resolveEnvValue(options, sourceEnv, "namespace", "ME_NAMESPACE"),
    selfIdentity: resolveEnvValue(options, sourceEnv, "selfIdentity", "MONAD_SELF_IDENTITY"),
    hostname: options.hostname || sourceEnv.MONAD_MACHINE_HOSTNAME || os.hostname(),
    env: { MONAD_LOCAL_ALIAS_ROOT: env.MONAD_LOCAL_ALIAS_ROOT, ...sourceEnv },
    legacyAliases: readStoredSelfNames(selfConfigPath),
  });

  writeEnv(env, "PORT", port);
  writeEnv(env, "MONAD_LISTEN_HOST", listenHost);
  writeEnv(env, "SEED", resolveEnvValue(options, sourceEnv, "seed", "SEED") || sourceEnv.ME_SEED);
  writeEnv(env, "ME_NAMESPACE", resolveEnvValue(options, sourceEnv, "namespace", "ME_NAMESPACE"));
  writeEnv(env, "ME_STATE_DIR", resolveEnvValue(options, sourceEnv, "stateDir", "ME_STATE_DIR"));
  writeEnv(env, "MONAD_CLAIM_DIR", resolveEnvValue(options, sourceEnv, "claimDir", "MONAD_CLAIM_DIR"));
  writeEnv(env, "MONAD_SELF_CONFIG_PATH", resolveEnvValue(options, sourceEnv, "selfConfigPath", "MONAD_SELF_CONFIG_PATH"));
  writeEnv(env, "MONAD_SELF_IDENTITY", resolveEnvValue(options, sourceEnv, "selfIdentity", "MONAD_SELF_IDENTITY"));
  writeEnv(env, "MONAD_SELF_HOSTNAME", resolveEnvValue(options, sourceEnv, "selfHostname", "MONAD_SELF_HOSTNAME") || nodeHostname);
  writeEnv(env, "MONAD_SELF_ENDPOINT", resolveEnvValue(options, sourceEnv, "selfEndpoint", "MONAD_SELF_ENDPOINT"));
  writeEnv(env, "MONAD_SELF_TAGS", stringifyList(options.selfTags) || sourceEnv.MONAD_SELF_TAGS);
  writeEnv(env, "MONAD_SELF_TYPE", resolveEnvValue(options, sourceEnv, "selfType", "MONAD_SELF_TYPE"));
  writeEnv(env, "MONAD_SELF_TRUST", resolveEnvValue(options, sourceEnv, "selfTrust", "MONAD_SELF_TRUST"));
  writeEnv(env, "MONAD_SELF_RESOURCES", stringifyList(options.selfResources) || sourceEnv.MONAD_SELF_RESOURCES);
  writeEnv(env, "GUI_PKG_DIST_DIR", resolveEnvValue(options, sourceEnv, "guiPkgDistDir", "GUI_PKG_DIST_DIR"));
  writeEnv(env, "ME_PKG_DIST_DIR", resolveEnvValue(options, sourceEnv, "mePkgDistDir", "ME_PKG_DIST_DIR"));
  writeEnv(env, "CLEAKER_PKG_DIST_DIR", resolveEnvValue(options, sourceEnv, "cleakerPkgDistDir", "CLEAKER_PKG_DIST_DIR"));
  writeEnv(env, "LOCAL_REACT_UMD_DIR", resolveEnvValue(options, sourceEnv, "reactUmdDir", "LOCAL_REACT_UMD_DIR"));
  writeEnv(env, "LOCAL_REACTDOM_UMD_DIR", resolveEnvValue(options, sourceEnv, "reactDomUmdDir", "LOCAL_REACTDOM_UMD_DIR"));
  writeEnv(env, "MONAD_ROUTES_PATH", resolveEnvValue(options, sourceEnv, "routesPath", "MONAD_ROUTES_PATH"));
  writeEnv(env, "MONAD_INDEX_PATH", resolveEnvValue(options, sourceEnv, "indexPath", "MONAD_INDEX_PATH"));
  writeEnv(env, "MONAD_FRONTEND_DIR", resolveEnvValue(options, sourceEnv, "frontendDir", "MONAD_FRONTEND_DIR"));
  writeEnv(env, "MONAD_MODULES", resolveEnvValue(options, sourceEnv, "modules", "MONAD_MODULES"));
  writeEnv(env, "MONAD_MAIN_SERVER_NAME", resolveEnvValue(options, sourceEnv, "mainServerName", "MONAD_MAIN_SERVER_NAME"));
  writeEnv(env, "MONAD_FETCH_TIMEOUT_MS", fetchProxyTimeoutMs);

  const selfNodeConfig = loadSelfNodeConfig({
    cwd,
    env,
    hostname: nodeHostname,
    port,
  });

  const localNamespaceRoot = self.root;

  return {
    cwd,
    env,
    listenHost,
    port,
    nodeHostname,
    nodeDisplayName: `${nodeHostname}:${port}`,
    fetchProxyTimeoutMs,
    // Resolve GUI/React asset dirs. Priority:
    //   1. Explicit env override
    //   2. node_modules (works standalone after npm install)
    //   3. Monorepo sibling path (works in all.this dev environment)
    mePkgDistDir: resolvePath(cwd, env.ME_PKG_DIST_DIR,
      resolveFirstExisting(cwd, "node_modules/this.me/dist", "../../../this/.me/npm/dist")),
    cleakerPkgDistDir: resolvePath(cwd, env.CLEAKER_PKG_DIST_DIR,
      resolveFirstExisting(cwd, "node_modules/cleaker/dist", "../../cleaker/npm/dist")),
    guiPkgDistDir: resolvePath(cwd, env.GUI_PKG_DIST_DIR,
      resolveFirstExisting(cwd, "node_modules/this.gui/dist", "../../../packages/GUI/npm/dist")),
    reactUmdDir: resolvePath(cwd, env.LOCAL_REACT_UMD_DIR,
      resolveFirstExisting(cwd, "node_modules/react/umd", "../../../packages/GUI/npm/node_modules/react/umd")),
    reactDomUmdDir: resolvePath(cwd, env.LOCAL_REACTDOM_UMD_DIR,
      resolveFirstExisting(cwd, "node_modules/react-dom/umd", "../../../packages/GUI/npm/node_modules/react-dom/umd")),
    routesPath: resolvePath(cwd, env.MONAD_ROUTES_PATH, "../routes.js"),
    // An index.html named outright wins; otherwise the front end's own; otherwise NONE. The repo's ../index.html is the
    // monad.ai docs site's page (GitHub Pages), never a monad's interface: serving it took over cleaker.me (2026-11-08).
    indexPath: env.MONAD_INDEX_PATH
      ? path.resolve(cwd, env.MONAD_INDEX_PATH)
      : env.MONAD_FRONTEND_DIR ? path.resolve(cwd, env.MONAD_FRONTEND_DIR, "index.html") : "",
    frontendDir: env.MONAD_FRONTEND_DIR ? resolvePath(cwd, env.MONAD_FRONTEND_DIR, ".") : null,
    modules: parseModuleList(env.MONAD_MODULES),
    mainServerName: normalizeMainServerName(env.MONAD_MAIN_SERVER_NAME),
    selfNodeConfig,
    localNamespaceRoot,
  };
}

export async function bootstrapMonad(options: MonadOptions = {}): Promise<MonadBootstrapResult> {
  const config = resolveMonadRuntimeConfig(options);

  const kernel = getKernel();
  // The credential of this machine's own callers (see http/internalToken.ts).
  ensureInternalToken(getKernelStateDir());
  // The claim store (claims and their private keys) is the monad's own: narrowed at every start, not only on the next claim.
  hardenClaimStore();

  // Declare the monad's identity expression in its own .me kernel.
  // This aligns with the browser-entry boot pattern: seed is the cryptographic anchor,
  // @ expression is the human-readable name — two separate concepts.
  // Only the short name (no dots) is valid for @; the full namespace is composed outside .me.
  const monadName = config.selfNodeConfig?.monadName ?? process.env.MONAD_NAME;
  if (monadName && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/i.test(monadName)) {
    try {
      (kernel as any)["@"](monadName.toLowerCase());
    } catch {
      // @ validation is strict — if the name doesn't pass, skip silently.
    }
  }

  seedSelfMonadIndexEntry(config);

  const rebuiltProjectedClaims = rebuildProjectedNamespaceClaims();
  // Root memories go under the root (kernel/self.ts), not under whatever self.json recorded as the surface identity.
  const semanticBootstrapRoot = normalizeNamespaceRootName(config.localNamespaceRoot);
  const seededSemanticBootstrap = ensureRootSemanticBootstrap(semanticBootstrapRoot);
  // The gateway's main server, as a public path of the root namespace.
  const mainServerSeed = seedMainServerName(semanticBootstrapRoot, config.mainServerName, {
    gatewayClaimed: hasAnyGatewayOwner(),
  });
  if (mainServerSeed === "kept") {
    console.warn(
      `[monad] MONAD_MAIN_SERVER_NAME=${config.mainServerName} ignored: the gateway is claimed, so ${MAIN_SERVER_NAME_PATH} in the namespace is the authority (change it with the owner's signature).`,
    );
  }

  // Start the resource usage ledger bridge: surface requests are counted in
  // memory and ONE signed aggregate per window goes to surface.usage.window
  // (no memory per request). Window: MONAD_USAGE_WINDOW_MS, default 10 min,
  // never below 1 min -- the policy lives in code (telemetryPolicy.ts), so it
  // holds on every restart whatever env.json says.
  // The interval is unref'd so it never prevents graceful process exit.
  const windowMs = resolveTelemetryIntervalMs(process.env.MONAD_USAGE_WINDOW_MS);
  defaultUsageLedger.start(windowMs);
  // On shutdown the open window's counts are written before the snapshot save.
  addBeforeShutdownSave(closeUsageWindowOnShutdown);

  // Start the host telemetry bridge: this host's own CPU/RAM/storage
  // (same numbers HostSurface shows) get written to surface.host.cpu/
  // memory/storage on a timer, so they're part of the queryable .me
  // knowledge graph, not just an ephemeral HTTP response.
  // Same policy: default 10 min, never below 1 min.
  const hostTelemetryMs = resolveTelemetryIntervalMs(process.env.MONAD_HOST_TELEMETRY_INTERVAL_MS);
  defaultHostTelemetryLedger.start(hostTelemetryMs);

  return {
    config,
    kernelStateDir: getKernelStateDir(),
    rebuiltProjectedClaims,
    seededSemanticBootstrap,
    usageLedgerStarted: defaultUsageLedger.isRunning,
    hostTelemetryLedgerStarted: defaultHostTelemetryLedger.isRunning,
  };
}
