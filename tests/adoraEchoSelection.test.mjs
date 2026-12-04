import test from "node:test";
import assert from "node:assert/strict";
import { classifySaleText } from "../supabase/functions/_shared/adoraOrderIntake.mjs";
import { planAmounts } from "../supabase/functions/_shared/adoraOrderPricing.mjs";

test("selection expands all three option formats, including inherited and explicit product codes", () => {
  const variants = footer => {
    const sale = classifySaleText("الاجمالي 240 د بتوصيل\n" + footer);
    assert.equal(sale.selection, true);
    return sale.items.map(({ code, size, quantity }) => [code, size, quantity]);
  };
  assert.deepEqual(variants("A01/xl or 2xl"), [["A01", "XL", 1], ["A01", "2XL", 1]]);
  assert.deepEqual(variants("A01/xl OR V01/xl"), [["A01", "XL", 1], ["V01", "XL", 1]]);
  assert.deepEqual(variants("A01/xl or 2xl\nV02/xl or 2xl"),
    [["A01", "XL", 1], ["A01", "2XL", 1], ["V02", "XL", 1], ["V02", "2XL", 1]]);
  assert.equal(classifySaleText("الاجمالي 240 د\nA01/xl or").kind, "review");
  assert.equal(classifySaleText("تم الغي الطلب").kind, "cancel");
  assert.equal(classifySaleText("هل تم الغي الطلب؟").kind, "ignore");
});

test("selection prices reserve all options and calculate discounted expected purchases for shipping 15 and 20", () => {
  const items = ["xl", "2xl"].map(variantId => ({ variantId, quantity: 1, catalogUnitPrice: 225, unitCost: 80 }));
  for (const fee of [15, 20]) {
    const shipping = { kind: "matched", channel: "private_tripoli", fee };
    for (const [net, quantity, price] of [[225, 1, 225], [205, 1, 205], [450, 2, 225], [400, 2, 200]]) {
      const plan = planAmounts({ total: net + fee, shipping, items, selection: true });
      assert.equal(plan.selectionIntendedQuantity, quantity);
      assert.equal(plan.paymentMode, "cash");
      assert.equal(plan.shippingFee, fee);
      assert.equal(plan.bankTransferAmount, 0);
      assert.deepEqual(plan.cart.map(item => [item.quantity, item.sale_price]), [[1, price], [1, price]]);
    }
    assert.equal(planAmounts({ total: 0, shipping, items, selection: true }).kind, "review");
    assert.equal(planAmounts({ total: fee, shipping, items, selection: true }).kind, "review");
    const mixed = [items[0], { ...items[1], catalogUnitPrice: 200 }];
    assert.equal(planAmounts({ total: 305 + fee, shipping, items: mixed, selection: true }).kind, "review");
    assert.equal(planAmounts({ total: 425 + fee, shipping, items: mixed, selection: true }).selectionIntendedQuantity, 2);
    assert.equal(planAmounts({ total: 225 + fee, shipping: { ...shipping, channel: "mayar" }, items, selection: true }).kind, "review");
  }
});

test("the echo address can follow the product on the same or next line", () => {
  for (const separator of [" ", "\n"]) {
    const sale = classifySaleText("الاجمالي 240 د بتوصيل\nA01/xl" + separator + "تاجوراء");
    assert.equal(sale.addressText, "تاجوراء");
    assert.deepEqual(sale.items, [{ code: "A01", size: "XL", quantity: 1 }]);
    assert.equal(Boolean(sale.selection), false);
  }
  assert.equal(classifySaleText("الاجمالي 240 د\nA01/xl 11 يونيو").addressText, "11 يونيو");
  assert.equal(classifySaleText("تاجوراء\nالاجمالي 240 د\nA01/xl", { includeAddressContext: true }).addressText, "تاجوراء");
  assert.equal(classifySaleText("الاجمالي 240 د\nA01/xl\nتاجوراء 200 دينار").kind, "review");
});
