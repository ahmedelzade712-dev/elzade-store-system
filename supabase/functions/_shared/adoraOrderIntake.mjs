/** Adora order intake — code/size/quantity footer, one explicit order total.
 * Pure classification only. No database, carrier, or financial writes.
 * A zero total requires confirmed bank-transfer information at a separate gate.
 */
export function classifySaleText(text) {
  if(typeof text!=="string"||!text.trim())return {kind:"ignore"};
  const value=text.trim().replace(/[٠-٩]/g,c=>String(c.charCodeAt(0)-0x660)).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-0x6f0));
  const codeLike=/(?:^|[\s#])[A-Za-z][0-9]{2,}\s*\/\s*[A-Za-z0-9]+/u;
  if(!codeLike.test(value))return {kind:"ignore"};
  if(value.length>4096)return {kind:"review",reason:"SALE_TEXT_TOO_LONG"};
  const items=[];
  let prefix=value;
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
  const totalLine=/^(?:الإجمالي|الاجمالي|الإجمالى|الاجمالى)\s*[:：]?\s*([0-9]+(?:[.٫][0-9]{1,3})?)\s*(?:دينار(?:\s+ليبي)?|د\.?\s*ل\.?|د)(?=$|[\s،,.!؟])(?:[\s،,.!؟]+(.*))?$/u;
  const lines=prefix.split(/\r?\n/u).map(s=>s.trim()).filter(Boolean);
  const totalLines=lines.filter(l=>/^(?:الإجمالي|الاجمالي|الإجمالى|الاجمالى)/u.test(l));
  const match=totalLines.length===1?totalLine.exec(totalLines[0]):null;
  if(!match)return {kind:"review",reason:"MISSING_OR_AMBIGUOUS_TOTAL",items};
  const suffix=match[2]??"";
  // A delivery note may contain words and punctuation, but no competing amount.
  if(/[^\p{L}\p{M}\s،,.!؟-]/u.test(suffix)||
    /(?:^|\s)(?:الا?جمال[يى]|الإجمال[يى]|دينار|المبلغ|السعر|بدل)(?=$|[\s،,.!؟])/u.test(suffix)||
    lines.some(line=>line!==totalLines[0]&&/[0-9]+(?:[.٫][0-9]+)?\s*(?:دينار|د(?:\.\s*ل)?)(?=$|[\s،,.!؟])/u.test(line))){
    return {kind:"review",reason:"MISSING_OR_AMBIGUOUS_TOTAL",items};
  }
  const total=Number(match[1].replace("٫","."));
  if(!Number.isFinite(total)||total>Number.MAX_SAFE_INTEGER/1000)return {kind:"review",reason:"INVALID_TOTAL",items};
  return {kind:"candidate",items,total,paymentReviewRequired:total===0};
}

export function collectOrderEchoes(payload,pageId,pilotPsid) {
  const candidates=[],issues=[];
  if(!payload || payload.object!=="page" || !Array.isArray(payload.entry))return {candidates,issues};
  for(const entry of payload.entry){
    if(entry?.id!==pageId || !Array.isArray(entry.messaging))continue;
    for(const event of entry.messaging){
      const m=event?.message;
      if(m?.is_echo!==true || event?.sender?.id!==pageId)continue;
      if(pilotPsid!==undefined && event?.recipient?.id!==pilotPsid)continue;
      if(m.attachments != null && (!Array.isArray(m.attachments) || m.attachments.length))continue;
      const parsed=classifySaleText(m.text);
      if(parsed.kind==="ignore")continue;
      const psid=event?.recipient?.id;
      if(typeof m.mid!=="string"||!m.mid||m.mid.length>1024||typeof psid!=="string"||!/^\d{1,128}$/.test(psid)||psid===pageId||!Number.isSafeInteger(event.timestamp)||event.timestamp<=0||event.timestamp>8640000000000000){
        issues.push({reason:"INVALID_SALE_EVENT_IDENTITY"});
        continue;
      }
      candidates.push({pageId,psid,mid:m.mid,sentAt:new Date(event.timestamp).toISOString(),classification:parsed,saleText:m.text.length<=4096?m.text:null});
    }
  }
  return {candidates,issues};
}
