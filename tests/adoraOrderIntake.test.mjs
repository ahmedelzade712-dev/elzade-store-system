import {test} from "node:test";
import assert from "node:assert/strict";
import {classifySaleText,collectOrderEchoes} from "../supabase/functions/_shared/adoraOrderIntake.mjs";
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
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
