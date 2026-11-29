import {test} from "node:test";
import assert from "node:assert/strict";
import {lookupAlmayarShipping, SHIPPING_AREAS} from "../lib/adoraShippingRates";
import {shippingRate} from "../supabase/functions/_shared/adoraOrderPricing.mjs";

test("Adora order shipping matches every non-Tripoli location on the approved rate card", () => {
  for (const group of SHIPPING_AREAS.filter(({ group }) => group !== "طرابلس")) {
    for (const [city, fee] of group.entries) {
      const rate = shippingRate({ city, area: city });
      assert.equal(rate.kind, "matched", city);
      if (rate.kind === "matched") assert.equal(rate.fee, fee, city);
    }
  }
});
test("Almayar owner corrected locations",()=>{
  assert.deepEqual((lookupAlmayarShipping("كريمية") as {price_lyd:number}).price_lyd,20);
  assert.deepEqual((lookupAlmayarShipping("خلة") as {price_lyd:number}).price_lyd,20);
});
test("Almayar representative source rates",()=>{
  for(const [area,price] of [["درنة",40],["بني وليد",25],["الزاوية",20],["سرت",30]] as const){
    const entry=lookupAlmayarShipping(area);
    assert.equal(entry.status,"matched",area);
    if(entry.status==="matched")assert.equal(entry.price_lyd,price,area);
  }
});
test("Unknown locations are not guessed",()=>{
  assert.equal(lookupAlmayarShipping("غير موجودة").status,"not_found");
});
