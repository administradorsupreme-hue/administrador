import { createHmac, timingSafeEqual } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { verifyWalletDeposit } from '../_lib/wallet-payment.js';

const respond = (res, code, body) => res.status(code).json(body);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return respond(res, 405, { error: 'Método não permitido' });
  const secret = process.env.PURINCASH_WEBHOOK_SECRET;
  if (!secret) return respond(res, 503, { error: 'Webhook Purin.Cash não configurado' });

  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65536) return respond(res, 413, { error: 'Corpo muito grande' });
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks);
    const signature = String(req.headers['x-webhook-signature'] || '');
    if (!/^[0-9a-f]{64}$/i.test(signature)) return respond(res, 401, { error: 'Assinatura inválida' });
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    const supplied = Buffer.from(signature, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
      return respond(res, 401, { error: 'Assinatura inválida' });
    }

    let event;
    try { event = JSON.parse(rawBody.toString('utf8')); }
    catch { return respond(res, 400, { error: 'JSON inválido' }); }

    if (!['charge.paid', 'payment.paid'].includes(String(event?.event || '')) ||
        String(event?.status || '').toLowerCase() !== 'paid' ||
        typeof event?.paymentId !== 'string' ||
        !Number.isSafeInteger(Number(event?.amountCents))) {
      return respond(res, 200, { received: true, correlated: false });
    }

    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return respond(res, 503, { error: 'Banco não configurado' });
    const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const { data: deposit, error } = await db.from('kaneki_wallet_deposits')
      .select('*')
      .eq('provider_charge_id', 'purincash:' + event.paymentId)
      .maybeSingle();
    if (error) throw Error('Falha ao localizar recarga');
    if (!deposit) return respond(res, 200, { received: true, correlated: false });
    if (Number(event.amountCents) !== Number(deposit.charge_cents)) {
      console.error('PurinCash webhook: valor divergente na recarga', deposit.id);
      return respond(res, 200, { received: true, correlated: true, amountMismatch: true });
    }
    const status = await verifyWalletDeposit(db, deposit);
    return respond(res, 200, { received: true, correlated: true, status });
  } catch (error) {
    console.error('PurinCash wallet webhook:', error?.message);
    return respond(res, 500, { error: 'Falha no processamento do webhook' });
  }
}

export const config = { api: { bodyParser: false } };
