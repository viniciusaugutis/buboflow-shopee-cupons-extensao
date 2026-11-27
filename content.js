// Roda no ISOLATED world das páginas de cupons (config.js → PAGES): repassa ao background CADA lote de cupons que a
// própria página carrega (capturado pelo interceptor.js) e rola a página um pouco.
//
// Fonte: a página chama POST /api/v1/microsite/get_vouchers_by_collections (com cabeçalhos
// assinados pela Shopee). Ela carrega os cupons em vários lotes; o background junta todos e
// aplica as regras (parser.js) — as mesmas do buboflow-shopee-cupons.

(() => {
  const TAG = '[bubo-cupons]';

  // A coleta pede para trocar de página (navegador de celular que ignora o tabs.update).
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'bubo-navigate' || !/^https:\/\/shopee\.com\.br\//.test(msg.url || '')) return;
    location.assign(msg.url);
  });

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.source !== 'bubo-cupons' || data.type !== 'voucher-response') return;
    // A página de cupons usa get_vouchers_by_collections; Super Ofertas e Espaço Tecnologia
    // podem buscar os cupons por outra chamada, então vale qualquer resposta com cupom dentro.
    const known = /get_vouchers_by_collections/.test(data.url || '');
    if (!known && !JSON.stringify(data.payload ?? '').includes('"voucher_identifier"')) return;
    // O background decide se o lote é da página/coleta em andamento (senão ignora).
    chrome.runtime
      .sendMessage({ type: 'voucher-batch', payload: data.payload, endpoint: data.url, pageUrl: location.href })
      .catch(() => {});
  });

  /**
   * Poucas rolagens, em ritmo de leitura (como o servidor): o interceptor já dispara as grades
   * fora da tela (IntersectionObserver "ansioso"), a rolagem é só reforço para os lotes seguintes.
   */
  function autoScroll() {
    const rand = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
    let steps = rand(4, 7);
    const tick = () => {
      window.scrollBy(0, rand(500, 1000));
      if (--steps > 0) setTimeout(tick, rand(700, 1600));
    };
    setTimeout(tick, rand(1500, 3000));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoScroll, { once: true });
  } else {
    autoScroll();
  }
  console.debug(TAG, 'content ativo');
})();
