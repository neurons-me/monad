/**
 * machineRootV2Bootstrap.test.ts -- the machine is the root (2026-12-16):
 *   - with ME_NAMESPACE=localhost, the machine's hostname is a name DERIVED from localhost: recognized as this
 *     installation's own, sharing the root's storage, and nothing else is (a foreign name stays foreign);
 *   - a handle is one handle across localhost and the derived hostname (no second owner under another spelling);
 *   - POST /api/v1/gateway/:id/bootstrap accepts a me-proof/2 "call" (netget.gateway.bootstrap), verified here on its
 *     own, and v1 keeps working;
 *   - the owner gets the full owner scope set, not [].
 * Real HTTP server, real Ed25519, disposable temp state.
 */

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import type { Server } from "http";
import { createMonadApp, issueInstallationAuthorization } from "../src/index";
import {
  getDerivedRootNamespaces,
  isRecognizedOwnRootConstant,
  namespaceToKernelPrefix,
  resetKernelStateForTests,
} from "../src/kernel/manager";
import { resetKeychainNonceCacheForTests } from "../src/claim/keychain";
import {
  OWNER_CLAIM_SCOPES,
  isNamespaceLocalToThisInstallation,
  resetGatewayAuthorityNonceCacheForTests,
} from "../src/claim/gatewayAuthority";
import { bootstrapPath, checkBootstrapProofV2 } from "../src/claim/meProofV2";
import { bodyHash, buildV2Bytes, canonicalJson, decodeProofHeader, encodeProofHeader, verifyProof } from "this.me";
const canonicalBody = canonicalJson;
import {
  deriveBranchProofSeed,
  importEd25519SigningKey,
  normalizeProofMessage,
  signEd25519Proof,
// @ts-expect-error -- no .d.ts resolution across this relative path; see keychainMinimalWalkthrough.test.ts.
} from "this.me";

const HOST = "rehearsal-mac.local";
const ENV_KEYS = ["ME_NAMESPACE", "MONAD_MACHINE_HOSTNAME", "MONAD_SELF_IDENTITY", "MONAD_SELF_HOSTNAME", "MONAD_SELF_ENDPOINT"] as const;

function nonce(): string {
  return crypto.randomBytes(16).toString("base64url");
}

async function post(origin: string, urlPath: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(origin + urlPath, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

async function claim(origin: string, namespace: string, identityHash: string, rootNamespace: string) {
  const secret = identityHash + "-secret";
  const seed = await deriveBranchProofSeed(secret, identityHash);
  const { privateKey, publicKey } = await importEd25519SigningKey(seed);
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey("raw", publicKey)).toString("base64url");
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: identityHash, namespace, rootNamespace, challenge: null, timestamp });
  const signature = await signEd25519Proof(privateKey, message);
  const res = await post(origin, "/", {
    operation: "claim", namespace, secret, identityHash,
    proof: { message, signature, publicKey: publicKeyRaw, timestamp },
  });
  return { res, namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) as Promise<string> };
}

/** The agent's key (one keys.netget per .me): a plain Ed25519 key registered as the first keychain key. */
function agentKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  return { raw, signBytes: (bytes: string) => crypto.sign(null, Buffer.from(bytes, "utf8"), privateKey).toString("base64url") };
}

async function registerKey(origin: string, who: { namespace: string; identityHash: string; sign(m: string): Promise<string> }, key: ReturnType<typeof agentKey>) {
  const n = nonce();
  const timestamp = Date.now();
  const newKey = { publicKey: key.raw, label: "keys.netget" };
  const signature = await who.sign(normalizeProofMessage({ op: "keychain-register", namespace: who.namespace, newKey, nonce: n, timestamp, identityHash: who.identityHash }));
  const res = await post(origin, "/api/v1/keychain/keys", { namespace: who.namespace, identityHash: who.identityHash, newKey, nonce: n, timestamp, signature });
  if (res.status !== 201) throw new Error("keychain register " + res.status + " " + JSON.stringify(res.json));
  return res.json.key.keyId as string;
}

function v2Proof(input: {
  gatewayId: string; challenge: string; namespace: string; identityHash: string; keyId: string; audience: string;
  key: ReturnType<typeof agentKey>; issuedAt?: number; ttlMs?: number; nonce?: string;
}) {
  const issuedAt = input.issuedAt ?? Date.now();
  const fields = {
    v: "me-proof/2", op: "call", kind: "netget.gateway.bootstrap",
    identityHash: input.identityHash, keyId: input.keyId, namespace: input.namespace,
    method: "POST", path: bootstrapPath(input.gatewayId),
    bodyHash: bodyHash({ challenge: input.challenge, gatewayId: input.gatewayId }),
    nonce: input.nonce ?? nonce(), issuedAt, expiresAt: issuedAt + (input.ttlMs ?? 5 * 60 * 1000),
    origin: "http://127.0.0.1:7777", audience: input.audience,
  };
  const bytes = buildV2Bytes(fields as any);
  const header = encodeProofHeader({ bytes, signature: input.key.signBytes(bytes) });
  return { header, body: canonicalBody({ challenge: input.challenge, gatewayId: input.gatewayId }) };
}

describe("the machine root: hostname derived from localhost", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of ENV_KEYS) saved[k] = process.env[k]; });
  afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it("derives the hostname only while the root is localhost, and never a foreign name", () => {
    process.env.ME_NAMESPACE = "localhost";
    process.env.MONAD_MACHINE_HOSTNAME = HOST;
    delete process.env.MONAD_SELF_IDENTITY;
    expect(getDerivedRootNamespaces()).toEqual([HOST]);
    expect(isRecognizedOwnRootConstant("localhost")).toBe(true);
    expect(isRecognizedOwnRootConstant(HOST)).toBe(true);
    expect(isRecognizedOwnRootConstant("evil.example")).toBe(false);
    expect(isNamespaceLocalToThisInstallation("alice." + HOST)).toBe(true);
    expect(isNamespaceLocalToThisInstallation("alice.localhost")).toBe(true);
    expect(isNamespaceLocalToThisInstallation("alice.evil.example")).toBe(false);
    // One storage: alice's data is where it always was, whichever name addresses it.
    expect(namespaceToKernelPrefix("alice." + HOST)).toBe("users.alice");
    expect(namespaceToKernelPrefix("alice.localhost")).toBe("users.alice");
    expect(namespaceToKernelPrefix("alice.evil.example")).toBe("");

    // A bare server hostname is derived as written and in its .local form.
    process.env.MONAD_MACHINE_HOSTNAME = "netget";
    expect(getDerivedRootNamespaces()).toEqual(["netget", "netget.local"]);

    // A monad rooted at a public name derives nothing.
    process.env.ME_NAMESPACE = "cleaker.me";
    process.env.MONAD_MACHINE_HOSTNAME = HOST;
    expect(getDerivedRootNamespaces()).toEqual([]);
    expect(isRecognizedOwnRootConstant(HOST)).toBe(false);
    expect(isNamespaceLocalToThisInstallation("alice." + HOST)).toBe(false);
  });

  it("defaults to localhost when no root is stated", () => {
    for (const k of ["ME_NAMESPACE", "MONAD_SELF_IDENTITY", "MONAD_SELF_HOSTNAME"] as const) delete process.env[k];
    process.env.MONAD_MACHINE_HOSTNAME = HOST;
    expect(getDerivedRootNamespaces()).toEqual([HOST]);
    expect(isRecognizedOwnRootConstant("localhost")).toBe(true);
    expect(isRecognizedOwnRootConstant(HOST)).toBe(true);
  });
});

describe("the shared proof vectors (this.me tests/vectors/proof-codec.json)", () => {
  it("accepts the codec's own bootstrap call, and only for its gateway, body and audience", async () => {
    const vectors = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../me/Typescript/tests/vectors/proof-codec.json"), "utf8"));
    const call = vectors.v2.find((v: { fields: { op: string } }) => v.fields.op === "call");
    const proof = decodeProofHeader(call.header)!;
    const body = { challenge: "Zm9vYmFyYmF6cXV4MTIzNDU2", gatewayId: "vector-gw" };
    const now = call.fields.issuedAt + 1000;
    const checked = checkBootstrapProofV2(proof, { gatewayId: "vector-gw", body, audiences: ["http://127.0.0.1:8161"], now });
    expect(checked.ok).toBe(true);
    expect(await verifyProof(vectors.key.pem, proof)).toBe(true);
    expect(checkBootstrapProofV2(proof, { gatewayId: "other-gw", body, audiences: ["http://127.0.0.1:8161"], now })).toEqual({ ok: false, error: "V2_PATH_MISMATCH" });
    expect(checkBootstrapProofV2(proof, { gatewayId: "vector-gw", body: { ...body, challenge: "x".repeat(24) }, audiences: ["http://127.0.0.1:8161"], now })).toEqual({ ok: false, error: "V2_BODY_MISMATCH" });
    expect(checkBootstrapProofV2(proof, { gatewayId: "vector-gw", body, audiences: ["http://127.0.0.1:9999"], now })).toEqual({ ok: false, error: "V2_DOMAIN_MISMATCH" });
  });
});

describe("bootstrap with me-proof/2 on a localhost-rooted monad", () => {
  let server: Server;
  let origin: string;
  let stateDir: string;
  let tmp: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.MONAD_MACHINE_HOSTNAME = HOST;
    resetKernelStateForTests();
    resetKeychainNonceCacheForTests();
    resetGatewayAuthorityNonceCacheForTests();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "monad-machine-root-"));
    stateDir = path.join(tmp, "me-state");
    const app = await createMonadApp({
      cwd: tmp, seed: "test-seed-machine-root", namespace: "localhost",
      stateDir, claimDir: path.join(tmp, "claims"), selfConfigPath: path.join(tmp, "self.json"),
    });
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    resetKernelStateForTests();
    resetKeychainNonceCacheForTests();
    resetGatewayAuthorityNonceCacheForTests();
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  function authorize(gatewayId: string, who: { namespace: string; identityHash: string }) {
    const r = issueInstallationAuthorization({ stateDir, gatewayId, namespace: who.namespace, identityHash: who.identityHash, expiresAt: Date.now() + 600_000 });
    if (!r.ok) throw new Error("authorize " + r.error);
  }

  it("binds the gateway to suign.localhost on a v2 proof, gives the owner its scopes, and refuses every altered proof", async () => {
    const suign = await claim(origin, "suign.localhost", "suign", "localhost");
    expect(suign.res.status).toBe(201);
    const key = agentKey();
    const keyId = await registerKey(origin, suign, key);
    const gatewayId = "gw-v2.local";
    authorize(gatewayId, suign);
    const challenge = nonce();
    const base = { gatewayId, challenge, namespace: suign.namespace, identityHash: suign.identityHash, keyId, audience: origin, key };
    const url = "/api/v1/gateway/" + gatewayId + "/bootstrap";

    // Altered proofs first: none of them may write anything.
    const wrongAudience = v2Proof({ ...base, audience: "http://127.0.0.1:1" });
    expect((await post(origin, url, wrongAudience.body, { "x-me-proof": wrongAudience.header })).json.error).toBe("PROOF_INVALID");
    const ok = v2Proof(base);
    const otherBody = canonicalBody({ challenge: nonce(), gatewayId });
    expect((await post(origin, url, otherBody, { "x-me-proof": ok.header })).json.error).toBe("PROOF_INVALID");
    const expired = v2Proof({ ...base, issuedAt: Date.now() - 20 * 60 * 1000 });
    expect((await post(origin, url, expired.body, { "x-me-proof": expired.header })).json.error).toBe("PROOF_INVALID");
    const tooLong = v2Proof({ ...base, ttlMs: 11 * 60 * 1000 });
    expect((await post(origin, url, tooLong.body, { "x-me-proof": tooLong.header })).json.error).toBe("PROOF_INVALID");
    const otherGateway = v2Proof({ ...base, gatewayId: "gw-other.local" });
    expect((await post(origin, url, otherGateway.body, { "x-me-proof": otherGateway.header })).json.error).toBe("PROOF_INVALID");
    const forged = agentKey();
    const forgedProof = v2Proof({ ...base, key: forged });
    expect((await post(origin, url, forgedProof.body, { "x-me-proof": forgedProof.header })).json.error).toBe("PROOF_INVALID");
    const notLocal = v2Proof({ ...base, namespace: "suign.evil.example" });
    expect((await post(origin, url, notLocal.body, { "x-me-proof": notLocal.header })).json.error).toBe("NAMESPACE_NOT_LOCAL_TO_THIS_INSTALLATION");
    expect((await fetch(origin + "/api/v1/gateway/" + gatewayId + "/authority").then((r) => r.json())).record).toBeNull();

    const res = await post(origin, url, ok.body, { "x-me-proof": ok.header });
    expect(res.status).toBe(201);
    expect(res.json.record.owner).toBe("suign");
    expect(res.json.record.namespaces.suign).toBe("suign.localhost");
    expect(res.json.record.grants.suign).toEqual([...OWNER_CLAIM_SCOPES]);
    expect(res.json.record.grants.suign).toContain("gateway:control:logs-read");

    // The same proof again is a replay.
    expect((await post(origin, url, ok.body, { "x-me-proof": ok.header })).json.error).toBe("REPLAY_REJECTED");
  });

  it("keeps v1 working, also with owner scopes", async () => {
    const alice = await claim(origin, "alice.localhost", "alice", "localhost");
    expect(alice.res.status).toBe(201);
    const key = agentKey();
    const keyId = await registerKey(origin, alice, key);
    const gatewayId = "gw-v1.local";
    authorize(gatewayId, alice);
    const challenge = nonce();
    const timestamp = Date.now();
    const signature = key.signBytes(normalizeProofMessage({ op: "netget-claim-gateway", gatewayId, namespace: alice.namespace, identityHash: "alice", keyId, challenge, timestamp }));
    const res = await post(origin, "/api/v1/gateway/" + gatewayId + "/bootstrap", { namespace: alice.namespace, identityHash: "alice", keyId, challenge, timestamp, signature });
    expect(res.status).toBe(201);
    expect(res.json.record.grants.alice).toEqual([...OWNER_CLAIM_SCOPES]);
  });

  it("serves a handle under the derived hostname, and never lets a second owner take it under the other spelling", async () => {
    const bob = await claim(origin, "bob." + HOST, "bob", HOST);
    expect(bob.res.status).toBe(201);
    const mallory = await claim(origin, "bob.localhost", "mallory", "localhost");
    expect(mallory.res.status).toBe(409);
    expect(mallory.res.json.error).toBe("NAMESPACE_TAKEN");

    // bob's keychain and a v2 bootstrap work under the derived name.
    const key = agentKey();
    const keyId = await registerKey(origin, bob, key);
    const gatewayId = "gw-derived.local";
    authorize(gatewayId, bob);
    const p = v2Proof({ gatewayId, challenge: nonce(), namespace: bob.namespace, identityHash: "bob", keyId, audience: origin, key });
    const res = await post(origin, "/api/v1/gateway/" + gatewayId + "/bootstrap", p.body, { "x-me-proof": p.header });
    expect(res.status).toBe(201);
    expect(res.json.record.namespaces.bob).toBe("bob." + HOST);
  });
});
