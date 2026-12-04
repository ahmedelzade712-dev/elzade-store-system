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
 async function readPages(path,params,{maxPages=10,stop,signal}={}){
  let after=null;const seen=new Set(),out=[];
  for(let i=0;i<maxPages;i++){
   const r=await request(path,{...params,after},"GET",signal);
   if(!Array.isArray(r?.data))throw Error("GRAPH_DATA_MISSING");
   out.push(...r.data);
   if(stop?.(out)||!r.paging?.next)return {data:out,complete:true};
   const next=r.paging?.cursors?.after;
   if(typeof next!=="string"||!next||seen.has(next))throw Error("GRAPH_PAGINATION_INVALID");
   seen.add(next);after=next;
  }
  return {data:out,complete:false};
 }
 async function findConversation(pageId,psid,signal){
  if(!/^\d+$/.test(pageId)||!/^\d+$/.test(psid)||pageId===psid)throw Error("INVALID_CONVERSATION_REQUEST");
  const r=await readPages(pageId+"/conversations",{platform:"messenger",user_id:psid,fields:"id,participants",limit:25},{maxPages:3,signal});
  if(!r.complete)throw Error("CONVERSATION_LOOKUP_INCOMPLETE");
  const matches=r.data.filter(x=>Array.isArray(x?.participants?.data)&&x.participants.data.some(p=>p.id===psid)&&x.participants.data.some(p=>p.id===pageId));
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
 async function readConversation({pageId,psid,mid,previousSaleAt=null,onStep=()=>{},requireCustomerName=true}){
  if(!mid)throw Error("INVALID_CONVERSATION_REQUEST");
  onStep("preview_meta_conversations_lookup");
  const thread=await findConversation(pageId,psid);
  const customerName=participantName(thread,psid);
  if(requireCustomerName&&!customerName)throw Error("CUSTOMER_NAME_MISSING");
  const boundary=previousSaleAt?Date.parse(previousSaleAt):null;
  if(boundary!==null&&!Number.isFinite(boundary))throw Error("INVALID_SALE_BOUNDARY");
  onStep("preview_meta_messages");
  const messages=await readPages(thread.id+"/messages",{fields:"id,from,message,created_time",limit:100},{maxPages:10,stop:(rows)=>{
   const ts=rows.map(x=>Date.parse(x.created_time));
   if(ts.some(x=>!Number.isFinite(x))||ts.some((x,i)=>i>0&&x>ts[i-1]))throw Error("MESSAGE_ORDER_NOT_VERIFIED");
   const anchorIndex=rows.findIndex(x=>x.id===mid&&x.from?.id===pageId);
   if(anchorIndex<0)return false;
   if(boundary!==null)return ts.some(x=>x<boundary);
   const priorIndex=rows.findIndex((x,i)=>ts[i]<ts[anchorIndex]&&x.from?.id===pageId&&classifySaleText(x.message).kind==="candidate");
   return priorIndex>=0&&ts.at(-1)<ts[priorIndex];
  }});
  if(!messages.complete)throw Error("SALE_HISTORY_LIMIT");
  if(!messages.data.some(x=>x.id===mid&&x.from?.id===pageId))throw Error("SALE_MID_NOT_VERIFIED");
  return {conversationId:thread.id,customerName,messages:messages.data,historyComplete:true};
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
  const makeOrder=verified.filter(x=>x.page_label_name==="make order");
  const makeOrderLabelId=makeOrder.length===1&&/^\d+$/.test(makeOrder[0].id)?makeOrder[0].id:null;
  return {labelId:id,verified:true,makeOrderPresent:makeOrder.length>0,makeOrderLabelId};
 }
 async function removeTrackedLabel({psid,labelId,name,beforeRemove}){
  const labels=await readLabels(psid);
  const attached=labels.find(label=>label.id===labelId);
  if(!attached)return true;
  if(attached.page_label_name!==name||!/^\d+$/.test(labelId))throw Error("LABEL_OWNERSHIP_NOT_VERIFIED");
  if(beforeRemove&&!await beforeRemove())return false;
  await request(labelId+"/label",{user:psid},"DELETE");
  if((await readLabels(psid)).some(label=>label.id===labelId))throw Error("LABEL_REMOVAL_NOT_VERIFIED");
  return true;
 }
 async function removeOrderLabel({psid,labelId,orderCode}){
  if(!orderCodePattern.test(orderCode))throw Error("LABEL_OWNERSHIP_NOT_VERIFIED");
  return removeTrackedLabel({psid,labelId,name:orderCode});
 }
 async function removeMakeOrderLabel({psid,labelId,beforeRemove}){
  return removeTrackedLabel({psid,labelId,name:"make order",beforeRemove});
 }
 return {request,readConversation,readCustomerName,readLabels,ensureOrderLabel,removeOrderLabel,removeMakeOrderLabel};
}
