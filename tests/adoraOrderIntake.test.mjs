import {test} from "node:test";
import assert from "node:assert/strict";
import {classifyAdoraEcho,classifySaleText,collectOrderEchoes} from "../supabase/functions/_shared/adoraOrderIntake.mjs";
import {extractContact} from "../supabase/functions/_shared/adoraOrderContact.mjs";
import {planAmounts,shippingRate} from "../supabase/functions/_shared/adoraOrderPricing.mjs";
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

test("outgoing edit commands distinguish full cart, phone and destination without persisting contact text",()=>{
  assert.deepEqual(classifyAdoraEcho("تعديل\nD04/m\nV03/xl/2"), {
    kind:"modify",target:"products",items:[{code:"D04",size:"M",quantity:1},{code:"V03",size:"XL",quantity:2}],
  });
  assert.equal(classifyAdoraEcho("تعديل\nالإجمالي 240 د\nA01/xl").total,240);
  assert.deepEqual(classifyAdoraEcho("تعديل\n0914456789"),{kind:"modify",target:"phone"});
  assert.deepEqual(classifyAdoraEcho("تعديل\n0914456789\n0923456789",{includeAddressContext:true}),
    {kind:"modify",target:"phone",phone:"0914456789",phone2:"0923456789"});
  assert.deepEqual(classifyAdoraEcho("تعديل\nتاجوراء"),{kind:"modify",target:"address"});
  assert.equal(classifyAdoraEcho("تعديل\nA01/xl/0").kind,"review");
});
const page="123",psid="456",event={"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_sale","text":"الاجمالي 465 د\nD01/xl/1\nD02/m/1"}};
const envelope={"object":"page","entry":[{"id":"123","messaging":[{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"normal","text":"وعليكم السلام"}},{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"img","attachments":[{"type":"image"}]}},{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_sale","text":"الاجمالي 465 د\nD01/xl/1\nD02/m/1"}},{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":false,"mid":"m_sale","text":"الاجمالي 465 د\nD01/xl/1\nD02/m/1"}},{"sender":{"id":"456"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_sale","text":"الاجمالي 465 د\nD01/xl/1\nD02/m/1"}}]},{"id":"999","messaging":[{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_sale","text":"الاجمالي 465 د\nD01/xl/1\nD02/m/1"}}]}]};
const cases=[
  ["ordinary",()=>classifySaleText("وعليكم السلام").kind==="ignore"],
  ["image",()=>classifySaleText(undefined).kind==="ignore"],
  ["single with quantity two",()=>eq(classifySaleText("الاجمالي 465 د\nA01/xl/2"),{kind:"candidate",items:[{code:"A01",size:"XL",quantity:2}],total:465,paymentReviewRequired:false})],
  ["two distinct products",()=>eq(classifySaleText(event.message.text).items,[{code:"D01",size:"XL",quantity:1},{code:"D02",size:"M",quantity:1}])],
  ["inline total and code",()=>classifySaleText("الإجمالي 240 دينار بالتوصيل D01/xl/1").kind==="candidate"],
  ["zero total needs bank review",()=>classifySaleText("الاجمالي 0 دينار\nD01/xl/1").paymentReviewRequired===true],
  ["Arabic digits",()=>classifySaleText("الإجمالي ٢٤٠ د.ل\nD01/xl/١").total===240],
  ["quantity zero",()=>classifySaleText("الاجمالي 240 د\nD01/xl/0").reason==="INVALID_QUANTITY"],
  ["quantity negative",()=>classifySaleText("الاجمالي 240 د\nD01/xl/-1").kind==="review"],
  ["quantity fraction",()=>classifySaleText("الاجمالي 240 د\nD01/xl/1.5").kind==="review"],
  ["missing quantity defaults to one",()=>classifySaleText("الاجمالي 240 د\nD01/xl").items[0].quantity===1],
  ["natural delivery note",()=>eq(classifySaleText("الاجمالي 240 د بتوصيل غدوا توصلك\nF01/m"),{kind:"candidate",items:[{code:"F01",size:"M",quantity:1}],total:240,paymentReviewRequired:false})],
  ["mixed optional and explicit quantities",()=>eq(classifySaleText("الإجمالي 465 د.ل بالتوصيل\nf01/M D02/xL/2").items,[{code:"F01",size:"M",quantity:1},{code:"D02",size:"XL",quantity:2}])],
  ["second monetary amount in note",()=>classifySaleText("الاجمالي 240 د أو 220 د\nF01/m").reason==="MISSING_OR_AMBIGUOUS_TOTAL"],
  ["second monetary amount on another line",()=>classifySaleText("الاجمالي 240 د\nالسعر 220 د.ل\nF01/m").reason==="MISSING_OR_AMBIGUOUS_TOTAL"],
  ["quantity with exponent rejected",()=>classifySaleText("الاجمالي 240 د\nF01/m/1e2").reason==="INVALID_QUANTITY"],
  ["empty explicit quantity rejected",()=>classifySaleText("الاجمالي 240 د\nF01/m/").kind==="review"],
  ["old hash syntax",()=>classifySaleText("الاجمالي 240 د\n#D01/xl/1").kind==="review"],
  ["repeat same item",()=>classifySaleText("الاجمالي 465 د\nD01/xl/1\nD01/xl/1").reason==="DUPLICATE_ITEM_USE_QUANTITY"],
  ["code outside footer",()=>classifySaleText("الاجمالي 240 د\nD01/xl/1\nهل تريدين؟").kind==="review"],
  ["missing total",()=>classifySaleText("D01/xl/1").reason==="MISSING_OR_AMBIGUOUS_TOTAL"],
  ["two totals",()=>classifySaleText("الاجمالي 240 د\nالاجمالي 220 د\nD01/xl/1").kind==="review"],
  ["decimal total",()=>classifySaleText("الإجمالي 240.5 د\nD01/xl/1").total===240.5],
  ["unknown size left to catalog gate",()=>classifySaleText("الاجمالي 240 د\nD01/xx/1").kind==="candidate"],
  ["mixed webhook",()=>{const r=collectOrderEchoes(envelope,page);return r.candidates.length===1&&r.issues.length===0&&r.candidates[0].mid==="m_sale"&&r.candidates[0].classification.items.length===2}],
  ["invalid MID",()=>collectOrderEchoes({object:"page",entry:[{id:page,messaging:[{...event,message:{...event.message,mid:""}}]}]},page).issues.length===1],
  ["same MID replay",()=>collectOrderEchoes(envelope,page).candidates[0].mid===collectOrderEchoes({...envelope,extra:true},page).candidates[0].mid]
];
for(const [name,fn] of cases)test(name,()=>assert.equal(fn(),true));

const totalSpellings = [
  "الإجمالي", "الأجمالي", "الاجمالي", "الإجمالى", "الأجمالى", "الاجمالى", "الآجمالي",
  "الإِجْـمَالِيّ", "الأجمالي".normalize("NFD"), "اﻹجمالي", "ٱلْإِجْمَالِي",
];

test("total keyword spellings and Unicode forms accept zero and positive amounts", () => {
  for (const keyword of totalSpellings) {
    for (const total of [0, 225.5]) {
      assert.deepEqual(classifySaleText(`${keyword}: ${total} دينار\nV01/m`), {
        kind: "candidate", items: [{ code: "V01", size: "M", quantity: 1 }],
        total, paymentReviewRequired: total === 0,
      }, keyword);
    }
  }
});

test("all keyword forms still flag duplicates and conflicting totals", () => {
  for (const keyword of totalSpellings) {
    for (const text of [
      `الإجمالي 0 دينار\n${keyword} 225 دينار\nV01/m`,
      `الإجمالي 0 دينار أو ${keyword}\nV01/m`,
      `الإجمالي 0 دينار\nV01/m\n${keyword}`,
      `${keyword} 0 دينار أو 225 دينار\nV01/m`,
      `غير${keyword} 0 دينار\nV01/m`,
    ]) {
      assert.equal(classifySaleText(text).reason, "MISSING_OR_AMBIGUOUS_TOTAL", text);
    }
  }
});

test("reported V01/M sale leaves the Benghazi bank-transfer and shipping calculation unchanged", () => {
  const sale = classifySaleText("الأجمالي 0 دينار يومين وتوصلك ان شاء الله\nV01/m");
  assert.deepEqual(sale.items, [{ code: "V01", size: "M", quantity: 1 }]);
  assert.equal(sale.paymentReviewRequired, true);
  const contact = extractContact({
    messages: [{ from: { id: psid }, message: "بنغازي فينيسيا 0912345678" }], psid,
    cities: [{ id: "benghazi", name: "بنغازي .", is_active: true, mayar_zone_id: 2 }],
    areas: [{ id: "area", city_id: "benghazi", name: "فينيسيا", is_active: true, mayar_subzone_id: 1 }],
  });
  assert.equal(contact.kind, "matched");
  assert.equal(contact.area, "فينيسيا");
  const shipping = shippingRate(contact);
  const plan = planAmounts({
    total: sale.total, shipping, items: [{ variantId: "fixture", quantity: 1, catalogUnitPrice: 225, unitCost: 100 }],
  });
  assert.equal(plan.kind, "planned");
  assert.equal(plan.paymentMode, "fully_prepaid");
  assert.equal(plan.deliveryRate, 25);
  assert.equal(plan.bankTransferAmount, 250);
  assert.equal(plan.cashCollectionTotal, 0);
  assert.equal(225 + plan.deliveryRate - plan.bankTransferAmount, 0);
});
