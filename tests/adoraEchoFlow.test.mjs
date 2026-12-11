import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { createEchoWebhook } from "../supabase/functions/_shared/adoraOrderWebhook.mjs";
import { createGraphClient } from "../supabase/functions/_shared/adoraOrderGraph.mjs";
import { processNextEcho, cleanCompletedEchoLabels, removePurgedEchoLabel } from "../supabase/functions/_shared/adoraOrderWorker.mjs";
import { formatInstagramOrderSuccess } from "../supabase/functions/_shared/adoraTelegram.mjs";
import { classifyAdoraEcho } from "../supabase/functions/_shared/adoraOrderIntake.mjs";
import { prepareSalePreview } from "../supabase/functions/_shared/adoraOrderPreview.mjs";

const pageId = "100";
const psid = "200";
const appSecret = "local-fixture";
const url = "https://local.invalid/";
const sent = "2026-11-29T10:15:00Z";
const candidateText = "الإجمالي 195 دينار\nD01/xl/2";

function echo(mid, text = candidateText, overrides = {}) {
  return {
    sender: { id: pageId }, recipient: { id: psid }, timestamp: Date.parse(sent),
    message: { mid, text, is_echo: true }, ...overrides,
  };
}

function signed(events, secret = appSecret) {
  const body = JSON.stringify({ object: "page", entry: [{ id: pageId, messaging: events }] });
  return new Request(url, {
    method: "POST", body,
    headers: { "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex") },
  });
}

test("signature, pilot binding, attachment ignore, and durability before acknowledgement", async () => {
  const rows = new Map();
  let accepted;
  let unblock;
  let processCount = 0;
  const started = new Promise((resolve) => { accepted = resolve; });
  const waitForStore = new Promise((resolve) => { unblock = resolve; });
  const background = [];
  const webhook = createEchoWebhook({
    pageId, psid, appSecret, verifyToken: "verify", maintenanceToken: "maint",
    async accept(batch) {
      accepted();
      await waitForStore;
      const inserted = batch.filter(row => !rows.has(row.mid));
      for (const row of inserted) rows.set(row.mid, row);
      return inserted;
    },
    async process() { assert.ok(rows.size); processCount++; return false; },
    async cleanup() {},
    defer(work) { background.push(work); },
  });

  assert.equal(await (await webhook(new Request(url + "?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=ok"))).text(), "ok");
  assert.equal((await webhook(signed([echo("bad")], "incorrect"))).status, 403);
  assert.equal((await webhook(signed([echo("")]))).status, 422);
  assert.equal((await webhook(signed([
    echo("other", undefined, { recipient: { id: "999" } }),
    echo("ordinary", "أهلًا"),
    { sender: { id: pageId }, recipient: { id: psid }, follow_up: { starred: true } },
    echo("attached", undefined, { message: { is_echo: true, mid: "attached", text: candidateText, attachments: [{}] } }),
  ]))).status, 200);
  assert.equal(rows.size, 0);
  let finished = false;
  const request = webhook(signed([echo("sale")])).then((response) => { finished = true; return response; });
  await started;
  assert.equal(finished, false);
  assert.equal(processCount, 0);
  unblock();
  assert.equal((await request).status, 200);
  await Promise.all(background);
  assert.equal(processCount, 1);
  assert.equal(rows.get("sale").classification.total, 195);
  assert.equal(Object.hasOwn(rows.get("sale"), "saleText"), false);
  assert.equal((await webhook(signed([echo("sale")]))).status, 200);
  assert.equal(rows.size, 1);
  assert.equal(processCount, 1);
  assert.equal((await webhook(new Request(url + "?task=label-retention", { method: "POST", headers: { authorization: "Bearer maint" } }))).status, 204);
});

test("GET accepts either configured verification secret without authorizing POST", async () => {
  const webhook = createEchoWebhook({
    verifyToken: "messenger-fixture", igVerifyToken: "instagram-fixture", appSecret,
    accept() { assert.fail("verification must not write to the inbox"); },
  });
  const verify = (handler, token, options = {}) => {
    const params = new URLSearchParams({ "hub.mode": "subscribe", "hub.challenge": "challenge", ...options });
    if (token !== undefined) params.set("hub.verify_token", token);
    return handler(new Request(url + "?" + params));
  };
  for (const token of ["messenger-fixture", "instagram-fixture"]) {
    const response = await verify(webhook, token);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "challenge");
    assert.equal((await webhook(new Request(url, {
      method: "POST", body: "{}", headers: { "x-hub-signature-256": token },
    }))).status, 403);
  }
  for (const token of ["", undefined, "incorrect", " "]) {
    assert.equal((await verify(webhook, token)).status, 403);
  }
  assert.equal((await verify(webhook, "instagram-fixture", { "hub.mode": "incorrect" })).status, 403);
  assert.equal((await webhook(new Request(url + "?hub.mode=subscribe&hub.verify_token=instagram-fixture"))).status, 403);
  assert.equal((await verify(createEchoWebhook({ verifyToken: "messenger-fixture", igVerifyToken: "" }), "messenger-fixture")).status, 200);
  assert.equal((await verify(createEchoWebhook({ igVerifyToken: "instagram-fixture" }), "instagram-fixture")).status, 200);
  assert.equal((await verify(createEchoWebhook({ verifyToken: "", igVerifyToken: " " }), "")).status, 503);
});

test("failed durable write returns 503 and schedules no work", async () => {
  const webhook = createEchoWebhook({
    pageId, psid, appSecret, async accept() { throw Error("Unavailable"); },
    process() { assert.fail("must not run"); }, defer() { assert.fail("must not schedule"); },
  });
  assert.equal((await webhook(signed([echo("retry")]))).status, 503);
});

test("Graph rejects malformed authorization header values before issuing a request", async () => {
  const fetchImpl = () => assert.fail("no network request should be issued");
  for (const [token, reason] of [
    ["fixture\ninvalid value", "GRAPH_AUTH_TOKEN_CONTAINS_LINE_BREAK"],
    ["fixture\u200bvalue", "GRAPH_AUTH_TOKEN_CONTAINS_NON_LATIN1"],
  ]) {
    const graph = createGraphClient({ token, fetchImpl });
    await assert.rejects(graph.request("me", { fields: "id" }), { message: reason });
  }
});

test("Graph unwraps a bearer value pasted across lines before verifying the page", async () => {
  const graph = createGraphClient({
    token: "fixture-\r\nvalue",
    async fetchImpl(url, { headers }) {
      assert.equal(new URL(url).pathname.split("/").at(-1), "me");
      assert.equal(headers.get("Authorization"), "Bearer fixture-value");
      return Response.json({ id: pageId });
    },
  });
  assert.deepEqual(await graph.request("me", { fields: "id" }), { id: pageId });
});

function fakeDb(tables, rpc) {
  return {
    rpc,
    from(table) {
      const filters = [];
      let patch;
      let single = false;
      let cap = Infinity;
      const query = {
        select() { return query; },
        update(values) { patch = values; return query; },
        eq(key, value) { filters.push((row) => key === "orders.status" ? row.orders?.status === value : row[key] === value); return query; },
        neq(key, value) { filters.push((row) => row[key] !== value); return query; },
        or(value) {
          const numbers = value.match(/\d+/g);
          filters.push((row) => numbers.includes(row.phone) || numbers.includes(row.phone2));
          return query;
        },
        in(key, values) { filters.push((row) => values.includes(row[key])); return query; },
        is(key, value) { filters.push((row) => (row[key] ?? null) === value); return query; },
        not(key, operation, value) { assert.equal(operation, "is"); filters.push((row) => (row[key] ?? null) !== value); return query; },
        lte(key, value) { filters.push((row) => Date.parse(row[key]) <= Date.parse(value)); return query; },
        lt(key, value) { filters.push((row) => row[key] < value); return query; },
        gt(key, value) { filters.push((row) => row[key] > value); return query; },
        limit(value) { cap = value; return query; },
        order() { return query; },
        single() { single = true; return query; },
        maybeSingle() { single = true; return query; },
        async then(resolve) {
          const rows = tables[table].filter((row) => filters.every((filter) => filter(row))).slice(0, cap);
          if (patch) rows.forEach((row) => Object.assign(row, patch));
          resolve({ data: structuredClone(single ? rows[0] : rows), error: null });
        },
      };
      return query;
    },
  };
}

function graphFixture({ text = candidateText, address = "طرابلس الفرناج", attached = [], conflictingCity = false, secondPhone = false, repeat = false } = {}) {
  const calls = [];
  const labels = [{ id: "12", page_label_name: "make order" }, ...attached];
  const pageLabels = [...attached];
  const graph = createGraphClient({
    token: "test-graph-token",
    async fetchImpl(input, init) {
      const { pathname, searchParams } = new URL(input);
      const path = pathname.replace(/^\/v\d+\.\d+\//, "");
      calls.push([init.method, path]);
      if (path === "me") return Response.json({ id: pageId });
      if (path === pageId + "/conversations") {
        assert.equal(searchParams.get("user_id"), psid);
        return Response.json({ data: [{ id: "thread_1", participants: { data: [{ id: pageId }, { id: psid, name: "Test customer" }] } }] });
      }
      if (path === "thread_1/messages") {
        return Response.json({ data: [
          { id: "sale", created_time: sent, from: { id: pageId }, message: text },
          ...(secondPhone ? [{ id: "second-phone", created_time: "2026-11-29T10:12:30Z", from: { id: psid }, message: "0923456789" }] : []),
          { id: "current", created_time: "2026-11-29T10:12:00Z", from: { id: psid }, message: repeat ? "تمام" : "0912345678 " + address },
          ...(conflictingCity ? [{ id: "earlier-address", created_time: "2026-11-29T10:11:00Z", from: { id: psid }, message: "مصراتة" }] : []),
          { id: "previous-sale", created_time: "2026-11-20T10:15:00Z", from: { id: pageId }, message: "الاجمالي 115 د بتوصيل غدوا توصلك\nD01/m" },
          { id: "old", created_time: "2026-11-20T10:12:00Z", from: { id: psid }, message: repeat ? "0912345678 " + address : "0944444444 مصراتة" },
        ] });
      }
      if (path === psid + "/custom_labels") assert.fail("customer label reads are unsupported");
      if (path === pageId + "/custom_labels") {
        if (init.method === "GET") return Response.json({ data: pageLabels });
        const page_label_name = new URLSearchParams(init.body).get("page_label_name");
        const id = page_label_name === "765432" ? "15" : "14";
        pageLabels.push({ id, page_label_name });
        return Response.json({ id });
      }
      const labelId = path.split("/")[0];
      if (init.method === "POST") {
        assert.equal(new URLSearchParams(init.body).get("user"), psid);
        labels.push(pageLabels.find((label) => label.id === labelId));
        return Response.json({ success: true });
      }
      if (init.method === "DELETE") {
        assert.equal(searchParams.get("user"), psid);
        const position = labels.findIndex((label) => label.id === labelId);
        if (position >= 0) labels.splice(position, 1);
        return Response.json({ success: true });
      }
      assert.fail("Unexpected Graph request " + path);
    },
  });
  return { graph, labels, calls };
}

function reserveTestLabel(rows, { p_mid }) {
  const row = rows.find(item => item.mid === p_mid);
  if (!row || row.label_removed_at || row.label_removal_attempted_at) return { data: false };
  row.label_removal_attempted_at = sent;
  return { data: true };
}

function workerFixture({ mayar = false, existingOrder = false, conflictingCity = false, echoAddress = "", repeat = false, createError = null, accountId = pageId } = {}) {
  const event = {
    page_id: accountId, psid, mid: "sale", sent_at: sent, claim_token: "claim",
    classification: { kind: "candidate", total: mayar ? 25 : 195, items: [{ code: "D01", size: "XL", quantity: 2 }] },
    order_id: existingOrder ? "order" : null,
  };
  const old = { page_id: pageId, psid, mid: "previous-sale", sent_at: "2026-11-20T10:15:00Z", label_id: "11", label_code: "A1012" };
  const order = { id: "order", order_code: "A1013", courier_id: mayar ? null : "courier" };
  const tables = {
    adora_order_echo_inbox: [event, old],
    cities: [{ id: "city", name: mayar ? "بنغازي ." : "طرابلس (خاصة)", is_active: true, mayar_zone_id: mayar ? 3 : null }],
    areas: [{ id: "area", city_id: "city", name: mayar ? "الليثي" : "الفرناج", is_active: true, mayar_subzone_id: mayar ? 4 : null }],
    customers: [],
    orders: [order],
    agent_product_codes: [{ code: "D01", product_id: "product", color_name: "black", is_active: true }],
    products: [{ id: "product", store_id: "store", is_active: true }],
    product_variants: [{ id: "variant", store_id: "store", product_id: "product", color: "black", size: "XL", is_active: true, stock_quantity: 8, sale_price: 100, cost_price: 50 }],
    stores: [{ id: "store", name: "Adora", is_active: true }],
  };
  if (conflictingCity) { tables.cities.push({ id: "misrata", name: "مصراتة .", is_active: true, mayar_zone_id: 7 }); tables.areas.push({ id: "misrata-city-area", city_id: "misrata", name: "مصراتة", is_active: true, mayar_subzone_id: 8 }); }
  let orderCalls = 0;
  const db = fakeDb(tables, async (method, args) => {
    if (method === "adora_reserve_label_removal") return reserveTestLabel(tables.adora_order_echo_inbox, args);
    if (method === "adora_claim_echo_once") {
      assert.deepEqual(args, { p_page: accountId, p_psid: psid, p_mid: "sale" });
      if (event.state && event.state !== "received") return { data: [] };
      event.claim_token = "claim";
      event.state = "processing";
      return { data: [structuredClone(event)] };
    }
    assert.equal(method, "adora_create_echo_order");
    assert.equal(args.p_order.phone, "0912345678");
    if (echoAddress) {
      assert.equal(args.p_order.city, "طرابلس (خاصة)");
      assert.equal(args.p_order.area, "الفرناج");
      assert.equal(args.p_order.phone2, "0923456789");
    }
    assert.equal(args.p_order.plan.productsTotal, mayar ? 0 : 180);
    assert.equal(args.p_order.plan.bankTransferAmount, mayar ? 200 : 0);
    assert.equal(args.p_order.customerName, "Test customer");
    assert.equal(args.p_order.plan.cart[0].quantity, 2);
    assert.equal(args.p_order.plan.cart[0].variant_id, "variant");
    orderCalls++;
    if (createError) return { error: { code: "P0001", message: createError } };
    event.order_id = "order";
    return { data: "order" };
  });

  const graph = graphFixture({
    conflictingCity, secondPhone: Boolean(echoAddress), repeat,
    text: mayar ? "الإجمالي 25 دينار\nD01/xl/2" : candidateText + echoAddress,
    address: mayar ? "بنغازي الليثي" : "طرابلس الفرناج",
    attached: [{ id: "11", page_label_name: "A1012" }, { id: "19", page_label_name: "A9000" }],
  });
  return { db, tables, ...graph, mid: event.mid, event, old, order, orderCalls: () => orderCalls };
}

test("Instagram orders share the claim and fulfillment flow, skip labels, and attempt one success notice", async () => {
  for (const mayar of [false, true]) {
    const accountId = "300";
    const fixture = workerFixture({ mayar, repeat: true, accountId });
    const notices = [];
    let dispatches = 0;
    const graph = {
      request: async () => ({ id: pageId }),
      async readInstagramConversation(scope) {
        assert.deepEqual([scope.pageId, scope.instagramBusinessId, scope.igsid], [pageId, accountId, psid]);
        const history = await fixture.graph.readConversation({ ...scope, psid });
        return {
          ...history, customerUsername: "test.customer", olderMessages: undefined,
          messages: history.messages.map(row => row.from.id === pageId ? { ...row, from: { id: accountId } } : row),
        };
      },
    };
    const options = {
      ...fixture, graph, pageId: accountId, psid, instagramPageId: pageId, createOrders: true, actor: "actor",
      async sendMayar() { dispatches++; return "765432"; },
      async notifyInstagramSuccess(details) {
        assert.equal(fixture.event.state, "completed");
        notices.push(details);
        return { state: "unknown", code: "TELEGRAM_DELIVERY_UNKNOWN" };
      },
    };
    await Promise.all([processNextEcho(options), processNextEcho(options)]);
    assert.equal(fixture.orderCalls(), 1);
    assert.equal(dispatches, mayar ? 1 : 0);
    assert.equal(fixture.event.state, "completed");
    assert.equal(fixture.event.label_id, undefined);
    assert.equal(fixture.old.label_removed_at, undefined);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].username, "test.customer");
    assert.equal(notices[0].code, mayar ? "765432" : "A1013");
    assert.equal(fixture.event.result.telegramSuccessError, "TELEGRAM_DELIVERY_UNKNOWN");
  }
});

test("Instagram notice uses an actual username or the unavailable marker and Tripoli time", () => {
  const details = { code: "A1013", createdAt: "2026-12-07T23:45:00Z" };
  const message = formatInstagramOrderSuccess({ ...details, username: "test.customer" });
  assert.match(message, /@test\.customer/);
  assert.match(message, /08\/12\/2026 - 01:45/);
  assert.match(formatInstagramOrderSuccess(details), /غير متاح/);
});

test("the verified echo address wins over conflicting customer messages with the same customer phone", async () => {
  const fixture = workerFixture({ conflictingCity: true, echoAddress: "\nالفرناج" });
  await processNextEcho({ ...fixture, pageId, psid, createOrders: true, actor: "actor" });
  assert.equal(fixture.event.state, "completed");
  assert.equal(fixture.orderCalls(), 1);
});

test("repeat sales use historical contact with the current cart and the existing Mayar or private delivery flow", async () => {
  for (const mayar of [false, true]) {
    const fixture = workerFixture({ mayar, repeat: true });
    let dispatches = 0;
    const options = { ...fixture, pageId, psid, createOrders: true, actor: "actor", async sendMayar() {
      assert.equal(mayar, true);
      dispatches++;
      return "765432";
    } };
    assert.equal(await processNextEcho(options), true);
    assert.equal(await processNextEcho(options), false);
    assert.equal(fixture.event.state, "completed");
    assert.equal(fixture.orderCalls(), 1);
    assert.equal(dispatches, mayar ? 1 : 0);
    assert.equal(fixture.event.label_code, mayar ? "765432" : "A1013");
  }
});

test("cancellation keeps its purge outcome and stops after one failed label removal", async () => {
  const earlier = { page_id: pageId, psid, mid: "sale", sent_at: sent, classification: { kind: "candidate" },
    label_id: "14", label_code: "A1013", make_order_label_id: "12" };
  const event = { page_id: pageId, psid, mid: "cancel", sent_at: "2026-11-29T10:20:00Z",
    classification: { kind: "cancel" }, claim_token: "claim" };
  const tables = { adora_order_echo_inbox: [earlier, event] };
  const labels = new Set(["14", "12", "19"]);
  let deletions = 0;
  let reads = 0;
  let removals = 0;
  const alerts = [];
  const db = fakeDb(tables, (method, args) => {
    if (method === "adora_reserve_label_removal") return reserveTestLabel(tables.adora_order_echo_inbox, args);
    if (method === "adora_claim_echo_once") {
      if (event.state && event.state !== "received") return { data: [] };
      event.claim_token = "claim";
      return { data: [structuredClone(event)] };
    }
    assert.equal(method, "adora_cancel_echo_order");
    assert.equal(args.p_sale_mid, earlier.mid);
    assert.equal(event.result, undefined, "a persisted cancellation must never call the deletion RPC again");
    deletions++;
    earlier.state = "purged";
    event.result = { cancelledSaleMid: "sale", orderCode: "A1013", keepMakeOrder: false };
    return { data: event.result };
  });
  const graph = {
    request: async () => ({ id: pageId }),
    async readConversation() {
      reads++;
      return { historyComplete: true, messages: [
        { id: event.mid, created_time: event.sent_at, from: { id: pageId }, message: "تم الغي الطلب" },
        { id: earlier.mid, created_time: earlier.sent_at, from: { id: pageId }, message: candidateText },
      ] };
    },
    async removeOrderLabel({ labelId, orderCode }) {
      assert.equal(orderCode, "A1013");
      removals++;
      throw Error("TEST_LABEL_FAILURE");
    },
  };
  const options = { db, graph, pageId, psid, mid: event.mid, createOrders: true,
    notify: args => alerts.push(args), sendMayar: () => assert.fail("Mayar") };
  assert.equal(await processNextEcho(options), true);
  assert.equal(await processNextEcho(options), false);
  assert.equal(event.state, "review");
  assert.equal(event.reason, "TEST_LABEL_FAILURE");
  assert.equal(deletions, 1);
  assert.equal(reads, 1);
  assert.equal(removals, 1);
  assert.equal(alerts.length, 1);
  assert.deepEqual([...labels], ["14", "12", "19"]);
});

test("legacy cancellation retry stays frozen without contacting Meta or ERP mutation RPCs", async () => {
  const result = { cancelledSaleMid: "sale", orderCode: "A1059", keepMakeOrder: false };
  const event = { page_id: pageId, psid, mid: "cancel", classification: { kind: "cancel" },
    state: "retry", failure_stage: "label_cleanup", reason: "LABEL_REMOVAL_NOT_VERIFIED", result };
  const sale = { page_id: pageId, psid, mid: "sale", state: "purged", purged_order_code: "A1059",
    label_id: "14", label_code: "A1059", label_removed_at: sent, make_order_label_id: "12" };
  const originalSale = structuredClone(sale);
  const db = fakeDb({ adora_order_echo_inbox: [sale, event] }, method => {
    assert.equal(method, "adora_claim_echo_once");
    return { data: [] };
  });
  const options = { db, pageId, psid, mid: event.mid, createOrders: true, graphFactory: () => assert.fail("no Meta calls") };
  assert.equal(await processNextEcho(options), false);
  assert.equal(event.state, "retry");
  assert.equal(event.reason, "LABEL_REMOVAL_NOT_VERIFIED");
  assert.deepEqual(event.result, result);
  assert.deepEqual(sale, originalSale);
});

test("Tripoli creates once, verifies new label, then removes only the recorded old label", async () => {
  const fixture = workerFixture();
  const options = { ...fixture, pageId, psid, createOrders: true, actor: "actor", sendMayar: () => assert.fail("private courier") };
  assert.equal(await processNextEcho(options), true);
  assert.equal(await processNextEcho(options), false);
  assert.equal(fixture.orderCalls(), 1);
  assert.equal(fixture.event.state, "completed");
  assert.ok(fixture.old.label_removed_at);
  assert.deepEqual(fixture.labels.map((label) => label.page_label_name), ["make order", "A9000", "A1013"]);
  const posted = fixture.calls.findIndex(([method, path]) => method === "POST" && path === "14/label");
  const deleted = fixture.calls.findIndex(([method]) => method === "DELETE");
  assert.ok(posted >= 0 && posted < deleted);
  assert.equal(fixture.event.result.labelAttachment.state, "confirmed");
});

test("Mayar shipment or persistence failures end in review and notify once", async () => {
  for (const [stage, reason] of [
    ["shipment", "MAYAR_DISPATCH_ALREADY_ATTEMPTED"],
    ["shipment_persistence", "MAYAR_CODE_SAVE_FAILED"],
  ]) {
    const fixture = workerFixture({ mayar: true });
    let attempts = 0;
    const alerts = [];
    const options = {
      ...fixture, pageId, psid, createOrders: true, notify: alert => alerts.push(alert),
      async sendMayar({ onStep }) {
        attempts++;
        onStep(stage);
        throw Error(reason);
      },
    };
    assert.equal(await processNextEcho(options), true);
    assert.equal(await processNextEcho(options), false);
    assert.equal(fixture.event.state, "review");
    assert.equal(fixture.event.failure_stage, stage);
    assert.equal(fixture.event.reason, reason);
    assert.equal(fixture.event.shipment_confirmed_at, undefined);
    assert.deepEqual(alerts, [{ mid: "sale", stage, reason }]);
    assert.equal(attempts, 1);
    assert.equal(fixture.orderCalls(), 1);
    assert.ok(fixture.calls.every(([method]) => method === "GET"));
  }
});

test("cleanup waits 20 days after completion and retains MID and unrelated labels", async () => {
  const fixture = workerFixture();
  await processNextEcho({ ...fixture, pageId, psid, createOrders: true, actor: "actor" });
  fixture.event.orders = { status: "delivered" };
  fixture.event.completed_seen_at = "2026-11-01T00:00:00Z";
  await cleanCompletedEchoLabels({ ...fixture, pageId, psid, now: new Date("2026-11-20T23:59:59Z") });
  assert.equal(fixture.event.label_removed_at, undefined);
  await cleanCompletedEchoLabels({ ...fixture, pageId, psid, now: new Date("2026-11-21T00:00:00Z") });
  assert.ok(fixture.event.label_removed_at);
  assert.equal(fixture.event.mid, "sale");
  assert.equal(fixture.event.order_id, "order");
  assert.equal(fixture.event.make_order_label_id, undefined);
  assert.deepEqual(fixture.labels.map((label) => label.page_label_name), ["make order", "A9000"]);
});

test("maintenance does not revisit a removed order code even when a legacy make order is recorded", async () => {
  const fixture = workerFixture();
  await processNextEcho({ ...fixture, pageId, psid, createOrders: true, actor: "actor" });
  fixture.event.orders = { status: "delivered" };
  fixture.event.completed_seen_at = "2026-11-01T00:00:00Z";
  fixture.event.label_removed_at = sent;
  fixture.event.make_order_label_id = "12";
  const calls = fixture.calls.length;
  await cleanCompletedEchoLabels({ ...fixture, pageId, psid, now: new Date("2026-12-01T00:00:00Z") });
  assert.equal(fixture.calls.length, calls);
  assert.equal(fixture.event.label_removed_at, sent);
});

test("manual purge attempts its tracked Messenger removal immediately and shares the daily reservation", async () => {
  for (const fail of [false, true]) {
    const fixture = workerFixture();
    const match = { page_id: pageId, psid, state: "purged", mid: "purged-order", purged_order_id: "deleted-order",
      label_id: "11", label_code: "A1012" };
    const newer = { page_id: pageId, psid, state: "completed", mid: "newer", label_id: "19", label_code: "A9000" };
    const unrelated = { ...match, page_id: "instagram-business", mid: "instagram", purged_order_id: "instagram-order" };
    const rows = [match, newer, unrelated];
    const db = fakeDb({ adora_order_echo_inbox: rows }, (method, args) => {
      assert.equal(method, "adora_reserve_label_removal");
      return reserveTestLabel(rows, args);
    });
    const attempts = [];
    const alerts = [];
    const graph = { ...fixture.graph, async removeOrderLabel(args) {
      attempts.push(args.labelId);
      if (fail) throw Error("LABEL_REMOVAL_UNCONFIRMED");
      return fixture.graph.removeOrderLabel(args);
    } };
    const options = { db, graphFactory: () => graph, pageId, orderId: "deleted-order", notify: alert => alerts.push(alert) };
    await Promise.all([removePurgedEchoLabel(options), cleanCompletedEchoLabels(options)]);
    await removePurgedEchoLabel(options);
    assert.deepEqual(attempts, ["11"]);
    assert.equal(Boolean(match.label_removed_at), !fail);
    assert.equal(match.state, "purged");
    assert.equal(alerts.length, fail ? 1 : 0);
    if (fail) assert.equal(match.reason, "LABEL_REMOVAL_UNCONFIRMED");
    assert.equal(newer.label_removal_attempted_at, undefined);
    assert.equal(unrelated.label_removal_attempted_at, undefined);
  }
});

test("review after failed prior-label removal keeps newly confirmed label eligible for retention", async () => {
  const fixture = workerFixture();
  const attempts = [];
  const graph = { ...fixture.graph, async removeOrderLabel(args) {
    attempts.push(args.labelId);
    if (args.labelId === "11") throw Error("LABEL_REMOVAL_UNCONFIRMED");
    return fixture.graph.removeOrderLabel(args);
  } };
  await processNextEcho({ ...fixture, graph, pageId, psid, createOrders: true, actor: "actor" });
  assert.equal(fixture.event.state, "review");
  assert.equal(fixture.event.failure_stage, "old_label");
  assert.equal(fixture.event.result.labelAttachment.state, "confirmed");
  fixture.event.orders = { status: "delivered" };
  fixture.event.completed_seen_at = "2026-11-01T00:00:00Z";
  await cleanCompletedEchoLabels({ ...fixture, graph, pageId, psid, now: new Date("2026-11-21T00:00:00Z") });
  assert.ok(fixture.event.label_removed_at);
  assert.equal(fixture.event.state, "review");
  assert.deepEqual(attempts, ["11", "14"]);
});

test("daily cleanup reserves a failed removal once across concurrent runs and the following day", async () => {
  const fixture = workerFixture();
  await processNextEcho({ ...fixture, pageId, psid, createOrders: true, actor: "actor" });
  fixture.event.orders = { status: "delivered" };
  fixture.event.completed_seen_at = "2026-11-01T00:00:00Z";
  let removals = 0;
  const alerts = [];
  const options = { ...fixture, pageId, psid, now: new Date("2026-11-21T00:00:00Z"),
    notify: alert => alerts.push(alert),
    graph: { ...fixture.graph, async removeOrderLabel() { removals++; throw Error("GRAPH_ERROR_503_1"); } },
  };
  await Promise.all([cleanCompletedEchoLabels(options), cleanCompletedEchoLabels(options)]);
  await cleanCompletedEchoLabels({ ...options, now: new Date("2026-11-22T00:00:00Z") });
  assert.equal(removals, 1);
  assert.equal(fixture.event.label_removed_at, undefined);
  assert.equal(fixture.event.reason, "GRAPH_ERROR_503_1");
  assert.deepEqual(alerts, [{ mid: "sale", stage: "label_cleanup", reason: "GRAPH_ERROR_503_1" }]);
});

test("validation, ERP insertion, label creation and label attachment each end after one notified failure", async () => {
  for (const stage of ["preview_contact", "order", "label_create", "label_attach"]) {
    const fixture = workerFixture({ conflictingCity: stage === "preview_contact",
      createError: stage === "order" ? "FIXTURE_CREATE_FAILED" : null });
    const alerts = [];
    let labelAttempts = 0;
    const options = { ...fixture, pageId, psid, createOrders: true, actor: "actor",
      notify: alert => alerts.push(alert),
      graph: { ...fixture.graph,
        async createOrderLabel() {
          if (stage === "label_create") { labelAttempts++; throw Error("GRAPH_ERROR_503_1"); }
          return "14";
        },
        async attachOrderLabel() {
          labelAttempts++;
          assert.deepEqual(fixture.event.result.labelAttachment, { labelId: "14", state: "pending" });
          throw Error("GRAPH_ERROR_503_1");
        },
      },
    };
    assert.equal(await processNextEcho(options), true);
    assert.equal(await processNextEcho(options), false);
    assert.equal(fixture.event.state, "review");
    assert.equal(fixture.event.failure_stage, stage);
    assert.equal(alerts.length, 1);
    assert.equal(labelAttempts, stage.startsWith("label_") ? 1 : 0);
    if (stage === "label_attach") {
      assert.equal(fixture.event.result.labelAttachment.state, "uncertain");
      assert.equal(fixture.event.label_id, undefined);
    }
  }
});

test("only the authenticated daily route can request due-label cleanup and no idle path claims events", async () => {
  const db = fakeDb({ adora_order_echo_inbox: [] }, () => assert.fail("no RPC when nothing is due"));
  let cleanups = 0;
  const webhook = createEchoWebhook({
    pageId, psid, appSecret, maintenanceToken: "fixture-only",
    process: () => assert.fail("no order or notification polling"),
    cleanup: () => {
      cleanups++;
      return cleanCompletedEchoLabels({ db, graphFactory: () => assert.fail("no Graph on empty cleanup"), pageId, psid });
    },
  });
  const request = target => new Request(target, { method: "POST", headers: { authorization: "Bearer fixture-only" } });
  assert.equal((await webhook(request(url))).status, 403);
  assert.equal(cleanups, 0);
  assert.equal((await webhook(request(url + "?task=label-retention"))).status, 204);
  assert.equal(cleanups, 1);
});

test("preview mode reads the targeted conversation without orders, shipments, or labels", async () => {
  const fixture = workerFixture();
  const options = { ...fixture, pageId, psid, sendMayar: () => assert.fail("dry run must not ship") };
  assert.equal(await processNextEcho(options), true);
  assert.equal(fixture.event.state, "dry_run_ready");
  assert.equal(fixture.event.result.previewOnly, true);
  assert.equal(fixture.orderCalls(), 0);
  assert.ok(fixture.calls.every(([method]) => method === "GET"));
});

test("a complete latest address resolves preview only while order creation still blocks conflicting cities", async () => {
  const dryRun = workerFixture({ conflictingCity: true });
  await processNextEcho({ ...dryRun, pageId, psid });
  assert.equal(dryRun.event.state, "dry_run_ready");
  assert.equal(dryRun.event.result.city, "طرابلس (خاصة)");
  assert.deepEqual(dryRun.event.result.contactSource.candidateCities, ["طرابلس (خاصة)", "مصراتة ."]);
  assert.equal(dryRun.orderCalls(), 0);

  const live = workerFixture({ conflictingCity: true });
  await processNextEcho({ ...live, pageId, psid, createOrders: true });
  assert.equal(live.event.state, "review");
  assert.equal(live.event.reason, "AMBIGUOUS_CITY");
  assert.equal(live.orderCalls(), 0);
});

test("private-only operation creates private Tripoli orders and blocks Mayar before creation", async () => {
  const sendMayar = () => assert.fail("the pilot must not ship");
  const approved = workerFixture();
  await processNextEcho({ ...approved, pageId, psid, createOrders: true, privateTripoliOnly: true, sendMayar });
  assert.equal(approved.event.state, "completed");
  assert.equal(approved.orderCalls(), 1);

  for (const existingOrder of [false, true]) {
    const mayar = workerFixture({ mayar: true, existingOrder });
    await processNextEcho({ ...mayar, pageId, psid, createOrders: true, privateTripoliOnly: true, sendMayar });
    assert.equal(mayar.event.state, "review");
    assert.equal(mayar.event.reason, "MAYAR_PILOT_NOT_ENABLED");
    assert.equal(mayar.orderCalls(), 0);
  }
});

test("a newly accepted classification can be verified against its Meta MID before creating", async () => {
  const fixture = workerFixture();
  fixture.event.classification = { kind: "review", reason: "AMBIGUOUS_SALE_FORMAT" };
  await processNextEcho({ ...fixture, pageId, psid, createOrders: true, privateTripoliOnly: true });
  assert.equal(fixture.event.state, "completed");
  assert.equal(fixture.event.mid, "sale");
  assert.equal(fixture.event.classification.total, 195);
  assert.equal(fixture.orderCalls(), 1);
});

test("a failed old-label removal ends without creating the order or shipment again", async () => {
  const fixture = workerFixture({ mayar: true, existingOrder: true });
  let shipments = 0;
  let removals = 0;
  const options = {
    ...fixture, pageId, psid, createOrders: true,
    graph: {
      ...fixture.graph,
      async removeOrderLabel(args) {
        if (++removals === 1) throw Error("TEMPORARY_GRAPH_FAILURE");
        return fixture.graph.removeOrderLabel(args);
      },
    },
    async sendMayar() {
      shipments++;
      fixture.order.mayar_shipment_code = "765432";
      return "765432";
    },
  };
  await processNextEcho(options);
  assert.equal(fixture.event.failure_stage, "old_label");
  assert.equal(fixture.event.label_code, "765432");
  await processNextEcho(options);
  assert.equal(fixture.event.state, "review");
  assert.equal(removals, 1);
  assert.equal(shipments, 1);
  assert.equal(fixture.orderCalls(), 0);
  assert.equal(fixture.calls.filter(([method, path]) => method === "POST" && path.endsWith("/label")).length, 1);
});

test("a matching Page label without recorded ownership is never adopted", async () => {
  const seen = [];
  const graph = createGraphClient({ token: "fixture", async fetchImpl(url, { method }) {
    seen.push([method, new URL(url).pathname]);
    return Response.json({ data: [{ id: "99", page_label_name: "A1013" }] });
  } });
  await assert.rejects(graph.createOrderLabel({ pageId, orderCode: "A1013" }), /PAGE_LABEL_ALREADY_EXISTS_WITHOUT_OWNERSHIP/);
  assert.deepEqual(seen, [["GET", "/v27.0/100/custom_labels"]]);
});

test("a recorded attachment is not marked removed without explicit Meta success", async () => {
  const seen = [];
  const graph = createGraphClient({ token: "fixture", async fetchImpl(url, { method }) {
    seen.push([method, new URL(url).pathname]);
    return Response.json({ success: false });
  } });
  await assert.rejects(graph.removeOrderLabel({ psid, labelId: "99", orderCode: "A1013" }), /LABEL_REMOVAL_UNCONFIRMED/);
  assert.deepEqual(seen, [["DELETE", "/v27.0/99/label"]]);
});

test("verified sale edits reuse inventory and original ownership across successive commands and cancellation", async () => {
  for(const instagram of [false,true]){
    const account=instagram?"300":pageId;
    const owner={mid:"original",page_id:account,psid,sent_at:"2026-12-07T11:00:00Z",state:"completed",
      classification:{kind:"candidate"},order_id:"order",label_id:instagram?null:"14",label_code:"A1013"};
    const booked={id:"order",status:"new",printed_at:null,store_id:"store",total_amount:180,shipping_fee:15,courier_id:"courier",
      adora_mutation_revision:0,customers:{cities:{name:"طرابلس (خاصة)"},areas:{name:"الفرناج"}},
      order_items:[{variant_id:"variant",quantity:2}]};
    const tables={adora_order_echo_inbox:[owner],orders:[booked],
      cities:[{id:"city",name:"طرابلس (خاصة)",is_active:true}],
      areas:[{id:"far",city_id:"city",name:"الفرناج",is_active:true},{id:"taj",city_id:"city",name:"تاجوراء",is_active:true}],
      agent_product_codes:[{code:"D01",product_id:"product",color_name:"black",is_active:true}],
      products:[{id:"product",store_id:"store",is_active:true}],
      product_variants:[{id:"variant",store_id:"store",product_id:"product",color:"black",size:"XL",is_active:true,stock_quantity:0,sale_price:90,cost_price:30}],
      stores:[{id:"store",name:"Adora",is_active:true}]};
    const messages=[{id:owner.mid,from:{id:account},message:"الاجمالي 195 د\nD01/xl/2",created_time:owner.sent_at}];
    const changes=[],removals=[];
    const db=fakeDb(tables,(method,args)=>{
      const e=tables.adora_order_echo_inbox.find(row=>row.mid===args.p_mid);
      if(method==="adora_claim_echo_once"){
        if(e.state!=="received")return {data:[]};
        Object.assign(e,{state:"processing",claim_token:"claim"});
        return {data:[structuredClone(e)]};
      }
      if(method==="adora_apply_claimed_order_edit"){
        assert.equal(args.p_order_id,owner.order_id);
        assert.equal(args.p_expected_revision,booked.adora_mutation_revision++);
        changes.push(args.p_patch);
        if(args.p_patch.cart)booked.order_items=args.p_patch.cart.map(({variant_id,quantity})=>({variant_id,quantity}));
        Object.assign(e,{state:"completed",result:{modifiedSaleMid:owner.mid},claim_token:null});
        return {data:e.result};
      }
      if(method==="adora_cancel_echo_order"){
        const latest=tables.adora_order_echo_inbox.find(row=>row.mid===args.p_sale_mid);
        assert.equal(latest.result.modifiedSaleMid,owner.mid);
        owner.state="purged";
        owner.order_id=null;
        return {data:{cancelledSaleMid:owner.mid,orderCode:"A1013"}};
      }
      if(method==="adora_reserve_label_removal")return reserveTestLabel(tables.adora_order_echo_inbox,args);
      assert.fail("unexpected RPC "+method);
    });
    const conversation=()=>({messages,historyComplete:true});
    const graph={request:async()=>({id:pageId}),readConversation:conversation,readInstagramConversation:conversation,
      async removeOrderLabel({labelId}){removals.push(labelId);}};
    for(const [minute,text] of ["تعديل\nD01/xl/2","تعديل\n0914456789","تعديل\nتاجوراء","الاجمالي 105 د بتوصيل\nD01/xl","تم الغي الطلب"].entries()){
      const mid="action-"+minute, sentAt="2026-12-07T11:0"+(minute+1)+":00Z";
      const event={mid,page_id:account,psid,sent_at:sentAt,state:"received",classification:classifyAdoraEcho(text)};
      tables.adora_order_echo_inbox.push(event);
      messages.unshift({id:mid,from:{id:account},message:text,created_time:sentAt});
      assert.equal(await processNextEcho({db,graph,pageId:account,psid,mid,instagramPageId:instagram?pageId:null,
        createOrders:true,actor:"actor",sendMayar:()=>assert.fail("no re-dispatch")}),true);
      assert.equal(event.state,"completed",event.reason);
    }
    assert.equal(changes[0].productsTotal,180);
    assert.deepEqual(changes[1],{phone:"0914456789"});
    assert.equal(changes[2].areaId,"taj");
    assert.equal(changes[3].productsTotal,90);
    assert.equal(changes[3].cart[0].quantity,1);
    assert.deepEqual(removals,instagram?[]:["14"]);
    assert.equal(owner.state,"purged");
  }
});

test("an eligible total creates a fresh order after the verified predecessor leaves the editable stage",async()=>{
  for(const state of [{status:"delivered",printed_at:null},{status:"new",printed_at:"2026-11-21T10:15:00Z"}]){
    const fixture=workerFixture({repeat:true});
    Object.assign(fixture.old,{classification:{kind:"candidate"},state:"completed",order_id:"older-order"});
    fixture.tables.customers.push({id:"customer",phone:"0912345678"});
    fixture.tables.orders.push({id:"older-order",customer_id:"customer",...state});
    let plans=0;
    const rpc=fixture.db.rpc;
    fixture.db.rpc=(method,args)=>{
      if(method==="adora_create_echo_order"){
        assert.equal(args.p_order.closedOrderId,state.printed_at?"older-order":undefined);
        plans++;
      }
      return rpc(method,args);
    };
    await processNextEcho({...fixture,pageId,psid,createOrders:true,actor:"actor",sendMayar:()=>assert.fail("private order")});
    assert.equal(fixture.event.state,"completed",fixture.event.reason);
    assert.equal(plans,1);
  }
});

test("same-carrier address changes reconcile a different fee without changing the agreed collection", async () => {
  const products=[{variant_id:"variant",quantity:2,product_variants:{sale_price:100,cost_price:30}}];
  const data={
    cities:[
      {id:"tripoli",name:"طرابلس (خاصة)",is_active:true},
      {id:"benghazi",name:"بنغازي",is_active:true,mayar_zone_id:2},
      {id:"misrata",name:"مصراتة .",is_active:true,mayar_zone_id:3},
    ],
    areas:[
      {id:"far",city_id:"tripoli",name:"الفرناج",is_active:true},
      {id:"khal",city_id:"tripoli",name:"الخله",is_active:true},
      {id:"lithi",city_id:"benghazi",name:"الليثي",is_active:true,mayar_subzone_id:4},
      {id:"island",city_id:"misrata",name:"الجزيرة",is_active:true,mayar_subzone_id:5},
      {id:"misrata-default",city_id:"misrata",name:"مصراتة",is_active:true,mayar_subzone_id:6},
    ],
  };
  for(const scenario of [
    {city:"طرابلس (خاصة)",area:"الفرناج",address:"الخلة",fee:15,target:"khal",productsTotal:175,collectionTotal:195},
    {city:"بنغازي",area:"الليثي",address:"مصراتة الجزيرة",fee:0,target:"island",productsTotal:185},
  ]){
    const text="تعديل\n"+scenario.address;
    const event={mid:"edit",page_id:pageId,psid,sent_at:sent,classification:classifyAdoraEcho(text)};
    const graph={request:async()=>({id:pageId}),readConversation:async()=>({historyComplete:true,
      messages:[{id:event.mid,from:{id:pageId},created_time:sent,message:text}]})};
    const db=fakeDb(data,()=>assert.fail("preview cannot mutate"));
    const editOrder={total_amount:180,shipping_fee:scenario.fee,mayar_shipping_included:false,
      customers:{cities:{name:scenario.city},areas:{name:scenario.area}},order_items:products,
      mayar_shipment_code:scenario.fee===0?"MAY43":null};
    const preview=await prepareSalePreview({db,graph,event,editOrder,includeOrder:true});
    assert.equal(preview.state,"dry_run_ready",scenario.address+": "+preview.reason);
    assert.equal(preview.patch.areaId,scenario.target);
    assert.equal(preview.patch.productsTotal,scenario.productsTotal);
    assert.equal(preview.patch.collectionTotal,scenario.collectionTotal);
    assert.equal(preview.patch.cart.reduce((sum,row)=>sum+row.unit_price*row.quantity,0),scenario.productsTotal);
    assert.equal(Object.hasOwn(preview.patch,"mayar_shipment_code"),false);
  }
});

test("confirmed Mayar cancellation removes only the original tracked Messenger label and makes no carrier call", async () => {
  const original={mid:"mayar-sale",page_id:pageId,psid,state:"completed",order_id:"order",
    label_id:"115",label_code:"765432",shipment_confirmed_at:"2026-11-29T10:16:00Z"};
  const cancellation={mid:"cancel",page_id:pageId,psid,sent_at:"2026-11-29T10:20:00Z",
    classification:{kind:"cancel"},state:"received"};
  const rows=[original,cancellation];
  let purges=0;
  const db=fakeDb({adora_order_echo_inbox:rows},(method,args)=>{
    if(method==="adora_claim_echo_once"){
      if(cancellation.state!=="received")return {data:[]};
      Object.assign(cancellation,{state:"processing",claim_token:"claim"});
      return {data:[structuredClone(cancellation)]};
    }
    if(method==="adora_reserve_label_removal")return reserveTestLabel(rows,args);
    assert.equal(method,"adora_cancel_echo_order");
    assert.equal(args.p_sale_mid,"last-edit");
    purges++;
    Object.assign(original,{state:"purged",order_id:null});
    return {data:{cancelledSaleMid:original.mid,carrierCancellation:"owner_managed",mayarShipment:{code:"765432"}}};
  });
  const removed=[];
  const graph={request:async()=>({id:pageId}),readConversation:async()=>({historyComplete:true,messages:[
    {id:cancellation.mid,from:{id:pageId},created_time:cancellation.sent_at,message:"تم الغي الطلب"},
    {id:"last-edit",from:{id:pageId},created_time:"2026-11-29T10:18:00Z",message:"تعديل\n0914456789"},
  ]}),async removeOrderLabel(input){removed.push(input);}};
  const options={db,graph,pageId,psid,mid:cancellation.mid,createOrders:true,
    sendMayar:()=>assert.fail("cancellation must not call Mayar"),notify:()=>assert.fail("no success alert")};
  assert.equal(await processNextEcho(options),true);
  assert.equal(await processNextEcho(options),false);
  assert.equal(cancellation.state,"completed");
  assert.equal(purges,1);
  assert.deepEqual(removed,[{psid,labelId:"115",orderCode:"765432"}]);
});
