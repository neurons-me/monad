import type express from "express";
import { readSemanticBranchForNamespace, readPublicBranchForNamespace, isPathInSecretScope } from "../claim/memoryStore.js";
import { isForeignNamespaceReadCollapsingToRoot, isForeignUsersPrefixWrite } from "../kernel/manager.js";
import { resolveNamespace } from "./namespace.js";
import { normalizeHttpRequestToMeTarget } from "./meTarget.js";
import { createEnvelope, createErrorEnvelope } from "./envelope.js";
import { refuseUnresolvedNameRead, refuseUnservedRequestedNamespace } from "./requestedNamespace.js";
import { resolveLogsFromSource, shouldInterceptLogsPath } from "./logsSourceProxy.js";
import { resolveOpenRestyStatusFromSource, shouldInterceptOpenRestyPath } from "./openRestyStatusProxy.js";
import type { DisclosureContent } from "./disclosure.js";
import { isGatewayRecordPath, mayReadGatewayRecords, pruneGatewayRecords } from "./gatewayRecordDisclosure.js";

export type ResolvedNamespacePath = {
  namespace: string;
  path: string;
  value?: unknown;
  found: boolean;
  // Internal classification — never sent directly; used to build the wire disclosure
  _classification: "public" | "closed" | "not_found";
};


function normalizeDotPath(input: string): string {
  return String(input || "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\//g, ".")
    .split(".")
    .filter(Boolean)
    .join(".");
}

export async function resolveNamespacePathValue(
  namespaceInput: string,
  dotPathInput: string,
  options: { gatewayRecords?: boolean } = {},
): Promise<ResolvedNamespacePath> {
  const namespace = String(namespaceInput || "").trim();
  const dotPath = normalizeDotPath(dotPathInput);

  if (!dotPath) {
    return { namespace, path: dotPath, found: false, _classification: "not_found" };
  }

  // Mirrors kernel/manager.ts's isForeignUsersPrefixWrite() (the write-side
  // fix for the same shape) on the READ side. Verified live before adding
  // this that today's actual read path (readSemanticBranchForNamespace ->
  // buildSemanticBranchTreeForNamespace -> listSemanticMemoriesByNamespaceBranch)
  // does NOT currently leak another namespace's users.<label>.* content when
  // read through the root -- but only as a side effect of memoryToRow()
  // rewriting a matched row's own `path` field to strip that namespace's
  // prefix before the branch tree gets built from it, not because of any
  // guard written for this purpose. That protection is real today and
  // confirmed by a live test (rootWriteDirectionCheck.test.ts), but it is
  // exactly the kind of accidental side effect a later, unrelated refactor
  // of memoryToRow() could silently break. This guard makes the same
  // outcome structural instead of incidental, matching the write side.
  if (isForeignUsersPrefixWrite(namespace, dotPath)) {
    return { namespace, path: dotPath, found: false, _classification: "not_found" };
  }

  // A namespace that is not this monad's root must not be answered from the root's storage (the kernel maps every
  // foreign constant onto it). The one exception is "unknown": the monad's own view, reached by network address, which
  // the HTTP handlers allow or refuse by how the request arrived (requestedNamespace.ts).
  if (namespace.toLowerCase() !== "unknown" && isForeignNamespaceReadCollapsingToRoot(namespace)) {
    return { namespace, path: dotPath, found: false, _classification: "not_found" };
  }

  // The gateway's domain records are answered closed to every caller but the internal one, whether or not one exists
  // at that path (no existence oracle); a parent's tree is answered without them (gatewayRecordDisclosure.ts).
  if (!options.gatewayRecords && isGatewayRecordPath(dotPath)) {
    return { namespace, path: dotPath, found: false, _classification: "closed" };
  }

  // A0: a secret scope's root, anything under it, and a name beside it are answered exactly like a path that does not
  // exist (not_found, the same 404). The branch tree already leaves every secret row out (memoryStore.ts
  // withoutSecretScopeRows); this check makes it structural for the path itself. It used to answer "closed" near a
  // scope and 404 elsewhere, which made every GET a detector of where secret scopes are. A path that WANTS to say
  // "something encrypted exists here" will declare it (blurred), not leak it through a status code.
  if (isPathInSecretScope(namespace, dotPath)) {
    return { namespace, path: dotPath, found: false, _classification: "not_found" };
  }

  // The public view is the kernel's own (projectPublic); only the internal gateway caller reads the stored tree.
  const read = options.gatewayRecords
    ? readSemanticBranchForNamespace(namespace, dotPath)
    : readPublicBranchForNamespace(namespace, dotPath);
  const semanticResolved = options.gatewayRecords ? read : pruneGatewayRecords(dotPath, read);
  if (typeof semanticResolved !== "undefined") {
    return { namespace, path: dotPath, value: semanticResolved, found: true, _classification: "public" };
  }

  // undefined: a secret scope (already excluded from the tree) or a genuinely absent path. Both are not_found,
  // indistinguishable on the wire, for HTTP (404 PATH_NOT_FOUND) and for /nrp (error PATH_NOT_FOUND) alike.
  return { namespace, path: dotPath, found: false, _classification: "not_found" };
}

// Maps internal classification to wire disclosure content.
// "opened" requires explicit key material — not yet implemented; falls through to "closed".
function toDisclosureContent(classification: ResolvedNamespacePath["_classification"]): DisclosureContent {
  if (classification === "public") return "public";
  return "closed";
}

export function createPathResolverHandler() {
  return async (req: express.Request, res: express.Response) => {
    const rawPath = String(req.path || "");
    const trimmed = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
    const target = normalizeHttpRequestToMeTarget(req);
    if (!trimmed) {
      return res.status(404).json(createErrorEnvelope(target, { error: "NOT_FOUND" }));
    }

    if (refuseUnservedRequestedNamespace(req, res, (error) => createErrorEnvelope(target, { error }))) return;
    const namespace = resolveNamespace(req);
    if (refuseUnresolvedNameRead(req, res, namespace, (error) => createErrorEnvelope(target, { error }))) return;
    const segments0 = trimmed.split("/").filter(Boolean);

    let segments = segments0;
    if (segments.length > 0 && segments[0].startsWith("@")) {
      segments = segments.slice(1);
      if (segments.length > 0 && segments0.length > 1 && segments0[1].startsWith("@")) {
        segments = segments.slice(1);
      }
    }

    const dotPath = normalizeDotPath(segments.join("/"));
    if (!dotPath) {
      return res.status(404).json(createErrorEnvelope(target, { error: "NOT_FOUND" }));
    }

    // logs/logs.* never resolves against the memory store — see
    // logsSourceProxy.ts's own header for why (an append-only hash-chained
    // log is the wrong place for high-volume, rotating operational data).
    // Handled entirely separately from the public/closed/404 disclosure
    // classification below: logs existing isn't a secret to hide the
    // existence of, it's admin-RBAC-gated, a different, already-
    // established pattern in this mesh (same as netget's own
    // /domains/metadata) — so this returns the source's own error/status
    // directly rather than folding into "closed". shouldInterceptLogsPath
    // requires an exact namespace + exact dotPath match (never a blanket
    // "any namespace asking for logs.*") — see its own doc comment.
    if (shouldInterceptLogsPath(namespace, dotPath)) {
      const logsResult = await resolveLogsFromSource(req, dotPath);
      if (!logsResult.ok) {
        return res.status(logsResult.status).json(createErrorEnvelope(target, {
          namespace,
          path: dotPath,
          error: logsResult.error,
        }));
      }
      return res.json(createEnvelope(target, {
        namespace,
        path: dotPath,
        value: logsResult.value,
        disclosure: "public",
      }));
    }

    // openResty/openResty.<port> never resolves against the memory store
    // either, same reasoning as logs above: this is a live infrastructure
    // fact (is the gateway actually listening right now), re-checked on
    // every read, never a value ever written into the kernel. A confirmed
    // "not listening" is real information and stays visible as a public
    // `value: false` -- it is deliberately NOT folded into "closed"/404,
    // which would make an operator unable to tell "genuinely down" apart
    // from "no permission to see this". See openRestyStatusProxy.ts's own
    // header for the full reasoning and why it's a separate module/env
    // pair from the logs proxy despite sharing one real source today.
    if (shouldInterceptOpenRestyPath(namespace, dotPath)) {
      const statusResult = await resolveOpenRestyStatusFromSource(req, dotPath);
      if (!statusResult.ok) {
        return res.status(statusResult.status).json(createErrorEnvelope(target, {
          namespace,
          path: dotPath,
          error: statusResult.error,
        }));
      }
      return res.json(createEnvelope(target, {
        namespace,
        path: dotPath,
        value: statusResult.value,
        disclosure: "public",
      }));
    }

    const resolved = await resolveNamespacePathValue(namespace, dotPath, { gatewayRecords: mayReadGatewayRecords(req) });

    // A0: absence and secrecy are one answer, the same 404 with the same body shape (only the asked path echoed).
    if (resolved._classification === "not_found") {
      return res.status(404).json(createErrorEnvelope(target, {
        namespace,
        path: dotPath,
        error: "PATH_NOT_FOUND",
      }));
    }

    // stealth / closed / public → always 200; disclosure field distinguishes them on the wire
    const disclosureContent = toDisclosureContent(resolved._classification);
    return res.json(createEnvelope(target, {
      namespace: resolved.namespace,
      path: resolved.path,
      value: resolved.found ? resolved.value : null,
      disclosure: disclosureContent,
    }));
  };
}
