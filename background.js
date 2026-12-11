import {
  CAPTCHA_BACKOFF_MINUTES,
  COUPONS_URL,
  MAX_CAPTCHA_ALERTS,
  PAGES,
  alertUrlFrom,
  getConfig,
  nextRunAt,
} from './config.js';
import { analyzeVouchersResponse, countRawVouchers } from './parser.js';

/**
 * Mesmo fluxo do buboflow-shopee-cupons, só que no Chrome da pessoa (sessão e IP de casa):
 *
 * 1. No horário da agenda (config.js), recarrega a aba de cupons (ou abre uma, fixada).
 * 2. O content script repassa CADA lote de cupons que a página carrega.
 * 3. Depois do 1º lote, espera ficar 8 s sem lote novo (no máximo 25 s); página sem nenhum
 *    lote 25 s depois de carregar (no máximo 75 s carregando) fica "sem cupons" e a coleta segue.
 * 4. Pausa de 3–7 s e abre a próxima página (config.js → PAGES) na mesma aba: Cupons,
 *    Super Ofertas e Espaço Tecnologia. Repete 3 e 4 até a última.
 * 5. Lote com `error` (ex.: 90309999) = recusado pelo anti-bot; se todos vierem assim é
 *    BLOQUEIO e nada é enviado. Página caiu em /verify/ ou login = CAPTCHA (resolva na aba).
 * 6. Junta os cupons das páginas (sem repetir), filtra com as mesmas regras (parser.js) e
 *    envia tudo de uma vez para o Buboflow (timeout de 20 s).
 *
 * Coleta que falha NÃO envia nada: o backend só altera os cupons que vêm no lote.
 *
 * Captcha/bloqueio: as coletas agendadas pausam (15 min, 30 min, depois 60 min) em vez de
 * insistir a cada 5 min no captcha aberto, e um e-mail de alerta sai pelo backend (no máximo
 * MAX_CAPTCHA_ALERTS por ocorrência). Coleta OK zera a pausa e a contagem de alertas.
 *
 * Página sem nenhum cupom não trava a coleta: o Chrome suspende o service worker depois de
 * ~30 s sem eventos (e a página sem cupons não manda nenhum), então durante a coleta ele é
 * mantido acordado (keepalive); o tempo da página é contado em memória e por alarme; e a coleta
 * tem um limite total — passou dele, envia o que já tiver. Coleta perdida (o Chrome suspendeu
 * mesmo assim) é encerrada ao acordar, para o painel não ficar em "Coletando…" para sempre.
 */

const TAG = '[bubo-cupons][bg]';
const ALARM_NAME = 'coletar-cupons';
const PAGE_TIMEOUT_ALARM = 'coleta-timeout';
/** Depois do 1º lote: para quando ficar este tempo sem lote novo… */
const MORE_BATCHES_IDLE_MS = 8_000;
/** …ou este limite total depois do 1º lote. */
const MORE_BATCHES_MAX_MS = 25_000;
/**
 * Página sem nenhum lote em 25 s DEPOIS DE CARREGAR = sem cupons (segue para a próxima). Conta
 * do fim do carregamento, não da abertura: no celular (ex.: Yandex, rede móvel) a página demora
 * mais para carregar e os 10 s acabavam antes do 1º lote — a coleta dava "timeout" nas 3.
 * Em computador mais antigo a página também demora a montar e pedir os cupons depois do
 * "carregou": por isso 25 s (antes 10 s) e 75 s de carregamento (antes 45 s).
 * Enquanto não termina de carregar, espera no máximo PAGE_LOAD_MAX_MS. O alarme de reserva do
 * Chrome tem mínimo de 30 s, então quem conta é o timer em memória (a extensão fica acordada).
 */
const PAGE_TIMEOUT_MS = 25_000;
const PAGE_LOAD_MAX_MS = 75_000;
/** Pausa entre uma página e a próxima (como quem navega). */
const BETWEEN_PAGES_MS = [3_000, 7_000];
const POST_TIMEOUT_MS = 20_000;
/** Atraso aleatório no início das coletas agendadas. */
const SCHEDULE_JITTER_MS = 20_000;
/** Limite total da coleta (3 páginas no pior caso ≈ 4 min): passou, envia o que já tiver. */
const RUN_MAX_MS = 4.5 * 60_000;
const RUN_MAX_ALARM = 'coleta-limite';
/** Chamada à API do Chrome a cada 20 s: mantém o service worker acordado durante a coleta. */
const KEEPALIVE_MS = 20_000;
const CAPTCHA_URL = /\/verify\/|captcha|\/buyer\/login|\/login\?/i;
/** Histórico de coletas (painel): guarda os últimos 3 dias, no máximo 1000 coletas. */
const HISTORY_KEY = 'history';
const HISTORY_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const HISTORY_MAX = 1000;

/** Coleta em andamento (memória do service worker). */
let run = null;

// ------------------------------------------------------------------ agenda

chrome.runtime.onInstalled.addListener(scheduleNext);
chrome.runtime.onStartup.addListener(scheduleNext);
// Service worker acordou sem alarme (ex.: extensão recarregada): reagenda.
chrome.alarms.get(ALARM_NAME).then((a) => {
  if (!a) scheduleNext();
});
// Acordou com uma coleta "em andamento" que não está na memória: ela se perdeu (o Chrome
// suspendeu a extensão no meio). Encerra, senão o painel fica em "Coletando…" para sempre.
recoverLostRun();

async function recoverLostRun() {
  if (run) return;
  const { status } = await chrome.storage.local.get('status');
  if (!status?.running || run) return; // `run`: uma coleta nova começou enquanto lia
  await chrome.alarms.clear(PAGE_TIMEOUT_ALARM);
  await chrome.alarms.clear(RUN_MAX_ALARM);
  await setStatus({
    running: false,
    progress: '',
    lastStatus: 'ERROR',
    lastResult: `coleta interrompida (${status.progress || 'sem progresso'}): o Chrome suspendeu a extensão; a próxima roda no horário`,
    lastStatusAt: new Date().toISOString(),
  });
  console.warn(TAG, 'coleta perdida encerrada', status.progress);
}

async function scheduleNext() {
  const when = nextRunAt(await getConfig());
  await chrome.alarms.clear(ALARM_NAME);
  if (when == null) {
    await setStatus({ nextRunAt: null });
    console.debug(TAG, 'agenda vazia: só "Coletar agora"');
    return;
  }
  await chrome.alarms.create(ALARM_NAME, { when });
  await setStatus({ nextRunAt: new Date(when).toISOString() });
  console.debug(TAG, 'próxima coleta', new Date(when).toLocaleString('pt-BR'));
}

// Agenda mudou no popup: refaz o próximo horário na hora.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.config) scheduleNext();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    await scheduleNext(); // agenda a próxima antes: uma coleta que falhe não para a agenda
    const { captcha } = await chrome.storage.local.get('captcha');
    if (captcha?.pausedUntil && Date.parse(captcha.pausedUntil) > Date.now()) {
      console.debug(TAG, `coleta agendada pulada: pausa por captcha até ${captcha.pausedUntil}`);
      return;
    }
    // Começa 0–20 s depois do horário: sempre no segundo exato tem cara de robô.
    await sleep(Math.random() * SCHEDULE_JITTER_MS);
    runCollection('agendada');
  }
  if (alarm.name === PAGE_TIMEOUT_ALARM) {
    if (!run) return recoverLostRun();
    if (!currentPage()?.batches) finishPage();
  }
  if (alarm.name === RUN_MAX_ALARM) {
    if (!run) return recoverLostRun();
    report(`passou de ${RUN_MAX_MS / 60_000} min: enviando o que já foi coletado`);
    finalizeBatches();
  }
});

let keepAlive = null;
function startKeepAlive() {
  clearInterval(keepAlive);
  keepAlive = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), KEEPALIVE_MS);
}
function stopKeepAlive() {
  clearInterval(keepAlive);
  keepAlive = null;
}

/** Tempo da página: em memória (preciso) e por alarme (se o service worker reiniciar). */
// Já carregou (ex.: carregou enquanto a troca de página era conferida): só os PAGE_TIMEOUT_MS.
async function startPageTimeout(ms = currentPage()?.loaded ? PAGE_TIMEOUT_MS : PAGE_LOAD_MAX_MS) {
  clearTimeout(run.pageTimer);
  const current = run;
  const pageIndex = run.pageIndex;
  run.pageTimer = setTimeout(() => {
    if (run === current && run.pageIndex === pageIndex && !currentPage()?.batches) finishPage();
  }, ms);
  await chrome.alarms.create(PAGE_TIMEOUT_ALARM, { when: Date.now() + ms });
}

// ------------------------------------------------------------------ coleta

async function runCollection(trigger) {
  if (run) {
    console.debug(TAG, `coleta ${trigger} ignorada: já tem uma em andamento`);
    return { ok: false, reason: 'running' };
  }
  run = newRun(trigger);
  startKeepAlive();
  await chrome.alarms.create(RUN_MAX_ALARM, { when: Date.now() + RUN_MAX_MS });
  try {
    run.tabId = await openCollectorTab(COUPONS_URL);
  } catch (e) {
    await finish('ERROR', `não abriu a aba da Shopee: ${e.message}`);
    return { ok: false, reason: 'tab' };
  }
  await chrome.storage.local.set({ collectorTabId: run.tabId });
  await startPageTimeout();
  await setStatus({ lastRunAt: new Date().toISOString(), lastTrigger: trigger, running: true });
  report(`coleta ${trigger}: carregando ${PAGES[0].label}…`);
  return { ok: true };
}

function currentPage() {
  return run?.pages[run.pageIndex];
}

// ------------------------------------------------------------------ aba

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pathOf = (url) => {
  try {
    return new URL(url).pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
};
const samePage = (a, b) => !!a && pathOf(a) === pathOf(b);

/**
 * Aba da coleta: a que já está nos cupons; senão a guardada; senão qualquer aba numa das
 * páginas (config.js → PAGES). No celular (ex.: Yandex) o navegador descarrega a aba em segundo
 * plano e ela volta com OUTRO id — o guardado não existe mais e a aba ficava parada na última
 * página da coleta anterior.
 */
async function findCollectorTab() {
  const tabs = await chrome.tabs.query({ url: PAGES.map((p) => `${p.url}*`) }).catch(() => []);
  const onCoupons = tabs.find((t) => samePage(t.url, COUPONS_URL));
  if (onCoupons) return onCoupons;
  const { collectorTabId } = await chrome.storage.local.get('collectorTabId');
  const saved = collectorTabId ? await chrome.tabs.get(collectorTabId).catch(() => null) : null;
  return saved ?? tabs[0] ?? null;
}

/** Abre `url` na aba da coleta (achada ou nova); devolve o id da aba. */
async function openCollectorTab(url) {
  const tab = await findCollectorTab();
  if (tab) {
    // Antes de navegar: o "terminou de carregar" da aba pode chegar antes da troca ser conferida.
    if (run) run.tabId = tab.id;
    try {
      await navigateTab(tab.id, url);
      return tab.id;
    } catch (e) {
      console.warn(TAG, `aba ${tab.id} não abriu ${url} (${e.message}): abrindo outra`);
    }
  }
  let created;
  try {
    created = await chrome.tabs.create({ url, active: false, pinned: true });
  } catch {
    // Navegador de celular sem aba fixada.
    created = await chrome.tabs.create({ url, active: false });
  }
  if (run) run.tabId = created.id;
  return created.id;
}

/**
 * Leva a aba para `url` (já nela: recarrega) e confere se foi. Alguns navegadores de celular
 * ignoram o tabs.update numa aba em segundo plano: aí pede para a própria página navegar
 * (content.js). Não foi de jeito nenhum: erro.
 */
async function navigateTab(tabId, url) {
  const tab = await chrome.tabs.get(tabId);
  if (samePage(tab.pendingUrl || tab.url, url)) {
    await chrome.tabs.reload(tabId);
    return;
  }
  await chrome.tabs.update(tabId, { url });
  if (await landedOn(tabId, url)) return;
  await chrome.tabs.sendMessage(tabId, { type: 'bubo-navigate', url }).catch(() => {});
  if (await landedOn(tabId, url)) return;
  throw new Error('a aba não trocou de página');
}

/** A aba chegou (ou está indo) para `url` em até 5 s? */
async function landedOn(tabId, url, ms = 5_000) {
  for (let waited = 0; waited < ms; waited += 500) {
    await sleep(500);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    if (samePage(tab.pendingUrl || tab.url, url)) return true;
  }
  return false;
}

/** URL da aba é da página em andamento? (lote atrasado da página anterior não conta) */
function isCurrentPageUrl(pageUrl) {
  const page = currentPage();
  if (!page || !pageUrl) return false;
  try {
    return new URL(pageUrl).pathname.replace(/\/+$/, '') === new URL(page.url).pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
}

function newRun(trigger) {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    trigger,
    tabId: null,
    startedAt: Date.now(),
    batches: [],
    // Uma por página de config.js → PAGES: lotes recebidos e as chamadas que trouxeram cupons.
    pages: PAGES.map((p) => ({ ...p, batches: 0, endpoints: [] })),
    pageIndex: 0,
    pagePayloads: PAGES.map(() => []),
    firstAt: 0,
    timer: null,
    pageTimer: null,
    finalizing: false,
    rawCount: null,
    coupons: [],
    ignored: [],
    summary: null,
  };
}

/** Cada lote que a página carregou (content.js). */
function onBatch(payload, tabId, pageUrl, endpoint) {
  // Fora de uma coleta (a Shopee rebusca sozinha) ou lote atrasado de outra página: ignora.
  if (!run || run.finalizing || tabId !== run.tabId || !isCurrentPageUrl(pageUrl)) return;
  const now = Date.now();
  const page = currentPage();
  run.batches.push(payload);
  run.pagePayloads[run.pageIndex].push(payload);
  page.batches++;
  const path = String(endpoint || '').replace(/^https?:\/\/[^/]+/, '').split('?')[0];
  if (path && !page.endpoints.includes(path)) page.endpoints.push(path);
  if (!run.firstAt) run.firstAt = now;
  report(`${page.label}: ${page.batches} lote(s) de cupons recebido(s)…`);
  clearTimeout(run.timer);
  const wait = Math.min(MORE_BATCHES_IDLE_MS, Math.max(0, MORE_BATCHES_MAX_MS - (now - run.firstAt)));
  run.timer = setTimeout(finishPage, wait);
}

/** Terminou a página atual: abre a próxima (depois de uma pausa) ou fecha a coleta. */
async function finishPage() {
  if (!run || run.finalizing) return;
  clearTimeout(run.timer);
  clearTimeout(run.pageTimer);
  await chrome.alarms.clear(PAGE_TIMEOUT_ALARM);
  const done = currentPage();
  if (done && !done.batches) {
    report(
      done.loaded
        ? `${done.label}: nenhum cupom ${PAGE_TIMEOUT_MS / 1000} s depois de carregar`
        : `${done.label}: a página não terminou de carregar em ${PAGE_LOAD_MAX_MS / 1000} s`,
    );
  }
  if (run.pageIndex >= run.pages.length - 1) return finalizeBatches();

  const current = run;
  const [min, max] = BETWEEN_PAGES_MS;
  await new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));
  if (run !== current || run.finalizing) return; // a coleta acabou na pausa (ex.: captcha)
  run.pageIndex++;
  run.firstAt = 0;
  const next = currentPage();
  try {
    await navigateTab(run.tabId, next.url);
  } catch (e) {
    return finish('ERROR', `não abriu ${next.label}: ${e.message}`);
  }
  await startPageTimeout();
  report(`carregando ${next.label}…`);
}

/** "Cupons 3 lotes · Super Ofertas 1 lote · Espaço Tecnologia sem cupons" */
function pagesSummary(r) {
  return r.pages
    .map((p) => `${p.label} ${p.batches ? `${p.batches} lote${p.batches > 1 ? 's' : ''}` : 'sem cupons'}`)
    .join(' · ');
}

async function finalizeBatches() {
  // Uma vez só (fim normal e limite total podem chegar juntos); lotes depois disso não contam.
  if (!run || run.finalizing) return;
  run.finalizing = true;
  clearTimeout(run.timer);
  clearTimeout(run.pageTimer);
  const payloads = run.batches.filter((p) => p && typeof p === 'object');
  if (!payloads.length) {
    return finish('TIMEOUT', `nenhuma página devolveu cupons (${pagesSummary(run)})`);
  }
  // Um lote recusado (anti-bot) com outro bom: fica com os bons; todos recusados = bloqueio.
  // A Shopee responde 200 mas com `error` (ex.: 90309999): não é "0 cupons", é bloqueio.
  const isOk = (p) => p && typeof p === 'object' && !p.error;
  const ok = payloads.filter(isOk);
  if (!ok.length) {
    return finish('BLOCKED', `a Shopee recusou a chamada (error ${payloads[0]?.error ?? '?'})`);
  }
  const merged = { batches: ok };
  await chrome.storage.local.set({
    lastRawVouchers: { at: new Date().toISOString(), batches: payloads.length, payload: merged },
  });
  const rawCount = countRawVouchers(merged);
  // Analisa por página para saber de onde veio cada cupom (só para o painel; não vai à API).
  const couponsById = new Map();
  const ignoredById = new Map();
  run.pages.forEach((page, i) => {
    const { coupons, ignored } = analyzeVouchersResponse({ batches: run.pagePayloads[i].filter(isOk) });
    for (const c of coupons) {
      const prev = couponsById.get(c.externalId);
      couponsById.set(c.externalId, {
        ...c,
        pages: [...(prev?.pages || []), page.label],
        // Página onde resgatar: a 1ª em que apareceu (a de cupons vem primeiro em PAGES).
        sourcePage: prev?.sourcePage ?? page.source,
      });
    }
    for (const c of ignored) {
      const prev = ignoredById.get(c.externalId);
      ignoredById.set(c.externalId, { ...c, pages: [...(prev?.pages || []), page.label] });
    }
  });
  for (const id of couponsById.keys()) ignoredById.delete(id);
  const coupons = [...couponsById.values()];
  const ignored = [...ignoredById.values()];
  await chrome.storage.local.set({ lastCoupons: coupons, lastIgnored: ignored });
  Object.assign(run, { rawCount, coupons, ignored });

  if (!coupons.length) {
    return finish('OK', `nenhum cupom no escopo (${rawCount} na Shopee) · ${pagesSummary(run)}`, { lastSentCount: 0 });
  }
  const sent = await sendToBackend(coupons.map(({ pages, ...c }) => c)); // sourcePage vai junto
  if (!sent.ok) return finish('SEND_ERROR', sent.error);
  const s = sent.body || {};
  run.summary = s;
  return finish(
    'OK',
    `enviados ${coupons.length} de ${rawCount}: novos ${s.created ?? 0}, atualizados ${
      (s.updated ?? 0) + (s.reactivated ?? 0)
    }, expirados ${s.expired ?? 0}, ignorados ${s.skipped ?? 0} · ${pagesSummary(run)}`,
    { lastSentCount: coupons.length },
  );
}

async function finish(status, message, extra = {}) {
  const finished = run;
  if (run) {
    clearTimeout(run.timer);
    clearTimeout(run.pageTimer);
  }
  run = null;
  stopKeepAlive();
  await chrome.alarms.clear(RUN_MAX_ALARM);
  if (finished) await saveHistory(finished, status, message).catch((e) => console.warn(TAG, 'histórico', e));
  await chrome.alarms.clear(PAGE_TIMEOUT_ALARM);
  const now = new Date().toISOString();
  await setStatus({
    running: false,
    progress: '',
    lastStatus: status,
    lastResult: message,
    lastStatusAt: now,
    ...(status === 'OK' ? { lastSuccessAt: now } : {}),
    ...extra,
  });
  // Selo no ícone: "!" quando precisa da pessoa (captcha/bloqueio), "x" outros erros.
  const badge = status === 'OK' ? '' : status === 'CAPTCHA' || status === 'BLOCKED' ? '!' : 'x';
  await chrome.action.setBadgeText({ text: badge });
  if (badge) await chrome.action.setBadgeBackgroundColor({ color: badge === '!' ? '#d93025' : '#f29900' });
  console.debug(TAG, status, message);
  await updateCaptchaState(status, message).catch((e) => console.warn(TAG, 'alerta de captcha', e));
}

// ------------------------------------------------------------------ captcha: pausa e alerta

/**
 * Estado em `captcha` (storage): falhas seguidas, pausa das agendadas e alertas enviados.
 * Captcha/bloqueio: pausa crescente (CAPTCHA_BACKOFF_MINUTES) e um e-mail, até
 * MAX_CAPTCHA_ALERTS. OK: zera tudo (a próxima ocorrência manda os alertas de novo).
 * Outros erros (timeout, envio) não mexem nesse estado.
 */
async function updateCaptchaState(status, message) {
  const { captcha: prev = {} } = await chrome.storage.local.get('captcha');
  if (status === 'OK') {
    if (prev.failures || prev.alertsSent || prev.pausedUntil) {
      await chrome.storage.local.set({ captcha: { failures: 0, alertsSent: 0, pausedUntil: null } });
      console.debug(TAG, 'coleta OK: pausa e alertas de captcha zerados');
    }
    return;
  }
  if (status !== 'CAPTCHA' && status !== 'BLOCKED') return;

  const failures = (prev.failures || 0) + 1;
  const pauseMin = CAPTCHA_BACKOFF_MINUTES[Math.min(failures, CAPTCHA_BACKOFF_MINUTES.length) - 1];
  const next = {
    failures,
    alertsSent: prev.alertsSent || 0,
    pausedUntil: new Date(Date.now() + pauseMin * 60_000).toISOString(),
    lastAlertError: null,
  };
  if (next.alertsSent < MAX_CAPTCHA_ALERTS) {
    const sent = await sendCaptchaAlert(status, message, next.alertsSent + 1);
    if (sent.ok) next.alertsSent++;
    else next.lastAlertError = sent.error;
  }
  await chrome.storage.local.set({ captcha: next });
  console.debug(TAG, `captcha #${failures}: agendadas pausadas por ${pauseMin} min; alertas ${next.alertsSent}/${MAX_CAPTCHA_ALERTS}`);
}

/** Pede ao backend o e-mail de alerta (o SMTP e os destinatários ficam lá). */
async function sendCaptchaAlert(status, message, alertNumber) {
  const config = await getConfig();
  const url = alertUrlFrom(config.backendUrl);
  if (!config.siteToken || !url) return { ok: false, error: 'URL do backend ou token não configurados' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-site-token': config.siteToken },
      body: JSON.stringify({
        deviceName: config.deviceName?.trim() || 'dispositivo sem nome',
        status,
        message: String(message || '').slice(0, 500),
        alertNumber,
        maxAlerts: MAX_CAPTCHA_ALERTS,
      }),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: `API respondeu ${res.status}` };
    if (!body.sent) return { ok: false, error: 'o backend não enviou o e-mail (veja COUPON_EXTENSION_ALERT_EMAILS / SMTP)' };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'API não respondeu' : `falha de rede: ${e.message}` };
  } finally {
    clearTimeout(timer);
  }
}

/** Uma linha do histórico (mesmos campos do painel do buboflow-shopee-cupons). */
async function saveHistory(r, status, message) {
  const s = r.summary || {};
  const entry = {
    id: r.id,
    trigger: r.trigger,
    startedAt: new Date(r.startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - r.startedAt,
    status,
    message,
    batches: r.batches.length,
    pages: r.pages.map(({ label, batches, endpoints }) => ({ label, batches, endpoints })),
    rawCount: r.rawCount,
    couponsCount: r.rawCount == null ? null : r.coupons.length,
    created: r.summary ? s.created ?? 0 : null,
    updated: r.summary ? (s.updated ?? 0) + (s.reactivated ?? 0) : null,
    expired: r.summary ? s.expired ?? 0 : null,
    skipped: r.summary ? s.skipped ?? 0 : null,
    // Cupons só de coleta que leu a página (OK ou falha no envio), como no servidor.
    coupons: status === 'OK' || status === 'SEND_ERROR' ? r.coupons : [],
    ignored: status === 'OK' || status === 'SEND_ERROR' ? r.ignored : [],
  };
  const { [HISTORY_KEY]: list = [] } = await chrome.storage.local.get(HISTORY_KEY);
  const cutoff = Date.now() - HISTORY_RETENTION_MS;
  const next = [entry, ...list.filter((h) => Date.parse(h.startedAt) >= cutoff)].slice(0, HISTORY_MAX);
  await chrome.storage.local.set({ [HISTORY_KEY]: next });
}

// Página da coleta caiu em captcha/login: avisa (a pessoa resolve na própria aba).
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!run || tabId !== run.tabId) return;
  if (changeInfo.url && CAPTCHA_URL.test(changeInfo.url)) {
    finish('CAPTCHA', 'a Shopee pediu captcha/login: resolva na aba da Shopee e clique em "Coletar agora"');
    return;
  }
  // Página da coleta terminou de carregar: daqui a PAGE_TIMEOUT_MS sem lote, ela fica "sem cupons".
  const page = currentPage();
  if (changeInfo.status === 'complete' && page && !page.loaded && !page.batches && !run.finalizing) {
    if (!isCurrentPageUrl(tab?.url || changeInfo.url)) return;
    page.loaded = true;
    startPageTimeout(PAGE_TIMEOUT_MS);
  }
});

// ------------------------------------------------------------------ envio

async function sendToBackend(coupons) {
  const config = await getConfig();
  if (!config.siteToken) return { ok: false, error: 'token não configurado (abra o popup)' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    const res = await fetch(config.backendUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-site-token': config.siteToken },
      body: JSON.stringify({ coupons }),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: `API do Buboflow respondeu ${res.status}: ${JSON.stringify(body).slice(0, 200)}` };
    }
    return { ok: true, body };
  } catch (e) {
    const error =
      e.name === 'AbortError' ? `API do Buboflow não respondeu em ${POST_TIMEOUT_MS / 1000}s` : `falha de rede: ${e.message}`;
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ mensagens

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'voucher-batch') {
    onBatch(msg.payload, sender.tab?.id, msg.pageUrl || sender.tab?.url, msg.endpoint);
    return;
  }
  if (msg?.type === 'collect-status') {
    if (run) report(msg.text);
    return;
  }
  if (msg?.type === 'run-now') {
    runCollection('manual').then(sendResponse);
    return true;
  }
  if (msg?.type === 'clear-history') {
    chrome.storage.local.set({ [HISTORY_KEY]: [] }).then(() => sendResponse({ ok: true }));
    return true;
  }
});

function report(text) {
  console.debug(TAG, text);
  setStatus({ progress: text }).catch(() => {});
}

async function setStatus(patch) {
  const { status } = await chrome.storage.local.get('status');
  await chrome.storage.local.set({ status: { ...(status || {}), ...patch } });
}
