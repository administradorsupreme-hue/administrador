/** Confere o depósito no PSP original antes de creditar saldo. Seguro para chamadas repetidas. */
function providerOf(deposit) {
  const id = String(deposit?.provider_charge_id || '');
  return id.startsWith('purincash:') ? 'purincash' : 'eclipsepay';
}

export async function verifyWalletDeposit(db, deposit) {
  if (deposit.status === 'credited') return 'credited';
  if (!deposit.provider_charge_id) return 'pending';

  const provider = providerOf(deposit);
  const providerChargeId = provider === 'purincash'
    ? String(deposit.provider_charge_id).slice('purincash:'.length)
    : String(deposit.provider_charge_id);
  let response, raw, charge;
  if (provider === 'purincash') {
    const key = process.env.PURINCASH_API_KEY;
    if (!key) throw Error('Purin.Cash não configurada');
    response = await fetch('https://api.purin.cash/v1/charges/' + encodeURIComponent(providerChargeId), {
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    raw = await response.json().catch(() => ({}));
    charge = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
    const returnedId = charge?.paymentId || charge?.id;
    if (!response.ok) throw Error('Falha ao consultar depósito na Purin.Cash');
    if (String(returnedId) !== providerChargeId ||
        !Number.isSafeInteger(Number(charge?.amountCents)) ||
        Number(charge.amountCents) !== Number(deposit.charge_cents)) {
      throw Error('Valor ou identificador divergente na Purin.Cash; depósito bloqueado');
    }
  } else {
    const key = process.env.ECLIPSE_API_KEY;
    if (!key) throw Error('EclipsePay não configurada');
    response = await fetch('https://eclipsepaybr.com/v1/charges/' + encodeURIComponent(providerChargeId), {
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    raw = await response.json().catch(() => ({}));
    charge = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
    if (!response.ok) throw Error('Falha ao conferir depósito na EclipsePay');
    if (String(charge?.id) !== providerChargeId ||
        !Number.isSafeInteger(charge.amountCents) || charge.amountCents !== Number(deposit.charge_cents)) {
      throw Error('Valor ou identificador divergente; depósito bloqueado');
    }
  }

  if (!['paid','completed','approved','succeeded'].includes(String(charge?.status || '').toLowerCase())) {
    return 'pending';
  }
  const { data, error } = await db.rpc('kaneki_wallet_credit_deposit', {
    p_deposit_id: deposit.id,
    p_charge_id: String(deposit.provider_charge_id),
    p_charge_cents: Number(deposit.charge_cents)
  });
  if (error) throw Error('Falha ao creditar depósito: ' + error.message);
  return data?.status || 'pending';
}
