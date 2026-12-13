/**
 * netgetDomainAuthority.test.ts — who may write a domain into the tree, and who owns the gateway (2026-12-13).
 *
 * The model (netget/docs/NamespaceNetgetModel.md): netget is part of the namespace. A domain is declared with a signed
 * write in its owner's own node (@ana.netget.domains["x.com"]); the root approves it with a signed write at
 * netget.hosting["x.com"]; only what is declared AND approved is ever served or sent to ACME. So nothing without a .me
 * signature can write either one, and once the root is claimed the gateway's owner is the root's owner.
 *
 * Disposable monad on port 0, temp state dir, invented root `netget-domains.test`.
 */
import fs from "fs";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import type { Server } from "http";
import { createMonadApp } from "../../src/index";
import { resetKernelStateForTests } from "../../src/kernel/manager";
import { toStableJson } from "../../src/claim/replay";
import { appendSemanticMemory } from "../../src/claim/memoryStore";
import { INTERNAL_TOKEN_HEADER } from "../../src/http/internalToken";
import { effectiveGatewayOwner, rootOwnerIdentity, transferGatewayOwner } from "../../src/claim/gatewayAuthority";
import {
  deriveBranchProofSeed,
  importEd25519SigningKey,
  normalizeProofMessage,
  signEd25519Proof,
// @ts-expect-error -- same cross-package import as the other Security tests.
} from "../../../../../me/Typescript/dist/me.es.js";

const ROOT = "netget-domains.test";
const ANA = `ana.${ROOT}`;
const DOMAIN = "netget.domains.elbuentono__DOT__com";
const HOSTING = "netget.hosting.elbuentono__DOT__com";
const RECORD = { type: "redirect", target: "https://elbuentono.com.mx" };

type Identity = { namespace: string; identityHash: string; sign: (m: string) => Promise<string> };

async function post(origin: string, urlPath: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${origin}${urlPath}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function claim(origin: string, namespace: string, identityHash: string, secret: string, headers: Record<string, string> = {}): Promise<Identity> {
  const { privateKey, publicKey } = await importEd25519SigningKey(await deriveBranchProofSeed(secret, namespace));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey("raw", publicKey)).toString("base64url");
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: identityHash, namespace, rootNamespace: ROOT, challenge: null, timestamp });
  const signature = await signEd25519Proof(privateKey, message);
  const res = await post(origin, "/", { operation: "claim", namespace, secret, identityHash, proof: { message, signature, publicKey: publicKeyRaw, timestamp } }, headers);
  if (res.status !== 201) throw new Error(`claim ${namespace}: ${res.status} ${JSON.stringify(res.json)}`);
  return { namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) };
}

async function head(origin: string, namespace: string): Promise<string> {
  return (await (await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(namespace)}`)).json()).expectedHeadHash;
}

/** A write at `namespace` (Host), signed by `signer` (or unsigned when null). */
async function write(origin: string, namespace: string, signer: Identity | null, p: string, value: unknown, headers: Record<string, string> = {}) {
  const fields = { path: p, value, namespace, expectedHeadHash: await head(origin, namespace) };
  const body = signer ? (() => { const s = toStableJson(fields); return signer.sign(s).then((signature) => ({ ...fields, signedPayload: s, signature })); })() : Promise.resolve(fields);
  return post(origin, "/", await body, { "x-forwarded-host": namespace, ...headers });
}

async function commit(origin: string, caller: Identity, events: unknown[]) {
  const signedFields = { events, identityHash: caller.identityHash, namespace: caller.namespace, expectedHeadHash: await head(origin, caller.namespace) };
  return post(origin, "/api/v1/commit", { ...signedFields, signature: await caller.sign(normalizeProofMessage(signedFields)) });
}

describe("netget domains: only a .me signature writes them; the gateway belongs to the root's owner", () => {
  let server: Server;
  let origin: string;
  let tmp: string;
  const installation = () => ({ [INTERNAL_TOKEN_HEADER]: String(process.env.MONAD_INTERNAL_TOKEN || "") });

  beforeEach(async () => {
    resetKernelStateForTests();
    delete process.env.MONAD_INTERNAL_TOKEN;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "monad-netget-domains-"));
    const app = await createMonadApp({
      cwd: tmp, seed: "test-seed-netget-domains", namespace: ROOT,
      stateDir: path.join(tmp, "me-state"), claimDir: path.join(tmp, "claims"), selfConfigPath: path.join(tmp, "self.json"),
    });
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    resetKernelStateForTests();
    delete process.env.MONAD_INTERNAL_TOKEN;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("a user declares a domain in their own node with their signature; nobody else can, signed or not", async () => {
    const ana = await claim(origin, ANA, "ana-identity", "ana-secret");
    const mallory = await claim(origin, `mallory.${ROOT}`, "mallory-identity", "mallory-secret");

    expect((await write(origin, ANA, ana, DOMAIN, RECORD)).status).toBe(200);
    expect((await write(origin, ANA, mallory, DOMAIN, { type: "redirect", target: "https://evil.example" })).status).toBe(403);
    expect((await write(origin, ANA, null, DOMAIN, { type: "redirect", target: "https://evil.example" })).status).toBe(403);
    // The internal token is the machine, not a .me: it does not stand in for the owner's signature.
    expect((await write(origin, ANA, null, DOMAIN, { type: "redirect", target: "https://evil.example" }, installation())).status).toBe(403);
    const evil = await commit(origin, mallory, [{ namespace: ANA, path: DOMAIN, data: { type: "redirect", target: "https://evil.example" } }]);
    expect(evil.status).toBe(403);
  });

  it("an unclaimed root takes no netget write at all, not even from this installation's own token", async () => {
    expect((await write(origin, ROOT, null, DOMAIN, RECORD)).json?.error).toBe("NETGET_PATH_REQUIRES_CLAIM");
    expect((await write(origin, ROOT, null, HOSTING, { owner: ANA }, installation())).json?.error).toBe("NETGET_PATH_REQUIRES_CLAIM");
  });

  it("once claimed, the root's owner writes the root's domains and approvals; a user's signature does not", async () => {
    const ana = await claim(origin, ANA, "ana-identity", "ana-secret");
    const root = await claim(origin, ROOT, "root-identity", "root-secret", installation());

    expect((await write(origin, ROOT, root, "netget.domains.cleaker__DOT__me", { type: "proxy" })).status).toBe(200);
    expect((await write(origin, ROOT, root, HOSTING, { owner: ANA })).status).toBe(200);
    const forged = await write(origin, ROOT, ana, HOSTING, { owner: ANA });
    expect(forged.status).toBe(403);
  });

  it("an approval exists only at the root: a node cannot approve its own domain (POST / and commit)", async () => {
    const ana = await claim(origin, ANA, "ana-identity", "ana-secret");
    const self = await write(origin, ANA, ana, HOSTING, { owner: ANA });
    expect(self.status).toBe(403);
    expect(self.json?.error).toBe("NETGET_HOSTING_ROOT_ONLY");
    const viaCommit = await commit(origin, ana, [{ namespace: ANA, path: HOSTING, data: { owner: ANA } }]);
    expect(viaCommit.status).toBe(403);
    expect(viaCommit.json?.error).toBe("NETGET_HOSTING_ROOT_ONLY");
  });

  it("once the root is claimed, the gateway's owner is the root's owner, and it cannot be transferred apart", async () => {
    appendSemanticMemory({ namespace: ROOT, path: "daemon.gateways.gw1", data: { gatewayId: "gw1", owner: "root-identity", admins: { "root-identity": true } } });
    // Before the root claim (the transition): the branch's own record decides.
    expect(rootOwnerIdentity()).toBeNull();
    expect(effectiveGatewayOwner({ owner: "root-identity" } as any)).toBe("root-identity");

    await claim(origin, ROOT, "root-identity", "root-secret", installation());
    expect(rootOwnerIdentity()).toBe("root-identity");
    // A record that somehow names another owner does not make that identity the gateway's owner.
    expect(effectiveGatewayOwner({ owner: "someone-else" } as any)).toBe("root-identity");

    const transfer = transferGatewayOwner({ gatewayId: "gw1", namespace: ROOT, actingKeyId: "k", targetIdentityHash: "someone-else", nonce: "n1", timestamp: Date.now(), signature: "x" });
    expect(transfer).toEqual({ ok: false, error: "OWNER_FOLLOWS_ROOT" });
  });
});
