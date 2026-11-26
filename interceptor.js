// Roda no MAIN world (mesmo contexto da página), para enxergar o fetch/XHR que a própria
// página da Shopee faz. A lista de cupons vem de uma chamada cujo NOME não tem "voucher"
// (é por voucher_collection_id), então a detecção é por CONTEÚDO: qualquer resposta de
// /api/ cujo corpo tenha cara de voucher (promotionid, discount, min_spend...) é capturada.
// Não faz requisição por conta própria: só observa o que a página já busca logada.

(function () {
  const TAG = '[bubo-cupons]';

  // Marcadores de que a resposta contém cupons/vouchers.
  const CONTENT_MARKER = /promotionid|voucher_code|min_spend|discount_value|discount_percentage|voucher_collection|reward_type/i;
  const isApiUrl = (url) => typeof url === 'string' && /\/api\//.test(url);

  function emitSeen(url) {
    try {
      if (isApiUrl(url)) window.postMessage({ source: 'bubo-cupons', type: 'seen-url', url }, '*');
    } catch (e) {}
  }

  function emitIfVoucher(url, text) {
    if (!text || !CONTENT_MARKER.test(text)) return;
    try {
      window.postMessage(
        { source: 'bubo-cupons', type: 'voucher-response', url, payload: JSON.parse(text) },
        '*',
      );
    } catch (e) {
      // corpo não-JSON: ignora.
    }
  }

  // --- fetch ---
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url;
      emitSeen(url);
      if (isApiUrl(url)) {
        response
          .clone()
          .text()
          .then((text) => emitIfVoucher(url, text))
          .catch(() => {});
      }
    } catch (e) {
      console.debug(TAG, 'fetch intercept erro', e);
    }
    return response;
  };

  // --- XMLHttpRequest ---
  const OriginalXHR = window.XMLHttpRequest;
  function PatchedXHR() {
    const xhr = new OriginalXHR();
    let reqUrl = '';
    const open = xhr.open;
    xhr.open = function (method, url, ...rest) {
      reqUrl = url;
      return open.call(this, method, url, ...rest);
    };
    xhr.addEventListener('load', function () {
      try {
        emitSeen(reqUrl);
        if (isApiUrl(reqUrl)) emitIfVoucher(reqUrl, xhr.responseText);
      } catch (e) {
        // ignora.
      }
    });
    return xhr;
  }
  PatchedXHR.prototype = OriginalXHR.prototype;
  window.XMLHttpRequest = PatchedXHR;

  // --- Funcionar com a aba em segundo plano ---
  // As grades de cupom só buscam os dados quando o IntersectionObserver diz que entraram na
  // tela. Em aba escondida o Chrome não renderiza e isso nunca acontece. Aqui todo elemento
  // observado é tratado como visível logo após o observe(), então a própria página faz a
  // chamada de cupons sem precisar rolar nem estar na frente.
  const NativeIO = window.IntersectionObserver;
  if (NativeIO) {
    class EagerIntersectionObserver extends NativeIO {
      constructor(callback, options) {
        super(callback, options);
        this.__buboCallback = callback;
        this.__buboSeen = new WeakSet();
      }
      observe(target) {
        super.observe(target);
        if (!target || this.__buboSeen.has(target)) return;
        this.__buboSeen.add(target);
        setTimeout(() => {
          try {
            const rect = target.getBoundingClientRect();
            this.__buboCallback(
              [
                {
                  target,
                  isIntersecting: true,
                  intersectionRatio: 1,
                  boundingClientRect: rect,
                  intersectionRect: rect,
                  rootBounds: null,
                  time: performance.now(),
                },
              ],
              this,
            );
          } catch (e) {
            // ignora
          }
        }, 300);
      }
    }
    window.IntersectionObserver = EagerIntersectionObserver;
  }

  // A página pode checar se está visível antes de buscar dados.
  try {
    Object.defineProperty(Document.prototype, 'visibilityState', {
      get: () => 'visible',
      configurable: true,
    });
    Object.defineProperty(Document.prototype, 'hidden', { get: () => false, configurable: true });
  } catch (e) {
    // ignora
  }

  console.debug(TAG, 'interceptor ativo');
})();
