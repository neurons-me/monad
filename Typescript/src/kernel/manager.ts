import ME from "this.me";
import { parseNamespaceExpression } from "cleaker";
import { MACHINE_ROOT, resolveSelf, resetSelfForTests } from "./self.js";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  renameSync,
} from "fs";
import { resolve, join } from "path";
import { ensurePrivateDir, tightenPrivateFile, PRIVATE_FILE_MODE } from "./privateFs.js";
import { acquireProcessLock } from "./stateDirLock.js";
import { normalizeNamespaceRootName } from "../namespace/identity.js";

const DEFAULT_ME_STATE_DIR = resolve(process.cwd(), "me-state");

let _kernel: InstanceType<typeof ME> | null = null;

// ─── single-process-per-stateDir exclusion ───────────────────────────────
// The installation-authorization mechanism (claim/installationAuthorization.ts)
// depends on exactly one live process ever treating a given stateDir as its
// own kernel — its whole reclaim-an-"in-flight"-record design assumes an
// in-flight marker can only ever be the residue of an INTERRUPTED attempt,
// never a genuinely concurrent one. That assumption was unverified and, on
// investigation, FALSE at the point the previous check ran:
// startMonadProcess()'s own "already running" check (readMonadRecord +
// pidAlive) has a real TOCTOU race — confirmed empirically, two concurrent
// calls under the same name can both proceed. What accidentally prevented
// two live processes from coexisting was two racing calls usually landing
// on the SAME free port and one losing the OS-level bind — not a designed
// guarantee, and not one that holds with two different explicit ports.
//
// This closes it at the one place every process that actually TOUCHES a
// stateDir must go through, regardless of how it was launched (the
// `monads` CLI, netget's startNetgetMonad(), or a test's createMonadApp()
// with a hand-set ME_STATE_DIR) — getKernel(), not startMonadProcess()'s
// own launcher-side check, which only covers ITS OWN specific call path.
let _lockPath: string | null = null;
let _releaseLock: (() => void) | null = null;
let _lockExitHandler: (() => void) | null = null;

// Deliberately ONLY the 'exit' event, no SIGTERM/SIGINT handlers of our
// own. kernel/persist.ts's setupPersistence() already owns SIGTERM/SIGINT
// for the real server path (saves, then calls process.exit(0)) — Node
// invokes same-event listeners in registration order, so a second
// SIGTERM/SIGINT handler registered here that ALSO calls process.exit()
// races it and can short-circuit the save entirely if it happens to run
// first (confirmed the hard way: this exact mistake broke
// identityRootPersistence.process.test.ts's SIGTERM-save assertion the
// first time this lock was added). 'exit' fires exactly once no matter
// which path triggers it — persist.ts's own process.exit(0), a caller's,
// or the normal event-loop-drained case — so this never needs to compete
// for the same event or decide whether it's safe to terminate the process
// itself. A SIGKILL, or a SIGTERM with truly no listener anywhere, leaves
// the lock file stale on disk; that is by design, not a gap — the next
// acquireStateDirLock() call reclaims it via the pid-liveness check below,
// which is exactly the "recovery after a crash" guarantee this exists to
// provide, not merely tolerate.
function registerStateDirLockCleanup(): void {
  if (_lockExitHandler) return; // already registered for this process
  _lockExitHandler = () => releaseStateDirLock();
  process.on("exit", _lockExitHandler);
}

function unregisterStateDirLockCleanup(): void {
  if (_lockExitHandler) process.removeListener("exit", _lockExitHandler);
  _lockExitHandler = null;
}

/**
 * Acquires the exclusive lock for `stateDir`, or throws `STATE_DIR_ALREADY_IN_USE`
 * if a genuinely live process already holds it. A lock file whose recorded
 * pid is NOT alive is stale (the process that held it crashed or was
 * killed without running its own cleanup) and is reclaimed automatically —
 * recovery must never require manual intervention just because a prior
 * process died uncleanly.
 *
 * Deliberately held for the ENTIRE process lifetime, not just at startup:
 * the guarantee is "one live process may use this stateDir," not "no two
 * processes may start at the exact same instant" — a lock released right
 * after boot would let a SECOND process acquire it later while the first
 * is still running, which is exactly the scenario this exists to prevent.
 */
function acquireStateDirLock(stateDir: string): void {
  if (_lockPath === stateDir && _releaseLock) return;
  _releaseLock = acquireProcessLock(stateDir);
  _lockPath = stateDir;
  registerStateDirLockCleanup();
}

/** Release only this process's ownership record, never a successor's lock. */
export function releaseStateDirLock(): void {
  _releaseLock?.();
  _releaseLock = null;
  _lockPath = null;
  unregisterStateDirLockCleanup();
}

/**
 * Read-only view of the kernel's append-only memory log, WITHOUT the per-call
 * copy that `kernel.memories` makes (`toPublicMemories` allocates one object
 * per memory -- on a 500k-entry log that is ~0.8 s and heavy GC, paid on every
 * HTTP request). Callers must treat the entries as immutable and must pick the
 * fields they expose (path/operator/value/hash/prevHash/timestamp) instead of
 * handing entries to the wire: unlike the public copy, these entries still
 * carry the kernel's internal `effectiveSecret`.
 *
 * Falls back to the public getter if the kernel no longer keeps its log in a
 * `_memories` array, so a kernel change degrades to slow, never to wrong.
 */
export function getKernelMemoryLog(): ReadonlyArray<{
  path: string; operator: string | null; value: unknown; hash: string; prevHash?: string; timestamp: number;
}> {
  const kernel = getKernel() as unknown as { _memories?: unknown; memories?: unknown };
  const raw = kernel._memories;
  if (Array.isArray(raw)) return raw as never;
  return (kernel.memories ?? []) as never;
}

export function getKernelStateDir(): string {
  const configured = String(process.env.ME_STATE_DIR || "").trim();
  return configured ? resolve(configured) : DEFAULT_ME_STATE_DIR;
}

export function getKernelStatePath(...segments: string[]): string {
  return resolve(getKernelStateDir(), ...segments);
}

export function getKernel(): InstanceType<typeof ME> {
  if (_kernel) return _kernel;

  const seed = process.env.SEED || process.env.ME_SEED;
  if (!seed) throw new Error("SEED is required — set it in your environment before starting monad.ai");

  ensurePrivateDir(getKernelStateDir());
  tightenPrivateFile(getKernelStatePath("snapshot.json"));
  acquireStateDirLock(getKernelStateDir());

  _kernel = new ME(seed, {
    store: new ME.DiskStore({ baseDir: getKernelStateDir() }),
  });

  const snapshotPath = getKernelStatePath("snapshot.json");
  if (existsSync(snapshotPath)) {
    try {
      const raw = readFileSync(snapshotPath, "utf8");
      _kernel.hydrate(JSON.parse(raw));
      console.log("[kernel] hydrated from snapshot");
    } catch (e) {
      // Durability boundary (security battery, modules/monad/Typescript/tests/Security/):
      // a corrupted/truncated snapshot.json must never be silently discarded
      // in place — the very next saveSnapshot() call (e.g. on the next
      // SIGTERM) would otherwise overwrite it with this session's near-empty
      // in-memory state, permanently destroying whatever the last GOOD
      // snapshot actually held. Preserve the bad bytes on disk (best effort;
      // never throws) before falling back to an empty kernel, so the failure
      // is forensically recoverable instead of quietly compounding on the
      // next save. This does not promise recovery of unconfirmed writes —
      // only that a write that already made it to disk isn't destroyed by a
      // later save that doesn't know it was ever there.
      try {
        const quarantinePath = getKernelStatePath(`snapshot.json.corrupted-${Date.now()}`);
        renameSync(snapshotPath, quarantinePath);
        console.error(
          "[kernel] snapshot hydration failed — corrupted file preserved at",
          quarantinePath,
          "— starting fresh:",
          e,
        );
      } catch (quarantineErr) {
        console.error(
          "[kernel] snapshot hydration failed AND could not quarantine the corrupted file — starting fresh:",
          e,
          quarantineErr,
        );
      }
    }
  }

  return _kernel;
}

/**
 * Same write as saveSnapshot() below, but rethrows instead of swallowing —
 * saveSnapshot()'s own catch-and-log contract is relied on elsewhere (fire-
 * and-forget after an ordinary write), so it stays as-is for every existing
 * caller. This variant exists for callers that must actually know whether
 * the write reached disk before deciding a caller-visible outcome (e.g.
 * gatewayAuthority.ts's first-bootstrap gate, which must not finalize an
 * installation authorization as consumed on the strength of an in-memory
 * mutation alone — see installationAuthorization.ts's header comment).
 */
export function saveSnapshotOrThrow(): void {
  if (!_kernel) throw new Error("KERNEL_NOT_READY");
  const stateDir = getKernelStateDir();
  ensurePrivateDir(stateDir);
  const snapshotPath = getKernelStatePath("snapshot.json");
  const snapshot = _kernel.exportSnapshot();
  const payload = JSON.stringify(snapshot);
  // Durability boundary: write-then-rename, not an in-place write. A
  // process killed mid-write (SIGKILL, OOM, host crash) leaves the
  // canonical snapshot.json untouched — either the previous complete file
  // is still there, or the new complete file replaced it — never a
  // truncated hybrid of both. A same-directory rename is atomic at the
  // filesystem level on the platforms this runs on (POSIX rename(2); the
  // security battery's process-interruption tests verify this against a
  // real SIGKILL, not just reasoning about it).
  const tmpPath = getKernelStatePath(`.snapshot.json.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  // Created private (0600), not made private afterwards: the rename makes this file snapshot.json.
  writeFileSync(tmpPath, payload, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
  renameSync(tmpPath, snapshotPath);
  console.log("[kernel] snapshot saved to", snapshotPath);
}

export function saveSnapshot(): void {
  try {
    saveSnapshotOrThrow();
  } catch (e) {
    console.error("[kernel] snapshot save failed:", e);
  }
}

/**
 * Reads a path from the LAST snapshot.json actually written to disk, via a
 * fresh, throwaway kernel instance hydrated straight from that file — never
 * the live in-memory `_kernel` singleton. `kernelSet`/`kernelWrite` mutate
 * the in-memory kernel immediately; saveSnapshot's own disk write can still
 * fail, or simply not have run yet. Anywhere "did this survive to durable
 * storage" must be answered precisely — not "does the in-memory object
 * currently say so" — reads through here instead of the ordinary get.
 * Returns undefined if no snapshot exists yet, or the path isn't present in
 * the one that does. Not memoized on purpose: correctness over the cost of
 * a rare, deliberately-infrequent re-read (see call sites).
 */
export function readDurableSnapshotValue(path: string): unknown {
  const snapshotPath = getKernelStatePath("snapshot.json");
  if (!existsSync(snapshotPath)) return undefined;
  const seed = process.env.SEED || process.env.ME_SEED;
  if (!seed) throw new Error("SEED is required — set it in your environment before starting monad.ai");
  const raw = readFileSync(snapshotPath, "utf8");
  // Deliberately NO `store` option here — omitting it defaults to this.me's
  // own in-memory MemoryStore (kernel-state.ts: `options.store ?? new
  // MemoryStore()`), not a DiskStore pointed at this same directory. A
  // DiskStore's own hydrate/import path writes its OWN index files to
  // `baseDir` as a side effect (confirmed the hard way: this used to throw
  // EACCES on a read-only state dir, exactly the scenario this function
  // exists to verify through) — a read-only VERIFICATION of what's already
  // on disk must never itself touch disk.
  const verifyKernel = new ME(seed);
  verifyKernel.hydrate(JSON.parse(raw));
  const reader = verifyKernel as unknown as (p: string) => unknown;
  return reader(path);
}

export function kernelReady(): boolean {
  return _kernel !== null;
}

export function getRootNamespace(): string {
  // One rule, one place (kernel/self.ts): the stated root, else the machine itself, localhost.
  return resolveSelf().root || "unknown";
}

/**
 * The machine is the root. `localhost` is the machine's own name (127.0.0.1 is its door), so a monad whose root is
 * `localhost` is the machine root, always a final node. The machine's hostname (e.g. suis-macbook-air.local) is NOT a
 * second root that a reroot drops: it is another name DERIVED from localhost, served by this same installation.
 * kernel/self.ts computes the list once at startup; here it is only read:
 *
 *   - it exists only while the root IS localhost, so a monad rooted at a public name (cleaker.me) derives nothing;
 *   - its names come from this process's own machine, never from a request -- a foreign name stays foreign;
 *   - a derived name shares the root's storage (alice.<host> and alice.localhost both live at users.alice), so a
 *     handle is ONE handle across the root and its derived names (records.ts, siblingClaimHeldByAnother).
 */
export { MACHINE_ROOT };

/** The names of this installation other than its root: those derived from it (the hostname) and its legacy aliases. */
export function getDerivedRootNamespaces(): string[] {
  const self = resolveSelf();
  return self.family.filter((name) => name !== self.root);
}

/** True for a name of this installation other than its root: derived from it, or a legacy alias from self.json. */
export function isDerivedRootConstant(constant: string): boolean {
  const self = resolveSelf();
  return Boolean(constant) && constant !== self.root && self.family.includes(constant);
}

/** The root, the names derived from it and its legacy aliases, root first: the only names this installation calls its own. */
export function getOwnRootFamily(): string[] {
  return [...resolveSelf().family];
}

// The only non-root shape namespaceToKernelPrefix() can ever produce --
// shared with isForeignUsersPrefixWrite() below so the two can never drift
// apart. A compound namespace (<prefix>.<root>) always projects to
// `${NON_ROOT_KERNEL_PREFIX_LABEL}.<prefix>`; the bare root always projects
// to "" (this function's other return value). There is no third shape.
const NON_ROOT_KERNEL_PREFIX_LABEL = "users";

export function namespaceToKernelPrefix(namespace: string): string {
  let parsed: ReturnType<typeof parseNamespaceExpression>;
  try {
    parsed = parseNamespaceExpression(namespace);
  } catch {
    return "";
  }

  const constant = normalizeNamespaceRootName(parsed.constant);
  if (!resolveSelf().family.includes(constant)) return "";
  if (parsed.prefix) return `${NON_ROOT_KERNEL_PREFIX_LABEL}.${parsed.prefix}`;

  // Root namespace — operate at kernel root.
  return "";
}

export function kernelPathFor(namespace: string, path: string): string {
  const prefix = namespaceToKernelPrefix(namespace);
  return prefix ? `${prefix}.${path}` : path;
}

/**
 * True when `namespace` resolves to kernel-ROOT storage (the "" prefix
 * from namespaceToKernelPrefix above) WITHOUT actually being this monad's
 * own configured root namespace -- i.e. the fallback branch for an
 * unparseable string or a genuinely foreign root, not the legitimate "this
 * IS the root" case.
 *
 * Why this matters: claimNamespace() (records.ts) lets anyone claim ANY
 * unclaimed bare namespace string -- first-claim-wins on the string alone,
 * with no requirement that it relate to this monad's real root at all. A
 * write-authorization gate keyed off that claim (appAuthorization.ts,
 * groupAuthorization.ts: getClaim(event.namespace)) is therefore only as
 * safe as the assumption that a DIFFERENT claimed namespace string can
 * never land in the SAME physical storage as the real root's data. That
 * assumption was false: namespaceToKernelPrefix's "" fallback collapses
 * every foreign/unparseable namespace onto the exact same kernel-root
 * location the real root itself uses. Proven exploitable end-to-end in
 * namespaceCollisionAuthorization.test.ts before this function existed --
 * an identity claiming an unrelated namespace string could authorize a
 * write under THEIR OWN claim that physically overwrote apps.<id>.* data
 * that actually belonged to the real root's owner.
 *
 * commitHandler (syncHandler.ts) calls this on every event's namespace
 * BEFORE any authorization check runs, and rejects the whole commit if any
 * event would land here without truly being the root -- closing this for
 * every namespace-gated write path at once (apps.*, groups.*, and any
 * future one), not just one call site.
 */
export function isForeignNamespaceCollapsingToRoot(namespace: string): boolean {
  const trimmed = String(namespace || "").trim();
  if (!trimmed) return false; // nothing to collapse onto anything

  let parsed: ReturnType<typeof parseNamespaceExpression>;
  try {
    parsed = parseNamespaceExpression(trimmed);
  } catch {
    // Same unparseable case namespaceToKernelPrefix treats as kernel-root
    // -- never legitimately "the root" itself.
    return true;
  }

  if (parsed.prefix) return false; // resolves to users.<prefix>, not root
  const constant = normalizeNamespaceRootName(parsed.constant);
  return !isRecognizedOwnRootConstant(constant);
}

/**
 * The READ-side counterpart of isForeignNamespaceCollapsingToRoot: true when reading `namespace` would be answered
 * from the kernel ROOT's storage although the namespace is not this monad's own root.
 *
 * It follows namespaceToKernelPrefix literally: a namespace whose root constant is not this monad's maps to the empty
 * prefix whether or not it carries a handle (`root.unknown`, `a.b.example`), so reading it returned the root's data under
 * a name that is not the root's. isForeignNamespaceCollapsingToRoot answers false for a namespace with a handle (it is
 * the write guard for a bare foreign string), which is why it is not reused here.
 */
export function isForeignNamespaceReadCollapsingToRoot(namespace: string): boolean {
  const trimmed = String(namespace || "").trim();
  if (!trimmed) return false;
  if (namespaceToKernelPrefix(trimmed) !== "") return false;
  try {
    const parsed = parseNamespaceExpression(trimmed);
    return !isRecognizedOwnRootConstant(normalizeNamespaceRootName(parsed.constant));
  } catch {
    return true;
  }
}

/**
 * True when `canonicalPath` (already run through replay.ts's
 * canonicalizeWritePath -- callers must not pass a raw, un-normalized path;
 * see that function's own doc comment for why) would land under a
 * DIFFERENT namespace's own isolated kernel storage than the one
 * `namespace` itself resolves to. Only meaningful when `namespace` resolves
 * to literal kernel ROOT (namespaceToKernelPrefix(namespace) === "") -- a
 * write from such a namespace is never further prefixed (kernelPathFor
 * returns the path unchanged), so a path that itself starts with
 * `${NON_ROOT_KERNEL_PREFIX_LABEL}.<label>.` reaches directly into that
 * OTHER label's own storage, using only the root claim's own signature,
 * never that user's.
 *
 * Deliberately reuses NON_ROOT_KERNEL_PREFIX_LABEL -- the same constant
 * namespaceToKernelPrefix() itself builds its one non-root return shape
 * from -- rather than an independently-hardcoded "users." string. There is
 * structurally only one non-root prefix shape that function can ever
 * produce; this guard is defined in terms of that same constant so the two
 * can never quietly drift apart if that shape is ever extended.
 *
 * Proven exploitable live, not hypothesized: a root-claim-signed write with
 * `path: "users.alice.profile.email"` overwrote Alice's own real
 * profile.email, confirmed by a real HTTP round trip (claim, sign, POST,
 * re-read) before this guard existed. This is the mirror-image gap of
 * isForeignNamespaceCollapsingToRoot above: that one stops a namespace that
 * should NOT be root from claiming root storage; this one stops the
 * namespace that legitimately IS root from reaching, via a crafted path,
 * into storage that belongs to a namespace that is NOT root.
 *
 * Namespaces that already resolve to users.<label> themselves are
 * unaffected -- kernelPathFor's own prefixing already confines their
 * writes there; this guard exists only for whoever resolves to the empty
 * prefix.
 */
export function isForeignUsersPrefixWrite(namespace: string, canonicalPath: string): boolean {
  if (namespaceToKernelPrefix(namespace) !== "") return false;
  return ownerLabelOfCanonicalPath(canonicalPath) !== null;
}

/**
 * owner(p) from the formal model reviewed this session: which namespace a
 * canonical path belongs to. Returns the owning LABEL ("alice"), or null
 * when `canonicalPath` belongs to the installation root itself -- combine
 * a non-null result with a root namespace string (getRootNamespace(), or
 * whatever root a caller holds) to get the full owning namespace, the way
 * ownerOfCanonicalPath() below does.
 *
 * This is the exact regex isForeignUsersPrefixWrite() has used since it
 * was proven necessary by a live root-into-Alice's-storage forgery
 * (see that function's own doc comment) -- extracted here as its own named
 * primitive rather than duplicated, so the write guard and the pure
 * ownership model can never drift apart. Two things this makes explicit
 * that a naive reimplementation could get wrong (both named in review):
 *
 * 1. Segment-boundary matching, not text-prefix matching. "users.alice"
 *    must never be treated as owning "users.alicex.*" -- the label is
 *    captured as a full dot-delimited segment (`[^.]+` bounded by a
 *    following dot or end-of-string), so "alice" and "alicex" can never
 *    collide just because one is a textual prefix of the other.
 * 2. A path that doesn't match the users.<label> shape at all belongs to
 *    root -- explicitly (the null branch below), never left as an
 *    implicit "whatever fell through". Every path lives in some tree.
 *
 * The bare pointer itself ("users.alice", nothing beneath it) resolves to
 * "alice", not root -- unchanged from the guard's original behavior. That
 * pointer is written internally by the claim mechanism itself
 * (materializeProjectedNamespaceClaim in claim/records.ts, via a direct
 * appendSemanticMemory call, never through the signed generic write
 * surface), so nothing legitimate needs root's signature to reach it
 * there; keeping it "foreign" costs nothing and avoids opening a new,
 * separately-unreviewed write path for something that today has none.
 */
export function ownerLabelOfCanonicalPath(canonicalPath: string): string | null {
  const p = String(canonicalPath || "").trim();
  const label = NON_ROOT_KERNEL_PREFIX_LABEL;
  if (p === label) return null;
  const m = new RegExp(`^${label}\\.([^.]+)(?:\\.|$)`).exec(p);
  return m ? m[1] : null;
}

/** owner(p), fully resolved: ownerLabelOfCanonicalPath() plus the root namespace it's relative to. */
export function ownerOfCanonicalPath(rootNamespace: string, canonicalPath: string): string {
  const label = ownerLabelOfCanonicalPath(canonicalPath);
  return label ? `${label}.${rootNamespace}` : rootNamespace;
}

/**
 * True when `constant` is one of the names THIS PROCESS is bound to -- never anything a caller/request can supply.
 *
 * It used to be two env values (ME_NAMESPACE-first root, plus MONAD_SELF_IDENTITY, which self.json wrote back at boot
 * as <hostname>.local and bootstrap seeded under). Now it is the frozen self (kernel/self.ts): the root and the names
 * derived from it -- exactly the set namespaceToKernelPrefix() maps to this kernel, so the two can never disagree.
 * A stated self identity (options.selfIdentity / MONAD_SELF_IDENTITY set by whoever started the process) is part of
 * that rule, as the root when nothing else is stated; bootstrap seeds under the root.
 */
export function isRecognizedOwnRootConstant(constant: string): boolean {
  // The same set namespaceToKernelPrefix() maps to this kernel: the root and the names derived from it.
  return Boolean(constant) && resolveSelf().family.includes(constant);
}

export function resetKernelStateForTests(): void {
  _kernel = null;
  resetSelfForTests();
  releaseStateDirLock();
  rmSync(getKernelStateDir(), { recursive: true, force: true });
}
