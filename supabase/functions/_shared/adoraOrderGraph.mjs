/** Graph adapter: targeted conversations; bounded cursor paging; no raw response or token logging. Label mutations require a verified ERP/carrier code at the caller. */
import { classifySaleText } from "./adoraOrderIntake.mjs";

const orderCodePattern = /^[A-Za-z]?\d+$/;

export function createGraphClient({token,fetchImpl=fetch,version="v27.0"}){
 if(typeof token!=="string"||!token.trim()||!/^v\d+\.\d+$/.test(version))throw Error("GRAPH_CONFIGURATION_MISSING");
 const trimmedToken=token.trim();
 const unwrappedToken=trimmedToken.replace(/[\r\n]/g,"");
 // Dashboard pastes can contain hard line wraps inside an otherwise valid bearer value.
 const bearer=/^[A-Za-z0-9._~+/-]+=*$/.test(unwrappedToken)?unwrappedToken:trimmedToken;
 async function request(path,params={},method="GET",requestSignal){
  if(!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path))throw Error("GRAPH_PATH_INVALID");
  const query=Object.entries(params).filter(([,v])=>v!=null).map(([k,v])=>encodeURIComponent(k)+"="+encodeURIComponent(String(v))).join("&");
  const url="https://graph.facebook.com/"+version+"/"+path+((method!=="POST"&&query)?"?"+query:"");
  let headers;
  try{
   headers=new Headers({Authorization:"Bearer "+bearer,...(method==="POST"?{"Content-Type":"application/x-www-form-urlencoded"}:{})});
  }catch(error){
   if(typeof Headers!=="function")throw Error("GRAPH_HEADERS_RUNTIME_UNAVAILABLE");
   if(/[\r\n]/.test(token))throw Error("GRAPH_AUTH_TOKEN_CONTAINS_LINE_BREAK");
   if(/[^\x00-\xFF]/u.test(token))throw Error("GRAPH_AUTH_TOKEN_CONTAINS_NON_LATIN1");
   if(/[\x00-\x1f\x7f]/.test(token))throw Error("GRAPH_AUTH_TOKEN_CONTAINS_CONTROL_CHARACTER");
   throw Error(error instanceof TypeError?"GRAPH_AUTH_HEADER_TYPE_ERROR":"GRAPH_AUTH_HEADER_INVALID");
  }
  let signal;
  try{signal=requestSignal??AbortSignal.timeout(12000);}catch{throw Error("GRAPH_TIMEOUT_SIGNAL_UNAVAILABLE");}
  let res;
  try{
   res=await fetchImpl(url,{method,headers,...(method==="POST"?{body:query}:{}),signal});
  }catch(error){
   const detail=typeof error?.message==="string"?error.message:"";
   if(/illegal invocation|invalid receiver/i.test(detail))throw Error("GRAPH_FETCH_INVALID_RECEIVER");
   if(/certificate|\btls\b|\bssl\b/i.test(detail))throw Error("GRAPH_FETCH_TLS");
   if(/dns|name resolution|failed to lookup|name or service not known/i.test(detail))throw Error("GRAPH_FETCH_DNS");
   if(/connection refused|connection reset|connect error|client error \(Connect\)/i.test(detail))throw Error("GRAPH_FETCH_CONNECTION");
   if(error?.name==="TimeoutError"||error?.name==="AbortError"||/timed out/i.test(detail))throw Error("GRAPH_FETCH_TIMEOUT");
   if(/invalid (?:header|url)|header.*invalid/i.test(detail))throw Error("GRAPH_FETCH_INVALID_REQUEST");
   throw Error(error instanceof TypeError?"GRAPH_FETCH_TYPE_ERROR":"GRAPH_FETCH_FAILED");
  }
  let j;try{j=await res.json();}catch{throw Error("GRAPH_INVALID_RESPONSE");}
  if(!res.ok||j?.error)throw Error("GRAPH_ERROR_"+res.status+"_"+(Number.isInteger(j?.error?.code)?j.error.code:"UNKNOWN"));
  return j;
 }
 function nextCursor(page,seen){
  const next=page.paging?.cursors?.after;
  if(typeof next!=="string"||!next||seen.has(next))throw Error("GRAPH_PAGINATION_INVALID");
  seen.add(next);
  return next;
 }
 async function readPages(path,params,{maxPages=10,stop,signal}={}){
  let after=null;const seen=new Set(),out=[];
  for(let i=0;i<maxPages;i++){
   const r=await request(path,{...params,after},"GET",signal);
   if(!Array.isArray(r?.data))throw Error("GRAPH_DATA_MISSING");
   out.push(...r.data);
   const stopped=stop?.(out);
   if(!r.paging?.next||stopped)return {data:out,complete:true,remainder:stopped&&r.paging?.next?{page:r,seen}:null};
   after=nextCursor(r,seen);
  }
  return {data:out,complete:false};
 }
 function messageTimes(rows,previous=Infinity){
  const times=rows.map(row=>Date.parse(row.created_time));
  if(times.some((time,index)=>!Number.isFinite(time)||time>(index?times[index-1]:previous)))throw Error("MESSAGE_ORDER_NOT_VERIFIED");
  return times;
 }
 async function findConversation(pageId,psid,signal,platform="messenger",businessId=pageId){
  if(!/^\d+$/.test(pageId)||!/^\d+$/.test(psid)||!/^\d+$/.test(businessId)||pageId===psid||businessId===psid)throw Error("INVALID_CONVERSATION_REQUEST");
  const r=await readPages(pageId+"/conversations",{platform,user_id:psid,fields:"id,participants",limit:25},{maxPages:3,signal});
  if(!r.complete)throw Error("CONVERSATION_LOOKUP_INCOMPLETE");
  const matches=r.data.filter(x=>Array.isArray(x?.participants?.data)&&x.participants.data.some(p=>p.id===psid)&&x.participants.data.some(p=>p.id===businessId));
  if(matches.length!==1)throw Error("CONVERSATION_NOT_UNIQUE");
  return matches[0];
 }
 function participantName(thread,psid){
  const person=thread.participants?.data?.find(p=>p.id===psid);
  return typeof person?.name==="string"&&person.name.trim()?person.name.trim():null;
 }
 async function readCustomerName({pageId,psid}){
  const signal=AbortSignal.timeout(4000);
  const thread=await findConversation(pageId,psid,signal);
  const name=participantName(thread,psid);
  if(name)return name;
  const details=await request(thread.id,{fields:"participants"},"GET",signal);
  return participantName(details,psid);
 }
 async function readConversationForPlatform({pageId,psid,mid,previousSaleAt=null,onStep=()=>{},requireCustomerName=true},platform,businessId){
  if(!mid)throw Error("INVALID_CONVERSATION_REQUEST");
  onStep("preview_meta_conversations_lookup");
  const thread=await findConversation(pageId,psid,undefined,platform,businessId);
  const customerName=participantName(thread,psid);
  if(requireCustomerName&&!customerName)throw Error("CUSTOMER_NAME_MISSING");
  const boundary=previousSaleAt?Date.parse(previousSaleAt):null;
  if(boundary!==null&&!Number.isFinite(boundary))throw Error("INVALID_SALE_BOUNDARY");
  onStep("preview_meta_messages");
  const path=thread.id+"/messages";
  const params={fields:"id,from,message,created_time",limit:100};
  const messages=await readPages(path,params,{maxPages:10,stop:(rows)=>{
   const ts=messageTimes(rows);
   const anchorIndex=rows.findIndex(x=>x.id===mid&&x.from?.id===businessId);
   if(anchorIndex<0)return false;
   if(boundary!==null)return ts.some(x=>x<boundary);
   const priorIndex=rows.findIndex((x,i)=>ts[i]<ts[anchorIndex]&&x.from?.id===businessId&&classifySaleText(x.message).kind==="candidate");
   return priorIndex>=0&&ts.at(-1)<ts[priorIndex];
  }});
  if(!messages.complete)throw Error("SALE_HISTORY_LIMIT");
  if(!messages.data.some(x=>x.id===mid&&x.from?.id===businessId))throw Error("SALE_MID_NOT_VERIFIED");
  async function* olderMessages(){
   yield* messages.data;
   if(!messages.remainder)return;
   const {seen}=messages.remainder;
   let page=messages.remainder.page;
   let previous=Date.parse(messages.data.at(-1)?.created_time);
   const signal=AbortSignal.timeout(20000);
   for(let i=0;i<10;i++){
    page=await request(path,{...params,after:nextCursor(page,seen)},"GET",signal);
    if(!Array.isArray(page?.data))throw Error("GRAPH_DATA_MISSING");
    previous=messageTimes(page.data,previous).at(-1)??previous;
    yield* page.data;
    if(!page.paging?.next)return;
   }
   throw Error("CONTACT_HISTORY_LIMIT");
  }
  const username=platform==="instagram"?thread.participants.data.find(p=>p.id===psid)?.username:null;
  return {conversationId:thread.id,customerName,messages:messages.data,historyComplete:true,olderMessages,
   ...(platform==="instagram"?{customerUsername:/^[A-Za-z0-9._]{1,30}$/.test(username??"")?username:null}:{})};
 }
 function readConversation(scope){
  return readConversationForPlatform(scope,"messenger",scope.pageId);
 }
 function readInstagramConversation({pageId,instagramBusinessId,igsid,...options}){
  if(typeof instagramBusinessId!=="string"||instagramBusinessId===pageId||
     typeof igsid!=="string"||!/^\d+$/.test(igsid))throw Error("INVALID_CONVERSATION_REQUEST");
  return readConversationForPlatform({...options,pageId,psid:igsid},"instagram",instagramBusinessId);
 }
 async function readLabels(psid){
  const r=await readPages(psid+"/custom_labels",{fields:"id,page_label_name",limit:100},{maxPages:20});
  if(!r.complete)throw Error("LABEL_LIST_INCOMPLETE");
  return r.data;
 }
 async function ensureOrderLabel({pageId,psid,orderCode,oldLabelId=null,onStep=()=>{}}){
  if(!/^\d+$/.test(pageId)||!/^\d+$/.test(psid)||!orderCodePattern.test(orderCode))throw Error("INVALID_LABEL_REQUEST");
  const current=await readLabels(psid),attached=current.filter(x=>x.page_label_name===orderCode);
  if(attached.length>1)throw Error("ATTACHED_LABEL_AMBIGUOUS");
  let id=attached[0]?.id;
  if(!id){
   const list=await readPages(pageId+"/custom_labels",{fields:"id,page_label_name",limit:100},{maxPages:20});
   if(!list.complete)throw Error("PAGE_LABEL_LIST_INCOMPLETE");
   const matching=list.data.filter(x=>x.page_label_name===orderCode);
   if(matching.length>1)throw Error("PAGE_LABEL_AMBIGUOUS");
   id=matching[0]?.id;
   if(!id){
    onStep("label_create");
    const created=await request(pageId+"/custom_labels",{page_label_name:orderCode},"POST");id=created?.id;
   }
   if(typeof id!=="string"||!/^\d+$/.test(id))throw Error("LABEL_ID_MISSING");
   onStep("label_attach");
   const applied=await request(id+"/label",{user:psid},"POST");
   if(applied?.success!==true)throw Error("LABEL_ATTACH_UNCONFIRMED");
  }
  onStep("label_verify");
  let verified=await readLabels(psid);
  if(!verified.some(x=>x.id===id&&x.page_label_name===orderCode))throw Error("NEW_LABEL_NOT_VERIFIED");
  if(oldLabelId&&oldLabelId!==id&&verified.some(x=>x.id===oldLabelId)){
   const old=verified.find(x=>x.id===oldLabelId);
   if(!orderCodePattern.test(old.page_label_name??""))throw Error("OLD_LABEL_NOT_ORDER_CODE");
   const removed=await request(oldLabelId+"/label",{user:psid},"DELETE");
   if(removed?.success!==true)throw Error("OLD_LABEL_REMOVE_UNCONFIRMED");
   verified=await readLabels(psid);
   if(verified.some(x=>x.id===oldLabelId)||!verified.some(x=>x.id===id&&x.page_label_name===orderCode))throw Error("OLD_LABEL_REMOVE_NOT_VERIFIED");
  }
  return {labelId:id,verified:true};
 }
 async function removeTrackedLabel({psid,labelId,name}){
  const labels=await readLabels(psid);
  const attached=labels.find(label=>label.id===labelId);
  if(!attached)return true;
  if(attached.page_label_name!==name||!/^\d+$/.test(labelId))throw Error("LABEL_OWNERSHIP_NOT_VERIFIED");
  await request(labelId+"/label",{user:psid},"DELETE");
  if((await readLabels(psid)).some(label=>label.id===labelId))throw Error("LABEL_REMOVAL_NOT_VERIFIED");
  return true;
 }
 async function removeOrderLabel({psid,labelId,orderCode}){
  if(!orderCodePattern.test(orderCode))throw Error("LABEL_OWNERSHIP_NOT_VERIFIED");
  return removeTrackedLabel({psid,labelId,name:orderCode});
 }
 return {request,readConversation,readInstagramConversation,readCustomerName,readLabels,ensureOrderLabel,removeOrderLabel};
}
