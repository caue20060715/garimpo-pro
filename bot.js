// bot.js — Coletor 24/7 Revisado (Gatry + Tecnoblog RSS + Canaltech + Promobit -> Afiliado ML -> Supabase)
let playwrightLib;
try {
  playwrightLib = require('playwright');
} catch {
  playwrightLib = require('playwright-core');
}
const { chromium } = playwrightLib;

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_KEY || '').trim();
const ML_MATT_WORD = (process.env.ML_MATT_WORD || '').trim();
const ML_MATT_TOOL = (process.env.ML_MATT_TOOL || '').trim();

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const FALLBACK_IMAGE =
  'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=500&q=80';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getSupabaseHeaders(extra = {}) {
  const headers = {
    apikey: SUPABASE_SERVICE_KEY,
    ...extra
  };
  if (SUPABASE_SERVICE_KEY.startsWith('eyJ')) {
    headers.Authorization = `Bearer ${SUPABASE_SERVICE_KEY}`;
  }
  return headers;
}

function decodeHtml(str) {
  return (str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseBrlPrices(rawText) {
  const normalized = (rawText || '').replace(/\s*,\s*/g, ',').replace(/\s*\.\s*/g, '.');
  const matches = Array.from(normalized.matchAll(/R\$\s*([\d.]+,\d{2})/g));
  return matches
    .map((m) => parseFloat(m[1].replace(/\./g, '').replace(',', '.')))
    .filter((n) => Number.isFinite(n) && n > 0);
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

// Limpa tags de afiliados de terceiros e injeta exclusivamente suas credenciais do Mercado Livre
function normalizeAndTagMlUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();

    if (!host.includes('mercadolivre.com') && !host.includes('mercadolibre.com')) {
      return null;
    }

    for (const key of ['url', 'redirect', 'target', 'u']) {
      const embedded = parsed.searchParams.get(key);
      if (embedded && embedded.includes('mercadolivre.com')) {
        return normalizeAndTagMlUrl(decodeURIComponent(embedded));
      }
    }

    if (parsed.pathname.includes('/sec/') || parsed.pathname.includes('/social/')) {
      const idMatch = rawUrl.match(/MLB-?(\d{7,14})/i);
      if (!idMatch) return null;
      const direct = new URL(`https://produto.mercadolivre.com.br/MLB-${idMatch[1]}`);
      if (ML_MATT_WORD) direct.searchParams.set('matt_word', ML_MATT_WORD);
      if (ML_MATT_TOOL) direct.searchParams.set('matt_tool', ML_MATT_TOOL);
      return direct.toString();
    }

    const clean = new URL(`${parsed.origin}${parsed.pathname}`);
    if (ML_MATT_WORD) clean.searchParams.set('matt_word', ML_MATT_WORD);
    if (ML_MATT_TOOL) clean.searchParams.set('matt_tool', ML_MATT_TOOL);
    return clean.toString();
  } catch {
    return null;
  }
}

function extractExternalId(cleanMlUrl, title) {
  const idMatch = cleanMlUrl.match(/MLB-?(\d{7,14})/i);
  if (idMatch) return `ML_${idMatch[1]}`;
  const slug = (title || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 45);
  return `ML_ITEM_${slug}`;
}

// Segue redirecionamentos HTTP pelos cabeçalhos Location antes de qualquer bloqueio de página
async function followHttpRedirects(startUrl) {
  let current = startUrl;
  for (let hop = 0; hop < 8; hop++) {
    const alreadyDirect =
      current.includes('mercadolivre.com.br') &&
      !current.includes('/sec/') &&
      !current.includes('/social/');
    if (alreadyDirect) return current;

    try {
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(12000),
        headers: {
          'User-Agent': DESKTOP_UA,
          'Accept-Language': 'pt-BR,pt;q=0.9'
        }
      });

      const location = res.headers.get('location');
      if (location && res.status >= 300 && res.status < 400) {
        current = new URL(location, current).toString();
        continue;
      }

      const html = await res.text();
      const directMatch =
        html.match(/https:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\/[^"'\s<>\\]+MLB-?\d+[^"'\s<>\\]*/i) ||
        html.match(/https:\/\/mercadolivre\.com\/sec\/[A-Za-z0-9]+/i) ||
        html.match(/https:\/\/(?:www\.)?mercadolivre\.com\.br\/[^"'\s<>\\]+/i);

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

async function resolveDealToMlAffiliate(context, dealPageUrl, directOutboundUrl) {
  for (const initial of [directOutboundUrl, dealPageUrl]) {
    if (!initial) continue;
    const resolved = await followHttpRedirects(initial);
    const tagged = normalizeAndTagMlUrl(resolved);
    if (tagged) return tagged;
  }

  if (dealPageUrl) {
    const tab = await context.newPage();
    let capturedMlUrl = null;

    tab.on('request', (req) => {
      const u = req.url();
      if (!capturedMlUrl && (u.includes('mercadolivre.com') || u.includes('mercadolibre.com'))) {
        capturedMlUrl = u;
      }
    });

    try {
      await tab.goto(dealPageUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await tab.waitForTimeout(1500);

      const outHref = await tab.evaluate(() => {
        const a = document.querySelector(
          'a[href*="/ir/"], a[href*="/out/"], a[href*="mercadolivre.com"], a[href*="mercadolibre.com"]'
        );
        return a ? a.href : null;
      });

      for (const candidate of [outHref, capturedMlUrl]) {
        if (!candidate) continue;
        const stepUrl = await followHttpRedirects(candidate);
        const taggedStep = normalizeAndTagMlUrl(stepUrl);
        if (taggedStep) return taggedStep;
      }
    } catch {
      // Ignora falha pontual de um card
    } finally {
      await tab.close();
    }
  }

  return null;
}

// ============================================================================
// FONTE 1: GATRY (Busca direta por Mercado Livre + Feed Principal)
// ============================================================================
async function scrapeGatry(context) {
  const urlsToScan = ['https://gatry.com/?q=mercado+livre', 'https://gatry.com'];
  const rawCards = [];
  const seenTitles = new Set();

  for (const targetUrl of urlsToScan) {
    const page = await context.newPage();
    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(2500);

      for (let s = 0; s < 3; s++) {
        await page.evaluate(() => window.scrollBy(0, 1400));
        await page.waitForTimeout(900);
      }

      const extracted = await page.evaluate(() => {
        const promoLinks = Array.from(document.querySelectorAll('a[href*="/promocao/"]'));
        const visitedContainers = new Set();
        const items = [];

        for (const link of promoLinks) {
          let box = link.parentElement;
          let card = null;
          for (let i = 0; i < 6 && box; i++) {
            const txt = (box.innerText || '').replace(/\s*,\s*/g, ',');
            if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length >= 20 && txt.length <= 1300) {
              card = box;
              break;
            }
            box = box.parentElement;
          }
          if (!card || visitedContainers.has(card)) continue;
          visitedContainers.add(card);

          const fullHtml = (card.innerHTML || '') + ' ' + (card.innerText || '');
          const isMl = /mercado\s*livre|mercadolivre\.com|mercadolibre\.com/i.test(fullHtml);

          const titleEl = card.querySelector('h3, h2, h4, a[href*="/promocao/detalhe/"]');
          const itemTitle = (titleEl ? titleEl.innerText : '').replace(/\s+/g, ' ').trim();

          const detailLink = card.querySelector('a[href*="/promocao/detalhe/"]');
          const outLink = card.querySelector(
            'a[href*="/promocao/ir/"], a[href*="mercadolivre.com"], a[href*="mercadolibre.com"]'
          );
          const imgs = Array.from(card.querySelectorAll('img'));
          const productImg = imgs.find((im) => {
            const s = im.getAttribute('data-src') || im.src || '';
            return s.startsWith('http') && !/logo|icon|avatar|mercadolivre/i.test(s);
          });

          items.push({
            isMl,
            title: itemTitle,
            rawText: card.innerText || '',
            href: detailLink ? detailLink.href : null,
            outbound: outLink ? outLink.href : null,
            image: productImg ? productImg.getAttribute('data-src') || productImg.src : null
          });
        }
        return items;
      });

      const mlOnly = extracted.filter((x) => x.isMl && x.title);
      console.log(`[Gatry] ${targetUrl} -> ${extracted.length} cards totais | ${mlOnly.length} do Mercado Livre.`);

      for (const item of mlOnly) {
        const prices = parseBrlPrices(item.rawText);
        if (prices.length === 0) continue;
        const price = Math.min(...prices);
        const maxPrice = Math.max(...prices);
        const oldPrice = maxPrice > price ? maxPrice : 0;

        if (!seenTitles.has(item.title)) {
          seenTitles.add(item.title);
          rawCards.push({ ...item, price, oldPrice });
        }
      }
    } catch (err) {
      console.error(`[Gatry] Erro em ${targetUrl}: ${err.message}`);
    } finally {
      await page.close();
    }
  }

  const results = [];
  for (const item of rawCards.slice(0, 20)) {
    const affiliateUrl = await resolveDealToMlAffiliate(context, item.href, item.outbound);
    if (!affiliateUrl) continue;

    const discountPct =
      item.oldPrice > item.price ? Math.round(((item.oldPrice - item.price) / item.oldPrice) * 100) : 0;

    results.push({
      external_id: extractExternalId(affiliateUrl, item.title),
      title: item.title,
      store: 'ml',
      category: inferCategory(item.title),
      old_price: item.oldPrice,
      price: item.price,
      coupon: null,
      temp: discountPct > 0 ? Math.min(160, discountPct * 2) : 50,
      image: item.image || FALLBACK_IMAGE,
      url: affiliateUrl,
      description:
        discountPct > 0
          ? `Oferta verificada com ${discountPct}% de desconto no Mercado Livre.`
          : 'Oferta verificada automaticamente no Mercado Livre.'
    });
    await sleep(150);
  }

  console.log(`[Gatry] ${results.length} ofertas convertidas com seu link de afiliado.`);
  return results;
}

// ============================================================================
// FONTE 2: TECNOBLOG ACHADOS (Feed RSS XML puro)
// ============================================================================
async function scrapeTecnoblogAchados(context) {
  const results = [];

  try {
    const res = await fetch('https://tecnoblog.net/achados/feed/', {
      signal: AbortSignal.timeout(15000),
      headers: {
        'User-Agent': DESKTOP_UA,
        Accept: 'application/rss+xml, application/xml, text/xml'
      }
    });

    if (!res.ok) {
      console.log(`[Tecnoblog RSS] HTTP ${res.status}`);
      return [];
    }

    const xml = await res.text();
    const items = xml.split('<item>').slice(1);
    const mlPosts = [];

    for (const block of items) {
      const rawTitle = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
      const title = decodeHtml(rawTitle);
      const link = decodeHtml((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
      const content =
        (block.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/i) || [])[1] ||
        (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] ||
        '';

      if (!/mercado\s*livre|mercadolivre\.com/i.test(title + ' ' + content)) continue;

      const prices = parseBrlPrices(title + ' ' + decodeHtml(content));
      if (prices.length === 0) continue;
      const price = Math.min(...prices);

      const imgMatch =
        content.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i) ||
        block.match(/url="(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp))"/i);

      const mlDirectMatch = content.match(
        /https:\/\/(?:www\.|produto\.)?mercadoli(?:vre|bre)\.com(?:\.br)?\/[^"'\s<>]+/i
      );

      mlPosts.push({
        title,
        postUrl: link,
        outbound: mlDirectMatch ? mlDirectMatch[0] : null,
        price,
        image: imgMatch ? imgMatch[1] : FALLBACK_IMAGE
      });
    }

    console.log(`[Tecnoblog RSS] ${items.length} posts lidos | ${mlPosts.length} do Mercado Livre.`);

    for (const post of mlPosts.slice(0, 15)) {
      const affiliateUrl = await resolveDealToMlAffiliate(context, post.postUrl, post.outbound);
      if (!affiliateUrl) continue;

      results.push({
        external_id: extractExternalId(affiliateUrl, post.title),
        title: post.title,
        store: 'ml',
        category: inferCategory(post.title),
        old_price: 0,
        price: post.price,
        coupon: null,
        temp: 55,
        image: post.image,
        url: affiliateUrl,
        description: 'Oferta curada automaticamente no Mercado Livre.'
      });
      await sleep(150);
    }
  } catch (err) {
    console.error(`[Tecnoblog RSS] Erro: ${err.message}`);
  }

  console.log(`[Tecnoblog RSS] ${results.length} ofertas convertidas com seu link de afiliado.`);
  return results;
}

// ============================================================================
// FONTE 3: CANALTECH OFERTAS (Vitrine editorial)
// ============================================================================
async function scrapeCanaltechOfertas(context) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto('https://ofertas.canaltech.com.br/', {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });
    await page.waitForTimeout(2500);
    const pageTitle = await page.title();

    const cards = await page.evaluate(() => {
      const allLinks = Array.from(document.querySelectorAll('a[href]'));
      const seen = new Set();
      const list = [];

      for (const a of allLinks) {
        if (!a.href.includes('ofertas.canaltech.com.br/') || a.href.endsWith('ofertas.canaltech.com.br/')) continue;
        if (seen.has(a.href)) continue;

        let box = a.parentElement;
        let card = null;
        for (let i = 0; i < 5 && box; i++) {
          const txt = (box.innerText || '').replace(/\s*,\s*/g, ',');
          if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length <= 750) {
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
        const img = card.querySelector('img[src^="http"]');

        if (title) {
          list.push({
            title,
            href: a.href,
            rawText: txt,
            image: img ? img.src : null
          });
        }
      }
      return list;
    });

    console.log(`[Canaltech Ofertas] Título: "${pageTitle}" | ${cards.length} ofertas ML encontradas.`);

    for (const item of cards.slice(0, 12)) {
      const prices = parseBrlPrices(item.rawText);
      if (prices.length === 0) continue;
      const price = Math.min(...prices);

      const affiliateUrl = await resolveDealToMlAffiliate(context, item.href, null);
      if (!affiliateUrl) continue;

      results.push({
        external_id: extractExternalId(affiliateUrl, item.title),
        title: item.title,
        store: 'ml',
        category: inferCategory(item.title),
        old_price: 0,
        price,
        coupon: null,
        temp: 45,
        image: item.image || FALLBACK_IMAGE,
        url: affiliateUrl,
        description: 'Oferta verificada automaticamente no Mercado Livre.'
      });
      await sleep(150);
    }
  } catch (err) {
    console.error(`[Canaltech Ofertas] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Canaltech Ofertas] ${results.length} ofertas convertidas com seu link de afiliado.`);
  return results;
}

// ============================================================================
// FONTE 4: PROMOBIT MERCADO LIVRE (Com normalização de preços quebrados)
// ============================================================================
async function scrapePromobit(context) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto('https://www.promobit.com.br/lojas/mercado-livre/', {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });
    await page.waitForTimeout(2500);
    const pageTitle = await page.title();

    if (/um momento|just a moment|attention required/i.test(pageTitle)) {
      console.log(`[Promobit ML] Bloqueado por desafio (${pageTitle}), seguindo...`);
      return [];
    }

    const cards = await page.evaluate(() => {
      const anchors = Array.from(document.querySelectorAll('a[href*="/oferta/"]'));
      const seen = new Set();
      const list = [];

      for (const a of anchors) {
        if (seen.has(a.href)) continue;
        let box = a.parentElement;
        let card = null;
        for (let i = 0; i < 6 && box; i++) {
          const txt = (box.innerText || '').replace(/\s*,\s*/g, ',');
          if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length <= 850) {
            card = box;
            break;
          }
          box = box.parentElement;
        }
        if (!card) continue;

        seen.add(a.href);
        const titleEl = card.querySelector('h2, h3, [class*="title"]');
        const title = (titleEl ? titleEl.innerText : a.innerText || '').replace(/\s+/g, ' ').trim();
        const img = card.querySelector('img[src^="http"]');

        if (title && title.length >= 6) {
          list.push({
            title,
            href: a.href,
            rawText: card.innerText || '',
            image: img ? img.src : null
          });
        }
      }
      return list;
    });

    console.log(`[Promobit ML] Título: "${pageTitle}" | ${cards.length} cards encontrados.`);

    for (const item of cards.slice(0, 12)) {
      const prices = parseBrlPrices(item.rawText);
      if (prices.length === 0) continue;
      const price = Math.min(...prices);
      const maxPrice = Math.max(...prices);
      const oldPrice = maxPrice > price ? maxPrice : 0;

      const affiliateUrl = await resolveDealToMlAffiliate(context, item.href, null);
      if (!affiliateUrl) continue;

      results.push({
        external_id: extractExternalId(affiliateUrl, item.title),
        title: item.title,
        store: 'ml',
        category: inferCategory(item.title),
        old_price: oldPrice,
        price,
        coupon: null,
        temp: 50,
        image: item.image || FALLBACK_IMAGE,
        url: affiliateUrl,
        description: 'Oferta verificada automaticamente no Mercado Livre.'
      });
      await sleep(150);
    }
  } catch (err) {
    console.error(`[Promobit ML] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Promobit ML] ${results.length} ofertas convertidas com seu link de afiliado.`);
  return results;
}

// ============================================================================
// SINCRONIZAÇÃO SEGURA COM SUPABASE (Sem depender de índice UNIQUE externo)
// ============================================================================
async function syncSupabase(offers) {
  const cutoffDate = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  await fetch(
    `${SUPABASE_URL}/rest/v1/offers?created_at=lt.${encodeURIComponent(cutoffDate)}&external_id=not.like.MANUAL_*`,
    {
      method: 'DELETE',
      signal: AbortSignal.timeout(15000),
      headers: getSupabaseHeaders()
    }
  );

  if (offers.length === 0) return 0;

  // Consulta external_ids já existentes para inserir somente ofertas inéditas
  const existingRes = await fetch(
    `${SUPABASE_URL}/rest/v1/offers?select=external_id&limit=1000`,
    {
      method: 'GET',
      signal: AbortSignal.timeout(15000),
      headers: getSupabaseHeaders()
    }
  );

  const existingSet = new Set();
  if (existingRes.ok) {
    const rows = await existingRes.json();
    for (const r of rows) {
      if (r.external_id) existingSet.add(r.external_id);
    }
  }

  const newOffers = offers.filter((o) => !existingSet.has(o.external_id));
  if (newOffers.length === 0) return 0;

  const res = await fetch(`${SUPABASE_URL}/rest/v1/offers`, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: getSupabaseHeaders({
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    }),
    body: JSON.stringify(newOffers)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Erro ao gravar no Supabase: ${res.status} - ${errText}`);
  }

  return newOffers.length;
}

async function run() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    throw new Error('Defina SUPABASE_URL e SUPABASE_SERVICE_KEY nos Secrets do GitHub.');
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
      viewport: { width: 1366, height: 768 }
    });

    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const gatryDeals = await scrapeGatry(context);
    const tecnoblogDeals = await scrapeTecnoblogAchados(context);
    const canaltechDeals = await scrapeCanaltechOfertas(context);
    const promobitDeals = await scrapePromobit(context);

    allCollected.push(...gatryDeals, ...tecnoblogDeals, ...canaltechDeals, ...promobitDeals);
  } finally {
    await browser.close();
  }

  const uniqueOffers = Array.from(new Map(allCollected.map((o) => [o.external_id, o])).values());
  const insertedCount = await syncSupabase(uniqueOffers);
  console.log(
    `Sincronização concluída: ${uniqueOffers.length} ofertas coletadas | ${insertedCount} novas salvas no Supabase.`
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
