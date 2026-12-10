/** Pure, strict contact extraction for a verified current-sale history. No network or DB mutations. Caller must prove complete history through previous-sale boundary. Unknown or ambiguous inputs require review. */
import locationDictionary from "../../../adora_location_dictionary_v2.json" with { type: "json" };
import { classifySaleText } from "./adoraOrderIntake.mjs";

export function normalizeArabic(s){
 return String(s??"").normalize("NFKC").replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660)).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0)).replace(/[أإآٱ]/g,"ا").replace(/[ىي]/g,"ي").replace(/ة/g,"ه").replace(/ـ|[\u064b-\u065f]/g,"").replace(/[^\p{L}\p{N}]+/gu," ").trim();
}

export function normalizeLocationKey(value){
 return normalizeArabic(value).replace(/(^| )ال(?=\p{L}+)/gu,"$1");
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
  const key=normalizeLocationKey(alias);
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
  if(record)record.areas.set(area.id,area);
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
   for(const area of rows)record.areas.set(area.id,area);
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

function addressMatches(words,byFirstWord){
 const matches=[];
 for(let start=0;start<words.length;start++){
  for(const record of byFirstWord.get(words[start])??[]){
   if(record.words.every((word,index)=>word===words[start+index]))matches.push({
    record,start,end:start+record.words.length,
    role:words[start-1]==="مدينه"?"city":words[start-1]==="منطقه"?"area":null,
   });
  }
 }
 return matches.filter(match=>!matches.some(other=>other!==match&&other.start<=match.start&&
  other.end>=match.end&&(other.start<match.start||other.end>match.end)));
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
function customerTexts(messages,psid){
 return messages.filter(m=>m?.from?.id===psid&&typeof m.message==="string").map(m=>m.message);
}
function resolvePhones(texts){
 const phones=new Set();
 for(const text of texts){
  const raw=text.normalize("NFKC").replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660)).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0));
  const matches=[...raw.matchAll(phonePattern)];
  const phoneCue=/(?:^|\s)(?:رقمي|هاتفي|هاتف|تليفون|موبايل|جوال|رقم (?:الهاتف|التواصل|الجوال|جديد))(?=$|\s)/u.test(normalizeArabic(text));
  if((phoneCue&&!matches.length)||/(?:^|[^\d])(?:00218|\+?218|0)9\d*(?!\d)/u.test(raw.replace(phonePattern," "))){
   return {kind:"review",reason:"INVALID_PHONE"};
  }
  for(const hit of matches){
   const value=hit[1].replace(/^\+?218|^00218/,"0");
   if(/^09\d{8}$/.test(value))phones.add(value);
  }
 }
 if(phones.size!==1&&phones.size!==2)return {kind:"review",reason:phones.size?"AMBIGUOUS_PHONE":"MISSING_PHONE"};
 const [phone,phone2=null]=phones;
 return {kind:"matched",phone,phone2};
}
function locationEvidence(text,catalog){
 const words=normalizeLocationKey(text).split(" ");
 const hits=addressMatches(words,catalog.byFirstWord);
 const invalid=words.some((word,index)=>
  (["مدينه","منطقه"].includes(word)&&Boolean(words[index+1])&&
    !hits.some(hit=>hit.start===index+1||(hit.start<=index&&hit.end>index)))||
  (["عنواني","موقعي"].includes(word)&&!hits.length))||
  (!hits.length&&/^(?:العنوان|عنوان)\s*[:：]/u.test(text.trim()));
 return {hits,invalid};
}
function resolveAddress(texts,catalog,addressText){
 const echo=addressText?locationEvidence(addressText,catalog):{hits:[],invalid:false};
 const fromEcho=echo.hits.length>0||echo.invalid;
 const evidence=fromEcho?[echo]:texts.map(text=>locationEvidence(text,catalog));
 if(evidence.some(entry=>entry.invalid))return {kind:"review",reason:"INVALID_ADDRESS",fromEcho};
 const hits=evidence.flatMap(entry=>entry.hits);
 if(hits.some(hit=>hit.record.unbound))return {kind:"review",reason:"LOCATION_DICTIONARY_ERP_MISMATCH"};
 const reviewCity=(ids)=>({kind:"review",reason:ids.size?"AMBIGUOUS_CITY":"MISSING_CITY",
  candidateCities:[...ids].slice(0,10).map(id=>catalog.citiesById.get(id).name),
  ...(fromEcho?{fromEcho:true}:{})});
 // A city that is also an area may be a neighborhood in the explicitly named city.
 const cityHits=hits.filter(hit=>hit.role==="city"||(hit.role!=="area"&&hit.record.cities.size>0&&
  (hit.record.areas.size===0||([...hit.record.areas.values()].every(area=>hit.record.cities.has(area.city_id))&&
   hits.some(other=>other.record.key!==hit.record.key&&[...other.record.areas.values()].some(area=>hit.record.cities.has(area.city_id)))))));
 const explicit=new Set(cityHits.flatMap(({record})=>[...record.cities.keys()]));
 if(explicit.size>1)return reviewCity(explicit);
 const possible=new Set(hits.flatMap(({record,role})=>{
  const areas=[...record.areas.values()];
  // A single approved private Tripoli area takes precedence over a same-word city
  // when the message does not explicitly identify that word as a city.
  const privateArea=areas.length===1&&catalog.approvedAreaIds.has(areas[0].id)&&
   catalog.citiesById.get(areas[0].city_id).name===privateCity;
  return [
   ...(role==="area"||(role===null&&privateArea)?[]:record.cities.keys()),
   ...(role==="city"?[]:areas.map(area=>area.city_id)),
  ];
 }));
 if(!explicit.size&&possible.size!==1)return reviewCity(possible);
 const city=catalog.citiesById.get([...(explicit.size?explicit:possible)][0]);
 for(const {record,role} of hits){
  const belongs=role!=="city"&&[...record.areas.values()].some(area=>area.city_id===city.id);
  if(!belongs&&!record.cities.has(city.id)&&(record.areas.size||record.cities.size)){
   return reviewCity(new Set([city.id,...record.cities.keys(),...[...record.areas.values()].map(area=>area.city_id)]));
  }
 }
 const matched=new Map();
 for(const hit of hits){
  if(cityHits.includes(hit))continue;
  const {record}=hit;
  for(const [id,area] of record.areas)if(area.city_id===city.id)matched.set(id,area);
 }
 const active=catalog.active.filter(area=>area.city_id===city.id&&(city.name===privateCity||area.mayar_subzone_id!=null));
 let area;
 if(cityNeedsArea.has(city.name)){
  if(matched.size!==1)return {kind:"review",reason:matched.size?"AMBIGUOUS_AREA":"MISSING_AREA",cityId:city.id,fromEcho};
  area=active.find(row=>matched.has(row.id));
  if(!area)return {kind:"review",reason:"AREA_NOT_ELIGIBLE"};
  if(!catalog.approvedAreaIds.has(area.id))return {kind:"review",reason:"AREA_NOT_IN_APPROVED_DICTIONARY"};
 }else{
  const same=active.filter(a=>normalizeArabic(a.name)===normalizeArabic(city.name));
  if(same.length!==1)return {kind:"review",reason:"CITY_DEFAULT_AREA_NOT_UNIQUE"};
  area=same[0];
 }
 return {kind:"matched",cityId:city.id,areaId:area.id,city:city.name,area:area.name};
}

export function extractContact({messages,psid,cities,areas,dictionary=locationDictionary,addressText}){
 if(!Array.isArray(messages)||!Array.isArray(cities)||!Array.isArray(areas)||!psid)return {kind:"review",reason:"INVALID_CONTACT_INPUT"};
 const texts=customerTexts(messages,psid);
 const phones=resolvePhones(texts);
 if(phones.kind!=="matched")return phones;
 const address=resolveAddress(texts,bindLocationDictionary(cities,areas,dictionary),addressText);
 return address.kind==="matched"?{...phones,...address}:address;
}

export function extractOrderDestination(addressText,cities,areas){
 return resolveAddress([],bindLocationDictionary(cities,areas),addressText);
}

export async function extractContactWithHistory({
 messages,psid,pageId,cities,areas,addressText,previousSaleAt,sentAt,olderMessages,
}){
 const catalog=bindLocationDictionary(cities,areas);
 const current=customerTexts(messages,psid);
 let phones=resolvePhones(current);
 let address=resolveAddress(current,catalog,addressText);
 if(phones.kind!=="matched"&&phones.reason!=="MISSING_PHONE")return phones;
 if(address.kind!=="matched"&&!["MISSING_CITY","MISSING_AREA"].includes(address.reason))return address;
 const cityId=address.cityId;
 if(address.reason==="MISSING_AREA"&&address.fromEcho){
  const customerAddress=resolveAddress(current,catalog);
  if(customerAddress.kind==="matched"&&customerAddress.cityId===cityId)address=customerAddress;
 }
 const resolved=()=>phones.kind==="matched"&&address.kind==="matched";
 const result=()=>resolved()?{...phones,...address}:phones.kind!=="matched"?phones:address;
 const boundary=Date.parse(previousSaleAt);
 if(resolved()||!Number.isFinite(boundary))return result();

 // Evaluate one previous purchase at a time, with its messages in chronological
 // order. Each field can come from a different purchase, but never parts of one field.
 let cutoff=boundary;
 function usePurchase(messages,olderBoundary=-Infinity){
  const tied=messages.filter(row=>row.time===cutoff||row.time===olderBoundary).map(row=>row.text);
  if((phones.kind!=="matched"&&resolvePhones(tied).reason!=="MISSING_PHONE")||
     (address.kind!=="matched"&&resolveAddress(tied,catalog).reason!=="MISSING_CITY")){
   return {kind:"review",reason:"AMBIGUOUS_MESSAGE_TIME"};
  }
  const chronological=messages.filter(row=>row.time<cutoff&&row.time>olderBoundary).reverse().map(row=>row.text);
  if(phones.kind!=="matched"){
   const found=resolvePhones(chronological);
   if(found.reason!=="MISSING_PHONE"){
    if(found.kind!=="matched")return found;
    phones=found;
   }
  }
  if(address.kind!=="matched"){
   const found=resolveAddress(chronological,catalog);
   if(found.reason!=="MISSING_CITY"){
    if(cityId&&found.cityId&&found.cityId!==cityId)return {kind:"review",reason:"HISTORICAL_ADDRESS_CITY_CONFLICT"};
    if(found.kind!=="matched")return {...found,fromHistory:true};
    address=found;
   }
  }
  return null;
 }
 const end=Date.parse(sentAt);
 let group=[];
 try{
  for await(const message of olderMessages){
   const time=Date.parse(message?.created_time);
   if(!Number.isFinite(time)||time>=end||time>boundary)continue;
   if(message.from?.id===pageId&&["candidate","review","cancel"].includes(classifySaleText(message.message).kind)){
    if(time===cutoff)continue;
    const failure=usePurchase(group,time);
    if(failure)return failure;
    if(resolved())return result();
    group=[];
    cutoff=time;
   }else if(message.from?.id===psid&&typeof message.message==="string"&&time<=cutoff){
    group.push({time,text:message.message});
   }
  }
 }catch(error){
  if(error?.message==="CONTACT_HISTORY_LIMIT")return {kind:"review",reason:"CONTACT_HISTORY_LIMIT"};
  throw error;
 }
 return usePurchase(group)??result();
}
