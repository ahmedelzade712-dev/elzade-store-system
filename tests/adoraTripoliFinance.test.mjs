import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("ERP Tripoli settles existing prepaid deliveries and Adora cash selection through the same route", async (t) => {
  let order;
  let ledger;
  const restored = [];
  const returns = [];
  const admin = {
    async rpc(method, args) {
      assert.equal(method, "restore_inventory_once");
      restored.push(args);
      return { data: true };
    },
    from(table) {
      let filters = {};
      let patch;
      const query = {
        select() { return query; },
        eq(key, value) { filters[key] = value; return query; },
        update(value) { patch = value; return query; },
        async single() { return { data: structuredClone(order) }; },
        async maybeSingle() {
          if (table === "financial_settings") {
            const settings = { private_tripoli_standard_shipping_fee: 15, private_tripoli_courier_reward: 5 };
            return { data: { setting_value: settings[filters.setting_key] } };
          }
          if (table === "financial_transactions") return { data: ledger.get(filters.source_key) };
          if (table === "order_returns") return { data: null };
          assert.equal(table, "orders");
          if (order.status !== filters.status) return { data: null };
          Object.assign(order, patch);
          return { data: { id: order.id, status: order.status } };
        },
        async insert(row) {
          if (table === "order_returns") {
            returns.push(row);
            return { error: null };
          }
          assert.equal(table, "financial_transactions");
          if (ledger.has(row.source_key)) return { error: { code: "23505" } };
          ledger.set(row.source_key, row);
          return { error: null };
        },
        then(resolve) {
          assert.equal(table, "order_items");
          Object.assign(order.order_items.find(item => item.id === filters.id), patch);
          resolve({ error: null });
        },
      };
      return query;
    },
  };
  globalThis.adoraTripoliFixture = admin;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@/lib/supabaseAdmin") {
        return next("data:text/javascript,export%20const%20supabaseAdmin%20%3D%20globalThis.adoraTripoliFixture", context);
      }
      return next(specifier === "next/server" ? "next/server.js" : specifier, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.adoraTripoliFixture;
  });
  const { POST: deliver } = await import("../app/api/private-tripoli/route.ts");
  const { POST: legacySale } = await import("../app/api/financial/private-tripoli-sale/route.ts");
  const request = () => new Request("https://local.invalid/", {
    method: "POST",
    body: JSON.stringify({ action: "delivered", order_id: order.id }),
  });
  for (const [shippingFee, expected] of [
    [0, [["expense", 15], ["courier_reward", 5]]],
    [15, [["courier_reward", 5]]],
    [20, []],
  ]) {
    order = {
      id: "order", order_code: "A1001", adora_echo_managed: true, store_id: "store", status: "shipped",
      total_amount: 0, shipping_fee: shippingFee, customers: { cities: { name: "طرابلس (خاصة)" } }, order_items: [],
    };
    ledger = new Map([["order:order:private_tripoli_bank_transfer", { direction: "credit", transaction_type: "sale", amount: 200 }]]);
    assert.equal((await legacySale(request())).status, 409);
    assert.equal((await deliver(request())).status, 200);
    assert.equal(order.status, "delivered");
    assert.equal((await deliver(request())).status, 500);
    assert.equal([...ledger.values()].filter(row => row.direction === "credit").length, 1);
    assert.deepEqual([...ledger.values()].filter(row => row.direction === "debit").map(row => [row.transaction_type, row.amount]), expected);
  }
  order = {
    id: "choice", order_code: "A1002", adora_echo_managed: true, store_id: "store", status: "shipped",
    is_trial_order: true, trial_status: "open", total_amount: 205, shipping_fee: 20,
    customers: { cities: { name: "طرابلس (خاصة)" } },
    order_items: [
      { id: "keep", variant_id: "xl", quantity: 1, unit_price: 205, unit_cost: 80 },
      { id: "return", variant_id: "2xl", quantity: 1, unit_price: 205, unit_cost: 90 },
    ],
  };
  ledger = new Map();
  const result = await deliver(new Request("https://local.invalid/", {
    method: "POST",
    body: JSON.stringify({ action: "selection", order_id: order.id, kept_items: [{ order_item_id: "keep", quantity: 1 }] }),
  }));
  assert.equal(result.status, 200);
  assert.equal(order.status, "delivered");
  assert.equal(order.trial_status, "closed");
  assert.equal(order.total_amount, 205);
  assert.equal(order.total_cost, 80);
  assert.deepEqual(order.order_items.map(item => item.trial_kept), [true, false]);
  assert.deepEqual(restored.map(args => [args.p_variant_id, args.p_quantity]), [["2xl", 1]]);
  assert.equal(returns.length, 1);
  assert.deepEqual([...ledger.values()].filter(row => row.direction === "credit").map(row => row.amount), [205]);
});
