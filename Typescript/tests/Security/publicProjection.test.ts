/**
 * publicProjection.test.ts -- a public read is answered from the kernel's own public view (this.me projectPublic),
 * not rebuilt from the log's rows.
 *
 * - A legacy "=" row the kernel holds as historical (no longer available) is not answered as 200 public with its old
 *   value (the rows said 11; the kernel says nothing).
 * - A claimed handle's directory entry at users.<handle> is a plain value ({ namespace }), not a .me pointer: the
 *   kernel would follow a pointer as a local dot-path and every read of that handle's own namespace answered nothing.
 * - The root's users branch answers each handle's entry only, never the handle's own tree.
 * - Requires this.me >= 5.1.0 (projectPublic); with an older kernel the monad refuses to start (declaredSpaces.test.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, it } from "vitest";
import { createMonadApp } from "../../src/index";
import { getKernel, resetKernelStateForTests } from "../../src/kernel/manager";
import { appendSemanticMemory } from "../../src/claim/memoryStore";

const ROOT = "projection.test";
const HANDLE = "ana";
const HANDLE_NS = `${HANDLE}.${ROOT}`;
let dir: string;
let server: Server;
let base: string;

const get = async (p: string, host = ROOT) => {
  const res = await fetch(base + p, { headers: { accept: "application/json", "x-forwarded-host": host } });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
};

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "monad-public-projection-"));
  resetKernelStateForTests();
  const app = await createMonadApp({ cwd: dir, seed: "public-projection-test-seed", namespace: ROOT, stateDir: path.join(dir, "me-state"), claimDir: path.join(dir, "claims"), selfConfigPath: path.join(dir, "self.json") });
  server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

  const k = getKernel() as any;
  // A pre-5.0 "=" row: the value was stored, the declaration was not. The kernel keeps it as historical.
  k.replayMemories([{ path: "legacy.old", operator: "=", expression: 11, value: 11, timestamp: 1, seq: 0, prevHash: "", hash: "legacy-value" }]);
  k.legacy.shown("visible");

  appendSemanticMemory({ namespace: ROOT, path: `users.${HANDLE}`, operator: null, data: { namespace: HANDLE_NS } });
  appendSemanticMemory({ namespace: HANDLE_NS, path: "profile.name", operator: null, data: "Ana" });
});

afterAll(async () => {
  await new Promise((r) => server.close(() => r(null)));
  resetKernelStateForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("public reads come from the kernel's public view", () => {
  it("a historical legacy value is not answered as public", async () => {
    const old = await get("/legacy/old");
    assert.equal(old.status, 404, `legacy.old answered ${old.status} ${old.text}`);
    const parent = await get("/legacy");
    assert.equal(parent.status, 200);
    assert.ok(!parent.text.includes("11") || !/"old"/.test(parent.text), `legacy parent carries old: ${parent.text}`);
    assert.ok(parent.text.includes("visible"));
  });

  it("a claimed handle's own namespace is readable through its directory entry", async () => {
    const name = await get("/profile/name", HANDLE_NS);
    assert.equal(name.status, 200, `profile.name answered ${name.status} ${name.text}`);
    assert.ok(name.text.includes("Ana"));
    const entry = (getKernel() as any).index?.[`users.${HANDLE}`];
    assert.deepEqual(entry, { namespace: HANDLE_NS }, "the directory entry is a plain value, not a pointer");
  });

  it("the root's users branch lists each handle's entry, not the handle's tree", async () => {
    const users = await get("/users");
    assert.equal(users.status, 200, `users answered ${users.status} ${users.text}`);
    assert.ok(users.text.includes(HANDLE_NS));
    assert.ok(!users.text.includes("Ana"), `root users carries the handle's tree: ${users.text}`);
    // GET /users/<handle> is the users route (Blockchain/users.ts), not a path read; it must not carry the tree either.
    const one = await get(`/users/${HANDLE}`);
    assert.equal(one.status, 200);
    assert.ok(!one.text.includes("Ana"), `users.${HANDLE}: ${one.text}`);
  });
});
