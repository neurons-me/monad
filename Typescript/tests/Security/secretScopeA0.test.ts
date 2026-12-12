/**
 * secretScopeA0.test.ts -- A0 on the wire: a secret scope ("_") is neither shown nor detectable without its key.
 *
 * Fallo 4: POST / and /api/v1/commit refuse operator "_" (400 SECRET_SCOPE_LOCAL_ONLY); nothing reaches the log.
 * Fallo 1: a public parent's tree carries no name from under a secret scope (HTTP and the resolver /nrp shares).
 * Fallo 2: a scope root, anything under it, a name beside it, and a genuinely absent path answer the same 404.
 * Fallo 3: the raw log (GET /, /blocks, /blockchain) carries no secret-scope row or "_" for a caller without the
 *          internal token; the internal caller still gets the whole log.
 * Scopes are found from localSecrets AND from the log's own "_" rows (a restart empties localSecrets).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, it } from "vitest";
import { createMonadApp } from "../../src/index";
import { getKernel, getKernelMemoryLog, resetKernelStateForTests } from "../../src/kernel/manager";
import { resolveNamespacePathValue } from "../../src/http/pathResolver";
import { collectSecretScopePrefixes, withoutSecretScopeRows } from "../../src/claim/memoryStore";

const ROOT = "a0scope.test";
const TOKEN = "a0-scope-test-token";
let dir: string;
let server: Server;
let base: string;

const headers = (internal = false): Record<string, string> => ({ accept: "application/json", "content-type": "application/json", "x-forwarded-host": ROOT, ...(internal ? { "x-monad-internal-token": TOKEN } : {}) });
const get = async (p: string, internal = false) => {
  const res = await fetch(base + p, { headers: headers(internal) });
  const text = await res.text();
  const h: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (!["date", "content-length", "etag"].includes(k)) h[k] = v; });
  return { status: res.status, text, headers: h };
};
const post = async (p: string, body: unknown) => {
  const res = await fetch(base + p, { method: "POST", headers: headers(), body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as any };
};
const SECRET_WORDS = ["hidden", "secretLeaf", "deeper", "innerLeaf", "top-secret-value", "inner-secret", "scope-key"];
/** The object a read answered for a branch: wherever the envelope nests it, the one that holds publicNote. */
const branchOf = (node: any): any => {
  if (!node || typeof node !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(node, "publicNote")) return node;
  for (const v of Object.values(node)) { const f = branchOf(v); if (f) return f; }
  return undefined;
};
const leaks = (text: string) => SECRET_WORDS.filter((w) => text.includes(w));

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "monad-a0-scope-"));
  resetKernelStateForTests();
  process.env.MONAD_INTERNAL_TOKEN = TOKEN;
  const app = await createMonadApp({ cwd: dir, seed: "a0-scope-test-seed", namespace: ROOT, stateDir: path.join(dir, "me-state"), claimDir: path.join(dir, "claims"), selfConfigPath: path.join(dir, "self.json") });
  process.env.MONAD_INTERNAL_TOKEN = TOKEN;
  server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const k = getKernel() as any;
  k.vault.publicNote("hello");
  k.vault.hidden["_"]("scope-key");
  k.vault.hidden.secretLeaf("top-secret-value");
  k.vault.hidden.deeper.innerLeaf("inner-secret");
});

afterAll(async () => {
  await new Promise((r) => server.close(() => r(null)));
  resetKernelStateForTests();
  delete process.env.MONAD_INTERNAL_TOKEN;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Fallo 4 -- operator '_' is refused on the write surfaces", () => {
  it("POST / with operator '_' is a 400 SECRET_SCOPE_LOCAL_ONLY and writes nothing", async () => {
    const before = getKernelMemoryLog().length;
    const r = await post("/", { expression: "vault.other", value: "plain-key", operator: "_" });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "SECRET_SCOPE_LOCAL_ONLY");
    const nested = await post("/", { payload: { path: "vault.other", value: "plain-key", operator: " _ " } });
    assert.equal(nested.status, 400);
    assert.equal(getKernelMemoryLog().length, before);
    assert.ok(!JSON.stringify(getKernelMemoryLog()).includes("plain-key"));
  });

  it("/api/v1/commit with an operator '_' event is a 400 before any proof check", async () => {
    const before = getKernelMemoryLog().length;
    const r = await post("/api/v1/commit", { events: [{ namespace: ROOT, path: "vault.other", operator: "_", data: "plain-key" }] });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "SECRET_SCOPE_LOCAL_ONLY");
    assert.equal(getKernelMemoryLog().length, before);
  });
});

describe("Fallo 1 -- a public parent's tree carries nothing from a secret scope", () => {
  it("GET /vault answers only the public child", async () => {
    const r = await get("/vault");
    assert.equal(r.status, 200);
    const body = JSON.parse(r.text);
    assert.equal(body.disclosure, "public");
    assert.deepEqual(branchOf(body), { publicNote: "hello" });
    assert.deepEqual(leaks(r.text), []);
  });

  it("the resolver /nrp shares answers not_found for every secret path", async () => {
    for (const p of ["vault.hidden", "vault.hidden.secretLeaf", "vault.hidden.deeper", "vault.hidden.nope"]) {
      const res = await resolveNamespacePathValue(ROOT, p);
      assert.equal(res._classification, "not_found", p);
    }
    const parent = await resolveNamespacePathValue(ROOT, "vault");
    assert.deepEqual(parent.value, { publicNote: "hello" });
  });
});

describe("Fallo 2 -- secret and absent are one answer", () => {
  const SECRET = ["/vault.hidden", "/vault.hidden.secretLeaf", "/vault.hidden.deeper.innerLeaf", "/vault.hidden.nope"];
  it("every secret path answers what an absent path answers (status, headers, body but the echoed path)", async () => {
    const absent = await get("/vault.doesNotExist");
    assert.equal(absent.status, 404);
    const norm = (text: string, p: string) => text.split(p.slice(1)).join("<PATH>");
    for (const p of SECRET) {
      const r = await get(p);
      assert.equal(r.status, 404, p);
      assert.deepEqual(r.headers, absent.headers, p);
      assert.equal(norm(r.text, p), norm(absent.text, "/vault.doesNotExist"), p);
      assert.ok(!r.text.includes("closed"), p);
    }
  });

  it("a scope known only from the log's '_' row (localSecrets emptied, as after a restart) stays hidden", async () => {
    const k = getKernel() as any;
    const saved = { ...(k.localSecrets ?? {}) };
    for (const key of Object.keys(k.localSecrets ?? {})) delete k.localSecrets[key];
    try {
      assert.ok(collectSecretScopePrefixes().has("vault.hidden"));
      assert.equal((await get("/vault.hidden.secretLeaf")).status, 404);
      const parent = await get("/vault");
      assert.deepEqual(branchOf(JSON.parse(parent.text)), { publicNote: "hello" });
    } finally {
      Object.assign(k.localSecrets ?? {}, saved);
    }
  });
});

describe("Fallo 3 -- the raw log without the internal token", () => {
  for (const p of ["/", "/blocks", "/blockchain"]) {
    it(p + " carries no secret-scope row or '_' anonymously; the internal caller gets the whole log", async () => {
      const anon = await get(p);
      assert.equal(anon.status, 200);
      assert.deepEqual(leaks(anon.text), []);
      assert.ok(!/"operator":"_"/.test(anon.text));
      assert.ok(anon.text.includes("publicNote"));
      const internal = await get(p, true);
      assert.ok(internal.text.includes("vault.hidden"));
    });
  }

  it("withoutSecretScopeRows drops the declaration row and everything under a scope, for any namespace", () => {
    const rows = [
      { namespace: ROOT, path: "vault.publicNote", operator: null },
      { namespace: ROOT, path: "vault.hidden", operator: "_" },
      { namespace: ROOT, path: "vault.hidden.secretLeaf", operator: null },
      { namespace: ROOT, path: "vault.hiddenNot", operator: null },
    ];
    assert.deepEqual(withoutSecretScopeRows(rows, new Set(["vault.hidden"])).map((r) => r.path), ["vault.publicNote", "vault.hiddenNot"]);
  });
});
