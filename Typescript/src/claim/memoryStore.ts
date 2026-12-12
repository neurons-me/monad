import crypto from "crypto";
import { normalizeNamespaceRootName } from "../namespace/identity.js";
import {
  getKernel,
  kernelPathFor,
  namespaceToKernelPrefix,
  getRootNamespace,
  isForeignNamespaceCollapsingToRoot,
  getKernelMemoryLog,
} from "../kernel/manager.js";
import type { Memory } from "this.me";

export interface SemanticMemoryRow {
  id: number;
  namespace: string;
  path: string;
  operator: string | null;
  data: unknown;
  hash: string;
  prevHash: string;
  signature: string | null;
  timestamp: number;
}

export interface HostMemoryHistoryRow extends SemanticMemoryRow {
  namespace: string;
  username: string;
  fingerprint: string;
  host_key: string;
}

export interface AuthorizedHostRow {
  id: string;
  namespace: string;
  username: string;
  host_key: string;
  fingerprint: string;
  public_key: string;
  hostname: string;
  label: string;
  local_endpoint: string;
  attestation: string;
  capabilities_json: string;
  status: "authorized" | "revoked";
  created_at: number;
  last_used: number;
  revoked_at: number | null;
}

export function isSystemSemanticPath(pathInput: string): boolean {
  const path = String(pathInput || "").trim().toLowerCase();
  return path.startsWith("schema.") || path.startsWith("gui.");
}

// ─── session nonces (ephemeral, in-memory) ───────────────────────────────────

interface NonceRecord { nonce: string; iat: number; exp: number }
const _nonces = new Map<string, NonceRecord>();

export function createSessionNonce(
  usernameInput: string,
  ttlMs = 120_000,
): { username: string; nonce: string; iat: number; exp: number } {
  const username = usernameInput.trim().toLowerCase();
  const iat = Date.now();
  const exp = iat + Math.max(1_000, ttlMs);
  const nonce = crypto.randomBytes(24).toString("base64url");
  _nonces.set(username, { nonce, iat, exp });
  return { username, nonce, iat, exp };
}

export function consumeSessionNonce(usernameInput: string, nonceInput: string): boolean {
  const username = usernameInput.trim().toLowerCase();
  const nonce = nonceInput.trim();
  if (!username || !nonce) return false;
  const record = _nonces.get(username);
  if (!record) return false;
  const valid = record.nonce === nonce && record.exp >= Date.now();
  if (valid) _nonces.delete(username);
  return valid;
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function kernelWrite(namespace: string, path: string, data: unknown, operator?: string | null): void {
  const kernel = getKernel();
  const kpath = kernelPathFor(namespace, path);

  // Tombstone semantics for operator "-" are implemented at the
  // semantic-memory branch-read layer (buildSemanticBranchTreeForNamespace
  // below calls deleteDeepValue when it sees operator === "-" on the
  // stored row) — but that row's `operator` field has to actually BE "-"
  // for that to ever fire. Confirmed live (2026-09 incident): it wasn't.
  // `.me`'s own kernel.execute()/postulate() chain already accepts and
  // correctly stores whatever operator it's given (me/Typescript's
  // core.ts handleSelfTarget -> self.postulate(path, body, operator)) —
  // the gap was entirely here: this call used to drop the 3rd argument
  // on the floor, so every write through this branch became operator:null
  // regardless of what the caller asked for, and a "delete" silently
  // turned into an unconditional overwrite. Fixed by actually passing it
  // through — see me/Typescript's core.ts/me.ts for the matching half of
  // this fix (execute() previously had no parameter to carry operator at
  // all).

  // Operator "=" here means "set" (the monad's contract: claim seeds, root schema seeds, tests). It used to go
  // through the proxy's eval syntax, `scope["="](leaf, data)`, which in .me is the FORMULA operator: a string is
  // evaluated as an expression, so plain text was stored with expression and value undefined (text seeds lost, and
  // the 158 root seeds re-inserted on every start). execute() keeps operator "=" and stores the literal value, for
  // every type (tests/semanticSeedLiteral.test.ts).
  kernel.execute(`me://self:write/${kpath.split(".").join("/")}`, data, operator ?? null);
}

function kernelRead(namespace: string, path: string): unknown {
  const kpath = kernelPathFor(namespace, path);
  const mems = allMemories();
  for (let i = mems.length - 1; i >= 0; i--) {
    const m = mems[i]!;
    if (m.path === kpath) {
      return m.operator === "-" ? undefined : m.value;
    }
  }
  return undefined;
}

function memoryToRow(mem: Memory, index: number, root: string = getRootNamespace()): SemanticMemoryRow {
  const kpath = mem.path;
  let namespace = root;
  let path = kpath;

  if (kpath.startsWith("users.")) {
    const rest = kpath.slice("users.".length);
    const dot = rest.indexOf(".");
    if (dot !== -1) {
      const username = rest.slice(0, dot);
      path = rest.slice(dot + 1);
      namespace = `${username}.${root}`;
    }
  }

  return {
    id: index,
    namespace,
    path,
    operator: mem.operator as string | null,
    data: mem.value,
    hash: mem.hash,
    prevHash: mem.prevHash ?? "",
    signature: null,
    timestamp: mem.timestamp,
  };
}

function allMemories(): ReadonlyArray<Memory> {
  return getKernelMemoryLog() as ReadonlyArray<Memory>;
}

function memoriesForPrefix(prefix: string): Memory[] {
  if (!prefix) {
    // root namespace: exclude user sub-paths (users.X.*)
    return allMemories().filter((m) => {
      if (!m.path.startsWith("users.")) return true;
      const afterUsers = m.path.slice("users.".length);
      return !afterUsers.includes("."); // pointer level only (users.alice), not (users.alice.profile)
    });
  }
  // Normalize: strip trailing dot so we always check startsWith(p + ".")
  const p = prefix.endsWith(".") ? prefix.slice(0, -1) : prefix;
  // For user-namespace prefix (users.X): exclude the pointer itself, only include sub-paths
  const isUserPrefix = /^users\.[^.]+$/.test(p);
  if (isUserPrefix) {
    return allMemories().filter((m) => m.path.startsWith(`${p}.`));
  }
  return allMemories().filter((m) => m.path === p || m.path.startsWith(`${p}.`));
}

// ─── core memory API ─────────────────────────────────────────────────────────

export function appendSemanticMemory(input: {
  namespace: string;
  path: string;
  operator?: string | null;
  data: unknown;
  signature?: string | null;
  expectedPrevHash?: string;
  timestamp?: number;
}): SemanticMemoryRow {
  const namespace = input.namespace.trim().toLowerCase();
  const path = input.path.trim();
  if (!namespace || !path) throw new Error("INVALID_MEMORY_INPUT");

  // This is the ONE function every write path in the codebase funnels
  // through (commitHandler, rootCommandHandler/recordMemory, keychain.ts,
  // records.ts's own claim-projection writes, session.ts, claims.ts,
  // usageLedger.ts, hostTelemetryLedger.ts, Blockchain/users.ts,
  // claimSemantics.ts, semanticBootstrap.ts -- confirmed by grepping every
  // caller). It is therefore the right single place to close this, rather
  // than re-adding the same check at every perimeter handler (syncHandler.ts
  // already had its own copy of this check before this one was added here;
  // that one is now a redundant-but-harmless early exit for the commit
  // path specifically -- this is the version that actually protects every
  // OTHER path too, including POST / (rootCommandHandler), which had none
  // of this at all and needed no claim/signature whatsoever to reach here).
  //
  // Proven exploitable via TWO independent real HTTP paths in
  // namespaceCollisionAuthorization.test.ts before this guard existed here:
  // (1) a claimed-but-foreign namespace string authorizing a commit that
  // physically collided with the real root's data, and (2) a fully
  // anonymous POST / request whose unrecognized Host header resolved to a
  // namespace ("unknown") that ALSO collapses onto the same kernel-root
  // storage, requiring no identity at all.
  if (isForeignNamespaceCollapsingToRoot(namespace)) {
    throw new Error("FOREIGN_NAMESPACE_REJECTED");
  }

  // Defence in depth for Fallo 4 (the HTTP surfaces refuse it first, replay.ts isSecretScopeWrite): kernel.execute
  // with operator "_" does NOT declare a scope (that is .me's registerStealthScope); it stored the key and the values
  // as plain rows. No write that reaches the monad may declare one.
  if (String(input.operator ?? "").trim() === "_") {
    throw new Error("SECRET_SCOPE_LOCAL_ONLY");
  }

  kernelWrite(namespace, path, input.data, input.operator);

  const mems = allMemories();
  const last = mems[mems.length - 1];
  if (!last) throw new Error("MEMORY_WRITE_FAILED");

  return memoryToRow(last, mems.length - 1);
}

export function listSemanticMemoriesByNamespace(
  namespaceInput: string,
  options: { prefix?: string; limit?: number } = {},
): SemanticMemoryRow[] {
  const namespace = namespaceInput.trim().toLowerCase();
  if (!namespace) return [];

  const prefix = namespaceToKernelPrefix(namespace);
  const pathFilter = options.prefix ? `${prefix ? prefix + "." : ""}${options.prefix}` : prefix;
  const limit = Math.max(1, Math.min(5_000, options.limit ?? 500));

  const mems = memoriesForPrefix(pathFilter);
  return mems.slice(-limit).map((m, i) => memoryToRow(m, i));
}

export function listSemanticMemoriesByNamespaceBranch(
  namespaceInput: string,
  branchPathInput: string,
  options: { limit?: number } = {},
): SemanticMemoryRow[] {
  const namespace = namespaceInput.trim().toLowerCase();
  if (!namespace) return [];

  const branchPath = branchPathInput.split(".").filter(Boolean).join(".");
  if (!branchPath) return listSemanticMemoriesByNamespace(namespace, options);

  const prefix = namespaceToKernelPrefix(namespace);
  const fullBranch = prefix ? `${prefix}.${branchPath}` : branchPath;
  const limit = Math.max(1, Math.min(5_000, options.limit ?? 500));

  const mems = memoriesForPrefix(fullBranch);
  return mems.slice(-limit).map((m, i) => memoryToRow(m, i));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function setDeepValue(target: Record<string, unknown>, pathInput: string, value: unknown): void {
  const parts = pathInput.split(".").filter(Boolean);
  if (!parts.length) return;
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length; i++) {
    const key = parts[i]!;
    if (i === parts.length - 1) { cursor[key] = value; return; }
    if (!isPlainObject(cursor[key])) cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
}

function deleteDeepValue(target: Record<string, unknown>, pathInput: string): void {
  const parts = pathInput.split(".").filter(Boolean);
  if (!parts.length) return;
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    if (!isPlainObject(cursor[key])) return;
    cursor = cursor[key] as Record<string, unknown>;
  }
  delete cursor[parts[parts.length - 1]!];
}

export function buildSemanticTreeForNamespace(
  namespaceInput: string,
  options: { prefix?: string; limit?: number } = {},
): Record<string, unknown> {
  const memories = withoutSecretScopeRows(
    listSemanticMemoriesByNamespace(namespaceInput, { ...options, limit: options.limit ?? 10_000 }),
  );
  const tree: Record<string, unknown> = {};
  for (const mem of memories) {
    if (mem.operator === "-") { deleteDeepValue(tree, mem.path); continue; }
    setDeepValue(tree, mem.path, mem.data);
  }
  return tree;
}

export function buildSemanticBranchTreeForNamespace(
  namespaceInput: string,
  branchPathInput: string,
  options: { limit?: number } = {},
): Record<string, unknown> {
  const memories = withoutSecretScopeRows(
    listSemanticMemoriesByNamespaceBranch(namespaceInput, branchPathInput, { limit: options.limit ?? 10_000 }),
  );
  const tree: Record<string, unknown> = {};
  for (const mem of memories) {
    if (mem.operator === "-") { deleteDeepValue(tree, mem.path); continue; }
    setDeepValue(tree, mem.path, mem.data);
  }
  return tree;
}

function getDeepValue(target: unknown, pathInput: string): unknown {
  const parts = pathInput.split(".").filter(Boolean);
  let cursor = target;
  for (const part of parts) {
    if (!isPlainObject(cursor)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

export function readSemanticBranchForNamespace(namespaceInput: string, pathInput: string): unknown {
  const path = pathInput.split(".").filter(Boolean).join(".");
  if (!path) return buildSemanticTreeForNamespace(namespaceInput);
  const tree = buildSemanticBranchTreeForNamespace(namespaceInput, path);
  return getDeepValue(tree, path);
}

/**
 * What a reader without a key may see at a namespace path, answered by the kernel itself (this.me projectPublic):
 * secret scopes, what lives under them and declarations the kernel holds back are left out by the kernel, not by
 * filtering log rows here. Used by every public read (http/pathResolver.ts). No fallback to the log rows: a kernel
 * without projectPublic is refused at startup (runtime/hostResolver.ts REQUIRED_ME).
 *
 * The internal readers (keychain, gateway authority, apps, groups) keep readSemanticBranchForNamespace: they decide
 * permissions and must not be answered from the public view.
 */
export function readPublicBranchForNamespace(namespaceInput: string, pathInput: string): unknown {
  const namespace = String(namespaceInput || "").trim().toLowerCase();
  const path = String(pathInput || "").split(".").filter(Boolean).join(".");
  if (!namespace || !path) return undefined;

  const kernel = getKernel() as unknown as { projectPublic(path: string): unknown };
  const isRoot = namespaceToKernelPrefix(namespace) === "";

  // The root's handle directory: users.<handle> holds each handle's entry ({ namespace }), and under it lives that
  // handle's own namespace, which is read through that namespace, never through the root. So the root answers the
  // entry only (the kernel's exact value at users.<handle>), and nothing for a handle without one.
  if (isRoot && path === "users") {
    const listed = kernel.projectPublic("users");
    if (!isPlainObject(listed)) return undefined;
    const directory: Record<string, unknown> = {};
    for (const handle of Object.keys(listed)) {
      const entry = directoryEntry(kernel.projectPublic(`users.${handle}`));
      if (entry) directory[handle] = entry;
    }
    return Object.keys(directory).length > 0 ? directory : undefined;
  }
  if (isRoot && /^users\.[^.]+$/.test(path)) {
    return directoryEntry(kernel.projectPublic(path));
  }

  return kernel.projectPublic(kernelPathFor(namespace, path));
}

/** A handle directory entry is `{ namespace: string }`; anything else at users.<handle> is not one. */
function directoryEntry(value: unknown): { namespace: string } | undefined {
  if (!isPlainObject(value) || typeof value.namespace !== "string" || !value.namespace) return undefined;
  return { namespace: value.namespace };
}

export function readSemanticValueForNamespace(namespaceInput: string, pathInput: string): unknown {
  return kernelRead(namespaceInput, pathInput);
}

// ─── secret scopes (A0) ──────────────────────────────────────────────────────
//
// A secret scope (operator "_") is not answered to a reader without its key, and its existence is not answered
// either: no name, value, child or neighbour under it may reach a public tree, a public ledger row or a different
// status code (A0, A2, A3). The scopes are read from TWO sources, because either one alone misses some:
//   - the kernel's localSecrets (scopes declared in this process; holds the key, lost on restart);
//   - the memory log's own rows with operator "_" (survives restarts and replays, never holds the key; .me stores
//     the declaration row as "***").
// A scope at "" (the kernel root) covers everything.

/** Kernel paths of every declared secret scope, from localSecrets and from the log's "_" rows. */
export function collectSecretScopePrefixes(
  memories: ReadonlyArray<{ path: string; operator?: string | null }> = allMemories(),
  localSecrets: Record<string, unknown> = ((getKernel() as any).localSecrets ?? {}) as Record<string, unknown>,
): Set<string> {
  const scopes = new Set<string>();
  for (const key of Object.keys(localSecrets || {})) scopes.add(String(key));
  for (const mem of memories) {
    if (String(mem?.operator ?? "").trim() === "_") scopes.add(String(mem.path ?? ""));
  }
  return scopes;
}

/** True when a kernel path is a secret scope's root or anything under it. */
export function isKernelPathInSecretScope(kpath: string, scopes: ReadonlySet<string> = collectSecretScopePrefixes()): boolean {
  if (scopes.size === 0) return false;
  if (scopes.has("")) return true;
  for (const scope of scopes) {
    if (kpath === scope || kpath.startsWith(scope + ".")) return true;
  }
  return false;
}

/** True when a namespace-relative path is a secret scope's root or anything under it. */
export function isPathInSecretScope(
  namespaceInput: string,
  pathInput: string,
  scopes: ReadonlySet<string> = collectSecretScopePrefixes(),
): boolean {
  const path = String(pathInput || "").split(".").filter(Boolean).join(".");
  return isKernelPathInSecretScope(kernelPathFor(String(namespaceInput || "").trim().toLowerCase(), path), scopes);
}

/**
 * Rows of any shape that carry a namespace and a path (semantic rows, ledger blocks) with every row inside a secret
 * scope removed, the scope's own "_" declaration row included. Used for every public tree and every public log read.
 */
export function withoutSecretScopeRows<T extends { namespace?: string; path?: string; operator?: string | null }>(
  rows: readonly T[],
  scopes: ReadonlySet<string> = collectSecretScopePrefixes(),
): T[] {
  return rows.filter((row) => {
    if (String(row?.operator ?? "").trim() === "_") return false;
    if (scopes.size === 0) return true;
    return !isPathInSecretScope(String(row?.namespace ?? ""), String(row?.path ?? ""), scopes);
  });
}

export function listSemanticMemoriesByRootNamespace(
  rootNamespaceInput: string,
  options: { limit?: number; includeSystem?: boolean } = {},
): SemanticMemoryRow[] {
  const rootNamespace = normalizeNamespaceRootName(rootNamespaceInput);
  if (!rootNamespace) return [];

  const limit = Math.max(1, Math.min(5_000, options.limit ?? 500));
  const mems = allMemories();
  const root = getRootNamespace();
  // The log can hold hundreds of thousands of entries but only a handful of
  // distinct namespaces: normalize each distinct namespace once, and stop at
  // `limit` instead of building every row first and slicing afterwards.
  const sameRoot = new Map<string, boolean>();
  const out: SemanticMemoryRow[] = [];
  for (let i = 0; i < mems.length && out.length < limit; i++) {
    const row = memoryToRow(mems[i]!, i, root);
    let match = sameRoot.get(row.namespace);
    if (match === undefined) {
      match = normalizeNamespaceRootName(row.namespace) === rootNamespace;
      sameRoot.set(row.namespace, match);
    }
    if (!match) continue;
    if (!options.includeSystem && isSystemSemanticPath(row.path)) continue;
    out.push(row);
  }
  return out;
}

// ─── authorized hosts (kernel-backed projection) ─────────────────────────────

function normalizeHostKey(input: string): string {
  return input.trim().toLowerCase()
    .replace(/\.local$/i, "")
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function hostKernelPrefix(namespace: string, hostKey: string): string {
  const prefix = namespaceToKernelPrefix(namespace);
  return prefix ? `${prefix}.host.${hostKey}` : `host.${hostKey}`;
}

export function listHostsByNamespace(namespaceInput: string, usernameInput: string): AuthorizedHostRow[] {
  const namespace = namespaceInput.trim().toLowerCase();
  const username = usernameInput.trim().toLowerCase();
  if (!username) return [];

  const targetNs = namespace || `${username}.${getRootNamespace()}`;
  const prefix = namespaceToKernelPrefix(targetNs);
  const hostsPrefix = prefix ? `${prefix}.host` : "host";

  const mems = memoriesForPrefix(hostsPrefix);
  const hostMap = new Map<string, AuthorizedHostRow>();

  for (const mem of mems) {
    const rel = mem.path.slice(hostsPrefix.length + 1); // e.g. "macbook.status"
    const dot = rel.indexOf(".");
    if (dot === -1) continue;
    const hkey = rel.slice(0, dot);
    const field = rel.slice(dot + 1);

    if (!hostMap.has(hkey)) {
      hostMap.set(hkey, {
        id: crypto.randomUUID(),
        namespace: targetNs,
        username,
        host_key: hkey,
        fingerprint: "",
        public_key: "",
        hostname: "",
        label: hkey,
        local_endpoint: "localhost:8161",
        attestation: "",
        capabilities_json: "[]",
        status: "authorized",
        created_at: mem.timestamp,
        last_used: mem.timestamp,
        revoked_at: null,
      });
    }

    const row = hostMap.get(hkey)!;
    const val = mem.value;
    switch (field) {
      case "fingerprint": row.fingerprint = String(val ?? ""); break;
      case "public_key": row.public_key = String(val ?? ""); break;
      case "hostname": row.hostname = String(val ?? ""); break;
      case "label": row.label = String(val ?? ""); break;
      case "local_endpoint": row.local_endpoint = String(val ?? ""); break;
      case "attestation": row.attestation = String(val ?? ""); break;
      case "capabilities": row.capabilities_json = JSON.stringify(Array.isArray(val) ? val : []); break;
      case "status":
        row.status = String(val ?? "").toLowerCase() === "revoked" ? "revoked" : "authorized";
        if (row.status === "revoked") row.revoked_at = mem.timestamp;
        break;
      case "last_used": row.last_used = Number(val ?? mem.timestamp); break;
    }
    if (mem.timestamp > row.last_used) row.last_used = mem.timestamp;
  }

  return [...hostMap.values()].sort((a, b) => b.last_used - a.last_used);
}

export function listHostsByUsername(usernameInput: string): AuthorizedHostRow[] {
  return listHostsByNamespace("", usernameInput);
}

export function getHostStatus(
  namespaceInput: string,
  usernameInput: string,
  fingerprintInput: string,
): "authorized" | "revoked" | null {
  const hosts = listHostsByNamespace(namespaceInput, usernameInput);
  const host = hosts.find((h) => h.fingerprint === fingerprintInput.trim());
  return host?.status ?? null;
}

export function listHostMemoryHistory(
  namespaceInput: string,
  usernameInput: string,
  fingerprintInput: string,
  limitInput = 200,
): HostMemoryHistoryRow[] {
  const namespace = namespaceInput.trim().toLowerCase();
  const username = usernameInput.trim().toLowerCase();
  const fingerprint = fingerprintInput.trim();
  if (!namespace || !username || !fingerprint) return [];

  const hosts = listHostsByNamespace(namespace, username);
  const host = hosts.find((h) => h.fingerprint === fingerprint);
  const hostKey = host ? host.host_key : normalizeHostKey(fingerprint);

  const prefix = hostKernelPrefix(namespace, hostKey);
  const limit = Math.max(1, Math.min(2_000, limitInput));
  const mems = memoriesForPrefix(prefix).slice(-limit);

  return mems.map((m, i) => ({
    ...memoryToRow(m, i),
    namespace,
    username,
    fingerprint,
    host_key: hostKey,
  }));
}

export function rebuildAuthorizedHostsProjection(_usernameInput?: string): number {
  // no-op: kernel memories are the source of truth, no separate projection needed
  return 0;
}
