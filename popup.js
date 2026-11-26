import { SCHEDULE_LABEL, getConfig } from './config.js';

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
  $('schedule').textContent = `Agenda (Brasília): ${SCHEDULE_LABEL}.`;
  renderStatus();
}

async function renderStatus() {
  const { status, lastIgnored, lastCoupons } = await chrome.storage.local.get(['status', 'lastIgnored', 'lastCoupons']);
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
  ].filter(Boolean);
  $('status').textContent = lines.join('\n') || '—';
}

function fmt(iso) {
  try {
    return new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  } catch {
    return iso;
  }
}

$('save').addEventListener('click', async () => {
  const config = {
    backendUrl: $('backendUrl').value.trim(),
    siteToken: $('siteToken').value.trim(),
  };
  await chrome.storage.local.set({ config });
  $('status').textContent = 'Configuração salva.';
  setTimeout(renderStatus, 1500);
});

$('runNow').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'run-now' });
  $('status').textContent = r?.reason === 'running' ? 'Já tem uma coleta em andamento…' : 'Coletando…';
});

// Atualiza enquanto o popup está aberto (a coleta leva ~10–40 s).
chrome.storage.onChanged.addListener((changes) => {
  if (changes.status || changes.lastIgnored) renderStatus();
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
