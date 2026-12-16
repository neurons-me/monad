import type express from "express";
import { resolveSelf } from "../kernel/self.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export type DisclosureStatus = "ok" | "error" | "pending";

// NRP Section 6 — content classification on the wire.
// "public"    = path exists and is not in any secret scope
// "opened"    = path is in a secret scope and caller presented valid key material
// "closed"    = a record withheld by an explicit rule (e.g. gateway records) or a wrong-key answer from a peer.
//               A secret scope ("_") is NOT answered "closed" to a reader without its key: its root, anything under it
//               and a name beside it answer exactly like an absent path (HTTP 404 PATH_NOT_FOUND, /nrp error
//               PATH_NOT_FOUND), so no read can tell secret from absent (A0). "closed" near a scope made every read
//               a detector of where scopes are. Announcing "something encrypted exists here" is a declared mark (blurred).
// "contested" = Phase 10 Total Monad Synthesis: multiple monads responded with valid but diverging values
//               and no quorum was reached. value is null. sources are exposed in _synthesis for audit.
//               Distinct from "closed": the path exists and was answered — the answers just conflict.
export type DisclosureContent = "public" | "opened" | "closed" | "contested";

// Canonical NRP disclosure envelope (Section 6)
export type NRPDisclosureEnvelope = {
  ok: true;
  path: string;
  disclosure: DisclosureContent;
  value: unknown | null;
};

export interface DisclosureOrigin {
  monad_id: string;
  namespace: string;
  endpoint: string;
  name?: string;
}

export interface DisclosureFrame {
  status: DisclosureStatus;
  path: string;
  origin: DisclosureOrigin;
}

// ── Env flag ──────────────────────────────────────────────────────────────────

export function isDisclosureEnabled(): boolean {
  return process.env.MONAD_DISCLOSURE_ENVELOPE === "1";
}

// ── Origin builder ────────────────────────────────────────────────────────────

export function buildDisclosureOrigin(): DisclosureOrigin {
  return {
    monad_id: process.env.MONAD_ID || "",
    namespace: resolveSelf().root || "unknown",
    endpoint: process.env.MONAD_SELF_ENDPOINT || "",
    name: process.env.MONAD_NAME || undefined,
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function resolveDisclosureStatus(body: Record<string, unknown>): DisclosureStatus {
  if (body.ok === false || (typeof body.error === "string" && body.error)) return "error";
  if (body.pending === true) return "pending";
  return "ok";
}

function normalizePath(rawPath: string): string {
  return String(rawPath || "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\//g, ".")
    || "_";
}

// ── Direct wrap helper (for routes that call this explicitly) ─────────────────

export function applyDisclosureFrame(
  body: Record<string, unknown>,
  path: string,
): Record<string, unknown> {
  if (!isDisclosureEnabled()) return body;
  if ("_disclosure" in body) return body; // already wrapped

  const frame: DisclosureFrame = {
    status: resolveDisclosureStatus(body),
    path: normalizePath(path),
    origin: buildDisclosureOrigin(),
  };

  return { ...body, _disclosure: frame };
}

// ── Express middleware ────────────────────────────────────────────────────────
// Intercepts res.json to inject _disclosure into every JSON response when enabled.
// Uses _disclosure as a namespaced container — fully additive, no existing fields touched.

export function createDisclosureMiddleware(): express.RequestHandler {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!isDisclosureEnabled()) return next();

    const originalJson = res.json.bind(res) as (body: unknown) => express.Response;
    (res as any).json = (body: unknown): express.Response => {
      if (body !== null && typeof body === "object" && !Array.isArray(body)) {
        const b = body as Record<string, unknown>;
        if (!("_disclosure" in b)) {
          b._disclosure = {
            status: resolveDisclosureStatus(b),
            path: normalizePath(req.path),
            origin: buildDisclosureOrigin(),
          } satisfies DisclosureFrame;
        }
      }
      return originalJson(body);
    };

    next();
  };
}
