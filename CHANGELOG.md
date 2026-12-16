# Changelog

## 1.5.2 — Unreleased

- Preserve an existing Inbox when Keychain access is temporarily unavailable, protect unresolved Attention at local storage capacity, and invalidate cached state and late requests when an Inbox is deleted.
- Bound setup requests, safely quote generated transfer commands, and complete CLI setup when the owner renames the Source during approval.
- Limit six-digit approval attempts and apply the shared submission burst ceiling to owner test sends.
- Enforce recovery deadlines independently of traffic, prevent expired history from returning after an upgrade, and reject submissions using deleted, paused, or rotated Source credentials.
- Make repeated entitlement operations idempotent and clear stale Source errors after successful retries.
- Update development dependencies and expand release, accessibility, production-mode, migration, and packaging regression checks.
- Align app, CLI, relay, protocol package, and installer versions at 1.5.2 while retaining wire protocol 2.

## 1.5.1

- Prepared the localized iOS binary as 1.5.1 build 9. See the repository's versioned delivery record for validation evidence.

## 1.5.0

- Add English, Simplified Chinese, Spanish, Japanese, German, French and Brazilian Portuguese interfaces across the iPhone app and website, with translated setup guides, help and public READMEs.
- Preserve unreadable local history files and keep the last saved history intact when a save fails.
- Treat transient relay storage failures as retryable and handle potentially formula-like CSV text safely.
- Use focused language checks for catalog-only changes while retaining full coverage for app behavior changes.
- Group the website language selector beside the brand and keep translated navigation usable on smaller screens.
- Keep Plus pricing, benefits, purchase and restore behavior unchanged.

The seven-language batch is implemented. This entry describes development work; it does not announce App Store availability.

## 1.4.0

- Made the first Source open the recommended coding-agent setup directly and clarified later Add Source choices for coding agents, apps, and automations.
- Added the agent-readable `bbbbb.app/setup` path with one temporary QR approval and six-digit fallback, automatic generic Source naming, private storage, and an accepted setup test before optional CLI expansion.
- Simplified Source approval, added consistent back and close navigation, and clarified when setup must finish on the computer.
- Recovered notification education and APNs registration after reinstall restores an existing Keychain Inbox, with visible recovery actions while notifications remain off.
- Added a user-initiated **Rate or review bbbbb** action and one best-effort standard StoreKit review request after an earned value moment.
- Kept Plus pricing, limits, purchase, restore, privacy, and retention behavior unchanged.

## 1.3.0

- Added aggregate per-Inbox rolling allowances: 1,000 accepted updates on Free and 10,000 on Plus in any 30-day period, with no daily customer quota and a shared 20-submission-per-minute safety limit.
- Added relay-owned usage snapshots, bounded multi-page Offline catch-up, and Free/Plus retention of newest 100 for seven days or newest 500 for 30 days.
- Added independently verified non-consumable Plus entitlements, accountless restore binding, and signed App Store refund and revocation handling.
- Added current requester-first Source connection and one-use encrypted movement of an existing Source's sending access.
- Added a deterministic public credential scan and tightened the export boundary around deployment identifiers, credentials, private paths, and development-only benchmark artifacts.

## 1.1.0

- Added HTTP and CLI Sources with independent write-only credentials, owner-visible names, lifecycle controls, and generic APNs wake-ups.
- Added RFC 9180 HPKE sealing across Workers, Node, and CryptoKit; retained history is ciphertext-only and bounded to the newest 100 events for at most seven days.
- Added the `bbbbb` CLI commands `setup`, `check`, `send`, and `run`, including owner-only Source profiles and standalone macOS/Linux distributions.
- Added the Add Source web flow, iPhone Source approval and management, adaptive event cards, event detail, recovery states, and notification-denied foreground recovery.
- Established protocol 2 as the wire format. Protocol-1 senders and history are rejected rather than imported, relabeled, or partially rendered.
- Set the iOS marketing version to `1.1` and the wire protocol to `2`.
