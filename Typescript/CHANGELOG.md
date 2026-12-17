# Changelog

## 3.1.0

Requires this.me ^5.2.0 (proof codec). Includes the unpublished 3.0.2 changes.

### The machine is the root

- **With nothing stated, the root is `localhost`.** A new monad (no `--namespace`, no `ME_NAMESPACE`, no self identity)
  is rooted at the machine itself: `localhost`, reached at `127.0.0.1`. Before, it was the machine's hostname. A
  recorded monad keeps the namespace it was recorded under; a monad already running is not changed.
- **The hostname is derived from `localhost`, not a second root.** While the root is `localhost`, the machine's hostname
  (`os.hostname()`, or `MONAD_MACHINE_HOSTNAME`; a bare name also in its `.local` form) is recognized as this
  installation's own: `alice.<hostname>` keeps its claim, its keychain and its gateway after a monad that was rooted at
  its hostname restarts with `ME_NAMESPACE=localhost`. It shares the root's storage (`users.<handle>`, where the data
  already was), and the monad reports it to netget as an alias so its surface still resolves. Nothing else is added:
  a monad rooted at a public name derives nothing, and a foreign name stays foreign.
- **One handle, one owner across those names.** `<handle>.localhost` and `<handle>.<hostname>` (and the bare root and
  hostname) can't be claimed by two different identities: the second gets `NAMESPACE_TAKEN`.
- **One root rule, resolved once (`src/kernel/self.ts`).** The root used to be computed in six places with three
  precedence orders (kernel manager, namespace identity -- which appended `.local` --, the CLI, host namespace
  mapping, disclosure origin, bootstrap). Now `freezeSelf()` runs once at startup and every site reads
  `resolveSelf()`: the stated namespace, else `ME_NAMESPACE`, else `MONAD_ROOTSPACE`, else `MONAD_LOCAL_ALIAS_ROOT`,
  else a self identity the process was started with, else `localhost`. It writes nothing to `process.env`, and
  later changes there don't move it. `MONAD_SELF_HOSTNAME` and the hostname are never the root.
- **self.json no longer records `<hostname>.local` as the monad's identity.** A fresh one records the root. An existing
  one that records a local name (`<hostname>.local`, `monad-<hex>.local`) is rewritten at boot, while the root is
  localhost: the identity becomes `localhost` and the old name is kept in `aliases`. That name enters the frozen
  family at boot as a legacy alias, read from disk and never from a request, so after the machine is renamed
  `alice.<old-hostname>.local` still resolves to `users.alice`, on this boot and the next ones. A public root
  takes no legacy alias.
- **The kernel's own names are one set.** `namespaceToKernelPrefix` and `isRecognizedOwnRootConstant` both read the
  root plus its derived names; a `MONAD_SELF_IDENTITY` written into the environment after startup is no longer
  "own". Root memories are seeded under the root, not under self.json's identity.

### Gateway authority

- **`POST /api/v1/gateway/:id/bootstrap` accepts me-proof/2.** A `call` of kind `netget.gateway.bootstrap`, signed by
  the identity agent and sent as `X-Me-Proof` with the body `{ challenge, gatewayId }`, is verified here on its own:
  audience = this monad's origin, path, bodyHash over gatewayId and challenge, namespace, identityHash, keyId, a
  one-time nonce, lifetime at most 10 minutes, and the live keychain key. The v1 body keeps working.
- **The owner gets its scopes.** Bootstrap writes the owner's grants as the full owner set (`OWNER_CLAIM_SCOPES`, the
  same list as netget's, including `gateway:control:logs-read`) instead of `[]`.

## 3.0.1

### Security

- **The monad now listens on `127.0.0.1` by default.** Before, it listened on every interface, so anything that could
  reach its port could talk to it directly, without going through netget's nginx. The address is set with
  `MONAD_LISTEN_HOST`.
  - **Exposing a monad on purpose now has to be explicit:** `MONAD_LISTEN_HOST=0.0.0.0` (or `::`, or one concrete IP).
  - `MONAD_LISTEN_HOST` accepts **only an IP address or `localhost`**. A host name (for example `my-box.local`) is
    refused at startup with an error; it is never silently ignored or resolved.
  - **A monad that announces itself to a netget on another machine** (`MONAD_SURFACE_URL`) is no longer reachable
    there if it listens on loopback. At startup it now logs a warning for this case, but does not change anything:
    set `MONAD_LISTEN_HOST`, or put something in front of the monad on that machine (for example a local netget) and
    announce that endpoint.
- **The bridge (`/resolve`, `?target=`) can no longer forward to another host.** The forwarded URL is built from the
  selected candidate's origin, and the result must keep that origin. A path with control characters, `\`, `?` or `#`
  is refused, and so is a path whose first segment is one of the monad's own routes (anything starting with `_` or `.`,
  `resolve`, `inspect`, `api`, `claims`, ...). A malformed or non-string `target` returns 400.
- **Forwards are bounded:** redirects are not followed (502 `UPSTREAM_REDIRECT_NOT_FOLLOWED`), a forward times out
  after `MONAD_BRIDGE_TIMEOUT_MS` (default 5000) and its body is capped at `MONAD_BRIDGE_MAX_BYTES` (default 1 MiB).
  The bridge always answers JSON with `X-Content-Type-Options: nosniff`; a non-JSON upstream comes back as
  `UPSTREAM_NOT_JSON` with the body as a string, never rendered as HTML.
- **`/inspect` and `/api/v1/sync` are internal now.** They require the gateway's internal token
  (`x-monad-internal-token`); anonymous requests get 403 (`INSPECT_FORBIDDEN`, `SYNC_FORBIDDEN`). `/api/v1/sync`
  caps `limit` at 2000.

### Access and claims

- **Unclosed write and control paths are closed.** `Origin: null` no longer gets through the `/__monads` control
  plane, the unauthenticated session/host-verify flow is disabled, and the legacy `POST /users` (unauthenticated
  writes into any namespace) is closed. Monad orders over HTTP stay closed until they are signed through .me.
- **The open `/__fetch` proxy is removed.** this.url's local reader is mounted at `/url/read`, opt-in.
- **Identity is anchored in kernel state.** `identityHash` is bound to its claim and gateway authority to the
  anchored namespace; the anchor is the only source of identity links, and contradictions refuse. A proof's
  freshness comes only from its signed timestamp.
- **`keys.*` is refused while the namespace has no claim.** A monad's claims can be re-issued under a new root
  before its namespace changes. The default claim directory follows `ME_STATE_DIR` when it is set.
- **Public reads disclose less.** Claim status says only whether a namespace is claimed, surface reads no longer
  list requests, gateway records are reserved to the internal service in every read output, and
  `GET /api/v1/namespace-owner` is removed.
- **Mesh announces fail closed; the bridge refuses loopback/private destinations.**
- **Write guards reserve `daemon.*`** and compare paths the way the kernel reads them.
- The operator `=` stores the value it is given, never re-evaluated as a formula.
- A root read for a name this monad does not resolve is no longer answered from the root's storage.

### Startup

- Declared spaces are validated at startup. monad.ai declares that it needs this.me >= 4.2.0 and refuses an
  incompatible one with its own error.
- A monad started with `--namespace localhost` runs as localhost.
- The monad serves only its configured interface and keeps its state private.

### Other

- Gateway main server: `netget.main.server.name` is a public path, and only the gateway owner's signature changes it.
- Telemetry keeps one aggregate per window, never a memory per request.
- Performance: the kernel memory log is no longer copied on every request.
- Package metadata completed and licensed MIT; dependency ranges are publishable (`cleaker ^4.0.1`, `this.me ^4.2.0`).
