/**
 * writeGrants.test.ts — an executor writes in an owner's namespace under the owner's grant (claim/writeGrants.ts),
 * and the write keeps evidence of both: the executor key that signed it and the grant it used (writeEvidence.ts).
 * all.this docs/AgentsInTheTree.md §5, step 4.
 */
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import type { Server } from "http";
import { createMonadApp } from "../src/index";
import { getKernelStatePath, resetKernelStateForTests } from "../src/kernel/manager";
import { toStableJson } from "../src/claim/replay";
import { describeWriteEvidence, type WriteEvidence } from "../src/claim/writeEvidence";
import { executorId } from "../src/claim/writeGrants";
import {
  deriveBranchProofSeed,
  importEd25519SigningKey,
  normalizeProofMessage,
  signEd25519Proof,
// @ts-expect-error -- see appAuthorization.test.ts's identical import for why.
} from "this.me";

const ROOT = "write-grants-test.local";

async function startServer(runtimeRoot: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "monad-write-grants-"));
  const app = await createMonadApp({
    cwd: runtimeRoot,
    seed: "test-seed-write-grants",
    namespace: ROOT,
    stateDir: path.join(root, "me-state"),
    claimDir: path.join(root, "claims"),
    selfConfigPath: path.join(root, "self.json"),
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, root };
}

async function post(origin: string, urlPath: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${origin}${urlPath}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function claim(origin: string, username: string, secret: string) {
  const namespace = `${username}.${ROOT}`;
  const identityHash = `${username}-identity`;
  const { privateKey, publicKey } = await importEd25519SigningKey(await deriveBranchProofSeed(secret, username));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey("raw", publicKey)).toString("base64url");
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: username, namespace, rootNamespace: ROOT, challenge: null, timestamp });
  const res = await post(origin, "/", {
    operation: "claim", namespace, secret, identityHash,
    proof: { message, signature: await signEd25519Proof(privateKey, message), publicKey: publicKeyRaw, timestamp },
  });
  if (res.status !== 201) throw new Error(`claim failed ${res.status} ${JSON.stringify(res.json)}`);
  return { namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) as Promise<string> };
}

function executor() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  return { raw, sign: async (m: string) => crypto.sign(null, Buffer.from(m), privateKey).toString("base64") };
}

async function head(origin: string, namespace: string): Promise<string> {
  const res = await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(namespace)}`);
  return (await res.json()).expectedHeadHash;
}

/** A signed POST / write; `extra` (e.g. grantId) goes inside the signed body. */
async function signedBody(origin: string, namespace: string, sign: (m: string) => Promise<string>, expression: string, value: unknown, extra: Record<string, unknown> = {}) {
  const fields = { operation: "write", expression, value, namespace, expectedHeadHash: await head(origin, namespace), ...extra };
  const signedPayload = toStableJson(fields);
  return { ...fields, signedPayload, signature: await sign(signedPayload) };
}
const send = (origin: string, namespace: string, body: unknown) => post(origin, "/", body, { "x-forwarded-host": namespace });

async function read(origin: string, host: string, p: string) {
  const res = await fetch(`${origin}/${p}`, { headers: { "x-forwarded-host": host }, cache: "no-store" });
  return (await res.json().catch(() => null))?.target?.value;
}

describe("write grants: an executor writes under its owner's grant", () => {
  let server: Server;
  let origin: string;
  let runtimeRoot: string;
  let stateRoot: string;
  let owner: Awaited<ReturnType<typeof claim>>;
  let agent: ReturnType<typeof executor>;

  async function grant(id: string, record: Record<string, unknown>) {
    return send(origin, owner.namespace, await signedBody(origin, owner.namespace, owner.sign, `nodeGrants.${id}`, record));
  }
  async function asAgent(expression: string, value: unknown, grantId = "g1", who = agent) {
    return send(origin, owner.namespace, await signedBody(origin, owner.namespace, who.sign, expression, value, { grantId }));
  }

  beforeEach(async () => {
    resetKernelStateForTests();
    runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "monad-write-grants-cwd-"));
    ({ server, origin, root: stateRoot } = await startServer(runtimeRoot));
    owner = await claim(origin, "jabellae", "owner-secret");
    agent = executor();
    const g = await grant("g1", { executorPublicKey: agent.raw, nodePath: "agents.claude", operations: ["write"], label: "claude" });
    expect(g.status).toBe(200);
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    resetKernelStateForTests();
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
    fs.rmSync(stateRoot, { recursive: true, force: true });
  });

  it("the executor writes inside its node; the evidence names the executor key and the grant, and re-verifies", async () => {
    const w = await asAgent("agents.claude.notes.first", "hola");
    expect(w.status).toBe(200);
    expect(await read(origin, owner.namespace, "agents.claude.notes.first")).toBe("hola");

    const res = await post(origin, "/explain", { path: "agents.claude.notes.first" }, { "x-forwarded-host": owner.namespace });
    expect(res.json.authorship.attribution).toBe("signed");
    expect(res.json.authorship.signedBy).toMatchObject({ identityHash: executorId(agent.raw), grant: "nodeGrants.g1", verified: true });
    expect(res.json.authorship.signedBy.identityHash).not.toBe(owner.identityHash);
  });

  it("the grant itself is an owner-signed write with its own evidence: who granted is provable too", async () => {
    const res = await post(origin, "/explain", { path: "nodeGrants.g1" }, { "x-forwarded-host": owner.namespace });
    expect(res.json.authorship.signedBy).toMatchObject({ identityHash: owner.identityHash, grant: null, verified: true });
  });

  it("outside its node: refused (prefix-safe: agents.claudeX is not agents.claude)", async () => {
    for (const p of ["agents.grok.notes", "agents.claudeX", "profile.name"]) {
      const w = await asAgent(p, "x");
      expect(w.status).toBe(403);
      expect(w.json.error).toBe("NOT_GRANTED");
    }
  });

  it("never granted, even with a whole-tree grant: nodeGrants.*, keys.*, keychain.*", async () => {
    const all = executor();
    expect((await grant("g2", { executorPublicKey: all.raw, nodePath: "", operations: ["write"] })).status).toBe(200);
    for (const p of ["nodeGrants.g9", "keys.encryption.x"]) {
      const w = await asAgent(p, { executorPublicKey: all.raw, nodePath: "", operations: ["write"] }, "g2", all);
      expect(w.status).toBe(403);
      expect(w.json.error).toBe("GRANT_RESERVED_PATH");
    }
    // keychain.* is refused even earlier, for everyone, by its own guard (it has a dedicated API).
    const kc = await asAgent("keychain.keys.x", 1, "g2", all);
    expect(kc.status).toBe(403);
    expect(kc.json.error).toBe("KEYCHAIN_PATH_REQUIRES_KEYCHAIN_API");
    expect((await asAgent("anything.else", 1, "g2", all)).status).toBe(200);
  });

  it("another key cannot use the grant; the executor cannot write without naming it", async () => {
    const stranger = executor();
    const w = await asAgent("agents.claude.notes.x", "x", "g1", stranger);
    expect(w.status).toBe(403);
    expect(w.json.error).toBe("PROOF_INVALID");
    const noGrant = await send(origin, owner.namespace, await signedBody(origin, owner.namespace, agent.sign, "agents.claude.notes.x", "x"));
    expect(noGrant.status).toBe(403);
    expect(noGrant.json.error).toBe("NAMESPACE_WRITE_FORBIDDEN");
  });

  it("a signature cannot be moved to another grant, nor replayed", async () => {
    expect((await grant("g3", { executorPublicKey: agent.raw, nodePath: "agents", operations: ["write"] })).status).toBe(200);
    const body = await signedBody(origin, owner.namespace, agent.sign, "agents.claude.notes.y", "y", { grantId: "g1" });
    const moved = await send(origin, owner.namespace, { ...body, grantId: "g3" });
    expect(moved.status).toBe(403);
    expect(moved.json.error).toBe("PROOF_INVALID");
    expect((await send(origin, owner.namespace, body)).status).toBe(200);
    const replay = await send(origin, owner.namespace, body);
    expect(replay.status).toBe(409);
    expect(replay.json.error).toBe("STALE_HEAD");
  });

  it("revoked or expired: the next write is refused, and reads as no grant", async () => {
    expect((await asAgent("agents.claude.a", 1)).status).toBe(200);
    expect((await grant("g1", { executorPublicKey: agent.raw, nodePath: "agents.claude", operations: ["write"], revokedAt: Date.now() })).status).toBe(200);
    const after = await asAgent("agents.claude.b", 2);
    expect(after.status).toBe(403);
    expect(after.json.error).toBe("GRANT_NOT_FOUND");

    expect((await grant("g4", { executorPublicKey: agent.raw, nodePath: "agents.claude", operations: ["write"], expiresAt: Date.now() - 1 })).status).toBe(200);
    expect((await asAgent("agents.claude.c", 3, "g4")).json.error).toBe("GRANT_NOT_FOUND");
  });

  it("an executor's grant cannot write a grant: the executor cannot extend itself (refused as unauthorized, valid shape or not)", async () => {
    for (const value of [{ executorPublicKey: agent.raw, nodePath: "", operations: ["write"] }, { nodePath: "" }]) {
      const w = await asAgent("nodeGrants.g5", value);
      expect(w.status).toBe(403);
      expect(w.json.error).toBe("GRANT_RESERVED_PATH");
    }
  });

  it("grant records: whole and well-formed only; never on an unclaimed namespace", async () => {
    const partial = await send(origin, owner.namespace, await signedBody(origin, owner.namespace, owner.sign, "nodeGrants.g1.revokedAt", Date.now()));
    expect(partial.json.error).toBe("NODE_GRANT_PATH");
    expect((await grant("g6", { executorPublicKey: "not-a-key", nodePath: "a", operations: ["write"] })).json.error).toBe("NODE_GRANT_EXECUTOR_KEY");
    expect((await grant("g7", { executorPublicKey: agent.raw, nodePath: "keys", operations: ["write"] })).json.error).toBe("NODE_GRANT_NODE_PATH");
    expect((await grant("g8", { executorPublicKey: agent.raw, nodePath: "a", operations: [] })).json.error).toBe("NODE_GRANT_OPERATIONS");

    const unclaimed = await send(origin, `nobody.${ROOT}`, { expression: "nodeGrants.g1", value: { executorPublicKey: agent.raw, nodePath: "", operations: ["write"] } });
    expect(unclaimed.status).toBe(403);
    expect(unclaimed.json.error).toBe("NODE_GRANTS_REQUIRE_CLAIM");
  });

  it("evidence that drops or swaps the grant does not verify", async () => {
    await asAgent("agents.claude.notes.z", "z");
    const lines = fs.readFileSync(getKernelStatePath("write-evidence.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as WriteEvidence);
    const rec = lines.find((r) => r.path === "agents.claude.notes.z")!;
    expect(describeWriteEvidence(rec).signedBy?.verified).toBe(true);
    expect(describeWriteEvidence({ ...rec, grant: null }).signedBy).toMatchObject({ verified: false, reason: "GRANT_MISMATCH" });
    expect(describeWriteEvidence({ ...rec, grant: "nodeGrants.other" }).signedBy).toMatchObject({ verified: false, reason: "GRANT_MISMATCH" });
  });
});
