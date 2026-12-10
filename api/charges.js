import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";

const response = (res, statusCode, data) => res.status(statusCode).json(data);

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return response(res, 405, { error: "Método não permitido." });
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ECLIPSE_API_KEY, PURINCASH_API_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return response(res, 500, { error: "Configure SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY nas variáveis de ambiente." });
  }

  let body;
  try { body = (typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {})); } catch { return response(res, 400, { error: "JSON inválido." }); }
  let provider = "eclipsepay";
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 20) {
    return response(res, 400, { error: "Carrinho inválido." });
  }
  const customerName = String(body.customerName || '').trim().replace(/\s+/g, ' ');
  const enteredEmail = String(body.email || '').trim().toLowerCase();
  if (!customerName || customerName.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(enteredEmail) || enteredEmail.length > 254) {
    return response(res, 400, { error: "Informe um nome e um e-mail válidos." });
  }
  const auth = req.headers.authorization || req.headers.Authorization;
  if (!auth?.startsWith("Bearer ")) return response(res, 401, { error: "Faça login antes de comprar." });

  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  // A escolha do provedor vem exclusivamente da configuração salva pelo ADM.
  const { data: providerSetting, error: providerSettingError } = await db
    .from("kaneki_site_settings").select("value").eq("key", "payment_provider").maybeSingle();
  if (providerSettingError) return response(res, 500, { error: "Não foi possível carregar o provedor de pagamento configurado no painel ADM." });
  provider = providerSetting?.value === "purincash" ? "purincash" : "eclipsepay";
  if (provider === "purincash" && !PURINCASH_API_KEY) {
    return response(res, 503, { error: "Purin.Cash está selecionada no painel ADM, mas PURINCASH_API_KEY não está configurada na Vercel." });
  }
  if (provider === "eclipsepay" && !ECLIPSE_API_KEY) {
    return response(res, 503, { error: "EclipsePay está selecionada no painel ADM, mas ECLIPSE_API_KEY não está configurada na Vercel." });
  }
  const { data: authData, error: authError } = await db.auth.getUser(auth.slice(7));
  if (authError || !authData?.user) return response(res, 401, { error: "Sessão inválida. Entre novamente." });

  // Só permite entregar dados privados ao e-mail comprovadamente pertencente ao comprador.
  const verifiedEmail = String(authData.user.email || '').trim().toLowerCase();
  if (!verifiedEmail || authData.user.email_confirmed_at == null || enteredEmail !== verifiedEmail) {
    return response(res, 400, { error: 'Para receber a entrega no e-mail, informe o mesmo e-mail verificado da sua conta.' });
  }

  const normalized = body.items.map(i => ({ product_id: String(i?.product_id ?? ""), quantity: Number(i?.quantity) }));
  if (normalized.some(i => !i.product_id || !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 10)) {
    return response(res, 400, { error: "Produto ou quantidade inválida." });
  }
  const ids = [...new Set(normalized.map(i => i.product_id))];
  const { data: products, error: productsError } = await db.from("products")
    .select("id,name,price_cents,image_url,is_active").in("id", ids);
  if (productsError) return response(res, 500, { error: "Falha ao consultar catálogo. Confira a migração Supabase." });
  if (!products || products.length !== ids.length || products.some(p => !p.is_active)) {
    return response(res, 400, { error: "Produto indisponível ou ainda não cadastrado no Supabase." });
  }

  const byId = new Map(products.map(p => [String(p.id), p]));
  const items = normalized.map(i => ({ ...i, product: byId.get(i.product_id) }));
  const subtotalCents = items.reduce((sum, i) => sum + i.product.price_cents * i.quantity, 0);
  // Mantém a taxa fixa atual do checkout: R$ 0,50 por cobrança.
  const feeCents = 50;
  const totalCents = subtotalCents + feeCents;
  if (!Number.isSafeInteger(totalCents) || totalCents < 80 || totalCents > 100000) {
    return response(res, 400, { error: "O total deve ficar entre R$ 0,80 e R$ 1.000,00 por cobrança." });
  }

  const orderId = randomUUID();
  const idempotencyKey = randomUUID();
  const { error: orderError } = await db.from("orders").insert({
    id: orderId, user_id: authData.user.id, status: "pending",
    customer_name: customerName, delivery_email: verifiedEmail,
    total_cents: totalCents, provider, payment_reference: idempotencyKey
  });
  if (orderError) return response(res, 500, { error: "Não foi possível registrar o pedido. Confira se executou o SQL de atualização do checkout no Supabase." });

  const { error: itemsError } = await db.from("order_items").insert(items.map(i => ({
    order_id: orderId, product_id: i.product_id, product_name: i.product.name,
    unit_price_cents: i.product.price_cents, quantity: i.quantity,
    product_image_url: i.product.image_url || null
  })));
  if (itemsError) {
    await db.from("orders").delete().eq("id", orderId);
    return response(res, 500, { error: "Não foi possível registrar os itens do pedido." });
  }

  let payRes, pay, chargeId, brCode, expiresAt, amountCents;
  try {
    if (provider === "purincash") {
      const storeUrl = String(process.env.STORE_PUBLIC_URL || "").replace(/\/$/, "");
      if (!/^https:\/\/[^/?#]+$/i.test(storeUrl)) throw Error("Configure STORE_PUBLIC_URL com a URL HTTPS pública da loja para ativar o webhook Purin.Cash.");
      payRes = await fetch("https://api.purin.cash/v1/charges", {
        method: "POST",
        headers: { "Authorization": `Bearer ${PURINCASH_API_KEY}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          valueCents: totalCents,
          description: `KANEKI STORE pedido ${orderId}`,
          callbackUrl: `${storeUrl}/api/webhooks/purincash`,
          customer: { name: customerName, email: verifiedEmail },
          metadata: JSON.stringify({ orderId })
        })
      });
      pay = await payRes.json();
      chargeId = pay?.paymentId;
      brCode = pay?.pix?.brCode;
      expiresAt = pay?.expiresAt || null;
      amountCents = pay?.amountCents;
    } else {
      payRes = await fetch("https://eclipsepaybr.com/v1/charges", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${ECLIPSE_API_KEY}`,
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Idempotency-Key": idempotencyKey
        },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({ amountCents: totalCents, description: `KaneKi pedido ${orderId}` })
      });
      pay = await payRes.json().catch(() => ({}));
      chargeId = typeof pay?.id === "string" ? pay.id : null;
      brCode = typeof pay?.brCode === "string" ? pay.brCode : null;
      expiresAt = pay?.expiresAt || null;
      amountCents = pay?.amountCents;
    }
  } catch (error) {
    return response(res, 502, { error: error.message || "Não foi possível contactar o provedor de pagamento. Consulte os pedidos antes de tentar novamente." });
  }

  if (!payRes?.ok || !chargeId || !brCode) {
    // Registra somente metadados da resposta para diagnosticar falhas sem expor a chave da API.
    console.error("Falha ao criar cobrança Pix", {
      provider,
      httpStatus: payRes?.status || null,
      providerCode: String(pay?.code || "").slice(0, 100) || null,
      hasChargeId: Boolean(chargeId),
      hasBrCode: Boolean(brCode)
    });
    const providerName = provider === "purincash" ? "Purin.Cash" : "EclipsePay";
    const detail = payRes?.status
      ? ` (HTTP ${payRes.status}${pay?.code ? ` / ${String(pay.code).slice(0, 80)}` : ""})`
      : "";
    return response(res, 502, {
      error: `${providerName} não criou a cobrança Pix${detail}.`,
      providerCode: pay?.code || null
    });
  }
  const { error: updateError } = await db.from("orders")
    .update({ provider_charge_id: chargeId, updated_at: new Date().toISOString() }).eq("id", orderId);
  if (updateError) return response(res, 500, { error: "Cobrança criada, mas não foi possível vincular ao pedido. Contate o suporte com o pedido " + orderId });

  return response(res, 200, {
    orderId, chargeId, provider, status: pay.status,
    subtotalCents, feeCents, totalCents,
    amountCents, brCode, expiresAt
  });
}
