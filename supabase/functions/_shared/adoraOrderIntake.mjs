/** Adora order intake — code/size/quantity footer, one explicit order total.
 * Pure classification only. No database, carrier, or financial writes.
 * A zero total requires confirmed bank-transfer information at a separate gate.
 */
const totalKeyword = /(?<![\p{L}\p{M}])الاجمالي(?![\p{L}\p{M}])/u;

function normalizeTotalKeywords(text) {
  return text.replace(/[\p{L}\p{M}]+/gu, word => {
    const normalized = word.normalize("NFKD").replace(/[\p{M}ـ]/gu, "").replace(/ٱ/g, "ا").replace(/ى/g, "ي");
    return normalized === "الاجمالي" ? normalized : word;
  });
}

export function classifySaleText(text,{includeAddressContext=false}={}) {
  if(typeof text!=="string"||!text.trim())return {kind:"ignore"};
  if(text.trim()==="تم الغي الطلب")return {kind:"cancel"};
  const value=text.trim().replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660)).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0));
  const codeLike=/(?:^|[\s#])[A-Za-z][0-9]{2,}\s*\/\s*[A-Za-z0-9]+/u;
  if(!codeLike.test(value))return {kind:"ignore"};
  if(value.length>4096)return {kind:"review",reason:"SALE_TEXT_TOO_LONG"};
  const items=[];
  let prefix=value;
  let addressText="";
  const rows=value.split(/\r?\n/u);
  const lastProductRow=rows.findLastIndex(line=>codeLike.test(line));
  if(lastProductRow>=0){
    const inline=/^(.*?[A-Za-z0-9])\s+([\p{Script=Arabic}\p{N}\s()،.-]*\p{Script=Arabic}[\p{Script=Arabic}\p{N}\s()،.-]*)$/u.exec(rows[lastProductRow]);
    const tail=[inline?.[2],...rows.slice(lastProductRow+1)].filter(Boolean).join("\n").trim();
    if(totalKeyword.test(normalizeTotalKeywords(tail)))return {kind:"review",reason:"MISSING_OR_AMBIGUOUS_TOTAL"};
    if(/^[\p{Script=Arabic}\p{N}\s()،.-]+$/u.test(tail)&&/\p{Script=Arabic}/u.test(tail)&&
      !/\d\s*(?:دينار|د(?:\.\s*ل)?)(?!\p{L})/u.test(tail)){
      addressText=tail;
      prefix=[...rows.slice(0,lastProductRow),inline?.[1]??rows[lastProductRow]].join("\n").trimEnd();
    }
  }
  let selection=false;
  const productRows=prefix.split(/\r?\n/u);
  for(let index=productRows.length-1;index>=0;index--){
    const row=productRows[index].trim();
    if(!row)continue;
    if(!codeLike.test(row))break;
    if(!/\s+or\s+/iu.test(row))continue;
    const options=row.split(/\s+or\s+/iu);
    const first=/^([A-Za-z][0-9]{2,})\s*\/\s*[A-Za-z0-9]+(?:\s*\/\s*[^\s/]+)?$/u.exec(options[0]);
    if(!first)return {kind:"review",reason:"AMBIGUOUS_SALE_FORMAT"};
    productRows[index]=options.map(option=>/^[A-Za-z0-9]+(?:\s*\/\s*\d+)?$/u.test(option)?first[1]+"/"+option:option).join(" ");
    selection=true;
  }
  prefix=productRows.join("\n");
  const last=/(?:^|\s)([A-Za-z][0-9]{2,})\s*\/\s*([A-Za-z0-9]+)(?:\s*\/\s*([^\s/]+))?$/u;
  while(true){
    const m=last.exec(prefix);
    if(!m)break;
    const quantity=m[3]===undefined?1:Number(m[3]);
    if((m[3]!==undefined&&!/^\d+$/.test(m[3]))||!Number.isSafeInteger(quantity)||quantity<1||quantity>2147483647)return {kind:"review",reason:"INVALID_QUANTITY"};
    items.unshift({code:m[1].toUpperCase(),size:m[2].toUpperCase(),quantity});
    prefix=prefix.slice(0,m.index).trimEnd();
  }
  if(!items.length||codeLike.test(prefix))return {kind:"review",reason:"AMBIGUOUS_SALE_FORMAT"};
  if(items.length>50)return {kind:"review",reason:"TOO_MANY_ITEMS"};
  if(new Set(items.map(i=>i.code+"/"+i.size)).size!==items.length)return {kind:"review",reason:"DUPLICATE_ITEM_USE_QUANTITY"};
  if(!Number.isSafeInteger(items.reduce((s,i)=>s+i.quantity,0))||items.reduce((s,i)=>s+i.quantity,0)>2147483647)return {kind:"review",reason:"INVALID_TOTAL_QUANTITY"};
  // Require one explicit total; never infer a bank credit or a discounted unit price.
  const totalLine=/^الاجمالي\s*[:：]?\s*([0-9]+(?:[.٫][0-9]{1,3})?)\s*(?:دينار(?:\s+ليبي)?|د\.?\s*ل\.?|د)(?=$|[\s،,.!؟])(?:[\s،,.!؟]+(.*))?$/u;
  const lines=prefix.split(/\r?\n/u).map(s=>s.trim()).filter(Boolean);
  const normalizedLines=lines.map(normalizeTotalKeywords);
  const totalIndexes=normalizedLines.flatMap((line,index)=>totalKeyword.test(line)?[index]:[]);
  const totalIndex=totalIndexes.length===1?totalIndexes[0]:-1;
  const match=totalIndex>=0?totalLine.exec(normalizedLines[totalIndex]):null;
  if(!match)return {kind:"review",reason:"MISSING_OR_AMBIGUOUS_TOTAL",items};
  const suffix=match[2]??"";
  // A delivery note may contain words and punctuation, but no competing amount.
  if(/[^\p{L}\p{M}\s،,.!؟-]/u.test(suffix)||
    totalKeyword.test(suffix)||
    /(?:^|\s)(?:الجمال[يى]|دينار|المبلغ|السعر|بدل)(?=$|[\s،,.!؟])/u.test(suffix)||
    lines.some((line,index)=>index!==totalIndex&&/[0-9]+(?:[.٫][0-9]+)?\s*(?:دينار|د(?:\.\s*ل)?)(?=$|[\s،,.!؟])/u.test(line))){
    return {kind:"review",reason:"MISSING_OR_AMBIGUOUS_TOTAL",items};
  }
  const total=Number(match[1].replace("٫","."));
  if(!Number.isFinite(total)||total>Number.MAX_SAFE_INTEGER/1000)return {kind:"review",reason:"INVALID_TOTAL",items};
  if(includeAddressContext)addressText=[...lines.filter((_,index)=>index!==totalIndex),suffix,addressText].filter(Boolean).join("\n");
  return {kind:"candidate",items,total,paymentReviewRequired:total===0,...(selection?{selection:true}:{}),...(addressText?{addressText}:{})};
}

export function collectOrderEchoes(payload,pageId,pilotPsid) {
  return collectPlatformEchoes(payload,"page",pageId,pilotPsid);
}

export function classifyAdoraEcho(text, options) {
  if(typeof text!=="string")return {kind:"ignore"};
  const command=/^تعديل[ \t]*\r?\n([\s\S]*)$/u.exec(text.trim());
  if(!command)return classifySaleText(text,options);
  const body=command[1].trim();
  if(!body||body.length>4096)return {kind:"review",reason:"INVALID_MODIFICATION_COMMAND"};
  const phones=body.replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660))
    .replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0))
    .split(/[,،\r\n]+/u).map(value=>value.replace(/[\s-]+/g,""));
  if(phones.length<=2&&phones.every(phone=>/^09\d{8}$/.test(phone))&&new Set(phones).size===phones.length){
    const [phone,phone2]=phones;
    return {kind:"modify",target:"phone",...(options?.includeAddressContext?{phone,...(phone2?{phone2}:{})}:{})};
  }
  if(/(?:^|[\s#])[A-Za-z][0-9]{2,}\s*\//u.test(body)){
    const explicit=totalKeyword.test(normalizeTotalKeywords(body));
    const sale=classifySaleText(explicit?body:"الاجمالي 0 دينار\n"+body,{includeAddressContext:true});
    if(sale.kind!=="candidate"||sale.selection||sale.addressText)return {kind:"review",reason:"INVALID_MODIFICATION_PRODUCTS"};
    return {kind:"modify",target:"products",items:sale.items,...(explicit?{total:sale.total}:{})};
  }
  const lines=body.split(/\r?\n/u);
  const totalLines=lines.filter(line=>totalKeyword.test(normalizeTotalKeywords(line)));
  if(totalLines.length>1)return {kind:"review",reason:"INVALID_MODIFICATION_COMMAND"};
  const amount=totalLines.length?classifySaleText(totalLines[0]+"\nA00/M"):null;
  const address=lines.filter(line=>line!==totalLines[0]).join("\n").trim();
  if((amount&&amount.kind!=="candidate")||!/^[\p{L}\p{M}\p{N}\s()،,.:\-]+$/u.test(address)||
    !/\p{Script=Arabic}/u.test(address))return {kind:"review",reason:"INVALID_MODIFICATION_COMMAND"};
  return {kind:"modify",target:"address",...(amount?{total:amount.total}:{}),...(options?.includeAddressContext?{addressText:address}:{})};
}

export function collectInstagramOrderEchoes(payload,businessId,pilotIgsid) {
  if(typeof businessId!=="string"||!/^\d+$/.test(businessId)||
     (pilotIgsid!==undefined&&(typeof pilotIgsid!=="string"||!/^\d+$/.test(pilotIgsid)||businessId===pilotIgsid)))return {candidates:[],issues:[]};
  const {candidates,issues}=collectPlatformEchoes(payload,"instagram",businessId,pilotIgsid);
  return {issues,candidates:candidates.map(({pageId,psid,...event})=>({
    ...event,platform:"instagram",businessId:pageId,igsid:psid,
  }))};
}

function collectPlatformEchoes(payload,object,pageId,pilotPsid) {
  const candidates=[],issues=[];
  if(!payload || payload.object!==object || !Array.isArray(payload.entry))return {candidates,issues};
  for(const entry of payload.entry){
    if(entry?.id!==pageId || !Array.isArray(entry.messaging))continue;
    for(const event of entry.messaging){
      const m=event?.message;
      if(m?.is_echo!==true || event?.sender?.id!==pageId)continue;
      if(pilotPsid!==undefined && event?.recipient?.id!==pilotPsid)continue;
      if(m.attachments != null && (!Array.isArray(m.attachments) || m.attachments.length))continue;
      const parsed=classifyAdoraEcho(m.text);
      if(parsed.kind==="ignore")continue;
      const psid=event?.recipient?.id;
      if(typeof m.mid!=="string"||!m.mid||m.mid.length>1024||typeof psid!=="string"||!/^\d{1,128}$/.test(psid)||psid===pageId||!Number.isSafeInteger(event.timestamp)||event.timestamp<=0||event.timestamp>8640000000000000){
        issues.push({reason:"INVALID_SALE_EVENT_IDENTITY"});
        continue;
      }
      const {addressText,...classification}=parsed;
      candidates.push({pageId,psid,mid:m.mid,sentAt:new Date(event.timestamp).toISOString(),classification,saleText:m.text.length<=4096?m.text:null});
    }
  }
  return {candidates,issues};
}
