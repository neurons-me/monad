/**
 * claimMonad.ts -- a disposable monad in its own process for identityAnchorRestart.process.test.ts.
 * Env: SEED, ME_STATE_DIR, MONAD_CLAIM_DIR, FIXTURE_ROOT, FIXTURE_DIR, optional FIXTURE_PLANT (JSON ClaimRecord written
 * straight into the kernel, no claim file, no identity index -- an old state). Prints `READY <port>`; SIGTERM closes.
 */
import path from "node:path";
import { createMonadApp } from "../../../src/index";
import { getKernel, releaseStateDirLock, saveSnapshotOrThrow } from "../../../src/kernel/manager";

const root = String(process.env.FIXTURE_ROOT);
const dir = String(process.env.FIXTURE_DIR);
const app = await createMonadApp({
  cwd: dir, seed: String(process.env.SEED), namespace: root,
  stateDir: String(process.env.ME_STATE_DIR), claimDir: String(process.env.MONAD_CLAIM_DIR),
  selfConfigPath: path.join(dir, "self.json"),
});
if (process.env.FIXTURE_PLANT) {
  const record = JSON.parse(process.env.FIXTURE_PLANT);
  (getKernel() as any).daemon.claims[String(record.namespace).replace(/\./g, "__")](record);
  saveSnapshotOrThrow();
}
const server = app.listen(0, "127.0.0.1", () => {
  process.stdout.write(`READY ${(server.address() as { port: number }).port}\n`);
});
process.on("SIGTERM", () => {
  server.close(() => {
    releaseStateDirLock();
    process.exit(0);
  });
});
