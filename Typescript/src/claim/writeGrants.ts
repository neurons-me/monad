/**
 * writeGrants.ts — an executor writes in someone else's namespace under a grant from its owner
 * (all.this docs/AgentsInTheTree.md §5, step 4).
 *
 * Before this, an ordinary signed write was accepted only from the namespace's claim key
 * (commandHandler.ts, isNamespaceWriteAuthorized against the claim): to let an agent write you had to hand it
 * your key. Now the owner can grant an executor key a node, and the executor signs its own writes there.
 *
 * A grant is ordinary tree data, nothing new on the wire:
 *
 *   nodeGrants.<grantId> = { executorPublicKey, nodePath, operations: ["write"], label?, expiresAt?, revokedAt? }
 *
 * written like any other value of a claimed namespace, so only the claim holder can write it, and the write keeps
 * its evidence (writeEvidence.ts): who granted is as provable as who acted. Revoking is the owner rewriting the
 * record with `revokedAt`; the next executor write fails. The shape follows the unmerged `feat/node-grants` branch
 * (nodePath / operations / executorPublicKey / expiresAt / revokedAt), without its keychain endpoint: that one
 * can later write the same record.
 *
 * An executor write is the same POST / body an owner sends, plus `grantId`, signed by the executor key. The signed
 * body still names the namespace and the chain head (`expectedHeadHash`), so it is valid for exactly one write, in
 * one namespace, at one moment — the anti-replay the owner's writes already have. `grantId` is inside the signed
 * body, so a signature cannot be moved to another grant.
 *
 * Never covered by a grant, whatever its nodePath: `nodeGrants.*` (an executor cannot grant itself more), `keys.*`
 * (the owner's keyring and encryption-key certificates) and `keychain.*`.
 */
import crypto from "node:crypto";
import { readSemanticValueForNamespace } from "./memoryStore.js";
import { rawEd25519PublicKeyToPem } from "./keychain.js";
import { isNamespaceWriteAuthorized } from "./replay.js";

export const NODE_GRANTS_BRANCH = "nodeGrants";
const NEVER_GRANTED = ["nodeGrants", "keys", "keychain"];
const GRANT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface WriteGrant {
  executorPublicKey: string; // raw Ed25519, base64url (32 bytes)
  nodePath: string;
  operations: string[];
  label?: string;
  expiresAt?: number;
  revokedAt?: number;
}

export function isNodeGrantPath(path: string): boolean {
  return path === NODE_GRANTS_BRANCH || path.startsWith(`${NODE_GRANTS_BRANCH}.`);
}

/** Is `target` the granted node itself or a real sub-path of it ("notes" covers "notes.a", never "notesX"). */
export function nodePathCovers(nodePath: string, target: string): boolean {
  if (!target) return false;
  if (!nodePath) return true;
  return target === nodePath || target.startsWith(`${nodePath}.`);
}

function isNeverGranted(target: string): boolean {
  return NEVER_GRANTED.some((p) => target === p || target.startsWith(`${p}.`));
}

/**
 * An owner's write under nodeGrants.* must be one whole, well-formed grant record at nodeGrants.<grantId>: no
 * partial edits (so a record is never half a grant), no bare `nodeGrants`. Returns an error code, or null if fine.
 */
export function checkGrantRecordWrite(path: string, value: unknown): string | null {
  const parts = path.split(".");
  if (parts.length !== 2 || !GRANT_ID.test(parts[1])) return "NODE_GRANT_PATH";
  if (!value || typeof value !== "object" || Array.isArray(value)) return "NODE_GRANT_SHAPE";
  const g = value as Record<string, unknown>;
  if (!rawEd25519PublicKeyToPem(String(g.executorPublicKey || ""))) return "NODE_GRANT_EXECUTOR_KEY";
  if (typeof g.nodePath !== "string" || isNeverGranted(g.nodePath)) return "NODE_GRANT_NODE_PATH";
  if (!Array.isArray(g.operations) || !g.operations.length || !g.operations.every((o) => typeof o === "string")) return "NODE_GRANT_OPERATIONS";
  for (const k of ["expiresAt", "revokedAt"]) {
    if (g[k] !== undefined && !Number.isFinite(Number(g[k]))) return "NODE_GRANT_SHAPE";
  }
  return null;
}

export function readWriteGrant(namespace: string, grantId: string): WriteGrant | null {
  if (!GRANT_ID.test(grantId)) return null;
  const record = readSemanticValueForNamespace(namespace, `${NODE_GRANTS_BRANCH}.${grantId}`);
  return record && typeof record === "object" && !Array.isArray(record) ? (record as WriteGrant) : null;
}

/** A stable public id for an executor key, used as the signer's identity in write evidence. */
export function executorId(rawPublicKey: string): string {
  return `executor:${crypto.createHash("sha256").update(String(rawPublicKey)).digest("base64url").slice(0, 22)}`;
}

export type GrantedWrite =
  | { ok: true; grantId: string; signer: { identityHash: string; publicKey: string } }
  | { ok: false; error: "GRANT_NOT_FOUND" | "GRANT_RESERVED_PATH" | "NOT_GRANTED" | "PROOF_INVALID" };

/** Accepts a write to `target` in `namespace` signed by the executor that `grantId` names, or says why not. */
export function authorizeGrantedWrite(namespace: string, grantId: string, target: string, body: Record<string, unknown>): GrantedWrite {
  const grant = readWriteGrant(namespace, grantId);
  // Revoked and expired read like "no grant": nothing that tells the caller a grant once existed.
  if (!grant || grant.revokedAt !== undefined || (grant.expiresAt !== undefined && Date.now() > Number(grant.expiresAt))) {
    return { ok: false, error: "GRANT_NOT_FOUND" };
  }
  if (isNeverGranted(target)) return { ok: false, error: "GRANT_RESERVED_PATH" };
  if (!Array.isArray(grant.operations) || !grant.operations.includes("write") || !nodePathCovers(String(grant.nodePath ?? ""), target)) {
    return { ok: false, error: "NOT_GRANTED" };
  }
  const pem = rawEd25519PublicKeyToPem(String(grant.executorPublicKey || ""));
  if (!pem) return { ok: false, error: "GRANT_NOT_FOUND" };
  // isNamespaceWriteAuthorized only needs "this public key signed exactly this body"; the identity field is unused
  // for that check beyond being non-empty.
  if (!isNamespaceWriteAuthorized({ claimIdentityHash: executorId(grant.executorPublicKey), claimPublicKey: pem, body })) {
    return { ok: false, error: "PROOF_INVALID" };
  }
  return { ok: true, grantId, signer: { identityHash: executorId(grant.executorPublicKey), publicKey: pem } };
}
