# Versioning

The [version manifest](../../release/version.json) is the source for product, package, iOS marketing/build, and wire-protocol versions.

Protocol 2 is the supported wire format. Protocol-1 requests are rejected rather than imported or relabeled. Follow the [upgrade guide](../guides/UPGRADING.md) before deploying a newer relay.

Package versions identify CLI, protocol, and relay releases. An iPhone-only language or layout update does not automatically change those packages or the wire protocol.

Validate changes with `npm run check`. Before publishing an exported release, run `npm run check:public-core`, including packaging, local migration, and Worker checks. Carry forward evidence for unchanged behavior; select additional tests for changed contracts and their dependencies.
