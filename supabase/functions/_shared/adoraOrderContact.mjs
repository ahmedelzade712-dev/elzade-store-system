/** Pure, strict contact extraction for a verified current-sale history. No network or DB mutations. Caller must prove complete history through previous-sale boundary. Unknown or ambiguous inputs require review. */
function normalizeArabic(s){
 return String(s??"").normalize("NFKC").replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660)).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0)).replace(/[أإآٱ]/g,"ا").replace(/[ىي]/g,"ي").replace(/ة/g,"ه").replace(/ـ|[\u064b-\u065f]/g,"").replace(/[^\p{L}\p{N}]+/gu," ").trim();
}
export function currentSaleMessages({messages,mid,psid,pageId,sentAt,previousSaleAt=null,historyComplete=false}){
 if(!Array.isArray(messages)||!mid||!psid||!pageId||psid===pageId)return {kind:"review",reason:"INVALID_HISTORY"};
 const end=Date.parse(sentAt),start=previousSaleAt?Date.parse(previousSaleAt):-Infinity;
 if(!Number.isFinite(end)||Number.isNaN(start)||start>=end)return {kind:"review",reason:"INVALID_SALE_WINDOW"};
 const anchor=messages.filter(m=>m?.id===mid&&m?.from?.id===pageId);
 if(anchor.length!==1)return {kind:"review",reason:"SALE_MID_NOT_VERIFIED"};
 const anchorTime=Date.parse(anchor[0].created_time);
 if(!Number.isFinite(anchorTime)||Math.floor(anchorTime/1000)!==Math.floor(end/1000))return {kind:"review",reason:"SALE_TIME_NOT_VERIFIED"};
 if(!historyComplete)return {kind:"review",reason:"INCOMPLETE_CURRENT_SALE_HISTORY"};
 const within=messages.filter(m=>m?.from?.id===psid&&typeof m.message==="string"&&Date.parse(m.created_time)>start&&Date.parse(m.created_time)<anchorTime).sort((a,b)=>Date.parse(a.created_time)-Date.parse(b.created_time));
 if(messages.some(m=>m?.from?.id===psid&&typeof m.message==="string"&&(!Number.isFinite(Date.parse(m.created_time))||Date.parse(m.created_time)===anchorTime)))return {kind:"review",reason:"AMBIGUOUS_MESSAGE_TIME"};
 return {kind:"matched",messages:within};
}
export function extractContact({messages,psid,cities,areas}){
 if(!Array.isArray(messages)||!Array.isArray(cities)||!Array.isArray(areas)||!psid)return {kind:"review",reason:"INVALID_CONTACT_INPUT"};
 const texts=messages.filter(m=>m?.from?.id===psid&&typeof m.message==="string").map(m=>m.message);
 const phones=new Set();
 const locs=texts.map(normalizeArabic);
 for(const text of texts){
  const raw=text.normalize("NFKC").replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660)).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0));
  for(const hit of raw.matchAll(/(?:^|[^\d])((?:00218|\+?218|0)9\d{8})(?!\d)/g)){
   const value=hit[1].replace(/^\+?218|^00218/,"0");
   if(/^09\d{8}$/.test(value))phones.add(value);
  }
 }
 if(phones.size!==1&&phones.size!==2)return {kind:"review",reason:phones.size?"AMBIGUOUS_PHONE":"MISSING_PHONE"};
 const contains=(s,n)=>Boolean(n)&&(" "+s+" ").includes(" "+n+" ");
 const has=n=>locs.some(s=>contains(s,n));
 const privateName=normalizeArabic("طرابلس (خاصة)");
 const privateCities=cities.filter(c=>c.is_active===true&&normalizeArabic(c.name)===privateName);
 const privateAreas=areas.filter(a=>a.is_active===true&&privateCities.some(c=>c.id===a.city_id)&&has(normalizeArabic(a.name)));
 const candidates=cities.filter(c=>c.is_active===true).filter(c=>{
  const n=normalizeArabic(c.name);
  if(n===privateName)return has("طرابلس");
  if(["طرابلس","طرابلس صباحا"].includes(n))return false;
  // A name shared by a Tripoli area and a city is not a second city when Tripoli is explicit.
  if(has("طرابلس")&&privateAreas.some(a=>normalizeArabic(a.name)===n))return false;
  return c.mayar_zone_id!=null&&has(n);
 });
 if(candidates.length!==1)return {kind:"review",reason:candidates.length?"AMBIGUOUS_CITY":"MISSING_CITY",
  candidateCities:candidates.slice(0,10).map(city=>city.name)};
 const city=candidates[0],privateTripoli=normalizeArabic(city.name)===privateName;
 const active=areas.filter(a=>a.city_id===city.id&&a.is_active===true&&(privateTripoli||a.mayar_subzone_id!=null));
 const matched=active.filter(a=>has(normalizeArabic(a.name)));
 let area;
 if(privateTripoli||["بنغازي","مصراته"].includes(normalizeArabic(city.name))){
  if(matched.length!==1)return {kind:"review",reason:matched.length?"AMBIGUOUS_AREA":"MISSING_AREA"};
  area=matched[0];
 }else{
  const same=active.filter(a=>normalizeArabic(a.name)===normalizeArabic(city.name));
  if(same.length!==1)return {kind:"review",reason:"CITY_DEFAULT_AREA_NOT_UNIQUE"};
  area=same[0];
 }
 return {kind:"matched",phone:[...phones][0],phone2:[...phones][1]??null,cityId:city.id,areaId:area.id,city:city.name,area:area.name};
}
