/**
 * Converte as respostas de cupons das páginas da Shopee (config.js → PAGES) na lista
 * de cupons que a API do Buboflow recebe (POST /public/coupons/automatic/bulk).
 *
 * MESMAS REGRAS do buboflow-shopee-cupons (src/shopee/voucher.parser.ts) — ao mudar uma, mude
 * a outra.
 *
 * Mantém: desconto direto (reward_type 0) de todas as lojas, lojas oficiais e das categorias
 * Tecnologia / Automóveis e Motocicletas / Moda.
 * Ignora: cashback (reward_type ≠ 0), FULL, Nubank/canal exclusivo, "Produtos selecionados",
 * gift cards e outras categorias.
 */

/** A Shopee guarda valores em reais multiplicados por 100000 (45000000 = R$450). */
const MONEY_UNIT = 100000;

/**
 * Uso a partir do qual o cupom conta como esgotado. A Shopee demora a marcar
 * `fully_redeemed`: com 99% usado a página ainda mostra o cupom, mas "Eu quero" responde
 * "Desculpe, este cupom foi totalmente resgatado".
 */
const SOLD_OUT_PERCENTAGE_USED = 99;

/**
 * Todos os cupons da resposta. A página de cupons devolve data[].vouchers[].voucher, mas Super
 * Ofertas / Espaço Tecnologia podem usar outra chamada com outro formato: por isso procura em
 * qualquer lugar da resposta um item { voucher: { voucher_identifier } } ou o próprio voucher
 * ({ voucher_identifier, reward_info }). (Diferente do servidor, que só lê a página de cupons.)
 */
function collectVoucherEntries(payload) {
  const entries = [];
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 10) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (node.voucher && typeof node.voucher === 'object' && node.voucher.voucher_identifier) {
      entries.push(node);
      return;
    }
    if (node.voucher_identifier && node.reward_info) {
      entries.push({ voucher: node });
      return;
    }
    for (const key of Object.keys(node)) walk(node[key], depth + 1);
  };
  walk(payload, 0);
  return entries;
}

/** Esgotado: marcado pela Shopee, desativado, vencido ou com uso ≥ 99%. */
function isSoldOut(quota, time = {}) {
  return Boolean(
    quota?.fully_redeemed ||
      quota?.disabled ||
      time?.has_expired ||
      Number(quota?.percentage_used) >= SOLD_OUT_PERCENTAGE_USED,
  );
}

/** Cupom aceito (objeto), ou o motivo (texto) de ter sido ignorado. */
function mapVoucher(entry) {
  const v = entry.voucher;
  const id = v?.voucher_identifier;
  const reward = v?.reward_info || {};
  const ui = v?.ui_info || {};
  const time = v?.time_info || {};
  const quota = v?.quota_info || {};

  // externalId = promotion_id: estável entre coletas (esgota e volta = mesmo cupom).
  const externalId = id?.promotion_id != null ? String(id.promotion_id) : '';
  if (!externalId) return 'sem identificador da Shopee';

  // Só desconto direto. reward_type 1 = cashback em moedas.
  if (reward.reward_type !== 0) return 'cashback (o desconto volta em moedas)';
  const ignoreReason = ignoreReasonFor(v);
  if (ignoreReason) return ignoreReason;

  const isOfficialStore = Boolean(ui.is_shop_official);
  const category = classifyCategory(ui.icon_text);
  if (category === null) return `categoria fora do escopo ("${String(ui.icon_text ?? '').trim()}")`;
  // Sem categoria e sem ser oficial: só entra se for cupom de todas as lojas.
  if (category === 'NONE' && !isOfficialStore && !isAllStores(ui.icon_text)) {
    return 'não é de todas as lojas, loja oficial nem de categoria do escopo';
  }

  const isPercent = Number(reward.percentage) > 0;
  const discountValue = isPercent ? Number(reward.percentage) : money(reward.value);
  if (!(discountValue > 0)) return 'sem valor de desconto';
  const maxDiscountValue = isPercent && Number(reward.cap) > 0 ? money(reward.cap) : undefined;
  const minimumValue = Number(reward.min_spend) > 0 ? money(reward.min_spend) : undefined;

  return {
    externalId,
    isOfficialStore,
    category,
    status: isSoldOut(quota, time) ? 'EXPIRED' : 'ACTIVE',
    discountType: isPercent ? 'percentual' : 'fixo',
    discountValue,
    ...(maxDiscountValue ? { maxDiscountValue } : {}),
    ...(minimumValue ? { minimumValue } : {}),
    code: '',
    ...(time.start_time ? { startTime: new Date(time.start_time * 1000).toISOString() } : {}),
    ...(time.end_time ? { endTime: new Date(time.end_time * 1000).toISOString() } : {}),
  };
}

function money(raw) {
  return Math.round((Number(raw) / MONEY_UNIT) * 100) / 100;
}

const norm = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

/** FULL, Nubank/canal exclusivo, produtos selecionados, gift cards, cashback: motivo, ou null. */
function ignoreReasonFor(v) {
  const ui = v.ui_info || {};
  const text = norm(
    [
      ui.icon_text,
      ui.sub_icon_text,
      ui.title,
      ...(ui.customised_labels || []),
      ...(ui.display_labels || []),
      ...(ui.customised_product_scope_tags || []),
    ]
      .filter((s) => typeof s === 'string')
      .join(' | '),
  );
  if (/selecionad/.test(text)) return 'produtos selecionados';
  if (/\bfull\b|estoque na shopee/.test(text)) return 'FULL (estoque na Shopee)';
  if (/nubank/.test(text)) return 'exclusivo Nubank';
  if (/gift/.test(text)) return 'gift card';
  if (/cashback|moeda/.test(text)) return 'cashback (o desconto volta em moedas)';
  if (v.exclusive_channel_type && v.exclusive_channel_type !== 0) return 'exclusivo de um canal/meio de pagamento';
  if (ui.shopee_wallet_only) return 'só pagando com a carteira ShopeePay';
  return null;
}

/** Categoria pelo título do card (icon_text). NONE = sem categoria; null = ignorar. */
function classifyCategory(iconText) {
  const t = norm(iconText);
  if (/tecnolog|eletronic/.test(t)) return 'TECH';
  if (/automov|motocic|veicul/.test(t)) return 'AUTO';
  if (/moda|roupa|calcad|vestu/.test(t)) return 'FASHION';
  if (/lojas? oficia|todas as lojas|^cupom$|relampago/.test(t) || !t) return 'NONE';
  return null;
}

function isAllStores(iconText) {
  return /todas as lojas|^cupom$|relampago/.test(norm(iconText));
}

/** Resposta da Shopee → cupons aceitos (dedup por externalId) + ignorados com o motivo. */
export function analyzeVouchersResponse(payload) {
  const byId = new Map();
  const ignoredById = new Map();
  for (const entry of collectVoucherEntries(payload)) {
    const mapped = mapVoucher(entry);
    if (typeof mapped !== 'string') {
      byId.set(mapped.externalId, mapped);
      continue;
    }
    const v = entry.voucher || {};
    const reward = v.reward_info || {};
    const ui = v.ui_info || {};
    const quota = v.quota_info || {};
    const id = String(v.voucher_identifier?.promotion_id ?? '');
    // Cashback guarda o teto em centavos; os demais em reais × 100000.
    const cap =
      Number(reward.cap) > 0 ? (reward.reward_type === 1 ? Number(reward.cap) / 100 : money(reward.cap)) : 0;
    const discount =
      Number(reward.percentage) > 0
        ? `${reward.percentage}%${cap ? ` (até R$${cap.toLocaleString('pt-BR')})` : ''}`
        : `R$${money(reward.value).toLocaleString('pt-BR')}`;
    ignoredById.set(id || `${ignoredById.size}`, {
      externalId: id,
      title: String(ui.icon_text ?? '').trim(),
      discount,
      minimumValue: Number(reward.min_spend) > 0 ? money(reward.min_spend) : null,
      soldOut: isSoldOut(quota),
      isOfficialStore: Boolean(ui.is_shop_official),
      labels: [...(ui.customised_labels || []), ...(ui.display_labels || [])].filter((l) => typeof l === 'string'),
      reason: mapped,
    });
  }
  // Um cupom aceito por outra coleção não aparece como ignorado.
  for (const id of byId.keys()) ignoredById.delete(id);
  return { coupons: [...byId.values()], ignored: [...ignoredById.values()] };
}

/** Cupons distintos na resposta (antes do filtro), para o "X de Y" do status. */
export function countRawVouchers(payload) {
  return new Set(
    collectVoucherEntries(payload).map((e) => String(e?.voucher?.voucher_identifier?.promotion_id ?? '')),
  ).size;
}
