# Buboflow — Coletor de Cupons Shopee (extensão Chrome)

Extensão MV3 que lê os cupons das páginas **Cupons** (`/m/cupom-de-desconto`), **Super Ofertas**
(`/m/super-ofertas`) e **Espaço Tecnologia** (`/m/espaco-tecnologia`) da Shopee usando a **sessão já logada no
navegador** (IP e Chrome de verdade) e envia para a API do Buboflow
(`POST /public/coupons/automatic/bulk`, autenticada por `x-site-token`).

Mesmas regras do `buboflow-shopee-cupons` (coletor de servidor): ao mudar uma, mude a outra.

## Agenda

Horário de Brasília, configurável no **popup**:

- **Horários fixos**: `HH:MM` separados por vírgula. Padrão `00:01,09:01,12:01,16:01,20:01`
  (quando a Shopee costuma soltar cupons).
- **Intervalo**: de X em X minutos, contando a partir de 00:01. Padrão `5` (:01, :06, :11…).
  `0` = só os horários fixos.

As coletas agendadas começam 0–20 s depois do horário (não sempre no segundo exato).
Os padrões ficam em `config.js` (`DEFAULT_CONFIG`).

## Captcha: pausa e alerta por e-mail

Quando a coleta cai em captcha/login ou bloqueio:

- As coletas **agendadas pausam** (15 min, depois 30 min, depois 60 min a cada nova falha), em vez
  de insistir no captcha aberto a cada 5 min. "Coletar agora" ignora a pausa.
- Sai um **e-mail de alerta** pelo backend (`POST /public/coupons/automatic/alert`, mesmo token),
  com o **nome do dispositivo** (popup) no assunto e no texto. No máximo **3 alertas** por ocorrência.
- Uma coleta **OK zera** a pausa e a contagem: se o captcha voltar, saem mais 3 alertas.

Destinatários e SMTP ficam no `.env` do backend: `COUPON_EXTENSION_ALERT_EMAILS` (separados por
vírgula) e `SMTP_*`. Alerta que o backend não conseguiu enviar não conta (aparece no popup).

## Como funciona

- `background.js`: no horário da agenda recarrega a aba de cupons (ou abre uma, fixada). Em
  cada página junta **todos os lotes** de cupons que ela carregar (para após 8 s sem lote novo,
  no máximo 25 s depois do 1º; página sem lote 25 s depois de carregar (ou que não carrega em 75 s) fica "sem cupons"), espera 3–7 s e abre a
  próxima página na mesma aba. No fim junta os cupons das 3 páginas (sem repetir), aplica as
  regras e envia tudo de uma vez ao Buboflow (timeout de 20 s). As páginas ficam em
  `config.js` (`PAGES`) e nos `matches` do `manifest.json`.
  - Lote com `error` (ex.: 90309999) = recusado pelo anti-bot; se todos vierem assim é
    **bloqueio** e nada é enviado.
  - Aba caiu em `/verify/` ou login = **captcha**: o ícone mostra "!" e a coleta não envia.
  - Coleta que falha **não envia nada** (o backend só altera os cupons que vêm no lote).
- `parser.js`: regras de filtro (cópia de `src/shopee/voucher.parser.ts` do servidor).
- `interceptor.js` (MAIN world): observa as chamadas de cupons que a própria página faz e
  força as grades a carregarem mesmo com a aba em segundo plano. Não faz requisição própria.
- `content.js` (ISOLATED world): repassa cada lote ao background e rola a página um pouco.
- `popup.html/js`: URL do backend, token, status da última coleta, próxima coleta,
  "Coletar agora" e o botão do painel.
- `dashboard.html/js` (painel, aberto pelo popup): mesmo layout do painel do servidor —
  situação, últimas 24h, **cupons na vitrine** (da última coleta OK) e o **histórico** das
  coletas dos últimos 3 dias; clicando numa linha, os **cupons capturados** e os **ignorados
  com o motivo**. O histórico fica em `chrome.storage.local` (`history`), no máximo 1000 coletas.

## Regras de captura (iguais ao servidor)

- **Mantém:** desconto direto de todas as lojas, lojas oficiais e das categorias
  Tecnologia (`TECH`), Automóveis e Motocicletas (`AUTO`) e Moda (`FASHION`).
- **Ignora:** cashback/moedas, FULL (estoque na Shopee), Nubank/canal exclusivo, ShopeePay,
  "produtos selecionados", gift cards e outras categorias.
- **Esgotado (`EXPIRED`):** `fully_redeemed`, desativado, vencido ou **uso ≥ 99%**.
- `externalId` = `promotion_id`.
- `sourcePage` = página em que o cupom estava (`COUPONS`, `SUPER_OFFERS` ou `TECH`; se estiver na
  de cupons, vale `COUPONS`). No Buboflow, cupom de Super Ofertas / Espaço Tecnologia é
  resgatado pelo link da própria página, convertido para o afiliado de cada segmento.
  **Suba o backend antes desta versão da extensão** (a API recusa campo que não conhece).

O último payload cru fica em `chrome.storage` (`lastRawVouchers`), e os cupons enviados e os
ignorados (com o motivo) em `lastCoupons` / `lastIgnored`.

## Instalar (modo desenvolvedor)

1. `chrome://extensions` → ligue "Modo do desenvolvedor".
2. "Carregar sem compactação" → selecione esta pasta. (Já instalada? Clique em ↻ "Recarregar".)
3. Abra o popup e preencha **URL do backend** e **Token** (mesmo valor de
   `BUBOFLOW_SITE_TOKEN` no backend). Salve.
4. Faça login em `https://shopee.com.br` neste Chrome.
5. Clique em "Coletar agora" para o primeiro teste. A extensão abre uma aba fixada da página de
   cupons e reaproveita ela nas próximas coletas.

## Rodar 24/7

A extensão só coleta com o Chrome aberto e logado. Use uma máquina sempre ligada, com o Chrome
abrindo no boot e a suspensão desligada. **Não rode junto com o coletor do servidor na mesma
conta da Shopee** (`COLLECT_ENABLED=false` lá): os dois juntos dobram os acessos e aumentam o
risco de captcha.
