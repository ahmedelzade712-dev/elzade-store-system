import {test} from "node:test";
import assert from "node:assert/strict";
import {classifySaleText,collectOrderEchoes} from "../supabase/functions/_shared/adoraOrderIntake.mjs";
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const page="123",psid="456",event={"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_sale","text":"#D01/xl\n#D02/m"}};
const envelope={"object":"page","entry":[{"id":"123","messaging":[{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_normal","text":"وعليكم السلام"}},{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_img","attachments":[{"type":"image"}]}},{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_sale","text":"#D01/xl\n#D02/m"}},{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":false,"mid":"m_sale","text":"#D01/xl\n#D02/m"}},{"sender":{"id":"456"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_sale","text":"#D01/xl\n#D02/m"}}]},{"id":"999","messaging":[{"sender":{"id":"123"},"recipient":{"id":"456"},"timestamp":1795955400000,"message":{"is_echo":true,"mid":"m_sale","text":"#D01/xl\n#D02/m"}}]}]};
const cases=[
  ["ordinary greeting",()=>classifySaleText("وعليكم السلام").kind==="ignore"],
  ["image without text",()=>classifySaleText(undefined).kind==="ignore"],
  ["single sale",()=>eq(classifySaleText("الإجمالي 240\n#D01/xl"),{kind:"candidate",items:[{code:"D01",size:"XL"}]})],
  ["two products one sale",()=>eq(classifySaleText("الإجمالي 465\n#D01/xl\n#D02/m").items,[{code:"D01",size:"XL"},{code:"D02",size:"M"}])],
  ["inline footer",()=>classifySaleText("الإجمالي 240 #D01/xl").kind==="candidate"],
  ["unmarked code held for review",()=>classifySaleText("D01/xl").kind==="review"],
  ["mixed marker held for review",()=>classifySaleText("#D01/xl\nD02/m").kind==="review"],
  ["code outside footer held",()=>classifySaleText("#D01/xl\nهل تريدين؟").kind==="review"],
  ["duplicate item held",()=>classifySaleText("#D01/xl\n#D01/xl").kind==="review"],
  ["unrecognized size goes to catalog validation",()=>classifySaleText("#D01/xx").kind==="candidate"],
  ["malformed marker held",()=>classifySaleText("#D01").kind==="review"],
  ["large text held",()=>classifySaleText("a".repeat(4100)+" #D01/xl").kind==="review"],
  ["mixed webhook only one relevant sale",()=>{const r=collectOrderEchoes(envelope,page);return r.candidates.length===1&&r.issues.length===0&&r.candidates[0].mid==="m_sale"&&r.candidates[0].classification.items.length===2}],
  ["invalid MID rejected",()=>collectOrderEchoes({object:"page",entry:[{id:page,messaging:[{...event,message:{...event.message,mid:""}}]}]},page).issues.length===1],
  ["same MID replay stays same identity",()=>collectOrderEchoes(envelope,page).candidates[0].mid===collectOrderEchoes({...envelope,extra:true},page).candidates[0].mid]
];
for(const [name,fn] of cases)test(name,()=>assert.equal(fn(),true));
