/**
 * meProofV2.ts -- what THIS monad checks, on its own, before it accepts a me-proof/2 "call" for the one act that needs
 * it today: POST /api/v1/gateway/:gatewayId/bootstrap, kind "netget.gateway.bootstrap".
 *
 * The bytes ("me-proof/2\n" + canonical JSON), their parser, the X-Me-Proof header, sha256/bodyHash and the Ed25519
 * check are this.me's proof codec (this.me src/proof-codec.ts) -- the one codec the identity agent that signs
 * (this.gui) and every verifier (netget, this monad) import. This file only states what the bootstrap must bind.
 *
 * Accepted only because it binds everything the v1 bootstrap proof binds for the same act:
 *
 *   v1 (op:'netget-claim-gateway')   gatewayId, namespace, identityHash, keyId, challenge, timestamp (+-120 s here)
 *   v2 ('call', netget.gateway.bootstrap)
 *                                    path = /api/v1/gateway/<gatewayId>/bootstrap, bodyHash = sha256(canonicalJson(
 *                                    { challenge, gatewayId })), namespace, identityHash, keyId, a one-time nonce,
 *                                    issuedAt/expiresAt (lifetime <= 10 min), audience = THIS monad's own origin
 *
 * Every expected value comes from this process (the route's own gatewayId, the body it received, the origins it
 * answers on); the key is the live keychain key gatewayAuthority.ts looks up itself.
 */

import { bodyHash, parseV2Bytes, type V2CallFields, type V2Proof } from "this.me";

export type { V2CallFields, V2Proof };

export const BOOTSTRAP_KIND = "netget.gateway.bootstrap";
/** The agent's own rule for this act (admittedOperations.ts shortLived: ttl <= 600 s). */
export const MAX_BOOTSTRAP_PROOF_LIFETIME_MS = 10 * 60 * 1000;
/** Clock skew tolerated on issuedAt (the agent's clock vs this machine's). */
export const CLOCK_SKEW_MS = 60 * 1000;

const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;

export type V2Refusal =
  | "V2_MALFORMED" | "V2_WRONG_OP" | "V2_WRONG_KIND" | "V2_DOMAIN_MISMATCH" | "V2_NAMESPACE_MISMATCH"
  | "V2_NONCE_INVALID" | "V2_EXPIRED" | "V2_NOT_YET_VALID" | "V2_LIFETIME_TOO_LONG" | "V2_METHOD_MISMATCH"
  | "V2_PATH_MISMATCH" | "V2_BODY_MISMATCH";

export function bootstrapPath(gatewayId: string): string {
  return "/api/v1/gateway/" + encodeURIComponent(gatewayId) + "/bootstrap";
}

/**
 * The v2 bootstrap proof, checked against what THIS process expects: the route's gatewayId, the body it received
 * (which must be exactly { challenge, gatewayId }), and the origins this monad answers on. The signature is checked
 * by the caller (this.me verifyProof) against the live keychain key the fields name.
 */
export function checkBootstrapProofV2(proof: V2Proof, expected: {
  gatewayId: string; body: unknown; audiences: string[]; now?: number;
}): { ok: true; fields: V2CallFields; challenge: string } | { ok: false; error: V2Refusal } {
  const f = parseV2Bytes(proof.bytes);
  if (!f) return { ok: false, error: "V2_MALFORMED" };
  if (f.op !== "call") return { ok: false, error: "V2_WRONG_OP" };
  if (f.kind !== BOOTSTRAP_KIND) return { ok: false, error: "V2_WRONG_KIND" };
  if (!expected.audiences.includes(f.audience)) return { ok: false, error: "V2_DOMAIN_MISMATCH" };
  if (!NONCE_RE.test(f.nonce)) return { ok: false, error: "V2_NONCE_INVALID" };
  const now = expected.now ?? Date.now();
  if (f.expiresAt <= f.issuedAt) return { ok: false, error: "V2_EXPIRED" };
  if (f.expiresAt - f.issuedAt > MAX_BOOTSTRAP_PROOF_LIFETIME_MS) return { ok: false, error: "V2_LIFETIME_TOO_LONG" };
  if (now > f.expiresAt) return { ok: false, error: "V2_EXPIRED" };
  if (f.issuedAt > now + CLOCK_SKEW_MS) return { ok: false, error: "V2_NOT_YET_VALID" };
  if (f.method !== "POST") return { ok: false, error: "V2_METHOD_MISMATCH" };
  if (f.path !== bootstrapPath(expected.gatewayId)) return { ok: false, error: "V2_PATH_MISMATCH" };
  const body = expected.body as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "V2_BODY_MISMATCH" };
  if (Object.keys(body).sort().join(",") !== "challenge,gatewayId") return { ok: false, error: "V2_BODY_MISMATCH" };
  if (body.gatewayId !== expected.gatewayId || typeof body.challenge !== "string" || !body.challenge) {
    return { ok: false, error: "V2_BODY_MISMATCH" };
  }
  if (f.bodyHash !== bodyHash({ challenge: body.challenge, gatewayId: expected.gatewayId })) return { ok: false, error: "V2_BODY_MISMATCH" };
  if (f.namespace !== f.namespace.trim().toLowerCase()) return { ok: false, error: "V2_NAMESPACE_MISMATCH" };
  return { ok: true, fields: f, challenge: body.challenge };
}
