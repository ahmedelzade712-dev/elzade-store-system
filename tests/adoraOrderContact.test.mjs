import {test} from "node:test";
import assert from "node:assert/strict";
import {currentSaleMessages,extractContact} from "../supabase/functions/_shared/adoraOrderContact.mjs";
const cities=[{"id":"t","name":"طرابلس (خاصة)","is_active":true},{"id":"other","name":"طرابلس","is_active":true,"mayar_zone_id":1},{"id":"f-city","name":"فشلوم","is_active":true,"mayar_zone_id":10},{"id":"m","name":"مصراتة .","is_active":true,"mayar_zone_id":3},{"id":"b","name":"بنغازي .","is_active":true,"mayar_zone_id":2},{"id":"d","name":"درنة","is_active":true,"mayar_zone_id":18},{"id":"tr-unlinked","name":"ترهونة","is_active":true},{"id":"tr-linked","name":"ترهونة .","is_active":true,"mayar_zone_id":16}],areas=[{"id":"f","city_id":"t","name":"الفرناج","is_active":true},{"id":"n","city_id":"t","name":"النجيلة","is_active":true},{"id":"fs","city_id":"t","name":"فشلوم","is_active":true},{"id":"m-core","city_id":"m","name":"مصراتة","is_active":true,"mayar_subzone_id":4},{"id":"x","city_id":"m","name":"الدافنية","is_active":true,"mayar_subzone_id":1},{"id":"dd","city_id":"d","name":"درنة","is_active":true,"mayar_subzone_id":2},{"id":"tt","city_id":"tr-linked","name":"ترهونة","is_active":true,"mayar_subzone_id":3}];
const psid="test-user",pageId="test-page",mid="new-sale",sentAt="2026-11-29T12:00:00.000Z",previousSaleAt="2026-11-01T12:00:00.000Z";
const sample=[{"id":"old","from":{"id":"test-user"},"created_time":"2026-10-01T12:00:00Z","message":"طرابلس النجيلة 0910000000"},{"id":"first","from":{"id":"test-user"},"created_time":"2026-11-29T11:58:00Z","message":"0911234567 0921234567"},{"id":"second","from":{"id":"test-user"},"created_time":"2026-11-29T11:59:00Z","message":"طرابلس الفرناج"},{"id":"new-sale","from":{"id":"test-page"},"created_time":"2026-11-29T12:00:00.000Z","message":"الإجمالي 240 د\nD01/xl/1"},{"id":"later","from":{"id":"test-user"},"created_time":"2026-11-29T12:01:00Z","message":"درنة"}];
const get=(messages=sample,historyComplete=true)=>currentSaleMessages({messages,mid,psid,pageId,sentAt,previousSaleAt,historyComplete});
const extract=(texts)=>extractContact({messages:texts.map(message=>({from:{id:psid},message})),psid,cities,areas});
const cases=[["old and future messages excluded",()=>get().messages.length===2],
["anchor required",()=>get(sample.filter(x=>x.id!==mid)).reason==="SALE_MID_NOT_VERIFIED"],
["incomplete history blocked",()=>get(sample,false).reason==="INCOMPLETE_CURRENT_SALE_HISTORY"],
["repeat customer contact from new sale only",()=>{const r=extractContact({messages:get().messages,psid,cities,areas});return r.kind==="matched"&&r.phone==="0911234567"&&r.phone2==="0921234567"&&r.areaId==="f"}],
["missing phone",()=>extract(["طرابلس الفرناج"]).reason==="MISSING_PHONE"],
["missing area",()=>extract(["0911234567","طرابلس"]).reason==="MISSING_AREA"],
["two cities review",()=>extract(["0911234567","طرابلس الفرناج درنة"]).reason==="AMBIGUOUS_CITY"],
["two areas review",()=>extract(["0911234567","طرابلس الفرناج النجيلة"]).reason==="AMBIGUOUS_AREA"],
["three phones review",()=>extract(["0911234567 0921234567 0941234567","طرابلس الفرناج"]).reason==="AMBIGUOUS_PHONE"],
["Arabic digits",()=>extract(["٠٩١١٢٣٤٥٦٧","طرابلس الفرناج"]).phone==="0911234567"],
["international phone",()=>extract(["+218911234567","طرابلس الفرناج"]).phone==="0911234567"],
["international 00218",()=>extract(["00218911234567","طرابلس الفرناج"]).phone==="0911234567"],
["other city area",()=>extract(["0911234567","درنة"]).areaId==="dd"],
["Misrata area",()=>extract(["0911234567","مصراتة الدافنية"]).areaId==="x"],
["Tripoli area also listed as city",()=>extract(["0911234567","طرابلس فشلوم"]).areaId==="fs"],
["linked city preferred over unlinked duplicate",()=>extract(["0911234567","ترهونة"]).cityId==="tr-linked"],
["same timestamp review",()=>get([...sample,{id:"same",from:{id:psid},created_time:sentAt,message:"درنة"}]).reason==="AMBIGUOUS_MESSAGE_TIME"]];
for(const [name,fn] of cases)test(name,()=>assert.equal(fn(),true));
