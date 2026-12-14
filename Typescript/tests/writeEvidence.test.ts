/**
 * writeEvidence.test.ts — a signed write keeps the evidence of who signed it (claim/writeEvidence.ts).
 *
 * Before: a block's author was the namespace's CURRENT claim, resolved at read time, and every row had
 * `signature: null` -- an attribution, not proof (all.this docs/AgentsInTheTree.md §5a). These check that both signed
 * write paths (POST /, /api/v1/commit) keep the verified signature, that blocks and /explain show it, that a caller
 * can re-verify it on its own, that tampering is caught, and that a write with no signature is labelled as such
 * instead of being given an author.
 */
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import type { Server } from "http";
import { createMonadApp } from "../src/index";
import { getKernelStatePath, resetKernelStateForTests } from "../src/kernel/manager";
import { toStableJson, decodeSignature, verifySignature } from "../src/claim/replay";
import { describeWriteEvidence, type WriteEvidence } from "../src/claim/writeEvidence";
import {
  deriveBranchProofSeed,
  importEd25519SigningKey,
  normalizeProofMessage,
  signEd25519Proof,
// @ts-expect-error -- see appAuthorization.test.ts's identical import for why.
} from "this.me";

const ROOT_NAMESPACE = "write-evidence-test.local";

async function startServer(runtimeRoot: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "monad-write-evidence-"));
  const app = await createMonadApp({
    cwd: runtimeRoot,
    seed: "test-seed-write-evidence",
    namespace: ROOT_NAMESPACE,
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
  const res = await fetch(`${origin}${urlPath}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function claim(origin: string, username: string, secret: string) {
  const namespace = `${username}.${ROOT_NAMESPACE}`;
  const identityHash = `${username}-identity`;
  const { privateKey, publicKey } = await importEd25519SigningKey(await deriveBranchProofSeed(secret, username));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey("raw", publicKey)).toString("base64url");
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: username, namespace, rootNamespace: ROOT_NAMESPACE, challenge: null, timestamp });
  const res = await post(origin, "/", {
    operation: "claim", namespace, secret, identityHash,
    proof: { message, signature: await signEd25519Proof(privateKey, message), publicKey: publicKeyRaw, timestamp },
  });
  if (res.status !== 201) throw new Error(`claim failed ${res.status} ${JSON.stringify(res.json)}`);
  return { namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) as Promise<string> };
}

async function head(origin: string, namespace: string): Promise<string> {
  const res = await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(namespace)}`);
  return (await res.json()).expectedHeadHash;
}

async function signedWrite(origin: string, who: Awaited<ReturnType<typeof claim>>, expression: string, value: unknown) {
  const signedFields = { operation: "write", expression, value, identityHash: who.identityHash, namespace: who.namespace, expectedHeadHash: await head(origin, who.namespace) };
  const signedPayload = toStableJson(signedFields);
  return post(origin, "/", { ...signedFields, signedPayload, signature: await who.sign(signedPayload) }, { "x-forwarded-host": who.namespace });
}

async function blocks(origin: string, host: string) {
  const res = await fetch(`${origin}/?limit=200`, { headers: { "x-forwarded-host": host, accept: "application/json" } });
  return ((await res.json()).blocks ?? []) as Array<Record<string, any>>;
}

async function explain(origin: string, host: string, p: string) {
  return post(origin, "/explain", { path: p }, { "x-forwarded-host": host });
}

describe("write evidence: who signed a write stays provable", () => {
  let server: Server;
  let origin: string;
  let runtimeRoot: string;
  let stateRoot: string;

  beforeEach(async () => {
    resetKernelStateForTests();
    runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "monad-write-evidence-cwd-"));
    const started = await startServer(runtimeRoot);
    server = started.server;
    origin = started.origin;
    stateRoot = started.root;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    resetKernelStateForTests();
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
    fs.rmSync(stateRoot, { recursive: true, force: true });
  });

  it("POST /: the block carries the write's own verified signature, not the current claim", async () => {
    const ana = await claim(origin, "ana", "ana-secret");
    const write = await signedWrite(origin, ana, "notes.hello", "hola");
    expect(write.status).toBe(200);

    const block = (await blocks(origin, ana.namespace)).find((b) => b.path === "notes.hello");
    expect(block?.attribution).toBe("signed");
    expect(block?.signedBy?.identityHash).toBe(ana.identityHash);
    expect(block?.signedBy?.verified).toBe(true);
    expect(block?.signedBy?.route).toBe("write");
    expect(block?.signature).toBeTruthy();
    expect(block?.signedBy?.signedBody).toBeUndefined(); // the ledger listing does not repeat signed bodies
  });

  it("/explain returns the signed body, and a caller re-verifies it alone", async () => {
    const ana = await claim(origin, "ana", "ana-secret");
    await signedWrite(origin, ana, "notes.hello", "hola");
    const res = await explain(origin, ana.namespace, "notes.hello");
    expect(res.status).toBe(200);
    const signedBy = res.json.authorship.signedBy;
    expect(res.json.authorship.attribution).toBe("signed");
    expect(signedBy.verified).toBe(true);

    const body = JSON.parse(signedBy.signedBody);
    expect(body).toMatchObject({ expression: "notes.hello", value: "hola", namespace: ana.namespace, identityHash: ana.identityHash });
    expect(verifySignature(signedBy.publicKey, signedBy.signedBody, decodeSignature(signedBy.signature)!)).toBe(true);
  });

  it("the evidence is kept on disk, append-only, owner-only, one line per write", async () => {
    const ana = await claim(origin, "ana", "ana-secret");
    await signedWrite(origin, ana, "notes.a", 1);
    await signedWrite(origin, ana, "notes.b", 2);
    const file = getKernelStatePath("write-evidence.jsonl");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.path)).toEqual(["notes.a", "notes.b"]);
  });

  it("tampering is caught: another value, another path, another signer", async () => {
    const ana = await claim(origin, "ana", "ana-secret");
    await signedWrite(origin, ana, "notes.hello", "hola");
    const record = JSON.parse(fs.readFileSync(getKernelStatePath("write-evidence.jsonl"), "utf8").trim()) as WriteEvidence;
    expect(describeWriteEvidence(record).signedBy?.verified).toBe(true);

    const otherValue = { ...record, signedBody: record.signedBody.replace('"hola"', '"adios"') };
    expect(describeWriteEvidence(otherValue).signedBy).toMatchObject({ verified: false, reason: "SIGNATURE_INVALID" });
    expect(describeWriteEvidence({ ...record, path: "notes.other" }).signedBy).toMatchObject({ verified: false, reason: "PATH_MISMATCH" });
    expect(describeWriteEvidence({ ...record, namespace: `bob.${ROOT_NAMESPACE}` }).signedBy).toMatchObject({ verified: false, reason: "NAMESPACE_MISMATCH" });
    const { publicKey: otherKey } = crypto.generateKeyPairSync("ed25519");
    const otherSigner = { ...record, signer: { ...record.signer, publicKey: otherKey.export({ type: "spki", format: "pem" }).toString() } };
    expect(describeWriteEvidence(otherSigner).signedBy).toMatchObject({ verified: false, reason: "SIGNATURE_INVALID" });
  });

  it("an unsigned write (unclaimed namespace) gets no author: it is labelled current-claim", async () => {
    const host = `nobody.${ROOT_NAMESPACE}`;
    const write = await post(origin, "/", { expression: "notes.anon", value: "x" }, { "x-forwarded-host": host });
    expect(write.status).toBe(200);
    const block = (await blocks(origin, host)).find((b) => b.path === "notes.anon");
    expect(block?.attribution).toBe("current-claim");
    expect(block?.signedBy).toBeUndefined();
    const res = await explain(origin, host, "notes.anon");
    expect(res.json.authorship.attribution).toBe("current-claim");
  });

  it("/api/v1/commit: one signature covers every event; each memory keeps it with its event index", async () => {
    const ana = await claim(origin, "ana", "ana-secret");
    const events = [
      { namespace: ROOT_NAMESPACE, path: "groups.book-club.owner", data: ana.identityHash },
      { namespace: ROOT_NAMESPACE, path: "groups.book-club.name", data: "Book Club" },
    ];
    const signedFields = { events, identityHash: ana.identityHash, namespace: ana.namespace, expectedHeadHash: await head(origin, ana.namespace) };
    const res = await post(origin, "/api/v1/commit", { ...signedFields, signature: await ana.sign(normalizeProofMessage(signedFields)) });
    expect(res.status).toBe(201);

    const rows = (await blocks(origin, ROOT_NAMESPACE)).filter((b) => String(b.path).startsWith("groups.book-club."));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.attribution).toBe("signed");
      expect(row.signedBy).toMatchObject({ identityHash: ana.identityHash, route: "commit", verified: true });
    }
  });
});
