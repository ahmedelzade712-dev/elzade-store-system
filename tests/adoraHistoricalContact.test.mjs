import assert from "node:assert/strict";
import { test } from "node:test";
import { currentSaleMessages, extractContactWithHistory } from "../supabase/functions/_shared/adoraOrderContact.mjs";
import { createGraphClient } from "../supabase/functions/_shared/adoraOrderGraph.mjs";

const pageId = "100", psid = "200", mid = "new-sale";
const sentAt = "2026-12-06T17:35:12Z", previousSaleAt = "2026-08-20T10:00:00Z";
const saleText = "الإجمالي 250 دينار\nD01/XL";
const phone = "0911234567", second = "0921234567", oldPhone = "0941234567";
const tripoli = "طرابلس (خاصة)", benghazi = "بنغازي .";
const cities = [
  { id: "t", name: tripoli, is_active: true },
  { id: "b", name: benghazi, is_active: true, mayar_zone_id: 2 },
];
const areas = [
  { id: "f", city_id: "t", name: "الفرناج", is_active: true },
  { id: "l", city_id: "b", name: "الليثي", is_active: true, mayar_subzone_id: 22 },
];
const message = (text, created_time, sender = psid, id = text) => ({ id, message: text, created_time, from: { id: sender } });
const recent = (...texts) => texts.map((text, i) => message(text, `2026-12-06T17:34:0${i}Z`));
const past = (...texts) => texts.map((text, i) => message(text, `2026-08-20T09:59:5${9-i}Z`));
const sale = (time, id) => message(saleText, time, pageId, id);
const lookup = (texts, old = [], addressText) => extractContactWithHistory({
  messages: recent(...texts), psid, pageId, cities, areas, previousSaleAt, sentAt, olderMessages: old, addressText,
});

test("a complete new sale never consumes historical messages", async () => {
  const old = { async *[Symbol.asyncIterator]() { assert.fail("history must stay unread"); } };
  const contact = await lookup([phone, "طرابلس الفرناج"], old);
  assert.deepEqual(contact, { kind: "matched", phone, phone2: null, cityId: "t", city: tripoli, areaId: "f", area: "الفرناج" });
});

test("a repeat buyer can use months-old contact, or supply either field independently", async () => {
  const history = past(second, phone, "طرابلس الفرناج");
  const repeat = await lookup(["تمام"], history);
  assert.equal(repeat.phone, phone);
  assert.equal(repeat.phone2, second);
  assert.equal(repeat.city, tripoli);
  const newPhone = await lookup([oldPhone], history);
  assert.equal(newPhone.phone, oldPhone);
  assert.equal(newPhone.phone2, null);
  assert.equal(newPhone.city, tripoli);
  const newAddress = await lookup(["بنغازي الليثي"], history);
  assert.equal(newAddress.phone, phone);
  assert.equal(newAddress.city, benghazi);
});

test("the outgoing event's location wins and a missing area must belong to its city", async () => {
  const historical = past(phone, "بنغازي الليثي");
  assert.equal((await lookup(["بنغازي الليثي"], historical, "الفرناج")).city, tripoli);
  assert.equal((await lookup([phone], past("الفرناج"), "طرابلس")).areaId, "f");
  assert.equal((await lookup([phone], historical, "طرابلس")).reason, "HISTORICAL_ADDRESS_CITY_CONFLICT");
  assert.equal((await lookup([phone, "الفرناج"], historical, "المنطقة غير معروفة")).reason, "INVALID_ADDRESS");
});

test("older purchases cannot add an obsolete phone or supply fragments of a newer incomplete address", async () => {
  const marker = sale("2026-07-10T12:00:00Z", "older-sale");
  const stale = message(oldPhone+" بنغازي الليثي", "2026-07-10T11:00:00Z");
  const contact = await lookup([], [...past(phone, "الفرناج"), marker, stale]);
  assert.equal(contact.phone, phone);
  assert.equal(contact.phone2, null);
  assert.equal(contact.areaId, "f");
  assert.equal((await lookup([], [...past(phone, "طرابلس"), marker, stale])).reason, "MISSING_AREA");
  assert.equal((await lookup([], [...past(phone, "الفرناج", "بنغازي"), marker, stale])).reason, "AMBIGUOUS_CITY");
  const split = await lookup([], [...past(phone), marker, stale]);
  assert.equal(split.phone, phone);
  assert.equal(split.phone2, null);
  assert.equal(split.city, benghazi);
});

test("a capped history cannot supply a contact from an incomplete historical purchase", async () => {
  async function* incomplete() {
    yield* past(phone, "الفرناج");
    throw Error("CONTACT_HISTORY_LIMIT");
  }
  assert.equal((await lookup([], incomplete())).reason, "CONTACT_HISTORY_LIMIT");
});

test("invalid or ambiguous newer evidence blocks stale fallback and other senders or future messages are ignored", async () => {
  const history = past(phone, "الفرناج");
  assert.equal((await lookup(["رقمي الجديد 09112"], history)).reason, "INVALID_PHONE");
  assert.equal((await lookup(["بنغازي، المنطقة مش معروفة"], history)).reason, "INVALID_ADDRESS");
  assert.equal((await lookup([], past(phone, second, oldPhone, "الفرناج"))).reason, "AMBIGUOUS_PHONE");
  assert.equal((await lookup([], past(phone, "الفرناج", "بنغازي"))).reason, "AMBIGUOUS_CITY");
  assert.equal((await lookup([], [
    message(phone+" الفرناج", "2026-12-06T17:36:00Z"),
    message(phone+" الفرناج", "2026-08-20T09:00:00Z", "300"),
  ])).reason, "MISSING_PHONE");
});

test("Graph reuses the first page and cursor, reads older pages only when needed, and stops after the resolved purchase", async () => {
  const requested = [];
  const graph = createGraphClient({ token: "fixture-only", async fetchImpl(input) {
    const url = new URL(input);
    if (url.pathname.endsWith("/conversations")) {
      requested.push("conversations");
      return Response.json({ data: [{ id: "thread", participants: { data: [{ id: pageId }, { id: psid, name: "Fixture" }] } }] });
    }
    assert.ok(url.pathname.endsWith("/thread/messages"));
    const cursor = url.searchParams.get("after");
    requested.push(cursor);
    if (!cursor) return Response.json({
      data: [message(oldPhone, "2026-12-06T17:36:00Z"), sale(sentAt, mid), sale(previousSaleAt, "previous"), ...past("تمام")],
      paging: { next: "unused-url", cursors: { after: "older" } },
    });
    assert.equal(cursor, "older");
    return Response.json({
      data: [message(phone+" الفرناج", "2026-08-20T09:54:00Z"), sale("2026-07-10T12:00:00Z", "oldest")],
      paging: { next: "unused-url", cursors: { after: "must-not-read" } },
    });
  } });
  const history = await graph.readConversation({ pageId, psid, mid });
  assert.deepEqual(requested, ["conversations", null]);
  const window = currentSaleMessages({ ...history, pageId, psid, mid, sentAt, previousSaleAt });
  assert.deepEqual(window.messages, []);
  const contact = await extractContactWithHistory({
    messages: window.messages, pageId, psid, cities, areas, previousSaleAt, sentAt, olderMessages: history.olderMessages(),
  });
  assert.equal(contact.phone, phone);
  assert.equal(contact.areaId, "f");
  assert.deepEqual(requested, ["conversations", null, "older"]);
});
