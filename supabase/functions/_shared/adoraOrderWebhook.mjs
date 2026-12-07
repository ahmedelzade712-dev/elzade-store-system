import { collectOrderEchoes } from "./adoraOrderIntake.mjs";

const encoder = new TextEncoder();
const maxBytes = 1024 * 1024;

async function authentic(raw, signature, secret) {
  if (!/^sha256=[a-f0-9]{64}$/i.test(signature ?? "")) return false;
  const bytes = Uint8Array.from(signature.slice(7).match(/../g), (pair) => parseInt(pair, 16));
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, bytes, raw);
}

export function createEchoWebhook({ pageId, psid, appSecret, verifyToken, igVerifyToken, maintenanceToken, accept, process, cleanup, defer, diagnoseInstagram = null, diagnoseInboxLabels = null }) {
  const verificationTokens = [verifyToken, igVerifyToken].filter(token => typeof token === "string" && token.trim());
  return async (request) => {
    if (request.method === "GET") {
      if (!verificationTokens.length) return new Response("Configuration unavailable", { status: 503 });
      const query = new URL(request.url).searchParams;
      const challenge = query.get("hub.challenge");
      if (query.get("hub.mode") === "subscribe" && verificationTokens.includes(query.get("hub.verify_token")) && challenge !== null) {
        return new Response(challenge);
      }
      return new Response("Forbidden", { status: 403 });
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    try {
      if (maintenanceToken && new URL(request.url).searchParams.get("task") === "label-retention" &&
          request.headers.get("authorization") === "Bearer " + maintenanceToken) {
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

      if (payload.object === "page" || payload.object === "instagram") {
        try { diagnoseInboxLabels?.(payload); }
        catch { console.error("ADORA_INBOX_LABEL_DIAGNOSTIC_FAILED"); }
      }
      if (payload.object === "instagram") {
        // Instagram diagnostics end here, before Messenger classification or any durable work.
        try { diagnoseInstagram?.(payload); }
        catch { console.error("ADORA_IG_DIAGNOSTIC_FAILED"); }
        return new Response("EVENT_RECEIVED");
      }

      const { candidates, issues } = collectOrderEchoes(payload, pageId, psid);
      const rows = candidates.map((candidate) => ({
        page_id: candidate.pageId,
        psid: candidate.psid,
        mid: candidate.mid,
        sent_at: candidate.sentAt,
        classification: candidate.classification,
      }));
      if (rows.length) {
        const inserted = await accept(rows);
        if (inserted.length) defer((async () => {
          for (const { mid } of inserted) {
            try { await process(mid); } catch { console.error("ADORA_BACKGROUND_FAILED"); }
          }
        })());
      }
      if (issues.length) return new Response("Invalid sale identity", { status: 422 });
      return new Response("EVENT_RECEIVED");
    } catch {
      return new Response("Retry later", { status: 503 });
    }
  };
}
