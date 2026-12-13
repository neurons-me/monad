/**
 * rootClaim.test.ts — can a stranger claim the monad's own ROOT namespace? (2026-12-12)
 *
 * claimNamespace (claim/records.ts) refuses reserved handles (www, api) and taken namespaces, but nothing refuses
 * the root itself. The first proven key to ask becomes the root's owner. Under the agreed model
 * (netget/docs/NamespaceNetgetModel.md: the owner of the root IS the owner of cleaker.me/netget), that owner writes the
 * root's netget.domains and netget.hosting with its ordinary signature, i.e. it takes the gateway.
 *
 * Found by a disposable probe (this file's first version). Production was not tested.
 *
 * Disposable monad on port 0, temp state dir, invented root `root-claim.test`.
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
import {
  deriveBranchProofSeed,
  importEd25519SigningKey,
  normalizeProofMessage,
  signEd25519Proof,
// @ts-expect-error -- same cross-package import as the other Security tests.
} from "../../../../../me/Typescript/dist/me.es.js";

const ROOT = "root-claim.test";

async function post(origin: string, urlPath: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${origin}${urlPath}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function tryClaim(origin: string, namespace: string, identityHash: string, secret: string, headers: Record<string, string> = {}) {
  const branchSeed = await deriveBranchProofSeed(secret, namespace);
  const { privateKey, publicKey } = await importEd25519SigningKey(branchSeed);
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey("raw", publicKey)).toString("base64url");
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: identityHash, namespace, rootNamespace: ROOT, challenge: null, timestamp });
  const signature = await signEd25519Proof(privateKey, message);
  const res = await post(origin, "/", {
    operation: "claim", namespace, secret, identityHash,
    proof: { message, signature, publicKey: publicKeyRaw, timestamp },
  }, headers);
  return { res, sign: (m: string) => signEd25519Proof(privateKey, m) };
}

describe("the root namespace cannot be claimed by whoever asks first", () => {
  let server: Server;
  let origin: string;
  let tmp: string;

  beforeEach(async () => {
    resetKernelStateForTests();
    delete process.env.MONAD_INTERNAL_TOKEN;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "monad-root-claim-"));
    const app = await createMonadApp({
      cwd: tmp,
      seed: "test-seed-root-claim",
      namespace: ROOT,
      stateDir: path.join(tmp, "me-state"),
      claimDir: path.join(tmp, "claims"),
      selfConfigPath: path.join(tmp, "self.json"),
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

  it("refuses a stranger's claim of the root over the public claim surface", async () => {
    const { res } = await tryClaim(origin, ROOT, "stranger-identity", "stranger-secret");
    expect(res.status).toBe(403);
    expect(res.json?.error).toBe("ROOT_CLAIM_REQUIRES_INSTALLATION");
  });

  it("refuses it over /claims too", async () => {
    const res = await post(origin, "/claims", { namespace: ROOT, identityHash: "stranger-identity", username: "x", name: "X", email: "x@example.invalid", phone: "5550000000" });
    expect(res.status).not.toBe(201);
  });

  const installation = () => ({ [INTERNAL_TOKEN_HEADER]: String(process.env.MONAD_INTERNAL_TOKEN || "") });

  it("lets this installation claim its root (internal token + the owner's key proof) when no gateway has an owner", async () => {
    expect(process.env.MONAD_INTERNAL_TOKEN).toBeTruthy();
    const { res } = await tryClaim(origin, ROOT, "owner-identity", "owner-secret", installation());
    expect(res.status).toBe(201);
  });

  it("while a gateway has an owner, the installation may claim the root only for that same identity", async () => {
    appendSemanticMemory({ namespace: ROOT, path: "daemon.gateways.gw1", data: { owner: "owner-identity" } });
    const other = await tryClaim(origin, ROOT, "someone-else", "other-secret", installation());
    expect(other.res.status).toBe(403);
    expect(other.res.json?.error).toBe("ROOT_CLAIM_REQUIRES_GATEWAY_OWNER");
    const owner = await tryClaim(origin, ROOT, "owner-identity", "owner-secret", installation());
    expect(owner.res.status).toBe(201);
  });

  it("a forged internal token does not count as the installation", async () => {
    const { res } = await tryClaim(origin, ROOT, "stranger-identity", "stranger-secret", { [INTERNAL_TOKEN_HEADER]: "0".repeat(64) });
    expect(res.status).toBe(403);
  });

  it("refuses it even when handles under the root are already claimed", async () => {
    expect((await tryClaim(origin, `ana.${ROOT}`, "ana-identity", "ana-secret")).res.status).toBe(201);
    const { res } = await tryClaim(origin, ROOT, "stranger-identity", "stranger-secret");
    expect(res.status).toBe(403);
  });

  it("so a stranger can never sign the root's netget.domains", async () => {
    const { res, sign } = await tryClaim(origin, ROOT, "stranger-identity", "stranger-secret");
    if (res.status !== 201) return; // the claim itself was refused: nothing to sign with
    const head = await (await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(ROOT)}`)).json();
    const fields = { path: "netget.domains.evil__DOT__com", value: { type: "proxy", target: "1.2.3.4" }, namespace: ROOT, expectedHeadHash: head.expectedHeadHash };
    const body = toStableJson(fields);
    const write = await post(origin, "/", { ...fields, signedPayload: body, signature: await sign(body) }, { "x-forwarded-host": ROOT });
    expect(write.status).toBe(403);
  });

  it("a handle under the root is still claimable as before", async () => {
    expect((await tryClaim(origin, `ana.${ROOT}`, "ana-identity", "ana-secret")).res.status).toBe(201);
  });
});
