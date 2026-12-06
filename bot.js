// bot.js — Coletor automático de ofertas do Mercado Livre -> link de afiliado -> Supabase
//
// Fontes (cada uma isolada: se uma quebrar, as outras continuam):
//   1. Mercado Livre /ofertas  (fonte principal: já traz link, preço e preço antigo)
//   2. Gatry /promocoes        (agregador; filtra só as ofertas do Mercado Livre)
//   3. Canaltech Ofertas       (vitrine editorial)
//
// Se TODAS as fontes voltarem vazias, o script termina com erro (o GitHub Actions
// fica vermelho e avisa por e-mail) e salva HTML + screenshot em ./debug para diagnóstico.

const { chromium } = require('playwright');
const fs = require('fs/promises');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const ML_MATT_WORD = process.env.ML_MATT_WORD || '';
const ML_MATT_TOOL = process.env.ML_MATT_TOOL || '';
const MIN_DISCOUNT = Number(process.env.MIN_DISCOUNT || 10); // % mínimo para entrar como "promoção"

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
function getSupabaseHeaders(extra = {}) {
  const headers = { apikey: SUPABASE_SERVICE_KEY, ...extra };
  if (SUPABASE_SERVICE_KEY && SUPABASE_SERVICE_KEY.startsWith('eyJ')) {
    headers.Authorization = `Bearer ${SUPABASE_SERVICE_KEY}`;
  }
  return headers;
}

function inferCategory(title) {
  const t = (title || '').toLowerCase();
  if (/(tv|smartphone|celular|iphone|samsung|galaxy|motorola|xiaomi|fone|headset|notebook|monitor|ssd|alexa|echo|kindle|tablet|carregador|power bank|caixinha|jbl|smartwatch)/.test(t)) {
    return 'Eletrônicos';
  }
  if (/(air fryer|fritadeira|cafeteira|liquidificador|panela|aspirador|micro-ondas|geladeira|fogão|cozinha|mop|ferro de passar|ventilador|lavadora)/.test(t)) {
    return 'Casa & Cozinha';
  }
  if (/(ps5|playstation|xbox|nintendo|switch|controle|dualsense|jogo|game|gamer)/.test(t)) {
    return 'Games';
  }
  if (/(tênis|tenis|camiseta|bermuda|mochila|jaqueta|corrida|academia|whey|creatina|chinelo|sapato)/.test(t)) {
    return 'Moda & Esporte';
  }
  return 'Ofertas';
}

function isMlHostname(hostname) {
  const h = (hostname || '').toLowerCase();
  return /(^|\.)mercadolivre\.com(\.br)?$/.test(h) || /(^|\.)mercadolibre\.com$/.test(h);
}

function looksBlocked(title) {
  return /um momento|just a moment|attention required|access denied|acesso negado|captcha|verifica/i.test(title || '');
}

// Retorna { prefix: '' | 'U', digits } do id do anúncio (MLB123..., MLBU123...).
function getMlId(text) {
  const m = (text || '').match(/MLB(U?)-?(\d{7,14})/i);
  return m ? { prefix: m[1].toUpperCase(), digits: m[2] } : null;
}

// Limpa tags de afiliado de terceiros e injeta exclusivamente as suas tags do Mercado Livre.
// Só aceita links de PRODUTO (com id MLB...), nunca páginas de categoria/landing.
function normalizeAndTagMlUrl(rawUrl, depth = 0) {
  if (!rawUrl || depth > 3) return null;
  try {
    const parsed = new URL(String(rawUrl).trim());
    if (!isMlHostname(parsed.hostname)) return null;

    // Links de rastreio (click1.mercadolivre.com.br/...?url=<produto>)
    for (const key of ['url', 'redirect', 'target', 'u']) {
      const embedded = parsed.searchParams.get(key);
      if (embedded && /mercadoli[vb]re\.com/i.test(embedded)) {
        return normalizeAndTagMlUrl(embedded, depth + 1);
      }
    }

    const tag = (u) => {
      if (ML_MATT_WORD) u.searchParams.set('matt_word', ML_MATT_WORD);
      if (ML_MATT_TOOL) u.searchParams.set('matt_tool', ML_MATT_TOOL);
      return u.toString();
    };

    if (parsed.pathname.includes('/sec/') || parsed.pathname.includes('/social/')) {
      const id = getMlId(rawUrl);
      if (!id || id.prefix) return null;
      return tag(new URL(`https://produto.mercadolivre.com.br/MLB-${id.digits}`));
    }

    if (!getMlId(parsed.pathname)) return null; // não é página de produto
    return tag(new URL(`${parsed.origin}${parsed.pathname}`));
  } catch {
    return null;
  }
}

function extractExternalId(cleanMlUrl, title) {
  const id = getMlId(cleanMlUrl);
  if (id) return `ML_${id.prefix}${id.digits}`;
  const slug = (title || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 45);
  return `ML_ITEM_${slug}`;
}

// Todas as ofertas têm exatamente as mesmas chaves (exigência do upsert em lote do PostgREST).
function makeOffer({ url, title, price, oldPrice = null, image = null, temp = 50, description = '' }) {
  return {
    external_id: extractExternalId(url, title),
    title: String(title).replace(/\s+/g, ' ').trim().slice(0, 250),
    store: 'ml',
    category: inferCategory(title),
    old_price: oldPrice,
    price,
    coupon: null,
    temp,
    image: image && /^https?:\/\//i.test(image) ? image : null,
    url,
    description: description || 'Oferta verificada automaticamente no Mercado Livre.'
  };
}

async function dumpDebug(page, name) {
  try {
    await fs.mkdir('debug', { recursive: true });
    const html = await page.content();
    await fs.writeFile(`debug/${name}.html`, html.slice(0, 500000));
    await page.screenshot({ path: `debug/${name}.png` });
    console.log(`[debug] salvo debug/${name}.html e .png`);
  } catch {
    // diagnóstico é opcional
  }
}

// ---------------------------------------------------------------------------
// Resolução de links (Gatry / Canaltech -> link direto do Mercado Livre)
// ---------------------------------------------------------------------------
async function followHttpRedirects(startUrl) {
  let current = startUrl;
  for (let hop = 0; hop < 8; hop++) {
    const alreadyDirect =
      current.includes('mercadolivre.com.br') && !current.includes('/sec/') && !current.includes('/social/');
    if (alreadyDirect) return current;

    try {
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
        headers: { 'User-Agent': DESKTOP_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' }
      });

      const location = res.headers.get('location');
      if (location && res.status >= 300 && res.status < 400) {
        current = new URL(location, current).toString();
        continue;
      }

      const html = await res.text();
      const directMatch =
        html.match(/https:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\/[^"'\s<>\\]+MLB-?U?\d+[^"'\s<>\\]*/i) ||
        html.match(/https:\/\/mercadolivre\.com\/sec\/[A-Za-z0-9]+/i);

      if (directMatch && directMatch[0] !== current) {
        current = directMatch[0];
        continue;
      }
    } catch {
      break;
    }
    break;
  }
  return current;
}

async function tryCandidates(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const tagged = normalizeAndTagMlUrl(await followHttpRedirects(candidate));
    if (tagged) return tagged;
  }
  return null;
}

async function resolveDealToMlAffiliate(context, dealPageUrl, directOutboundUrl) {
  const quick = await tryCandidates([directOutboundUrl, dealPageUrl]);
  if (quick) return quick;
  if (!dealPageUrl) return null;

  const tab = await context.newPage();
  const seenMl = [];
  const onRequest = (req) => {
    try {
      if (isMlHostname(new URL(req.url()).hostname)) seenMl.push(req.url());
    } catch {
      // ignora URLs inválidas
    }
  };
  context.on('request', onRequest);

  try {
    await tab.goto(dealPageUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await tab.waitForTimeout(1500);

    const { hrefs, html } = await tab.evaluate(() => ({
      hrefs: Array.from(document.querySelectorAll('a[href]')).map((a) => a.href),
      html: document.documentElement.outerHTML
    }));

    const fromHtml = Array.from(
      html.matchAll(/https?:\/\/[^"'\s<>\\]*mercadoli[vb]re\.com[^"'\s<>\\]*/gi)
    ).map((m) => m[0].replace(/&amp;/g, '&'));

    const isMlLink = (u) => {
      try {
        return isMlHostname(new URL(u).hostname);
      } catch {
        return false;
      }
    };
    const looksOutbound = (u) => /\/(ir|out|go|redir|redirect|r|visit|loja|link)\b/i.test(u);

    const candidates = [
      ...hrefs.filter(isMlLink),
      ...hrefs.filter((u) => !isMlLink(u) && looksOutbound(u)),
      ...fromHtml
    ];
    const unique = Array.from(new Set(candidates)).slice(0, 8);

    const found = await tryCandidates(unique);
    if (found) return found;

    // Último recurso: clicar no botão da oferta e observar para onde o navegador vai.
    const btn = tab
      .locator('a, button')
      .filter({ hasText: /ver (a )?oferta|ir (para|pra|à|a) (a )?(loja|oferta)|pegar|comprar|acessar|abrir/i })
      .first();

    if (await btn.count()) {
      const [popup] = await Promise.all([
        context.waitForEvent('page', { timeout: 6000 }).catch(() => null),
        btn.click({ timeout: 4000 }).catch(() => {})
      ]);
      await tab.waitForTimeout(2500);
      const urls = [popup ? popup.url() : null, tab.url(), ...seenMl];
      if (popup) await popup.close().catch(() => {});
      return await tryCandidates(urls);
    }

    return await tryCandidates(seenMl);
  } catch {
    return null; // falha pontual de um item não derruba a coleta
  } finally {
    context.off('request', onRequest);
    await tab.close().catch(() => {});
  }
}

// ============================================================================
// FONTE 1: MERCADO LIVRE /ofertas  (principal)
// ============================================================================
async function scrapeMercadoLivreOfertas(context) {
  const found = new Map();

  for (let p = 1; p <= 3; p++) {
    const page = await context.newPage();
    const url = `https://www.mercadolivre.com.br/ofertas?page=${p}`;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2500);
      for (let s = 0; s < 5; s++) {
        await page.evaluate(() => window.scrollBy(0, 1200));
        await page.waitForTimeout(700);
      }

      const title = await page.title();
      if (looksBlocked(title)) console.log(`[ML Ofertas] p${p}: página de bloqueio ("${title}")`);

      const extracted = await page.evaluate(() => {
        const parseAmount = (el) => {
          const label = el.getAttribute('aria-label') || '';
          const m = label.match(/(\d[\d.]*)\s*reais(?:\s*com\s*(\d+)\s*centavos)?/i);
          if (m) return parseFloat(m[1].replace(/\./g, '')) + (m[2] ? parseInt(m[2], 10) / 100 : 0);
          const f = el.querySelector('.andes-money-amount__fraction');
          if (!f) return 0;
          const c = el.querySelector('.andes-money-amount__cents');
          return (
            parseFloat(f.textContent.replace(/\./g, '').replace(',', '.')) +
            (c ? parseInt(c.textContent, 10) / 100 : 0)
          );
        };

        const out = [];
        const seenCards = new Set();
        const anchors = Array.from(document.querySelectorAll('a[href]')).filter((a) =>
          /MLB-?U?\d{7,}|mclics|click1\./i.test(a.href)
        );

        for (const a of anchors) {
          let card = a.closest('.poly-card, .promotion-item, li.ui-search-layout__item, .ui-search-result');
          if (!card) {
            let b = a.parentElement;
            for (let i = 0; i < 6 && b; i++) {
              if (b.querySelector('.andes-money-amount')) {
                card = b;
                break;
              }
              b = b.parentElement;
            }
          }
          if (!card || seenCards.has(card)) continue;
          seenCards.add(card);

          const titleEl = card.querySelector('.poly-component__title, h2, h3');
          const img = card.querySelector('img');
          const title = (
            (titleEl ? titleEl.textContent : '') ||
            a.getAttribute('title') ||
            (img ? img.alt : '') ||
            ''
          )
            .replace(/\s+/g, ' ')
            .trim();
          const linkEl = titleEl ? (titleEl.tagName === 'A' ? titleEl : titleEl.querySelector('a')) : null;
          const href = (linkEl || a).href;

          let price = 0;
          let oldPrice = 0;
          const amounts = Array.from(card.querySelectorAll('.andes-money-amount')).filter(
            (el) => !el.closest('[class*="installments"], [class*="pill"]')
          );
          for (const el of amounts) {
            const label = (el.getAttribute('aria-label') || '').toLowerCase();
            const isPrev =
              el.classList.contains('andes-money-amount--previous') ||
              label.startsWith('antes') ||
              !!el.closest('s, .andes-money-amount--previous');
            const val = parseAmount(el);
            if (!val) continue;
            if (isPrev) {
              if (!oldPrice) oldPrice = val;
            } else if (!price) {
              price = val;
            }
          }

          let image = null;
          if (img) {
            image =
              [img.getAttribute('data-src'), img.currentSrc, img.getAttribute('src')].find(
                (s) => s && /^https?:/i.test(s)
              ) || null;
          }

          out.push({ title, href, price, oldPrice, image });
        }
        return out;
      });

      console.log(`[ML Ofertas] p${p}: "${title}" -> ${extracted.length} cards lidos.`);
      if (extracted.length === 0) await dumpDebug(page, `ml-ofertas-p${p}`);

      for (const item of extracted) {
        if (!item.title || item.title.length < 5 || !(item.price > 0) || !(item.oldPrice > item.price)) continue;
        const discount = Math.round((1 - item.price / item.oldPrice) * 100);
        if (discount < MIN_DISCOUNT || discount > 90) continue;

        const url = normalizeAndTagMlUrl(item.href);
        if (!url) continue;

        const offer = makeOffer({
          url,
          title: item.title,
          price: item.price,
          oldPrice: item.oldPrice,
          image: item.image,
          temp: Math.min(95, 40 + discount),
          description: `Oferta do Mercado Livre com ${discount}% de desconto.`
        });
        const prev = found.get(offer.external_id);
        if (!prev || prev.temp < offer.temp) found.set(offer.external_id, offer);
      }
    } catch (err) {
      console.error(`[ML Ofertas] Erro na página ${p}: ${err.message}`);
    } finally {
      await page.close().catch(() => {});
    }
  }

  const results = Array.from(found.values())
    .sort((a, b) => b.temp - a.temp)
    .slice(0, 40);
  console.log(`[ML Ofertas] ${results.length} promoções com desconto >= ${MIN_DISCOUNT}%.`);
  return results;
}

// ============================================================================
// FONTE 2: GATRY (/promocoes/{uuid}/{slug} — filtra só Mercado Livre)
// ============================================================================
async function scrapeGatry(context) {
  const rawCards = [];
  const seen = new Set();
  const page = await context.newPage();

  try {
    await page.goto('https://gatry.com/promocoes', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2500);
    for (let s = 0; s < 4; s++) {
      await page.evaluate(() => window.scrollBy(0, 1400));
      await page.waitForTimeout(900);
    }

    const title = await page.title();
    if (looksBlocked(title)) console.log(`[Gatry] página de bloqueio ("${title}")`);

    const extracted = await page.evaluate(() => {
      const promoRe = /\/promocoes\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i;
      const promoHrefs = (el) =>
        new Set(
          Array.from(el.querySelectorAll('a[href]'))
            .map((x) => x.href)
            .filter((h) => promoRe.test(h))
        );

      const items = [];
      const visited = new Set();

      for (const link of Array.from(document.querySelectorAll('a[href]')).filter((x) => promoRe.test(x.href))) {
        // Sobe até o menor container que tenha preço, sem engolir outros cards.
        let card = null;
        let box = link;
        for (let i = 0; i < 7 && box; i++) {
          const txt = box.innerText || '';
          if (promoHrefs(box).size > 1 || txt.length > 1200) break;
          if (/R\$\s*[\d.]+,\d{2}/.test(txt)) card = box;
          box = box.parentElement;
        }
        if (!card || visited.has(card)) continue;
        visited.add(card);

        const text = card.innerText || '';
        const titleEl = card.querySelector('h2, h3, h4');
        const itemTitle = (titleEl ? titleEl.innerText : link.innerText || '').replace(/\s+/g, ' ').trim();
        const priceMatch = text.match(/R\$\s*([\d.]+,\d{2})/);
        const price = priceMatch ? parseFloat(priceMatch[1].replace(/\./g, '').replace(',', '.')) : 0;
        const img = Array.from(card.querySelectorAll('img')).find((im) => {
          const s = im.getAttribute('data-src') || im.src || '';
          return /^https?:/i.test(s) && !/logo|icon|avatar/i.test(s);
        });

        items.push({
          isMl: /mercado\s*livre/i.test(text),
          title: itemTitle,
          href: link.href,
          price,
          image: img ? img.getAttribute('data-src') || img.src : null
        });
      }
      return items;
    });

    const mlOnly = extracted.filter((x) => x.isMl && x.title && x.price > 0);
    console.log(`[Gatry] "${title}" -> ${extracted.length} cards | ${mlOnly.length} do Mercado Livre.`);
    if (extracted.length === 0) await dumpDebug(page, 'gatry');

    for (const item of mlOnly) {
      if (seen.has(item.href)) continue;
      seen.add(item.href);
      rawCards.push(item);
    }
  } catch (err) {
    console.error(`[Gatry] Erro: ${err.message}`);
  } finally {
    await page.close().catch(() => {});
  }

  const results = [];
  for (const item of rawCards.slice(0, 20)) {
    const url = await resolveDealToMlAffiliate(context, item.href, null);
    if (!url) continue;
    results.push(
      makeOffer({
        url,
        title: item.title,
        price: item.price,
        image: item.image,
        temp: 50,
        description: 'Oferta verificada automaticamente no Mercado Livre.'
      })
    );
    await sleep(150);
  }

  console.log(`[Gatry] ${results.length} ofertas convertidas com seu link de afiliado.`);
  return results;
}

// ============================================================================
// FONTE 3: CANALTECH OFERTAS
// ============================================================================
async function scrapeCanaltechOfertas(context) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto('https://ofertas.canaltech.com.br/', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2500);
    const pageTitle = await page.title();
    if (looksBlocked(pageTitle)) console.log(`[Canaltech] página de bloqueio ("${pageTitle}")`);

    const cards = await page.evaluate(() => {
      const seen = new Set();
      const list = [];

      for (const a of Array.from(document.querySelectorAll('a[href]'))) {
        if (!a.href.includes('ofertas.canaltech.com.br/') || a.href.endsWith('ofertas.canaltech.com.br/')) continue;
        if (seen.has(a.href)) continue;

        let box = a.parentElement;
        let card = null;
        for (let i = 0; i < 5 && box; i++) {
          const txt = box.innerText || '';
          if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length <= 700) {
            card = box;
            break;
          }
          box = box.parentElement;
        }
        if (!card) continue;

        const txt = card.innerText || '';
        if (!/mercado\s*livre/i.test(txt)) continue;

        seen.add(a.href);
        const titleEl = card.querySelector('h2, h3, h4, [class*="title"]');
        const title = (titleEl ? titleEl.innerText : a.innerText || '').replace(/\s+/g, ' ').trim();
        const priceMatch = txt.match(/R\$\s*([\d.]+,\d{2})/);
        const price = priceMatch ? parseFloat(priceMatch[1].replace(/\./g, '').replace(',', '.')) : 0;
        const img = card.querySelector('img[src^="http"]');

        if (title && price > 0) list.push({ title, href: a.href, price, image: img ? img.src : null });
      }
      return list;
    });

    console.log(`[Canaltech] "${pageTitle}" -> ${cards.length} ofertas ML encontradas.`);
    if (cards.length === 0) await dumpDebug(page, 'canaltech');

    for (const item of cards.slice(0, 12)) {
      const url = await resolveDealToMlAffiliate(context, item.href, null);
      if (!url) continue;
      results.push(makeOffer({ url, title: item.title, price: item.price, image: item.image, temp: 45 }));
      await sleep(150);
    }
  } catch (err) {
    console.error(`[Canaltech] Erro: ${err.message}`);
  } finally {
    await page.close().catch(() => {});
  }

  console.log(`[Canaltech] ${results.length} ofertas convertidas com seu link de afiliado.`);
  return results;
}

// ============================================================================
// SUPABASE
// ============================================================================
async function syncSupabase(offers) {
  // 1) Grava/atualiza (merge-duplicates: o preço de uma oferta que já existe é atualizado).
  const res = await fetch(`${SUPABASE_URL}/rest/v1/offers?on_conflict=external_id`, {
    method: 'POST',
    headers: getSupabaseHeaders({
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal'
    }),
    body: JSON.stringify(offers)
  });
  if (!res.ok) {
    throw new Error(`Erro ao gravar no Supabase: ${res.status} - ${await res.text()}`);
  }

  // 2) Só limpa as antigas DEPOIS de uma coleta bem-sucedida (nunca esvazia o site por falha de coleta).
  const cutoffDate = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  const del = await fetch(
    `${SUPABASE_URL}/rest/v1/offers?created_at=lt.${encodeURIComponent(cutoffDate)}&external_id=not.like.MANUAL_*`,
    { method: 'DELETE', headers: getSupabaseHeaders() }
  );
  if (!del.ok) {
    console.warn(`Aviso: limpeza de ofertas antigas falhou: ${del.status} - ${await del.text()}`);
  }
}

async function run() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    throw new Error('Defina SUPABASE_URL e SUPABASE_SERVICE_KEY.');
  }
  if (!ML_MATT_WORD || !ML_MATT_TOOL) {
    console.warn('AVISO: ML_MATT_WORD / ML_MATT_TOOL vazios — os links sairão SEM sua tag de afiliado.');
  }

  console.log('Iniciando coleta automática 24/7...');
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage'
    ]
  });

  const allCollected = [];

  try {
    const context = await browser.newContext({
      userAgent: DESKTOP_UA,
      locale: 'pt-BR',
      timezoneId: 'America/Sao_Paulo',
      viewport: { width: 1366, height: 768 },
      extraHTTPHeaders: { 'Accept-Language': 'pt-BR,pt;q=0.9' }
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const sources = [
      ['Mercado Livre Ofertas', scrapeMercadoLivreOfertas],
      ['Gatry', scrapeGatry],
      ['Canaltech', scrapeCanaltechOfertas]
    ];
    for (const [name, fn] of sources) {
      try {
        allCollected.push(...(await fn(context)));
      } catch (err) {
        console.error(`[${name}] falhou por completo: ${err.message}`);
      }
    }
  } finally {
    await browser.close();
  }

  const uniqueOffers = Array.from(new Map(allCollected.map((o) => [o.external_id, o])).values());

  if (uniqueOffers.length === 0) {
    throw new Error(
      'Nenhuma oferta coletada em NENHUMA fonte. Veja os logs acima e o artefato "debug" desta execução.'
    );
  }

  await syncSupabase(uniqueOffers);
  console.log(`Sincronização concluída: ${uniqueOffers.length} ofertas salvas no site.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
