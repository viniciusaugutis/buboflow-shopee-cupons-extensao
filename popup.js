import {
  MAX_CAPTCHA_ALERTS,
  getConfig,
  parseFixedTimes,
  parseIntervalMinutes,
  scheduleLabel,
} from './config.js';

const $ = (id) => document.getElementById(id);

const STATUS_LABEL = {
  OK: 'OK',
  CAPTCHA: 'captcha/login',
  BLOCKED: 'bloqueado pela Shopee',
  TIMEOUT: 'página não carregou os cupons',
  SEND_ERROR: 'falha ao enviar ao Buboflow',
  ERROR: 'erro',
};

async function load() {
  const config = await getConfig();
  $('backendUrl').value = config.backendUrl;
  $('siteToken').value = config.siteToken;
  $('deviceName').value = config.deviceName;
  $('fixedTimes').value = config.fixedTimes;
  $('intervalMinutes').value = config.intervalMinutes;
  $('schedule').textContent = `Agenda (Brasília): ${scheduleLabel(config)}.`;
  renderStatus();
}

/** Depois de salvar, segura a mensagem por um tempo (o reagendamento muda o status na hora). */
let holdMessageUntil = 0;

async function renderStatus() {
  if (Date.now() < holdMessageUntil) return;
  $('status').classList.remove('error');
  const { status, lastIgnored, lastCoupons, captcha } = await chrome.storage.local.get([
    'status',
    'lastIgnored',
    'lastCoupons',
    'captcha',
  ]);
  if (!status) {
    $('status').textContent = 'Sem coletas ainda.';
    return;
  }
  const lines = [
    status.running && `Em andamento: ${status.progress || '…'}`,
    status.lastRunAt && `Última coleta: ${fmt(status.lastRunAt)} (${status.lastTrigger || 'agendada'})`,
    status.lastStatus && `Status: ${STATUS_LABEL[status.lastStatus] || status.lastStatus}`,
    status.lastResult && `Resultado: ${status.lastResult}`,
    Array.isArray(lastCoupons) && `Cupons pegos: ${lastCoupons.length} · ignorados: ${(lastIgnored || []).length} (detalhes no painel)`,
    status.lastSuccessAt && `Último OK: ${fmt(status.lastSuccessAt)}`,
    status.nextRunAt && `Próxima coleta: ${fmt(status.nextRunAt)}`,
    ...captchaLines(captcha),
  ].filter(Boolean);
  $('status').textContent = lines.join('\n') || '—';
}

/** Pausa por captcha e alertas por e-mail (zera quando a coleta volta a dar OK). */
function captchaLines(captcha) {
  if (!captcha?.failures) return [];
  const paused = captcha.pausedUntil && Date.parse(captcha.pausedUntil) > Date.now();
  return [
    paused && `Agendadas pausadas por captcha até ${fmt(captcha.pausedUntil)} ("Coletar agora" ignora a pausa)`,
    `Alertas por e-mail: ${captcha.alertsSent || 0}/${MAX_CAPTCHA_ALERTS} enviados`,
    captcha.lastAlertError && `Último alerta não saiu: ${captcha.lastAlertError}`,
  ];
}

function fmt(iso) {
  try {
    return new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  } catch {
    return iso;
  }
}

$('save').addEventListener('click', async () => {
  const fixed = parseFixedTimes($('fixedTimes').value);
  const interval = parseIntervalMinutes($('intervalMinutes').value.trim() === '' ? NaN : $('intervalMinutes').value);
  const errors = [
    fixed.invalid.length && `Horário inválido: ${fixed.invalid.join(', ')} (use HH:MM, ex.: 09:01).`,
    interval == null && 'Intervalo inválido: use um número inteiro de 0 a 1440.',
    interval === 0 && !fixed.minutes.length && 'Agenda vazia: informe um intervalo ou ao menos um horário fixo.',
  ].filter(Boolean);
  if (errors.length) {
    holdMessageUntil = Date.now() + 4000;
    $('status').classList.add('error');
    $('status').textContent = errors.join('\n');
    return;
  }
  $('status').classList.remove('error');
  const config = {
    backendUrl: $('backendUrl').value.trim(),
    siteToken: $('siteToken').value.trim(),
    deviceName: $('deviceName').value.trim(),
    // Salva normalizado (ordenado, sem repetidos): é o que a agenda usa.
    fixedTimes: fixed.minutes
      .map((m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`)
      .join(','),
    intervalMinutes: interval,
  };
  holdMessageUntil = Date.now() + 2500;
  await chrome.storage.local.set({ config });
  $('fixedTimes').value = config.fixedTimes;
  $('schedule').textContent = `Agenda (Brasília): ${scheduleLabel(config)}.`;
  $('status').textContent = config.deviceName
    ? 'Configuração salva.'
    : 'Configuração salva. Dica: dê um nome ao dispositivo para saber de onde veio o alerta.';
  setTimeout(renderStatus, 2600);
});

$('runNow').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'run-now' });
  $('status').textContent = r?.reason === 'running' ? 'Já tem uma coleta em andamento…' : 'Coletando…';
});

// Atualiza enquanto o popup está aberto (a coleta leva ~10–40 s).
chrome.storage.onChanged.addListener((changes) => {
  if (changes.status || changes.lastIgnored || changes.captcha) renderStatus();
});

// Painel com os cupons pegos/ignorados e o histórico (reaproveita a aba se já estiver aberta).
$('openDashboard').addEventListener('click', async () => {
  const url = chrome.runtime.getURL('dashboard.html');
  const [tab] = await chrome.tabs.query({ url });
  if (tab) await chrome.tabs.update(tab.id, { active: true });
  else await chrome.tabs.create({ url });
  window.close();
});

load();
