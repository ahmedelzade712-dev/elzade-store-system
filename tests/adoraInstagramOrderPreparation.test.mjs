import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { collectInstagramOrderEchoes, collectOrderEchoes } from "../supabase/functions/_shared/adoraOrderIntake.mjs";
import { createGraphClient } from "../supabase/functions/_shared/adoraOrderGraph.mjs";
import { createEchoWebhook } from "../supabase/functions/_shared/adoraOrderWebhook.mjs";

const pageId = "101";
const instagramBusinessId = "201";
const igsid = "301";
const sale = "الإجمالي 0 دينار\nV01/m\nA01/xl/2";

function envelope({ account = instagramBusinessId, sender = account, recipient = igsid, echo = true, text = sale } = {}) {
  return { object: "instagram", entry: [{ id: account, messaging: [{
    sender: { id: sender }, recipient: { id: recipient }, timestamp: 1796650000000,
    message: { mid: "sale-mid", text, ...(echo ? { is_echo: true } : {}) },
  }] }] };
}

test("Instagram sale classification shares the existing parser and keeps identities platform-specific", () => {
  const payload = envelope();
  const { candidates: [event], issues } = collectInstagramOrderEchoes(payload, instagramBusinessId, igsid);
  assert.deepEqual(issues, []);
  assert.equal(event.platform, "instagram");
  assert.equal(event.businessId, instagramBusinessId);
  assert.equal(event.igsid, igsid);
  assert.equal(event.psid, undefined);
  assert.equal(event.classification.total, 0);
  assert.equal(event.classification.items.length, 2);
  assert.equal(collectOrderEchoes(payload, pageId, igsid).candidates.length, 0);
});

test("Instagram ignores ordinary messages, incoming sale text and unauthorized identities", () => {
  for (const payload of [
    envelope({ text: "Hello" }),
    envelope({ sender: igsid, recipient: instagramBusinessId, echo: false }),
    envelope({ sender: igsid }),
    envelope({ account: pageId }),
    envelope({ recipient: "302" }),
  ]) assert.deepEqual(collectInstagramOrderEchoes(payload, instagramBusinessId, igsid), { candidates: [], issues: [] });
  assert.equal(collectInstagramOrderEchoes(envelope(), instagramBusinessId).candidates.length, 1);
});

function graphFixture(businessId, author = instagramBusinessId) {
  const requests = [];
  const graph = createGraphClient({ token: "fixture", async fetchImpl(url, init) {
    const parsed = new URL(url);
    requests.push([parsed.pathname, parsed.searchParams.get("platform"), parsed.searchParams.get("user_id"), init.method]);
    if (parsed.pathname.endsWith("/conversations")) return Response.json({ data: [{
      id: "ig-thread", participants: { data: [{ id: businessId }, { id: igsid, name: "Fixture" }] },
    }] });
    return Response.json({ data: [
      { id: "sale-mid", from: { id: author }, message: sale, created_time: "2026-12-07T12:00:00Z" },
    ] });
  } });
  return { graph, requests };
}

test("Instagram uses the linked Page with platform=instagram and verifies the Instagram sale author", async () => {
  const { graph, requests } = graphFixture(instagramBusinessId);
  const result = await graph.readInstagramConversation({ pageId, instagramBusinessId, igsid, mid: "sale-mid" });
  assert.equal(result.customerName, "Fixture");
  assert.deepEqual(requests, [
    ["/v27.0/101/conversations", "instagram", igsid, "GET"],
    ["/v27.0/ig-thread/messages", null, null, "GET"],
  ]);
});

test("Instagram rejects a Messenger participant match or a sale MID authored by the Page", async () => {
  const scope = { pageId, instagramBusinessId, igsid, mid: "sale-mid" };
  const wrongThread = graphFixture(pageId);
  await assert.rejects(wrongThread.graph.readInstagramConversation(scope), /CONVERSATION_NOT_UNIQUE/);
  assert.equal(wrongThread.requests.length, 1);
  await assert.rejects(graphFixture(instagramBusinessId, pageId).graph.readInstagramConversation(scope), /SALE_MID_NOT_VERIFIED/);
});

test("full customer intake separates account claims for identical MIDs and excludes pre-activation sales", async () => {
  const stored = new Set();
  const work = [];
  const tasks = [];
  const cutover = 1796650000000;
  const handler = createEchoWebhook({
    pageId, instagramBusinessId, messengerStartAt: cutover, instagramStartAt: cutover, appSecret: "fixture",
    async accept(rows) {
      return rows.filter(row => {
        const key = row.page_id + ":" + row.mid;
        if (stored.has(key)) return false;
        stored.add(key);
        return true;
      });
    },
    async process(mid, scope) { work.push({ mid, ...scope }); },
    defer(task) { tasks.push(task); },
  });
  function signed(payload) {
    const body = JSON.stringify(payload);
    const digest = createHmac("sha256", "fixture").update(body).digest("hex");
    return new Request("https://local.invalid/", { method: "POST", body, headers: { "x-hub-signature-256": "sha256=" + digest } });
  }
  const instagram = envelope({ recipient: "302", text: "الاجمالي 240 د\n#A01/xl" });
  const messenger = { ...envelope({ account: pageId, recipient: "302" }), object: "page" };
  const stale = envelope({ recipient: "303" });
  stale.entry[0].messaging[0].timestamp--;
  stale.entry[0].messaging[0].message.mid = "older";
  const statuses = await Promise.all([instagram, messenger, instagram, messenger, stale].map(payload => handler(signed(payload))));
  assert.ok(statuses.every(response => response.status === 200));
  await Promise.all(tasks);
  assert.deepEqual(work.sort((a, b) => a.accountId.localeCompare(b.accountId)), [
    { mid: "sale-mid", accountId: pageId, customerId: "302", instagram: false },
    { mid: "sale-mid", accountId: instagramBusinessId, customerId: "302", instagram: true },
  ]);
});
