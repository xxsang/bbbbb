import { vendorEvent } from "../src/v2/vendor-event.js";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import QRCode from "qrcode";
import {
  generateProtocolV2KeyPair,
  openProtocolV2Envelope,
  sealProtocolV2Event,
  type ProtocolV2Envelope,
  type V2Tier,
} from "@bbbbbapp/protocol";
import { createV2HttpSourceHandler } from "../src/v2/http-source-handler.js";
import type { V2HttpSourceHandlerDependencies } from "../src/v2/http-source-handler.js";
import { AppleTransactionVerificationError, type V2VerifiedAppleNotification, type V2VerifiedAppleTransaction } from "../src/v2/apple-store-verifier.js";
import { MemoryV2SourceStore } from "../src/v2/memory-source-store.js";

const relay = "https://relay.example";
const inboxId = "inbox_primary_0001";
const readCredential = "read_credential_that_is_long_enough_0001";
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");

type EntitlementDependencies = Pick<V2HttpSourceHandlerDependencies, "verifyEntitlementTransaction" | "verifyEntitlementNotification" | "deriveEntitlementId" | "authorizeEntitlementOperator">;

async function harness(tier: V2Tier = "free", entitlement?: EntitlementDependencies) {
  const store = new MemoryV2SourceStore();
  const logs: Record<string, unknown>[] = [];
  const notifications: string[] = [];
  const deferred: Promise<void>[] = [];
  let now = Date.parse("2026-07-19T08:00:00Z");
  const handler = createV2HttpSourceHandler({
    store,
    now: () => now,
    randomBytes: (length) => randomBytes(length),
    randomUUID,
    hash: async (value) => digest(value),
    equal: (left, right) => left === right,
    validateTransferRecipientKey: async (value) => value === "K".repeat(600),
    encryptTransferURL: async (_recipientPublicKey, sourceURL) => Buffer.from(sourceURL).toString("base64url"),
    notify: async (id) => { notifications.push(id); },
    defer: (promise) => { deferred.push(promise); },
    log: (entry) => { logs.push(entry); },
    resolveTier: tier === "plus"
      ? async () => tier
      : (requestedInboxId, requestedAt) => store.getEntitlementTier(requestedInboxId, requestedAt),
    ...(entitlement ?? {}),
  });
  const request = (path: string, init: RequestInit = {}) => handler(new Request(`${relay}${path}`, init));
  const keys = await generateProtocolV2KeyPair();
  const inboxResponse = await request("/v2/inboxes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ inboxId, publicKey: keys.publicKey, readCredential }) });
  assert.equal(inboxResponse.status, 201);
  return { store, logs, notifications, deferred, keys, request, setNow: (value: number) => { now = value; } };
}

test("entitlement verification is read-authorized, replay-safe, movable, revocable, and secret-safe", async () => {
  let verified: V2VerifiedAppleTransaction = {
    originalTransactionId: "2000000000000001",
    status: "active",
    stateChangedAt: Date.parse("2026-07-19T07:59:00Z"),
    environment: "xcode",
  };
  const value = await harness("free", {
    verifyEntitlementTransaction: async () => verified,
    deriveEntitlementId: async () => "derived_entitlement_AAAAAAAAAAAAA",
  });
  const path = `/v2/inboxes/${inboxId}/entitlement/verify`;
  const body = JSON.stringify({ version: 2, signedTransaction: "header.payload.signature" });
  assert.equal((await value.request(path, { method: "POST", headers: { "content-type": "application/json" }, body })).status, 401);
  const first = await value.request(path, { method: "POST", headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" }, body });
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.deepEqual(await first.json(), { version: 2, state: "plus" });
  assert.equal(await value.store.getEntitlementTier(inboxId), "plus");
  assert.deepEqual((await (await value.request(`/v2/inboxes/${inboxId}/usage`, { headers: { authorization: `Bearer ${readCredential}` } })).json() as { recovery: unknown }).recovery, {
    maximumEvents: 500,
    maximumAgeDays: 30,
  });
  assert.deepEqual(await (await value.request(path, { method: "POST", headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" }, body })).json(), { version: 2, state: "plus" });

  const secondInbox = "inbox_secondary_0002";
  const secondCredential = "read_credential_that_is_long_enough_0002";
  await value.store.createInbox({ inboxId: secondInbox, publicKey: value.keys.publicKey, readCredentialHash: digest(secondCredential), createdAt: 1 });
  const moved = await value.request(`/v2/inboxes/${secondInbox}/entitlement/verify`, { method: "POST", headers: { authorization: `Bearer ${secondCredential}`, "content-type": "application/json" }, body });
  assert.deepEqual(await moved.json(), { version: 2, state: "plus" });
  assert.equal(await value.store.getEntitlementTier(inboxId), "free");

  verified = { ...verified, status: "revoked", stateChangedAt: Date.parse("2026-07-19T08:00:00Z") };
  const revoked = await value.request(`/v2/inboxes/${secondInbox}/entitlement/verify`, { method: "POST", headers: { authorization: `Bearer ${secondCredential}`, "content-type": "application/json" }, body });
  assert.deepEqual(await revoked.json(), { version: 2, state: "free" });
  assert.deepEqual((await (await value.request(`/v2/inboxes/${secondInbox}/usage`, { headers: { authorization: `Bearer ${secondCredential}` } })).json() as { recovery: unknown }).recovery, {
    maximumEvents: 100,
    maximumAgeDays: 7,
  });
  const evidence = JSON.stringify(value.logs);
  assert.equal(evidence.includes("2000000000000001"), false);
  assert.equal(evidence.includes("derived_entitlement"), false);
  assert.equal(evidence.includes("header.payload.signature"), false);
});

test("entitlement verification fails closed when absent, invalid, or retryable", async () => {
  const unavailable = await harness();
  const init = { method: "POST", headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" }, body: JSON.stringify({ version: 2, signedTransaction: "header.payload.signature" }) };
  assert.equal((await unavailable.request(`/v2/inboxes/${inboxId}/entitlement/verify`, init)).status, 503);

  const retryable = await harness("free", {
    verifyEntitlementTransaction: async () => { throw new AppleTransactionVerificationError("retryable"); },
    deriveEntitlementId: async () => "derived_entitlement_AAAAAAAAAAAAA",
  });
  assert.deepEqual(await (await retryable.request(`/v2/inboxes/${inboxId}/entitlement/verify`, init)).json(), { error: "verification_unavailable" });
  const invalid = await retryable.request(`/v2/inboxes/${inboxId}/entitlement/verify`, { ...init, body: JSON.stringify({ version: 2, signedTransaction: "invalid" }) });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "invalid_transaction" });
});

test("verified App Store notifications revoke once, reject stale transitions, and retain no signed payload", async () => {
  let notification: V2VerifiedAppleNotification = {
    notificationUUID: "123e4567-e89b-42d3-a456-426614174001",
    notificationType: "REFUND",
    transaction: {
      originalTransactionId: "2000000000000001",
      status: "revoked",
      stateChangedAt: Date.parse("2026-07-19T08:00:00Z"),
      environment: "xcode",
    },
  };
  const value = await harness("free", {
    verifyEntitlementNotification: async () => notification,
    deriveEntitlementId: async () => "derived_entitlement_AAAAAAAAAAAAA",
  });
  await value.store.applyEntitlement({
    entitlementId: "derived_entitlement_AAAAAAAAAAAAA",
    productId: "org.shenren.bbbbb.plus",
    environment: "xcode",
    status: "active",
    stateChangedAt: Date.parse("2026-07-19T07:59:00Z"),
    verifiedAt: Date.parse("2026-07-19T07:59:30Z"),
  }, inboxId);
  assert.equal(await value.store.getEntitlementTier(inboxId), "plus");
  const request = () => value.request("/v2/app-store/notifications", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ signedPayload: "header.payload.signature" }),
  });
  const first = await request();
  assert.equal(first.status, 204);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(await value.store.getEntitlementTier(inboxId), "free");
  assert.equal(value.store.entitlementNotifications.size, 1);
  assert.equal((await request()).status, 204);
  assert.equal(value.store.entitlementNotifications.size, 1);

  notification = {
    ...notification,
    notificationUUID: "123e4567-e89b-42d3-a456-426614174002",
    transaction: { ...notification.transaction!, stateChangedAt: Date.parse("2026-07-19T07:58:00Z") },
  };
  assert.equal((await request()).status, 204);
  assert.equal(value.store.entitlements.get("derived_entitlement_AAAAAAAAAAAAA")?.stateChangedAt, Date.parse("2026-07-19T08:00:00Z"));

  notification = {
    notificationUUID: "123e4567-e89b-42d3-a456-426614174003",
    notificationType: "TEST",
    transaction: null,
  };
  assert.equal((await request()).status, 204);
  assert.equal(value.store.entitlementNotifications.size, 3);
  const evidence = JSON.stringify({ logs: value.logs, notifications: [...value.store.entitlementNotifications.values()] });
  for (const forbidden of ["header.payload.signature", "2000000000000001", "derived_entitlement"]) assert.equal(evidence.includes(forbidden), false);
});

test("App Store notification endpoint fails closed for invalid, unavailable, and retryable verification", async () => {
  const body = JSON.stringify({ signedPayload: "header.payload.signature" });
  const unavailable = await harness();
  assert.equal((await unavailable.request("/v2/app-store/notifications", { method: "POST", headers: { "content-type": "application/json" }, body })).status, 503);
  const retryable = await harness("free", {
    verifyEntitlementNotification: async () => { throw new AppleTransactionVerificationError("retryable"); },
    deriveEntitlementId: async () => "derived_entitlement_AAAAAAAAAAAAA",
  });
  await retryable.store.applyEntitlement({
    entitlementId: "derived_entitlement_AAAAAAAAAAAAA",
    productId: "org.shenren.bbbbb.plus",
    environment: "xcode",
    status: "active",
    stateChangedAt: Date.parse("2026-07-19T07:59:00Z"),
    verifiedAt: Date.parse("2026-07-19T07:59:30Z"),
  }, inboxId);
  assert.equal((await retryable.request("/v2/app-store/notifications", { method: "POST", headers: { "content-type": "application/json" }, body })).status, 503);
  assert.equal(await retryable.store.getEntitlementTier(inboxId), "plus");
  assert.equal((await retryable.request("/v2/app-store/notifications", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signedPayload: "invalid" }) })).status, 400);
});

test("operator entitlement controls are authenticated, audited, and Sandbox-reset only", async () => {
  const value = await harness("free", {
    authorizeEntitlementOperator: async (token) => token === "operator_key_that_is_long_enough_0001" ? "operator_fingerprint_000000000001" : null,
  });
  await value.store.applyEntitlement({
    entitlementId: "derived_entitlement_AAAAAAAAAAAAA",
    productId: "org.shenren.bbbbb.plus",
    environment: "sandbox",
    status: "active",
    stateChangedAt: Date.parse("2026-07-19T07:59:00Z"),
    verifiedAt: Date.parse("2026-07-19T07:59:30Z"),
  }, inboxId);
  const path = "/v2/operator/entitlements";
  const body = JSON.stringify({ version: 1, action: "sandbox_reset", environment: "sandbox", inboxId, reason: "repeat_purchase_test" });
  const init = (authorization?: string, overrideBody = body): RequestInit => ({
    method: "POST",
    headers: {
      ...(authorization ? { authorization: `Bearer ${authorization}` } : {}),
      "content-type": "application/json",
      "idempotency-key": "123e4567-e89b-42d3-a456-426614174010",
    },
    body: overrideBody,
  });
  assert.equal((await value.request(path, init())).status, 401);
  assert.equal((await value.request(path, init("wrong_operator_key_that_is_long_enough"))).status, 401);
  assert.equal((await value.request(path, init("operator_key_that_is_long_enough_0001", "{"))).status, 400);
  assert.equal((await value.request(path, init("operator_key_that_is_long_enough_0001", JSON.stringify({
    version: 1, action: "resume", environment: "sandbox", inboxId, reason: "review_complete", expiresAt: "2026-07-20T08:00:00.000Z",
  })))).status, 400);
  const invalidProduction = await value.request(path, init("operator_key_that_is_long_enough_0001", JSON.stringify({
    version: 1, action: "sandbox_reset", environment: "production", inboxId, reason: "repeat_purchase_test",
  })));
  assert.equal(invalidProduction.status, 400);
  const reset = await value.request(path, init("operator_key_that_is_long_enough_0001"));
  assert.deepEqual(await reset.json(), { version: 1, result: "applied" });
  assert.equal(await value.store.getEntitlementTier(inboxId), "free");
  assert.equal(value.store.entitlementOperationAudit.size, 1);
  value.setNow(Date.parse("2026-07-19T08:00:01Z"));
  assert.deepEqual(await (await value.request(path, init("operator_key_that_is_long_enough_0001"))).json(), { version: 1, result: "idempotent" });
  const conflict = await value.request(path, init("operator_key_that_is_long_enough_0001", JSON.stringify({
    version: 1, action: "sandbox_reset", environment: "sandbox", inboxId, reason: "different_reason",
  })));
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "idempotency_conflict" });
  const evidence = JSON.stringify(value.logs);
  assert.equal(evidence.includes(inboxId), false);
  assert.equal(evidence.includes("operator_key"), false);
});

test("usage is Inbox-authorized and reflects only the relay-resolved tier", async () => {
  const value = await harness("plus");
  const unauthorized = await value.request(`/v2/inboxes/${inboxId}/usage`);
  assert.equal(unauthorized.status, 401);
  const response = await value.request(`/v2/inboxes/${inboxId}/usage`, { headers: { authorization: `Bearer ${readCredential}` } });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    version: 2,
    tier: "plus",
    rolling30Days: { accepted: 0, limit: 10_000, nextReleaseAt: null },
    burst: { limit: 20 },
    recovery: { maximumEvents: 500, maximumAgeDays: 30 },
  });
});

test("authenticated burst attempts aggregate by Inbox across Sources and invalid bodies still count", async () => {
  const value = await harness();
  const first = await createSource(value);
  const second = await createSource(value);
  const urls = [new URL(first.sourceURL), new URL(second.sourceURL)];
  for (let index = 0; index < 20; index += 1) {
    const url = urls[index % 2]!;
    const response = await value.request(url.pathname + url.search, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{invalid-json",
    });
    assert.equal(response.status, 400);
  }
  const url = urls[0]!;
  const rejected = await value.request(url.pathname + url.search, { method: "POST" });
  assert.equal(rejected.status, 429);
  assert.deepEqual(await rejected.json(), {
    error: "inbox_quota_exceeded",
    scope: "burst",
    retryAt: "2026-07-19T08:01:00.000Z",
  });
  assert.equal(rejected.headers.get("retry-after"), "60");
  assert.equal(value.store.events.size, 0);
  assert.equal(value.notifications.length, 0);
});

async function createCliSource(value: Awaited<ReturnType<typeof harness>>) {
  const sessionResponse = await value.request("/v2/cli-sources/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceName: "Encrypted builds" }) });
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json() as { sessionId: string; setupSecret: string; claimURL: string };
  const claimSecret = new URL(session.claimURL).searchParams.get("secret");
  assert.ok(claimSecret);
  const claimResponse = await value.request(`/v2/add-source/sessions/${session.sessionId}/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ claimSecret }) });
  assert.equal(claimResponse.status, 200);
  assert.equal((await claimResponse.json() as { method: string }).method, "cli");
  const approval = await value.request(`/v2/add-source/sessions/${session.sessionId}/approve`, { method: "POST", headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" }, body: JSON.stringify({ inboxId, claimSecret }) });
  assert.equal(approval.status, 204);
  assert.equal(approval.headers.get("cache-control"), "no-store");
  assert.match(approval.headers.get("x-bbbbb-source-id") ?? "", /^[A-Za-z0-9_-]{16,128}$/u);
  assert.equal(await approval.text(), "");
  const response = await value.request(`/v2/add-source/sessions/${session.sessionId}`, { headers: { authorization: `Bearer ${session.setupSecret}` } });
  assert.equal(response.status, 200);
  return await response.json() as {
    source: { sourceId: string; name: string; method: string };
    profile: { version: number; relay: string; inboxId: string; sourceId: string; source: string; inboxPublicKey: string; writeCredential: string };
  };
}

async function createSource(value: Awaited<ReturnType<typeof harness>>) {
  const sessionResponse = await value.request("/v2/add-source/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceName: "MacBook builds" }) });
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json() as { sessionId: string; setupSecret: string; claimURL: string; code: string };
  const claimURL = new URL(session.claimURL);
  const claimSecret = claimURL.searchParams.get("secret");
  assert.ok(claimSecret);
  const claim = await value.request(`/v2/add-source/sessions/${session.sessionId}/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ claimSecret }) });
  assert.equal(claim.status, 200);
  const claimed = await claim.json() as Record<string, unknown>;
  assert.deepEqual({ ...claimed, expiresAt: "<bounded>" }, {
    version: 2,
    sessionId: session.sessionId,
    sourceName: "MacBook builds",
    method: "http",
    trust: "This Source can send activity to your private inbox.",
    expiresAt: "<bounded>",
  });
  const sourceCountBeforeApproval = value.store.sources.size;
  const approval = await value.request(`/v2/add-source/sessions/${session.sessionId}/approve`, { method: "POST", headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" }, body: JSON.stringify({ inboxId, claimSecret }) });
  assert.equal(approval.status, 204);
  const pendingSourceId = approval.headers.get("x-bbbbb-source-id");
  assert.match(pendingSourceId ?? "", /^[A-Za-z0-9_-]{16,128}$/u);
  assert.equal(approval.headers.get("cache-control"), "no-store");
  assert.equal(await approval.text(), "");
  assert.equal(value.store.sources.size, sourceCountBeforeApproval);
  assert.equal(value.store.sessions.get(session.sessionId)?.sourceId, pendingSourceId);
  const handoff = await value.request(`/v2/add-source/sessions/${session.sessionId}`, { headers: { authorization: `Bearer ${session.setupSecret}` } });
  assert.equal(handoff.status, 200);
  const result = await handoff.json() as { sourceURL: string; source: { sourceId: string; name: string } };
  assert.equal(result.source.name, "MacBook builds");
  assert.equal((await value.request(`/v2/add-source/sessions/${session.sessionId}`, { headers: { authorization: `Bearer ${session.setupSecret}` } })).status, 200);
  return { ...result, session };
}

test("terminal QR is opt-in and encodes the same Add Source claim", async () => {
  const { request } = await harness();
  for (const terminal of [false, true]) {
    const response = await request("/v2/add-source/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", ...(terminal ? { "x-bbbbb-qr": "terminal" } : {}) },
      body: JSON.stringify({ sourceName: "Coding agent" }),
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const session = await response.json() as { claimURL: string; terminalQR?: string };
    if (!terminal) {
      assert.equal(session.terminalQR, undefined);
      continue;
    }
    const { size, data } = QRCode.create(session.claimURL).modules;
    const rows = session.terminalQR!.split("\n");
    assert.equal(rows.length, size + 8);
    const modules = rows.slice(4, -4).map(row => row.slice(8, -8)).join("");
    assert.equal(modules, Array.from(data, bit => bit ? "██" : "  ").join(""));
  }
});

test("five-minute session claims, approves, and issues one hash-only HTTP Source URL", async () => {
  const value = await harness();
  const created = await createSource(value);
  const raw = JSON.stringify({ sources: [...value.store.sources.values()], sessions: [...value.store.sessions.values()] });
  const credential = new URL(created.sourceURL).searchParams.get("key");
  assert.ok(credential);
  assert.equal(raw.includes(credential), false);
  assert.equal(value.logs.some((entry) => JSON.stringify(entry).includes(credential)), false);
  const second = await value.request(`/v2/add-source/sessions/${created.session.sessionId}`, { headers: { authorization: `Bearer ${created.session.setupSecret}` } });
  assert.deepEqual(await second.json(), { version: 2, state: "consumed", expiresAt: "2026-07-19T08:10:00.000Z" });
});

test("iPhone approval can revise the requested Source name before credential collection", async () => {
  const value = await harness();
  const sessionResponse = await value.request("/v2/add-source/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sourceName: "Agent proposal" }),
  });
  const session = await sessionResponse.json() as { sessionId: string; setupSecret: string; claimURL: string };
  const claimSecret = new URL(session.claimURL).searchParams.get("secret");
  assert.ok(claimSecret);

  const approval = await value.request(`/v2/add-source/sessions/${session.sessionId}/approve`, {
    method: "POST",
    headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" },
    body: JSON.stringify({ inboxId, sourceName: "Personal Mac", claimSecret }),
  });
  assert.equal(approval.status, 204);
  assert.equal(value.store.sessions.get(session.sessionId)?.sourceName, "Personal Mac");

  const handoff = await value.request(`/v2/add-source/sessions/${session.sessionId}`, {
    headers: { authorization: `Bearer ${session.setupSecret}` },
  });
  assert.equal(handoff.status, 200);
  assert.equal((await handoff.json() as { source: { name: string } }).source.name, "Personal Mac");
});

test("approval reveals only one pending Source ID and concurrent collection creates one Source", async () => {
  const value = await harness();
  const sessionResponse = await value.request("/v2/add-source/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sourceName: "Concurrent requester" }),
  });
  const session = await sessionResponse.json() as {
    sessionId: string;
    setupSecret: string;
    claimURL: string;
  };
  const claimSecret = new URL(session.claimURL).searchParams.get("secret");
  assert.ok(claimSecret);
  const approval = await value.request(`/v2/add-source/sessions/${session.sessionId}/approve`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${readCredential}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ inboxId, claimSecret }),
  });
  const pendingSourceId = approval.headers.get("x-bbbbb-source-id");
  assert.match(pendingSourceId ?? "", /^[A-Za-z0-9_-]{16,128}$/u);
  assert.equal(value.store.sources.size, 0);

  const polls = await Promise.all([
    value.request(`/v2/add-source/sessions/${session.sessionId}`, {
      headers: { authorization: `Bearer ${session.setupSecret}` },
    }),
    value.request(`/v2/add-source/sessions/${session.sessionId}`, {
      headers: { authorization: `Bearer ${session.setupSecret}` },
    }),
  ]);
  const bodies = await Promise.all(polls.map((response) => response.text()));
  assert.equal(bodies.filter((body) => body.includes("\"sourceURL\"")).length, 1);
  assert.equal(value.store.sources.size, 1);
  assert.ok(pendingSourceId);
  assert.equal((await value.store.getSource(pendingSourceId))?.sourceId, pendingSourceId);

  const serialized = JSON.stringify({
    logs: value.logs,
    sessions: [...value.store.sessions.values()],
    sources: [...value.store.sources.values()],
  });
  const completed = bodies.find((body) => body.includes("\"sourceURL\""));
  assert.ok(completed);
  const credential = new URL((JSON.parse(completed) as { sourceURL: string }).sourceURL)
    .searchParams.get("key");
  assert.ok(credential);
  assert.equal(serialized.includes(credential), false);
});

test("failed, expired, cancelled, replayed, and rate-limited requests never reveal a Source ID", async () => {
  const value = await harness();
  const create = async (name: string) => {
    const response = await value.request("/v2/add-source/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceName: name }),
    });
    return await response.json() as {
      sessionId: string;
      setupSecret: string;
      claimURL: string;
    };
  };

  const wrong = await create("Wrong approval");
  const wrongSecret = new URL(wrong.claimURL).searchParams.get("secret");
  assert.ok(wrongSecret);
  const unauthorized = await value.request(`/v2/add-source/sessions/${wrong.sessionId}/approve`, {
    method: "POST",
    headers: {
      authorization: "Bearer wrong_credential_that_is_long_enough_0001",
      "content-type": "application/json",
    },
    body: JSON.stringify({ inboxId, claimSecret: wrongSecret }),
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("x-bbbbb-source-id"), null);

  const cancelled = await create("Cancelled approval");
  assert.equal((await value.request(`/v2/add-source/sessions/${cancelled.sessionId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${cancelled.setupSecret}` },
  })).status, 204);
  const cancelledApproval = await value.request(`/v2/add-source/sessions/${cancelled.sessionId}/approve`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${readCredential}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      inboxId,
      claimSecret: new URL(cancelled.claimURL).searchParams.get("secret"),
    }),
  });
  assert.equal(cancelledApproval.status, 404);
  assert.equal(cancelledApproval.headers.get("x-bbbbb-source-id"), null);

  const expired = await create("Expired approval");
  value.setNow(Date.parse("2026-07-19T08:10:00.001Z"));
  const expiredApproval = await value.request(`/v2/add-source/sessions/${expired.sessionId}/approve`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${readCredential}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      inboxId,
      claimSecret: new URL(expired.claimURL).searchParams.get("secret"),
    }),
  });
  assert.equal(expiredApproval.status, 404);
  assert.equal(expiredApproval.headers.get("x-bbbbb-source-id"), null);

  value.setNow(Date.parse("2026-07-19T08:00:00Z"));
  const replayed = await create("Replay approval");
  const replaySecret = new URL(replayed.claimURL).searchParams.get("secret");
  assert.ok(replaySecret);
  const approvalInit = {
    method: "POST",
    headers: {
      authorization: `Bearer ${readCredential}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ inboxId, claimSecret: replaySecret }),
  };
  const firstApproval = await value.request(
    `/v2/add-source/sessions/${replayed.sessionId}/approve`,
    approvalInit
  );
  assert.equal(firstApproval.status, 204);
  assert.ok(firstApproval.headers.get("x-bbbbb-source-id"));
  const replayApproval = await value.request(
    `/v2/add-source/sessions/${replayed.sessionId}/approve`,
    approvalInit
  );
  assert.equal(replayApproval.status, 409);
  assert.equal(replayApproval.headers.get("x-bbbbb-source-id"), null);

  let rateLimited: Response | undefined;
  for (let index = 0; index < 9; index += 1) {
    rateLimited = await value.request("/v2/add-source/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceName: `Rate limit ${index}` }),
    });
  }
  assert.equal(rateLimited?.status, 429);
  assert.equal(rateLimited?.headers.get("x-bbbbb-source-id"), null);
});

test("CLI Source approval issues one write-only public-key profile and accepts only sealed events", async () => {
  const value = await harness();
  const created = await createCliSource(value);
  assert.equal(created.source.method, "cli");
  assert.deepEqual({ ...created.profile, inboxPublicKey: "<public>", writeCredential: "<secret>" }, {
    version: 2,
    relay,
    inboxId,
    sourceId: created.source.sourceId,
    source: "Encrypted builds",
    inboxPublicKey: "<public>",
    writeCredential: "<secret>",
  });
  assert.equal(created.profile.inboxPublicKey, value.keys.publicKey);
  const stored = JSON.stringify({ sources: [...value.store.sources.values()], sessions: [...value.store.sessions.values()] });
  assert.equal(stored.includes(created.profile.writeCredential), false);
  assert.equal("readCredential" in created.profile, false);
  assert.equal("privateKey" in created.profile, false);

  const event = {
    version: 2,
    eventId: "018f6f18-7f2f-7d3d-a932-70a79fbe31a4",
    sourceId: created.profile.sourceId,
    source: created.profile.source,
    sourceMethod: "cli",
    category: "activity",
    label: "Succeeded",
    occurredAt: "2026-07-19T08:00:00.000Z",
    work: "Run encrypted checks",
    message: "All checks passed",
  } as const;
  const envelope = await sealProtocolV2Event(event, inboxId, created.profile.inboxPublicKey);
  const sourcePath = `/v2/sources/${created.profile.sourceId}/events`;
  const headers = { authorization: `Bearer ${created.profile.writeCredential}`, "content-type": "application/json" };
  assert.equal((await value.request(sourcePath, { headers })).status, 204);
  const accepted = await value.request(sourcePath, { method: "POST", headers, body: JSON.stringify(envelope) });
  assert.deepEqual(await accepted.json(), { accepted: true, duplicate: false, eventId: event.eventId });
  const duplicate = await value.request(sourcePath, { method: "POST", headers, body: JSON.stringify(envelope) });
  assert.deepEqual(await duplicate.json(), { accepted: true, duplicate: true, eventId: event.eventId });
  assert.equal((await value.request(sourcePath, { method: "POST", headers, body: JSON.stringify({ work: event.work }) })).status, 400);
  const retained = JSON.stringify([...value.store.events.values()].map((events) => [...events.values()]));
  assert.equal(retained.includes(event.work), false);
  assert.equal(retained.includes(event.message), false);
  const history = await value.request(`/v2/inboxes/${inboxId}/events`, { headers: { authorization: `Bearer ${readCredential}` } });
  const decoded = await Promise.all(((await history.json()) as { events: ProtocolV2Envelope[] }).events.map((item) => openProtocolV2Envelope(item, value.keys.privateKey)));
  assert.deepEqual(decoded, [event]);

  const testPath = `/v2/inboxes/${inboxId}/sources/${created.source.sourceId}/test`;
  assert.equal((await value.request(testPath, { method: "POST", headers: { authorization: `Bearer ${readCredential}` } })).status, 202);
  const afterTest = await value.request(`/v2/inboxes/${inboxId}/events`, { headers: { authorization: `Bearer ${readCredential}` } });
  const tested = await Promise.all(((await afterTest.json()) as { events: ProtocolV2Envelope[] }).events.map((item) => openProtocolV2Envelope(item, value.keys.privateKey)));
  assert.equal(tested.find((item) => item.work === "Setup test")?.sourceMethod, "cli");
});

test("encrypted history paginates the complete Plus allowance with bounded cursors", async () => {
  const value = await harness("plus");
  const acceptedAt = Date.parse("2026-07-19T07:00:00Z");
  const entries = new Map<string, { envelope: ProtocolV2Envelope; acceptedAt: number; recoveryExpiresAt: number }>();
  for (let index = 0; index < 120; index += 1) {
    const eventId = `018f6f18-7f2f-7d3d-a932-${index.toString(16).padStart(12, "0")}`;
    entries.set(eventId, {
      acceptedAt: acceptedAt + index,
      recoveryExpiresAt: acceptedAt + 30 * 86_400_000,
      envelope: {
        version: 2,
        eventId,
        inboxId,
        sourceId: "source_history_0001",
        suite: "DHKEM-P256-HKDF-SHA256/HKDF-SHA256/AES-128-GCM",
        enc: "bounded",
        ciphertext: "bounded",
      },
    });
  }
  value.store.events.set(inboxId, entries);

  const collected = new Set<string>();
  let cursor: string | null = null;
  const pageSizes: number[] = [];
  do {
    const suffix = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
    const response = await value.request(`/v2/inboxes/${inboxId}/events${suffix}`, {
      headers: { authorization: `Bearer ${readCredential}` },
    });
    assert.equal(response.status, 200);
    const page = await response.json() as { events: ProtocolV2Envelope[]; nextCursor?: string };
    pageSizes.push(page.events.length);
    for (const event of page.events) collected.add(event.eventId);
    cursor = page.nextCursor ?? null;
  } while (cursor !== null);

  assert.deepEqual(pageSizes, [50, 50, 20]);
  assert.equal(collected.size, 120);
  assert.equal((await value.request(`/v2/inboxes/${inboxId}/events?cursor=invalid`, {
    headers: { authorization: `Bearer ${readCredential}` },
  })).status, 400);
});

test("same-phone code is claimable and approvable only with inbox authority", async () => {
  const value = await harness();
  const response = await value.request("/v2/add-source/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceName: "Same phone" }) });
  const session = await response.json() as { sessionId: string; setupSecret: string; code: string };
  const claim = await value.request("/v2/add-source/claims", { method: "POST", headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" }, body: JSON.stringify({ inboxId, code: session.code }) });
  assert.equal(claim.status, 200);
  assert.equal((await claim.json() as { sourceName: string }).sourceName, "Same phone");
  const unauthorized = await value.request(`/v2/add-source/sessions/${session.sessionId}/approve`, { method: "POST", headers: { authorization: "Bearer wrong_credential_that_is_long_enough_0001", "content-type": "application/json" }, body: JSON.stringify({ inboxId, code: session.code }) });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("x-bbbbb-source-id"), null);
  const approval = await value.request(`/v2/add-source/sessions/${session.sessionId}/approve`, { method: "POST", headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" }, body: JSON.stringify({ inboxId, code: session.code }) });
  assert.equal(approval.status, 204);
  assert.match(approval.headers.get("x-bbbbb-source-id") ?? "", /^[A-Za-z0-9_-]{16,128}$/u);
  assert.equal((await value.request(`/v2/add-source/sessions/${session.sessionId}`, { headers: { authorization: `Bearer ${session.setupSecret}` } })).status, 200);
});

test("one-use Source transfer rotates the credential and stores only receiver ciphertext", async () => {
  const value = await harness();
  const created = await createSource(value);
  const oldURL = new URL(created.sourceURL);
  const createTransfer = await value.request("/v2/source-transfers/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipientPublicKey: "K".repeat(600), receiverLabel: "Work browser" }),
  });
  assert.equal(createTransfer.status, 201);
  const transfer = await createTransfer.json() as {
    sessionId: string;
    code: string;
    receiverSecret: string;
    claimURL: string;
  };
  assert.equal(createTransfer.headers.get("x-bbbbb-session"), transfer.sessionId);
  assert.equal(createTransfer.headers.get("x-bbbbb-code"), transfer.code);
  assert.equal(createTransfer.headers.get("x-bbbbb-receiver-secret"), transfer.receiverSecret);
  const claimSecret = new URL(transfer.claimURL).searchParams.get("secret");
  assert.ok(claimSecret);

  const claim = await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ claimSecret }),
  });
  assert.equal(claim.status, 200);
  assert.equal((await claim.json() as { receiverLabel: string }).receiverLabel, "Work browser");

  const unauthorized = await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}/complete`, {
    method: "POST",
    headers: { authorization: "Bearer wrong_read_credential_that_is_long_enough", "content-type": "application/json" },
    body: JSON.stringify({ inboxId, sourceId: created.source.sourceId, claimSecret }),
  });
  assert.equal(unauthorized.status, 401);

  const complete = await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}/complete`, {
    method: "POST",
    headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" },
    body: JSON.stringify({ inboxId, sourceId: created.source.sourceId, claimSecret }),
  });
  assert.equal(complete.status, 204);
  assert.equal((await value.request(oldURL.pathname + oldURL.search, { method: "POST" })).status, 401);
  assert.equal((await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${transfer.receiverSecret}` },
  })).status, 409);

  const stored = JSON.stringify([...value.store.transferSessions.values()]);
  assert.equal(stored.includes(created.sourceURL), false);
  assert.equal(JSON.stringify(value.logs).includes(created.sourceURL), false);
  assert.equal((await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}`, {
    headers: { authorization: "Bearer wrong_receiver_secret_that_is_long_enough" },
  })).status, 401);

  const handoff = await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}`, {
    headers: { authorization: `Bearer ${transfer.receiverSecret}` },
  });
  assert.equal(handoff.status, 200);
  const ciphertext = (await handoff.json() as { ciphertext: string }).ciphertext;
  const nextURL = new URL(Buffer.from(ciphertext, "base64url").toString());
  assert.equal(nextURL.origin, relay);
  assert.equal((await value.request(nextURL.pathname + nextURL.search, { method: "POST" })).status, 202);
  assert.equal((await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}`, {
    headers: { authorization: `Bearer ${transfer.receiverSecret}` },
  })).status, 404);
  assert.equal(value.store.transferSessions.get(transfer.sessionId)?.ciphertext, null);
});

test("Source transfer code claims only an awaiting authenticated session", async () => {
  const value = await harness();
  const created = await createSource(value);
  const response = await value.request("/v2/source-transfers/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipientPublicKey: "K".repeat(600), receiverLabel: "Headless server" }),
  });
  const transfer = await response.json() as { sessionId: string; code: string; receiverSecret: string };
  const claim = await value.request("/v2/source-transfers/claims", {
    method: "POST",
    headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" },
    body: JSON.stringify({ inboxId, code: transfer.code }),
  });
  assert.equal(claim.status, 200);
  assert.equal((await claim.json() as { receiverLabel: string }).receiverLabel, "Headless server");
  const complete = await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}/complete`, {
    method: "POST",
    headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" },
    body: JSON.stringify({ inboxId, sourceId: created.source.sourceId, code: transfer.code }),
  });
  assert.equal(complete.status, 204);
  const raw = await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}?format=ciphertext`, {
    headers: { authorization: `Bearer ${transfer.receiverSecret}` },
  });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "application/octet-stream");
  const nextURL = Buffer.from(await raw.arrayBuffer()).toString();
  assert.match(nextURL, /^https:\/\/relay\.example\/v2\/sources\/.+\/events\?key=/u);
});

test("Source transfer code guessing is bounded and a disabled Source is never rotated", async () => {
  const value = await harness();
  const created = await createSource(value);
  const before = await value.store.getSource(created.source.sourceId);
  assert.ok(before);
  await value.store.updateSourceEnabled(created.source.sourceId, false, Date.parse("2026-07-19T08:00:00Z"));

  const response = await value.request("/v2/source-transfers/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipientPublicKey: "K".repeat(600), receiverLabel: "Computer browser" }),
  });
  const transfer = await response.json() as { sessionId: string; code: string };
  const claim = await value.request("/v2/source-transfers/claims", {
    method: "POST",
    headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" },
    body: JSON.stringify({ inboxId, code: transfer.code }),
  });
  assert.equal(claim.status, 200);
  assert.equal((await value.request(`/v2/source-transfers/sessions/${transfer.sessionId}/complete`, {
    method: "POST",
    headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" },
    body: JSON.stringify({ inboxId, sourceId: created.source.sourceId, code: transfer.code }),
  })).status, 404);
  assert.equal((await value.store.getSource(created.source.sourceId))?.credentialHash, before.credentialHash);

  for (let attempt = 0; attempt < 11; attempt += 1) {
    assert.equal((await value.request("/v2/source-transfers/claims", {
      method: "POST",
      headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" },
      body: JSON.stringify({ inboxId, code: String(800_000 + attempt) }),
    })).status, 404);
  }
  assert.equal((await value.request("/v2/source-transfers/claims", {
    method: "POST",
    headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json" },
    body: JSON.stringify({ inboxId, code: "999999" }),
  })).status, 429);
});

test("empty, JSON, and form submissions seal canonical events and duplicate retry stays single", async () => {
  const value = await harness();
  const created = await createSource(value);
  const eventId = "018f6f18-7f2f-7d3d-a932-70a79fbe31a4";
  const empty = await value.request(new URL(created.sourceURL).pathname + new URL(created.sourceURL).search, { method: "POST", headers: { "idempotency-key": eventId } });
  assert.equal(empty.status, 202);
  assert.deepEqual(await empty.json(), { accepted: true, duplicate: false, eventId });
  const duplicate = await value.request(new URL(created.sourceURL).pathname + new URL(created.sourceURL).search, { method: "POST", headers: { "idempotency-key": eventId } });
  assert.deepEqual(await duplicate.json(), { accepted: true, duplicate: true, eventId });
  const jsonResponse = await value.request(new URL(created.sourceURL).pathname + new URL(created.sourceURL).search, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ category: "attention", label: "Approval needed", work: "Review release", details: { attempt: 2, cached: false } }) });
  assert.equal(jsonResponse.status, 202);
  const formResponse = await value.request(new URL(created.sourceURL).pathname + new URL(created.sourceURL).search, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ category: "attention", label: "Failed", work: "Build app", message: "Tests failed" }) });
  assert.equal(formResponse.status, 202);
  await Promise.all(value.deferred);
  assert.equal(value.notifications.length, 3);
  const historyResponse = await value.request(`/v2/inboxes/${inboxId}/events`, { headers: { authorization: `Bearer ${readCredential}` } });
  const history = await historyResponse.json() as { events: ProtocolV2Envelope[] };
  assert.equal(history.events.length, 3);
  const decoded = await Promise.all(history.events.map((event) => openProtocolV2Envelope(event, value.keys.privateKey)));
  assert.deepEqual(decoded.map((event) => event.category), ["activity", "attention", "attention"]);
  assert.deepEqual(decoded.map((event) => event.label), ["Update", "Approval needed", "Failed"]);
  assert.deepEqual(decoded.map((event) => event.source), ["MacBook builds", "MacBook builds", "MacBook builds"]);
  assert.deepEqual(decoded.map((event) => event.sourceMethod), ["http", "http", "http"]);
  const stored = JSON.stringify([...value.store.events.values()].map((events) => [...events.values()]));
  for (const plaintext of ["Review release", "Build app", "Tests failed", "MacBook builds"]) assert.equal(stored.includes(plaintext), false);
});

test("CLI storage failures stay retryable without exposing event content", async () => {
  const value = await harness();
  const created = await createCliSource(value);
  const envelope = await sealProtocolV2Event({
    version: 2, eventId: randomUUID(), sourceId: created.profile.sourceId,
    source: created.profile.source, sourceMethod: "cli", category: "activity",
    occurredAt: "2026-07-19T08:00:00.000Z", message: "private retry fixture",
  }, inboxId, created.profile.inboxPublicKey);
  value.store.putEvent = async () => { throw new Error("private storage exception"); };
  const response = await value.request(`/v2/sources/${created.profile.sourceId}/events`, {
    method: "POST", headers: { authorization: `Bearer ${created.profile.writeCredential}`, "content-type": "application/json" },
    body: JSON.stringify(envelope),
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "temporarily_unavailable" });
  assert.equal(JSON.stringify(value.logs).includes("private"), false);
  assert.equal(value.notifications.length, 0);
});

test("HTTP Source sealing and storage failures stay retryable and secret-safe", async () => {
  const sealing = await harness();
  const sealingSource = await createSource(sealing);
  const sealingURL = new URL(sealingSource.sourceURL);
  const inbox = sealing.store.inboxes.get(inboxId);
  assert.ok(inbox);
  sealing.store.inboxes.set(inboxId, { ...inbox, publicKey: "invalid-public-key" });
  const sealingResponse = await sealing.request(sealingURL.pathname + sealingURL.search, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ work: "private sealing failure payload" }),
  });
  assert.equal(sealingResponse.status, 503);
  assert.deepEqual(await sealingResponse.json(), { error: "temporarily_unavailable" });
  assert.ok(sealing.logs.some((entry) => entry.event === "v2_event_failed" && entry.kind === "sealing"));
  assert.equal(JSON.stringify(sealing.logs).includes("private sealing failure payload"), false);

  const storage = await harness();
  const storageSource = await createSource(storage);
  const storageURL = new URL(storageSource.sourceURL);
  storage.store.putEvent = async () => { throw new Error("injected storage failure"); };
  const storageResponse = await storage.request(storageURL.pathname + storageURL.search, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ work: "private storage failure payload" }),
  });
  assert.equal(storageResponse.status, 503);
  assert.deepEqual(await storageResponse.json(), { error: "temporarily_unavailable" });
  assert.ok(storage.logs.some((entry) => entry.event === "v2_event_failed" && entry.kind === "storage"));
  assert.equal(JSON.stringify(storage.logs).includes("private storage failure payload"), false);
});

test("Source management keeps old credential on replacement failure and exactly one on success", async () => {
  const value = await harness();
  const created = await createSource(value);
  const headers = { authorization: `Bearer ${readCredential}`, "content-type": "application/json" };
  const sourcePath = `/v2/inboxes/${inboxId}/sources/${created.source.sourceId}`;
  assert.equal((await value.request(sourcePath, { method: "PATCH", headers, body: JSON.stringify({ name: "Release checks" }) })).status, 200);
  assert.equal((await value.request(`${sourcePath}/test`, { method: "POST", headers })).status, 202);
  assert.equal((await value.request(sourcePath, { method: "PATCH", headers, body: JSON.stringify({ enabled: false }) })).status, 200);
  const oldURL = new URL(created.sourceURL);
  assert.equal((await value.request(oldURL.pathname + oldURL.search, { method: "POST" })).status, 403);
  await value.request(sourcePath, { method: "PATCH", headers, body: JSON.stringify({ enabled: true }) });
  value.store.failNextCredentialReplacement = true;
  assert.equal((await value.request(`${sourcePath}/credential`, { method: "POST", headers })).status, 503);
  assert.equal((await value.request(oldURL.pathname + oldURL.search, { method: "POST" })).status, 202);
  const replacement = await value.request(`${sourcePath}/credential`, { method: "POST", headers });
  assert.equal(replacement.status, 200);
  const replacementURL = new URL((await replacement.json() as { sourceURL: string }).sourceURL);
  assert.equal((await value.request(oldURL.pathname + oldURL.search, { method: "POST" })).status, 401);
  assert.equal((await value.request(replacementURL.pathname + replacementURL.search, { method: "POST" })).status, 202);
  assert.equal((await value.request(sourcePath, { method: "DELETE", headers })).status, 204);
  assert.equal((await value.request(replacementURL.pathname + replacementURL.search, { method: "POST" })).status, 401);
});

test("Source deletion is scoped and authenticated hosted deletion removes the complete inbox", async () => {
  const value = await harness();
  const first = await createSource(value);
  const second = await createSource(value);
  const firstURL = new URL(first.sourceURL);
  const secondURL = new URL(second.sourceURL);
  assert.equal((await value.request(firstURL.pathname + firstURL.search, { method: "POST" })).status, 202);
  assert.equal((await value.request(secondURL.pathname + secondURL.search, { method: "POST" })).status, 202);

  const inboxHeaders = { authorization: `Bearer ${readCredential}` };
  const firstSourcePath = `/v2/inboxes/${inboxId}/sources/${first.source.sourceId}`;
  assert.equal((await value.request(firstSourcePath, { method: "DELETE", headers: inboxHeaders })).status, 204);
  const afterSourceDelete = await value.request(`/v2/inboxes/${inboxId}/events`, { headers: inboxHeaders });
  const remaining = (await afterSourceDelete.json() as { events: ProtocolV2Envelope[] }).events;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]?.sourceId, second.source.sourceId);

  assert.equal((await value.request(`/v2/inboxes/${inboxId}/events`, { method: "DELETE" })).status, 401);
  assert.equal((await value.request(`/v2/inboxes/${inboxId}/events`, { method: "DELETE", headers: inboxHeaders })).status, 204);
  const afterHistoryDelete = await value.request(`/v2/inboxes/${inboxId}/events`, { headers: inboxHeaders });
  assert.deepEqual(await afterHistoryDelete.json(), { version: 2, events: [] });

  const otherInbox = { inboxId: "inbox_secondary_0002", publicKey: value.keys.publicKey, readCredentialHash: digest("other_read_credential_that_is_long_enough"), createdAt: Date.parse("2026-07-19T08:00:00Z") };
  assert.equal(await value.store.createInbox(otherInbox), true);
  assert.equal((await value.request(`/v2/inboxes/${inboxId}`, { method: "DELETE" })).status, 401);
  assert.equal((await value.request(`/v2/inboxes/${inboxId}`, { method: "DELETE", headers: inboxHeaders })).status, 204);
  assert.equal(await value.store.getInbox(inboxId), null);
  assert.deepEqual(await value.store.listSources(inboxId), []);
  assert.equal([...value.store.sessions.values()].some((session) => session.inboxId === inboxId), false);
  assert.equal(value.store.events.has(inboxId), false);
  assert.deepEqual(await value.store.getInbox(otherInbox.inboxId), otherInbox);
});

test("expired sessions, invalid fields, oversized bodies, and disabled Sources use bounded errors", async () => {
  const value = await harness();
  const sessionResponse = await value.request("/v2/add-source/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceName: "MacBook builds" }) });
  const session = await sessionResponse.json() as { sessionId: string; setupSecret: string };
  value.setNow(Date.parse("2026-07-19T08:10:00.001Z"));
  assert.equal((await value.request(`/v2/add-source/sessions/${session.sessionId}`, { headers: { authorization: `Bearer ${session.setupSecret}` } })).status, 404);

  value.setNow(Date.parse("2026-07-19T08:11:00Z"));
  const created = await createSource(value);
  const url = new URL(created.sourceURL);
  const invalid = await value.request(url.pathname + url.search, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "spoof", category: "activity" }) });
  assert.deepEqual(await invalid.json(), { error: "invalid_input" });
  assert.ok(value.logs.some((entry) => entry.event === "v2_event_rejected" && entry.kind === "validation"));
  const oversized = await value.request(url.pathname + url.search, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "x".repeat(17_000) }) });
  assert.equal(oversized.status, 413);
  for (const log of value.logs) {
    const serialized = JSON.stringify(log);
    assert.equal(serialized.includes("spoof"), false);
    assert.equal(serialized.includes("xxxxx"), false);
  }
});

test("Add Source code claims authenticate before lookup and share a bounded budget with code approval", async () => {
  const value = await harness();
  const created = await (await value.request("/v2/add-source/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceName: "Claim audit" }),
  })).json() as { sessionId: string; code: string; claimURL: string };
  let lookups = 0;
  const lookup = value.store.getSessionByCode.bind(value.store);
  value.store.getSessionByCode = async (code) => { lookups += 1; return lookup(code); };
  const claim = (code: string, authorization?: string) => value.request("/v2/add-source/claims", {
    method: "POST", headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ inboxId, code }),
  });
  assert.equal((await claim(created.code)).status, 401);
  assert.equal((await claim("000000")).status, 401);
  assert.equal(lookups, 0);
  const auth = `Bearer ${readCredential}`;
  const wrongCode = created.code === "999-999" ? "888888" : "999999";
  for (let index = 0; index < 11; index++) assert.equal((await claim(wrongCode, auth)).status, 404);
  assert.equal((await claim(created.code, auth)).status, 200);
  assert.equal((await claim(created.code, auth)).status, 429);
  const approve = (proof: Record<string, string>) => value.request(`/v2/add-source/sessions/${created.sessionId}/approve`, {
    method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify({ inboxId, ...proof }),
  });
  assert.equal((await approve({ code: created.code })).status, 429);
  // The independent high-entropy QR proof is not a six-digit guessing attempt.
  assert.equal((await approve({ claimSecret: new URL(created.claimURL).searchParams.get("secret")! })).status, 204);
});

test("Add Source code limits cover multiple IPs for one Inbox and reset next minute", async () => {
  const value = await harness();
  const session = await (await value.request("/v2/add-source/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceName: "Claim audit" }),
  })).json() as { code: string };
  const request = (ip: string) => value.request("/v2/add-source/claims", {
    method: "POST", headers: { authorization: `Bearer ${readCredential}`, "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ inboxId, code: session.code }),
  });
  for (let index = 0; index < 12; index++) assert.equal((await request(`192.0.2.${index + 1}`)).status, 200);
  assert.equal((await request("192.0.2.100")).status, 429);
  value.setNow(Date.parse("2026-07-19T08:01:00Z"));
  assert.equal((await request("192.0.2.100")).status, 200);
  value.setNow(Date.parse("2026-07-19T08:09:59Z"));
  assert.equal((await request("192.0.2.100")).status, 200);
  value.setNow(Date.parse("2026-07-19T08:10:00Z"));
  assert.equal((await request("192.0.2.100")).status, 404);
});

test("owner test events and Source submissions share the Inbox burst ceiling", async () => {
  const value = await harness();
  const created = await createSource(value);
  const testPath = `/v2/inboxes/${inboxId}/sources/${created.source.sourceId}/test`;
  const testRequest = () => value.request(testPath, { method: "POST", headers: { authorization: `Bearer ${readCredential}` } });
  for (let index = 0; index < 19; index++) assert.equal((await testRequest()).status, 202);
  const sourceURL = new URL(created.sourceURL);
  assert.equal((await value.request(sourceURL.pathname + sourceURL.search, { method: "POST" })).status, 202);
  const rejected = await testRequest();
  assert.equal(rejected.status, 429);
  assert.equal((await rejected.json() as { scope: string }).scope, "burst");
  assert.equal(value.store.usage.get(inboxId)?.size, 20);
  value.setNow(Date.parse("2026-07-19T08:01:00Z"));
  assert.equal((await testRequest()).status, 202);
});

test("a request paused after authorization cannot admit an event after Source revocation", async () => {
  for (const action of ["delete", "disable", "rotate"] as const) {
    const value = await harness();
    const created = await createSource(value);
    let release!: () => void;
    let reachedAdmission!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { reachedAdmission = resolve; });
    const put = value.store.putEvent.bind(value.store);
    value.store.putEvent = async (...args) => { reachedAdmission(); await gate; return put(...args); };
    const sourceURL = new URL(created.sourceURL);
    const pending = value.request(sourceURL.pathname + sourceURL.search, { method: "POST" });
    await reached;
    if (action === "delete") await value.store.deleteSource(created.source.sourceId);
    if (action === "disable") await value.store.updateSourceEnabled(created.source.sourceId, false, Date.parse("2026-07-19T08:00:00Z"));
    if (action === "rotate") await value.store.replaceSourceCredential(created.source.sourceId, "new_hash", Date.parse("2026-07-19T08:00:00Z"));
    release();
    assert.equal((await pending).status, 404, action);
    assert.equal(value.store.usage.get(inboxId)?.size ?? 0, 0, action);
    assert.equal(value.notifications.length, 0, action);
  }
});

test("App Store Connect pings send one Activity per event ID with the optional app label", async () => {
  const value = await harness();
  const url = new URL((await createSource(value)).sourceURL);
  url.searchParams.set("from", "apple");
  const ping = (id: string) => value.request(url.pathname + url.search, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: { type: "webhookPings", id } }),
  });
  const id = randomUUID();
  url.searchParams.set("app", "Moon Snail");
  assert.equal((await ping(id)).status, 202);
  url.searchParams.delete("app");
  assert.equal((await (await ping(id)).json() as { duplicate: boolean }).duplicate, true);
  assert.equal((await ping(randomUUID())).status, 202);
  await Promise.all(value.deferred);
  assert.equal(value.notifications.length, 2);
  const history = await value.request(`/v2/inboxes/${inboxId}/events`, { headers: { authorization: `Bearer ${readCredential}` } });
  const { events } = await history.json() as { events: ProtocolV2Envelope[] };
  const decoded = await Promise.all(events.map(item => openProtocolV2Envelope(item, value.keys.privateKey)));
  assert.deepEqual(decoded.map(e => [e.label, e.work, e.category, e.message]), [
    ["App Store Connect", "Moon Snail", "activity", "Webhook connected. App Store Connect updates will arrive here."],
    ["App Store Connect", undefined, "activity", "Webhook connected. App Store Connect updates will arrive here."],
  ]);
});

test("vendor alerts seal only mapped fields, deduplicate retries and keep recoveries distinct", async () => {
  const value = await harness();
  const url = new URL((await createSource(value)).sourceURL);
  const send = (from: string, payload: object) => value.request(url.pathname + url.search + "&from=" + from, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ ...payload, text: "private text", email: "private@example.com" }),
  });
  const apple = (id: string) => ({ data: { id, type: "appStoreVersionAppVersionStateUpdated",
    attributes: { newValue: id, user: "private user" } } });
  const cases = [
    ["WAITING_FOR_REVIEW", "activity", "Submitted for review. Apple will pick it up soon."],
    ["IN_REVIEW", "activity", "App Review has started on this version."],
    ["REJECTED", "attention", "App Review rejected this version. Read Apple's notes in App Store Connect, then reply or resubmit."],
    ["METADATA_REJECTED", "attention", "App Review rejected the store listing. Fix the metadata in App Store Connect and resubmit. No new build needed."],
    ["INVALID_BINARY", "attention", "Apple marked the uploaded build as invalid. Check the email from Apple, fix the issue and upload a new build."],
    ["WAITING_FOR_EXPORT_COMPLIANCE", "attention", "Review is on hold until you answer the export compliance questions in App Store Connect."],
    ["PENDING_DEVELOPER_RELEASE", "attention", "Approved. Release this version in App Store Connect when you are ready."],
    ["READY_FOR_DISTRIBUTION", "activity", "Approved and released. This version is live on the App Store."],
  ] as const;
  const app = "apple&app=Moon%20蝸";
  for (const [state] of cases) assert.equal((await send(app, apple(state))).status, 202);
  const duplicate = async (from: string, payload: object) => {
    const result = await send(from, payload);
    assert.equal((await result.json() as { duplicate: boolean }).duplicate, true);
  };
  await duplicate(app, apple("REJECTED"));
  await send("apple", { data: { id: "upload", type: "buildUploadStateUpdated", attributes: { newState: "COMPLETE" } } });
  await send("apple", { data: { id: "failed", type: "buildUploadStateUpdated", attributes: { newState: "FAILED" } } });
  const cf = "cloudflare&failure_policy=deploy&success_policy=release";
  const start = { name: "Site", alert_correlation_id: "incident", alert_event: "ALERT_STATE_EVENT_START", ts: 123 };
  await send(cf, start);
  await duplicate(cf, { ...start, data: { user: "private" } });
  await send(cf, { ...start, alert_event: "ALERT_STATE_EVENT_END" });
  const failure = { policy_id: "deploy", policy_name: "API" };
  await send(cf, failure);
  await duplicate(cf, failure);
  await send(cf, { name: "private@example.com", policy_name: "Site", policy_id: "release",
    alert_event: "ALERT_STATE_EVENT_START", data: { branch: "private", message: "private" } });
  await send(cf, { name: "測".repeat(67) });
  await Promise.all(value.deferred);
  const history = await value.request(`/v2/inboxes/${inboxId}/events`, { headers: { authorization: `Bearer ${readCredential}` } });
  const { events } = await history.json() as { events: ProtocolV2Envelope[] };
  const decoded = await Promise.all(events.map(item => openProtocolV2Envelope(item, value.keys.privateKey)));
  assert.equal(value.notifications.length, 15);
  assert.doesNotMatch(JSON.stringify([decoded, events, value.logs]), /private/);
  assert.deepEqual(decoded.map(e => [e.label, e.work, e.category, e.message]), [
    ...cases.map(([, category, message]) => ["App Store Connect", "Moon 蝸", category, message]),
    ["App Store Connect", undefined, "activity", "A new build finished processing. It is ready for TestFlight and submission."],
    ["App Store Connect", undefined, "attention", "A build failed processing. Check App Store Connect for the reason and upload again."],
    ["Cloudflare", "Site", "attention", "A Cloudflare alert started. Open the dashboard for details."],
    ["Cloudflare", "Site", "activity", "The Cloudflare alert has ended."],
    ["Cloudflare", "API", "attention", "The deploy failed. Open the Cloudflare dashboard to see the build log."],
    ["Cloudflare", "Site", "activity", "The deploy finished."],
    ["Cloudflare", undefined, "activity", "Cloudflare sent a notification. Open the dashboard for details."],
  ]);
});

test("Cloudflare omits missing or unsafe work and never reads free text for deploy metadata", () => {
  const params = new URLSearchParams("from=cloudflare&failure_policy=deploy");
  for (const name of [undefined, null, 123, "123456", "First Last", "user@example.org", "Site\n",
    "a".repeat(64), "a1234567-1234-1234-1234-123456789012"]) {
    const event = { name, policy_id: "deploy", text: "production on private", data: { actor: "private" } };
    assert.deepEqual(vendorEvent(params, JSON.stringify(event))?.input, {
      category: "attention", label: "Cloudflare", work: undefined,
      message: "The deploy failed. Open the Cloudflare dashboard to see the build log.",
    });
  }
  const recovery = { policy_id: "deploy", alert_event: "ALERT_STATE_EVENT_END" };
  assert.equal(vendorEvent(params, JSON.stringify(recovery))?.input.category, "activity");
});

test("Cloudflare prefers the owner's project label from the Source URL", () => {
  const params = new URLSearchParams("from=cloudflare&failure_policy=deploy&success_policy=ok&project=bbbbb.app site");
  assert.equal(vendorEvent(params, JSON.stringify({ name: "First Last", policy_id: "ok" }))?.input.work, "bbbbb.app site");
  assert.equal(vendorEvent(params, JSON.stringify({ policy_id: "ok" }))?.input.message, "The deploy finished.");
  assert.throws(() => vendorEvent(new URLSearchParams("from=cloudflare&project=a@b"), "{}"), TypeError);
});

test("vendor routing requires a Source key and skips unmapped Apple events", async () => {
  const value = await harness();
  const url = new URL((await createSource(value)).sourceURL);
  const post = (query: string, key = url.searchParams.get("key")) => value.request(url.pathname + "?" + query, {
    method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ data: { id: "event", type: "unknown" } }),
  });
  assert.equal((await post("from=apple", "wrong")).status, 401);
  assert.equal((await post("from=apple")).status, 204);
  for (const query of ["from=unknown", "from=", "from=apple&app=", "from=apple&app=A%2FB", "from=apple&app=" + "測".repeat(67)]) {
    assert.equal((await post(query)).status, 400);
  }
  assert.equal(value.store.events.get(inboxId)?.size ?? 0, 0);
  assert.equal(value.notifications.length, 0);
});
