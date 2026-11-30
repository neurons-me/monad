// urlReaderMount.test.ts -- the monad mounts this.url's local reader (it does not implement one), only when asked
// (MONAD_URL_READER=1), and before cors(); the old open proxy /__fetch is gone.
// Disposable monads in temp dirs, in this process; no request leaves the machine (every target is refused first).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createMonadApp } from "../src/index";

async function startMonad(env: Record<string, string | undefined>) {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "monad-url-reader-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "monad-url-reader-cwd-"));
  try {
    const app = await createMonadApp({
      cwd,
      seed: "test-seed-url-reader",
      namespace: "reader.test",
      stateDir: path.join(root, "me-state"),
      claimDir: path.join(root, "claims"),
      selfConfigPath: path.join(root, "self.json"),
    });
    const server: Server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    return { server, port: (server.address() as AddressInfo).port, dirs: [root, cwd] };
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

function ask(port: number, method: string, urlPath: string, headers: Record<string, string>) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
      let text = ""; res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, text }));
    });
    req.on("error", reject); req.end();
  });
}
const json = (t: string) => { try { return JSON.parse(t); } catch { return null; } };
const read = (u: string) => `/url/read?url=${encodeURIComponent(u)}`;

describe("this.url's reader in the monad", () => {
  let off: Awaited<ReturnType<typeof startMonad>>;
  let on: Awaited<ReturnType<typeof startMonad>>;

  beforeAll(async () => {
    off = await startMonad({ MONAD_URL_READER: undefined });
    on = await startMonad({ MONAD_URL_READER: "1", MONAD_URL_READER_ORIGINS: "http://localhost:5176" });
  });
  afterAll(async () => {
    for (const m of [off, on]) { await new Promise((r) => m.server.close(r)); for (const d of m.dirs) fs.rmSync(d, { recursive: true, force: true }); }
  });

  it("off by default: /url/read is not the reader, and the old /__fetch proxy no longer reads anything", async () => {
    const r = await ask(off.port, "GET", read("http://169.254.169.254/"), { host: "localhost", "x-this-url-reader": "1" });
    expect(json(r.text)?.code).not.toBe("DESTINATION_BLOCKED");
    const f = await ask(off.port, "GET", `/__fetch?url=${encodeURIComponent("http://127.0.0.1:1/")}`, { host: "localhost" });
    const body = json(f.text);
    expect(body?.value?.body).toBeUndefined();
    expect(body?.error).not.toBe("FETCH_UPSTREAM_FAILED");
  });

  it("on: what must never be read is refused, the private network too", async () => {
    const h = { host: "localhost", "x-this-url-reader": "1" };
    const meta = await ask(on.port, "GET", read("http://169.254.169.254/latest/meta-data/"), h);
    expect([meta.status, json(meta.text)?.code]).toEqual([403, "DESTINATION_BLOCKED"]);
    const self = await ask(on.port, "GET", read(`http://127.0.0.1:${on.port}/`), h);
    expect([self.status, json(self.text)?.code]).toEqual([403, "DESTINATION_BLOCKED"]);
    const lan = await ask(on.port, "GET", read("http://10.0.0.1/admin"), h);
    expect([lan.status, json(lan.text)?.code]).toEqual([403, "DESTINATION_PRIVATE"]);
  });

  it("on: only this machine's own interface may ask", async () => {
    const u = read("http://169.254.169.254/");
    expect(json((await ask(on.port, "GET", u, { host: "localhost" })).text)?.code).toBe("HEADER");
    expect(json((await ask(on.port, "GET", u, { host: "cleaker.me", "x-this-url-reader": "1" })).text)?.code).toBe("HOST");
    expect(json((await ask(on.port, "GET", u, { host: "localhost", "x-this-url-reader": "1", origin: "https://evil.example" })).text)?.code).toBe("ORIGIN");
    expect(json((await ask(on.port, "GET", u, { host: "localhost", "x-this-url-reader": "1", "sec-fetch-site": "cross-site" })).text)?.code).toBe("ORIGIN");
    // a listed origin passes the door (and then meets the address check)
    expect(json((await ask(on.port, "GET", u, { host: "localhost", "x-this-url-reader": "1", origin: "http://localhost:5176", "sec-fetch-site": "same-site" })).text)?.code).toBe("DESTINATION_BLOCKED");
  });

  it("mounted before cors(): its preflight is never approved, while the rest of the monad keeps its CORS", async () => {
    const pre = await ask(on.port, "OPTIONS", read("https://example.org/"), {
      host: "localhost", origin: "https://evil.example", "access-control-request-method": "GET", "access-control-request-headers": "x-this-url-reader",
    });
    expect(pre.status).toBe(405);
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
    expect(pre.headers["access-control-allow-headers"]).toBeUndefined();
    const elsewhere = await ask(on.port, "OPTIONS", "/__surface", { host: "localhost", origin: "https://evil.example", "access-control-request-method": "GET" });
    expect(elsewhere.headers["access-control-allow-origin"]).toBe("*");
  });
});
