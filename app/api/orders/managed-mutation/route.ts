import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  const authorization = request.headers.get("authorization");
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return NextResponse.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
  const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
  if (authError || !user) return NextResponse.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });

  const body = await request.json().catch(() => null);
  if (!uuid.test(body?.id ?? "") || !Number.isSafeInteger(body?.revision) || body.revision < 0 ||
      !body?.patch || typeof body.patch !== "object" || Array.isArray(body.patch)) {
    return NextResponse.json({ ok: false, error: "INVALID_ADORA_ORDER_MUTATION" }, { status: 400 });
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
