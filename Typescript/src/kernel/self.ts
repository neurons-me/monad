/**
 * self.ts -- who this monad is: resolved ONCE, frozen, and read from here by everything that needs "the root".
 *
 * Before this, the machine's root was computed in six places with three precedence orders (kernel/manager.ts
 * getRootNamespace, namespace/identity.ts resolveLocalNamespaceRoot -- which appended ".local" --, cli/runtime.ts
 * resolveDefaultRootspace -- which said not to --, http/namespace.ts, http/disclosure.ts and bootstrap.ts), and
 * self.json saved <hostname>.local as the monad's own identity. Now there is one rule:
 *
 *   root     = the stated namespace (--namespace / options.namespace), else ME_NAMESPACE, else MONAD_ROOTSPACE, else
 *              MONAD_LOCAL_ALIAS_ROOT, else a stated self identity (options.selfIdentity / MONAD_SELF_IDENTITY set by
 *              whoever started the process), else "localhost": the machine itself, reached at 127.0.0.1.
 *              A loopback spelling (localhost, 127.x.x.x, 0.0.0.0) is "localhost".
 *   derived  = while root is "localhost": the machine's hostname (MONAD_MACHINE_HOSTNAME, else os.hostname()), as
 *              written and, when it has no dot, in its ".local" form. Another name of this same installation, not a
 *              second root. Nothing is derived from any other root.
 *   legacy   = while root is "localhost": names this installation was known by before and that self.json still
 *              records -- the identity an older monad wrote there (<hostname>.local, or monad-<hex>.local), and the
 *              "aliases" kept when that file's identity becomes localhost. Read from DISK at startup (bootstrap.ts),
 *              never from a request's Host, and kept across hostname renames: a machine renamed from old-mac.local to
 *              new-mac.local still answers alice.old-mac.local as users.alice.
 *   family   = root + derived + legacy: the ONLY names kernel/manager.ts treats as this installation's own
 *              (namespaceToKernelPrefix and isRecognizedOwnRootConstant read the same list).
 *
 * freezeSelf() is called once at startup (bootstrap.ts resolveMonadRuntimeConfig) with what the process was started
 * with; from then on resolveSelf() answers that, whatever the environment says later. Nothing here writes to
 * process.env. Before startup (a library caller, the CLI) resolveSelf() computes from the environment as it is.
 */

import os from "os";
import { parseNamespaceExpression } from "cleaker";

export const MACHINE_ROOT = "localhost";

export type SelfSource = "namespace" | "ME_NAMESPACE" | "MONAD_ROOTSPACE" | "MONAD_LOCAL_ALIAS_ROOT" | "selfIdentity" | "machine";

export interface MonadSelf {
  /** The root this monad serves. */
  readonly root: string;
  /** Names derived from the root (the machine's hostname while the root is localhost). */
  readonly derived: readonly string[];
  /** Names self.json recorded for this installation before (see the header), while the root is localhost. */
  readonly legacy: readonly string[];
  /** root first, then derived, then legacy. */
  readonly family: readonly string[];
  /** The machine's hostname as read (lowercase, no port). */
  readonly hostname: string;
  /** Which input decided the root. */
  readonly source: SelfSource;
}

export interface SelfInput {
  /** options.namespace / --namespace. */
  namespace?: string | null;
  /** options.selfIdentity, or MONAD_SELF_IDENTITY as the process was started with (bootstrap passes it). */
  selfIdentity?: string | null;
  /** options.hostname: the machine's hostname, when the caller knows it. */
  hostname?: string | null;
  /** Names read from self.json on disk (its identity and its aliases), by bootstrap at startup. */
  legacyAliases?: readonly unknown[] | null;
  /** Where the ME_NAMESPACE, MONAD_ROOTSPACE, MONAD_LOCAL_ALIAS_ROOT and MONAD_MACHINE_HOSTNAME
   *  values are read from (process.env by default). Only read. */
  env?: Record<string, string | undefined>;
}

function isLoopback(host: string): boolean {
  return /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0)$/.test(host);
}

/** A stated root -> its constant: lowercase, no scheme/port, the expression's constant; loopback -> localhost. */
export function normalizeRootConstant(input: unknown): string {
  const raw = String(input ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].replace(/:\d+$/, "");
  if (!raw) return "";
  if (isLoopback(raw)) return MACHINE_ROOT;
  let constant = raw;
  try {
    const parsed = parseNamespaceExpression(raw) as { constant?: string };
    if (parsed?.constant) constant = String(parsed.constant).trim().toLowerCase().replace(/:\d+$/, "");
  } catch {
    /* not an expression: the string as written */
  }
  return isLoopback(constant) ? MACHINE_ROOT : constant;
}

/**
 * A name an older monad could have written as its own identity: <hostname>.local, a bare hostname, or the
 * monad-<hex>.local it generated without a hostname. A public name (cleaker.me) or an IP is never one, so a self.json
 * that records a public identity does not make that public name this installation's.
 */
export function isLegacyLocalName(name: string): boolean {
  const value = String(name || "").trim().toLowerCase();
  if (!value || value === MACHINE_ROOT) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) || value.includes(":")) return false;
  if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(value)) return false;
  return !value.includes(".") || value.endsWith(".local");
}

function machineHostname(input: SelfInput, env: Record<string, string | undefined>): string {
  return String(input.hostname || env.MONAD_MACHINE_HOSTNAME || os.hostname() || "")
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "");
}

/** The rule, pure: the same inputs always give the same self. */
export function computeSelf(input: SelfInput = {}): MonadSelf {
  const env = input.env ?? (process.env as Record<string, string | undefined>);
  const candidates: Array<[SelfSource, unknown]> = [
    ["namespace", input.namespace],
    ["ME_NAMESPACE", env.ME_NAMESPACE],
    ["MONAD_ROOTSPACE", env.MONAD_ROOTSPACE],
    ["MONAD_LOCAL_ALIAS_ROOT", env.MONAD_LOCAL_ALIAS_ROOT],
    // Only a self identity the process was STARTED with (bootstrap passes options.selfIdentity / MONAD_SELF_IDENTITY
    // as read at startup). The MONAD_SELF_IDENTITY that self.json loading writes into process.env later is not an input.
    ["selfIdentity", input.selfIdentity],
  ];
  let root = MACHINE_ROOT;
  let source: SelfSource = "machine";
  for (const [from, value] of candidates) {
    const constant = normalizeRootConstant(value);
    if (constant) { root = constant; source = from; break; }
  }
  const hostname = machineHostname(input, env);
  const derived: string[] = [];
  const legacy: string[] = [];
  if (root === MACHINE_ROOT && hostname) {
    for (const spelling of hostname.includes(".") ? [hostname] : [hostname, hostname + ".local"]) {
      const name = normalizeRootConstant(spelling);
      if (name && name !== MACHINE_ROOT && !derived.includes(name)) derived.push(name);
    }
  }
  if (root === MACHINE_ROOT) {
    for (const stored of input.legacyAliases ?? []) {
      const name = normalizeRootConstant(stored);
      if (isLegacyLocalName(name) && name !== root && !derived.includes(name) && !legacy.includes(name)) legacy.push(name);
    }
  }
  return Object.freeze({
    root,
    derived: Object.freeze(derived),
    legacy: Object.freeze(legacy),
    family: Object.freeze([root, ...derived, ...legacy]),
    hostname,
    source,
  });
}

let frozen: MonadSelf | null = null;

/** Startup: resolve once and freeze. A later startup in the same process (tests) re-freezes with its own inputs. */
export function freezeSelf(input: SelfInput = {}): MonadSelf {
  frozen = computeSelf(input);
  return frozen;
}

/** Who this monad is: the frozen self after startup; before it, computed from the environment as it is now. */
export function resolveSelf(): MonadSelf {
  return frozen ?? computeSelf();
}

export function isSelfFrozen(): boolean {
  return frozen !== null;
}

export function resetSelfForTests(): void {
  frozen = null;
}
