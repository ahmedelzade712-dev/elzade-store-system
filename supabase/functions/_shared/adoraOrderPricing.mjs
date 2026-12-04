/** User-supplied Mayar main branch rate card, excluding Tripoli city.
 * Private Tripoli follows app/orders/new/page.tsx, not the card.
 * Call only after city and area have been matched to active ERP records.
 * Strict normalized city match; unresolved names require review. No financial or carrier side effects.
 */
const rates={
  "20": [
    "الماية",
    "الزاوية",
    "المطرد",
    "صرمان",
    "صبراتة",
    "القرة بوللي",
    "قماطة",
    "قصر خيار",
    "الخمس",
    "زليتن",
    "مصراتة",
    "مسلاتة",
    "وادي ربيع",
    "قصر بن غشير",
    "السبيعة",
    "سوق خميس مسيحل",
    "سيدي السايح"
  ],
  "25": [
    "بنغازي",
    "اجدابيا",
    "غريان",
    "ترهونة",
    "بني وليد"
  ],
  "30": [
    "سرت",
    "هراوة",
    "بن جواد",
    "النوفلية",
    "رأس لانوف",
    "البريقة",
    "العقيلة",
    "هون",
    "سوكنة",
    "ودان",
    "الجفرة",
    "سبها",
    "مزدة",
    "الشويرف",
    "القريات",
    "زوارة",
    "العجيلات",
    "الجميل",
    "رقدالين",
    "زلطن"
  ],
  "35": [
    "توكرة",
    "المرج",
    "الابيار",
    "البيضاء",
    "قمينس",
    "سلوق",
    "شحات",
    "سوسة",
    "القبة",
    "طبرق",
    "براك الشاطئ",
    "الأصابعة",
    "الرابطة",
    "القواليش",
    "العوينية",
    "القلعة - يفرن",
    "الرياينة",
    "الرجان",
    "الرجبان",
    "الزنتان",
    "الرحيبات",
    "جادو",
    "كاباو",
    "الرقيعات",
    "تيجي",
    "بدر",
    "الجوش"
  ],
  "40": [
    "غدامس",
    "سيناؤن",
    "سيناون",
    "الشعواء",
    "أوال",
    "زلة",
    "درنة",
    "راس جدير"
  ],
  "45": [
    "اوباري",
    "ام الارانب",
    "وادي عتبة",
    "مرزق",
    "تراغن",
    "القطرون",
    "جالو",
    "أوجلة",
    "الواحات",
    "الكفرة"
  ],
  "50": [
    "امساعد",
    "غات"
  ]
};
function norm(s){return typeof s==="string"?s.normalize("NFKC").trim().replace(/[أإآٱ]/g,"ا").replace(/[ىي]/g,"ي").replace(/ة/g,"ه").replace(/ـ|[\u064b-\u065f]/g,"").replace(/[^\p{L}\p{N}]+/gu," ").trim():"";}
export function shippingRate({city,area}={}){
  const c=norm(city),a=norm(area);
  if(!c||!a)return {kind:"review",reason:"DESTINATION_NOT_VALIDATED"};
  if(c===norm("طرابلس (خاصة)")){
    return {kind:"matched",channel:"private_tripoli",fee:["الخلة","خلة الفرجان","النجيلة"].map(norm).includes(a)?20:15,source:"erp_private_tripoli"};
  }
  if([norm("طرابلس"),norm("طرابلس صباحا")].includes(c))return {kind:"review",reason:"TRIPOLI_PRIVATE_REQUIRED"};
  const matches=Object.entries(rates).flatMap(([fee,names])=>names.filter(n=>norm(n)===c).map(n=>({name:n,fee:Number(fee)})));
  if(matches.length!==1)return {kind:"review",reason:"CITY_RATE_NOT_UNIQUE_OR_LISTED"};
  return {kind:"matched",channel:"mayar",fee:matches[0].fee,source:"mayar_main_branch_card"};
}
function money(x){
  if(typeof x!=="number"||!Number.isFinite(x)||x<0)return null;
  const n=Math.round(x*1000);
  return Number.isSafeInteger(n)&&Math.abs(x*1000-n)<0.000001?n:null;
}
export function planAmounts({total,shipping,items,selection=false}={}){
  if(!shipping||shipping.kind!=="matched"||!["mayar","private_tripoli"].includes(shipping.channel))return {kind:"review",reason:"SHIPPING_NOT_VALIDATED"};
  const t=money(total),f=money(shipping.fee);
  if(t===null||f===null||f===0||!Array.isArray(items)||!items.length)return {kind:"review",reason:"INVALID_AMOUNT_OR_ITEMS"};
  const seen=new Set();let catalog=0,qty=0;
  for(const i of items){
    const p=money(i?.catalogUnitPrice),cost=money(i?.unitCost);
    if(typeof i?.variantId!=="string"||!i.variantId||seen.has(i.variantId)||p===null||p<=0||cost===null||!Number.isSafeInteger(i.quantity)||i.quantity<=0)return {kind:"review",reason:"INVALID_CATALOG_ITEM"};
    seen.add(i.variantId);catalog+=p*i.quantity;qty+=i.quantity;
    if(!Number.isSafeInteger(catalog)||!Number.isSafeInteger(qty))return {kind:"review",reason:"INVALID_CATALOG_TOTAL"};
  }
  if(selection){
    if(shipping.channel!=="private_tripoli")return {kind:"review",reason:"SELECTION_PRIVATE_TRIPOLI_REQUIRED"};
    const productsTotal=t-f,price=money(items[0].catalogUnitPrice);
    const samePrice=items.every(item=>money(item.catalogUnitPrice)===price);
    if(productsTotal<=0||productsTotal>catalog||(!samePrice&&productsTotal!==catalog)){
      return {kind:"review",reason:"SELECTION_AMOUNT_NOT_CONFIRMED"};
    }
    const selectionIntendedQuantity=samePrice?Math.ceil(productsTotal/price):qty;
    if(samePrice&&productsTotal%(selectionIntendedQuantity*10)!==0)return {kind:"review",reason:"ERP_TWO_DECIMAL_PRECISION"};
    return {
      kind:"planned",channel:shipping.channel,paymentMode:"cash",deliveryRate:f/1000,
      productsTotal:productsTotal/1000,cashCollectionTotal:t/1000,cashDeliveryAmount:f/1000,
      bankTransferAmount:0,bankAmountSource:null,shippingFee:f/1000,mayarShippingIncluded:false,
      mayarShippingAmount:0,mayarSentPiecesCount:1,selectionIntendedQuantity,
      cart:items.map(i=>({variant_id:i.variantId,quantity:i.quantity,
        sale_price:samePrice?productsTotal/selectionIntendedQuantity/1000:i.catalogUnitPrice,cost_price:i.unitCost})),
    };
  }
  // User-defined contract: total is remaining COD, including delivery.
  const paymentMode=t===0?"fully_prepaid":t===f?"products_prepaid":"cash";
  const prepaid=paymentMode!=="cash",fullyPrepaid=paymentMode==="fully_prepaid",mayar=shipping.channel==="mayar";
  if(t>0&&t<f)return {kind:"review",reason:"TOTAL_BELOW_DELIVERY"};
  const bank=prepaid?catalog+(fullyPrepaid?f:0):0;
  if(!Number.isSafeInteger(bank))return {kind:"review",reason:"INVALID_BANK_AMOUNT"};
  const target=prepaid?0:t-f;
  const samePrice=items.every(i=>money(i.catalogUnitPrice)===money(items[0].catalogUnitPrice));
  let unitPrices;
  if(prepaid)unitPrices=items.map(()=>0);
  else if(target===catalog)unitPrices=items.map(i=>money(i.catalogUnitPrice));
  else if(samePrice&&target%qty===0)unitPrices=items.map(()=>target/qty);
  else return {kind:"review",reason:"UNIT_PRICE_ALLOCATION_NOT_CONFIRMED"};
  const privateFee=mayar||fullyPrepaid?0:f/1000;
  const mayarIncluded=mayar&&fullyPrepaid;
  const cashDelivery=fullyPrepaid?0:f;
  if(target+cashDelivery!==t)return {kind:"review",reason:"COD_RECONCILIATION_FAILED"};
  return {
    kind:"planned",channel:shipping.channel,paymentMode,deliveryRate:f/1000,
    productsTotal:target/1000,cashCollectionTotal:t/1000,cashDeliveryAmount:cashDelivery/1000,
    bankTransferAmount:bank/1000,
    bankAmountSource:prepaid?(fullyPrepaid?"catalog_plus_shipping_user_rule":"catalog_only_user_rule"):null,
    shippingFee:privateFee,mayarShippingIncluded:mayarIncluded,mayarShippingAmount:mayarIncluded?f/1000:0,
    mayarSentPiecesCount:mayar?qty:1,
    cart:items.map((i,k)=>({variant_id:i.variantId,quantity:i.quantity,sale_price:unitPrices[k]/1000,cost_price:i.unitCost}))
  };
}
