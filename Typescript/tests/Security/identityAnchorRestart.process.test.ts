/**
 * identityAnchorRestart.process.test.ts -- the identity anchor lives in the monad's persisted kernel state, not in the
 * claim files (a projection that can go missing). Real child processes, real restart:
 *   A. the owner claims; its claim FILE is removed; the monad restarts; an impostor claim declaring the owner's
 *      identityHash is still refused, and the owner can still link a second namespace (link checked against the
 *      kernel's claim record).
 *   B. an old state: the owner's claim sits in the kernel with no identity index and no claim file (as written before
 *      the index existed); after a restart the impostor is refused, the anchor derived from the kernel's own log.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createPublicKey } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeProofMessage } from "this.me";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monadRoot = path.resolve(__dirname, "../..");
const fixture = path.join(__dirname, "fixtures", "claimMonad.ts");
const ROOT = "cleaker.me";
const TIMEOUT = 60_000;

type Proc = { child: ChildProcessWithoutNullStreams; stdout: string; stderr: string; origin: string };
let dir: string | null = null;
let procs: Proc[] = [];

afterEach(async () => {
  for (const p of procs) if (p.child.exitCode === null) p.child.kill("SIGKILL");
  for (const p of procs) await waitExit(p).catch(() => undefined);
  procs = [];
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function waitExit(p: Proc): Promise<void> {
  if (p.child.exitCode !== null || p.child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no exit\n${p.stderr}`)), 15_000);
    p.child.once("exit", () => { clearTimeout(t); resolve(); });
  });
}

async function start(plant?: unknown): Promise<Proc> {
  const child = spawn(process.execPath, ["--import", "tsx", fixture], {
    cwd: monadRoot,
    env: {
      ...process.env, SEED: "identity-anchor-restart-seed", ME_STATE_DIR: path.join(dir!, "me-state"),
      MONAD_CLAIM_DIR: path.join(dir!, "claims"), FIXTURE_ROOT: ROOT, FIXTURE_DIR: dir!,
      ...(plant ? { FIXTURE_PLANT: JSON.stringify(plant) } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const p: Proc = { child, stdout: "", stderr: "", origin: "" };
  procs.push(p);
  child.stdout.on("data", (c) => (p.stdout += c));
  child.stderr.on("data", (c) => (p.stderr += c));
  const begun = Date.now();
  while (!/READY (\d+)/.test(p.stdout)) {
    if (child.exitCode !== null) throw new Error(`fixture exited\n${p.stderr}`);
    if (Date.now() - begun > 30_000) throw new Error(`fixture not ready\n${p.stderr}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  p.origin = `http://127.0.0.1:${p.stdout.match(/READY (\d+)/)![1]}`;
  return p;
}

async function stop(p: Proc) {
  p.child.kill("SIGTERM");
  await waitExit(p);
}

const hex = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("hex");
async function freshKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  const sign = async (m: string) => Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(m))).toString("base64url");
  return { publicKeyRaw, sign };
}
type Key = Awaited<ReturnType<typeof freshKey>>;
const pemOf = (raw: string) => createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(raw, "base64url")]), format: "der", type: "spki" }).export({ type: "spki", format: "pem" }).toString();

async function claim(p: Proc, handle: string, identityHash: string, key: Key, link?: { from: string; signer: Key }) {
  const namespace = `${handle}.${ROOT}`;
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: handle, namespace, rootNamespace: ROOT, challenge: null, timestamp });
  const body: Record<string, unknown> = { operation: "claim", namespace, identityHash, proof: { message, signature: await key.sign(message), publicKey: key.publicKeyRaw, timestamp } };
  if (link) {
    const signature = await link.signer.sign(normalizeProofMessage({ op: "identity-link", identityHash, fromNamespace: link.from, toNamespace: namespace, toPublicKey: key.publicKeyRaw, timestamp }));
    body.link = { fromNamespace: link.from, timestamp, signature };
  }
  const res = await fetch(`${p.origin}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any, namespace };
}

describe("identity anchor survives a missing claim file and a restart", () => {
  it("A: claim file removed, monad restarted -> impostor still refused, owner can still link", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "monad-anchor-restart-"));
    const identityHash = hex(32);
    const ownerKey = await freshKey();
    let p = await start();
    const c = await claim(p, "owner", identityHash, ownerKey);
    expect(c.status).toBe(201);
    await stop(p);

    const claimFiles = fs.readdirSync(path.join(dir, "claims")).filter((f) => f.startsWith("owner"));
    expect(claimFiles.length).toBeGreaterThan(0);
    for (const f of claimFiles) fs.rmSync(path.join(dir, "claims", f));

    p = await start();
    const imp = await claim(p, "impostor", identityHash, await freshKey());
    expect(imp.status).toBe(409);
    expect(imp.json?.error).toBe("IDENTITY_TAKEN");
    const linked = await claim(p, "owner-two", identityHash, await freshKey(), { from: c.namespace, signer: ownerKey });
    expect(linked.status).toBe(201);
    // the linked namespace does not become a second anchor: a link signed from it is refused
    const third = await claim(p, "owner-three", identityHash, await freshKey(), { from: linked.namespace, signer: ownerKey });
    expect(third.json?.error).toBe("IDENTITY_TAKEN");
    await stop(p);
  }, TIMEOUT);

  it("B: old state (claim in the kernel, no index, no file) -> after restart the impostor is refused", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "monad-anchor-legacy-"));
    const identityHash = hex(32);
    const ownerKey = await freshKey();
    const now = Date.now() - 60_000;
    let p = await start({ namespace: `legacy.${ROOT}`, identityHash, publicKey: pemOf(ownerKey.publicKeyRaw), createdAt: now, updatedAt: now });
    await stop(p);
    expect(fs.existsSync(path.join(dir, "claims")) ? fs.readdirSync(path.join(dir, "claims")).filter((f) => f.startsWith("legacy")) : []).toEqual([]);

    p = await start();
    const imp = await claim(p, "impostor", identityHash, await freshKey());
    expect(imp.status).toBe(409);
    expect(imp.json?.error).toBe("IDENTITY_TAKEN");
    const linked = await claim(p, "legacy-two", identityHash, await freshKey(), { from: `legacy.${ROOT}`, signer: ownerKey });
    expect(linked.status).toBe(201);
    await stop(p);
  }, TIMEOUT);
});
