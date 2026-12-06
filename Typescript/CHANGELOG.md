# Changelog

## Unreleased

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
