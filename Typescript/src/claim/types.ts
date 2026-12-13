export type NamespaceClaimProof = {
  message: string;
  signature: string;
  publicKey: string;
  timestamp?: number | null;
};

export type NamespaceClaimInput = {
  namespace: string;
  identityHash?: string;
  publicKey?: string | null;
  privateKey?: string | null;
  proof?: NamespaceClaimProof | null;
  /** Required when the identityHash is already held by another claim here: that claim's key signs the link. */
  link?: IdentityLinkProof | null;
  /** The caller is this installation itself (internal token: the CLI or netget on this machine), not the public surface.
   *  Required to claim the monad's own root namespace. */
  installation?: boolean;
};

/**
 * A claim under an identityHash this monad already holds for `fromNamespace`, signed by `fromNamespace`'s claim key over
 * normalizeProofMessage({ op: "identity-link", identityHash, fromNamespace, toNamespace, toPublicKey, timestamp }), where
 * toPublicKey is the new claim proof's raw public key. Without it a public identityHash would be enough to claim it.
 */
export type IdentityLinkProof = {
  fromNamespace: string;
  timestamp: number;
  signature: string;
};

// { namespace, proof }: proof is a real this.me ClaimProof (the same shape
// claimNamespace() verifies), produced by calling prove() a second time
// with a real nonce as `challenge` instead of claim's hardcoded null. See
// records.ts's openNamespace() for why this shape is reused instead of a
// bespoke one, and how its rootNamespace/challenge fields double as the
// audience binding and anti-replay nonce.
export type NamespaceOpenInput = {
  namespace: string;
  proof?: NamespaceClaimProof | null;
};

export type ClaimRecord = {
  namespace: string;
  identityHash: string;
  publicKey?: string | null;
  createdAt: number;
  updatedAt: number;
};

export type PersistentClaimKeySource = "provided" | "generated" | "stored";

export type PersistentClaimPublicKey = {
  kid: string;
  alg: string;
  key: string;
  source: PersistentClaimKeySource;
};

export type PersistentClaimSignature = {
  alg: string;
  value: string;
  encoding: "base64";
};

export type PersistentClaimRecord = {
  kind: "PersistentClaimV1";
  version: 1;
  namespace: string;
  identityHash: string;
  publicKey: PersistentClaimPublicKey;
  proofKey: PersistentClaimPublicKey;
  issuedAt: number;
  signature: PersistentClaimSignature;
};

export type PersistentClaimSummary = {
  claimPath: string;
  claim: PersistentClaimRecord;
};

export type ClaimNamespaceResult =
  | { ok: true; record: ClaimRecord; persistentClaim: PersistentClaimSummary; /** the same proven key asked again: nothing was written */ alreadyClaimed?: true }
  | {
      ok: false;
      error:
        | "NAMESPACE_REQUIRED"
        | "PROOF_REQUIRED"
        | "NAMESPACE_TAKEN"
        | "IDENTITY_TAKEN"
        | "RESERVED_HANDLE"
        | "ROOT_CLAIM_REQUIRES_INSTALLATION"
        | "ROOT_CLAIM_REQUIRES_GATEWAY_OWNER"
        | "CLAIM_KEY_INVALID"
        | "CLAIM_KEYPAIR_MISMATCH"
        | "CLAIM_KEY_REQUIRED"
        | "PROOF_INVALID"
        | "PROOF_MESSAGE_INVALID"
        | "PROOF_NAMESPACE_MISMATCH"
        | "PROOF_TIMESTAMP_INVALID"
        | "CLAIM_PERSIST_FAILED";
    };

export type OpenNamespaceResult =
  | { ok: true; record: ClaimRecord }
  | {
      ok: false;
      error:
        | "NAMESPACE_REQUIRED"
        | "PROOF_REQUIRED"
        | "PROOF_MESSAGE_INVALID"
        | "PROOF_NAMESPACE_MISMATCH"
        | "PROOF_TIMESTAMP_INVALID"
        | "NONCE_REQUIRED"
        | "NONCE_REUSED"
        | "CLAIM_NOT_FOUND"
        | "CLAIM_KEY_UNAVAILABLE"
        | "CLAIM_VERIFICATION_FAILED";
    };
