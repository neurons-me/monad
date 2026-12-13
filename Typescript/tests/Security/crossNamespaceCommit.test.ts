/**
 * crossNamespaceCommit.test.ts — can a signed caller use POST /api/v1/commit to write into ANOTHER claimed
 * namespace? (audit finding 2026-12-12, identified statically in handlers/syncHandler.ts's commitHandler)
 *
 * commitHandler verifies the signature against the CALLER's claim (body.namespace), then writes each event
 * into the namespace the EVENT names (appendSemanticMemory(event)). Per event it only checks that a netget.*
 * or keys.* target HAS a claim, not that the signer has authority over it; groups.* and apps.* get their
 * own grant checks. Rule under test: the signer must have authority over every event's target and
 * operation, checked for the whole batch before any mutation. Ownership is the normal case; groups/apps
 * keep their explicit, verifiable grants (covered by commitGate/appAuthorization tests).
 *
 * Disposable monad on port 0, temp state dir, invented root `cross-commit.test`.
 */
import fs from "fs";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import type { Server } from "http";
import { createMonadApp } from "../../src/index";
import { resetKernelStateForTests, getKernel } from "../../src/kernel/manager";
import {
  deriveBranchProofSeed,
  importEd25519SigningKey,
  normalizeProofMessage,
  signEd25519Proof,
// @ts-expect-error -- same cross-package import as commitGate.test.ts.
} from "../../../../../me/Typescript/dist/me.es.js";

const ROOT_NAMESPACE = "cross-commit.test";

async function post(origin: string, urlPath: string, body: unknown) {
  const res = await fetch(`${origin}${urlPath}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function claim(origin: string, username: string, secret: string) {
  const namespace = `${username}.${ROOT_NAMESPACE}`;
  const identityHash = username;
  const branchSeed = await deriveBranchProofSeed(secret, username);
  const { privateKey, publicKey } = await importEd25519SigningKey(branchSeed);
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey("raw", publicKey)).toString("base64url");
  const timestamp = Date.now();
  const proofMessage = normalizeProofMessage({
    identityHash, expression: username, namespace, rootNamespace: ROOT_NAMESPACE, challenge: null, timestamp,
  });
  const proofSignature = await signEd25519Proof(privateKey, proofMessage);
  const res = await post(origin, "/", {
    operation: "claim", namespace, secret, identityHash,
    proof: { message: proofMessage, signature: proofSignature, publicKey: publicKeyRaw, timestamp },
  });
  if (res.status !== 201) throw new Error(`claim ${namespace} -> ${res.status} ${JSON.stringify(res.json)}`);
  return { namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) };
}
type Identity = Awaited<ReturnType<typeof claim>>;

async function commit(origin: string, caller: Identity, events: unknown[]) {
  const head = await (await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(caller.namespace)}`)).json();
  const signedFields = { events, identityHash: caller.identityHash, namespace: caller.namespace, expectedHeadHash: head.expectedHeadHash };
  const signature = await caller.sign(normalizeProofMessage(signedFields));
  return post(origin, "/api/v1/commit", { ...signedFields, signature });
}

/** What the victim's kernel storage holds at a path (users.<label>.<path>), read in-process. */
function victimValue(label: string, dotPath: string): unknown {
  return getKernel()(`users.${label}.${dotPath}`);
}

describe("POST /api/v1/commit: a signer may only write where it has authority", () => {
  let server: Server;
  let origin: string;
  let tmp: string;
  let ana: Identity;
  let mallory: Identity;

  beforeEach(async () => {
    resetKernelStateForTests();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "monad-cross-commit-"));
    const app = await createMonadApp({
      cwd: tmp,
      seed: "test-seed-cross-commit",
      namespace: ROOT_NAMESPACE,
      stateDir: path.join(tmp, "me-state"),
      claimDir: path.join(tmp, "claims"),
      selfConfigPath: path.join(tmp, "self.json"),
    });
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ana = await claim(origin, "ana", "ana-secret");
    mallory = await claim(origin, "mallory", "mallory-secret");
    // Ana's own data, written by Ana through the same endpoint (the legitimate case).
    const own = await commit(origin, ana, [{ namespace: ana.namespace, path: "profile.name", data: "Ana" }]);
    expect(own.status).toBe(201);
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    resetKernelStateForTests();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("control: the owner writes her own namespace", () => {
    expect(victimValue("ana", "profile.name")).toBe("Ana");
  });

  it("refuses Mallory overwriting Ana's ordinary data", async () => {
    const res = await commit(origin, mallory, [{ namespace: ana.namespace, path: "profile.name", data: "pwned" }]);
    expect(res.status).toBe(403);
    expect(victimValue("ana", "profile.name")).toBe("Ana");
  });

  it("refuses Mallory writing Ana's netget.delegates", async () => {
    const res = await commit(origin, mallory, [
      { namespace: ana.namespace, path: "netget.delegates.evil", data: { publicKey: "mallory-key", scopes: ["serve"] } },
    ]);
    expect(res.status).toBe(403);
    expect(victimValue("ana", "netget.delegates.evil")).toBeUndefined();
  });

  it("refuses Mallory writing Ana's netget.domains", async () => {
    const res = await commit(origin, mallory, [
      { namespace: ana.namespace, path: "netget.domains.evil__DOT__com", data: { type: "proxy", target: "1.2.3.4" } },
    ]);
    expect(res.status).toBe(403);
    expect(victimValue("ana", "netget.domains.evil__DOT__com")).toBeUndefined();
  });

  it("refuses Mallory writing Ana's keys.*", async () => {
    const res = await commit(origin, mallory, [{ namespace: ana.namespace, path: "keys.namespace.meta.app.id", data: "mallory-app" }]);
    expect(res.status).toBe(403);
    expect(victimValue("ana", "keys.namespace.meta.app.id")).toBeUndefined();
  });

  it("refuses Mallory deleting Ana's data", async () => {
    const res = await commit(origin, mallory, [{ namespace: ana.namespace, path: "profile.name", operator: "-", data: true }]);
    expect(res.status).toBe(403);
    expect(victimValue("ana", "profile.name")).toBe("Ana");
  });

  it("refuses a mixed batch as a whole: Mallory's own event is not applied when another targets Ana", async () => {
    const res = await commit(origin, mallory, [
      { namespace: mallory.namespace, path: "profile.name", data: "Mallory" },
      { namespace: ana.namespace, path: "profile.name", data: "pwned" },
    ]);
    expect(res.status).toBe(403);
    expect(victimValue("ana", "profile.name")).toBe("Ana");
    expect(victimValue("mallory", "profile.name")).toBeUndefined();
  });

  it("names the reason: TARGET_NAMESPACE_NOT_AUTHORIZED", async () => {
    const res = await commit(origin, mallory, [{ namespace: ana.namespace, path: "profile.name", data: "pwned" }]);
    expect(res.json?.error).toBe("TARGET_NAMESPACE_NOT_AUTHORIZED");
  });

  it("refuses Mallory creating a group inside Ana's tree (the owner's tree is not a shared root)", async () => {
    const res = await commit(origin, mallory, [{ namespace: ana.namespace, path: "groups.club.owner", data: mallory.identityHash }]);
    expect(res.status).toBe(403);
    expect(victimValue("ana", "groups.club.owner")).toBeUndefined();
  });

  it("still lets anyone create a group at the shared, unclaimed root (the legitimate cross-namespace case)", async () => {
    const res = await commit(origin, mallory, [
      { namespace: ROOT_NAMESPACE, path: "groups.club.owner", data: mallory.identityHash },
      { namespace: ROOT_NAMESPACE, path: "groups.club.name", data: "Club" },
    ]);
    expect(res.status).toBe(201);
  });

  it("refuses Mallory's app write in Ana's namespace without a grant, allows it with Ana's grant", async () => {
    const denied = await commit(origin, mallory, [{ namespace: ana.namespace, path: "apps.notes.items.a", data: "x" }]);
    expect(denied.status).toBe(403);
    const grant = await commit(origin, ana, [{ namespace: ana.namespace, path: "apps.notes.grants.mallory", data: ["items:write"] }]);
    expect(grant.status).toBe(201);
    const allowed = await commit(origin, mallory, [{ namespace: ana.namespace, path: "apps.notes.items.a", data: "x" }]);
    expect(allowed.status).toBe(201);
  });
});
