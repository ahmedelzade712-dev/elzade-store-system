import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { shippingRate } from "@/supabase/functions/_shared/adoraOrderPricing.mjs";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  const authorization = request.headers.get("authorization");
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return NextResponse.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!uuid.test(body?.id ?? "") || !Number.isSafeInteger(body?.revision) || body.revision < 0 ||
      !body?.patch || typeof body.patch !== "object" || Array.isArray(body.patch)) {
    return NextResponse.json({ ok: false, error: "INVALID_ADORA_ORDER_MUTATION" }, { status: 400 });
  }
  if (body.patch.delete === true) {
    const url = new URL("/functions/v1/adora-label-webhook?task=managed-order-delete", process.env.NEXT_PUBLIC_SUPABASE_URL);
    try {
      const result = await fetch(url, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body), cache: "no-store", redirect: "error", signal: AbortSignal.timeout(50_000),
      });
      const payload = await result.json();
      return NextResponse.json(payload, { status: result.status });
    } catch {
      return NextResponse.json({ ok: false, error: "ADORA_DELETION_OUTCOME_UNCONFIRMED" }, { status: 502 });
    }
  }
  const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
  if (authError || !user) return NextResponse.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  if (body.patch.cityId !== undefined || body.patch.areaId !== undefined) {
    if (!uuid.test(body.patch.cityId ?? "") || !uuid.test(body.patch.areaId ?? "")) {
      return NextResponse.json({ ok: false, error: "INVALID_ADORA_EDIT_ADDRESS" }, { status: 400 });
    }
    const { data: profile } = await supabaseAdmin.from("profiles").select("role,store_id,is_active").eq("id", user.id).maybeSingle();
    if (!profile?.is_active || (profile.role !== "admin" && !profile.store_id)) {
      return NextResponse.json({ ok: false, error: "ADORA_MUTATION_FORBIDDEN" }, { status: 403 });
    }
    const scoped = supabaseAdmin.from("orders").select("courier_id,total_amount,mayar_shipping_included,customers(cities(name),areas(name))")
      .eq("id", body.id).eq("adora_mutation_revision", body.revision);
    const [destination, current] = await Promise.all([
      supabaseAdmin.from("areas").select("name,cities!inner(name,is_active)")
        .eq("id", body.patch.areaId).eq("city_id", body.patch.cityId).eq("is_active", true).eq("cities.is_active", true).maybeSingle(),
      (profile.role === "admin" ? scoped : scoped.eq("store_id", profile.store_id)).maybeSingle(),
    ]);
    const row = destination.data as unknown as { name: string; cities: { name: string } } | null;
    const order = current.data as unknown as { courier_id: string | null; total_amount: number | null; mayar_shipping_included: boolean; customers: { cities: { name: string }; areas: { name: string } } } | null;
    const rate = row && shippingRate({ city: row.cities.name, area: row.name });
    const original = order?.customers && shippingRate({ city: order.customers.cities?.name, area: order.customers.areas?.name });
    if (destination.error || current.error || !order || rate?.kind !== "matched" || original?.kind !== "matched" ||
        typeof rate.fee !== "number" || typeof original.fee !== "number" ||
        rate.channel !== original.channel) {
      return NextResponse.json({ ok: false, error: "ADORA_EDIT_DELIVERY_REQUIRES_REVIEW" }, { status: 409 });
    }
    if (rate.channel === "mayar" && rate.fee !== original.fee) {
      const products = Number(body.patch.productsTotal ?? order.total_amount);
      const collection = body.patch.mayarCollectionTotal ?? (Number(order.total_amount)+original.fee);
      if (order.mayar_shipping_included || typeof collection !== "number" || !Number.isFinite(collection) ||
          Math.abs(products+rate.fee-collection)>0.00001) {
        return NextResponse.json({ ok: false, error: "ADORA_EDIT_DELIVERY_REQUIRES_REVIEW" }, { status: 409 });
      }
    } else if (body.patch.mayarCollectionTotal !== undefined) {
      return NextResponse.json({ ok: false, error: "INVALID_ADORA_COLLECTION_TOTAL" }, { status: 400 });
    }
    delete body.patch.mayarCollectionTotal;
  }
  const { data, error } = await supabaseAdmin.rpc("adora_mutate_managed_order", {
    p_order_id: body.id, p_actor: user.id, p_expected_revision: body.revision, p_patch: body.patch,
  });
  if (error) {
    const reason = /^[A-Z][A-Z0-9_]{0,100}$/.test(error.message) ? error.message : "ADORA_ORDER_MUTATION_FAILED";
    return NextResponse.json({ ok: false, error: reason }, {
      status: reason === "ADORA_MUTATION_FORBIDDEN" ? 403 : 409,
    });
  }
  return NextResponse.json({ ok: true, order: data });
}
