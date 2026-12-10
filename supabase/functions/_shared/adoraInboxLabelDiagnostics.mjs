const isId = value => typeof value === "string" && /^\d{1,128}$/.test(value);
const limit = 20;

export function inboxLabelTestWindowOpen(start, end, now = Date.now()) {
  const from = Date.parse(start), until = Date.parse(end);
  return until > from && until - from <= 20 * 60_000 && now >= from && now < until;
}

export function summarizeInboxLabels(payload, { pageId, instagramBusinessId, igsid, messengerPsid, labelId, captureExactLabel = false }) {
  const object = payload?.object;
  const accountId = object === "page" ? pageId : object === "instagram" ? instagramBusinessId : null;
  if (!isId(accountId) || !isId(labelId) || !isId(igsid) || !isId(messengerPsid) || !Array.isArray(payload.entry)) return null;

  const records = [];
  let truncated = false;
  function add(envelope, value, event = null, entryTime = null) {
    // Match the exact label ID. A name match alone could capture a different label.
    const ids = [value?.label?.id, value?.label_id].filter(id => id != null);
    if (ids.some(id => isId(id) && id !== labelId)) return;
    if (captureExactLabel && (!ids.length || ids.some(id => id !== labelId))) return;
    if (records.length === limit) {
      truncated = true;
      return;
    }
    const shape = {
      valueObject: value != null && typeof value === "object" && !Array.isArray(value),
      valueArray: Array.isArray(value),
      labelObject: value?.label != null && typeof value.label === "object" && !Array.isArray(value.label),
      labelIdField: value?.label_id != null,
      userObject: value?.user != null && typeof value.user === "object" && !Array.isArray(value.user),
      contactObject: value?.contact != null && typeof value.contact === "object" && !Array.isArray(value.contact),
      actionField: value != null && Object.hasOwn(value, "action"),
      verbField: value != null && Object.hasOwn(value, "verb"),
    };
    if (!ids.length || ids.some(id => id !== labelId)) {
      records.push({ envelope, status: "unrecognized", shape });
      return;
    }
    const compare = id => !isId(id) ? null : {
      matchesInstagramCustomer: id === igsid,
      matchesMessengerControl: id === messengerPsid,
    };
    const action = value.action ?? value.verb;
    const testIdentity = {};
    if (captureExactLabel) {
      for (const [key, id] of Object.entries({
        user: value.user?.id, userId: value.user_id, contact: value.contact?.id, contactId: value.contact_id,
        conversation: value.conversation?.id, conversationId: value.conversation_id,
        threadId: value.thread_id, instagramScopedId: value.igsid ?? value.ig_scoped_id,
        sender: event?.sender?.id, recipient: event?.recipient?.id,
      })) {
        if (typeof id === "string" && /^(?:\d{1,128}|t_[A-Za-z0-9_-]{1,128})$/.test(id) &&
          ![pageId, instagramBusinessId, messengerPsid, labelId].includes(id)) {
          testIdentity[key] = { id, matchesIGSID: id === igsid };
        }
      }
    }
    records.push({
      envelope,
      status: "matched",
      action: ["add", "added", "remove", "removed"].includes(action) ? action : "unknown",
      shape,
      ...(captureExactLabel ? {
        testIdentity,
        eventTime: [value.timestamp, value.time, event?.timestamp, entryTime]
          .find(time => Number.isSafeInteger(time) && time > 0) ?? null,
      } : {}),
      identifiers: {
        user: compare(value.user?.id),
        userId: compare(value.user_id),
        contact: compare(value.contact?.id),
        contactId: compare(value.contact_id),
        conversationIdPresent: isId(value.conversation_id) || typeof value.conversation?.id === "string",
        sender: compare(event?.sender?.id),
        recipient: compare(event?.recipient?.id),
      },
    });
  }

  for (const entry of payload.entry) {
    if (entry?.id !== accountId) continue;
    if (Object.hasOwn(entry, "inbox_labels")) add("entry.inbox_labels", entry.inbox_labels, null, entry.time);
    for (const change of Array.isArray(entry.changes) ? entry.changes : []) {
      if (change?.field === "inbox_labels") add("entry.changes", change.value, null, entry.time);
      if (truncated) break;
    }
    if (truncated) break;
    for (const event of Array.isArray(entry.messaging) ? entry.messaging : []) {
      if (event != null && Object.hasOwn(event, "inbox_labels")) add("entry.messaging.inbox_labels", event.inbox_labels, event, entry.time);
      else if (event?.field === "inbox_labels") add("entry.messaging.field", event.value, event, entry.time);
      if (truncated) break;
    }
    if (truncated) break;
  }
  return records.length ? { object, records, truncated } : null;
}
