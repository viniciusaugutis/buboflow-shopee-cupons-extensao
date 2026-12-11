// Configuração da extensão. Ficam salvos em chrome.storage e são editados pelo popup — estes
// são só os padrões (a agenda padrão é a de sempre: de 5 em 5 min a partir do :01, incluindo
// os horários fixos em que a Shopee solta cupons).
export const DEFAULT_CONFIG = {
  // Endpoint do backend que recebe os cupons em lote.
  backendUrl: 'https://api.buboflow.com.br/public/coupons/automatic/bulk',
  // Mesmo valor de BUBOFLOW_SITE_TOKEN no backend. Preencha pelo popup, não deixe fixo aqui.
  siteToken: '',
  // Nome deste dispositivo: vai no assunto e no texto do e-mail de alerta de captcha.
  deviceName: '',
  // Horários fixos (Brasília), "HH:MM" separados por vírgula. Rodam mesmo fora do intervalo.
  fixedTimes: '00:01,09:01,12:01,16:01,20:01',
  // Coleta de X em X minutos, contando a partir de 00:01 (5 → :01, :06, :11…). 0 = só os fixos.
  intervalMinutes: 5,
};

/**
 * Páginas da Shopee lidas em cada coleta, nesta ordem, na mesma aba (com uma pausa entre elas).
 * Todas são "microsites" que carregam cupons; os cupons das páginas são juntados (sem repetir)
 * e enviados de uma vez. Para parar de ler uma página, é só tirá-la daqui (e do manifest.json).
 * `source` vai para o Buboflow (`sourcePage`): é por ele que o cupom de Super Ofertas / Espaço
 * Tecnologia ganha o link de resgate da própria página (convertido para o afiliado do segmento).
 */
export const PAGES = [
  { key: 'cupons', source: 'COUPONS', label: 'Cupons', url: 'https://shopee.com.br/m/cupom-de-desconto' },
  { key: 'super-ofertas', source: 'SUPER_OFFERS', label: 'Super Ofertas', url: 'https://shopee.com.br/m/super-ofertas' },
  { key: 'tecnologia', source: 'TECH', label: 'Espaço Tecnologia', url: 'https://shopee.com.br/m/espaco-tecnologia' },
];

// Primeira página (a aba da coleta abre nela).
export const COUPONS_URL = PAGES[0].url;

/**
 * Agenda (horário de Brasília), configurável no popup: os horários fixos (`fixedTimes`) mais
 * uma coleta de X em X minutos (`intervalMinutes`) contada a partir de 00:01 — com 5, dá
 * :01, :06, :11, :16… (o mesmo de antes). Intervalo 0 = só os horários fixos.
 * (No buboflow-shopee-cupons: COLLECT_CRON="1-59/5 * * * *".)
 */
const INTERVAL_START_MINUTE = 1; // 00:01
const MINUTES_PER_DAY = 24 * 60;

/** Brasília não tem horário de verão desde 2019: UTC−3 fixo. */
const BRT_OFFSET_MS = 3 * 60 * 60 * 1000;

/**
 * "00:01, 9:01,12:01" → minutos do dia [1, 541, 721]. Devolve também os itens inválidos, para
 * o popup avisar em vez de ignorar calado.
 */
export function parseFixedTimes(text) {
  const minutes = new Set();
  const invalid = [];
  for (const raw of String(text ?? '').split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const m = /^(\d{1,2}):(\d{2})$/.exec(item);
    const h = m ? Number(m[1]) : NaN;
    const min = m ? Number(m[2]) : NaN;
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) minutes.add(h * 60 + min);
    else invalid.push(item);
  }
  return { minutes: [...minutes].sort((a, b) => a - b), invalid };
}

/** Intervalo válido em minutos (inteiro de 0 a 1440); inválido → null. */
export function parseIntervalMinutes(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= MINUTES_PER_DAY ? n : null;
}

const pad = (n) => String(n).padStart(2, '0');
const fmtMinute = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

/** Texto da agenda para o popup/painel. */
export function scheduleLabel(config) {
  const { minutes } = parseFixedTimes(config.fixedTimes);
  const interval = parseIntervalMinutes(config.intervalMinutes) ?? 0;
  const parts = [];
  if (interval > 0) {
    const first = [0, 1, 2].map((i) => INTERVAL_START_MINUTE + i * interval).filter((m) => m < MINUTES_PER_DAY);
    parts.push(`de ${interval} em ${interval} min a partir de 00:01 (${first.map(fmtMinute).join(', ')}…)`);
  }
  if (minutes.length) parts.push(`horários fixos ${minutes.map(fmtMinute).join(', ')}`);
  return parts.join(' + ') || 'sem agenda (só "Coletar agora")';
}

/** Próximo horário da agenda (timestamp), a partir do minuto seguinte a `from`; null = nenhum. */
export function nextRunAt(config, from = Date.now()) {
  const fixed = new Set(parseFixedTimes(config.fixedTimes).minutes);
  const interval = parseIntervalMinutes(config.intervalMinutes) ?? 0;
  if (!fixed.size && !interval) return null;
  let t = Math.floor(from / 60_000) * 60_000 + 60_000;
  for (let i = 0; i <= MINUTES_PER_DAY; i++, t += 60_000) {
    const d = new Date(t - BRT_OFFSET_MS);
    const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (fixed.has(minuteOfDay)) return t;
    if (interval && minuteOfDay >= INTERVAL_START_MINUTE && (minuteOfDay - INTERVAL_START_MINUTE) % interval === 0) {
      return t;
    }
  }
  return null;
}

/**
 * Alerta por e-mail quando a coleta cai em captcha/bloqueio: no máximo MAX_CAPTCHA_ALERTS
 * por ocorrência; quando a coleta volta a dar OK, a contagem zera.
 */
export const MAX_CAPTCHA_ALERTS = 3;

/**
 * Depois de um captcha/bloqueio, as coletas AGENDADAS esperam antes de tentar de novo (cada
 * tentativa num captcha ainda aberto é mais um acesso suspeito para a Shopee): 15 min, 30 min
 * e daí em diante 60 min. "Coletar agora" ignora a pausa; um OK acaba com ela.
 */
export const CAPTCHA_BACKOFF_MINUTES = [15, 30, 60];

/** URL do alerta: mesma API da coleta (…/automatic/bulk → …/automatic/alert). */
export function alertUrlFrom(backendUrl) {
  try {
    return new URL('alert', backendUrl).toString();
  } catch {
    return null;
  }
}

// Lê a config efetiva (padrões + o que estiver salvo no storage).
export async function getConfig() {
  const saved = await chrome.storage.local.get('config');
  return { ...DEFAULT_CONFIG, ...(saved.config || {}) };
}
