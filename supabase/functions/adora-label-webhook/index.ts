import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";
import { createGraphClient } from "../_shared/adoraOrderGraph.mjs";
import { processNextEcho, cleanCompletedEchoLabels, removePurgedEchoLabel } from "../_shared/adoraOrderWorker.mjs";
import { createEchoWebhook } from "../_shared/adoraOrderWebhook.mjs";
import { formatInstagramOrderSuccess, notifyAdoraFailure, sendAdoraTelegramMessage } from "../_shared/adoraTelegram.mjs";
import { summarizeInstagramWebhook } from "../_shared/adoraInstagramDiagnostics.mjs";
import { inboxLabelTestWindowOpen, summarizeInboxLabels } from "../_shared/adoraInboxLabelDiagnostics.mjs";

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
const telegram = { token: env("TELEGRAM_BOT_TOKEN"), chatId: env("TELEGRAM_CHAT_ID") };
function activationTime(flag: string, cutoff: string) {
  if (!createOrders || env(flag) !== "true") return null;
  const start = Date.parse(env(cutoff));
  return Number.isFinite(start) ? start : null;
}
const messengerStartAt = activationTime("ADORA_MESSENGER_ALL_CUSTOMERS", "ADORA_MESSENGER_START_AT");
const instagramStartAt = activationTime("ADORA_INSTAGRAM_LIVE_ORDERS", "ADORA_INSTAGRAM_START_AT");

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
type Failure = { mid: string; stage: string; reason: string };
function notify({ mid, stage, reason }: Failure, customerId = psid, instagram = false) {
  return notifyAdoraFailure({
    db, pageId: instagram ? instagramBusinessId : pageId, psid: customerId, mid, stage, reason, ...telegram,
    platform: instagram ? "instagram" : "messenger",
    readCustomerName: instagram ? null : (scope: { pageId: string; psid: string }) => graph().readCustomerName(scope),
  });
}

const webhook = createEchoWebhook({
  pageId,
  psid: messengerStartAt === null ? psid : undefined,
  instagramBusinessId,
  messengerStartAt,
  instagramStartAt,
  appSecret: env("META_APP_SECRET"),
  verifyToken: env("ADORA_VERIFY_TOKEN"),
  igVerifyToken: env("ADORA_IG_VERIFY_TOKEN"),
  diagnoseInboxLabels: env("ADORA_INBOX_LABEL_DIAGNOSTICS_ENABLED") === "true"
    ? (payload: unknown) => {
      if (!inboxLabelTestWindowOpen(env("ADORA_INBOX_LABEL_TEST_START"), env("ADORA_INBOX_LABEL_TEST_END"))) return;
      const summary = summarizeInboxLabels(payload, {
        pageId, instagramBusinessId, messengerPsid: psid,
        igsid: "1487036053570442", labelId: "1540805947968102",
        captureExactLabel: true,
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
  process(mid: string, { accountId, customerId, instagram }: { accountId: string; customerId: string; instagram: boolean }) {
    return processNextEcho({
      db, pageId: accountId, psid: customerId, mid, createOrders, actor, sendMayar, privateTripoliOnly: !mayarEnabled,
      instagramPageId: instagram ? pageId : null,
      notify: (failure: Failure) => notify(failure, customerId, instagram),
      notifyInstagramSuccess: instagram ? async ({ username, code, createdAt }: { username: string | null; code: string; createdAt: string }) => {
        if (!username) {
          try {
            const sale = await graph().request(mid, { fields: "id,from,to" });
            if (sale.id === mid && sale.from?.id === instagramBusinessId && Array.isArray(sale.to?.data)) {
              username = sale.to.data.find((recipient: { id: string }) => recipient.id === customerId)?.username;
            }
          } catch { /* The order is complete even if the username is unavailable. */ }
        }
        return sendAdoraTelegramMessage({ ...telegram, message: formatInstagramOrderSuccess({ username, code, createdAt }) });
      } : null,
      graphFactory() {
        if (createOrders && (!actor || (mayarEnabled && !erpOrigin.startsWith("https://")))) throw Error("LIVE_CONFIGURATION_INCOMPLETE");
        return graph();
      },
    });
  },
  async cleanup() {
    if (createOrders) await cleanCompletedEchoLabels({ db, graphFactory: graph, pageId, psid: messengerStartAt === null ? psid : undefined, notify });
  },
  defer(promise: Promise<unknown>) {
    EdgeRuntime.waitUntil(promise);
  },
});

Deno.serve(async request => {
  if (new URL(request.url).searchParams.get("task") !== "managed-order-delete") return webhook(request);
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const authorization = request.headers.get("authorization");
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  const { data: { user }, error: authError } = await db.auth.getUser(token);
  if (authError || !user) return Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (typeof body?.id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.id) ||
      !Number.isSafeInteger(body?.revision) || body.revision < 0 || body.patch?.delete !== true) {
    return Response.json({ ok: false, error: "INVALID_ADORA_ORDER_MUTATION" }, { status: 400 });
  }
  const { data, error } = await db.rpc("adora_mutate_managed_order", {
    p_order_id: body.id, p_actor: user.id, p_expected_revision: body.revision, p_patch: body.patch,
  });
  if (error) {
    const reason = /^[A-Z][A-Z0-9_]{0,100}$/.test(error.message) ? error.message : "ADORA_ORDER_MUTATION_FAILED";
    return Response.json({ ok: false, error: reason }, { status: reason === "ADORA_MUTATION_FORBIDDEN" ? 403 : 409 });
  }
  try { await removePurgedEchoLabel({ db, graphFactory: graph, pageId, orderId: body.id, notify }); }
  catch { console.error("ADORA_IMMEDIATE_LABEL_REMOVAL_RECORD_FAILED"); }
  return Response.json({ ok: true, order: data });
});
