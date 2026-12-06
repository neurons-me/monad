/**
 * bridgeP0.test.ts -- Architecture.md §4 C1, H5, H6, M2 and the listen address, as negative tests (§7 P0.1, P0.4).
 *
 * C1: GET /resolve?target=me://<ns>/\<host:port>/<path> (and the same through any GET /?…&target=…) made the monad
 * fetch any host and return the body: `new URL("/" + path, origin)` lets `/\host` replace the origin. Proven on a
 * disposable monad on 2026-11-30 with a loopback "internal" service. Now the forward keeps the candidate's origin.
 * H5: a non-JSON upstream body was served with res.send(text), i.e. as HTML from the door's origin. Now always JSON.
 * H6: decodeURIComponent(target) ran outside the handler's try. Now a malformed target is a 400.
 * Also: no redirects followed, a timeout, a size cap, and no self-forward to the monad's own control/bulk routes.
 * M2: POST /inspect and GET /api/v1/sync answer only the monad's internal callers.
 * Listen: the HTTP server binds 127.0.0.1 unless MONAD_LISTEN_HOST says otherwise.
 *
 * Outbound fetches are restricted to loopback inside this process; the self endpoint is this test's own server.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, it } from "vitest";
import { createMonadApp } from "../../src/index";
import { resetKernelStateForTests } from "../../src/kernel/manager";
import { writeMonadIndexEntry } from "../../src/kernel/monadIndex";
import { buildForwardUrl, BridgeForwardError } from "../../src/handlers/bridgeForward";
import { DEFAULT_LISTEN_HOST, resolveListenHost } from "../../src/bootstrap";
import { INTERNAL_TOKEN_HEADER } from "../../src/http/internalToken";

const ROOT = "bridge-p0.test";
const UP = "upstream.bridge-p0.test";
const SECRET = "INTERNAL-ONLY-7f3a";
let dir: string;
let server: http.Server;
let upstream: http.Server;
let base: string;
let upPort: number;
const hits: string[] = [];
const realFetch = globalThis.fetch;

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(() => r(null)));
  return port;
}

async function get(p: string, headers: Record<string, string> = {}) {
  const res = await realFetch(base + p, { headers: { accept: "application/json", "x-forwarded-host": ROOT, ...headers } });
  return { status: res.status, type: String(res.headers.get("content-type") || ""), text: await res.text() };
}
const enc = (s: string) => encodeURIComponent(s);
const viaResolve = (t: string) => get(`/resolve?target=${enc(t)}`);
const viaRoot = (t: string) => get(`/?a=1&target=${enc(t)}`);

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "monad-bridge-p0-"));
  resetKernelStateForTests();
  delete process.env.MONAD_SYNTHESIS_ENABLED;
  process.env.MONAD_BRIDGE_TIMEOUT_MS = "400";
  process.env.MONAD_BRIDGE_MAX_BYTES = "1000";

  upstream = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const u = String(req.url || "");
    if (u.startsWith("/html")) { res.setHeader("content-type", "text/html"); return res.end("<script>alert(1)</script>"); }
    if (u.startsWith("/redirect")) { res.statusCode = 302; res.setHeader("location", `http://127.0.0.1:${upPort}/secret`); return res.end(); }
    if (u.startsWith("/slow")) return; // never answers
    if (u.startsWith("/big")) { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ v: "x".repeat(5000) })); }
    if (u.startsWith("/ok")) { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ ok: true, value: "fine" })); }
    res.setHeader("content-type", "text/plain"); res.end(SECRET);
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  upPort = (upstream.address() as AddressInfo).port;

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(url)) throw new Error("test: non-loopback fetch blocked: " + url);
    return realFetch(input, init);
  }) as typeof fetch;

  const port = await freePort();
  const app = await createMonadApp({ cwd: dir, port, seed: "bridge-p0-test-seed", namespace: ROOT, stateDir: path.join(dir, "me-state"), claimDir: path.join(dir, "claims"), selfConfigPath: path.join(dir, "self.json") });
  server = await new Promise((r) => { const s = app.listen(port, "127.0.0.1", () => r(s)); });
  base = `http://127.0.0.1:${port}`;

  // A sibling monad this monad wrote itself (no `status`): loopback is allowed for it, so the outbound rules are
  // what is under test here, not the destination policy.
  const now = Date.now();
  writeMonadIndexEntry({ monad_id: "upstream-sibling", namespace: UP, endpoint: `http://127.0.0.1:${upPort}`, claimed_namespaces: [UP], first_seen: now, last_seen: now } as any);
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  delete process.env.MONAD_BRIDGE_TIMEOUT_MS;
  delete process.env.MONAD_BRIDGE_MAX_BYTES;
  await new Promise((r) => server.close(() => r(null)));
  upstream.closeAllConnections?.();
  await new Promise((r) => upstream.close(() => r(null)));
  resetKernelStateForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("buildForwardUrl keeps the candidate's origin", () => {
  const origin = "http://localhost:8161";
  const refused = (p: string) => {
    try {
      buildForwardUrl(origin, p, {});
    } catch (e) {
      assert.ok(e instanceof BridgeForwardError, String(e));
      return (e as BridgeForwardError).code;
    }
    return null;
  };
  it("every C1 shape either stays on the origin or is refused", () => {
    const shapes = [
      "\\evil.example/x", "\\\\evil.example/x", "/\\evil.example/x", "//evil.example/x", "///evil.example/x",
      "\tevil.example/x", "x\n/evil", "user@evil.example/x", "evil.example@127.0.0.1/x", "[::1]:22/x",
      "2130706433/x", "0x7f000001/x", "x?@evil.example/", "x#@evil.example/", "http://evil.example/x",
      "%2F%2Fevil.example/x", "%5Cevil.example/x", "monad[x]/\\evil.example/x",
    ];
    for (const p of shapes) {
      const code = refused(p);
      if (code) continue;
      const url = buildForwardUrl(origin, p, {});
      assert.equal(url.origin, origin, `${JSON.stringify(p)} -> ${url.href}`);
    }
  });
  it("refuses control characters, backslash, ? and #", () => {
    for (const p of ["a\\b", "a\tb", "a\nb", "a\u0000b", "a?b", "a#b"]) assert.equal(refused(p), "FORWARD_PATH_INVALID", p);
  });
  it("refuses the monad's own control and bulk routes, after normalisation and decoding", () => {
    for (const p of [
      "__monads", "__monads/netget/logs", "x/../__monads/netget/logs", "%2e%2e/__monads", "%5F%5Fmonads",
      ".mesh/resolve", "resolve", "inspect", "INSPECT", "api/v1/sync", "api%2Fv1/sync", "claims/open", "me/x",
      "__provider/resolve", "__surface", "url/read", "blocks", "blockchain",
    ]) assert.equal(refused(p), "FORWARD_PATH_RESERVED", p);
  });
  it("forwards a semantic path and the caller's query, minus target and monad", () => {
    const url = buildForwardUrl(origin, "profile/displayName", { a: "1", target: "x", monad: "y", b: ["2", "3"] });
    assert.equal(url.href, "http://localhost:8161/profile/displayName?a=1&b=2&b=3");
    assert.equal(buildForwardUrl(origin, "@jabellae/profile", {}).pathname, "/@jabellae/profile");
  });
  it("refuses a non-http or credentialed origin", () => {
    assert.throws(() => buildForwardUrl("file:///etc", "x", {}), /FORWARD_ORIGIN_INVALID/);
    assert.throws(() => buildForwardUrl("http://u:p@localhost:1", "x", {}), /FORWARD_ORIGIN_INVALID/);
  });
});

describe("C1 through the running monad: the §4 probe and its variants reach nothing", () => {
  it("the original probe and every variant, via /resolve and via ?target= on /", async () => {
    const variants = [
      `\\127.0.0.1:${upPort}/x`, `\\\\127.0.0.1:${upPort}/x`, `/\\127.0.0.1:${upPort}/x`, `//127.0.0.1:${upPort}/x`,
      `\t127.0.0.1:${upPort}/x`, `user@127.0.0.1:${upPort}/x`, `monad[x]/\\127.0.0.1:${upPort}/x`,
      `x?@127.0.0.1:${upPort}/`, `%5C127.0.0.1:${upPort}/x`,
    ];
    for (const v of variants) {
      for (const send of [viaResolve, viaRoot]) {
        const before = hits.length;
        const r = await send(`me://probe.test/${v}`);
        assert.equal(hits.length, before, `upstream reached for ${JSON.stringify(v)}`);
        assert.ok(!r.text.includes(SECRET), `secret returned for ${JSON.stringify(v)}`);
        assert.match(r.type, /application\/json/, `${JSON.stringify(v)} answered ${r.type}`);
      }
    }
  });
  it("no self-forward to the monad's own internals", async () => {
    for (const p of ["__monads", "x/../__monads", "api/v1/sync", "inspect", ".mesh/resolve"]) {
      const r = await viaResolve(`me://${ROOT}:read/${p}`);
      assert.equal(r.status, 400, `${p}: ${r.status} ${r.text}`);
      assert.equal(JSON.parse(r.text).error, "FORWARD_PATH_RESERVED", p);
    }
  });
});

describe("H6: a malformed target is a 400, and the process keeps serving", () => {
  it("malformed %, and target given as an array or object", async () => {
    for (const q of ["/resolve?target=%E0%A4%A", "/resolve?target=%", "/?target=%E0%A4%A"]) {
      const r = await get(q);
      assert.equal(r.status, 400, `${q}: ${r.status} ${r.text}`);
      assert.equal(JSON.parse(r.text).error, "TARGET_MALFORMED");
    }
    for (const q of ["/resolve?target[]=me://x/y", "/resolve?target[a]=me://x/y", "/resolve?target=me://a/b&target=me://c/d", "/?target[]=me://x/y"]) {
      const r = await get(q);
      assert.equal(r.status, 400, `${q}: ${r.status} ${r.text}`);
    }
    assert.equal((await get("/resolve?target=" + enc(`me://${UP}:read/ok`))).status, 200);
  });
});

describe("outbound rules on a real forward", () => {
  it("H5: an HTML upstream comes back as a JSON string, never as HTML", async () => {
    const r = await viaResolve(`me://${UP}:read/html`);
    assert.match(r.type, /application\/json/);
    const body = JSON.parse(r.text);
    assert.equal(body.error, "UPSTREAM_NOT_JSON");
    assert.equal(body.upstream.body, "<script>alert(1)</script>");
  });
  it("a redirect is reported, not followed", async () => {
    const before = hits.length;
    const r = await viaResolve(`me://${UP}:read/redirect`);
    assert.equal(r.status, 502);
    assert.equal(JSON.parse(r.text).error, "UPSTREAM_REDIRECT_NOT_FOLLOWED");
    assert.deepEqual(hits.slice(before), ["GET /redirect"]);
  });
  it("a slow upstream times out", async () => {
    const t = Date.now();
    const r = await viaResolve(`me://${UP}:read/slow`);
    assert.equal(r.status, 502, r.text);
    assert.equal(JSON.parse(r.text).error, "FORWARD_TIMEOUT");
    assert.ok(Date.now() - t < 3000);
  });
  it("an oversized body is refused", async () => {
    const r = await viaResolve(`me://${UP}:read/big`);
    assert.equal(r.status, 502, r.text);
    assert.equal(JSON.parse(r.text).error, "FORWARD_BODY_TOO_LARGE");
  });
  it("a normal JSON read still works", async () => {
    const r = await viaResolve(`me://${UP}:read/ok`);
    assert.equal(r.status, 200, r.text);
    assert.equal(JSON.parse(r.text).value, "fine");
  });
});

describe("M2: bulk reads answer only internal callers", () => {
  it("POST /inspect and GET /api/v1/sync", async () => {
    const token = String(process.env.MONAD_INTERNAL_TOKEN || "");
    assert.ok(token, "the monad set its internal token");
    const inspect = (headers: Record<string, string>) => realFetch(base + "/inspect", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-host": ROOT, ...headers }, body: "{}" });
    assert.equal((await inspect({})).status, 403);
    assert.equal((await inspect({ [INTERNAL_TOKEN_HEADER]: "wrong" })).status, 403);
    assert.equal((await inspect({ [INTERNAL_TOKEN_HEADER]: token })).status, 200);
    assert.equal((await get(`/api/v1/sync?namespace=${ROOT}`)).status, 403);
    assert.equal((await get(`/api/v1/sync?namespace=${ROOT}&limit=99999999`, { [INTERNAL_TOKEN_HEADER]: token })).status, 200);
  });
});

describe("listen address", () => {
  it("defaults to loopback; accepts only an IP or localhost", () => {
    assert.equal(DEFAULT_LISTEN_HOST, "127.0.0.1");
    assert.equal(resolveListenHost(undefined), "127.0.0.1");
    assert.equal(resolveListenHost(""), "127.0.0.1");
    assert.equal(resolveListenHost("0.0.0.0"), "0.0.0.0");
    assert.equal(resolveListenHost("[::1]"), "::1");
    assert.equal(resolveListenHost("localhost"), "localhost");
    assert.throws(() => resolveListenHost("evil.example"), /MONAD_LISTEN_HOST/);
  });
  it("startMonad binds the configured host (source contract)", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../src/index.ts"), "utf8");
    assert.match(src, /app\.listen\(Number\(config\.port\), config\.listenHost,/);
  });
});
