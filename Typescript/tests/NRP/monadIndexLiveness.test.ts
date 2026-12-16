/**
 * monadIndexLiveness.test.ts -- liveness is not memory (src/kernel/monadIndex.ts).
 *
 * The kernel is append-only. Before this fix every heartbeat (every 30 s) and every repeated announce wrote the
 * whole index entry again only to move `last_seen`: on the VM, 2,880 copies a day of the same entry, 121 MB in a
 * month (measured 2026-12-16). Now an entry is written only when something besides `last_seen` changes; a newer
 * `last_seen` alone lives in RAM and every read sees it.
 *
 *   1. heartbeats append nothing, and reads see the newest last_seen
 *   2. a real change is written, and wins over older liveness
 *   3. the first write of an entry, and an entry that comes back, are written
 *   4. a repeated announce keeps a remote monad selectable, without writing
 *   5. a fresh kernel (a restart) starts with no liveness: the stored last_seen (liveness is keyed by the kernel)
 *   6. key order and undefined fields do not count as a change
 */
import fs from "fs";
import os from "os";
import path from "path";
import { getKernelMemoryLog, resetKernelStateForTests } from "../../src/kernel/manager.js";
import {
  listMonadIndex,
  readMonadIndexEntry,
  touchSelfMonadLastSeen,
  writeMonadIndexEntry,
  type MonadIndexEntry,
} from "../../src/kernel/monadIndex.js";
import { selectMeshClaimant } from "../../src/kernel/meshSelect.js";

const savedSeed = process.env.SEED;
const savedStateDir = process.env.ME_STATE_DIR;
const savedMonadsHome = process.env.MONADS_HOME;

beforeEach(() => {
  process.env.ME_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "monad-liveness-"));
  process.env.MONADS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "monad-liveness-home-")); // no CLI records
  process.env.SEED = "nrp-liveness-test-seed";
  resetKernelStateForTests();
});

afterEach(() => {
  process.env.SEED = savedSeed;
  process.env.ME_STATE_DIR = savedStateDir;
  if (savedMonadsHome === undefined) delete process.env.MONADS_HOME; else process.env.MONADS_HOME = savedMonadsHome;
  resetKernelStateForTests();
});

const indexMemories = () => getKernelMemoryLog().filter((m) => m.path.startsWith("_.mesh.monads.")).length;

function entry(overrides: Partial<MonadIndexEntry> = {}): MonadIndexEntry {
  return {
    monad_id: "self-1",
    namespace: "localhost",
    endpoint: "http://127.0.0.1:8161",
    name: "netget",
    claimed_namespaces: ["localhost"],
    tags: [],
    first_seen: 1_000,
    last_seen: 1_000,
    ...overrides,
  };
}

describe("liveness is not memory", () => {
  it("1. heartbeats append nothing, and reads see the newest last_seen", () => {
    expect(writeMonadIndexEntry(entry())).toBe(true);
    const before = indexMemories();
    expect(before).toBeGreaterThan(0);
    for (let i = 0; i < 50; i++) touchSelfMonadLastSeen("self-1");
    expect(indexMemories()).toBe(before);
    const read = readMonadIndexEntry("self-1")!;
    expect(read.last_seen).toBeGreaterThan(1_000);
    expect(listMonadIndex()[0].last_seen).toBe(read.last_seen);
    expect(read.endpoint).toBe("http://127.0.0.1:8161");
  });

  it("2. a real change is written, and wins over older liveness", () => {
    writeMonadIndexEntry(entry());
    writeMonadIndexEntry(entry({ last_seen: 5_000 }));               // liveness only
    expect(readMonadIndexEntry("self-1")!.last_seen).toBe(5_000);
    const before = indexMemories();
    expect(writeMonadIndexEntry(entry({ endpoint: "http://127.0.0.1:9000", last_seen: 6_000 }))).toBe(true);
    expect(indexMemories()).toBeGreaterThan(before);
    const read = readMonadIndexEntry("self-1")!;
    expect(read.endpoint).toBe("http://127.0.0.1:9000");
    expect(read.last_seen).toBe(6_000);
    // an older liveness never moves last_seen back
    writeMonadIndexEntry(entry({ endpoint: "http://127.0.0.1:9000", last_seen: 2_000 }));
    expect(readMonadIndexEntry("self-1")!.last_seen).toBe(6_000);
  });

  it("3. the first write of an entry, and an entry that comes back, are written", () => {
    expect(writeMonadIndexEntry(entry({ monad_id: "a" }))).toBe(true);
    expect(writeMonadIndexEntry(entry({ monad_id: "b" }))).toBe(true);
    expect(writeMonadIndexEntry(entry({ monad_id: "a", last_seen: 2_000 }))).toBe(false);
    expect(listMonadIndex().map((e) => e.monad_id).sort()).toEqual(["a", "b"]);
  });

  it("4. a repeated announce keeps a remote monad selectable, without writing", async () => {
    const now = Date.now();
    const remote = entry({ monad_id: "remote-1", endpoint: "http://10.0.0.9:8161", name: "pi", status: "verified",
      first_seen: now - 3_600_000, last_seen: now - 3_600_000 });
    writeMonadIndexEntry(remote);
    const pick = () => selectMeshClaimant({ monadSelector: "", namespace: "localhost", selfEndpoint: "http://127.0.0.1:1",
      selfMonadId: "self-1", now });
    expect(await pick()).toBeNull();                                   // an hour old: stale
    const before = indexMemories();
    writeMonadIndexEntry({ ...remote, last_seen: now });               // the same announce, again
    expect(indexMemories()).toBe(before);
    expect((await pick())?.entry.monad_id).toBe("remote-1");           // live again, nothing written
  });

  it("5. a fresh kernel (a restart) starts with no liveness: the stored last_seen", () => {
    writeMonadIndexEntry(entry());
    writeMonadIndexEntry(entry({ last_seen: 9_000 }));
    expect(readMonadIndexEntry("self-1")!.last_seen).toBe(9_000);
    // a new kernel (resetKernelStateForTests also drops the state dir, so the entry is written again, as a restart
    // would hydrate it): the RAM liveness of the old kernel is not carried over
    resetKernelStateForTests();
    writeMonadIndexEntry(entry());
    expect(readMonadIndexEntry("self-1")!.last_seen).toBe(1_000);
  });

  it("6. key order and undefined fields do not count as a change", () => {
    writeMonadIndexEntry(entry({ tags: ["a"], version: undefined }));
    const before = indexMemories();
    const reordered = { last_seen: 3_000, tags: ["a"], first_seen: 1_000, claimed_namespaces: ["localhost"],
      name: "netget", endpoint: "http://127.0.0.1:8161", namespace: "localhost", monad_id: "self-1" } as MonadIndexEntry;
    expect(writeMonadIndexEntry(reordered)).toBe(false);
    expect(indexMemories()).toBe(before);
    // but a different order inside an array is a different entry
    expect(writeMonadIndexEntry(entry({ tags: ["a"], claimed_namespaces: ["localhost", "x.local"] }))).toBe(true);
  });
});
