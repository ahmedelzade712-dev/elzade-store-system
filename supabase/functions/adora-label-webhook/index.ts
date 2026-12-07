import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";
import { createGraphClient } from "../_shared/adoraOrderGraph.mjs";
import { processNextEcho, cleanCompletedEchoLabels } from "../_shared/adoraOrderWorker.mjs";
import { createEchoWebhook } from "../_shared/adoraOrderWebhook.mjs";
import { notifyAdoraFailure } from "../_shared/adoraTelegram.mjs";
import { summarizeInstagramWebhook } from "../_shared/adoraInstagramDiagnostics.mjs";
import { summarizeInboxLabels } from "../_shared/adoraInboxLabelDiagnostics.mjs";

const env = (name: string) => Deno.env.get(name)?.trim() || "";
const pageId = "589433480926104";
const psid = "28755847650759817";
const instagramBusinessId = "17841473884609112";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const createOrders = env("ADORA_ECHO_LIVE_ORDERS") === "true";
const actor = env("ADORA_ECHO_ERP_ACTOR");
const erpOrigin = env("ADORA_ECHO_ERP_ORIGIN");
const mayarEnabled = env("ADORA_ECHO_MAYAR_ENABLED") === "true";
const graph = () => createGraphClient({ token: env("ADORA_ECHO_PAGE_ACCESS_TOKEN") });

async function sendMayar({ orderCode, claim, onStep }: { orderCode: string; claim: string; onStep: (step: string) => void }) {
  if (!mayarEnabled) throw Error("MAYAR_PILOT_NOT_ENABLED");
  const endpoint = new URL("/api/mayar/send-order", erpOrigin);
  if (endpoint.protocol !== "https:") throw Error("INVALID_ERP_ORIGIN");
  endpoint.searchParams.set("code", orderCode);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "x-adora-claim": claim },
    signal: AbortSignal.timeout(30000),
    redirect: "error",
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const reason = body?.reason ?? body?.error;
    if (reason === "MAYAR_CODE_SAVE_FAILED") onStep("shipment_persistence");
    if (reason === "MAYAR_SHIPPING_EXPENSE_FAILED") onStep("shipment_accounting");
    throw Error(/^MAYAR_[A-Z0-9_]{1,100}$/.test(reason ?? "") ? reason : `MAYAR_ERP_HTTP_${response.status}`);
  }
  if (body?.ok !== true || typeof body.mayar_shipment_code !== "string" || !body.mayar_shipment_code) {
    throw Error("MAYAR_CODE_NOT_CONFIRMED");
  }
  return body.mayar_shipment_code;
}
function notify({ mid, stage, reason }: { mid: string; stage: string; reason: string }) {
  return notifyAdoraFailure({
    db, pageId, psid, mid, stage, reason, token: env("TELEGRAM_BOT_TOKEN"), chatId: env("TELEGRAM_CHAT_ID"),
    readCustomerName: (scope: { pageId: string; psid: string }) => graph().readCustomerName(scope),
  });
}

Deno.serve(createEchoWebhook({
  pageId,
  psid,
  appSecret: env("META_APP_SECRET"),
  verifyToken: env("ADORA_VERIFY_TOKEN"),
  igVerifyToken: env("ADORA_IG_VERIFY_TOKEN"),
  diagnoseInboxLabels: env("ADORA_INBOX_LABEL_DIAGNOSTICS_ENABLED") === "true"
    ? (payload: unknown) => {
      const summary = summarizeInboxLabels(payload, {
        pageId, instagramBusinessId, messengerPsid: psid,
        igsid: "1487036053570442", labelId: "1540805947968102",
      });
      if (summary) console.info(JSON.stringify({ type: "ADORA_INBOX_LABEL_DIAGNOSTIC", ...summary }));
    }
    : null,
  diagnoseInstagram: env("ADORA_IG_DIAGNOSTICS_ENABLED") === "true"
    ? (payload: unknown) => console.info(JSON.stringify({
      type: "ADORA_IG_WEBHOOK_DIAGNOSTIC",
      ...summarizeInstagramWebhook(payload, instagramBusinessId),
    }))
    : null,
  maintenanceToken: env("ADORA_ECHO_MAINTENANCE_TOKEN"),
  async accept(rows: Array<Record<string, unknown>>) {
    const { data, error } = await db.from("adora_order_echo_inbox").upsert(rows, {
      onConflict: "page_id,mid",
      ignoreDuplicates: true,
    }).select("mid");
    if (error) throw Error("ADORA_ACCEPT_FAILED");
    return data;
  },
  process(mid: string) {
    return processNextEcho({
      db, pageId, psid, mid, createOrders, actor, sendMayar, notify, privateTripoliOnly: !mayarEnabled,
      graphFactory() {
        if (createOrders && (!actor || (mayarEnabled && !erpOrigin.startsWith("https://")))) throw Error("LIVE_CONFIGURATION_INCOMPLETE");
        return graph();
      },
    });
  },
  async cleanup() {
    if (createOrders) await cleanCompletedEchoLabels({ db, graphFactory: graph, pageId, psid, notify });
  },
  defer(promise: Promise<unknown>) {
    EdgeRuntime.waitUntil(promise);
  },
}));
