/** Pure, strict contact extraction for a verified current-sale history. No network or DB mutations. Caller must prove complete history through previous-sale boundary. Unknown or ambiguous inputs require review. */
import locationDictionary from "../../../adora_location_dictionary_v2.json" with { type: "json" };

export function normalizeArabic(s){
 return String(s??"").normalize("NFKC").replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660)).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0)).replace(/[أإآٱ]/g,"ا").replace(/[ىي]/g,"ي").replace(/ة/g,"ه").replace(/ـ|[\u064b-\u065f]/g,"").replace(/[^\p{L}\p{N}]+/gu," ").trim();
}

const privateCity = "طرابلس (خاصة)";
const excludedDeliveryCities = new Set(["طرابلس", "طرابلس صباحا", "المعيار سبيد"]);
const cityNeedsArea = new Set([privateCity, "مصراتة .", "بنغازي ."]);
const phonePattern = /(?:^|[^\d])((?:00218|\+?218|0)9\d{8})(?!\d)/g;

export function bindLocationDictionary(cities,areas,dictionary=locationDictionary){
 const citiesById=new Map(cities.filter(city=>city.is_active===true&&!excludedDeliveryCities.has(city.name)).map(city=>[city.id,city]));
 const active=areas.filter(area=>area.is_active===true&&citiesById.has(area.city_id));
 const keys=new Map();
 const index=(alias)=>{
  const key=normalizeArabic(alias);
  if(!key)return null;
  if(!keys.has(key))keys.set(key,{key,words:key.split(" "),cities:new Map(),areas:new Map(),unbound:false});
  return keys.get(key);
 };
 const explicitCityKeys=new Set();
 for(const [name,aliases] of Object.entries(dictionary.city_aliases)){
  const rows=[...citiesById.values()].filter(city=>city.name===name);
  for(const alias of aliases){
   const record=index(alias);
   if(!record)continue;
   explicitCityKeys.add(record.key);
   // A stale mapping must fail closed if its phrase is used.
   if(rows.length!==1)record.unbound=true;
   for(const city of rows)record.cities.set(city.id,city);
  }
 }
 for(const city of citiesById.values()){
  const record=index(city.name);
  if(record&&!explicitCityKeys.has(record.key))record.cities.set(city.id,city);
 }
 for(const area of active){
  const record=index(area.name);
  if(record)record.areas.set(area.id,{area,needsCity:false});
 }
 const invalid=[];
 const approvedAreaIds=new Set();
 for(const entry of dictionary.areas){
  const rows=active.filter(area=>area.name===entry.area_erp&&citiesById.get(area.city_id).name===entry.city_erp);
  if(rows.length!==1)invalid.push([entry.city_erp,entry.area_erp]);
  else approvedAreaIds.add(rows[0].id);
  for(const alias of new Set([entry.area_erp,...entry.proposed_aliases])){
   const record=index(alias);
   if(!record)continue;
   if(rows.length!==1)record.unbound=true;
   for(const area of rows)record.areas.set(area.id,{area,needsCity:entry.review_required_without_city===true});
  }
 }
 // ERP can contain an unlinked duplicate of a linked city under the same normalized name.
 for(const record of keys.values()){
  if(!explicitCityKeys.has(record.key)&&[...record.cities.values()].some(city=>city.mayar_zone_id!=null)){
   for(const [id,city] of record.cities)if(city.mayar_zone_id==null)record.cities.delete(id);
  }
 }
 const byFirstWord=new Map();
 for(const record of keys.values()){
  const first=record.words[0];
  if(!byFirstWord.has(first))byFirstWord.set(first,[]);
  byFirstWord.get(first).push(record);
 }
 return {citiesById,active,keys,byFirstWord,approvedAreaIds,invalid};
}

function addressMatches(text,byFirstWord){
 const withPhone=normalizeArabic(text);
 const normalized=withPhone.replace(phonePattern," ").trim();
 if(!normalized)return [];
 const words=normalized.split(/\s+/);
 const matches=[];
 for(let start=0;start<words.length;start++){
  for(const record of byFirstWord.get(words[start])??[]){
   if(record.words.every((word,index)=>word===words[start+index]))matches.push({
    record,start,end:start+record.words.length,
    role:["المدينه","مدينه"].includes(words[start-1])?"city":
     ["المنطقه","منطقه"].includes(words[start-1])?"area":null,
   });
  }
 }
 const longest=matches.filter(match=>!matches.some(other=>other!==match&&other.start<=match.start&&
  other.end>=match.end&&(other.start<match.start||other.end>match.end)));
 const addressCue=/(?:^|\s)(?:العنوان|عنواني|المدينه|مدينه|المنطقه|منطقه|موقعي|الموقع|ساكن|ساكنه|نسكن)(?=\s|$)/u;
 const startsWithOrigin=/^(?:(?:انا|اني|احنا)\s+)?من\s/u.test(normalized);
 const entirelyLocation=words.every((_,i)=>longest.some(match=>match.start<=i&&match.end>i));
 const addressWithPhone=normalized!==withPhone&&longest.some(({record})=>
  [...record.areas.values()].some(entry=>!entry.needsCity));
 return entirelyLocation||startsWithOrigin||addressCue.test(normalized)||addressWithPhone?longest:[];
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
export function extractContact({messages,psid,cities,areas,dictionary=locationDictionary}){
 if(!Array.isArray(messages)||!Array.isArray(cities)||!Array.isArray(areas)||!psid)return {kind:"review",reason:"INVALID_CONTACT_INPUT"};
 const texts=messages.filter(m=>m?.from?.id===psid&&typeof m.message==="string").map(m=>m.message);
 const phones=new Set();
 for(const text of texts){
  const raw=text.normalize("NFKC").replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660)).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0));
  for(const hit of raw.matchAll(/(?:^|[^\d])((?:00218|\+?218|0)9\d{8})(?!\d)/g)){
   const value=hit[1].replace(/^\+?218|^00218/,"0");
   if(/^09\d{8}$/.test(value))phones.add(value);
  }
 }
 if(phones.size!==1&&phones.size!==2)return {kind:"review",reason:phones.size?"AMBIGUOUS_PHONE":"MISSING_PHONE"};
 const catalog=bindLocationDictionary(cities,areas,dictionary);
 const hits=texts.flatMap(text=>addressMatches(text,catalog.byFirstWord));
 if(hits.some(hit=>hit.record.unbound))return {kind:"review",reason:"LOCATION_DICTIONARY_ERP_MISMATCH"};
 const reviewCity=(ids)=>({kind:"review",reason:ids.size?"AMBIGUOUS_CITY":"MISSING_CITY",
  candidateCities:[...ids].slice(0,10).map(id=>catalog.citiesById.get(id).name)});
 // A city that is also an area may be a neighborhood in the explicitly named city.
 const cityHits=hits.filter(hit=>hit.role==="city"||(hit.role!=="area"&&hit.record.cities.size>0&&
  (hit.record.areas.size===0||([...hit.record.areas.values()].every(({area})=>hit.record.cities.has(area.city_id))&&
   hits.some(other=>other.record.key!==hit.record.key&&[...other.record.areas.values()].some(({area})=>hit.record.cities.has(area.city_id)))))));
 const explicit=new Set(cityHits.flatMap(({record})=>[...record.cities.keys()]));
 if(explicit.size>1)return reviewCity(explicit);
 const possible=new Set(hits.flatMap(({record,role})=>[
  ...(role==="area"?[]:record.cities.keys()),...(role==="city"?[]:[...record.areas.values()].map(({area})=>area.city_id)),
 ]));
 if(!explicit.size&&possible.size!==1)return reviewCity(possible);
 const city=catalog.citiesById.get([...(explicit.size?explicit:possible)][0]);
 for(const {record,role} of hits){
  const belongs=role!=="city"&&[...record.areas.values()].some(({area})=>area.city_id===city.id);
  if(!belongs&&!record.cities.has(city.id)&&(record.areas.size||record.cities.size)){
   return reviewCity(new Set([city.id,...record.cities.keys(),...[...record.areas.values()].map(({area})=>area.city_id)]));
  }
 }
 const matched=new Map();
 let requiresCity=false;
 for(const hit of hits){
  if(cityHits.includes(hit))continue;
  const {record}=hit;
  for(const [id,entry] of record.areas){
   if(entry.area.city_id!==city.id)continue;
   if(!explicit.size&&entry.needsCity){requiresCity=true;continue;}
   matched.set(id,entry.area);
  }
 }
 if(requiresCity)return {kind:"review",reason:"AREA_REQUIRES_EXPLICIT_CITY"};
 const active=catalog.active.filter(area=>area.city_id===city.id&&(city.name===privateCity||area.mayar_subzone_id!=null));
 let area;
 if(cityNeedsArea.has(city.name)){
  if(matched.size!==1)return {kind:"review",reason:matched.size?"AMBIGUOUS_AREA":"MISSING_AREA"};
  area=active.find(row=>matched.has(row.id));
  if(!area)return {kind:"review",reason:"AREA_NOT_ELIGIBLE"};
  if(!catalog.approvedAreaIds.has(area.id))return {kind:"review",reason:"AREA_NOT_IN_APPROVED_DICTIONARY"};
 }else{
  const same=active.filter(a=>normalizeArabic(a.name)===normalizeArabic(city.name));
  if(same.length!==1)return {kind:"review",reason:"CITY_DEFAULT_AREA_NOT_UNIQUE"};
  area=same[0];
 }
 return {kind:"matched",phone:[...phones][0],phone2:[...phones][1]??null,cityId:city.id,areaId:area.id,city:city.name,area:area.name};
}
