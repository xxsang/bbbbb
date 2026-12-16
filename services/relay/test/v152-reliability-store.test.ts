import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ProtocolV2Envelope } from "@bbbbbapp/protocol";
import worker from "../src/index.js";
import { D1V2SourceStore } from "../src/v2/d1-source-store.js";
import { v2TierPolicy, V2_DAY_MS, type V2Source, type V2VerifiedEntitlementClaim, type V2EntitlementOperation } from "../src/v2/source-store.js";
import { sqliteD1 } from "./helpers/sqlite-d1.js";

const now = Date.parse("2026-10-01T00:00:00Z");
const inboxId = "audit_inbox_0000001";
const source: V2Source = { sourceId: "audit_source_000001", inboxId, name: "Audit", method: "cli", credentialHash: "original_hash", enabled: true, createdAt: now, updatedAt: now, lastSuccessAt: null };
const fixture = JSON.parse(readFileSync(new URL("../../../packages/protocol/fixtures/protocol-v2-hpke.json", import.meta.url), "utf8")) as { envelope: ProtocolV2Envelope };
const envelope = (index = 1): ProtocolV2Envelope => ({ ...fixture.envelope, inboxId, sourceId: source.sourceId, eventId: `018f6f18-7f2f-7d3d-a932-${index.toString(16).padStart(12, "0")}` });
const claim = (at = now, status: "active" | "revoked" = "active"): V2VerifiedEntitlementClaim => ({ entitlementId: "audit_entitlement_AAAAAAAAAAAAAAA", productId: "org.shenren.bbbbb.plus", environment: "sandbox", status, stateChangedAt: at, verifiedAt: at });
const operation = (at = now): V2EntitlementOperation => ({ operationId: "123e4567-e89b-42d3-a456-426614174010", action: "sandbox_reset", environment: "sandbox", inboxId, targetFingerprint: "audit_target_fingerprint_00000001", actorFingerprint: "audit_actor_fingerprint_000000001", reasonCode: "repeat_purchase_test", occurredAt: at, expiresAt: null });

function setup(beforeLastMigration = false) {
  const harness = sqliteD1(beforeLastMigration);
  harness.sqlite.prepare("INSERT INTO v2_inboxes VALUES (?, 'public', 'read_hash', ?)").run(inboxId, now);
  harness.sqlite.prepare("INSERT INTO v2_sources VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL)").run(source.sourceId, inboxId, source.name, source.method, source.credentialHash, now, now);
  return { ...harness, store: new D1V2SourceStore(harness.database) };
}

test("durable Free deadline prevents recovery after quiet expiry and later Plus activation", async () => {
  const h = setup();
  try {
    await h.store.putEvent(source, envelope(), now, v2TierPolicy("free"));
    const day8 = now + 8 * V2_DAY_MS;
    // No earlier access and no earlier cleanup: activation itself must not extend it.
    await h.store.applyEntitlement(claim(day8), inboxId);
    assert.equal((await h.store.listEvents(inboxId, day8, v2TierPolicy("plus"))).length, 0);
    assert.equal((await h.store.getUsage(inboxId, day8, v2TierPolicy("plus"))).rolling30Days.accepted, 1);
  } finally { h.close(); }
});

test("scheduled cleanup expires quiet Free and Plus inboxes without Apple configuration and keeps usage", async () => {
  const h = setup();
  const originalNow = Date.now;
  try {
    await h.store.putEvent(source, envelope(), now, v2TierPolicy("free"));
    Date.now = () => now + 8 * V2_DAY_MS;
    await worker.scheduled({} as ScheduledController, { M2_EVENTS: h.database } as Env);
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_event_usage WHERE envelope_json IS NOT NULL").get()?.n, 0);
    assert.equal(h.sqlite.prepare("SELECT rolling_count FROM v2_usage_totals").get()?.rolling_count, 1);
    await h.store.applyEntitlement(claim(now + 8 * V2_DAY_MS), inboxId);
    await h.store.putEvent(source, envelope(2), now + 8 * V2_DAY_MS, v2TierPolicy("plus"));
    Date.now = () => now + 38 * V2_DAY_MS;
    await worker.scheduled({} as ScheduledController, { M2_EVENTS: h.database } as Env);
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_event_usage").get()?.n, 0);
  } finally { Date.now = originalNow; h.close(); }
});

test("expiry sweeps have a row bound, with indexed deadlines and exact 30-day usage expiry", async () => {
  const h = setup();
  try {
    for (let i = 0; i < 3; i++) await h.store.putEvent(source, envelope(i), now, v2TierPolicy("free"));
    assert.equal(await h.store.cleanupExpiredEvents(now + 7 * V2_DAY_MS, 2), 2);
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_event_usage WHERE envelope_json IS NOT NULL").get()?.n, 1);
    assert.equal((await h.store.getUsage(inboxId, now + 7 * V2_DAY_MS, v2TierPolicy("free"))).rolling30Days.accepted, 3);
    assert.equal((await h.store.getUsage(inboxId, now + 30 * V2_DAY_MS, v2TierPolicy("free"))).rolling30Days.accepted, 0);
  } finally { h.close(); }
});

test("downgrade shortens Plus recovery irreversibly without refunding usage", async () => {
  const h = setup();
  try {
    await h.store.applyEntitlement(claim(), inboxId);
    await h.store.putEvent(source, envelope(), now, v2TierPolicy("plus"));
    const day8 = now + 8 * V2_DAY_MS;
    await h.store.applyEntitlement(claim(day8, "revoked"), null);
    await h.store.applyEntitlement(claim(day8 + 1), inboxId);
    assert.equal((await h.store.listEvents(inboxId, day8 + 1, v2TierPolicy("plus"))).length, 0);
    assert.equal((await h.store.getUsage(inboxId, day8 + 1, v2TierPolicy("plus"))).rolling30Days.accepted, 1);
  } finally { h.close(); }
});

test("migration backfills existing deadlines and supports inserts from the previous Worker", () => {
  const h = setup(true);
  try {
    h.sqlite.prepare("INSERT INTO v2_event_usage VALUES (?, ?, ?, ?, ?)").run(inboxId, envelope().eventId, source.sourceId, now, JSON.stringify(envelope()));
    h.sqlite.exec(readFileSync(new URL("../migrations/0013_v152_recovery_expiry.sql", import.meta.url), "utf8"));
    assert.equal(h.sqlite.prepare("SELECT recovery_expires_at FROM v2_event_usage").get()?.recovery_expires_at, now + 7 * V2_DAY_MS);
    h.sqlite.prepare("INSERT INTO v2_event_usage (inbox_id, event_id, source_id, accepted_at, envelope_json) VALUES (?, ?, ?, ?, ?)").run(inboxId, envelope(2).eventId, source.sourceId, now, JSON.stringify(envelope(2)));
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_event_usage WHERE recovery_expires_at = ?").get(now + 7 * V2_DAY_MS)?.n, 2);
  } finally { h.close(); }
});

test("atomic D1 admission rejects snapshots invalidated by deletion, disablement, or rotation", async () => {
  for (const action of ["delete", "disable", "rotate"] as const) {
    const h = setup();
    try {
      if (action === "delete") await h.store.deleteSource(source.sourceId);
      if (action === "disable") await h.store.updateSourceEnabled(source.sourceId, false, now + 1);
      if (action === "rotate") await h.store.replaceSourceCredential(source.sourceId, "replacement_hash", now + 1);
      assert.deepEqual(await h.store.putEvent(source, envelope(), now + 2, v2TierPolicy("free")), { kind: "source_unavailable" }, action);
      assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_event_usage").get()?.n, 0, action);
    } finally { h.close(); }
  }
});

test("operator duplicate transactions preserve the first timestamp and never repeat reset after restore", async () => {
  const h = setup();
  try {
    await h.store.applyEntitlement(claim(), inboxId);
    assert.deepEqual((await Promise.all([h.store.applyEntitlementOperation(operation()), h.store.applyEntitlementOperation(operation(now + 1))])).sort(), ["applied", "idempotent"]);
    await h.store.applyEntitlement(claim(now + 2), inboxId);
    assert.equal(await h.store.applyEntitlementOperation(operation(now + 3)), "idempotent");
    assert.equal(await h.store.getEntitlementTier(inboxId, now + 3), "plus");
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n, occurred_at FROM v2_entitlement_operation_audit").get()?.n, 1);
    assert.equal(h.sqlite.prepare("SELECT occurred_at FROM v2_entitlement_operation_audit").get()?.occurred_at, now);
    assert.equal(await h.store.applyEntitlementOperation({ ...operation(now + 4), reasonCode: "different_reason" }), "idempotency_conflict");
  } finally { h.close(); }
});

test("expired suspension retries remain idempotent but new expired suspensions are rejected", async () => {
  const h = setup();
  try {
    await h.store.applyEntitlement(claim(), inboxId);
    const suspend: V2EntitlementOperation = { ...operation(), action: "suspend", expiresAt: now + 100 };
    assert.equal(await h.store.applyEntitlementOperation(suspend), "applied");
    assert.equal(await h.store.applyEntitlementOperation({ ...suspend, occurredAt: now + 101 }), "idempotent");
    assert.equal(await h.store.applyEntitlementOperation({ ...suspend, operationId: "123e4567-e89b-42d3-a456-426614174011", occurredAt: now + 101 }), "invalid_request");
  } finally { h.close(); }
});

test("notification, reconciliation, suspension, and restore moves enforce downgrade retention", async () => {
  for (const transition of ["notification", "reconciliation", "suspension", "move"] as const) {
    const h = setup();
    try {
      await h.store.applyEntitlement(claim(), inboxId);
      await h.store.putEvent(source, envelope(), now, v2TierPolicy("plus"));
      const day8 = now + 8 * V2_DAY_MS;
      if (transition === "notification") {
        await h.store.applyEntitlementNotification("123e4567-e89b-42d3-a456-426614174021", "REFUND", day8, claim(day8, "revoked"));
        await h.store.applyEntitlementNotification("123e4567-e89b-42d3-a456-426614174022", "REFUND_REVERSED", day8 + 1, claim(day8 + 1));
      } else if (transition === "reconciliation") {
        await h.store.reconcileEntitlement(claim(day8, "revoked"));
        await h.store.reconcileEntitlement(claim(day8 + 1));
      } else if (transition === "suspension") {
        await h.store.applyEntitlementOperation({ ...operation(day8), action: "suspend", expiresAt: day8 + 1 });
      } else {
        await h.store.createInbox({ inboxId: "audit_other_inbox_002", publicKey: "public", readCredentialHash: "other_hash", createdAt: now });
        await h.store.applyEntitlement(claim(day8), "audit_other_inbox_002");
        await h.store.applyEntitlement(claim(day8 + 1), inboxId);
      }
      assert.equal(await h.store.getEntitlementTier(inboxId, day8 + 2), "plus", transition);
      assert.equal((await h.store.listEvents(inboxId, day8 + 2, v2TierPolicy("plus"))).length, 0, transition);
      assert.equal((await h.store.getUsage(inboxId, day8 + 2, v2TierPolicy("plus"))).rolling30Days.accepted, 1, transition);
    } finally { h.close(); }
  }
});

test("downgrade applies the newest-100 cap even if Plus is restored before the next read", async () => {
  const h = setup();
  try {
    await h.store.applyEntitlement(claim(), inboxId);
    for (let index = 0; index < 101; index++) await h.store.putEvent(source, envelope(index), now + index, v2TierPolicy("plus"));
    await h.store.applyEntitlement(claim(now + 200, "revoked"), null);
    await h.store.applyEntitlement(claim(now + 201), inboxId);
    const retained = await h.store.listEvents(inboxId, now + 202, v2TierPolicy("plus"));
    assert.equal(retained.length, 100);
    assert.equal(retained.some((event) => event.eventId === envelope(0).eventId), false);
    assert.equal((await h.store.getUsage(inboxId, now + 202, v2TierPolicy("plus"))).rolling30Days.accepted, 101);
  } finally { h.close(); }
});

test("simultaneous restores trim the live departed Inbox instead of an earlier binding snapshot", async () => {
  const h = setup();
  try {
    const b = "audit_second_inbox_02";
    const c = "audit_third_inbox_003";
    for (const id of [b, c]) await h.store.createInbox({ inboxId: id, publicKey: "public", readCredentialHash: "hash", createdAt: now });
    await h.store.applyEntitlement(claim(), inboxId);
    // B has valid retained Plus data from an earlier entitlement. The first
    // concurrent restore replaces that entitlement; the second moves it onward.
    await h.store.applyEntitlement({ ...claim(), entitlementId: "audit_entitlement_BBBBBBBBBBBBBBB" }, b);
    h.sqlite.prepare("INSERT INTO v2_sources VALUES (?, ?, 'B', 'cli', 'original_hash', 1, ?, ?, NULL)").run("audit_source_B00001", b, now, now);
    const bSource = { ...source, sourceId: "audit_source_B00001", inboxId: b };
    await h.store.putEvent(bSource, { ...envelope(), inboxId: b, sourceId: bSource.sourceId }, now, v2TierPolicy("plus"));
    const day8 = now + 8 * V2_DAY_MS;
    await Promise.all([h.store.applyEntitlement(claim(day8), b), h.store.applyEntitlement(claim(day8), c)]);
    assert.equal(await h.store.getEntitlementTier(b, day8), "free");
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_event_usage WHERE inbox_id = ? AND envelope_json IS NOT NULL").get(b)?.n, 0);
    assert.equal((await h.store.getUsage(b, day8, v2TierPolicy("free"))).rolling30Days.accepted, 1);
  } finally { h.close(); }
});

test("admission uses the committed tier after a caller's Plus snapshot becomes stale", async () => {
  const h = setup();
  try {
    await h.store.applyEntitlement(claim(), inboxId);
    await h.store.applyEntitlement(claim(now + 1, "revoked"), null);
    assert.equal((await h.store.putEvent(source, envelope(), now + 2, v2TierPolicy("plus"))).kind, "inserted");
    assert.equal(h.sqlite.prepare("SELECT recovery_expires_at FROM v2_event_usage").get()?.recovery_expires_at, now + 2 + 7 * V2_DAY_MS);
    await h.store.cleanupExpiredEvents(now + 2 + 7 * V2_DAY_MS);
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_event_usage WHERE envelope_json IS NOT NULL").get()?.n, 0);
    // Free's rolling ceiling is also checked at the same SQL boundary.
    h.sqlite.prepare("UPDATE v2_usage_totals SET rolling_count = 1000 WHERE inbox_id = ?").run(inboxId);
    assert.equal((await h.store.putEvent(source, envelope(2), now + 3, v2TierPolicy("plus"))).kind, "quota_exceeded");
  } finally { h.close(); }
});

test("a Sandbox operator preflight cannot suspend a concurrently restored Production binding", async () => {
  const h = setup();
  try {
    await h.store.applyEntitlement(claim(), inboxId);
    const originalBatch = h.database.batch.bind(h.database);
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    let pause = true;
    h.database.batch = async (...args) => {
      if (pause) { pause = false; reached(); await gate; }
      return originalBatch(...args);
    };
    const pending = h.store.applyEntitlementOperation({ ...operation(now + 1), action: "suspend" });
    await waiting;
    await h.store.applyEntitlement({ ...claim(now + 2), entitlementId: "audit_production_AAAAAAAAAAAAAAAA", environment: "production" }, inboxId);
    release();
    assert.equal(await pending, "environment_mismatch");
    assert.equal(await h.store.getEntitlementTier(inboxId, now + 3), "plus");
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_entitlement_operation_audit").get()?.n, 0);
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_entitlement_controls").get()?.n, 0);
  } finally { h.close(); }
});

test("stale Free admission and history reads never prune newly active Plus history", async () => {
  const h = setup();
  try {
    const staleFree = v2TierPolicy("free");
    await h.store.applyEntitlement(claim(), inboxId);
    for (let index = 0; index < 101; index++) await h.store.putEvent(source, envelope(index), now + index, v2TierPolicy("plus"));
    await h.store.putEvent(source, envelope(102), now + 102, staleFree);
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_event_usage WHERE envelope_json IS NOT NULL").get()?.n, 102);
    assert.equal((await h.store.listEvents(inboxId, now + 8 * V2_DAY_MS, staleFree)).length, 100);
    assert.equal(h.sqlite.prepare("SELECT COUNT(*) AS n FROM v2_event_usage WHERE envelope_json IS NOT NULL").get()?.n, 102);
    assert.equal((await h.store.listEvents(inboxId, now + 8 * V2_DAY_MS, v2TierPolicy("plus"))).length, 102);
  } finally { h.close(); }
});
