# Changelog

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
