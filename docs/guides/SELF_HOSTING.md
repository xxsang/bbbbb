# Self-hosting boundary

The Apache-2.0 core is auditable and may be adapted, but bbbbb V1.1 does not promise supported turnkey self-hosting.

A real deployment must independently own Cloudflare Worker and D1 configuration, migration execution, exact website-origin CORS, APNs token credentials, backup and rollback policy, tier-aware encrypted recovery and retention, abuse controls, monitoring, security updates, and user-facing support/privacy/deletion surfaces.

Never copy the operated service’s account identifiers, APNs credentials, device tokens, deployment manifests, or private owner configuration. Use a separate account, database, hostname, app identifier, and APNs topic.

The checked-in `wrangler.jsonc` is a redacted development shape. Passing a local dry run proves code portability, not production readiness or support eligibility.

Apply forward D1 migrations through `0013_v152_recovery_expiry.sql` before deploying the Worker that requires them. Migration 0013 backfills recovery deadlines and handles inserts from the previous Worker during rollout. Preserve the schema during Worker rollback; do not down-migrate.

Configure a Cron Trigger for the scheduled handler even if you do not configure Apple reconciliation. The hosted default is every six hours (`17 */6 * * *`). Scheduled cleanup expires encrypted recovery data without waiting for Inbox traffic; quota accounting continues until 30 days. Cleanup is bounded to 20 passes per run, each expiring at most 500 ciphertext records and deleting at most 500 expired usage rows. Monitor cleanup failures and remaining expired rows, and choose a schedule that drains your deployment’s backlog. The development Wrangler configuration does not supply this operational guarantee.
