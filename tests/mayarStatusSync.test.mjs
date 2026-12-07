import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { createMayarReportRefresh, synchronizeMayarStatuses, UPDATE_INTERVAL_MS } from "../lib/mayarStatusSync.ts";

const detail = (reportRevision) => ({ reportRevision, updatedAt: "2026-12-07T10:00:00Z" });

test("reports refresh after cross-device changes even when the local sync wrote nothing", async () => {
  let loads = 0;
  const report = createMayarReportRefresh({
    load: async () => { loads++; return true; }, readRevision: async () => "before",
    sync: async () => assert.fail("the automatic sync event supplies the revision"),
  });
  await report.open();
  await report.observe(detail("before"));
  assert.equal(loads, 1);
  await Promise.all([report.observe(detail("other-device")), report.observe(detail("other-device"))]);
  assert.equal(loads, 2);
});

test("manual report refresh awaits Mayar, then reloads once; failures retain the report", async () => {
  let loads = 0;
  let resolve;
  let next = new Promise((done) => { resolve = done; });
  const report = createMayarReportRefresh({
    load: async () => { loads++; return true; }, readRevision: async () => "initial",
    sync: () => next,
  });
  await report.open();
  const refresh = report.refresh();
  assert.equal(report.refresh(), refresh);
  await report.observe(detail("updated"));
  assert.equal(loads, 1);
  resolve(detail("updated"));
  await refresh;
  assert.equal(loads, 2);
  next = Promise.reject(Error("Mayar unavailable"));
  await assert.rejects(report.refresh(), /Mayar unavailable/);
  assert.equal(loads, 2);
});

test("automatic and manual requests share one in-flight fetch and keep the five-minute interval", async (t) => {
  const fields = new Map();
  const target = new EventTarget();
  const requests = [];
  let resolve;
  const mock = t.mock.method(globalThis, "fetch", (url) => {
    requests.push(url);
    return new Promise(done => { resolve = done; });
  });
  const globals = { window: globalThis.window, document: globalThis.document };
  globalThis.window = Object.assign(target, { localStorage: {
    getItem: key => fields.get(key), setItem: (key, value) => fields.set(key, value), removeItem: key => fields.delete(key),
  } });
  globalThis.document = { visibilityState: "visible" };
  t.after(() => { Object.assign(globalThis, globals); mock.mock.restore(); });
  const auto = synchronizeMayarStatuses(true);
  const manual = synchronizeMayarStatuses(false, true);
  resolve(Response.json({ ok: true, ...detail("revision"), shipments: [] }));
  assert.deepEqual(await auto, await manual);
  assert.deepEqual(requests, ["/api/mayar/order-status"]);
  assert.equal(UPDATE_INTERVAL_MS, 5 * 60 * 1000);
});

test("100 delivered shipments use two database requests; ledger candidates preserve V45 amounts", async (t) => {
  const calls = [];
  let batches;
  const keys = new Map();
  let legacyRows = [];
  let orders = Array.from({ length: 100 }, (_, i) => ({
    id: `order-${i}`, order_code: `A${i}`, store_id: "store", status: "delivered",
    total_amount: 100, mayar_parcel_type: "full_delivery", mayar_bank_transfer_recorded: false, order_items: [],
  }));
  let shipments = orders.map((o, index) => ({
    id: index + 1, refNumber: o.order_code, code: `M${index}`, price: 100, customerDue: 100,
    returnedValue: 0, updatedAt: "2026-12-07T10:00:00Z", status: { code: "DTR", name: "تم التسليم" },
  }));
  for (const o of orders) keys.set(`order:${o.id}:mayar_delivered_sale`, { amount: 100 });
  const admin = {
    from(table) {
      const query = {
        select() { return query; },
        in() { calls.push("batch-read"); return Promise.resolve({ data: orders }); },
        update() { return { eq() { calls.push("legacy-update"); return Promise.resolve({}); } }; },
        eq(_field, value) { return { maybeSingle() {
          calls.push("legacy-read"); return Promise.resolve({ data: orders.find(o => o.order_code === value) });
        } }; },
        async insert(row) {
          assert.equal(table, "financial_transactions");
          calls.push("legacy-attempt");
          legacyRows.push(row);
          return { error: { code: "23505" } };
        },
      };
      return query;
    },
    async rpc(name, { p_shipments }) {
      assert.equal(name, "mayar_apply_status_batch");
      calls.push("batch-apply");
      batches = p_shipments;
      return { data: detail("revision") };
    },
  };
  globalThis.fixtureMayarSync = { admin, shipments: () => shipments };
  const dataModule = source => "data:text/javascript," + encodeURIComponent(source);
  const nextServer = pathToFileURL(createRequire(import.meta.url).resolve("next/server.js")).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "next/server") return next(nextServer, context);
      if (specifier === "@/lib/supabaseAdmin") return next(dataModule("export const supabaseAdmin = globalThis.fixtureMayarSync.admin"), context);
      if (specifier === "@/lib/mayar") return next(dataModule(
        "export const mayarLogin=async()=>({token:'mock'}),mayarGraphql=async()=>({listShipments:{data:globalThis.fixtureMayarSync.shipments()}})"
      ), context);
      return next(specifier, context);
    },
  });
  t.after(() => { hooks.deregister(); delete globalThis.fixtureMayarSync; });
  const { GET } = await import("../app/api/mayar/order-status/route.ts");
  const request = new Request("https://local.invalid/api/mayar/order-status");
  const concurrent = await Promise.all([GET(request), GET(request)]);
  assert.deepEqual(concurrent.map(response => response.status), [200, 200]);
  assert.deepEqual(calls, ["batch-read", "batch-apply"]);
  assert.equal(batches.length, 100);
  assert.equal(batches.flatMap(row => row.transactions).filter(row => !keys.has(row.source_key)).length, 0);
  let legacy;
  if (process.env.MAYAR_SYNC_BASELINE) {
    const before = execFileSync("git", ["show", "4e4d06b:app/api/mayar/order-status/route.ts"], { encoding: "utf8" });
    // Use the local TypeScript compiler to execute the unchanged benchmark route.
    const ts = createRequire(import.meta.url)("typescript");
    ({ GET: legacy } = await import(dataModule(ts.transpileModule(before, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText)));
    calls.length = 0;
    assert.equal((await legacy(request)).status, 200);
    assert.equal(calls.length, 400);
    assert.equal(calls.filter(x => x === "legacy-attempt").length, 100);
    assert.deepEqual(batches.flatMap(row => row.transactions), legacyRows);
    t.diagnostic("Identical 100 shipments: V45 400 requests; updated route 2. Ledger payloads match exactly.");
  }
  orders = [
    { ...orders[0], total_amount: 1500 },
    { ...orders[1], total_amount: 0, mayar_bank_transfer_recorded: true },
    { ...orders[2], mayar_parcel_type: "exchange" },
  ];
  shipments = [
    { ...shipments[0], price: 1500, customerDue: 400, returnedValue: 1100 },
    shipments[1],
    shipments[2],
  ];
  assert.equal((await GET(request)).status, 200);
  assert.deepEqual(batches[0].transactions.map(row => [row.direction, row.amount]), [["credit", 400], ["debit", 15]]);
  assert.equal(batches[1].mark_delivered, true);
  assert.deepEqual(batches[1].transactions, []);
  assert.equal(batches[2].mark_delivered, false);
  assert.deepEqual(batches[2].transactions, []);
  if (legacy) {
    legacyRows = [];
    assert.equal((await legacy(request)).status, 200);
    assert.deepEqual(batches.flatMap(row => row.transactions), legacyRows);
    assert.equal(legacyRows.reduce((sum, row) => sum + (row.direction === "credit" ? row.amount : -row.amount), 0), 385);
  }
});
