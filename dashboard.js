import { getConfig, scheduleLabel } from './config.js';

// Painel da extensão: mesmo layout do painel do buboflow-shopee-cupons, lendo o histórico que
// o background guarda em chrome.storage.local (`history`).

const $ = (id) => document.getElementById(id);
const PAGE = 50;
let shown = PAGE;
const openRuns = new Set();

const CATEGORY = { NONE: 'Todas as categorias', TECH: 'Tecnologia', AUTO: 'Automóveis e Motos', FASHION: 'Moda' };
const STATUS = {
  OK: ['ok', 'OK'], RUNNING: ['info', 'Coletando'], CAPTCHA: ['bad', 'Captcha'], BLOCKED: ['bad', 'Bloqueado'],
  TIMEOUT: ['warn', 'Timeout'], ERROR: ['bad', 'Erro'], SEND_ERROR: ['bad', 'Erro no envio'],
};
const TRIGGER = { agendada: 'agendada', manual: 'manual' };

const TZ = { timeZone: 'America/Sao_Paulo' };
const fmtDate = (iso) => iso ? new Date(iso).toLocaleString('pt-BR', { ...TZ,
  day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
const fmtTime = (iso) => iso ? new Date(iso).toLocaleTimeString('pt-BR', TZ) : '—';
const fmtDur = (ms) => ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`;
const money = (v) => v == null ? '—' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const num = (v) => v == null ? '—' : String(v);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v; else if (k === 'colspan') node.colSpan = v; else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c instanceof Node ? c : document.createTextNode(c ?? ''));
  return node;
}
const pill = (status) => { const [cls, label] = STATUS[status] || ['info', status || '—']; return el('span', { class: `pill ${cls}` }, label); };
const discount = (c) => c.discountType === 'percentual'
  ? `${c.discountValue}% OFF${c.maxDiscountValue ? ` (até ${money(c.maxDiscountValue)})` : ''}`
  : `${money(c.discountValue)} OFF`;

async function render() {
  const { status = {}, history = [] } = await chrome.storage.local.get(['status', 'history']);

  // Topo e cards
  const live = status.running ? 'RUNNING' : status.lastStatus;
  const [cls, label] = STATUS[live] || ['info', 'Aguardando'];
  $('livePill').className = `pill ${cls}`;
  $('livePill').textContent = status.running ? `Coletando… ${status.progress || ''}` : label;
  $('collectBtn').disabled = !!status.running;

  $('cLastRun').textContent = fmtTime(status.lastRunAt);
  $('cStatus').replaceChildren(status.lastStatus ? pill(status.lastStatus) : '', ' ', status.lastResult || '');
  $('cLastOk').textContent = fmtTime(status.lastSuccessAt);
  $('cLastOkHint').textContent = status.lastSuccessAt ? fmtDate(status.lastSuccessAt) : '';
  $('cNext').textContent = fmtTime(status.nextRunAt);
  getConfig().then((config) => ($('cSchedule').textContent = scheduleLabel(config)));

  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const last24 = history.filter((h) => Date.parse(h.startedAt) >= dayAgo);
  const ok24 = last24.filter((h) => h.status === 'OK').length;
  $('c24h').textContent = `${ok24}/${last24.length} OK`;
  const captcha24 = last24.filter((h) => h.status === 'CAPTCHA' || h.status === 'BLOCKED').length;
  $('c24hHint').textContent = `${last24.length - ok24} falha(s)${captcha24 ? ` · ${captcha24} captcha/bloqueio` : ''}`;

  const needsPerson = status.lastStatus === 'CAPTCHA' || status.lastStatus === 'BLOCKED';
  $('alert').hidden = !needsPerson || status.running;
  $('alert').textContent = needsPerson
    ? 'A Shopee pediu captcha/login ou bloqueou a coleta: resolva na aba da Shopee (fixada) e clique em "Coletar agora".'
    : '';

  // Cupons na vitrine = os da última coleta OK
  const latestOk = history.find((h) => h.status === 'OK');
  $('couponsInfo').textContent = latestOk ? `da coleta de ${fmtDate(latestOk.startedAt)}` : '';
  const body = $('couponsBody');
  body.replaceChildren();
  const current = latestOk?.coupons || [];
  if (!current.length) body.append(el('tr', {}, el('td', { colspan: 7, class: 'empty' }, 'Nenhum cupom capturado ainda.')));
  for (const c of current) {
    body.append(el('tr', {},
      el('td', {}, discount(c)),
      el('td', {}, CATEGORY[c.category] || c.category),
      el('td', {}, c.isOfficialStore ? 'Lojas oficiais' : 'Todas as lojas'),
      el('td', {}, c.status === 'ACTIVE' ? el('span', { class: 'pill ok' }, 'Ativo') : el('span', { class: 'pill warn' }, 'Esgotado')),
      el('td', { class: 'num' }, money(c.minimumValue)),
      el('td', {}, fmtDate(c.endTime)),
      el('td', { class: 'muted' }, c.externalId),
    ));
  }

  // Histórico
  const runs = $('runsBody');
  runs.replaceChildren();
  if (!history.length) runs.append(el('tr', {}, el('td', { colspan: 10, class: 'empty' }, 'Nenhuma coleta ainda.')));
  for (const run of history.slice(0, shown)) {
    const tr = runRow(run);
    runs.append(tr);
    if (openRuns.has(run.id)) tr.after(detailRow(run));
  }
  $('runsInfo').textContent = `${history.length} coleta(s) nos últimos 3 dias`;
  $('moreBtn').hidden = shown >= history.length;
}

function runRow(run) {
  const tr = el('tr', { class: 'run', title: 'Clique para ver os cupons pegos e os ignorados' },
    el('td', {}, fmtDate(run.startedAt)),
    el('td', {}, TRIGGER[run.trigger] || run.trigger),
    el('td', {}, pill(run.status)),
    el('td', { class: 'num' }, fmtDur(run.durationMs)),
    el('td', { class: 'num' }, run.rawCount == null ? '—' : `${run.rawCount} / ${num(run.couponsCount)}`),
    el('td', { class: 'num' }, num(run.created)),
    el('td', { class: 'num' }, num(run.updated)),
    el('td', { class: 'num' }, num(run.expired)),
    el('td', { class: 'num' }, num(run.skipped)),
    el('td', { class: 'msg' }, run.message || ''),
  );
  tr.addEventListener('click', () => {
    const next = tr.nextElementSibling;
    if (next && next.classList.contains('detail')) { next.remove(); openRuns.delete(run.id); return; }
    openRuns.add(run.id);
    tr.after(detailRow(run));
  });
  return tr;
}

function detailRow(run) {
  const coupons = run.coupons || [];
  const ignored = run.ignored || [];
  const readPage = run.status === 'OK' || run.status === 'SEND_ERROR';
  const list = coupons.length
    ? el('ul', { class: 'list' }, ...coupons.map((c) => el('li', {},
        `${discount(c)} · mín. ${money(c.minimumValue)} · ${CATEGORY[c.category] || c.category}`,
        c.isOfficialStore ? ' · oficial' : '', c.status === 'EXPIRED' ? ' · esgotado' : '',
        c.pages && c.pages.length ? ` · ${c.pages.join(', ')}` : '',
        el('span', { class: 'muted' }, ` · ${c.externalId}`))))
    : el('div', { class: 'muted', style: 'margin:6px 0 12px' }, readPage ? 'Nenhum cupom no escopo nesta coleta.' : 'A coleta não chegou a ler os cupons.');
  const ignoredList = ignored.length
    ? el('ul', { class: 'list' }, ...ignored.map((c) => el('li', {},
        el('strong', {}, c.title || '(sem título)'), ` · ${c.discount}`,
        c.minimumValue ? ` · mín. ${money(c.minimumValue)}` : '',
        c.isOfficialStore ? ' · oficial' : '', c.soldOut ? ' · esgotado' : '',
        c.pages && c.pages.length ? ` · ${c.pages.join(', ')}` : '',
        c.labels && c.labels.length ? ` · rótulos: ${c.labels.join(', ')}` : '',
        el('span', { class: 'pill warn', style: 'margin-left:6px' }, c.reason))))
    : el('div', { class: 'muted' }, readPage ? 'Nenhum cupom ignorado.' : 'A coleta não chegou a ler os cupons.');
  return el('tr', { class: 'detail' }, el('td', { colspan: 10 },
    el('div', { class: 'muted', style: 'margin-bottom:8px' },
      `Lotes recebidos: ${num(run.batches)} · terminou ${fmtDate(run.finishedAt)}`),
    run.pages && run.pages.length
      ? el('ul', { class: 'list', style: 'margin:0 0 10px' }, ...run.pages.map((p) => el('li', {},
          el('strong', {}, p.label), ': ',
          p.batches ? `${p.batches} lote(s)` : 'nenhum cupom carregado',
          p.endpoints && p.endpoints.length ? el('span', { class: 'muted' }, ` · ${p.endpoints.join(', ')}`) : '')))
      : '',
    el('strong', {}, `Cupons capturados (${coupons.length})`), list,
    el('strong', {}, `Cupons ignorados (${ignored.length})`), ignoredList));
}

$('collectBtn').addEventListener('click', async () => {
  $('collectBtn').disabled = true;
  await chrome.runtime.sendMessage({ type: 'run-now' });
});
$('moreBtn').addEventListener('click', () => { shown += PAGE; render(); });
$('clearBtn').addEventListener('click', async () => {
  if (!confirm('Apagar o histórico de coletas desta extensão?')) return;
  await chrome.runtime.sendMessage({ type: 'clear-history' });
});

// Atualiza sozinho a cada coleta (e durante uma, com o progresso).
chrome.storage.onChanged.addListener((changes) => {
  if (changes.status || changes.history) render();
});
render();
