import crypto from "crypto";
import { normalizeProofMessage, verifyEd25519Signature } from "this.me";
import { getKernel, getKernelMemoryLog, getOwnRootFamily, getRootNamespace, isDerivedRootConstant, isRecognizedOwnRootConstant } from "../kernel/manager.js";
import { saveSnapshot } from "../kernel/manager.js";
import {
  buildPersistentClaimBundle,
  listPersistentClaims,
  loadPersistentClaim,
  verifyPersistentClaim,
  writePersistentClaimBundle,
} from "./manager.js";
import { hasReservedHandleLabel, normalizeNamespaceIdentity, normalizeNamespaceRootName, parseNamespaceIdentityParts } from "../namespace/identity.js";
import { appendSemanticMemory, readSemanticBranchForNamespace } from "./memoryStore.js";
import type {
  ClaimNamespaceResult,
  ClaimRecord,
  NamespaceClaimProof,
  NamespaceClaimInput,
  NamespaceOpenInput,
  OpenNamespaceResult,
  PersistentClaimSummary,
} from "./types.js";

const CLAIM_PROOF_MAX_AGE_MS = 5 * 60 * 1000;

function normalizeNamespace(raw: string) {
  return normalizeNamespaceIdentity(raw);
}

type ClaimProofPayload = {
  identityHash: string;
  expression: string;
  namespace: string;
  rootNamespace: string;
  challenge: string | null;
  timestamp: number;
};

type ClaimIdentityResolutionError =
  | "PROOF_REQUIRED"
  | "PROOF_INVALID"
  | "PROOF_MESSAGE_INVALID"
  | "PROOF_NAMESPACE_MISMATCH"
  | "PROOF_TIMESTAMP_INVALID";

// Encode namespace for use as a kernel path segment (dots → __)
function nsKey(namespace: string): string {
  return namespace.replace(/\./g, "__");
}

function claimPath(namespace: string): string {
  return `daemon.claims.${nsKey(namespace)}`;
}

// Navigate proxy chain by dot-path and return the leaf proxy
function nav(root: any, path: string): any {
  return path.split(".").reduce((proxy, key) => proxy[key], root);
}

function kernelGet(path: string): ClaimRecord | undefined {
  const kernelRead = getKernel() as unknown as (rawPath: string) => unknown;
  const result = kernelRead(path);
  return result === undefined || result === null ? undefined : (result as ClaimRecord);
}

function kernelSet(path: string, value: unknown): void {
  nav(getKernel(), path)(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseClaimProofPayload(proof: NamespaceClaimProof): ClaimProofPayload | null {
  const rawMessage = String(proof.message || "");
  if (!rawMessage) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;
  const canonical = normalizeProofMessage(parsed);
  if (canonical !== rawMessage) return null;

  const identityHash = String(parsed.identityHash || "").trim();
  const expression = String(parsed.expression || "").trim();
  const namespace = normalizeNamespace(String(parsed.namespace || ""));
  const rootNamespace = normalizeNamespaceRootName(String(parsed.rootNamespace || ""));
  const challenge = parsed.challenge == null ? null : String(parsed.challenge);
  const timestamp = Number(parsed.timestamp || 0);

  if (!identityHash || !expression || !namespace || !rootNamespace || !Number.isFinite(timestamp) || timestamp <= 0) {
    return null;
  }

  return {
    identityHash,
    expression,
    namespace,
    rootNamespace,
    challenge,
    timestamp,
  };
}

function enforceClaimProofWindow(timestamp: number): boolean {
  return Math.abs(Date.now() - timestamp) <= CLAIM_PROOF_MAX_AGE_MS;
}

function rawEd25519PublicKeyToPem(rawPublicKey: string): string {
  const raw = Buffer.from(String(rawPublicKey || "").replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(rawPublicKey || "").length / 4) * 4, "="), "base64");
  if (raw.length !== 32) {
    throw new Error("PROOF_INVALID");
  }
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const spkiDer = Buffer.concat([spkiPrefix, raw]);
  const publicKey = crypto.createPublicKey({
    key: spkiDer,
    format: "der",
    type: "spki",
  });
  return publicKey.export({ type: "spki", format: "pem" }).toString();
}

async function resolveClaimIdentity(input: NamespaceClaimInput): Promise<
  | { ok: true; identityHash: string; publicKeyPem: string | null }
  | { ok: false; error: ClaimIdentityResolutionError }
> {
  // A first claim without a proof used to trust input.identityHash as
  // asserted — but identityHash is a PUBLIC fingerprint (shown in the UI,
  // meant to be shared), so anyone could claim a namespace under someone
  // else's identityHash with zero cryptographic check. Every real caller
  // (cleaker's bindKernel, via me['!'].prove()) already sends a proof —
  // this is now mandatory, not merely verified-when-present. openNamespace()
  // is unaffected: re-opening an already-claimed namespace is gated by
  // secretCommitment, not identityHash, and never reaches this function.
  const proof = input.proof;
  if (!proof) {
    return { ok: false, error: "PROOF_REQUIRED" };
  }

  const payload = parseClaimProofPayload(proof);
  if (!payload) return { ok: false, error: "PROOF_MESSAGE_INVALID" };
  if (payload.namespace !== normalizeNamespace(input.namespace)) {
    return { ok: false, error: "PROOF_NAMESPACE_MISMATCH" };
  }

  // Freshness must come from the signed message. The outer proof.timestamp
  // is untrusted transport metadata; refreshing it must not revive an old proof.
  const proofTimestamp = payload.timestamp;
  if (!enforceClaimProofWindow(proofTimestamp)) {
    return { ok: false, error: "PROOF_TIMESTAMP_INVALID" };
  }

  const verified = await verifyEd25519Signature(
    String(proof.publicKey || ""),
    proof.message,
    String(proof.signature || ""),
  );
  if (!verified) return { ok: false, error: "PROOF_INVALID" };

  try {
    return {
      ok: true,
      identityHash: payload.identityHash,
      publicKeyPem: rawEd25519PublicKeyToPem(String(proof.publicKey || "")),
    };
  } catch {
    return { ok: false, error: "PROOF_INVALID" };
  }
}

function materializeProjectedNamespaceClaim(namespace: string, _timestamp: number) {
  const identity = parseNamespaceIdentityParts(namespace);
  const hostNamespace = normalizeNamespaceRootName(identity.host);
  const username = String(identity.username || "").trim().toLowerCase();

  if (!hostNamespace || !username) return;

  // The handle directory entry is a plain value, never a .me pointer: a pointer (operator "__", { __ptr }) at
  // users.<handle> makes the kernel follow it as a LOCAL dot-path ("ana.cleaker.me" -> ana / cleaker / me), so every
  // read of users.<handle>.* through the kernel (readPath, projectPublic) answered undefined once the handle was
  // claimed. The namespace is data here, not a place in this tree.
  kernelSet(`daemon.users.${nsKey(hostNamespace)}.${username}`, { namespace });
  appendSemanticMemory({
    namespace: hostNamespace,
    path: `users.${username}`,
    operator: null,
    data: { namespace },
    timestamp: _timestamp,
  });
}

export type ReRootClaimsResult = {
  from: string;
  to: string;
  dryRun: boolean;
  /** namespaces issued under the new root (or that would be, on a dry run) */
  created: string[];
  /** namespaces left alone, with the reason (already claimed under the new root, signature not valid, ...) */
  skipped: Array<{ namespace: string; reason: string }>;
};

/**
 * Re-issues every claim held under root `from` as the SAME claim under root `to`: same identityHash, same
 * public key, same creation time, signed fresh by this monad for the new namespace.
 *
 * Why this exists: a handle's data lives under `users.<handle>` whatever the root, but the claim that
 * authorizes writing it is per namespace. Change the root a monad serves and every existing handle is
 * unclaimed under the new one while its data is still there, so the first caller to claim
 * `<handle>.<newRoot>` with any key gets write access to it (and the real owner is told NAMESPACE_TAKEN).
 * Running this first closes that, and needs no password: a claim is rebuilt from the public key it already
 * holds, by the same builder claimNamespace uses.
 *
 * Non-destructive (old claims stay) and idempotent (a namespace already claimed under `to` is skipped).
 * A claim whose own signature does not verify is NOT carried over. The monad must not be running on this state.
 */
export function reRootNamespaceClaims(input: {
  from: string;
  to: string;
  /** limit to these handles; default is every claim under `from` */
  handles?: string[];
  dryRun?: boolean;
}): ReRootClaimsResult {
  const from = normalizeNamespaceRootName(input.from);
  const to = normalizeNamespaceRootName(input.to);
  if (!from || !to) throw new Error("REROOT_ROOTS_REQUIRED");
  if (from === to) throw new Error("REROOT_ROOTS_EQUAL");
  const only = input.handles?.length ? new Set(input.handles.map((handle) => handle.trim().toLowerCase())) : null;
  const dryRun = input.dryRun === true;
  const result: ReRootClaimsResult = { from, to, dryRun, created: [], skipped: [] };
  const now = Date.now();

  for (const { claim } of listPersistentClaims()) {
    const identity = parseNamespaceIdentityParts(claim.namespace);
    const handle = String(identity.username || "").trim().toLowerCase();
    if (!handle || normalizeNamespaceRootName(identity.host) !== from) continue;
    if (only && !only.has(handle)) continue;

    const target = normalizeNamespace(`${handle}.${to}`);
    if (!verifyPersistentClaim(claim.namespace)) {
      result.skipped.push({ namespace: claim.namespace, reason: "SIGNATURE_NOT_VALID" });
      continue;
    }
    if (getClaim(target) || listPersistentClaims().some((entry) => entry.claim.namespace === target)) {
      result.skipped.push({ namespace: claim.namespace, reason: "ALREADY_CLAIMED_UNDER_NEW_ROOT" });
      continue;
    }
    if (dryRun) {
      result.created.push(target);
      continue;
    }

    const bundle = buildPersistentClaimBundle({
      namespace: target,
      identityHash: claim.identityHash,
      publicKey: claim.publicKey.key,
      issuedAt: claim.issuedAt,
    });
    const record: ClaimRecord = {
      namespace: target,
      identityHash: claim.identityHash,
      publicKey: bundle.summary.claim.publicKey.key,
      createdAt: claim.issuedAt,
      updatedAt: now,
    };
    try {
      kernelSet(claimPath(target), record);
      writePersistentClaimBundle(bundle);
      materializeProjectedNamespaceClaim(target, now);
    } catch (error) {
      try { kernelSet(claimPath(target), undefined); } catch { /* nothing to undo */ }
      result.skipped.push({ namespace: claim.namespace, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    result.created.push(target);
  }

  if (!dryRun && result.created.length > 0) saveSnapshot();
  return result;
}

export function rebuildProjectedNamespaceClaims(): number {
  // Kernel state is always consistent — no rebuild needed
  return 0;
}

/**
 * The identity anchor index: `daemon.identities.<identityHash>` -> the FIRST namespace claimed here with that
 * identityHash. Written in the same kernel step as that claim and saved in the same snapshot, so it lives in the
 * monad's authoritative persisted state -- never in the claim files, which are a projection that can go missing.
 *
 * An identityHash is public and a v1 proof cannot show that the signer holds the seed behind it, so it is bound to
 * this first namespace: a second claim declaring it would otherwise inherit everything granted to that identity
 * elsewhere (gateway authority, group ownership, netget admin sessions). Further namespaces for the same identity
 * need an identity-link signed by the ANCHOR's claim key -- never by some other claim that happens to carry the hash.
 */
export const IDENTITIES_BRANCH = "daemon.identities";
const CLAIMS_PREFIX = "daemon.claims.";
const SAFE_IDENTITY_SEGMENT = /^[A-Za-z0-9_-]{1,160}$/;

function identityAnchorPath(identityHash: string): string | null {
  return SAFE_IDENTITY_SEGMENT.test(identityHash) ? `${IDENTITIES_BRANCH}.${identityHash}` : null;
}

type IdentityAnchorRecord = { namespace: string; since: number };

function readIndexedAnchor(identityHash: string): ClaimRecord | undefined {
  const at = identityAnchorPath(identityHash);
  if (!at) return undefined;
  const entry = (getKernel() as unknown as (rawPath: string) => unknown)(at) as IdentityAnchorRecord | undefined | null;
  const namespace = entry && typeof entry === "object" ? normalizeNamespace(String(entry.namespace || "")) : "";
  if (!namespace) return undefined;
  const record = getClaim(namespace);
  return record && record.identityHash === identityHash ? record : undefined;
}

/**
 * Claims written before the index existed: derived from the kernel's own memory log (the persisted snapshot), not
 * from claim files. Among the claims the kernel still holds with this identityHash, the anchor is the earliest
 * (createdAt is set by this monad, never by the claimant); ties break by namespace so the answer is stable.
 */
function deriveAnchorFromKernel(identityHash: string): ClaimRecord | undefined {
  const seen = new Set<string>();
  let best: ClaimRecord | undefined;
  let candidates = 0;
  for (const entry of getKernelMemoryLog()) {
    const path = String(entry?.path || "");
    if (!path.startsWith(CLAIMS_PREFIX)) continue;
    const key = path.slice(CLAIMS_PREFIX.length).split(".")[0];
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const record = kernelGet(`${CLAIMS_PREFIX}${key}`);
    if (!record || record.identityHash !== identityHash) continue;
    const namespace = normalizeNamespace(String(record.namespace || ""));
    if (!namespace || claimPath(namespace) !== `${CLAIMS_PREFIX}${key}`) continue;
    candidates += 1;
    if (
      !best ||
      Number(record.createdAt) < Number(best.createdAt) ||
      (Number(record.createdAt) === Number(best.createdAt) && namespace < best.namespace)
    ) best = record;
  }
  if (best && candidates > 1) {
    // A compatibility rule, not proof of who holds the seed: say so whenever it had to choose.
    console.warn(`[claims] identity ${identityHash.slice(0, 12)}… is carried by ${candidates} claims; anchor taken as the earliest (${best.namespace})`);
  }
  return best;
}

/** Every namespace a gateway record on this monad anchors `identityHash` to (`daemon.gateways.<id>.namespaces`). */
function gatewayAnchoredNamespaces(identityHash: string): string[] {
  const branch = readSemanticBranchForNamespace(getRootNamespace(), "daemon.gateways");
  if (!branch || typeof branch !== "object") return [];
  const found = new Set<string>();
  for (const record of Object.values(branch as Record<string, unknown>)) {
    const anchored = record && typeof record === "object" ? (record as { namespaces?: Record<string, unknown> }).namespaces : null;
    const namespace = anchored && typeof anchored[identityHash] === "string" ? normalizeNamespace(String(anchored[identityHash])) : "";
    if (namespace) found.add(namespace);
  }
  return [...found];
}

export type IdentityAnchorResolution =
  | { kind: "none" }
  | { kind: "anchor"; record: ClaimRecord }
  /** Contradictory state: no anchor is chosen, so no claim or link for this identity is accepted until resolved. */
  | { kind: "ambiguous"; reason: string };

/**
 * The claim that anchors `identityHash` here, from kernel state. Gateway authority already anchored to a namespace is
 * never displaced by the compatibility rule (earliest claim): a gateway's anchor, when there is one, IS the identity's
 * anchor. Contradictions are not resolved silently -- gateways anchoring different namespaces, a gateway anchor whose
 * claim no longer carries the identity, or an index disagreeing with the gateway all come back `ambiguous`.
 */
export function resolveIdentityAnchor(identityHash: string): IdentityAnchorResolution {
  const wanted = String(identityHash || "").trim();
  if (!wanted) return { kind: "none" };
  const indexed = readIndexedAnchor(wanted);
  const gateways = gatewayAnchoredNamespaces(wanted);
  if (gateways.length > 1) return { kind: "ambiguous", reason: "GATEWAYS_DISAGREE" };
  if (gateways.length === 1) {
    const record = getClaim(gateways[0]);
    if (!record || record.identityHash !== wanted) return { kind: "ambiguous", reason: "GATEWAY_ANCHOR_NOT_HELD" };
    if (indexed && normalizeNamespace(indexed.namespace) !== gateways[0]) return { kind: "ambiguous", reason: "INDEX_DISAGREES_WITH_GATEWAY" };
    return { kind: "anchor", record };
  }
  const record = indexed ?? deriveAnchorFromKernel(wanted);
  return record ? { kind: "anchor", record } : { kind: "none" };
}

/** The anchoring claim when there is exactly one; undefined when there is none OR the state is ambiguous. */
export function getIdentityAnchor(identityHash: string): ClaimRecord | undefined {
  const resolved = resolveIdentityAnchor(identityHash);
  return resolved.kind === "anchor" ? resolved.record : undefined;
}

/**
 * See IdentityLinkProof: the ANCHOR's claim key signs this exact new claim (namespace + proof key). A link from any
 * other namespace -- including an older duplicate that carries the same identityHash -- is refused. A holder whose
 * authority is not its v1 claim key (an agent-only claim records `authority`) cannot link with that key at all: its
 * new namespaces go through its own authority, so a v1 key can never open a side door around it.
 */
function verifyIdentityLink(input: NamespaceClaimInput, toNamespace: string, anchor: ClaimRecord): boolean {
  const link = input.link;
  if (!link || typeof link !== "object") return false;
  const fromNamespace = normalizeNamespace(String(link.fromNamespace || ""));
  const timestamp = Number(link.timestamp);
  const toPublicKey = String(input.proof?.publicKey || "").trim();
  if (!fromNamespace || fromNamespace === toNamespace || !toPublicKey) return false;
  if (fromNamespace !== normalizeNamespace(anchor.namespace)) return false;
  if ((anchor as { authority?: unknown }).authority != null) return false;
  if (!Number.isFinite(timestamp) || !enforceClaimProofWindow(timestamp)) return false;
  if (!anchor.publicKey) return false;
  const message = normalizeProofMessage({
    op: "identity-link", identityHash: anchor.identityHash, fromNamespace, toNamespace, toPublicKey, timestamp,
  });
  try {
    return crypto.verify(null, Buffer.from(message), crypto.createPublicKey(anchor.publicKey), Buffer.from(String(link.signature || ""), "base64url"));
  } catch {
    return false;
  }
}

export function getClaim(namespace: string): ClaimRecord | undefined {
  const ns = normalizeNamespace(namespace);
  if (!ns) return undefined;
  return kernelGet(claimPath(ns));
}

/** True when `namespace` IS this monad's own root (no handle in front of it), not a handle under it. */
/**
 * True when the same handle (or the bare root) is already claimed under ANOTHER name of this root's family -- the
 * localhost machine root and the hostname derived from it (kernel/manager.ts getDerivedRootNamespaces) -- by an
 * identity other than `identityHash`. Those names share one storage, so a second owner under another spelling would
 * be a second writer of the first owner's data. Outside a family (any root that is not localhost) this is always false.
 */
export function siblingClaimHeldByAnother(namespace: string, identityHash: string): boolean {
  const family = getOwnRootFamily();
  if (family.length < 2) return false;
  const parts = parseNamespaceIdentityParts(namespace);
  const host = normalizeNamespaceRootName(parts.host);
  if (!family.includes(host)) return false;
  const handle = String(parts.username || "").trim().toLowerCase();
  for (const other of family) {
    if (other === host) continue;
    const held = getClaim(handle ? handle + "." + other : other);
    if (held && held.identityHash !== identityHash) return true;
  }
  return false;
}

export function isOwnRootNamespace(namespace: string): boolean {
  const parts = parseNamespaceIdentityParts(namespace);
  return !parts.username && isRecognizedOwnRootConstant(normalizeNamespaceRootName(parts.host));
}

/** The identities that own a gateway on this monad today (daemon.gateways.<id>.owner). Read directly, not through
 *  gatewayAuthority.ts, which itself depends on this module. */
function gatewayOwnerIdentities(): Set<string> {
  const branch = readSemanticBranchForNamespace(getRootNamespace(), "daemon.gateways");
  const owners = new Set<string>();
  if (branch && typeof branch === "object") {
    for (const record of Object.values(branch as Record<string, unknown>)) {
      const owner = record && typeof record === "object" ? (record as { owner?: unknown }).owner : null;
      if (typeof owner === "string" && owner) owners.add(owner);
    }
  }
  return owners;
}

export async function claimNamespace(input: NamespaceClaimInput): Promise<ClaimNamespaceResult> {
  const namespace = normalizeNamespace(input.namespace);
  const resolved = await resolveClaimIdentity(input);
  const identityHash = resolved.ok ? resolved.identityHash : "";
  // input.publicKey is a distinct, optional concept from the proof's own
  // signing key: it's the NAMESPACE's own long-lived key (hardware key,
  // external PKI, cross-device identity — see persistentClaim.test.ts),
  // separate from the proof's ephemeral branch-signing key that only
  // establishes identityHash. An explicit one always wins; the proof's key
  // is just the fallback when the caller supplied none.
  const publicKey = String(input.publicKey || "").trim() || (resolved.ok ? resolved.publicKeyPem : null);
  const privateKey = String(input.privateKey || "").trim() || null;

  if (!namespace) return { ok: false, error: "NAMESPACE_REQUIRED" };
  // www.<root> is the root's own front door and api.<root> its service address:
  // never a person's handle, so never claimable as one -- whoever asks.
  if (hasReservedHandleLabel(namespace)) return { ok: false, error: "RESERVED_HANDLE" };
  if (!resolved.ok) return { ok: false, error: resolved.error };

  // The root's owner is the owner of everything the namespace itself holds (its netget: domains, hosting, the
  // gateway). Before this, the first proven key to ask became that owner (tests/Security/rootClaim.test.ts). The root
  // is claimed only by this installation (internal token), still with the owner's own key proof; and while a gateway
  // here already has an owner, only that same identity, so the move from gateway authority to root ownership cannot
  // hand the root to someone else.
  if (isOwnRootNamespace(namespace)) {
    if (!input.installation) return { ok: false, error: "ROOT_CLAIM_REQUIRES_INSTALLATION" };
    const owners = gatewayOwnerIdentities();
    if (owners.size > 0 && !owners.has(identityHash)) return { ok: false, error: "ROOT_CLAIM_REQUIRES_GATEWAY_OWNER" };
  }

  const exists = getClaim(namespace);
  if (exists) {
    // The same claim asked again: the answer to the first one was lost (a slow server, a dropped connection) and the
    // client asks once more with a fresh proof of the SAME key. That is not a second owner: it is the owner, proven,
    // so the answer is the claim that already exists -- nothing is written, re-seeded or re-issued. Anything else
    // (another identity, or the same identityHash proven with a different key) is still NAMESPACE_TAKEN.
    const provenKey = resolved.ok ? resolved.publicKeyPem : "";
    if (identityHash && exists.identityHash === identityHash && provenKey && exists.publicKey === provenKey) {
      const summary = loadPersistentClaim(namespace);
      if (summary) return { ok: true, record: exists, persistentClaim: summary, alreadyClaimed: true };
    }
    return { ok: false, error: "NAMESPACE_TAKEN" };
  }
  // A name derived from the localhost root shares its storage (users.<handle>): the handle is one handle across the
  // family, so it can't be claimed under one spelling by someone other than who holds it under another.
  if (siblingClaimHeldByAnother(namespace, identityHash)) return { ok: false, error: "NAMESPACE_TAKEN" };
  const resolution = resolveIdentityAnchor(identityHash);
  if (resolution.kind === "ambiguous") {
    console.warn(`[claims] identity ${identityHash.slice(0, 12)}… has contradictory anchors (${resolution.reason}); claim refused`);
    return { ok: false, error: "IDENTITY_TAKEN" };
  }
  const anchor = resolution.kind === "anchor" ? resolution.record : undefined;
  if (anchor && !verifyIdentityLink(input, namespace, anchor)) {
    return { ok: false, error: "IDENTITY_TAKEN" };
  }
  const anchorAt = anchor ? null : identityAnchorPath(identityHash);

  const now = Date.now();
  let persistentClaim: PersistentClaimSummary;

  try {
    const bundle = buildPersistentClaimBundle({
      namespace,
      identityHash,
      publicKey,
      privateKey,
      issuedAt: now,
    });

    const record: ClaimRecord = {
      namespace,
      identityHash,
      publicKey: bundle.summary.claim.publicKey.key,
      createdAt: now,
      updatedAt: now,
    };

    kernelSet(claimPath(namespace), record);
    if (anchorAt) kernelSet(anchorAt, { namespace, since: now } satisfies IdentityAnchorRecord);
    persistentClaim = writePersistentClaimBundle(bundle);
    materializeProjectedNamespaceClaim(namespace, now);
    saveSnapshot();
  } catch (error) {
    try { kernelSet(claimPath(namespace), undefined); } catch { }
    if (anchorAt) try { kernelSet(anchorAt, undefined); } catch { }

    const code = error instanceof Error ? error.message : String(error);
    if (code === "CLAIM_KEYPAIR_MISMATCH") return { ok: false, error: "CLAIM_KEYPAIR_MISMATCH" };
    if (code === "CLAIM_KEY_INVALID") return { ok: false, error: "CLAIM_KEY_INVALID" };
    if (code === "CLAIM_KEY_REQUIRED") return { ok: false, error: "CLAIM_KEY_REQUIRED" };
    return { ok: false, error: "CLAIM_PERSIST_FAILED" };
  }

  const record = getClaim(namespace)!;
  return { ok: true, persistentClaim, record };
}

// Reopening a namespace no longer trusts a shared secret at all -- it is
// authorized exactly the way a write is: a real Ed25519 signature, verified
// against the claim's own record.publicKey (this.me/prove()'s own signing
// key, the same key every write already gets checked against). Two things
// this closes that a shared secret never could: (1) possessing the
// password already means possessing the signing key (deriveCompoundSeed is
// the SAME one-way function feeding both) -- a second, independent
// "recovery secret" sent over the wire on every open added a leak with no
// corresponding security gain; (2) a recovery-phrase-derived identity
// signs with the SAME recovered key it always would, so recovery is
// unaffected by removing the secret path.
//
// The proof is the SAME shape claimNamespace() already verifies
// (ClaimProof: message/signature/publicKey/timestamp, parsed by
// parseClaimProofPayload into {identityHash, expression, namespace,
// rootNamespace, challenge, timestamp}) -- produced by calling this.me's
// own prove() a second time, the exact way cleaker's proveKernelNamespace()
// already does for claim, just with a real per-open nonce as `challenge`
// instead of claim's hardcoded null. Reusing this shape (rather than a
// bespoke {op, namespace, audience, nonce, timestamp} message, which
// this.me's prove() has no way to produce -- its message shape is fixed)
// means no new low-level signing code is needed anywhere this is called
// from. Two of its existing fields do the job review's design asked for
// under different names:
//   - `rootNamespace` IS the audience binding: checked against THIS
//     process's own getRootNamespace(), never trusted from the payload,
//     so a signature made for one monad can't be replayed against a
//     different one serving the same namespace (e.g. a netget mesh
//     delegate) -- the two would reconstruct a different rootNamespace.
//   - `challenge` carries the anti-replay nonce (claimed via
//     claimOpenNonce below); a genuine claim proof always has
//     challenge: null (proveKernelNamespace's own hardcoded value), so it
//     can never itself be replayed as an open -- NONCE_REQUIRED rejects it.
//
// Short on purpose (open happens on every login, not once like a claim) --
// this is also the nonce store's retention window below, so the exposure
// from a process restart mid-window (the in-memory nonce set is lost on
// restart, so a signed-and-already-used open message could be replayed
// once more before it ages out) stays bounded to roughly this long, not
// indefinitely. Documented here rather than "fixed" because fixing it
// (persisting nonces) trades an already-small, time-boxed window for
// unbounded disk growth -- not a clearly better trade.
const OPEN_CHALLENGE_MAX_AGE_MS = 60 * 1000;

function enforceOpenChallengeWindow(timestamp: number): boolean {
  return Math.abs(Date.now() - timestamp) <= OPEN_CHALLENGE_MAX_AGE_MS;
}

// namespace -> (nonce -> expiresAt). Process-local, in-memory, never
// persisted -- see OPEN_CHALLENGE_MAX_AGE_MS's own comment for why that's
// an accepted, bounded gap rather than a bug. There is no equivalent store
// to reuse from the write path: writes bind to a rotating chain head
// (getNamespaceChainHead in replay.ts), which only works because a write
// actually moves the head: opening a namespace doesn't write anything, so
// the same identical signed message would otherwise verify every time.
const usedOpenNonces = new Map<string, Map<string, number>>();

function pruneExpiredOpenNonces(namespace: string, now: number): void {
  const nonces = usedOpenNonces.get(namespace);
  if (!nonces) return;
  for (const [nonce, expiresAt] of nonces) {
    if (expiresAt <= now) nonces.delete(nonce);
  }
  if (nonces.size === 0) usedOpenNonces.delete(namespace);
}

// Returns false when `nonce` was already used (within its still-live
// window) for `namespace` -- the caller must treat that as a rejected
// replay, not retry or ignore it. Claims the nonce as a side effect only
// when returning true, so a rejected attempt never consumes it.
function claimOpenNonce(namespace: string, nonce: string, timestamp: number): boolean {
  const now = Date.now();
  pruneExpiredOpenNonces(namespace, now);
  let nonces = usedOpenNonces.get(namespace);
  if (nonces?.has(nonce)) return false;
  if (!nonces) {
    nonces = new Map();
    usedOpenNonces.set(namespace, nonces);
  }
  nonces.set(nonce, now + OPEN_CHALLENGE_MAX_AGE_MS);
  return true;
}

/** Test-only: clears the in-memory open-nonce store between test cases/files. */
export function resetOpenNonceStoreForTests(): void {
  usedOpenNonces.clear();
}

export async function openNamespace(input: NamespaceOpenInput): Promise<OpenNamespaceResult> {
  const namespace = normalizeNamespace(input.namespace);
  const proof = input.proof;

  if (!namespace) return { ok: false, error: "NAMESPACE_REQUIRED" };
  if (!proof) return { ok: false, error: "PROOF_REQUIRED" };

  const record = getClaim(namespace);
  if (!record) return { ok: false, error: "CLAIM_NOT_FOUND" };
  // A claim persisted before this session's proof-mandatory fix could have
  // no client-held key at all (the server generated and held one on the
  // caller's behalf -- see claim/manager.ts's resolveClaimKeys, and the
  // fallback branches removed there in the same change as this function).
  // Such a namespace cannot be reopened by anyone via a real signature; it
  // was never sovereign in the sense this scheme requires, and re-claiming
  // it is the only way forward, not something this function can paper over.
  if (!record.publicKey) return { ok: false, error: "CLAIM_KEY_UNAVAILABLE" };

  const payload = parseClaimProofPayload(proof);
  if (!payload) return { ok: false, error: "PROOF_MESSAGE_INVALID" };
  if (payload.namespace !== namespace) return { ok: false, error: "PROOF_NAMESPACE_MISMATCH" };
  // Audience binding, see this function's own header comment.
  // A name derived from the localhost root (its hostname) is opened under that name: the proof's audience is then
  // that derived name, and only when it is the namespace's own root.
  const proofRoot = normalizeNamespaceRootName(payload.rootNamespace);
  const audienceIsOwn = proofRoot === getRootNamespace()
    || (isDerivedRootConstant(proofRoot) && normalizeNamespaceRootName(parseNamespaceIdentityParts(namespace).host) === proofRoot);
  if (!audienceIsOwn) {
    return { ok: false, error: "PROOF_NAMESPACE_MISMATCH" };
  }

  // Freshness must come from the signed message. The outer proof.timestamp
  // is untrusted transport metadata; refreshing it must not revive an old proof.
  const proofTimestamp = payload.timestamp;
  if (!enforceOpenChallengeWindow(proofTimestamp)) return { ok: false, error: "PROOF_TIMESTAMP_INVALID" };

  // Domain-separated, not just "any non-null challenge" -- a claim proof's
  // own challenge is NOT reliably null. useCleakerAuth.ts's sign-up flow
  // (the real production /claims caller) signs a real, non-null challenge
  // of its own (a canonicalJson string binding the claim to its
  // destination) -- proveKernelNamespace()'s hardcoded null is only true
  // for cleaker's OWN claimRemote() path, not every caller. Without this
  // prefix, a captured claim proof from that flow would verify as a valid
  // OPEN too (identical message shape, identical verification pipeline,
  // and its own challenge string trivially satisfies "looks like an unused
  // nonce") within the 60s window -- and open() hands back real memories,
  // which a claim's own response never does. The prefix is the whole fix:
  // every OPEN_NONCE_PREFIX is a distinct wire convention this function
  // alone recognizes, so nothing signed for a different purpose (a claim,
  // a future third use of prove()) can satisfy it by coincidence.
  const OPEN_NONCE_PREFIX = "open:";
  const rawChallenge = String(payload.challenge || "").trim();
  if (!rawChallenge.startsWith(OPEN_NONCE_PREFIX)) return { ok: false, error: "NONCE_REQUIRED" };
  const nonce = rawChallenge.slice(OPEN_NONCE_PREFIX.length);
  if (!nonce) return { ok: false, error: "NONCE_REQUIRED" };
  if (!claimOpenNonce(namespace, nonce, proofTimestamp)) return { ok: false, error: "NONCE_REUSED" };

  const verified = await verifyEd25519Signature(String(proof.publicKey || ""), proof.message, String(proof.signature || ""));
  if (!verified) return { ok: false, error: "CLAIM_VERIFICATION_FAILED" };

  let provenPem: string;
  try {
    provenPem = rawEd25519PublicKeyToPem(String(proof.publicKey || ""));
  } catch {
    return { ok: false, error: "CLAIM_VERIFICATION_FAILED" };
  }
  // The proof is a genuinely valid signature -- but from WHOSE key? Must be
  // the exact key this namespace's claim recorded, not merely "a" valid key.
  if (provenPem !== record.publicKey) return { ok: false, error: "CLAIM_VERIFICATION_FAILED" };

  return { ok: true, record };
}
