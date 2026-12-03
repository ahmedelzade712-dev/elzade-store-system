import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";
import { createGraphClient } from "../_shared/adoraOrderGraph.mjs";
import { processNextEcho, cleanCompletedEchoLabels } from "../_shared/adoraOrderWorker.mjs";
import { createEchoWebhook } from "../_shared/adoraOrderWebhook.mjs";
import { drainAdoraTelegramAlert } from "../_shared/adoraTelegram.mjs";

const env = (name: string) => Deno.env.get(name)?.trim() || "";
const pageId = "589433480926104";
const psid = "28755847650759817";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const createOrders = env("ADORA_ECHO_LIVE_ORDERS") === "true";
const actor = env("ADORA_ECHO_ERP_ACTOR");
const erpOrigin = env("ADORA_ECHO_ERP_ORIGIN");
const mayarEnabled = env("ADORA_ECHO_MAYAR_ENABLED") === "true";
const graph = () => createGraphClient({ token: env("ADORA_ECHO_PAGE_ACCESS_TOKEN") });

async function sendMayar({ orderCode, claim }: { orderCode: string; claim: string }) {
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
  if (response.status === 409) throw Error("MAYAR_RECONCILIATION_REQUIRED");
  if (!response.ok) throw Error("MAYAR_ERP_REQUEST_FAILED");
  const body = await response.json();
  if (body.ok !== true || typeof body.mayar_shipment_code !== "string" || !body.mayar_shipment_code) {
    throw Error("MAYAR_CODE_NOT_CONFIRMED");
  }
  return body.mayar_shipment_code;
}

Deno.serve(createEchoWebhook({
  pageId,
  psid,
  appSecret: env("META_APP_SECRET"),
  verifyToken: env("ADORA_VERIFY_TOKEN"),
  maintenanceToken: env("ADORA_ECHO_MAINTENANCE_TOKEN"),
  async accept(rows: Array<Record<string, unknown>>) {
    const { error } = await db.from("adora_order_echo_inbox").upsert(rows, {
      onConflict: "page_id,mid",
      ignoreDuplicates: true,
    });
    if (error) throw Error("ADORA_ACCEPT_FAILED");
  },
  process() {
    return processNextEcho({
      db, pageId, psid, createOrders, actor, sendMayar, privateTripoliOnly: !mayarEnabled,
      graphFactory() {
        if (createOrders && (!actor || (mayarEnabled && !erpOrigin.startsWith("https://")))) throw Error("LIVE_CONFIGURATION_INCOMPLETE");
        return graph();
      },
    });
  },
  async cleanup() {
    if (createOrders) await cleanCompletedEchoLabels({ db, graph: graph(), pageId, psid });
  },
  drainAlerts() {
    return drainAdoraTelegramAlert({
      db, pageId, psid, token: env("TELEGRAM_BOT_TOKEN"), chatId: env("TELEGRAM_CHAT_ID"),
      readCustomerName: (scope: { pageId: string; psid: string }) => graph().readCustomerName(scope),
    });
  },
  defer(promise: Promise<unknown>) {
    EdgeRuntime.waitUntil(promise);
  },
}));
