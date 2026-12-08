const localTime = new Intl.DateTimeFormat("ar-LY", {
  timeZone: "Africa/Tripoli", dateStyle: "medium", timeStyle: "medium",
});

const reasons = {
  MISSING_CITY: "تعذّر تحديد المدينة من رسائل البيع.",
  AMBIGUOUS_CITY: "العنوان يشير إلى أكثر من مدينة.",
  MISSING_AREA: "تعذّر تحديد المنطقة في المدينة المطابقة.",
  AMBIGUOUS_AREA: "العنوان يشير إلى أكثر من منطقة.",
  AREA_NOT_ELIGIBLE: "المنطقة المطابقة غير متاحة للتوصيل.",
  LOCATION_DICTIONARY_ERP_MISMATCH: "تعذّرت مطابقة العنوان مع سجل ERP المعتمد.",
  MISSING_PHONE: "تعذّر استخراج رقم الهاتف.",
  AMBIGUOUS_PHONE: "تعذّر تحديد رقمي الاتصال من الرسائل.",
  PRODUCT_CODE_NOT_UNIQUE_OR_FOUND: "كود المنتج غير موجود أو غير فريد.",
  PRODUCT_NOT_ACTIVE: "المنتج غير متاح.",
  VARIANT_NOT_UNIQUE_OR_FOUND: "المقاس غير موجود أو غير فريد لهذا المنتج.",
  INSUFFICIENT_STOCK: "المخزون لا يكفي للكمية المطلوبة.",
  EXISTING_NEW_ORDER: "يوجد بالفعل طلب مفتوح بحالة جديدة لهذا الهاتف.",
  MAYAR_PILOT_NOT_ENABLED: "إرسال الطلب إلى المعيار معطّل في التشغيل التجريبي.",
  MAYAR_RECONCILIATION_REQUIRED: "نتيجة إرسال المعيار تحتاج إلى تحقق قبل إعادة المحاولة.",
  LABEL_ID_MISSING: "لم يعطِ Meta معرّفًا مؤكدًا للتسمية الجديدة.",
  LABEL_ATTACH_UNCONFIRMED: "لم يؤكّد Meta إضافة التسمية إلى المحادثة.",
  NEW_LABEL_NOT_VERIFIED: "لم تظهر التسمية عند التحقق من المحادثة.",
  RECORDED_LABEL_NOT_ATTACHED: "التسمية المسجلة غير موجودة على المحادثة عند التحقق.",
};

const stages = {
  preview_contact: "تعذّر استخراج بيانات العنوان أو الهاتف.",
  preview_erp_product_code: "تعذّر التحقق من كود المنتج في ERP.",
  preview_erp_product: "تعذّر قراءة بيانات المنتج من ERP.",
  preview_erp_variant: "تعذّر التحقق من المقاس أو المخزون.",
  order: "تعذّر إتمام إنشاء الطلب في ERP.",
  order_read: "تعذّر التحقق من الطلب في ERP.",
  shipment: "تعذّر إتمام إرسال الطلب إلى المعيار.",
  shipment_persistence: "تعذّر حفظ كود الشحنة في ERP.",
  shipment_accounting: "تعذّر تسجيل قيد شحن المعيار.",
  shipment_confirmation: "تعذّر حفظ تأكيد الشحنة في سجل Adora.",
  cancel_order: "تعذّر إتمام إلغاء الطلب.",
  label_create: "تعذّر إنشاء التسمية في Meta.",
  label_attach: "تعذّر إضافة التسمية إلى المحادثة.",
  label_verify: "تعذّر التحقق من التسمية في Meta.",
  label: "تعذّر إنشاء التسمية أو ربطها أو التحقق منها في Meta.",
  old_label: "تعذّر إزالة التسمية القديمة.",
  label_cleanup: "تعذّر تنظيف التسميات بعد انتهاء مهلة 20 يومًا.",
};

export function formatAdoraTelegramAlert({ reason, stage, sentAt, classification, orderCreated, orderCode, customerName, platform }) {
  const knownReason = Object.hasOwn(reasons, reason);
  const explanation = knownReason ? reasons[reason] : Object.hasOwn(stages, stage) ? stages[stage] : "حدث خطأ أثناء معالجة طلب Adora.";
  const lines = ["تنبيه Adora", explanation];
  if (platform === "instagram" || platform === "messenger") {
    lines.push(`المنصة: ${platform === "instagram" ? "Instagram" : "Messenger"}`);
    if (/^[a-z][a-z0-9_]{0,99}$/.test(stage ?? "")) lines.push(`المرحلة: ${stage}`);
  }
  const displayName = typeof customerName === "string" ? customerName.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 200) : "";
  lines.push(`اسم الزبونة: ${displayName || "غير متاح"}`);
  if (/^[A-Z][A-Z0-9_]{0,199}$/.test(reason ?? "")) lines.push(`رمز المشكلة: ${reason}`);

  const time = Date.parse(sentAt ?? "");
  if (Number.isFinite(time)) lines.push(`وقت الطلب بتوقيت ليبيا: ${localTime.format(time)}`);
  if (orderCreated === true) {
    lines.push("الطلب أُنشئ في ERP بالفعل. لا تُدخله مرة أخرى.");
    if (/^[A-Z][0-9]{1,16}$/.test(orderCode ?? "")) lines.push(`رقم الطلب: ${orderCode}`);
  } else if (orderCreated === false) {
    lines.push("لم يُنشأ طلب لهذا الحدث في ERP.");
  } else {
    lines.push("حالة إنشاء الطلب غير مؤكدة. تحقّق من ERP قبل إدخاله مرة أخرى.");
  }

  if (Number.isFinite(classification?.total) && classification.total >= 0) {
    lines.push(`الإجمالي: ${classification.total} دينار`);
  }
  if (Array.isArray(classification?.items)) {
    for (const item of classification.items.slice(0, 50)) {
      if (!/^[A-Z][0-9]{2,16}$/.test(item?.code ?? "") || !/^[A-Z0-9]{1,16}$/.test(item?.size ?? "") ||
          !Number.isSafeInteger(item.quantity) || item.quantity < 1) continue;
      lines.push(`المنتج ${item.code} | المقاس ${item.size} | الكمية ${item.quantity}`);
    }
  }
  return lines.join("\n").slice(0, 4096);
}

export async function sendAdoraTelegramMessage({ token, chatId, message, fetchImpl = fetch }) {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token ?? "") || !/^(?:-?\d+|@[A-Za-z0-9_]+)$/.test(chatId ?? "") ||
      typeof message !== "string" || message.length === 0 || message.length > 4096) {
    return { state: "rejected", code: "TELEGRAM_CONFIGURATION_INVALID" };
  }
  let response;
  try {
    response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: message }),
      redirect: "error", signal: AbortSignal.timeout(8000),
    });
  } catch {
    // The request may have reached Telegram. A blind replay could send a duplicate.
    return { state: "unknown", code: "TELEGRAM_DELIVERY_UNKNOWN" };
  }
  let payload;
  try { payload = await response.json(); } catch { /* HTTP status is still usable. */ }
  if (response.ok && payload?.ok === true && Number.isSafeInteger(payload.result?.message_id)) {
    return { state: "sent", messageId: payload.result.message_id };
  }
  if (response.status === 429 || (payload?.ok === false && payload.error_code === 429)) {
    return { state: "rejected", code: "TELEGRAM_RATE_LIMIT" };
  }
  if (payload?.ok === false && response.status >= 500) {
    return { state: "rejected", code: "TELEGRAM_TEMPORARY_REJECTION" };
  }
  if (response.status >= 400 && response.status < 500) {
    return { state: "rejected", code: "TELEGRAM_REQUEST_REJECTED" };
  }
  return { state: "unknown", code: "TELEGRAM_DELIVERY_UNKNOWN" };
}

export function formatInstagramOrderSuccess({ username, code, createdAt }) {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Tripoli", numberingSystem: "latn", day: "2-digit", month: "2-digit",
    year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(createdAt));
  const parts = Object.fromEntries(time.map(part => [part.type, part.value]));
  const handle = typeof username === "string" && /^[A-Za-z0-9._]{1,30}$/.test(username) ? "@" + username : "غير متاح";
  return `✅ تم إنشاء طلب Instagram\n\n👤 الحساب: ${handle}\n\n📦 الكود: ${code}\n\n🕐 التوقيت: ${parts.day}/${parts.month}/${parts.year} - ${parts.hour}:${parts.minute}`;
}

export async function notifyAdoraFailure({ db, pageId, psid, mid, stage, reason, token, chatId, fetchImpl = fetch, readCustomerName = null, platform }) {
  const { data, error } = await db.rpc("adora_claim_telegram_alert_once", {
    p_page: pageId, p_psid: psid, p_mid: mid, p_stage: stage, p_reason: reason,
  });
  if (error) throw Error("ADORA_TELEGRAM_CLAIM_FAILED");
  const alert = data?.[0];
  if (!alert) return false;
  let customerName;
  try {
    if (readCustomerName) customerName = await readCustomerName({ pageId, psid });
  } catch {
    // A name lookup must never prevent the alert.
  }

  const result = await sendAdoraTelegramMessage({
    token, chatId, fetchImpl,
    message: formatAdoraTelegramAlert({
      stage: alert.stage, reason: alert.reason, sentAt: alert.event_sent_at,
      classification: alert.classification, orderCreated: alert.order_created, orderCode: alert.order_code, customerName, platform,
    }),
  });
  const now = Date.now();
  const update = { status: result.state, claim_token: null, last_error: result.code ?? null };
  if (result.state === "sent") {
    update.sent_at = new Date(now).toISOString();
    update.telegram_message_id = result.messageId;
  }
  // A stale worker must not update a newer claim.
  const saved = await db.from("adora_telegram_outbox").update(update)
    .eq("id", alert.id).eq("page_id", pageId).eq("psid", psid)
    .eq("status", "sending").eq("claim_token", alert.claim_token);
  if (saved.error) throw Error("ADORA_TELEGRAM_UPDATE_FAILED");
  return true;
}
