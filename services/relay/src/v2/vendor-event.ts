import { createHash } from "node:crypto";

type Mapping = ["attention" | "activity", string];

// UUIDv8 with a SHA-256 payload. The inbox deduplicates across Sources.
function eventKey(parts: unknown[]) {
  const bytes = createHash("sha256").update(JSON.stringify(parts)).digest();
  bytes[6] = (bytes[6]! & 15) | 128;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString("hex", 0, 16);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function appleEvent(data: { type?: unknown; attributes?: { newValue?: unknown; newState?: unknown } }): Mapping | undefined {
  if (data.type === "webhookPings" || data.type === "webhookPingCreated") {
    return ["activity", "Webhook connected. App Store Connect updates will arrive here."];
  }
  const { newValue, newState } = data.attributes ?? {};
  if (data.type === "buildUploadStateUpdated") {
    if (newState === "COMPLETE") return ["activity", "A new build finished processing. It is ready for TestFlight and submission."];
    if (newState === "FAILED") return ["attention", "A build failed processing. Check App Store Connect for the reason and upload again."];
  }
  if (data.type !== "appStoreVersionAppVersionStateUpdated") return;
  switch (newValue) {
    case "WAITING_FOR_REVIEW":
      return ["activity", "Submitted for review. Apple will pick it up soon."];
    case "IN_REVIEW":
      return ["activity", "App Review has started on this version."];
    case "REJECTED":
      return ["attention", "App Review rejected this version. Read Apple's notes in App Store Connect, then reply or resubmit."];
    case "METADATA_REJECTED":
      return ["attention", "App Review rejected the store listing. Fix the metadata in App Store Connect and resubmit. No new build needed."];
    case "INVALID_BINARY":
      return ["attention", "Apple marked the uploaded build as invalid. Check the email from Apple, fix the issue and upload a new build."];
    case "WAITING_FOR_EXPORT_COMPLIANCE":
      return ["attention", "Review is on hold until you answer the export compliance questions in App Store Connect."];
    case "PENDING_DEVELOPER_RELEASE":
      return ["attention", "Approved. Release this version in App Store Connect when you are ready."];
    case "READY_FOR_DISTRIBUTION":
      return ["activity", "Approved and released. This version is live on the App Store."];
  }
}

function cloudflareEvent(event: Record<string, unknown>, params: URLSearchParams): Mapping {
  if (event.alert_event === "ALERT_STATE_EVENT_END") return ["activity", "The Cloudflare alert has ended."];
  // Generic webhooks document policy IDs, not a deployment object or a result field.
  const policy = event.policy_id;
  if (typeof policy === "string" && policy) {
    if (params.getAll("failure_policy").includes(policy)) {
      return ["attention", "The deploy failed. Open the Cloudflare dashboard to see the build log."];
    }
    if (params.getAll("success_policy").includes(policy)) return ["activity", "The deploy finished."];
  }
  if (event.alert_event === "ALERT_STATE_EVENT_START") {
    return ["attention", "A Cloudflare alert started. Open the dashboard for details."];
  }
  return ["activity", "Cloudflare sent a notification. Open the dashboard for details."];
}

// An owner-chosen label from the Source URL (`app=` or `project=`).
function ownerLabel(value: string | null) {
  if (value === null) return;
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u.test(value) || Buffer.byteLength(value) > 200) throw new TypeError();
  return value.trimEnd();
}

function workName(value: unknown) {
  // Accept only short project slugs. Never truncate a rejected value into a valid prefix.
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,62}$/i.test(value)) return;
  if (/^[a-f0-9-]{24,}$/i.test(value)) return;
  return value;
}

export function vendorEvent(params: URLSearchParams, raw: string) {
  const event = JSON.parse(raw);
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new TypeError();
  switch (params.get("from")) {
    case "apple": {
      const app = ownerLabel(params.get("app"));
      const data = event.data;
      if (!data?.id || typeof data.id !== "string") return;
      const mapped = appleEvent(data);
      if (!mapped) return;
      const [category, message] = mapped;
      return {
        eventId: eventKey(["apple", data.id]),
        input: { category, label: "App Store Connect", work: app, message },
      };
    }
    case "cloudflare": {
      const [category, message] = cloudflareEvent(event, params);
      const work = ownerLabel(params.get("project")) ?? workName(event.name) ?? workName(event.policy_name);
      // A recovery shares the incident ID but needs its own event.
      const key = event.alert_correlation_id && event.ts
        ? ["cloudflare", event.alert_correlation_id, event.alert_event, event.policy_id, event.ts]
        : ["cloudflare", createHash("sha256").update(raw).digest("hex")];
      return { eventId: eventKey(key), input: { category, label: "Cloudflare", work, message } };
    }
    default: throw new TypeError();
  }
}
