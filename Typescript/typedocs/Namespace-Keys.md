# Namespace keys: the owner signs, the server opens

**Status:** design, agreed 2026-11-26 (short form). Step 1 is implemented (monad `claim/namespaceKeys.ts`); steps 2–5 are not.

## The problem

A namespace needs material that a **server** must use on its own: the Meta app of `cleaker.me` (App ID public, App Secret
private, used by netget to exchange a login code). Today the secret is an environment variable on the VM.

The tree cannot hold it as an ordinary `.me` secret: secret branches open only with the secret someone types (v3:
derived from the `_()` values, never persisted; after a restart nothing server-side can open them). And it must not be
held with the **owner's** key: a server that can open it with the owner's private key can also sign as the owner
(change the owner, grant admin, write anywhere). Stealing the VM would mean stealing the namespace.

## The model: two keys, two jobs

| Job | Key | Where it lives |
|---|---|---|
| **Who may set it** | the namespace's **claim** key (the owner) | off the server |
| **Who may read it** | the **server's own key** (`self.keys.json`, random, not derived from SEED) | on the server |

- The owner writes `keys.namespace.<service>.*` with a write **signed by the root claim**. Nobody else can set or
  replace it.
- A public value (the Meta App ID) is stored as is: `keys.namespace.meta.app.id`.
- A private value (the App Secret) is stored **encrypted to the server's public key**, as a `.me` audience with one
  member: `keys.namespace.meta.app.secret` = an envelope only that server opens.
- Stealing the VM gives the App Secret (rotated in Meta), never the owner's identity or the namespace.
- Rotation: a new secret in Meta → encrypt again → sign. A new server key → the owner re-encrypts for it.

## Steps

1. **Reserve `keys.*`** (done, monad): an unsigned write to `keys` / `keys.*` is refused while the namespace has no
   claim (`KEYS_PATH_REQUIRES_CLAIM`, both `POST /` and `/api/v1/commit`); once claimed it needs the owner's signature
   like any other data. Same rule as `netget.*`. Tests: `tests/keysReservedPathAuthorization.test.ts`, `commitGate.test.ts`.
2. **netget reads the App ID from the tree** (`keys.namespace.meta.app.id`) and mounts `/oauth/facebook/{app,exchange}`
   with their own access policy. The App Secret stays an environment variable meanwhile. (Grok, netget.)
3. **Claim the root** `cleaker.me`. Without a root claim nobody can sign `keys.namespace.*` (on the VM, 2026-11-25,
   only `jabellae` and `suign` were claimed). Until then the root's keyring cannot be written at all — which is the
   point of step 1.
4. **A server encryption key.** Ed25519 signs; encryption needs X25519 — derived from the server's Ed25519 key or a
   separate key stored next to it — and its public half published (e.g. in `/__surface`) so the owner's browser can
   encrypt to it.
5. **The secret in the tree.** The owner's browser encrypts the App Secret to the server key and writes it signed;
   netget asks the monad to open it; the environment variable goes away.

## What this does not do

- It does not make secrets readable by any server: only the server the owner encrypted to.
- It does not let the server act for the owner: the server never holds the claim key.
- It does not change user keys (`users.<handle>.keys`, kept in each person's browser vault).
