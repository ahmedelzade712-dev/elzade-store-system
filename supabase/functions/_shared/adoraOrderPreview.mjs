/** Read-only pilot. Only writes diagnostic state to the dedicated intake table via its caller. Never creates orders, shipments, or labels. */
import { classifyAdoraEcho, classifySaleText } from "./adoraOrderIntake.mjs";
import { currentSaleMessages, extractContact, extractContactWithHistory, extractOrderDestination } from "./adoraOrderContact.mjs";
import { shippingRate, planAmounts } from "./adoraOrderPricing.mjs";
function review(reason){return {state:"review",reason,result:null};}
export async function prepareSalePreview({db,graph,event,editOrder=null,closedOrderId=null,instagramPageId=null,includeOrder=false,onStep=()=>{},onClassification=async()=>{},privateTripoliOnly=false}){
 const reparseLegacy=event.classification?.kind==="review"&&event.classification.reason==="AMBIGUOUS_SALE_FORMAT";
 if(!["candidate","modify"].includes(event.classification?.kind)&&!reparseLegacy)return review(event.classification?.reason||"NOT_SALE_CANDIDATE");
 if(event.classification?.kind==="modify"&&!editOrder)return review("ADORA_ORDER_NOT_EDITABLE");
 if(!event.mid||!event.psid||!event.page_id)return review("INVALID_EVENT_IDENTITY");
 onStep("preview_meta_page");
 const me=await graph.request("me",{fields:"id"});
 if(me.id!==(instagramPageId??event.page_id))return review("META_TOKEN_PAGE_MISMATCH");
 onStep("preview_meta_conversation");
 const history=instagramPageId===null
  ? await graph.readConversation({pageId:event.page_id,psid:event.psid,mid:event.mid,onStep,requireCustomerName:!editOrder})
  : await graph.readInstagramConversation({pageId:instagramPageId,instagramBusinessId:event.page_id,igsid:event.psid,mid:event.mid,onStep,requireCustomerName:!editOrder});
 onStep("preview_sale_window");
 const anchor=history.messages.find(m=>m.id===event.mid&&m.from?.id===event.page_id);
 const classification=classifyAdoraEcho(anchor?.message,{includeAddressContext:true});
 const anchorTime=Date.parse(anchor?.created_time);
 if(!history.historyComplete||!Number.isFinite(anchorTime)||Math.abs(anchorTime-Date.parse(event.sent_at))>=1000||
  !["candidate","modify"].includes(classification.kind))return review(reparseLegacy&&classification.reason?classification.reason:"SALE_TEXT_NOT_VERIFIED");
 const {addressText,phone,phone2,...safeClassification}=classification;
 if(!reparseLegacy&&["kind","target","total","selection","items"].some(k=>
  JSON.stringify(safeClassification[k])!==JSON.stringify(event.classification[k])))return review("SALE_TEXT_NOT_VERIFIED");
 if(editOrder&&classification.target==="phone")return {state:"dry_run_ready",reason:null,result:{previewOnly:true},patch:{phone,...(phone2?{phone2}:{})}};
 // A prior outgoing sale marker limits the preview to the next sale. No historical codes enter the cart.
 const earlier=history.messages.filter(m=>m.from?.id===event.page_id&&Date.parse(m.created_time)<Date.parse(anchor.created_time)&&classifySaleText(m.message).kind==="candidate");
 const previousSaleAt=earlier.sort((a,b)=>Date.parse(b.created_time)-Date.parse(a.created_time))[0]?.created_time||null;
 const window=editOrder?{kind:"matched",messages:[]}:currentSaleMessages({messages:history.messages,mid:event.mid,psid:event.psid,pageId:event.page_id,sentAt:event.sent_at,previousSaleAt,historyComplete:history.historyComplete});
 if(window.kind!=="matched")return review(window.reason);
 if(reparseLegacy){
  const {addressText,...verified}=classification;
  await onClassification(verified);
 }
 async function data(query){const r=await query;if(r.error)throw Error("ERP_READ_FAILED");return r.data;}
 onStep("preview_erp_destinations");
 const [cities,areas]=await Promise.all([data(db.from("cities").select("id,name,is_active,mayar_zone_id").eq("is_active",true).limit(1000)),data(db.from("areas").select("id,city_id,name,is_active,mayar_subzone_id").eq("is_active",true).limit(1000))]);
 onStep("preview_contact");
 if(!Array.isArray(cities)||!Array.isArray(areas)||cities.length>=1000||areas.length>=1000)return review("DESTINATION_CATALOG_INCOMPLETE");
 let contact=editOrder?{kind:"matched",city:editOrder.customers?.cities?.name,area:editOrder.customers?.areas?.name}:await extractContactWithHistory({
  messages:window.messages,psid:event.psid,pageId:event.page_id,cities,areas,addressText:classification.addressText,
  previousSaleAt,sentAt:anchor.created_time,olderMessages:history.olderMessages?.()??history.messages,
 });
 let contactSource=null;
 if(contact.reason==="AMBIGUOUS_CITY"&&!contact.fromEcho&&!contact.fromHistory){
  const latest=window.messages.at(-1);
  const lastContact=extractContact({messages:latest?[latest]:[],psid:event.psid,cities,areas});
  const details={
   candidateCities:contact.candidateCities,
   latestContact:lastContact.kind==="matched"?{city:lastContact.city,area:lastContact.area,
    sentAt:latest.created_time,phoneCount:lastContact.phone2?2:1}:null,
  };
  if(includeOrder||lastContact.kind!=="matched")return {state:"review",reason:contact.reason,result:details};
  // A complete latest address is evidence for preview; live creation still requires a single city.
  contact=lastContact;
  contactSource={type:"latest_complete_message",sentAt:latest.created_time,candidateCities:details.candidateCities};
 }
 if(contact.kind!=="matched")return review(contact.reason);
 const shipping=shippingRate(contact);
 if(shipping.kind!=="matched")return review(shipping.reason);
 if(editOrder&&classification.target==="address"&&addressText){
  const destination=extractOrderDestination(addressText,cities,areas);
  if(destination.kind!=="matched")return review(destination.reason);
  const next=shippingRate(destination);
  if(next.kind!=="matched"||next.channel!==shipping.channel)return review("ADORA_EDIT_DELIVERY_REQUIRES_REVIEW");
  const canonical=destination.city===destination.area?destination.city:destination.city+" - "+destination.area;
  const provided=addressText.replace(/\s+/gu," ").trim();
  const patch={cityId:destination.cityId,areaId:destination.areaId,
    address:provided===destination.city||provided===destination.area?canonical:provided};
  if(next.fee!==shipping.fee||classification.total!==undefined){
   const beforeProducts=Number(editOrder.total_amount);
   const beforeDelivery=shipping.channel==="private_tripoli"?Number(editOrder.shipping_fee):editOrder.mayar_shipping_included?0:shipping.fee;
   const total=classification.total??(beforeProducts+beforeDelivery);
   const beforeMode=beforeProducts>0?"cash":beforeDelivery>0?"products_prepaid":"fully_prepaid";
   const plan=planAmounts({total,shipping:next,items:editOrder.order_items.map(row=>({
    variantId:row.variant_id,quantity:Number(row.quantity),catalogUnitPrice:Number(row.product_variants?.sale_price),unitCost:Number(row.product_variants?.cost_price),
   }))});
   if(plan.kind!=="planned"||plan.paymentMode!==beforeMode||
      (beforeMode==="fully_prepaid"&&next.fee!==shipping.fee)||
      plan.cart.some(row=>Math.abs(row.sale_price*100-Math.round(row.sale_price*100))>0.000001)){
    return review("ADORA_EDIT_DELIVERY_REQUIRES_REVIEW");
   }
   patch.productsTotal=plan.productsTotal;
   patch.cart=plan.cart.map(row=>({variant_id:row.variant_id,quantity:row.quantity,unit_price:row.sale_price}));
   if(next.channel==="private_tripoli"){
    patch.deliveryCharge=plan.shippingFee;
    patch.collectionTotal=plan.cashCollectionTotal;
   }
  }
  return {state:"dry_run_ready",reason:null,result:{previewOnly:true},patch};
 }
 if(editOrder&&classification.target==="address")return review("INVALID_ADDRESS");
 if(includeOrder&&privateTripoliOnly&&shipping.channel!=="private_tripoli")return review("MAYAR_PILOT_NOT_ENABLED");
 const phones=[contact.phone,contact.phone2].filter(Boolean);
 // Query exact phone values and check the existing ERP new-order guard, including secondary phone.
 onStep("preview_erp_customer");
 if(!editOrder){
 const customers=await data(db.from("customers").select("id").or("phone.in.("+phones.join(",")+"),phone2.in.("+phones.join(",")+")").limit(1000));
 if(!Array.isArray(customers)||customers.length>=1000)return review("PHONE_LOOKUP_INCOMPLETE");
 if(customers.length){
  const ordered=db.from("orders").select("id").eq("status","new").in("customer_id",customers.map(c=>c.id));
  const pending=await data((closedOrderId?ordered.neq("id",closedOrderId):ordered).limit(1));
  if(pending.length)return review("EXISTING_NEW_ORDER");
 }
 }
 const items=[];
 let storeId=null;
 for(const i of classification.items){
  onStep("preview_erp_product_code");
  const codes=await data(db.from("agent_product_codes").select("code,product_id,color_name").eq("code",i.code).eq("is_active",true).limit(2));
  if(codes.length!==1)return review("PRODUCT_CODE_NOT_UNIQUE_OR_FOUND");
  const code=codes[0];
  onStep("preview_erp_product");
  const products=await data(db.from("products").select("id,store_id,is_active").eq("id",code.product_id).eq("is_active",true).limit(2));
  if(products.length!==1)return review("PRODUCT_NOT_ACTIVE");
  const prod=products[0];
  onStep("preview_erp_variant");
  const vars=await data(db.from("product_variants").select("id,store_id,stock_quantity,sale_price,cost_price").eq("product_id",prod.id).eq("store_id",prod.store_id).eq("color",code.color_name).eq("size",i.size).eq("is_active",true).limit(2));
  if(vars.length!==1)return review("VARIANT_NOT_UNIQUE_OR_FOUND");
  const v=vars[0];
  const allocated=editOrder?.order_items?.filter(row=>row.variant_id===v.id).reduce((sum,row)=>sum+Number(row.quantity),0)??0;
  if(Number(v.stock_quantity)+allocated<i.quantity)return review("INSUFFICIENT_STOCK");
  if(storeId!==null&&storeId!==v.store_id)return review("MIXED_STORES");
  storeId=v.store_id;
  if(v.sale_price==null||v.cost_price==null)return review("MISSING_CATALOG_PRICE");
  items.push({variantId:v.id,quantity:i.quantity,catalogUnitPrice:Number(v.sale_price),unitCost:Number(v.cost_price)});
 }
 onStep("preview_erp_store");
 const stores=await data(db.from("stores").select("id,name").eq("id",storeId).eq("is_active",true).limit(2));
 if(stores.length!==1||stores[0].name!=="Adora")return review("STORE_NOT_ADORA");
 onStep("preview_amounts");
 const priorCashDelivery=editOrder?(shipping.channel==="private_tripoli"?Number(editOrder.shipping_fee):
  editOrder.mayar_shipping_included?0:shipping.fee):null;
 const total=classification.total??Number(editOrder.total_amount)+priorCashDelivery;
 const plan=planAmounts({total,shipping,items,selection:classification.selection});
 if(plan.kind!=="planned")return review(plan.reason);
 if(plan.cart.some(i=>Math.abs(i.sale_price*100-Math.round(i.sale_price*100))>0.000001||Math.abs(i.cost_price*100-Math.round(i.cost_price*100))>0.000001))return review("ERP_TWO_DECIMAL_PRECISION");
 if(editOrder){
  if(storeId!==editOrder.store_id||classification.selection||
     (classification.total!==undefined&&(Boolean(plan.bankTransferAmount)!==(Number(editOrder.total_amount)===0)||
        plan.cashDeliveryAmount!==priorCashDelivery))||
     (classification.total===undefined&&plan.productsTotal!==Number(editOrder.total_amount)))return review("ADORA_EDIT_TOTAL_REQUIRES_REVIEW");
  return {state:"dry_run_ready",reason:null,result:{previewOnly:true},patch:{productsTotal:plan.productsTotal,
    cart:plan.cart.map(row=>({variant_id:row.variant_id,quantity:row.quantity,unit_price:row.sale_price}))}};
 }
 // Store only a compact preview, not the conversation or full phone numbers.
 const result={previewOnly:true,conversationId:history.conversationId,customerNameAvailable:Boolean(history.customerName),phoneCount:phones.length,phoneSuffixes:phones.map(n=>n.slice(-4)),city:contact.city,area:contact.area,store:stores[0].name,items:classification.items,plan,...(contactSource?{contactSource}:{})};
 const order=includeOrder?{
  customerName:history.customerName,phone:contact.phone,phone2:contact.phone2,
  cityId:contact.cityId,areaId:contact.areaId,city:contact.city,area:contact.area,storeId,plan,
  ...(closedOrderId?{closedOrderId}:{})
 }:null;
 return {state:"dry_run_ready",reason:null,result,order,...(instagramPageId!==null?{customerUsername:history.customerUsername}:{})};
}
