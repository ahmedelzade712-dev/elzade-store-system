import { test } from "node:test";
import assert from "node:assert/strict";
import { drainAdoraTelegramAlert, formatAdoraTelegramAlert, sendAdoraTelegramMessage } from "../supabase/functions/_shared/adoraTelegram.mjs";
import { createEchoWebhook } from "../supabase/functions/_shared/adoraOrderWebhook.mjs";
import { createGraphClient } from "../supabase/functions/_shared/adoraOrderGraph.mjs";

const config = { token: "123:fixture", chatId: "-42", message: "تنبيه تجريبي" };

test("alert shows Libya local time, item details, and whether the ERP order was created", () => {
  const event = {
    reason: "INSUFFICIENT_STOCK", sentAt: "2026-12-03T10:00:00Z",
    classification: { total: 0, items: [{ code: "V03", size: "M", quantity: 2 }], raw: "sensitive" },
  };
  const created = formatAdoraTelegramAlert({ ...event, orderCreated: true, orderCode: "A1053" });
  assert.match(created, /المخزون لا يكفي/);
  assert.match(created.replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660)), /12:00:00/);
  assert.match(created, /V03.*M.*2/);
  assert.match(created, /الإجمالي: 0/);
  assert.match(created, /A1053/);
  assert.match(created, /اسم الزبونة: غير متاح/);
  assert.match(formatAdoraTelegramAlert({ ...event, customerName: "اسم\nتجريبي" }), /اسم الزبونة: اسم تجريبي/);
  assert.doesNotMatch(created, /sensitive/);
  assert.match(formatAdoraTelegramAlert({ ...event, orderCreated: false }), /لم يُنشأ/);
  assert.match(formatAdoraTelegramAlert(event), /غير مؤكدة/);
});

test("uses direct sendMessage and returns only safe delivery fields", async () => {
  const result = await sendAdoraTelegramMessage({ ...config, fetchImpl: async (url, options) => {
    assert.equal(url, "https://api.telegram.org/bot123:fixture/sendMessage");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(options.body), { chat_id: "-42", text: config.message });
    return Response.json({ ok: true, result: { message_id: 7, text: "private" } });
  } });
  assert.deepEqual(result, { state: "sent", messageId: 7 });
});

test("keeps Telegram delays and confirmed temporary rejections separate from the order worker", async () => {
  for (const [status, payload, delay] of [
    [429, { ok: false, error_code: 429, parameters: { retry_after: 81 } }, 81],
    [503, { ok: false, description: "private upstream response" }, 30],
  ]) {
    const result = await sendAdoraTelegramMessage({ ...config, fetchImpl: async () => Response.json(payload, { status }) });
    assert.equal(result.state, "retry");
    assert.equal(result.retryAfterSeconds, delay);
    assert.doesNotMatch(JSON.stringify(result), /upstream/);
  }
});

test("does not blindly retry a lost response; permanent errors also stay sanitized", async () => {
  const unknown = await sendAdoraTelegramMessage({ ...config, fetchImpl: async () => { throw new Error("token-containing-url"); } });
  assert.deepEqual(unknown, { state: "unknown", code: "TELEGRAM_DELIVERY_UNKNOWN" });
  const rejected = await sendAdoraTelegramMessage({ ...config, fetchImpl: async () =>
    Response.json({ ok: false, description: "private chat response" }, { status: 403 }) });
  assert.deepEqual(rejected, { state: "rejected", code: "TELEGRAM_REQUEST_REJECTED" });
});

test("alert categories cover processing failures and omit untrusted values", () => {
  for (const [stage, reason, expected] of [
    ["preview_contact", "MISSING_CITY", /المدينة/],
    ["preview_contact", "MISSING_AREA", /المنطقة/],
    ["preview_contact", "MISSING_PHONE", /الهاتف/],
    ["preview_erp_product_code", "PRODUCT_CODE_NOT_UNIQUE_OR_FOUND", /كود المنتج/],
    ["preview_erp_variant", "VARIANT_NOT_UNIQUE_OR_FOUND", /المقاس/],
    ["order", "EXISTING_NEW_ORDER", /طلب مفتوح/],
    ["order", "unsafe/unknown/diagnostic", /إنشاء الطلب/],
    ["shipment", "unsafe/unknown/diagnostic", /المعيار/],
    ["label_create", "unsafe/unknown/diagnostic", /إنشاء التسمية/],
    ["label_attach", "unsafe/unknown/diagnostic", /إضافة التسمية/],
    ["label_verify", "unsafe/unknown/diagnostic", /التحقق من التسمية/],
    ["old_label", "unsafe/unknown/diagnostic", /إزالة التسمية القديمة/],
    ["label_cleanup", "unsafe/unknown/diagnostic", /20 يومًا/],
    ["unexpected", "unsafe/unknown/diagnostic", /خطأ أثناء معالجة طلب/],
  ]) {
    const message = formatAdoraTelegramAlert({
      stage, reason, orderCreated: true, orderCode: "unexpected-secret",
    });
    assert.match(message, expected);
    assert.doesNotMatch(message, /unsafe|unexpected-secret/);
  }
});

test("maintenance drains alerts while the order inbox is idle and isolates a delivery failure", async () => {
  const background = [];
  let cleanupCalls = 0;
  let alertCalls = 0;
  const webhook = createEchoWebhook({
    maintenanceToken: "maintenance-fixture",
    process: async () => false,
    cleanup: async () => { cleanupCalls++; },
    defer: (promise) => background.push(promise),
    drainAlerts: async () => { alertCalls++; throw Error("sensitive details"); },
  });
  const response = await webhook(new Request("https://example.test", {
    method: "POST", headers: { Authorization: "Bearer maintenance-fixture" },
  }));
  assert.equal(response.status, 204);
  await Promise.all(background);
  assert.equal(alertCalls, 1);
  assert.equal(cleanupCalls, 1);
});

test("dispatcher saves throttling on the alert alone, guarded by the original claim", async () => {
  const filters = [];
  let patch;
  const chain = { eq(key, value) { filters.push([key, value]); return chain; } };
  const db = {
    async rpc(name, scope) {
      assert.equal(name, "adora_claim_telegram_alert");
      assert.deepEqual(scope, { p_page: "page", p_psid: "pilot" });
      return { data: [{ id: "alert", claim_token: "claim", attempts: 1, reason: "MISSING_CITY" }] };
    },
    from(name) {
      assert.equal(name, "adora_telegram_outbox");
      return { update(values) { patch = values; return chain; } };
    },
  };
  assert.equal(await drainAdoraTelegramAlert({
    db, pageId: "page", psid: "pilot", ...config,
    readCustomerName: async (scope) => {
      assert.deepEqual(scope, { pageId: "page", psid: "pilot" });
      throw Error("private Meta lookup details");
    },
    fetchImpl: async (_url, options) => {
      assert.match(JSON.parse(options.body).text, /اسم الزبونة: غير متاح/);
      return Response.json({ ok: false, parameters: { retry_after: 99 } }, { status: 429 });
    },
  }), true);
  assert.equal(patch.status, "retry");
  assert.equal(patch.due_at, patch.rate_limited_until);
  assert.ok(Date.parse(patch.due_at) - Date.now() > 98000);
  assert.deepEqual(filters.at(-1), ["claim_token", "claim"]);
});

test("Messenger name comes from the event participant without reading messages", async () => {
  for (const initialName of ["اسم من القائمة", null]) {
    const requests = [];
    const graph = createGraphClient({ token: "fixture", fetchImpl: async (raw) => {
      const url = new URL(raw);
      requests.push(url.pathname);
      if (url.pathname.endsWith("/111/conversations")) {
        assert.equal(url.searchParams.get("user_id"), "222");
        return Response.json({ data: [{ id: "thread_1", participants: { data: [
          { id: "111", name: "Page name" }, { id: "222", name: initialName },
        ] } }] });
      }
      assert.ok(url.pathname.endsWith("/thread_1"));
      assert.equal(url.searchParams.get("fields"), "participants");
      return Response.json({ participants: { data: [
        { id: "333", name: "Other person" }, { id: "222", name: "اسم من المحادثة" },
      ] } });
    } });
    assert.equal(await graph.readCustomerName({ pageId: "111", psid: "222" }), initialName ?? "اسم من المحادثة");
    assert.equal(requests.length, initialName ? 1 : 2);
  }
});
