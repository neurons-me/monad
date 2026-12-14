import { listSemanticMemoriesByRootNamespace, type SemanticMemoryRow } from "../claim/memoryStore.js";
import { getClaim } from "../claim/records.js";
import { describeWriteEvidence, getWriteEvidence } from "../claim/writeEvidence.js";
import { getRootNamespace } from "../kernel/manager.js";
import { composeProjectedNamespace, normalizeNamespaceIdentity } from "../namespace/identity.js";

export type LedgerBlockRow = {
  memoryHash: string;
  prevMemoryHash: string;
  timestamp: number;
  namespace: string;
  path: string;
  operator: string | null;
  value: unknown;
  authorIdentityHash?: string;
  authorPublicKey?: string;
  signature?: string | null;
  /** "signed": the write's own verified signature was kept (claim/writeEvidence.ts) and signedBy says who signed it.
   *  "current-claim": no evidence was kept (older writes, unsigned or internal writes); the author fields only name
   *  whoever holds the namespace's claim NOW, which says nothing about who wrote this. */
  attribution?: "signed" | "current-claim";
  signedBy?: ReturnType<typeof describeWriteEvidence>["signedBy"];
};

function resolveProjectedNamespaceFromRootMemory(row: SemanticMemoryRow): string {
  const entry = row.data as { namespace?: unknown } | null;
  const fromEntry = String(entry?.namespace || "").trim().toLowerCase();
  if (fromEntry) return normalizeNamespaceIdentity(fromEntry);

  const match = String(row.path || "").match(/^users\.([a-z0-9_-]+)/i);
  const username = String(match?.[1] || "").trim().toLowerCase();
  if (!username) return "";

  return composeProjectedNamespace(username, getRootNamespace());
}

function resolveAuthor(row: SemanticMemoryRow): {
  authorIdentityHash?: string;
  authorPublicKey?: string;
} {
  const projectedNamespace = row.namespace === getRootNamespace()
    ? resolveProjectedNamespaceFromRootMemory(row)
    : normalizeNamespaceIdentity(row.namespace);
  const claim = projectedNamespace ? getClaim(projectedNamespace) : undefined;
  if (!claim) return {};

  return {
    authorIdentityHash: String(claim.identityHash || "").trim() || undefined,
    authorPublicKey: String(claim.publicKey || "").trim() || undefined,
  };
}

function blockAuthorship(row: SemanticMemoryRow) {
  const evidence = getWriteEvidence(row.namespace, String(row.hash || ""), Number(row.timestamp || 0));
  if (!evidence) return { signature: row.signature ?? null, ...resolveAuthor(row), attribution: "current-claim" as const };
  const described = describeWriteEvidence(evidence);
  return {
    signature: evidence.signature,
    authorIdentityHash: evidence.signer.identityHash,
    authorPublicKey: evidence.signer.publicKey,
    ...described,
  };
}

function semanticRowToBlock(row: SemanticMemoryRow): LedgerBlockRow {
  return {
    memoryHash: String(row.hash || ""),
    prevMemoryHash: String(row.prevHash || ""),
    timestamp: Number(row.timestamp || 0),
    namespace: normalizeNamespaceIdentity(row.namespace),
    path: String(row.path || ""),
    operator: row.operator ?? null,
    value: row.data,
    ...blockAuthorship(row),
  };
}

export function getAllBlocks(): LedgerBlockRow[] {
  return listSemanticMemoriesByRootNamespace(getRootNamespace(), { limit: 100_000 }).map(semanticRowToBlock);
}

export function getBlocksForIdentity(identityHash: string): LedgerBlockRow[] {
  const target = String(identityHash || "").trim();
  if (!target) return [];
  return getAllBlocks().filter((row) => String(row.authorIdentityHash || "") === target);
}

export function getBlocksForNamespace(namespace: string): LedgerBlockRow[] {
  const target = normalizeNamespaceIdentity(namespace);
  if (!target) return [];
  return getAllBlocks().filter((row) => row.namespace === target);
}
