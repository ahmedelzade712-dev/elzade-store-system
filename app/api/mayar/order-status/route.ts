import { NextResponse } from "next/server";
import { mayarGraphql, mayarLogin } from "@/lib/mayar";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

function normalizeStatus(rawCode: string, rawName: string, inWarehouse: boolean) {
  const code = String(rawCode || "").trim().toUpperCase();
  const name = String(rawName || "").trim();
  const text = `${code} ${name}`.toLowerCase();

  // طلب شحن: تم إدخال الشحنة في نظام المعيار ولم تصل بعد إلى مقر الشركة.
  if (
    code === "PKR" ||
    text.includes("طلب شحن") ||
    text.includes("انتظار الشحن") ||
    text.includes("waiting for shipping") ||
    text.includes("shipment request")
  ) {
    return {
      key: "waiting_shipping",
      label: "انتظار الشحن",
    };
  }

  // تم الإرجاع فعليًا إلى الراسل.
  if (
    code === "RTRN" ||
    text.includes("تم الارجاع للراسل") ||
    text.includes("تم الإرجاع للراسل") ||
    text.includes("returned to sender")
  ) {
    return {
      key: "returned_to_sender",
      label: "تم الإرجاع للراسل",
    };
  }

  // الشحنة في مسار الرجوع إلى الراسل.
  if (
    code === "RTS" ||
    text.includes("ارجاع للراسل") ||
    text.includes("إرجاع للراسل") ||
    text.includes("return to sender")
  ) {
    return {
      key: "return_to_sender",
      label: "إرجاع للراسل",
    };
  }

  if (
    code === "DTR" ||
    text.includes("تم التسليم") ||
    text.includes("delivered")
  ) {
    return {
      key: "delivered",
      label: "تم التسليم",
    };
  }

  if (
    text.includes("تعذر") ||
    text.includes("فشل") ||
    text.includes("رفض") ||
    text.includes("لم يتم التسليم") ||
    text.includes("not delivered") ||
    text.includes("failed") ||
    text.includes("rejected") ||
    code === "RJCT"
  ) {
    return {
      key: "failed_delivery",
      label: "تعذر التسليم",
    };
  }

  if (
    text.includes("اعادة توصيل") ||
    text.includes("إعادة توصيل") ||
    text.includes("تأجيل") ||
    text.includes("موعد جديد") ||
    text.includes("reschedule") ||
    text.includes("reattempt")
  ) {
    return {
      key: "redelivery",
      label: "إعادة توصيل",
    };
  }

  if (
    text.includes("قيد التوصيل") ||
    text.includes("مع المندوب") ||
    text.includes("خرج للتوصيل") ||
    text.includes("out for delivery") ||
    text.includes("delivery agent") ||
    code === "OTD"
  ) {
    return {
      key: "out_for_delivery",
      label: "قيد التوصيل",
    };
  }

  if (
    text.includes("في المخزن") ||
    text.includes("المخزن") ||
    text.includes("warehouse") ||
    code === "PKH" ||
    code === "PKM"
  ) {
    return {
      key: "warehouse",
      label: "في المخزن",
    };
  }

  if (inWarehouse) {
    return {
      key: "warehouse",
      label: "في المخزن",
    };
  }

  return {
    key: "waiting_shipping",
    label: "انتظار الشحن",
  };
}

function calculateMayarLargeOrderFee(amount: number) {
  if (amount <= 1000) return 0;

  return 10 + Math.floor((amount - 1000) / 500) * 5;
}

function deliveryResult(shipment: any) {
  const price = Number(shipment.price || 0);
  const returned = Number(shipment.returnedValue || 0);
  const due = Number(shipment.customerDue || 0);
  return {
    price, returned, due,
    partial: returned > 0 || (price > 0 && due >= 0 && due < price),
  };
}

function deliveredAccounting(order: any, shipment: any) {
  const transactions: Record<string, unknown>[] = [];
  if (order.mayar_parcel_type === "exchange") return { markDelivered: false, transactions };
  if (order.mayar_bank_transfer_recorded === true) return { markDelivered: true, transactions };

  const savedAmount = Number(order.total_amount || 0);
  const catalogAmount = (order.order_items || []).reduce((sum: number, item: any) => {
    const variant = Array.isArray(item.product_variants)
      ? item.product_variants[0]
      : item.product_variants;

    return (
      sum +
      Number(item.quantity || 0) * Number(variant?.sale_price || 0)
    );
  }, 0);

  /*
    تسليم المعيار له حالتان ماليتان فقط:

    1) تسليم كامل:
       نحافظ على المنطق السابق كما هو، ونضيف قيمة الطلب الكاملة.

    2) تسليم جزئي:
       المعيار يعيد customerDue بقيمة المنتجات التي يستحقها المتجر فعليًا
       بعد استبعاد القطع غير المستلمة ورسوم التوصيل.

    مثال حقيقي من API المعيار:
      price = 450
      returnedValue = 225
      customerDue = 225

    لذلك لا يجوز استخدام total_amount الكامل في التسليم الجزئي.
  */
  const originalOrderAmount = savedAmount > 0 ? savedAmount : catalogAmount;
  const { price: mayarPrice, returned: returnedValue, due: customerDue, partial: isPartialDelivery } = deliveryResult(shipment);

  const amount = isPartialDelivery
    ? customerDue
    : originalOrderAmount;

  if (amount <= 0) return { markDelivered: false, transactions };

  const occurredAt =
    shipment.deliveredOrReturnedDate ||
    shipment.updatedAt ||
    new Date().toISOString();

  transactions.push({
    store_id: order.store_id,
    order_id: order.id,
    transaction_type: "sale",
    direction: "credit",
    category: "مبيعات",
    amount,
    description: isPartialDelivery
      ? `إضافة قيمة طلب المعيار ${order.order_code} بعد التسليم الجزئي`
      : `إضافة قيمة طلب المعيار ${order.order_code} بعد التسليم`,
    source_key: `order:${order.id}:mayar_delivered_sale`,
    is_system_generated: true,
    occurred_at: occurredAt,
    metadata: {
      order_code: order.order_code,
      mayar_code: shipment.code,
      mayar_status_code: shipment.status?.code || "",
      mayar_status_name: shipment.status?.name || "",
      delivery_result: isPartialDelivery ? "partial" : "full",
      amount_source: isPartialDelivery
        ? "mayar_customer_due"
        : savedAmount > 0
          ? "order_total"
          : "product_catalog",
      mayar_price: mayarPrice,
      mayar_returned_value: returnedValue,
      mayar_customer_due: customerDue,
      prepaid_bank_transfer: savedAmount === 0,
    },
  });

  // نحافظ على منطق رسوم الطلبات الكبيرة السابق بدون تغييره.
  const largeOrderFee = calculateMayarLargeOrderFee(originalOrderAmount);

  if (largeOrderFee > 0) {
    transactions.push({
      store_id: order.store_id,
      order_id: order.id,
      transaction_type: "expense",
      direction: "debit",
      category: "رسوم المعيار للطلبات الكبيرة",
      amount: largeOrderFee,
      description: `رسوم المعيار للطلب الكبير ${order.order_code}`,
      source_key: `order:${order.id}:mayar_large_order_fee`,
      is_system_generated: true,
      occurred_at: occurredAt,
      metadata: {
        order_code: order.order_code,
        mayar_code: shipment.code,
        order_amount: originalOrderAmount,
      },
    });
  }

  return { markDelivered: true, transactions };
}

function sourceTimestamp(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

async function synchronizeShipments(shipments: any[]) {
  const latest = new Map<string, any>();
  for (const shipment of shipments) {
    const code = String(shipment.refNumber || "").trim();
    if (!code) continue;
    const previous = latest.get(code);
    const observedAt = Date.parse(shipment.updatedAt) || 0;
    if (!previous || observedAt > (Date.parse(previous.updatedAt) || 0)) {
      latest.set(code, shipment);
    }
  }
  const changes = [];
  if (latest.size) {
    const { data: orders, error } = await supabaseAdmin.from("orders").select(
      "id, order_code, store_id, total_amount, adora_mutation_revision, mayar_parcel_type, mayar_bank_transfer_recorded, order_items(quantity, product_variants(sale_price))"
    ).in("order_code", [...latest.keys()]);
    if (error) throw error;

    for (const order of orders || []) {
      const shipment = latest.get(order.order_code);
      if (!shipment) continue;
      const delivered = normalizeStatus(shipment.status?.code, shipment.status?.name, Boolean(shipment.inWarehouse)).key === "delivered";
      const delivery = delivered ? deliveryResult(shipment) : null;
      const accounting = delivered ? deliveredAccounting(order, shipment) : { markDelivered: false, transactions: [] };
      changes.push({
        id: order.id,
        shipment_id: shipment.id,
        shipment_code: shipment.code,
        expected_store: order.store_id,
        expected_total: order.total_amount,
        expected_adora_mutation_revision: order.adora_mutation_revision,
        expected_parcel: order.mayar_parcel_type,
        expected_bank_recorded: order.mayar_bank_transfer_recorded,
        live_code: shipment.status?.code || null,
        live_name: shipment.status?.name || null,
        source_at: sourceTimestamp(shipment.updatedAt),
        delivery_result: delivery ? (delivery.partial ? "partial" : "full") : null,
        price: delivery?.price ?? null,
        returned: delivery?.returned ?? null,
        due: delivery?.due ?? null,
        mark_delivered: accounting.markDelivered,
        transactions: accounting.transactions,
      });
    }
  }

  const { data, error } = await supabaseAdmin.rpc("mayar_apply_status_batch", { p_shipments: changes });
  if (error) throw error;
  return data;
}

async function readAndSynchronize(page: number, first: number, search: string) {
  const login = await mayarLogin();

  const query = `
    query ListMayarShipments(
      $input: ListShipmentsFilterInput
      $first: Int!
      $page: Int
    ) {
      listShipments(input: $input, first: $first, page: $page) {
        paginatorInfo {
          count
          currentPage
          hasMorePages
          lastPage
          perPage
          total
        }
        data {
          id
          code
          refNumber
          createdAt
          updatedAt
          deliveryDate
          deliveredOrReturnedDate
          trackingUrl
          recipientName
          recipientPhone
          recipientMobile
          recipientAddress
          inWarehouse
          attempts
          cancelled
          price
          returnedValue
          customerDue
          status {
            code
            name
          }
          recipientZone {
            id
            name
          }
          recipientSubzone {
            id
            name
          }
        }
      }
    }
  `;

  const variables = {
    input: search ? { search } : {},
    first,
    page,
  };

  const data = await mayarGraphql<any>(query, variables, login.token);
  const result = data.listShipments;

  const sync = await synchronizeShipments(result?.data || []);

  const shipments = (result?.data || []).map((shipment: any) => {
    const normalized = normalizeStatus(
      shipment.status?.code,
      shipment.status?.name,
      Boolean(shipment.inWarehouse)
    );

    return {
      id: shipment.id,
      mayar_code: shipment.code,
      order_code: shipment.refNumber,
      customer_name: shipment.recipientName,
      phone: shipment.recipientPhone || shipment.recipientMobile,
      city: shipment.recipientZone?.name || "",
      area: shipment.recipientSubzone?.name || "",
      address: shipment.recipientAddress || "",
      status_key: normalized.key,
      status_label: normalized.label,
      raw_status_code: shipment.status?.code || "",
      raw_status_name: shipment.status?.name || "",
      in_warehouse: Boolean(shipment.inWarehouse),
      attempts: shipment.attempts || 0,
      created_at: shipment.createdAt,
      updated_at: shipment.updatedAt,
      delivery_date: shipment.deliveryDate,
      delivered_or_returned_at: shipment.deliveredOrReturnedDate,
      tracking_url: shipment.trackingUrl || "",
      cancelled: Boolean(shipment.cancelled),
    };
  });

  return {
    ok: true,
    read_only: true,
    reportRevision: sync.reportRevision,
    updatedAt: sync.updatedAt,
    paginator: result?.paginatorInfo || null,
    shipments,
  };
}

const activeSyncs = new Map<string, ReturnType<typeof readAndSynchronize>>();

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);

    if (searchParams.get("report-revision") === "1") {
      const { data, error } = await supabaseAdmin.rpc("mayar_financial_report_revision");
      if (error) throw error;
      return NextResponse.json({ ok: true, reportRevision: data });
    }

    const page = Math.max(1, Number(searchParams.get("page") || 1));
    const first = Math.min(
      100,
      Math.max(1, Number(searchParams.get("first") || 100))
    );
    const search = String(searchParams.get("search") || "").trim();

    const key = JSON.stringify([page, first, search]);
    let sync = activeSyncs.get(key);
    if (!sync) {
      sync = readAndSynchronize(page, first, search).finally(() => activeSyncs.delete(key));
      activeSyncs.set(key, sync);
    }
    return NextResponse.json(await sync);
  } catch (error: any) {
    return NextResponse.json(
      {
        ok: false,
        read_only: true,
        error: error.message || "فشل تحميل حالات شحنات المعيار",
      },
      { status: 500 }
    );
  }
}
