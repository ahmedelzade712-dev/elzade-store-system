import { prepareSalePreview } from "./adoraOrderPreview.mjs";
import { classifySaleText } from "./adoraOrderIntake.mjs";

const INBOX = "adora_order_echo_inbox";

async function read(query, failure) {
  const { data, error } = await query;
  if (error) throw Error(failure + (error.code ? "_" + error.code : ""));
  return data;
}

function failureReason(error) {
  if (/^[A-Z][A-Z0-9_]{0,199}$/.test(error?.message ?? "")) return error.message;
  const type = { TypeError: "TYPE", ReferenceError: "REFERENCE", RangeError: "RANGE",
    TimeoutError: "TIMEOUT", AbortError: "ABORT", SyntaxError: "SYNTAX" }[error?.name] ?? "OTHER";
  const point = typeof error?.stack === "string"
    ? error.stack.split("\n").slice(1).join("\n").match(/adoraOrder(Graph|Preview|Worker|Contact|Pricing)\.mjs:(\d+):\d+/)
    : null;
  return point ? `UNEXPECTED_${type}_${point[1].toUpperCase()}_${point[2]}` : `UNEXPECTED_${type}`;
}

function pilotRows(query, event) {
  return query.eq("page_id", event.page_id).eq("psid", event.psid);
}

function currentEvent(query, event) {
  return pilotRows(query, event).eq("mid", event.mid).eq("claim_token", event.claim_token);
}

async function notifyFailure(notify, mid, stage, reason) {
  try { await notify({ mid, stage, reason }); }
  catch { console.error("ADORA_TELEGRAM_RECORD_FAILED"); }
}

async function reserveRemoval(db, scope, mid) {
  return read(db.rpc("adora_reserve_label_removal", {
    p_page: scope.page_id, p_psid: scope.psid, p_mid: mid,
  }), "LABEL_REMOVAL_RESERVATION_FAILED");
}

export async function processNextEcho({ db, graph = null, graphFactory = null, pageId, psid, mid, instagramPageId = null, createOrders = false, actor, sendMayar, privateTripoliOnly = false, notify = async () => {}, notifyInstagramSuccess = null }) {
  const [event] = await read(db.rpc("adora_claim_echo_once", { p_page: pageId, p_psid: psid, p_mid: mid }), "CLAIM_FAILED");
  if (!event) return false;
  if (event.state === "review") {
    await notifyFailure(notify, event.mid, event.failure_stage, event.reason);
    return true;
  }

  async function save(values) {
    await read(currentEvent(db.from(INBOX).update(values), event).select("mid").single(), "EVENT_UPDATE_FAILED");
  }

  async function finish(state, reason, stage, result) {
    await save({
      state, reason, failure_stage: stage, claim_token: null, finished_at: new Date().toISOString(),
      ...(result === undefined ? {} : { result }),
    });
    if (state === "review" && reason) await notifyFailure(notify, event.mid, stage, reason);
  }

  let stage = "configuration";
  let attachment = null;
  try {
    if (event.classification?.kind === "cancel") {
      if (instagramPageId !== null) {
        await finish("review", "INSTAGRAM_CANCELLATION_UNSUPPORTED", "cancel_order");
        return true;
      }
      stage = "cancel_order";
      let graphClient = graph;
      let result = event.result;
      // The cancellation RPC persists its result in the same transaction as the purge.
      if (!result?.cancelledSaleMid) {
        graphClient ??= graphFactory();
        if ((await graphClient.request("me", { fields: "id" })).id !== event.page_id) throw Error("META_TOKEN_PAGE_MISMATCH");
        const history = await graphClient.readConversation({ pageId, psid, mid: event.mid, requireCustomerName: false });
        const anchor = history.messages.find(message => message.id === event.mid && message.from?.id === pageId);
        const time = Date.parse(anchor?.created_time);
        if (!history.historyComplete || classifySaleText(anchor?.message).kind !== "cancel" ||
            !Number.isFinite(time) || Math.abs(time - Date.parse(event.sent_at)) >= 1000) {
          await finish("review", "CANCELLATION_TEXT_NOT_VERIFIED", stage);
          return true;
        }
        const sales = history.messages.filter(message => message.from?.id === pageId &&
          ["candidate", "review"].includes(classifySaleText(message.message).kind));
        const prior = sales.filter(message => Date.parse(message.created_time) < time)
          .sort((a, b) => Date.parse(b.created_time) - Date.parse(a.created_time));
        if (!prior.length || sales.some(message => Date.parse(message.created_time) === time) ||
            prior[0].created_time === prior[1]?.created_time) {
          await finish("review", "CANCELLATION_TARGET_NOT_VERIFIED", stage);
          return true;
        }
        if (!createOrders) {
          await finish("dry_run_ready", null, null, { previewOnly: true });
          return true;
        }
        const response = await db.rpc("adora_cancel_echo_order", {
          p_page: pageId, p_mid: event.mid, p_claim: event.claim_token, p_sale_mid: prior[0].id,
        });
        if (response.error?.code === "P0001") {
          await finish("review", failureReason(response.error), stage);
          return true;
        }
        result = await read(response, "CANCELLATION_FAILED");
      }
      stage = "label_cleanup";
      const sale = await read(pilotRows(db.from(INBOX).select("mid,label_id,label_code,label_removed_at"), event)
        .eq("mid", result.cancelledSaleMid).eq("state", "purged").single(), "CANCELLED_SALE_READ_FAILED");
      if (sale.label_id && !sale.label_removed_at) {
        if (!createOrders) {
          await finish("review", "LIVE_PROCESSING_DISABLED", stage);
          return true;
        }
        graphClient ??= graphFactory();
        if (event.result?.cancelledSaleMid &&
            (await graphClient.request("me", { fields: "id" })).id !== event.page_id) {
          throw Error("META_TOKEN_PAGE_MISMATCH");
        }
        if (!await reserveRemoval(db, event, sale.mid)) {
          await finish("review", "LABEL_REMOVAL_ALREADY_ATTEMPTED", stage);
          return true;
        }
        await graphClient.removeOrderLabel({ psid, labelId: sale.label_id, orderCode: sale.label_code });
        await read(pilotRows(db.from(INBOX).update({ label_removed_at: new Date().toISOString() }), event)
          .eq("mid", sale.mid), "CANCELLATION_LABEL_UPDATE_FAILED");
      }
      await finish("completed", null, null, result);
      return true;
    }
    const graphClient = graph ?? graphFactory();
    stage = "preview";
    let orderId = event.order_id;
    let instagramSuccess = null;
    if (!orderId) {
      const laterOrders = await read(pilotRows(db.from(INBOX).select("mid"), event)
        .gt("sent_at", event.sent_at).not("order_id", "is", null).limit(1), "ORDER_HISTORY_FAILED");
      if (laterOrders.length) {
        await finish("review", "NEWER_SALE_ALREADY_ORDERED", stage);
        return true;
      }
      const preview = await prepareSalePreview({
        db, graph: graphClient, event, instagramPageId, includeOrder: createOrders, privateTripoliOnly,
        onClassification: (classification) => save({ classification }),
        onStep: (step) => { stage = step; },
      });
      if (preview.state !== "dry_run_ready" || !createOrders) {
        await finish(preview.state, preview.reason, preview.reason ? stage : null, preview.result);
        return true;
      }

      stage = "order";
      const response = await db.rpc("adora_create_echo_order", {
        p_page: event.page_id, p_mid: event.mid, p_claim: event.claim_token, p_actor: actor, p_order: preview.order,
      });
      if (response.error?.code === "P0001") {
        await finish("review", failureReason(response.error), stage);
        return true;
      }
      orderId = await read(response, "ORDER_CREATE_FAILED");
      if (!orderId) throw Error("ORDER_ID_MISSING");
      if (instagramPageId !== null) instagramSuccess = {
        username: preview.customerUsername, createdAt: new Date().toISOString(),
      };
    }

    // Recheck the page before any external mutation, including on resumed jobs.
    stage = "page_identity";
    if ((await graphClient.request("me", { fields: "id" })).id !== (instagramPageId ?? event.page_id)) throw Error("META_TOKEN_PAGE_MISMATCH");
    if (!createOrders) {
      await finish("review", "LIVE_PROCESSING_DISABLED", stage);
      return true;
    }

    stage = "order_read";
    const order = await read(db.from("orders")
      .select("order_code,courier_id,mayar_shipment_code,mayar_code")
      .eq("id", orderId).single(), "ORDER_READ_FAILED");

    let labelCode = order.order_code;
    if (privateTripoliOnly && !order.courier_id) {
      await finish("review", "MAYAR_PILOT_NOT_ENABLED", "shipment");
      return true;
    }
    if (!order.courier_id && !event.shipment_confirmed_at) {
      stage = "shipment";
      labelCode = await sendMayar({ orderCode: order.order_code, claim: event.claim_token,
        onStep: (step) => { stage = step; } });
      stage = "shipment_confirmation";
      await save({ shipment_confirmed_at: new Date().toISOString() });
    } else if (!order.courier_id) {
      labelCode = order.mayar_shipment_code || order.mayar_code;
      if (!labelCode) throw Error("MAYAR_CODE_NOT_CONFIRMED");
    }

    if (instagramPageId !== null) {
      const result = { previewOnly: false, ...(instagramSuccess ? { telegramSuccess: "attempt_reserved" } : {}) };
      await finish("completed", null, null, result);
      if (instagramSuccess) {
        let status;
        try { status = await notifyInstagramSuccess?.({ ...instagramSuccess, code: labelCode }); }
        catch { status = { state: "unknown", code: "TELEGRAM_ATTEMPT_UNCONFIRMED" }; }
        try {
          await read(pilotRows(db.from(INBOX).update({
            result: { ...result, telegramSuccess: status?.state ?? "rejected", telegramSuccessError: status?.code ?? (status ? null : "TELEGRAM_CONFIGURATION_INVALID") },
          }), event).eq("mid", event.mid).eq("state", "completed"), "INSTAGRAM_TELEGRAM_RESULT_SAVE_FAILED");
        } catch { console.error("ADORA_INSTAGRAM_TELEGRAM_RESULT_FAILED"); }
      }
      return true;
    }

    stage = "label";
    const newer = await read(pilotRows(db.from(INBOX).select("mid"), event)
      .gt("sent_at", event.sent_at).not("label_id", "is", null).limit(1), "LABEL_HISTORY_FAILED");
    if (!newer.length && !event.label_removed_at) {
      let labelId = event.label_id;
      if (!labelId) {
        if (event.label_code) {
          await finish("review", "LABEL_OPERATION_ALREADY_RESERVED", stage);
          return true;
        }
        stage = "label_create";
        attachment = { state: "creation_reserved" };
        await save({ label_code: labelCode, result: { labelAttachment: attachment } });
        labelId = await graphClient.createOrderLabel({ pageId, orderCode: labelCode });
        stage = "label_attach";
        attachment = { labelId, state: "pending" };
        await save({ result: { labelAttachment: attachment } });
        await graphClient.attachOrderLabel({ psid, labelId });
        attachment = { labelId, state: "confirmed" };
        await save({ label_id: labelId, result: { labelAttachment: attachment } });
      } else if (event.label_code !== labelCode) {
        throw Error("LABEL_CODE_CHANGED");
      }

      stage = "old_label";
      const previous = await read(pilotRows(db.from(INBOX).select("mid,label_id,label_code"), event)
        .lt("sent_at", event.sent_at).not("label_id", "is", null).is("label_removed_at", null)
        .is("label_removal_attempted_at", null)
        .limit(100), "LABEL_HISTORY_FAILED");
      for (const old of previous) {
        if (!await reserveRemoval(db, event, old.mid)) continue;
        if (old.label_id !== labelId) {
          await graphClient.removeOrderLabel({ psid, labelId: old.label_id, orderCode: old.label_code });
        }
        await read(pilotRows(db.from(INBOX).update({ label_removed_at: new Date().toISOString() }), event)
          .eq("mid", old.mid), "LABEL_REMOVAL_UPDATE_FAILED");
      }
    }

    await finish("completed", null, null, { previewOnly: false, ...(attachment ? { labelAttachment: attachment } : {}) });
  } catch (error) {
    const uncertain = stage === "label_attach" && attachment?.state === "pending"
      ? { labelAttachment: { ...attachment, state: "uncertain" } } : undefined;
    await finish("review", failureReason(error), stage, uncertain);
  }
  return true;
}

export async function cleanCompletedEchoLabels({ db, graph, graphFactory, pageId, psid, now = new Date(), notify = async () => {} }) {
  const scoped = query => psid === undefined ? query.eq("page_id", pageId) : pilotRows(query, { page_id: pageId, psid });
  const columns = "mid,psid,label_id,label_code";
  const completed = await read(scoped(db.from(INBOX).select(columns + ",orders!inner(status)"))
    .eq("orders.status", "delivered").in("state", ["completed", "review"]).not("label_id", "is", null)
    .is("label_removed_at", null).is("label_removal_attempted_at", null)
    .lte("completed_seen_at", new Date(now.getTime() - 20 * 86400000).toISOString())
    .order("completed_seen_at").limit(100), "CLEANUP_READ_FAILED");
  const purged = await read(scoped(db.from(INBOX).select(columns))
    .eq("state", "purged").not("label_id", "is", null).is("label_removed_at", null)
    .is("label_removal_attempted_at", null)
    .limit(100), "PURGED_LABEL_READ_FAILED");
  const events = [...completed, ...purged];
  if (!events.length) return;
  let verifiedPage = false;

  for (const event of events) {
    const scope = { page_id: pageId, psid: event.psid ?? psid };
    const update = (values) => pilotRows(db.from(INBOX).update(values), scope).eq("mid", event.mid);
    if (await reserveRemoval(db, scope, event.mid)) {
      try {
        graph ??= graphFactory();
        if (!verifiedPage) {
          if ((await graph.request("me", { fields: "id" })).id !== pageId) throw Error("META_TOKEN_PAGE_MISMATCH");
          verifiedPage = true;
        }
        await graph.removeOrderLabel({ psid: scope.psid, labelId: event.label_id, orderCode: event.label_code });
        await read(update({ label_removed_at: now.toISOString() }), "CLEANUP_UPDATE_FAILED");
      } catch (error) {
        const reason = failureReason(error);
        await read(update({ failure_stage: "label_cleanup", reason }), "CLEANUP_FAILURE_UPDATE_FAILED");
        await notifyFailure(details => notify(details, scope.psid), event.mid, "label_cleanup", reason);
      }
    }
  }
}
