const recordLimit = 20;
const isId = value => typeof value === "string" && /^\d{1,128}$/.test(value);

function flag(message, key) {
  const present = message != null && Object.hasOwn(message, key);
  return { present, value: present && typeof message[key] === "boolean" ? message[key] : null };
}

export function summarizeInstagramWebhook(payload, businessId) {
  if (payload?.object !== "instagram" || !isId(businessId)) return null;
  const records = [];
  let truncated = false;
  function add(entry, event, envelope, field) {
    if (records.length === recordLimit) {
      truncated = true;
      return false;
    }
    const accountMatch = entry?.id === businessId;
    const sender = event?.sender?.id;
    const recipient = event?.recipient?.id;
    const message = event?.message;
    const hasMid = typeof message?.mid === "string" && message.mid.length > 0;
    const hasId = typeof message?.id === "string" && message.id.length > 0;
    let direction = "unknown";
    if (accountMatch && isId(sender) && isId(recipient) && sender !== recipient) {
      if (sender === businessId) direction = "outgoing";
      if (recipient === businessId) direction = "incoming";
    }
    records.push({
      envelope, field, accountMatch, direction,
      isEcho: flag(message, "is_echo"),
      isSelf: flag(message, "is_self"),
      isSelfReply: flag(message, "is_self_reply"),
      hasMessageId: hasMid || hasId,
      shape: {
        sender: isId(sender), recipient: isId(recipient),
        timestamp: Number.isSafeInteger(event?.timestamp), message: message != null,
        mid: hasMid, id: hasId,
        text: typeof message?.text === "string", attachments: Array.isArray(message?.attachments),
      },
    });
    return true;
  }

  const entries = Array.isArray(payload.entry) ? payload.entry : [];
  entriesLoop: for (const entry of entries) {
    const messaging = Array.isArray(entry?.messaging) ? entry.messaging : [];
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const event of messaging) {
      if (!add(entry, event, "entry.messaging", event?.message ? "messages_inferred" : "unknown")) break entriesLoop;
    }
    for (const change of changes) {
      if (!add(entry, change?.value, "entry.changes", change?.field === "messages" ? "messages" : "other")) break entriesLoop;
    }
    if (!messaging.length && !changes.length && !add(entry, null, "unrecognized", "unknown")) break;
  }
  return { object: "instagram", entryArray: Array.isArray(payload.entry), records, truncated };
}
