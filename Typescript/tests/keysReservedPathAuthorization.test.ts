/**
 * keysReservedPathAuthorization.test.ts -- keys.* (a namespace's keyring: keys.namespace.meta.app.id at the root,
 * each handle's keys.*) is refused while the namespace has no claim, and owner-signed like any other data once it
 * has one. Same rule as netget.* (netgetReservedPathAuthorization.test.ts). The case that motivated it: on the VM
 * (2026-11-25) the root cleaker.me has no claim, so anyone could have written keys.namespace.meta.app.id unsigned and
 * had netget read it as the namespace's Meta app. claim/namespaceKeys.ts.
 */
import fs from "fs";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import type { Server } from "http";
import { createMonadApp } from "../src/index";
import { resetKernelStateForTests } from "../src/kernel/manager";
import { toStableJson } from "../src/claim/replay";
import {
  deriveBranchProofSeed,
  importEd25519SigningKey,
  normalizeProofMessage,
  signEd25519Proof,
// @ts-expect-error -- see appAuthorization.test.ts's identical import for why.
} from "../../../me/Typescript/dist/me.es.js";

const ROOT_NAMESPACE = "keys-reserved-path-test.local";
const UNCLAIMED_SUB_NAMESPACE = `newuser.${ROOT_NAMESPACE}`;

function createTempRuntime() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "monad-keys-reserved-"));
  return {
    root,
    stateDir: path.join(root, "me-state"),
    claimDir: path.join(root, "claims"),
    selfConfigPath: path.join(root, "self.json"),
  };
}

async function startServer() {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "monad-keys-reserved-cwd-"));
  const runtime = createTempRuntime();
  const app = await createMonadApp({
    cwd: runtimeRoot,
    seed: "test-seed-keys-reserved",
    namespace: ROOT_NAMESPACE,
    stateDir: runtime.stateDir,
    claimDir: runtime.claimDir,
    selfConfigPath: runtime.selfConfigPath,
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return { server, origin: `http://127.0.0.1:${port}`, runtimeRoot };
}

async function post(origin: string, urlPath: string, body: unknown) {
  const res = await fetch(`${origin}${urlPath}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function postRoot(origin: string, headers: Record<string, string>, body: unknown) {
  const res = await fetch(`${origin}/`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function nrpRead(origin: string, host: string, dotPath: string) {
  const res = await fetch(`${origin}/${dotPath}`, { headers: { "x-forwarded-host": host }, cache: "no-store" });
  const json = await res.json().catch(() => null);
  return json?.target?.value;
}

async function fetchWriteHead(origin: string, namespace: string): Promise<string> {
  const res = await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(namespace)}`);
  const json = await res.json();
  return json.expectedHeadHash;
}

async function claimNamespaceAs(origin: string, namespace: string, identityHash: string, secret: string) {
  const branchSeed = await deriveBranchProofSeed(secret, namespace);
  const { privateKey, publicKey } = await importEd25519SigningKey(branchSeed);
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey("raw", publicKey)).toString("base64url");

  const timestamp = Date.now();
  const proofPayload = { identityHash, expression: identityHash, namespace, rootNamespace: ROOT_NAMESPACE, challenge: null, timestamp };
  const proofMessage = normalizeProofMessage(proofPayload);
  const proofSignature = await signEd25519Proof(privateKey, proofMessage);

  const claimRes = await post(origin, "/", {
    operation: "claim",
    namespace,
    secret,
    identityHash,
    proof: { message: proofMessage, signature: proofSignature, publicKey: publicKeyRaw, timestamp },
  });
  if (claimRes.status !== 201) {
    throw new Error(`Test setup failed: claiming "${namespace}" returned ${claimRes.status} ${JSON.stringify(claimRes.json)}`);
  }

  return {
    namespace,
    identityHash,
    sign: (message: string) => signEd25519Proof(privateKey, message),
  };
}


const APP_ID_WRITE = { path: "keys.namespace.meta.app.id", value: "attacker-app-id" };

describe("keys.* reserved-path authorization on rootCommandHandler", () => {
  let server: Server;
  let origin: string;
  let runtimeRoot: string;

  beforeEach(async () => {
    resetKernelStateForTests();
    const started = await startServer();
    server = started.server;
    origin = started.origin;
    runtimeRoot = started.runtimeRoot;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    resetKernelStateForTests();
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  });

  it("the VM case: an unsigned keys.namespace.meta.app.id on an UNCLAIMED ROOT is refused and never lands", async () => {
    const write = await postRoot(origin, { "x-forwarded-host": ROOT_NAMESPACE }, APP_ID_WRITE);
    expect(write.status).toBe(403);
    expect(write.json.error).toBe("KEYS_PATH_REQUIRES_CLAIM");
    expect(await nrpRead(origin, ROOT_NAMESPACE, "keys.namespace.meta.app.id")).toBeUndefined();
  });

  it("refuses any keys.* path for an unclaimed sub-namespace", async () => {
    const write = await postRoot(origin, { "x-forwarded-host": UNCLAIMED_SUB_NAMESPACE }, { path: "keys.paypal.client.id", value: "x" });
    expect(write.status).toBe(403);
    expect(write.json.error).toBe("KEYS_PATH_REQUIRES_CLAIM");
  });

  it("refuses the bare keys branch itself", async () => {
    const write = await postRoot(origin, { "x-forwarded-host": ROOT_NAMESPACE }, { path: "keys", value: { namespace: { meta: { app: { id: "x" } } } } });
    expect(write.status).toBe(403);
    expect(write.json.error).toBe("KEYS_PATH_REQUIRES_CLAIM");
  });

  it("the same bypass shapes are closed: slash form, nested payload, expression", async () => {
    for (const body of [
      { path: "keys/namespace/meta/app/id", value: "x" },
      { payload: { path: "keys.namespace.meta.app.id", value: "x" } },
      { expression: "keys.namespace.meta.app.id", value: "x" },
    ]) {
      const write = await postRoot(origin, { "x-forwarded-host": ROOT_NAMESPACE }, body);
      expect(write.status).toBe(403);
      expect(write.json.error).toBe("KEYS_PATH_REQUIRES_CLAIM");
    }
    expect(await nrpRead(origin, ROOT_NAMESPACE, "keys.namespace.meta.app.id")).toBeUndefined();
  });

  it("is scoped: a path that only starts with the letters (keyset.*) and ordinary paths still take unsigned writes on an unclaimed namespace", async () => {
    const a = await postRoot(origin, { "x-forwarded-host": UNCLAIMED_SUB_NAMESPACE }, { path: "keyset.a", value: 1 });
    const b = await postRoot(origin, { "x-forwarded-host": UNCLAIMED_SUB_NAMESPACE }, { path: "profile.email", value: "someone@example.com" });
    expect(a.status).not.toBe(403);
    expect(b.status).not.toBe(403);
  });

  it("once claimed, the owner's signed write to keys.namespace.meta.app.id lands", async () => {
    const owner = await claimNamespaceAs(origin, UNCLAIMED_SUB_NAMESPACE, "owner-identity", "owner-secret");
    const expectedHeadHash = await fetchWriteHead(origin, UNCLAIMED_SUB_NAMESPACE);
    const signedFields = { path: "keys.namespace.meta.app.id", value: "1234567890", namespace: UNCLAIMED_SUB_NAMESPACE, expectedHeadHash };
    const canonicalBody = toStableJson(signedFields);
    const signature = await owner.sign(canonicalBody);
    const write = await postRoot(origin, { "x-forwarded-host": UNCLAIMED_SUB_NAMESPACE }, { ...signedFields, signedPayload: canonicalBody, signature });
    expect(write.status).toBe(200);
    expect(await nrpRead(origin, UNCLAIMED_SUB_NAMESPACE, "keys.namespace.meta.app.id")).toBe("1234567890");
  });

  it("once claimed, an UNSIGNED write is still refused (by the ordinary signature check)", async () => {
    await claimNamespaceAs(origin, UNCLAIMED_SUB_NAMESPACE, "owner-identity", "owner-secret");
    const write = await postRoot(origin, { "x-forwarded-host": UNCLAIMED_SUB_NAMESPACE }, APP_ID_WRITE);
    expect(write.status).toBe(403);
    expect(write.json.error).toBe("NAMESPACE_WRITE_FORBIDDEN");
  });
});
