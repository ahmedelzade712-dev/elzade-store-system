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

export async function processNextEcho({ db, graph = null, graphFactory = null, pageId, psid, createOrders = false, actor, sendMayar, privateTripoliOnly = false }) {
  const [event] = await read(db.rpc("adora_claim_echo", { p_page: pageId, p_psid: psid }), "CLAIM_FAILED");
  if (!event) return false;

  async function save(values) {
    await read(currentEvent(db.from(INBOX).update(values), event).select("mid").single(), "EVENT_UPDATE_FAILED");
  }

  async function finish(state, reason, stage, result) {
    await save({
      state, reason, failure_stage: stage, claim_token: null, finished_at: new Date().toISOString(),
      ...(result === undefined ? {} : { result }),
    });
  }

  let stage = "configuration";
  try {
    const graphClient = graph ?? graphFactory();
    if (event.classification?.kind === "cancel") {
      stage = "cancel_order";
      if ((await graphClient.request("me", { fields: "id" })).id !== event.page_id) throw Error("META_TOKEN_PAGE_MISMATCH");
      let target = event.result?.cancelledSaleMid;
      if (!target) {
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
        target = prior[0].id;
      }
      if (!createOrders) {
        await finish("dry_run_ready", null, null, { previewOnly: true });
        return true;
      }
      const response = await db.rpc("adora_cancel_echo_order", {
        p_page: pageId, p_mid: event.mid, p_claim: event.claim_token, p_sale_mid: target,
      });
      if (response.error?.code === "P0001") {
        await finish("review", failureReason(response.error), stage);
        return true;
      }
      const result = await read(response, "CANCELLATION_FAILED");
      stage = "label_cleanup";
      const sale = await read(pilotRows(db.from(INBOX).select("mid,sent_at,label_id,label_code,label_removed_at,make_order_label_id,make_order_released_at"), event)
        .eq("mid", result.cancelledSaleMid).single(), "CANCELLED_SALE_READ_FAILED");
      const updateSale = values => read(pilotRows(db.from(INBOX).update(values), event)
        .eq("mid", sale.mid), "CANCELLATION_LABEL_UPDATE_FAILED");
      if (sale.label_id && !sale.label_removed_at) {
        await graphClient.removeOrderLabel({ psid, labelId: sale.label_id, orderCode: sale.label_code });
        await updateSale({ label_removed_at: new Date().toISOString() });
      }
      if (!result.keepMakeOrder && sale.make_order_label_id && !sale.make_order_released_at) {
        const canRemove = async () => {
          const newer = await read(pilotRows(db.from(INBOX).select("mid"), event)
            .gte("sent_at", sale.sent_at).neq("mid", sale.mid)
            .neq("classification->>kind", "cancel").limit(1), "ORDER_HISTORY_FAILED");
          return newer.length === 0;
        };
        if (await canRemove() && await graphClient.removeMakeOrderLabel({
          psid, labelId: sale.make_order_label_id, beforeRemove: canRemove,
        })) await updateSale({ make_order_released_at: new Date().toISOString() });
      }
      await finish("completed", null, null, result);
      return true;
    }
    stage = "preview";
    let orderId = event.order_id;
    if (!orderId) {
      const laterOrders = await read(pilotRows(db.from(INBOX).select("mid"), event)
        .gt("sent_at", event.sent_at).not("order_id", "is", null).limit(1), "ORDER_HISTORY_FAILED");
      if (laterOrders.length) {
        await finish("review", "NEWER_SALE_ALREADY_ORDERED", stage);
        return true;
      }
      const preview = await prepareSalePreview({
        db, graph: graphClient, event, includeOrder: createOrders, privateTripoliOnly,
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
    }

    // Recheck the page before any external mutation, including on resumed jobs.
    stage = "page_identity";
    if ((await graphClient.request("me", { fields: "id" })).id !== event.page_id) throw Error("META_TOKEN_PAGE_MISMATCH");
    if (!createOrders) {
      await finish("retry", "LIVE_PROCESSING_DISABLED", stage);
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
      // ERP owns the single-dispatch gate and retries its own idempotent shipping expense.
      labelCode = await sendMayar({ orderCode: order.order_code, claim: event.claim_token });
      await save({ shipment_confirmed_at: new Date().toISOString() });
    } else if (!order.courier_id) {
      labelCode = order.mayar_shipment_code || order.mayar_code;
      if (!labelCode) throw Error("MAYAR_CODE_NOT_CONFIRMED");
    }

    stage = "label";
    const newer = await read(pilotRows(db.from(INBOX).select("mid"), event)
      .gt("sent_at", event.sent_at).not("label_id", "is", null).limit(1), "LABEL_HISTORY_FAILED");
    if (!newer.length && !event.label_removed_at) {
      let labelId = event.label_id;
      if (!labelId) {
        if (!event.label_code) {
          const attached = await graphClient.readLabels(psid);
          if (attached.some((label) => label.page_label_name === labelCode)) {
            await finish("review", "LABEL_ALREADY_ATTACHED_WITHOUT_OWNERSHIP", stage);
            return true;
          }
          await save({ label_code: labelCode });
        } else if (event.label_code !== labelCode) {
          await finish("review", "LABEL_CODE_CHANGED", stage);
          return true;
        }
        const verified = await graphClient.ensureOrderLabel({
          pageId, psid, orderCode: labelCode, onStep: (step) => { stage = step; },
        });
        labelId = verified.labelId;
        await save({ label_id: labelId, label_code: labelCode, make_order_label_id: verified.makeOrderLabelId });
      } else if (!(await graphClient.readLabels(psid)).some((label) => label.id === labelId && label.page_label_name === labelCode)) {
        throw Error("RECORDED_LABEL_NOT_ATTACHED");
      }

      stage = "old_label";
      const previous = await read(pilotRows(db.from(INBOX).select("mid,label_id,label_code"), event)
        .lt("sent_at", event.sent_at).not("label_id", "is", null).is("label_removed_at", null)
        .limit(100), "LABEL_HISTORY_FAILED");
      for (const old of previous) {
        if (old.label_id !== labelId) {
          await graphClient.removeOrderLabel({ psid, labelId: old.label_id, orderCode: old.label_code });
        }
        await read(pilotRows(db.from(INBOX).update({ label_removed_at: new Date().toISOString() }), event)
          .eq("mid", old.mid), "LABEL_REMOVAL_UPDATE_FAILED");
      }
    }

    await finish("completed", null, null, { previewOnly: false });
  } catch (error) {
    await finish("retry", failureReason(error), stage);
  }
  return true;
}

export async function cleanCompletedEchoLabels({ db, graph, pageId, psid, now = new Date() }) {
  const scope = { page_id: pageId, psid };
  const columns = "mid,label_id,label_code,label_removed_at,completed_seen_at,make_order_label_id,make_order_released_at";
  const completed = await read(pilotRows(db.from(INBOX).select(columns + ",orders!inner(status)"), scope)
    .eq("orders.status", "delivered").eq("state", "completed").not("label_id", "is", null)
    .or("label_removed_at.is.null,and(make_order_label_id.not.is.null,make_order_released_at.is.null)")
    .order("completed_seen_at", { nullsFirst: true }).limit(100), "CLEANUP_READ_FAILED");
  const purged = await read(pilotRows(db.from(INBOX).select(columns), scope)
    .eq("state", "purged").not("label_id", "is", null).is("label_removed_at", null)
    .limit(100), "PURGED_LABEL_READ_FAILED");
  const events = [...completed, ...purged.map(event => ({ ...event, purged: true }))];
  if (!events.length) return;
  if ((await graph.request("me", { fields: "id" })).id !== pageId) throw Error("META_TOKEN_PAGE_MISMATCH");

  for (const event of events) {
    const update = (values) => pilotRows(db.from(INBOX).update(values), scope).eq("mid", event.mid);
    if (!event.purged && !event.completed_seen_at) {
      await read(update({ completed_seen_at: now.toISOString() }).is("completed_seen_at", null), "COMPLETION_UPDATE_FAILED");
    } else if (event.purged || now.getTime() - Date.parse(event.completed_seen_at) >= 20 * 86400000) {
      try {
        if (!event.label_removed_at) {
          await graph.removeOrderLabel({ psid, labelId: event.label_id, orderCode: event.label_code });
          await read(update({ label_removed_at: now.toISOString() }), "CLEANUP_UPDATE_FAILED");
        }
        if (!event.purged && event.make_order_label_id && !event.make_order_released_at) {
          const canRemove = () => read(db.rpc("adora_make_order_cleanup_allowed", {
            p_page: pageId, p_psid: psid, p_mid: event.mid,
          }), "MAKE_ORDER_CLEANUP_GUARD_FAILED");
          if (await canRemove() && await graph.removeMakeOrderLabel({
            psid, labelId: event.make_order_label_id, beforeRemove: canRemove,
          })) {
            await read(update({ make_order_released_at: now.toISOString() }), "MAKE_ORDER_CLEANUP_UPDATE_FAILED");
          }
        }
        await read(update({ failure_stage: null, reason: null }), "CLEANUP_UPDATE_FAILED");
      } catch (error) {
        await read(update({ failure_stage: "label_cleanup", reason: failureReason(error) }), "CLEANUP_FAILURE_UPDATE_FAILED");
      }
    }
  }
}
