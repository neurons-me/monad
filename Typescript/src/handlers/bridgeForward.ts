/**
 * The bridge's outbound request, in one place (Architecture.md §4 C1, H5; §7 P0.1).
 *
 * The bridge forwards a read to the monad selected for a namespace (itself or a mesh candidate). Everything about
 * WHERE that request goes and WHAT comes back is decided here, so no caller can get it subtly wrong:
 *
 * - The destination is the candidate's ORIGIN, always. The forward path is assigned through the URL `pathname`
 *   setter, which can never change scheme, host or port (unlike `new URL("/" + path, origin)`, where `/\host/x`,
 *   `//host/x` and friends replace the origin -- the C1 SSRF). The result's origin is then compared with the
 *   candidate's; any difference refuses the request.
 * - The forward path is a semantic read path. Characters that have no business there (control characters, `\`,
 *   `?`, `#`) are refused rather than "cleaned", and after normalisation (`..` resolved by the setter) a path whose
 *   first segment is one of the monad's own control or bulk routes, or starts with `_` or `.` (`/__monads`,
 *   `/__provider`, `/.mesh`, ...), is refused: the bridge never reads a monad's internals on a caller's behalf.
 * - Redirects are not followed (`redirect: "manual"`): a 3xx is an answer, reported as such.
 * - Every forward has a timeout and a body size cap.
 * - The caller always receives JSON. A non-JSON upstream body is returned as a string inside the envelope, never
 *   as the response body (H5: `res.send(text)` served any upstream page as HTML from the door's origin).
 */

export class BridgeForwardError extends Error {
  constructor(readonly code: string, detail: string) {
    super(`${code}: ${detail}`);
  }
}

/** First path segments the bridge never forwards to (exact, case-insensitive). Mirrors the monad's own mounts. */
const RESERVED_FIRST_SEGMENTS = new Set([
  "resolve", "inspect", "explain", "api", "claims", "me", "blocks", "blockchain", "url", "users",
  "cleaker", "gui", "vendor", "routes.js",
]);

const FORBIDDEN_PATH_CHARS = /[\u0000-\u001f\u007f\\?#]/;

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function bridgeTimeoutMs(): number {
  return positiveIntFromEnv("MONAD_BRIDGE_TIMEOUT_MS", 5_000);
}

export function bridgeMaxBytes(): number {
  return positiveIntFromEnv("MONAD_BRIDGE_MAX_BYTES", 1_048_576);
}

/**
 * The URL of a forward: `origin` + `forwardPath` + the caller's query minus the bridge's own parameters.
 * Throws BridgeForwardError (FORWARD_ORIGIN_INVALID | FORWARD_PATH_INVALID | FORWARD_PATH_RESERVED |
 * FORWARD_ORIGIN_CHANGED).
 */
export function buildForwardUrl(
  origin: string,
  forwardPath: string,
  query: Record<string, unknown> | undefined | null,
): URL {
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    throw new BridgeForwardError("FORWARD_ORIGIN_INVALID", String(origin));
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new BridgeForwardError("FORWARD_ORIGIN_INVALID", base.protocol);
  }
  if (base.username || base.password) {
    throw new BridgeForwardError("FORWARD_ORIGIN_INVALID", "credentials in endpoint");
  }

  const path = String(forwardPath ?? "");
  if (FORBIDDEN_PATH_CHARS.test(path)) {
    throw new BridgeForwardError("FORWARD_PATH_INVALID", JSON.stringify(path));
  }

  const url = new URL(base.origin);
  url.pathname = `/${path.replace(/^\/+/, "")}`;

  const first = url.pathname.split("/").filter(Boolean)[0] ?? "";
  let firstDecoded = first;
  try {
    firstDecoded = decodeURIComponent(first);
  } catch {
    throw new BridgeForwardError("FORWARD_PATH_INVALID", JSON.stringify(path));
  }
  // An encoded "/" inside the first segment (api%2Fv1) is judged by what precedes it.
  const firstLower = (firstDecoded.split("/")[0] ?? "").toLowerCase();
  if (firstLower.startsWith("_") || firstLower.startsWith(".") || RESERVED_FIRST_SEGMENTS.has(firstLower)) {
    throw new BridgeForwardError("FORWARD_PATH_RESERVED", `/${firstDecoded}`);
  }

  for (const [key, value] of Object.entries(query || {})) {
    if (key === "target" || key === "monad") continue;
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item));
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      url.searchParams.set(key, String(value));
    }
  }

  if (url.origin !== base.origin) {
    throw new BridgeForwardError("FORWARD_ORIGIN_CHANGED", `${url.origin} != ${base.origin}`);
  }
  return url;
}

export type ForwardResponse = {
  status: number;
  contentType: string;
  /** Parsed JSON when the upstream declared JSON and it parsed; otherwise undefined. */
  json: unknown;
  /** The body as text (always set; capped). */
  text: string;
  /** True when the upstream answered with a redirect (not followed). */
  redirected: boolean;
  location: string | null;
};

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") || "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new BridgeForwardError("FORWARD_BODY_TOO_LARGE", `${declared} > ${maxBytes}`);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BridgeForwardError("FORWARD_BODY_TOO_LARGE", `> ${maxBytes}`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/**
 * Performs one forward: no redirects, a timeout (the caller's signal, if any, also aborts it) and a size cap.
 * Network failures, timeouts and oversize bodies throw; HTTP error statuses do not.
 */
export async function fetchForward(
  url: URL,
  init: RequestInit,
  options: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {},
): Promise<ForwardResponse> {
  const timeoutMs = options.timeoutMs ?? bridgeTimeoutMs();
  const maxBytes = options.maxBytes ?? bridgeMaxBytes();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new BridgeForwardError("FORWARD_TIMEOUT", `${timeoutMs}ms`)), timeoutMs);
  const onOuterAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    let response: Response;
    try {
      response = await fetch(url, { ...init, redirect: "manual", signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason instanceof BridgeForwardError) {
        throw controller.signal.reason;
      }
      throw error;
    }
    const contentType = String(response.headers.get("content-type") || "");
    const redirected = response.status >= 300 && response.status < 400;
    if (redirected) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, contentType, json: undefined, text: "", redirected, location: response.headers.get("location") };
    }
    let text: string;
    try {
      text = await readCapped(response, maxBytes);
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason instanceof BridgeForwardError) {
        throw controller.signal.reason;
      }
      throw error;
    }
    let json: unknown = undefined;
    if (/\bapplication\/([a-z0-9.+-]*\+)?json\b/i.test(contentType)) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { status: response.status, contentType, json, text, redirected: false, location: null };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
  }
}
