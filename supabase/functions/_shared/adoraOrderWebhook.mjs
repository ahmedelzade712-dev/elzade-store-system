import { collectOrderEchoes } from "./adoraOrderIntake.mjs";

const encoder = new TextEncoder();
const maxBytes = 1024 * 1024;

async function authentic(raw, signature, secret) {
  if (!/^sha256=[a-f0-9]{64}$/i.test(signature ?? "")) return false;
  const bytes = Uint8Array.from(signature.slice(7).match(/../g), (pair) => parseInt(pair, 16));
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, bytes, raw);
}

export function createEchoWebhook({ pageId, psid, appSecret, verifyToken, maintenanceToken, accept, process, cleanup, defer, drainAlerts = null }) {
  return async (request) => {
    if (request.method === "GET") {
      if (!verifyToken) return new Response("Configuration unavailable", { status: 503 });
      const query = new URL(request.url).searchParams;
      const challenge = query.get("hub.challenge");
      if (query.get("hub.mode") === "subscribe" && query.get("hub.verify_token") === verifyToken && challenge !== null) {
        return new Response(challenge);
      }
      return new Response("Forbidden", { status: 403 });
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    try {
      if (maintenanceToken && request.headers.get("authorization") === "Bearer " + maintenanceToken) {
        if (drainAlerts) {
          try {
            defer(Promise.resolve().then(drainAlerts).catch(() => console.error("ADORA_TELEGRAM_DRAIN_FAILED")));
          } catch {
            console.error("ADORA_TELEGRAM_SCHEDULING_FAILED");
          }
        }
        // Work only from the durable inbox. Bound a single invocation.
        for (let count = 0; count < 3; count++) {
          if (!await process()) break;
        }
        await cleanup();
        return new Response(null, { status: 204 });
      }
      if (!appSecret) return new Response("Configuration unavailable", { status: 503 });
      if (Number(request.headers.get("content-length") || 0) > maxBytes) return new Response("Payload too large", { status: 413 });
      const raw = await request.arrayBuffer();
      if (raw.byteLength > maxBytes) return new Response("Payload too large", { status: 413 });
      if (!await authentic(raw, request.headers.get("x-hub-signature-256"), appSecret)) return new Response("Invalid signature", { status: 403 });

      let payload;
      try {
        payload = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return new Response("Invalid JSON", { status: 400 });

      const { candidates, issues } = collectOrderEchoes(payload, pageId, psid);
      const rows = candidates.map((candidate) => ({
        page_id: candidate.pageId,
        psid: candidate.psid,
        mid: candidate.mid,
        sent_at: candidate.sentAt,
        classification: candidate.classification,
      }));
      if (rows.length) {
        await accept(rows);
        // An execution failure after durable acceptance is handled by maintenance.
        defer(Promise.resolve().then(process).catch(() => console.error("ADORA_BACKGROUND_FAILED")));
      }
      if (issues.length) return new Response("Invalid sale identity", { status: 422 });
      return new Response("EVENT_RECEIVED");
    } catch {
      return new Response("Retry later", { status: 503 });
    }
  };
}
