/** Adora order intake: pure classification, no DB writes or Meta calls.
 * Provisional strict #CODE/size footer; bare codes and repeated items require review.
 * Catalog validity, HMAC verification, durable acceptance, and order creation are separate gates.
 */
export function classifySaleText(text) {
  if (typeof text !== "string" || !text.trim()) return {kind:"ignore"};
  const value=text.trim();
  const looksLikeCode=/(?:^|[\s#])[A-Za-z][0-9]{2,}\s*\/\s*[A-Za-z0-9]+/u;
  const markedCode=/#\s*[A-Za-z][0-9]{2,}\b/u;
  if (!looksLikeCode.test(value) && !markedCode.test(value)) return {kind:"ignore"};
  if (value.length>4096) return {kind:"review",reason:"SALE_TEXT_TOO_LONG"};
  // Strict provisional contract: all items belong to one explicit #CODE/size footer.
  const tokens=[];
  let prefix=value;
  const last=/(?:^|\s)#([A-Za-z][0-9]{2,})\/([A-Za-z0-9]+)$/u;
  while(true){
    const m=last.exec(prefix);
    if(!m)break;
    tokens.unshift({code:m[1].toUpperCase(),size:m[2].toUpperCase()});
    prefix=prefix.slice(0,m.index).trimEnd();
  }
  if(!tokens.length || looksLikeCode.test(prefix) || markedCode.test(prefix)) return {kind:"review",reason:"AMBIGUOUS_SALE_FORMAT"};
  if(tokens.length>50) return {kind:"review",reason:"TOO_MANY_ITEMS"};
  const keys=tokens.map(i=>i.code+"/"+i.size);
  if(new Set(keys).size!==keys.length) return {kind:"review",reason:"DUPLICATE_ITEM_QUANTITY_UNCONFIRMED"};
  return {kind:"candidate",items:tokens};
}

export function collectOrderEchoes(payload,pageId) {
  const candidates=[],issues=[];
  if(!payload || payload.object!=="page" || !Array.isArray(payload.entry))return {candidates,issues};
  for(const entry of payload.entry){
    if(entry?.id!==pageId || !Array.isArray(entry.messaging))continue;
    for(const event of entry.messaging){
      const m=event?.message;
      if(m?.is_echo!==true || event?.sender?.id!==pageId)continue;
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
