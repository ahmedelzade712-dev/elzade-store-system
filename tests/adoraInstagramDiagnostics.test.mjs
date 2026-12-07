import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { summarizeInstagramWebhook } from "../supabase/functions/_shared/adoraInstagramDiagnostics.mjs";
import { createEchoWebhook } from "../supabase/functions/_shared/adoraOrderWebhook.mjs";

const business = "100";
const customer = "200";
const secret = "local-signature-fixture";
const url = "https://local.invalid/";
const timestamp = 1796550000000;
const mid = "private-mid-fixture";
const message = (sender, recipient, fields) => ({
  sender: { id: sender }, recipient: { id: recipient }, timestamp,
  message: { mid, ...fields },
});
const messaging = (id, ...events) => ({ object: "instagram", entry: [{ id, messaging: events }] });
function fixture(enabled = true) {
  const logs = [];
  const forbidden = () => assert.fail("Instagram diagnostics cannot start business operations");
  const handler = createEchoWebhook({
    pageId: business, psid: customer, appSecret: secret, verifyToken: "messenger-fixture",
    igVerifyToken: "instagram-fixture", accept: forbidden, process: forbidden, cleanup: forbidden, defer: forbidden,
    diagnoseInstagram: enabled ? payload => logs.push(summarizeInstagramWebhook(payload, business)) : null,
  });
  return { handler, logs };
}
function signed(payload, signingSecret = secret) {
  const body = JSON.stringify(payload);
  return new Request(url, {
    method: "POST", body, headers: {
      "x-hub-signature-256": "sha256=" + createHmac("sha256", signingSecret).update(body).digest("hex"),
    },
  });
}

test("Instagram incoming and outgoing messages stay diagnostic-only even with sale syntax", async () => {
  const cash = "الإجمالي 250 دينار\nV01/M";
  const prepaid = "الإجمالي 0 دينار\nV01/M";
  const phone = "0912345678";
  const { handler, logs } = fixture();
  const events = [
    message(customer, business, { text: cash, is_echo: false }),
    message(business, customer, { text: "Ordinary outgoing message", is_echo: true }),
    message(business, customer, { text: cash, is_echo: true }),
    message(business, customer, { text: prepaid, is_self: true }),
    message(business, customer, { text: phone, is_echo: "untrusted" }),
  ];
  assert.equal((await handler(signed(messaging(business, ...events)))).status, 200);
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0].records.map(r => r.direction), ["incoming", "outgoing", "outgoing", "outgoing", "outgoing"]);
  assert.deepEqual(logs[0].records.map(r => r.isEcho), [
    { present: true, value: false }, { present: true, value: true }, { present: true, value: true },
    { present: false, value: null }, { present: true, value: null },
  ]);
  assert.deepEqual(logs[0].records[3].isSelf, { present: true, value: true });
  const output = JSON.stringify(logs);
  for (const privateValue of [mid, cash, prepaid, phone, "untrusted", "Ordinary outgoing message"]) {
    assert.ok(!output.includes(privateValue));
  }
});

test("account mismatches and synthetic field envelopes are safely redacted", async () => {
  const { handler, logs } = fixture();
  const synthetic = { object: "instagram", entry: [
    { id: business, changes: [
      { field: "messages", value: { message: { is_echo: true } } },
      { field: "private-field-value", value: {} },
    ] },
    { id: "999", messaging: [message(business, customer, { is_echo: true })] },
  ] };
  assert.equal((await handler(signed(synthetic))).status, 200);
  const [changed, unknown, wrongAccount] = logs[0].records;
  assert.deepEqual([changed.envelope, changed.field, changed.accountMatch, changed.direction, changed.hasMessageId],
    ["entry.changes", "messages", true, "unknown", false]);
  assert.equal(unknown.field, "other");
  assert.equal(wrongAccount.accountMatch, false);
  assert.equal(wrongAccount.direction, "unknown");
  assert.doesNotMatch(JSON.stringify(logs), /private-field-value|999|private-mid-fixture/);
});

test("duplicates, cross-platform object identity, and disabled diagnostics never start Instagram work", async () => {
  const event = message(business, customer, { is_echo: true });
  const data = messaging(business, event);
  const { handler, logs } = fixture();
  for (let i = 0; i < 2; i++) assert.equal((await handler(signed(data))).status, 200);
  assert.equal(logs.length, 2); // No durable MID is read or written by diagnostics.
  assert.equal((await handler(signed({ ...data, object: "page" }))).status, 200);
  assert.equal(logs.length, 2);
  const disabled = fixture(false);
  assert.equal((await disabled.handler(signed(data))).status, 200);
  assert.equal(disabled.logs.length, 0);
});

test("Instagram diagnostics require the same valid HMAC; both GET tokens remain accepted", async () => {
  const { handler, logs } = fixture();
  const body = messaging(business, message(business, customer, { is_echo: true }));
  assert.equal((await handler(signed(body, "wrong-secret"))).status, 403);
  assert.equal((await handler(new Request(url, { method: "POST", body: JSON.stringify(body) }))).status, 403);
  assert.equal(logs.length, 0);
  for (const token of ["messenger-fixture", "instagram-fixture"]) {
    const response = await handler(new Request(url + "?hub.mode=subscribe&hub.challenge=ok&hub.verify_token=" + token));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "ok");
  }
});

test("a Messenger sale can claim its MID after an Instagram diagnostic with the same identifiers", async () => {
  const accepted = [];
  const processed = [];
  const tasks = [];
  const handler = createEchoWebhook({
    pageId: business, psid: customer, appSecret: secret,
    diagnoseInstagram: payload => summarizeInstagramWebhook(payload, business),
    async accept(rows) { accepted.push(...rows); return rows; },
    async process(mid) { processed.push(mid); },
    defer: task => tasks.push(task),
  });
  const payload = messaging(business, message(business, customer, { is_echo: true, text: "الإجمالي 250 دينار\nV01/M" }));
  assert.equal((await handler(signed(payload))).status, 200);
  assert.equal(accepted.length, 0);
  assert.equal((await handler(signed({ ...payload, object: "page" }))).status, 200);
  await Promise.all(tasks);
  assert.equal(accepted.length, 1);
  assert.deepEqual(processed, [mid]);
});

test("diagnostic output is bounded and malformed entries are reported without reading arbitrary fields", () => {
  const event = message(business, customer, { is_echo: true });
  const result = summarizeInstagramWebhook(messaging(business, ...Array(30).fill(event)), business);
  assert.equal(result.records.length, 20);
  assert.equal(result.truncated, true);
  assert.deepEqual(summarizeInstagramWebhook({ object: "instagram", entry: false }, business), {
    object: "instagram", entryArray: false, records: [], truncated: false,
  });
});
