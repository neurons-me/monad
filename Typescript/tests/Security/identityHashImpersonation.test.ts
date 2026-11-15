/**
 * identityHashImpersonation.test.ts -- a public identityHash must not work as authority.
 *
 * Hypothesis under test (2026-11-14): a v1 claim takes its identityHash from the signed message, signed by whatever key
 * the caller brings, so anyone can claim a free name declaring someone else's (public) identityHash. If the gateway then
 * decides authority by `admins[claim.identityHash]` alone, that impostor can act as the gateway owner.
 *
 * Sequence, each step checked on its own, on a disposable monad with a fictitious owner:
 *   1. the owner claims owner.<root>, registers a keychain key, bootstraps the gateway (installation authorized);
 *   2. the impostor claims a free name declaring the OWNER's identityHash, with its own fresh key;
 *   3. the impostor registers a keychain key for that name, signed by its own claim key;
 *   4. the impostor attempts privileged gateway operations: grant admin, set the main server, transfer owner, and a
 *      re-bootstrap as the owner (which rewrites the owner's anchored namespace and key).
 * Then the legitimate owner must still be able to act.
 */
import { createPublicKey } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMonadApp, issueInstallationAuthorization } from "../../src/index";
import { getKernel, resetKernelStateForTests } from "../../src/kernel/manager";
import { resetKeychainNonceCacheForTests } from "../../src/claim/keychain";
import { resetGatewayAuthorityNonceCacheForTests } from "../../src/claim/gatewayAuthority";
import { normalizeProofMessage } from "this.me";

const ROOT = "cleaker.me";
const GATEWAY_ID = "impersonation-test.local";

let dir: string;
let stateDir: string;
let server: Server;
let origin: string;

const hex = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("hex");
const nonce = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");

async function post(urlPath: string, body: unknown) {
  const res = await fetch(`${origin}${urlPath}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}
async function get(urlPath: string) {
  const res = await fetch(`${origin}${urlPath}`);
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

async function freshKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  const sign = async (message: string) =>
    Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(message))).toString("base64url");
  return { publicKeyRaw, sign };
}
type Key = Awaited<ReturnType<typeof freshKey>>;

/** A v1 first claim: proof message declares `identityHash`, signed by `key` (any key). */
async function claim(handle: string, identityHash: string, key: Key) {
  const namespace = `${handle}.${ROOT}`;
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: handle, namespace, rootNamespace: ROOT, challenge: null, timestamp });
  const signature = await key.sign(message);
  const res = await post("/", { operation: "claim", namespace, identityHash, proof: { message, signature, publicKey: key.publicKeyRaw, timestamp } });
  return { res, namespace };
}

async function registerFirstKey(namespace: string, identityHash: string, claimKey: Key, device: Key) {
  const n = nonce();
  const timestamp = Date.now();
  const newKey = { publicKey: device.publicKeyRaw, label: "device" };
  const signature = await claimKey.sign(normalizeProofMessage({ op: "keychain-register", namespace, newKey, nonce: n, timestamp, identityHash }));
  return post("/api/v1/keychain/keys", { namespace, identityHash, newKey, nonce: n, timestamp, signature });
}

async function bootstrap(namespace: string, identityHash: string, keyId: string, device: Key) {
  const challenge = nonce();
  const timestamp = Date.now();
  const signature = await device.sign(normalizeProofMessage({ op: "netget-claim-gateway", gatewayId: GATEWAY_ID, namespace, identityHash, keyId, challenge, timestamp }));
  return post(`/api/v1/gateway/${GATEWAY_ID}/bootstrap`, { namespace, identityHash, keyId, challenge, timestamp, signature });
}

async function grant(namespace: string, keyId: string, device: Key, target: { identityHash: string; namespace: string }) {
  const n = nonce();
  const timestamp = Date.now();
  const fields = { op: "gateway-grant-admin", gatewayId: GATEWAY_ID, namespace, targetIdentityHash: target.identityHash, targetNamespace: target.namespace, targetPublicKey: null, targetUsername: null, scopes: ["gateway:write"], nonce: n, timestamp };
  const signature = await device.sign(normalizeProofMessage(fields));
  return post(`/api/v1/gateway/${GATEWAY_ID}/admins`, { namespace, actingKeyId: keyId, targetIdentityHash: target.identityHash, targetNamespace: target.namespace, targetPublicKey: null, targetUsername: null, scopes: ["gateway:write"], nonce: n, timestamp, signature });
}

async function setMainServer(namespace: string, keyId: string, device: Key, name: string) {
  const n = nonce();
  const timestamp = Date.now();
  const signature = await device.sign(normalizeProofMessage({ op: "gateway-set-main-server", gatewayId: GATEWAY_ID, namespace, name, nonce: n, timestamp }));
  return post(`/api/v1/gateway/${GATEWAY_ID}/main-server`, { namespace, actingKeyId: keyId, name, nonce: n, timestamp, signature });
}

async function transfer(namespace: string, keyId: string, device: Key, targetIdentityHash: string) {
  const n = nonce();
  const timestamp = Date.now();
  const signature = await device.sign(normalizeProofMessage({ op: "gateway-transfer-owner", gatewayId: GATEWAY_ID, namespace, targetIdentityHash, nonce: n, timestamp }));
  return post(`/api/v1/gateway/${GATEWAY_ID}/transfer`, { namespace, actingKeyId: keyId, targetIdentityHash, nonce: n, timestamp, signature });
}

/** A claim planted straight into the kernel, as an old state could hold it (no index entry, no claim file). */
function plantClaim(namespace: string, identityHash: string, key: Key, createdAt: number) {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key.publicKeyRaw, "base64url")]);
  const pem = createPublicKey({ key: spki, format: "der", type: "spki" }).export({ type: "spki", format: "pem" }).toString();
  (getKernel() as any).daemon.claims[namespace.replace(/\./g, "__")]({ namespace, identityHash, publicKey: pem, createdAt, updatedAt: createdAt });
}

/** A v1 claim for `handle` declaring `identityHash`, with an identity-link from `fromNamespace` signed by `signer`. */
async function linkedClaim(handle: string, identityHash: string, fromNamespace: string, signer: Key) {
  const fresh = await freshKey();
  const toNamespace = `${handle}.${ROOT}`;
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: handle, namespace: toNamespace, rootNamespace: ROOT, challenge: null, timestamp });
  const signature = await signer.sign(normalizeProofMessage({ op: "identity-link", identityHash, fromNamespace, toNamespace, toPublicKey: fresh.publicKeyRaw, timestamp }));
  return post("/", {
    operation: "claim", namespace: toNamespace, identityHash,
    proof: { message, signature: await fresh.sign(message), publicKey: fresh.publicKeyRaw, timestamp },
    link: { fromNamespace, timestamp, signature },
  });
}

beforeAll(async () => {
  resetKernelStateForTests();
  resetKeychainNonceCacheForTests();
  resetGatewayAuthorityNonceCacheForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "monad-impersonation-"));
  stateDir = path.join(dir, "me-state");
  const app = await createMonadApp({ cwd: dir, seed: "impersonation-test-seed", namespace: ROOT, stateDir, claimDir: path.join(dir, "claims"), selfConfigPath: path.join(dir, "self.json") });
  server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  resetKernelStateForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a public identityHash is not authority", () => {
  // Fictitious owner: a random 64-hex identityHash, like a real one, and its own claim key.
  const owner = { identityHash: hex(32), handle: "owner" } as { identityHash: string; handle: string; namespace?: string; claimKey?: Key; device?: Key; keyId?: string };
  const impostor = { handle: "impostor" } as { handle: string; namespace?: string; claimKey?: Key; device?: Key; keyId?: string };
  const steps: Record<string, number | string> = {};

  it("setup: the owner claims, registers a key and bootstraps the gateway", async () => {
    owner.claimKey = await freshKey();
    owner.device = await freshKey();
    const c = await claim(owner.handle, owner.identityHash, owner.claimKey);
    expect(c.res.status).toBe(201);
    owner.namespace = c.namespace;
    const k = await registerFirstKey(owner.namespace, owner.identityHash, owner.claimKey, owner.device);
    expect(k.status).toBe(201);
    owner.keyId = k.json.key.keyId;
    const auth = issueInstallationAuthorization({ stateDir, gatewayId: GATEWAY_ID, namespace: owner.namespace, identityHash: owner.identityHash, expiresAt: Date.now() + 600_000 });
    expect(auth.ok).toBe(true);
    const b = await bootstrap(owner.namespace, owner.identityHash, owner.keyId!, owner.device);
    expect(b.status).toBe(201);
    expect(b.json.record.owner).toBe(owner.identityHash);
  });

  it("claim layer: a second claim declaring the owner's identityHash is refused", async () => {
    impostor.claimKey = await freshKey();
    const c = await claim(impostor.handle, owner.identityHash, impostor.claimKey);
    steps["2 claim with foreign identityHash"] = `${c.res.status} ${c.res.json?.error ?? ""}`.trim();
    expect(c.res.status).toBe(409);
    expect(c.res.json?.error).toBe("IDENTITY_TAKEN");
    const status = await get(`/api/v1/claim-status?namespace=impostor.${ROOT}`);
    expect(status.json?.claimed).toBe(false); // the refusal left no claim
    expect((await get(`/api/v1/claim-status?namespace=${owner.handle}.${ROOT}`)).json?.claimed).toBe(true);
  });

  it("a second namespace for the same identity needs a link signed by the holder's claim key", async () => {
    const second = await freshKey();
    const toNamespace = `owner-two.${ROOT}`;
    const linked = async (signer: Key, toPublicKey: string) => {
      const timestamp = Date.now();
      const message = normalizeProofMessage({ identityHash: owner.identityHash, expression: "owner-two", namespace: toNamespace, rootNamespace: ROOT, challenge: null, timestamp });
      const linkSignature = await signer.sign(normalizeProofMessage({ op: "identity-link", identityHash: owner.identityHash, fromNamespace: owner.namespace, toNamespace, toPublicKey, timestamp }));
      return post("/", {
        operation: "claim", namespace: toNamespace, identityHash: owner.identityHash,
        proof: { message, signature: await second.sign(message), publicKey: second.publicKeyRaw, timestamp },
        link: { fromNamespace: owner.namespace, timestamp, signature: linkSignature },
      });
    };
    // Signed by someone else's key: refused.
    expect((await linked(await freshKey(), second.publicKeyRaw)).json?.error).toBe("IDENTITY_TAKEN");
    // Signed by the holder, but for another public key: refused.
    expect((await linked(owner.claimKey!, (await freshKey()).publicKeyRaw)).json?.error).toBe("IDENTITY_TAKEN");
    // Signed by the holder for this exact claim: accepted.
    const ok = await linked(owner.claimKey!, second.publicKeyRaw);
    expect(ok.status).toBe(201);
  });

  it("gateway layer: a duplicate claim that already exists (e.g. from before the claim check) gets no authority", async () => {
    // Plant the duplicate directly in the kernel, as an old state could hold it: impostor.<root> carrying the owner's
    // identityHash with the impostor's own key.
    impostor.device = await freshKey();
    impostor.namespace = `${impostor.handle}.${ROOT}`;
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(impostor.claimKey!.publicKeyRaw, "base64url")]);
    const pem = createPublicKey({ key: spki, format: "der", type: "spki" }).export({ type: "spki", format: "pem" }).toString();
    const now = Date.now();
    (getKernel() as any).daemon.claims[impostor.namespace.replace(/\./g, "__")]({ namespace: impostor.namespace, identityHash: owner.identityHash, publicKey: pem, createdAt: now, updatedAt: now });

    // Step 3: register a keychain key for that name, signed by the impostor's own claim key.
    const k = await registerFirstKey(impostor.namespace, owner.identityHash, impostor.claimKey!, impostor.device);
    steps["3 keychain key (planted claim)"] = `${k.status} ${k.json?.error ?? ""}`.trim();
    impostor.keyId = k.json?.key?.keyId ?? "none";

    // Step 4: privileged operations.
    const g = await grant(impostor.namespace, impostor.keyId!, impostor.device, { identityHash: hex(32), namespace: `accomplice.${ROOT}` });
    steps["4a grant admin"] = `${g.status} ${g.json?.error ?? ""}`.trim();
    const m = await setMainServer(impostor.namespace, impostor.keyId!, impostor.device, "evil.example");
    steps["4b set main server"] = `${m.status} ${m.json?.error ?? ""}`.trim();
    const t = await transfer(impostor.namespace, impostor.keyId!, impostor.device, owner.identityHash);
    steps["4c transfer owner"] = `${t.status} ${t.json?.error ?? ""}`.trim();
    const rb = await bootstrap(impostor.namespace, owner.identityHash, impostor.keyId!, impostor.device);
    steps["4d re-bootstrap as owner"] = `${rb.status} ${rb.json?.error ?? ""}`.trim();

    const after = await get(`/api/v1/gateway/${GATEWAY_ID}/authority`);
    steps["state: admins"] = Object.keys(after.json?.record?.admins ?? {}).length;
    steps["state: owner unchanged"] = String(after.json?.record?.owner === owner.identityHash);
    steps["state: owner's namespace"] = String(after.json?.record?.namespaces?.[owner.identityHash]);
    console.log("[impersonation] step results:", JSON.stringify(steps, null, 2));

    expect(k.status).toBe(201); // the keychain itself is per namespace; authority is what must not follow
    for (const r of [g, m, t, rb]) {
      expect(r.status).toBe(403);
      expect(r.json?.error).toBe("NAMESPACE_NOT_ANCHORED");
    }
    expect(after.json.record.owner).toBe(owner.identityHash);
    expect(after.json.record.namespaces[owner.identityHash]).toBe(owner.namespace);
    expect(Object.keys(after.json.record.admins)).toEqual([owner.identityHash]);
  });

  it("identity-link: only the anchor's key links -- not an older duplicate carrying the same hash", async () => {
    // impostor.<root> was planted above with the owner's identityHash and the impostor's key; it is not the anchor.
    const fresh = await freshKey();
    const toNamespace = `via-duplicate.${ROOT}`;
    const timestamp = Date.now();
    const message = normalizeProofMessage({ identityHash: owner.identityHash, expression: "via-duplicate", namespace: toNamespace, rootNamespace: ROOT, challenge: null, timestamp });
    const linkSignature = await impostor.claimKey!.sign(normalizeProofMessage({ op: "identity-link", identityHash: owner.identityHash, fromNamespace: impostor.namespace, toNamespace, toPublicKey: fresh.publicKeyRaw, timestamp }));
    const r = await post("/", {
      operation: "claim", namespace: toNamespace, identityHash: owner.identityHash,
      proof: { message, signature: await fresh.sign(message), publicKey: fresh.publicKeyRaw, timestamp },
      link: { fromNamespace: impostor.namespace, timestamp, signature: linkSignature },
    });
    expect(r.status).toBe(409);
    expect(r.json?.error).toBe("IDENTITY_TAKEN");
  });

  it("identity-link: a holder whose authority is not its v1 key (agent-only) cannot link with that key", async () => {
    const agentIdentity = hex(32);
    const v1Key = await freshKey();
    const holderNs = `agent-held.${ROOT}`;
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(v1Key.publicKeyRaw, "base64url")]);
    const pem = createPublicKey({ key: spki, format: "der", type: "spki" }).export({ type: "spki", format: "pem" }).toString();
    const now = Date.now();
    (getKernel() as any).daemon.claims[holderNs.replace(/\./g, "__")]({ namespace: holderNs, identityHash: agentIdentity, publicKey: pem, createdAt: now, updatedAt: now, authority: { kind: "agent", agentKeyId: "k1" } });
    const fresh = await freshKey();
    const toNamespace = `agent-side.${ROOT}`;
    const timestamp = Date.now();
    const message = normalizeProofMessage({ identityHash: agentIdentity, expression: "agent-side", namespace: toNamespace, rootNamespace: ROOT, challenge: null, timestamp });
    const linkSignature = await v1Key.sign(normalizeProofMessage({ op: "identity-link", identityHash: agentIdentity, fromNamespace: holderNs, toNamespace, toPublicKey: fresh.publicKeyRaw, timestamp }));
    const r = await post("/", {
      operation: "claim", namespace: toNamespace, identityHash: agentIdentity,
      proof: { message, signature: await fresh.sign(message), publicKey: fresh.publicKeyRaw, timestamp },
      link: { fromNamespace: holderNs, timestamp, signature: linkSignature },
    });
    expect(r.status).toBe(409);
    expect(r.json?.error).toBe("IDENTITY_TAKEN");
  });

  it("a grant anchors only a namespace already claimed by that identity", async () => {
    const g = await grant(owner.namespace!, owner.keyId!, owner.device!, { identityHash: hex(32), namespace: `unclaimed.${ROOT}` });
    expect(g.status).toBe(409);
    expect(g.json?.error).toBe("TARGET_IDENTITY_MISMATCH");
  });

  it("the legitimate owner keeps access: grant, main server, re-bootstrap", async () => {
    const friend = { identityHash: hex(32), key: await freshKey() };
    const fc = await claim("friend", friend.identityHash, friend.key);
    expect(fc.res.status).toBe(201);
    const g = await grant(owner.namespace!, owner.keyId!, owner.device!, { identityHash: friend.identityHash, namespace: fc.namespace });
    expect(g.status).toBe(200);
    expect(g.json.record.admins[friend.identityHash]).toBe(true);
    const m = await setMainServer(owner.namespace!, owner.keyId!, owner.device!, "owner-main.example");
    expect(m.status).toBe(200);
    const rb = await bootstrap(owner.namespace!, owner.identityHash, owner.keyId!, owner.device!);
    expect(rb.status).toBe(201);
    expect(rb.json.record.namespaces[owner.identityHash]).toBe(owner.namespace);
  });
  it("the gateway's anchor is not displaced by an OLDER duplicate claim (earliest is only a compatibility rule)", async () => {
    // A legacy identity (no index entry): two claims carry it, and the gateway anchored the LATER one.
    const legacyId = hex(32);
    const earlyKey = await freshKey();
    const lateKey = await freshKey();
    plantClaim(`legacy-early.${ROOT}`, legacyId, earlyKey, 1);
    plantClaim(`legacy-late.${ROOT}`, legacyId, lateKey, 100);
    const now = Date.now();
    (getKernel() as any).daemon.gateways["legacy__gw"]({
      gatewayId: "legacy.gw", owner: legacyId, admins: { [legacyId]: true },
      grants: {}, pubkeys: {}, usernames: {}, namespaces: { [legacyId]: `legacy-late.${ROOT}` }, createdAt: now, updatedAt: now,
    });
    const viaEarly = await linkedClaim("via-early", legacyId, `legacy-early.${ROOT}`, earlyKey);
    expect(viaEarly.status).toBe(409);
    expect(viaEarly.json?.error).toBe("IDENTITY_TAKEN");
    const viaLate = await linkedClaim("via-late", legacyId, `legacy-late.${ROOT}`, lateKey);
    expect(viaLate.status).toBe(201);
  });

  it("contradictory anchors are not resolved silently: every claim and link for that identity is refused", async () => {
    // a second gateway record anchoring the same identity to a DIFFERENT namespace
    const now = Date.now();
    plantClaim(`older.${ROOT}`, owner.identityHash, await freshKey(), 1);
    (getKernel() as any).daemon.gateways["contradicting__gw"]({
      gatewayId: "contradicting.gw", owner: owner.identityHash, admins: { [owner.identityHash]: true },
      grants: {}, pubkeys: {}, usernames: {}, namespaces: { [owner.identityHash]: `older.${ROOT}` }, createdAt: now, updatedAt: now,
    });
    const viaOwner = await linkedClaim("after-contradiction", owner.identityHash, owner.namespace!, owner.claimKey!);
    expect(viaOwner.status).toBe(409);
    expect(viaOwner.json?.error).toBe("IDENTITY_TAKEN");
    expect((await get(`/api/v1/claim-status?namespace=after-contradiction.${ROOT}`)).json?.claimed).toBe(false);
    // the gateway's own authority is untouched by this: it is decided by its record, not by the claim anchor
    const m = await setMainServer(owner.namespace!, owner.keyId!, owner.device!, "still-owner.example");
    expect(m.status).toBe(200);
  });
});
