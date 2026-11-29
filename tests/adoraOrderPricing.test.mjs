import {test} from "node:test";
import assert from "node:assert/strict";
import {shippingRate,planAmounts} from "../supabase/functions/_shared/adoraOrderPricing.mjs";
const item={"variantId":"v1","quantity":1,"catalogUnitPrice":225,"unitCost":100};
const s=(city,area=city)=>shippingRate({city,area});
const p=(total,shipping,items=[item])=>planAmounts({total,shipping,items});
const cases=[
["Tripoli Fernaj",()=>s("طرابلس (خاصة)","الفرناج").fee===15],
["Tripoli ERP Karimia",()=>s("طرابلس (خاصة)","الكريمية").fee===15],
["Tripoli ERP Najila",()=>s("طرابلس (خاصة)","النجيلة").fee===20],
["Tripoli ERP Khalla",()=>s("طرابلس (خاصة)","خلة الفرجان").fee===20],
["other Tripoli service blocked",()=>s("طرابلس","الفرناج").kind==="review"],
["Benghazi normalized",()=>s("بنغازي .","الكيش").fee===25],
["Misrata normalized",()=>s("مصراتة .","وسط المدينة").fee===20],
["Derna",()=>s("درنة").fee===40],
["Rujban and Ruhaybat",()=>s("الرجبان .").fee===35&&s("الرحيبات .").fee===35],
["unknown city no rate guessed",()=>s("مدينة غير مدرجة").kind==="review"],
["Tripoli normal 240",()=>{const r=p(240,s("طرابلس (خاصة)","الفرناج"));return r.productsTotal===225&&r.shippingFee===15&&r.cart[0].sale_price===225}],
["Mayar normal 250",()=>{const r=p(250,s("بنغازي"));return r.productsTotal===225&&r.mayarShippingIncluded===false&&r.shippingFee===0}],
["Mayar single discount",()=>p(230,s("بنغازي")).cart[0].sale_price===205],
["Mayar prepaid",()=>{const r=p(0,s("بنغازي"));return r.productsTotal===0&&r.bankTransferAmount===250&&r.cart[0].sale_price===0&&r.mayarShippingIncluded&&r.mayarShippingAmount===25}],
["Mayar prepaid two",()=>{const r=p(0,s("مصراتة"),[{...item,quantity:2}]);return r.bankTransferAmount===470&&r.mayarSentPiecesCount===2}],
["private fully prepaid no cash collection",()=>{const r=p(0,s("طرابلس (خاصة)","الفرناج"));return r.kind==="planned"&&r.paymentMode==="fully_prepaid"&&r.bankTransferAmount===240&&r.productsTotal===0&&r.shippingFee===0&&r.cashCollectionTotal===0&&!r.mayarShippingIncluded&&r.cart[0].sale_price===0}],
["private fully prepaid 20 LYD delivery",()=>{const r=p(0,s("طرابلس (خاصة)","النجيلة"));return r.kind==="planned"&&r.bankTransferAmount===245&&r.deliveryRate===20&&r.shippingFee===0&&r.cashDeliveryAmount===0}],
["private products prepaid",()=>{const r=p(15,s("طرابلس (خاصة)","الفرناج"));return r.kind==="planned"&&r.paymentMode==="products_prepaid"&&r.bankTransferAmount===225&&r.productsTotal===0&&r.shippingFee===15&&r.cashCollectionTotal===15&&r.cart[0].sale_price===0}],
["private products prepaid two",()=>{const r=p(15,s("طرابلس (خاصة)","الفرناج"),[{...item,quantity:2}]);return r.bankTransferAmount===450&&r.shippingFee===15&&r.cashCollectionTotal===15}],
["Misrata products prepaid",()=>{const r=p(20,s("مصراتة"),[{...item,quantity:2}]);return r.kind==="planned"&&r.paymentMode==="products_prepaid"&&r.bankTransferAmount===450&&r.productsTotal===0&&r.cashCollectionTotal===20&&r.mayarShippingIncluded===false&&r.mayarShippingAmount===0&&r.mayarSentPiecesCount===2}],
["Benghazi products prepaid",()=>{const r=p(25,s("بنغازي"));return r.bankTransferAmount===225&&r.cashDeliveryAmount===25&&!r.mayarShippingIncluded&&r.mayarShippingAmount===0}],
["Benghazi full prepaid",()=>{const r=p(0,s("بنغازي"));return r.paymentMode==="fully_prepaid"&&r.bankTransferAmount===250&&r.cashCollectionTotal===0&&r.mayarShippingIncluded===true&&r.mayarShippingAmount===25}],
["cash never credits bank",()=>{const r=p(240,s("طرابلس (خاصة)","الفرناج"));return r.paymentMode==="cash"&&r.bankTransferAmount===0&&r.cashCollectionTotal===240}],
["mixed products prepaid use catalog sum",()=>{const r=p(0,s("مصراتة"),[item,{...item,variantId:"v2",catalogUnitPrice:195,quantity:2}]);return r.bankTransferAmount===635&&r.productsTotal===0&&r.mayarSentPiecesCount===3}],
["positive amount less than shipping held",()=>p(10,s("مصراتة")).reason==="TOTAL_BELOW_DELIVERY"],
["two identical discounted",()=>p(445,s("طرابلس (خاصة)","الفرناج"),[{...item,quantity:2}]).cart[0].sale_price===215],
["mixed full price",()=>{const r=p(445,s("بنغازي"),[item,{...item,variantId:"v2",catalogUnitPrice:195}]);return r.cart[0].sale_price===225&&r.cart[1].sale_price===195}],
["mixed discount held",()=>p(425,s("بنغازي"),[item,{...item,variantId:"v2",catalogUnitPrice:195}]).reason==="UNIT_PRICE_ALLOCATION_NOT_CONFIRMED"],
["total below delivery held",()=>p(20,s("بنغازي")).kind==="review"],
["duplicate variant held",()=>p(475,s("بنغازي"),[item,item]).kind==="review"],
["invalid quantity held",()=>p(250,s("بنغازي"),[{...item,quantity:-1}]).kind==="review"],
["fractional split held",()=>p(450.001,s("بنغازي"),[{...item,quantity:2}]).kind==="review"]
];
for(const [name,fn] of cases)test(name,()=>assert.equal(fn(),true));
