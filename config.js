// Configuração da extensão. A URL do backend e o token (x-site-token / BUBOFLOW_SITE_TOKEN)
// ficam salvos em chrome.storage e são editados pelo popup — estes são só os padrões.
export const DEFAULT_CONFIG = {
  // Endpoint do backend que recebe os cupons em lote.
  backendUrl: 'https://api.buboflow.com.br/public/coupons/automatic/bulk',
  // Mesmo valor de BUBOFLOW_SITE_TOKEN no backend. Preencha pelo popup, não deixe fixo aqui.
  siteToken: '',
};

// Página de cupons da Shopee que a extensão lê.
export const COUPONS_URL = 'https://shopee.com.br/m/cupom-de-desconto';

/**
 * Agenda (horário de Brasília): de 5 em 5 minutos a partir do minuto 1 (:01, :06, :11, :16…).
 * Isso já inclui os horários fixos em que a Shopee costuma soltar cupons — 00:01, 09:01,
 * 12:01, 16:01 e 20:01 — e, como as rodadas caem sempre no :01/:06, nenhuma está em andamento
 * no :01 desses horários. (No buboflow-shopee-cupons: COLLECT_CRON="1-59/5 * * * *".)
 */
export const EVERY_MINUTES = 5;
export const FIRST_MINUTE = 1;
export const SCHEDULE_LABEL =
  'de 5 em 5 min (:01, :06, :11…), incluindo 00:01, 09:01, 12:01, 16:01 e 20:01';

/** Brasília não tem horário de verão desde 2019: UTC−3 fixo. */
const BRT_OFFSET_MS = 3 * 60 * 60 * 1000;

/** Próximo horário da agenda (timestamp), a partir do minuto seguinte a `from`. */
export function nextRunAt(from = Date.now()) {
  let t = Math.floor(from / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 24 * 60; i++, t += 60_000) {
    const m = new Date(t - BRT_OFFSET_MS).getUTCMinutes();
    if (m % EVERY_MINUTES === FIRST_MINUTE) return t;
  }
  return from + EVERY_MINUTES * 60_000;
}

// Lê a config efetiva (padrões + o que estiver salvo no storage).
export async function getConfig() {
  const saved = await chrome.storage.local.get('config');
  return { ...DEFAULT_CONFIG, ...(saved.config || {}) };
}
