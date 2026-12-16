/**
 * kernel/self.ts: one root rule, resolved once and frozen, never written back to process.env, and the one set of
 * names kernel/manager.ts treats as this installation's own.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMonadRuntimeConfig } from "../src/bootstrap.js";
import { computeSelf, freezeSelf, resolveSelf, resetSelfForTests } from "../src/kernel/self.js";
import { getRootNamespace, isRecognizedOwnRootConstant, namespaceToKernelPrefix } from "../src/kernel/manager.js";

const KEYS = ["ME_NAMESPACE", "MONAD_ROOTSPACE", "MONAD_LOCAL_ALIAS_ROOT", "MONAD_SELF_IDENTITY", "MONAD_SELF_HOSTNAME", "MONAD_MACHINE_HOSTNAME"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  resetSelfForTests();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("computeSelf: one precedence order", () => {
  it("nothing stated: the machine, localhost, with the hostname derived (bare name also as .local)", () => {
    const self = computeSelf({ env: {}, hostname: "netget" });
    expect(self.root).toBe("localhost");
    expect(self.source).toBe("machine");
    expect(self.derived).toEqual(["netget", "netget.local"]);
    expect(self.family).toEqual(["localhost", "netget", "netget.local"]);
  });

  it("a dotted hostname is derived as written; the hostname is never the root", () => {
    const self = computeSelf({ env: { MONAD_SELF_HOSTNAME: "suis-macbook-air.local" }, hostname: "Suis-MacBook-Air.local" });
    expect(self.root).toBe("localhost");
    expect(self.derived).toEqual(["suis-macbook-air.local"]);
  });

  it("stated namespace > ME_NAMESPACE > MONAD_ROOTSPACE > MONAD_LOCAL_ALIAS_ROOT > self identity", () => {
    const env = { ME_NAMESPACE: "b.me", MONAD_ROOTSPACE: "c.me", MONAD_LOCAL_ALIAS_ROOT: "d.me" };
    expect(computeSelf({ namespace: "a.me", selfIdentity: "e.me", env, hostname: "h" }).root).toBe("a.me");
    expect(computeSelf({ selfIdentity: "e.me", env, hostname: "h" }).root).toBe("b.me");
    expect(computeSelf({ selfIdentity: "e.me", env: { MONAD_ROOTSPACE: "c.me", MONAD_LOCAL_ALIAS_ROOT: "d.me" }, hostname: "h" }).root).toBe("c.me");
    expect(computeSelf({ selfIdentity: "e.me", env: { MONAD_LOCAL_ALIAS_ROOT: "d.me" }, hostname: "h" }).root).toBe("d.me");
    expect(computeSelf({ selfIdentity: "e.me", env: {}, hostname: "h" }).root).toBe("e.me");
  });

  it("a stated public root derives nothing; a loopback spelling is localhost", () => {
    expect(computeSelf({ namespace: "cleaker.me", env: {}, hostname: "netget" }).derived).toEqual([]);
    expect(computeSelf({ namespace: "127.0.0.1:8161", env: {}, hostname: "h" }).root).toBe("localhost");
    expect(computeSelf({ namespace: "LOCALHOST", env: {}, hostname: "h" }).root).toBe("localhost");
  });

  it("MONAD_SELF_IDENTITY written into the environment later is not an input", () => {
    expect(computeSelf({ env: { MONAD_SELF_IDENTITY: "box.local" }, hostname: "box" }).root).toBe("localhost");
  });
});

describe("resolveSelf: frozen at startup, no env write-back", () => {
  it("freezeSelf writes nothing to process.env and ignores later env changes", () => {
    for (const k of KEYS) delete process.env[k];
    const before = { ...process.env };
    const self = freezeSelf({ env: {}, hostname: "box" });
    expect(Object.isFrozen(self)).toBe(true);
    expect({ ...process.env }).toEqual(before);
    process.env.ME_NAMESPACE = "other.me";
    expect(resolveSelf().root).toBe("localhost");
    expect(getRootNamespace()).toBe("localhost");
  });

  it("namespaceToKernelPrefix and isRecognizedOwnRootConstant read the same family", () => {
    freezeSelf({ env: {}, hostname: "box" });
    for (const name of ["localhost", "box", "box.local"]) expect(isRecognizedOwnRootConstant(name)).toBe(true);
    // (cleaker parses a two-label "alice.box" as one constant, so the bare spelling is checked as a root only.)
    for (const name of ["localhost", "box.local"]) expect(namespaceToKernelPrefix("alice." + name)).toBe("users.alice");
    expect(namespaceToKernelPrefix("box.local")).toBe("");
    process.env.MONAD_SELF_IDENTITY = "stranger.local";
    expect(isRecognizedOwnRootConstant("stranger.local")).toBe(false);
    expect(namespaceToKernelPrefix("alice.stranger.local")).toBe("");
    expect(namespaceToKernelPrefix("alice.cleaker.me")).toBe("");
  });
});

describe("renamed hostname: the old name self.json recorded stays a legacy alias", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function boot(dir: string, hostname: string, extra: Record<string, unknown> = {}) {
    resetSelfForTests();
    return resolveMonadRuntimeConfig({
      cwd: dir,
      seed: "resolve-self-legacy-test-seed",
      stateDir: path.join(dir, "state"),
      claimDir: path.join(dir, "claims"),
      selfConfigPath: path.join(dir, "state", "self.json"),
      hostname,
      port: 59990,
      env: {},
      ...extra,
    } as never);
  }

  it("two boots after a rename: alice.old-mac.local still resolves to users.alice, and self.json keeps the alias", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monad-legacy-self-"));
    dirs.push(dir);
    const selfPath = path.join(dir, "state", "self.json");
    fs.mkdirSync(path.dirname(selfPath), { recursive: true });
    // An older monad, rooted at its hostname, recorded it as its identity.
    fs.writeFileSync(selfPath, JSON.stringify({ identity: "old-mac.local", hostname: "old-mac.local", endpoint: "http://old-mac.local:59990" }, null, 2));

    // First boot, on the renamed machine.
    const first = boot(dir, "new-mac.local");
    expect(first.localNamespaceRoot).toBe("localhost");
    expect(getRootNamespace()).toBe("localhost");
    expect(resolveSelf().legacy).toEqual(["old-mac.local"]);
    expect(resolveSelf().derived).toEqual(["new-mac.local"]);
    expect(namespaceToKernelPrefix("alice.old-mac.local")).toBe("users.alice");
    expect(isRecognizedOwnRootConstant("old-mac.local")).toBe(true);
    expect(namespaceToKernelPrefix("alice.new-mac.local")).toBe("users.alice");
    const afterFirst = JSON.parse(fs.readFileSync(selfPath, "utf8"));
    expect(afterFirst.identity).toBe("localhost");
    expect(afterFirst.aliases).toEqual(["old-mac.local"]);

    // Second boot, same renamed machine: the identity is localhost now, the alias is read back from disk.
    boot(dir, "new-mac.local");
    expect(resolveSelf().legacy).toEqual(["old-mac.local"]);
    expect(namespaceToKernelPrefix("alice.old-mac.local")).toBe("users.alice");
    expect(isRecognizedOwnRootConstant("old-mac.local")).toBe(true);
    expect(JSON.parse(fs.readFileSync(selfPath, "utf8")).aliases).toEqual(["old-mac.local"]);

    // A name nobody recorded is not kept: a request can never add one either (the family comes from disk and the
    // machine, frozen at boot).
    expect(namespaceToKernelPrefix("alice.stranger.local")).toBe("");
  });

  it("a public root takes no legacy alias from self.json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monad-legacy-self-"));
    dirs.push(dir);
    const selfPath = path.join(dir, "state", "self.json");
    fs.mkdirSync(path.dirname(selfPath), { recursive: true });
    fs.writeFileSync(selfPath, JSON.stringify({ identity: "old-mac.local" }, null, 2));
    const config = boot(dir, "new-mac.local", { namespace: "cleaker.me" });
    expect(config.localNamespaceRoot).toBe("cleaker.me");
    expect(resolveSelf().legacy).toEqual([]);
    expect(namespaceToKernelPrefix("alice.old-mac.local")).toBe("");
    expect(isRecognizedOwnRootConstant("old-mac.local")).toBe(false);
    expect(JSON.parse(fs.readFileSync(selfPath, "utf8")).identity).toBe("old-mac.local");
  });
});
