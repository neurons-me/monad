import type { Memory } from "this.me";
import type { SelfSurfaceTrust, SelfSurfaceType } from "../http/selfMapping.js";
import type { MonadRuntimeConfig } from "../bootstrap.js";
import { listMonadRecords } from "../cli/runtime.js";
import { normalizeMeIdentityHash, resolveMeIdentityHashFromEnv } from "../identity/meIdentity.js";
import { getKernel, getKernelMemoryLog, saveSnapshot } from "./manager.js";

export interface MonadIndexEntry {
  monad_id: string;
  /** Root `.me` identity hash for ownership/claims. Distinct from mesh routing id. */
  identity_hash?: string;
  namespace: string;
  endpoint: string;
  name?: string;
  type?: SelfSurfaceType;
  trust?: SelfSurfaceTrust;
  public_key?: string;
  tags?: string[];
  claimed_namespaces?: string[];
  first_seen: number;
  last_seen: number;
  version?: string;
  capabilities?: string[];
  /** Where in the namespace tree this monad operates. Absent = treats as "/". */
  scope_path?: string;
  /**
   * Set ONLY by the remote `/.mesh/announce` path (meshAnnounce.ts) — 'pending'
   * for an unsigned or unverifiable announce, 'verified' once its Ed25519
   * signature checks out against its own claimed public_key. Absent (not
   * 'pending' or 'verified') on self-seeded (seedSelfMonadIndexEntry) and
   * CLI-derived (cliRecordToEntry) entries — those come from same-machine,
   * already-trusted sources, never the open remote announce endpoint, so
   * there's nothing to verify and nothing to gate. meshSelect.ts's
   * candidate filters exclude ONLY `status === 'pending'`, so absent and
   * 'verified' are both eligible — this keeps existing self/CLI entries
   * working unchanged.
   */
  status?: "pending" | "verified";
}

// Secret space path — encrypted at snapshot/persist time, plain in live memory.
const INDEX_ROOT = "_.mesh.monads";

function monadKey(monadId: string): string {
  return monadId.replace(/[^a-z0-9_.-]/g, "_");
}

// Navigate proxy chain by dot-path and call the leaf node to write.
// NOTE: (kernel as any)[fullDottedPath] does NOT traverse — it treats the
// entire dotted string as a single key. Traversal requires step-by-step access.
function nav(root: any, path: string): any {
  return path.split(".").reduce((proxy: any, key: string) => proxy[key], root);
}

// ── Liveness is not memory ──────────────────────────────────────────────────
// `last_seen` says "this monad answered recently". It changes every heartbeat
// (the process's own, every 30 s) and every accepted announce of a remote
// monad. The kernel is append-only: each write is a memory kept forever, so
// writing an entry only to move `last_seen` grew the VM's snapshot by ~4 MB a
// day (2,880 copies of the same entry; 121 MB measured 2026-12-16).
//
// So an entry is written to the kernel only when something other than
// `last_seen` changes. A newer `last_seen` alone is kept here, in RAM, and
// every read overlays it. After a restart this is empty: the stored
// `last_seen` is the last real write, so a remote monad counts as live again
// only once it announces again -- which is what liveness should mean.
// Keyed by the kernel instance, so a fresh kernel starts with no liveness.
const liveness = new WeakMap<object, Map<string, number>>();

function livenessOf(kernel: unknown): Map<string, number> {
  const k = kernel as object;
  let m = liveness.get(k);
  if (!m) { m = new Map(); liveness.set(k, m); }
  return m;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as object).filter((k) => (value as any)[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as any)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameExceptLastSeen(a: MonadIndexEntry, b: MonadIndexEntry): boolean {
  const { last_seen: _a, ...ra } = a;
  const { last_seen: _b, ...rb } = b;
  return canonical(ra) === canonical(rb);
}

function withLiveness(kernel: unknown, entry: MonadIndexEntry): MonadIndexEntry {
  const seen = livenessOf(kernel).get(monadKey(entry.monad_id));
  return seen !== undefined && seen > (entry.last_seen ?? 0) ? { ...entry, last_seen: seen } : entry;
}

function readStoredEntry(kernel: unknown, monadId: string): MonadIndexEntry | undefined {
  const result = (kernel as (path: string) => unknown)(`${INDEX_ROOT}.${monadKey(monadId)}`);
  return result !== null && result !== undefined && typeof result === "object"
    ? (result as MonadIndexEntry)
    : undefined;
}

/**
 * Writes or replaces a monad index entry in the local `.me` kernel.
 *
 * The index is the fast structural layer: it answers "who could serve this
 * namespace?" before the scoring engine decides "who should serve it?"
 *
 * An entry that differs from the stored one only in `last_seen` is not written:
 * its liveness is kept in RAM (see "Liveness is not memory" above). Returns
 * whether the kernel was written.
 */
export function writeMonadIndexEntry(entry: MonadIndexEntry, persist = false): boolean {
  const kernel = getKernel();
  const key = monadKey(entry.monad_id);
  const stored = readStoredEntry(kernel, entry.monad_id);
  const live = livenessOf(kernel);
  if (stored && sameExceptLastSeen(stored, entry)) {
    if (typeof entry.last_seen === "number") live.set(key, Math.max(live.get(key) ?? 0, entry.last_seen));
    return false;
  }
  nav(kernel, `${INDEX_ROOT}.${key}`)(entry);
  live.delete(key);
  if (persist) saveSnapshot();
  return true;
}

/** Reads a single local-kernel monad index entry by stable monad id. */
export function readMonadIndexEntry(monadId: string): MonadIndexEntry | undefined {
  const kernel = getKernel();
  const stored = readStoredEntry(kernel, monadId);
  return stored ? withLiveness(kernel, stored) : undefined;
}

/**
 * Lists local-kernel index entries ordered by freshness.
 *
 * This does not include the CLI record store; use `listMonadIndexAsync` when
 * discovering sibling monads running in other processes on the same machine.
 */
export function listMonadIndex(): MonadIndexEntry[] {
  const prefix = `${INDEX_ROOT}.`;
  const mems = getKernelMemoryLog() as ReadonlyArray<Memory>;
  const latest = new Map<string, MonadIndexEntry | null>();

  for (const mem of mems) {
    if (!mem.path.startsWith(prefix)) continue;
    // Only care about top-level entries, not sub-field writes.
    const key = mem.path.slice(prefix.length).split(".")[0];
    if (!key) continue;
    if (mem.operator === "-") {
      latest.set(key, null);
    } else if (mem.value !== null && mem.value !== undefined && typeof mem.value === "object" && "monad_id" in (mem.value as object)) {
      latest.set(key, mem.value as MonadIndexEntry);
    }
  }

  const kernel = getKernel();
  return [...latest.values()]
    .filter((v): v is MonadIndexEntry => v !== null)
    .map((v) => withLiveness(kernel, v))
    .sort(byRecency);
}

/**
 * Seeds the current process into the local monad index.
 *
 * Host-like tags are projected into `claimed_namespaces`, while all tags remain
 * available for selector constraints.
 */
export function seedSelfMonadIndexEntry(config: MonadRuntimeConfig): void {
  const self = config.selfNodeConfig;
  if (!self?.monadId) return;

  const now = Date.now();
  const existing = readMonadIndexEntry(self.monadId);
  const identityHash = resolveMeIdentityHashFromEnv(config.env) ?? existing?.identity_hash;
  // Include: existing claims + identity + any tags that look like hostnames
  // (tags with a dot or "localhost" are real hostnames, not labels like "primary").
  const tagClaims = (self.tags ?? []).filter((t) => t.includes(".") || t === "localhost");
  const claimed = Array.from(
    new Set(
      [...(existing?.claimed_namespaces ?? []), self.identity, ...tagClaims].filter(Boolean),
    ),
  );
  writeMonadIndexEntry(
    {
      monad_id: self.monadId,
      identity_hash: identityHash,
      namespace: self.identity,
      endpoint: self.endpoint,
      name: self.monadName,
      type: self.type,
      trust: self.trust,
      public_key: self.publicKey,
      tags: self.tags ?? [],
      capabilities: self.resources ?? [],
      claimed_namespaces: claimed,
      first_seen: existing?.first_seen ?? now,
      last_seen: now,
    },
    true,
  );
}

/** Updates the local heartbeat timestamp for this monad: in RAM only, never a new memory. */
export function touchSelfMonadLastSeen(monadId: string): void {
  const existing = readMonadIndexEntry(monadId);
  if (!existing) return;
  writeMonadIndexEntry({ ...existing, last_seen: Date.now() });
}

function normalizeNs(ns: string): string {
  return String(ns || "").trim().toLowerCase();
}

function byRecency(a: MonadIndexEntry, b: MonadIndexEntry): number {
  const t = b.last_seen - a.last_seen;
  if (t !== 0) return t;
  return (a.name ?? a.monad_id).localeCompare(b.name ?? b.monad_id);
}

/**
 * Finds local-kernel monads that claim a namespace.
 *
 * Results are ordered by `last_seen`, with deterministic name/id tie-breaking.
 */
export function findMonadsForNamespace(targetNs: string): MonadIndexEntry[] {
  const target = normalizeNs(targetNs);
  if (!target) return [];
  return listMonadIndex().filter((entry) => {
    if (normalizeNs(entry.namespace) === target) return true;
    return (entry.claimed_namespaces ?? []).some((ns) => normalizeNs(ns) === target);
  });
}

/** Finds a local-kernel monad by human name or full monad id. */
export function findMonadByName(nameOrId: string): MonadIndexEntry | undefined {
  const q = String(nameOrId || "").trim().toLowerCase();
  if (!q) return undefined;
  return listMonadIndex().find(
    (entry) =>
      (entry.name?.toLowerCase() === q) ||
      entry.monad_id === nameOrId ||
      normalizeNs(entry.monad_id) === q,
  );
}

/**
 * Adds namespaces to a monad's claimed set.
 *
 * This is the compatibility/fast-index layer. Rich per-namespace metadata lives
 * in `_.mesh.monads.<id>.claimed.<namespace>` and is read by the scoring engine.
 */
export function announceClaimedNamespaces(monadId: string, namespaces: string[]): void {
  const existing = readMonadIndexEntry(monadId);
  if (!existing) return;
  const merged = Array.from(
    new Set([...(existing.claimed_namespaces ?? []), ...namespaces].filter(Boolean)),
  );
  writeMonadIndexEntry({ ...existing, claimed_namespaces: merged }, true);
}

// ── CLI-backed async discovery ────────────────────────────────────────────────
// Each monad has its own isolated kernel. The shared state across all locally
// running monads lives in ~/.monad/monads/*/monad.json (the CLI record store).
// These async helpers merge local kernel entries with CLI filesystem records.

function cliRecordToEntry(r: Awaited<ReturnType<typeof listMonadRecords>>[number]): MonadIndexEntry {
  const ns = normalizeNs(r.namespace || r.identity || "");
  return {
    monad_id: `cli:${r.name}`,
    identity_hash: normalizeMeIdentityHash(r.identity_hash),
    namespace: ns || r.name,
    endpoint: r.endpoint,
    name: r.name,
    claimed_namespaces: ns ? [ns] : [],
    first_seen: new Date(r.startedAt).getTime() || Date.now(),
    last_seen: new Date(r.updatedAt).getTime() || Date.now(),
  };
}

/**
 * Finds namespace claimants across the local kernel and CLI record store.
 *
 * This is the bridge-facing discovery function. It sees sibling monad processes
 * because the CLI `monad.json` records are shared across processes.
 */
export async function findMonadsForNamespaceAsync(targetNs: string): Promise<MonadIndexEntry[]> {
  const target = normalizeNs(targetNs);
  if (!target) return [];

  const kernelEntries = findMonadsForNamespace(targetNs);
  let cliEntries: MonadIndexEntry[] = [];

  try {
    const records = await listMonadRecords();
    cliEntries = records
      .filter((r) => {
        const ns = normalizeNs(r.namespace || r.identity);
        return ns === target;
      })
      .map(cliRecordToEntry);
  } catch {
    // CLI home may not exist during dev runs
  }

  // Kernel entries take priority; CLI entries fill gaps not already in kernel.
  const seenEndpoints = new Set(kernelEntries.map((e) => normalizeNs(e.endpoint)));
  const merged = [
    ...kernelEntries,
    ...cliEntries.filter((e) => !seenEndpoints.has(normalizeNs(e.endpoint))),
  ];

  return merged.sort(byRecency);
}

/** Finds a monad by name/id across local kernel entries and CLI records. */
export async function findMonadByNameAsync(nameOrId: string): Promise<MonadIndexEntry | undefined> {
  const kernelResult = findMonadByName(nameOrId);
  if (kernelResult) return kernelResult;

  const q = String(nameOrId || "").trim().toLowerCase();
  try {
    const records = await listMonadRecords();
    const match = records.find((r) => r.name.toLowerCase() === q);
    if (match) return cliRecordToEntry(match);
  } catch {}

  return undefined;
}

/** Lists local-kernel entries plus all CLI-known monads, deduped by endpoint. */
export async function listMonadIndexAsync(): Promise<MonadIndexEntry[]> {
  const kernelEntries = listMonadIndex();
  let cliEntries: MonadIndexEntry[] = [];

  try {
    const records = await listMonadRecords();
    cliEntries = records.map(cliRecordToEntry);
  } catch {}

  const seenEndpoints = new Set(kernelEntries.map((e) => normalizeNs(e.endpoint)));
  const merged = [
    ...kernelEntries,
    ...cliEntries.filter((e) => !seenEndpoints.has(normalizeNs(e.endpoint))),
  ];

  return merged.sort(byRecency);
}
