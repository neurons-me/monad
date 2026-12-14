/**
 * writeEvidence.ts — what the monad verified when it accepted a signed write, kept next to the memory it produced.
 *
 * Before this, a ledger block's author was resolved at READ time from the namespace's CURRENT claim
 * (Blockchain/blockchain.ts resolveAuthor) and every row carried `signature: null` (memoryStore.ts memoryToRow).
 * That is an attribution, not evidence: it cannot say who signed a past write, and under delegation it would name
 * the owner when someone else acted (docs/AgentsInTheTree.md §5a, in all.this).
 *
 * Here the two signed write paths (rootCommandHandler's POST /, syncHandler's /api/v1/commit) record, for each
 * memory they append: the exact canonical string whose signature they verified, the signature, the signer's
 * identity and public key as the claim held them at that moment, and the grant used (none yet: grants are §5).
 * Anyone can re-verify a record on its own — the signature over `signedBody` with `signer.publicKey` — without
 * asking which claim holds the namespace today.
 *
 * What a record does NOT prove on its own: that `signer.publicKey` was the claim's key at that time (the monad
 * recorded it; trusting the record means trusting this monad's account of its own claim), nor the link from the
 * memory hash to the record (the monad made it). Both are stated, not hidden: `verifyWriteEvidence` checks the
 * signature, and that the signed body names the same namespace, path and signer as the memory it is attached to.
 *
 * It holds nothing the snapshot does not already hold in clear: signed writes cannot declare secret scopes on a monad
 * (appendSemanticMemory refuses operator "_"), so the signed value is the value the kernel stored. Storage:
 * `<stateDir>/write-evidence.jsonl`, append-only, 0600, one JSON record per line.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { getKernelStatePath } from "../kernel/manager.js";
import { normalizeNamespaceIdentity } from "../namespace/identity.js";
import { canonicalizeWritePath, decodeSignature, extractLegacyWritePath, toStableJson, verifySignature } from "./replay.js";

export interface WriteEvidence {
  v: 1;
  memoryHash: string;
  namespace: string;
  path: string;
  timestamp: number;
  route: "write" | "commit";
  /** For a commit, which of the signed body's events produced this memory. */
  eventIndex?: number;
  signer: { identityHash: string; publicKey: string };
  /** The exact canonical string the signature was verified against. */
  signedBody: string;
  signature: string;
  /** The grant the write was accepted under (`nodeGrants.<id>`, writeGrants.ts); null when the claim holder wrote. */
  grant: string | null;
}

const FILE = "write-evidence.jsonl";
let cache: { file: string; byKey: Map<string, WriteEvidence> } | null = null;

function keyOf(namespace: string, memoryHash: string, timestamp: number): string {
  return `${normalizeNamespaceIdentity(namespace)}|${memoryHash}|${Number(timestamp)}`;
}

function load(): Map<string, WriteEvidence> {
  const file = getKernelStatePath(FILE);
  if (cache && cache.file === file && existsSync(file)) return cache.byKey;
  const byKey = new Map<string, WriteEvidence>();
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as WriteEvidence;
        if (record?.v === 1 && record.memoryHash) byKey.set(keyOf(record.namespace, record.memoryHash, record.timestamp), record);
      } catch {
        // A torn last line (crash mid-append) is skipped, never fatal.
      }
    }
  }
  cache = { file, byKey };
  return byKey;
}

/** The canonical string a write's signature covers: the body without its signature fields (replay.ts). */
export function canonicalSignedBody(body: Record<string, unknown>): string {
  const { signature, signedPayload, signatureEncoding, signatureFormat, ...rest } = body;
  void signature; void signedPayload; void signatureEncoding; void signatureFormat;
  return toStableJson(rest);
}

export function recordWriteEvidence(input: {
  memory: { hash?: string; namespace?: string; path?: string; timestamp?: number } | null | undefined;
  route: WriteEvidence["route"];
  eventIndex?: number;
  signer: { identityHash: string; publicKey: string };
  signedBody: string;
  signature: string;
  grant?: string | null;
}): WriteEvidence | null {
  const memory = input.memory;
  if (!memory?.hash || !memory.namespace) return null;
  const record: WriteEvidence = {
    v: 1,
    memoryHash: String(memory.hash),
    namespace: normalizeNamespaceIdentity(memory.namespace),
    path: String(memory.path || ""),
    timestamp: Number(memory.timestamp || 0),
    route: input.route,
    ...(input.eventIndex !== undefined ? { eventIndex: input.eventIndex } : {}),
    signer: { identityHash: input.signer.identityHash, publicKey: input.signer.publicKey },
    signedBody: input.signedBody,
    signature: input.signature,
    grant: input.grant ?? null,
  };
  const byKey = load();
  appendFileSync(getKernelStatePath(FILE), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  byKey.set(keyOf(record.namespace, record.memoryHash, record.timestamp), record);
  return record;
}

export function getWriteEvidence(namespace: string, memoryHash: string, timestamp: number): WriteEvidence | null {
  if (!memoryHash) return null;
  return load().get(keyOf(namespace, memoryHash, timestamp)) ?? null;
}

/** Re-checks a record on its own: the signature over signedBody, and that the body names this namespace and signer. */
export function verifyWriteEvidence(record: WriteEvidence): { verified: boolean; reason?: string } {
  const signature = decodeSignature(record.signature);
  if (!signature) return { verified: false, reason: "SIGNATURE_UNREADABLE" };
  if (!verifySignature(record.signer.publicKey, record.signedBody, signature)) return { verified: false, reason: "SIGNATURE_INVALID" };
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(record.signedBody);
  } catch {
    return { verified: false, reason: "SIGNED_BODY_UNREADABLE" };
  }
  if (record.route === "write") {
    if (normalizeNamespaceIdentity(String(body.namespace || "")) !== record.namespace) return { verified: false, reason: "NAMESPACE_MISMATCH" };
    // A write under a grant names that grant inside what the executor signed; one without names none.
    const signedGrant = String(body.grantId ?? "").trim();
    if ((record.grant ?? "") !== (signedGrant ? `nodeGrants.${signedGrant}` : "")) return { verified: false, reason: "GRANT_MISMATCH" };
    if (canonicalizeWritePath(extractLegacyWritePath(body)) !== record.path) return { verified: false, reason: "PATH_MISMATCH" };
  } else {
    const events = Array.isArray(body.events) ? body.events : [];
    const event = record.eventIndex === undefined ? undefined : events[record.eventIndex] as Record<string, unknown> | undefined;
    if (!event) return { verified: false, reason: "EVENT_MISSING" };
    if (normalizeNamespaceIdentity(String(event.namespace || "")) !== record.namespace) return { verified: false, reason: "NAMESPACE_MISMATCH" };
    if (canonicalizeWritePath(String(event.path || "")) !== record.path) return { verified: false, reason: "PATH_MISMATCH" };
    if (body.identityHash !== undefined && String(body.identityHash) !== record.signer.identityHash) {
      return { verified: false, reason: "SIGNER_MISMATCH" };
    }
  }
  return { verified: true };
}

/**
 * What a reader is shown: who signed, whether it re-verifies, and under which grant. The signed body (which repeats
 * the written value) only when asked for, so a caller can re-verify on its own (explain does).
 */
export function describeWriteEvidence(record: WriteEvidence | null, options: { withSignedBody?: boolean } = {}) {
  if (!record) return { attribution: "current-claim" as const };
  const check = verifyWriteEvidence(record);
  return {
    attribution: "signed" as const,
    signedBy: {
      identityHash: record.signer.identityHash,
      publicKey: record.signer.publicKey,
      signature: record.signature,
      route: record.route,
      grant: record.grant,
      verified: check.verified,
      ...(check.reason ? { reason: check.reason } : {}),
      ...(options.withSignedBody ? { signedBody: record.signedBody } : {}),
    },
  };
}
