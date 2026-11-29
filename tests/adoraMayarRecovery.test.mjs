import assert from "node:assert/strict";
import { test } from "node:test";
import { mayarFindShipmentByReference } from "../lib/mayar.ts";

test("Mayar recovery searches the existing API by exact ERP reference using a read-only query", async (t) => {
  const match = { id: 41, code: "a1234567", refNumber: "A1013", trackingUrl: null };
  const similar = { ...match, id: 42, refNumber: "A10130" };
  const replies = [
    { paginatorInfo: { hasMorePages: false }, data: [similar, match] },
    { paginatorInfo: { hasMorePages: false }, data: [similar] },
    { paginatorInfo: { hasMorePages: false }, data: [match, match] },
    { paginatorInfo: { hasMorePages: true }, data: [match] },
  ];
  const carrier = t.mock.method(globalThis, "fetch", async (_endpoint, init) => {
    const body = JSON.parse(init.body);
    assert.match(body.query, /query FindMayarShipment/);
    assert.doesNotMatch(body.query, /mutation/);
    assert.deepEqual(body.variables, { input: { search: "A1013" }, first: 100, page: 1 });
    return Response.json({ data: { listShipments: replies.shift() } });
  });

  assert.deepEqual(await mayarFindShipmentByReference("mock", "A1013"), match);
  assert.equal(await mayarFindShipmentByReference("mock", "A1013"), null);
  assert.equal(await mayarFindShipmentByReference("mock", "A1013"), null);
  assert.equal(await mayarFindShipmentByReference("mock", "A1013"), null);
  assert.equal(carrier.mock.callCount(), 4);
});

test("ERP dispatch issues one carrier mutation under concurrent sends and recovers a lost response", async (t) => {
  const { registerHooks } = await import("node:module");
  const order = {
    id: "order", order_code: "A1013", store_id: "store", status: "new", adora_echo_managed: true,
    total_amount: 0, mayar_shipping_included: true, mayar_shipping_amount: 25, mayar_sent_pieces_count: 2,
    customer: { name: "Test", phone: "0912345678", city: { mayar_zone_id: 1 }, area: { mayar_subzone_id: 2 } },
  };
  const claim = "00000000-0000-0000-0000-000000000001";
  const event = { order_id: order.id, claim_token: claim, state: "processing", shipment_started_at: null };
  const expenseKeys = new Set();
  let mutations = 0;
  let providerShipment = null;

  const admin = {
    from(table) {
      const rows = { orders: [order], adora_order_echo_inbox: [event] }[table];
      const filters = [];
      let patch;
      let single = false;
      const query = {
        select() { return query; },
        eq(key, value) { filters.push((row) => row[key] === value); return query; },
        is(key, value) { filters.push((row) => row[key] === value); return query; },
        update(value) { patch = value; return query; },
        single() { single = true; return query; },
        maybeSingle() { single = true; return query; },
        async insert(row) {
          assert.equal(table, "financial_transactions");
          assert.equal(row.amount, 25);
          if (expenseKeys.has(row.source_key)) return { error: { code: "23505" } };
          expenseKeys.add(row.source_key);
          return { error: null };
        },
        then(resolve) {
          const matching = rows.filter((row) => filters.every((filter) => filter(row)));
          if (patch) matching.forEach((row) => Object.assign(row, patch));
          resolve({ data: structuredClone(single ? matching[0] ?? null : matching), error: null });
        },
      };
      return query;
    },
  };

  let lookupVisible = false;
  globalThis.adoraRouteFixture = {
    admin,
    async login() { return { token: "stub" }; },
    async save(_token, shipment) {
      mutations++;
      assert.equal(shipment.refNumber, "A1013");
      assert.equal(shipment.shippingIncluded, true);
      assert.equal(shipment.price, 0);
      assert.equal(shipment.piecesCount, 2);
      providerShipment = { id: 51, code: "a1234567", trackingUrl: null };
      throw Error("response lost");
    },
    async find(_token, reference) {
      assert.equal(reference, "A1013");
      return lookupVisible ? providerShipment : null;
    },
  };
  const mockModule = (source) => "data:text/javascript," + encodeURIComponent(source);
  const moduleHooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@/lib/supabaseAdmin") {
        return next(mockModule("export const supabaseAdmin = globalThis.adoraRouteFixture.admin;"), context);
      }
      if (specifier === "@/lib/mayar") {
        return next(mockModule(`
          const f = globalThis.adoraRouteFixture;
          export const mayarLogin = f.login, mayarSaveShipment = f.save, mayarFindShipmentByReference = f.find;
          export const mayarListShipmentTypes = () => { throw Error("unexpected test call"); };
        `), context);
      }
      if (specifier === "next/server") return next("next/server.js", context);
      return next(specifier, context);
    },
  });
  t.after(() => {
    moduleHooks.deregister();
    delete globalThis.adoraRouteFixture;
  });

  const { GET, POST } = await import("../app/api/mayar/send-order/route.ts");
  const endpoint = "https://local.invalid/api/mayar/send-order?code=A1013";
  const request = () => new Request(endpoint, { method: "POST", headers: { "x-adora-claim": claim } });

  assert.equal((await GET(new Request(endpoint))).status, 403);
  assert.equal((await POST(new Request(endpoint, { method: "POST" }))).status, 403);
  const first = await Promise.all([POST(request()), POST(request())]);
  assert.deepEqual(first.map((response) => response.status).sort(), [409, 500]);
  assert.equal(mutations, 1);
  assert.equal((await POST(request())).status, 409);
  assert.equal(mutations, 1);

  lookupVisible = true;
  const recovered = await POST(request());
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).mayar_shipment_code, "a1234567");
  assert.equal((await POST(request())).status, 200);
  assert.equal(order.mayar_shipment_code, "a1234567");
  assert.equal(mutations, 1);
  assert.equal(expenseKeys.size, 1);
});
