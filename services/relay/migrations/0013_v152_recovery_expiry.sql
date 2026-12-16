-- Recovery has its own irreversible deadline; usage continues for 30 days.
ALTER TABLE v2_event_usage ADD COLUMN recovery_expires_at INTEGER;
UPDATE v2_event_usage SET recovery_expires_at = accepted_at + CASE WHEN EXISTS (
  SELECT 1 FROM v2_entitlement_bindings AS binding
  JOIN v2_entitlements AS entitlement ON entitlement.entitlement_id = binding.entitlement_id
  WHERE binding.inbox_id = v2_event_usage.inbox_id AND entitlement.status = 'active'
    AND NOT EXISTS (SELECT 1 FROM v2_entitlement_controls AS control
      WHERE control.inbox_id = binding.inbox_id AND (control.expires_at IS NULL OR control.expires_at > unixepoch() * 1000))
) THEN 2592000000 ELSE 604800000 END;
UPDATE v2_event_usage SET envelope_json = NULL
  WHERE recovery_expires_at <= unixepoch() * 1000;
CREATE INDEX v2_event_usage_recovery_expiry ON v2_event_usage (recovery_expires_at)
  WHERE envelope_json IS NOT NULL;

-- During migration-before-deploy, old Worker versions omit the new column.
-- Give those inserts the current tier's deadline too.
CREATE TRIGGER v2_event_usage_default_recovery_expiry
AFTER INSERT ON v2_event_usage WHEN NEW.recovery_expires_at IS NULL
BEGIN
  UPDATE v2_event_usage SET recovery_expires_at = NEW.accepted_at + CASE WHEN EXISTS (
    SELECT 1 FROM v2_entitlement_bindings AS binding
    JOIN v2_entitlements AS entitlement ON entitlement.entitlement_id = binding.entitlement_id
    WHERE binding.inbox_id = NEW.inbox_id AND entitlement.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM v2_entitlement_controls AS control
        WHERE control.inbox_id = binding.inbox_id AND (control.expires_at IS NULL OR control.expires_at > NEW.accepted_at))
  ) THEN 2592000000 ELSE 604800000 END
  WHERE inbox_id = NEW.inbox_id AND event_id = NEW.event_id;
END;
