// keys.* is a namespace's keyring: keys.namespace.* at the root (the namespace's own app material, e.g.
// keys.namespace.meta.app.id) and each handle's keys.* in its own storage. It is ordinary namespace data once the
// namespace is claimed -- the same owner-signature check as any other write -- but an UNCLAIMED namespace has no
// claim to check a signature against, so without this guard anyone reaching the monad could write keys.* for it
// completely unsigned: e.g. plant a fake keys.namespace.meta.app.id on a root that has no claim yet (cleaker.me on
// the VM, 2026-11-25) and have netget read it as the namespace's Meta app.
//
// Same shape as netget.ts's isNetgetReservedPath (conditional on claim state, no dedicated API), checked at the same
// two call sites: commandHandler.ts rootCommandHandler (POST /) and syncHandler.ts commitHandler.
// Not to be confused with keychain.* (claim/keychain.ts), which is the signing-key registry and only ever written
// through its own API.
export function isNamespaceKeysReservedPath(pathInput: string): boolean {
  const path = String(pathInput || "").trim();
  return path === "keys" || path.startsWith("keys.");
}
