// bot.js — Coletor 24/7 de Ofertas Específicas do Mercado Livre -> Afiliado ML -> Supabase
const { chromium } = require('playwright');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_KEY || '').trim();
const ML_MATT_WORD = (process.env.ML_MATT_WORD || '').trim();
const ML_MATT_TOOL = (process.env.ML_MATT_TOOL || '').trim();

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const FALLBACK_IMAGE =
  'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=500&q=80';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getSupabaseHeaders(extra = {}) {
  const h = { apikey: SUPABASE_SERVICE_KEY, ...extra };
  if (SUPABASE_SERVICE_KEY.startsWith('eyJ')) h.Authorization = `Bearer ${SUPABASE_SERVICE_KEY}`;
  return h;
}

function decodeHtml(str) {
  return (str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function unescapeSlashes(str) {
  return (str || '')
    .replace(/\\u002F/gi, '/')
    .replace(/\\u003A/gi, ':')
    .replace(/\\u003F/gi, '?')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
}

function isValidDealTitle(title) {
  const clean = (title || '').replace(/\s+/g, ' ').trim();
  if (clean.length < 12) return false;
  if (/^(mercado\s*livre|ver\s*oferta|ir\s*para\s*loja|pegar\s*promoção|ofertas?)$/i.test(clean)) return false;
  if (/\b(amazon|magalu|magazine\s*luiza|shopee|kabum|aliexpress|casas\s*bahia|carrefour|fast\s*shop|ponto\s*frio|extra\.com)\b/i.test(clean)) return false;
  if (/\b(\d+\s+modelos|pra\s+comprar|para\s+comprar|melhores\s+de\s+202\d|vale\s+a\s+pena|como\s+escolher|review|análise)\b/i.test(clean)) return false;
  return true;
}

function sanitizeImage(imgUrl) {
  if (!imgUrl || typeof imgUrl !== 'string') return FALLBACK_IMAGE;
  if (/amazon|media-amazon|ssl-images-amazon|logo|icon|avatar|placeholder/i.test(imgUrl)) return FALLBACK_IMAGE;
  return imgUrl.replace(/^http:\/\//i, 'https://').replace(/-I\.(jpg|webp|png)$/i, '-O.$1');
}

function extractCashPrices(rawText) {
  const cleaned = (rawText || '')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*\.\s*/g, '.')
    .replace(/\b\d{1,2}\s*x\s*(?:de\s*)?R\$\s*[\d.]+,\d{2}/gi, ' ')
    .replace(/(?:parcelas?|frete|prime|assinatura|economize|desconto\s*de)\s*(?:de\s*)?R\$\s*[\d.]+,\d{2}/gi, ' ');

  const porMatch = cleaned.match(/(?:por|a\s*partir\s*de|apenas|sai\s*por)\s*R\$\s*([\d.]+,\d{2})/i);
  const matches = Array.from(cleaned.matchAll(/R\$\s*([\d.]+,\d{2})/g))
    .map((m) => parseFloat(m[1].replace(/\./g, '').replace(',', '.')))
    .filter((n) => Number.isFinite(n) && n >= 15);

  if (porMatch) {
    const target = parseFloat(porMatch[1].replace(/\./g, '').replace(',', '.'));
    if (Number.isFinite(target) && target >= 15) {
      const higher = matches.filter((p) => p > target * 1.05 && p < target * 4);
      return { price: target, oldPrice: higher.length > 0 ? Math.max(...higher) : 0 };
    }
  }

  if (matches.length === 0) return { price: 0, oldPrice: 0 };
  const price = Math.min(...matches);
  const higher = matches.filter((p) => p > price * 1.05 && p < price * 4);
  return { price, oldPrice: higher.length > 0 ? Math.max(...higher) : 0 };
}

function inferCategory(title) {
  const t = (title || '').toLowerCase();
  if (/(tv|smartphone|celular|iphone|samsung|galaxy|motorola|xiaomi|fone|headset|notebook|monitor|ssd|alexa|echo|kindle|tablet|carregador|power bank|caixinha|jbl|smartwatch|garmin|mouse|teclado)/.test(t)) return 'Eletrônicos';
  if (/(air fryer|fritadeira|cafeteira|liquidificador|panela|aspirador|micro-ondas|geladeira|fogão|cozinha|mop|ferro de passar|ventilador|lavadora)/.test(t)) return 'Casa & Cozinha';
  if (/(ps5|playstation|xbox|nintendo|switch|controle|dualsense|jogo|game|gamer)/.test(t)) return 'Games';
  if (/(tênis|tenis|camiseta|bermuda|mochila|jaqueta|corrida|academia|whey|creatina|chinelo|sapato)/.test(t)) return 'Moda & Esporte';
  return 'Ofertas';
}

// Garante link direto para PRODUTO ESPECÍFICO do Mercado Livre (rejeita páginas de busca)
function normalizeSpecificProductUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();

    for (const key of ['url', 'redirect', 'target', 'u', 'dest', 'link', 'go']) {
      const embedded = parsed.searchParams.get(key);
      if (embedded && /mercadoli(?:vre|bre)\.com/i.test(decodeURIComponent(embedded))) {
        return normalizeSpecificProductUrl(decodeURIComponent(embedded));
      }
    }

    if (!host.includes('mercadolivre.com') && !host.includes('mercadolibre.com')) return null;
    if (host.startsWith('lista.') || host.startsWith('click1.') || parsed.pathname === '/' || parsed.pathname.startsWith('/ofertas') || parsed.pathname.startsWith('/gz/')) return null;

    // Se o link /social/ ou /sec/ trouxer o ID MLB na URL ou parâmetros, converte direto para o anúncio
    if (parsed.pathname.includes('/sec/') || parsed.pathname.includes('/social/')) {
      const idMatch = decodeURIComponent(rawUrl).match(/MLB-?(\d{7,14})/i);
      if (!idMatch) return null;
      const direct = new URL(`https://produto.mercadolivre.com.br/MLB-${idMatch[1]}`);
      if (ML_MATT_WORD) direct.searchParams.set('matt_word', ML_MATT_WORD);
      if (ML_MATT_TOOL) direct.searchParams.set('matt_tool', ML_MATT_TOOL);
      return direct.toString();
    }

    const fullPath = decodeURIComponent(`${parsed.hostname}${parsed.pathname}`);
    if (!/\/p\/MLB\d{6,14}|MLB-?\d{7,14}/i.test(fullPath) && !host.startsWith('produto.')) return null;

    const clean = new URL(`${parsed.origin}${parsed.pathname}`);
    if (ML_MATT_WORD) clean.searchParams.set('matt_word', ML_MATT_WORD);
    if (ML_MATT_TOOL) clean.searchParams.set('matt_tool', ML_MATT_TOOL);
    return clean.toString();
  } catch {
    return null;
  }
}

function extractExternalId(cleanMlUrl) {
  const m = cleanMlUrl.match(/MLB-?(\d{6,14})/i);
  return m ? `ML_${m[1]}` : `ML_${Buffer.from(cleanMlUrl).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 32)}`;
}

function extractSpecificUrlFromHtml(rawHtml) {
  if (!rawHtml) return null;
  const html = unescapeSlashes(rawHtml);
  const m1 = html.match(/https:\/\/www\.mercadolivre\.com\.br\/[^"'\s<>\\]+\/p\/MLB\d{6,14}/i);
  if (m1) return m1[0];
  const m2 = html.match(/https:\/\/produto\.mercadolivre\.com\.br\/MLB-?\d{7,14}(?:-[^"'\s<>\\#?]+)?/i);
  if (m2) return m2[0];
  const m3 = html.match(/https%3A%2F%2F(?:www\.|produto\.)?mercadolivre\.com\.br[^"'&\s<>]+/i);
  if (m3) {
    try {
      const dec = decodeURIComponent(m3[0]);
      if (normalizeSpecificProductUrl(dec)) return dec;
    } catch {}
  }
  const m4 = html.match(/"(?:catalog_product_id|item_id|product_id)"\s*:\s*"(MLB\d{7,14})"/i);
  if (m4) return `https://www.mercadolivre.com.br/p/${m4[1].toUpperCase()}`;
  return null;
}

async function resolveToSpecificProductUrl(context, candidateUrls) {
  for (const startUrl of candidateUrls.filter(Boolean)) {
    const direct = normalizeSpecificProductUrl(startUrl);
    if (direct) return direct;

    let current = startUrl;
    for (let hop = 0; hop < 8; hop++) {
      const validNow = normalizeSpecificProductUrl(current);
      if (validNow) return validNow;

      try {
        const res = await fetch(current, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(12000),
          headers: { 'User-Agent': DESKTOP_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' }
        });

        const loc = res.headers.get('location');
        if (loc && res.status >= 300 && res.status < 400) {
          current = new URL(loc, current).toString();
          continue;
        }

        const html = await res.text();
        const extracted = extractSpecificUrlFromHtml(html);
        if (extracted) {
          const tagged = normalizeSpecificProductUrl(extracted);
          if (tagged) return tagged;
        }

        const nextHop = unescapeSlashes(html).match(
          /https:\/\/(?:(?:www\.)?mercadolivre\.com(?:\.br)?\/(?:sec|social)|meli\.la|tbnet\.me)\/[A-Za-z0-9_/?=&-]+/i
        );
        if (nextHop && nextHop[0] !== current) {
          current = nextHop[0];
          continue;
        }
      } catch {
        break;
      }
      break;
    }

    const tab = await context.newPage();
    let found = null;
    tab.on('request', (req) => {
      if (!found) found = normalizeSpecificProductUrl(req.url());
    });

    try {
      await tab.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await tab.waitForTimeout(1800);
      found = found || normalizeSpecificProductUrl(tab.url());
      if (!found) {
        const links = await tab.evaluate(() => Array.from(document.querySelectorAll('a[href]')).map((a) => a.href));
        for (const h of links) {
          found = normalizeSpecificProductUrl(h);
          if (found) break;
        }
      }
      if (!found) {
        const fromHtml = extractSpecificUrlFromHtml(await tab.content());
        if (fromHtml) found = normalizeSpecificProductUrl(fromHtml);
      }
      if (found) return found;
    } catch {} finally {
      await tab.close();
    }
  }
  return null;
}

// ============================================================================
// FONTE 1: API OFICIAL DO MERCADO LIVRE (Produtos com desconto real e link direto)
// ============================================================================
async function scrapeMercadoLivreApi() {
  const queries = [
    'smartphone samsung',
    'air fryer',
    'fone bluetooth',
    'smart tv',
    'notebook',
    'smartwatch',
    'cafeteira',
    'console playstation',
    'aspirador robo',
    'monitor gamer'
  ];

  const results = [];
  const seenIds = new Set();

  for (const q of queries) {
    try {
      const apiUrl = `https://api.mercadolibre.com/sites/MLB/search?q=${encodeURIComponent(q)}&discount=15-100&limit=15`;
      const res = await fetch(apiUrl, {
        signal: AbortSignal.timeout(12000),
        headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' }
      });

      if (!res.ok) {
        if (res.status === 403) {
          console.log('[ML API] Acesso restrito no IP atual, seguindo para fontes parceiras...');
          break;
        }
        continue;
      }

      const data = await res.json();
      for (const item of data.results || []) {
        if (!item.original_price || item.original_price <= item.price) continue;
        if (!isValidDealTitle(item.title)) continue;

        const affiliateUrl = normalizeSpecificProductUrl(item.permalink);
        if (!affiliateUrl) continue;

        const extId = extractExternalId(affiliateUrl);
        if (seenIds.has(extId)) continue;

        const discountPct = Math.round(((item.original_price - item.price) / item.original_price) * 100);
        if (discountPct < 10 || discountPct > 85) continue;

        seenIds.add(extId);
        results.push({
          external_id: extId,
          title: item.title.trim(),
          store: 'ml',
          category: inferCategory(item.title),
          old_price: Number(item.original_price),
          price: Number(item.price),
          coupon: null,
          temp: Math.min(160, discountPct * 2),
          image: sanitizeImage(item.thumbnail),
          url: affiliateUrl,
          description: `Oferta com ${discountPct}% de desconto verificada no Mercado Livre.`
        });
      }
      await sleep(150);
    } catch {}
  }

  console.log(`[ML API] ${results.length} ofertas específicas com desconto coletadas.`);
  return results;
}

// ============================================================================
// FONTE 2: PROMOBIT MERCADO LIVRE (JSON __NEXT_DATA__ + DOM)
// ============================================================================
async function scrapePromobit(context) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto('https://www.promobit.com.br/lojas/mercado-livre/', {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });
    await page.waitForTimeout(3000);

    const rawCards = await page.evaluate(() => {
      const list = [];
      const seen = new Set();

      const nextEl = document.getElementById('__NEXT_DATA__');
      if (nextEl) {
        try {
          const json = JSON.parse(nextEl.textContent);
          const walk = (node) => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) { node.forEach(walk); return; }
            const title = node.offerTitle || node.title;
            const price = Number(node.offerPrice ?? node.price);
            const slug = node.offerSlug || node.slug;
            if (title && price > 15 && slug && !seen.has(slug)) {
              seen.add(slug);
              const photo = node.offerPhoto || node.photo || node.image || '';
              list.push({
                title: String(title).trim(),
                href: slug.startsWith('http') ? slug : `https://www.promobit.com.br/oferta/${slug}/`,
                price,
                oldPrice: Number(node.offerOldPrice ?? node.oldPrice ?? 0) || 0,
                image: photo.startsWith('http') ? photo : (photo ? `https://i.promobit.com.br/268/${photo}` : null)
              });
            }
            Object.values(node).forEach(walk);
          };
          walk(json);
        } catch {}
      }

      if (list.length === 0) {
        for (const a of document.querySelectorAll('a[href*="/oferta/"]')) {
          if (seen.has(a.href)) continue;
          let box = a.parentElement;
          for (let i = 0; i < 6 && box; i++) {
            const txt = (box.innerText || '').replace(/\s*,\s*/g, ',');
            if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length <= 900) {
              seen.add(a.href);
              const img = box.querySelector('img[src^="http"]');
              list.push({
                title: (a.innerText || '').replace(/\s+/g, ' ').trim(),
                href: a.href,
                rawText: txt,
                image: img ? img.src : null
              });
              break;
            }
            box = box.parentElement;
          }
        }
      }
      return list;
    });

    console.log(`[Promobit ML] ${rawCards.length} ofertas detectadas.`);

    for (const item of rawCards.slice(0, 15)) {
      if (!isValidDealTitle(item.title)) continue;
      let price = item.price || 0;
      let oldPrice = item.oldPrice || 0;
      if (!price && item.rawText) {
        const parsed = extractCashPrices(item.rawText);
        price = parsed.price;
        oldPrice = parsed.oldPrice;
      }
      if (!price || price <= 0) continue;

      const affiliateUrl = await resolveToSpecificProductUrl(context, [item.href]);
      if (!affiliateUrl) continue;

      const discountPct = oldPrice > price ? Math.round(((oldPrice - price) / oldPrice) * 100) : 0;
      results.push({
        external_id: extractExternalId(affiliateUrl),
        title: item.title,
        store: 'ml',
        category: inferCategory(item.title),
        old_price: oldPrice,
        price,
        coupon: null,
        temp: discountPct > 0 ? Math.min(160, discountPct * 2) : 60,
        image: sanitizeImage(item.image),
        url: affiliateUrl,
        description: 'Oferta verificada no Mercado Livre.'
      });
      await sleep(120);
    }
  } catch (err) {
    console.error(`[Promobit ML] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Promobit ML] ${results.length} produtos específicos prontos.`);
  return results;
}

// ============================================================================
// FONTE 3: GATRY (Varredura ampla de promoções do Mercado Livre)
// ============================================================================
async function scrapeGatry(context) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto('https://gatry.com', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2500);

    const rawCards = await page.evaluate(() => {
      const list = [];
      const seen = new Set();

      for (const a of document.querySelectorAll('a[href]')) {
        if (!/\/promocao\/|\/ir\/|mercadoli(?:vre|bre)\.com/i.test(a.href)) continue;
        let box = a.parentElement;
        let card = null;
        for (let i = 0; i < 6 && box; i++) {
          const txt = (box.innerText || '').replace(/\s*,\s*/g, ',');
          if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length >= 20 && txt.length <= 1200) {
            card = box;
            break;
          }
          box = box.parentElement;
        }
        if (!card) continue;

        const fullHtml = (card.innerHTML || '') + ' ' + (card.innerText || '');
        if (!/mercado\s*livre|mercadolivre|meli\.la/i.test(fullHtml)) continue;

        const lines = (card.innerText || '').split('\n').map((l) => l.trim()).filter((l) => l.length >= 14 && !/^R\$/.test(l) && !/mercado\s*livre/i.test(l));
        const title = lines[0] || '';
        if (!title || seen.has(title)) continue;
        seen.add(title);

        const links = Array.from(card.querySelectorAll('a[href]')).map((x) => x.href);
        const img = card.querySelector('img[src^="http"]:not([alt*="Mercado"])');
        list.push({
          title,
          rawText: card.innerText || '',
          links,
          image: img ? img.src : null
        });
      }
      return list;
    });

    console.log(`[Gatry] ${rawCards.length} ofertas ML detectadas.`);

    for (const item of rawCards.slice(0, 15)) {
      if (!isValidDealTitle(item.title)) continue;
      const { price, oldPrice } = extractCashPrices(item.rawText);
      if (!price || price <= 0) continue;

      const affiliateUrl = await resolveToSpecificProductUrl(context, item.links);
      if (!affiliateUrl) continue;

      results.push({
        external_id: extractExternalId(affiliateUrl),
        title: item.title,
        store: 'ml',
        category: inferCategory(item.title),
        old_price: oldPrice,
        price,
        coupon: null,
        temp: 55,
        image: sanitizeImage(item.image),
        url: affiliateUrl,
        description: 'Oferta verificada no Mercado Livre.'
      });
      await sleep(120);
    }
  } catch (err) {
    console.error(`[Gatry] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Gatry] ${results.length} produtos específicos prontos.`);
  return results;
}

// ============================================================================
// FONTE 4: FEEDS RSS DE ACHADOS (Apenas promoções reais, sem artigos)
// ============================================================================
async function scrapeRssAchados(context) {
  const feeds = [
    { name: 'Tecnoblog', url: 'https://tecnoblog.net/feed/' },
    { name: 'Olhar Digital', url: 'https://olhardigital.com.br/feed/' },
    { name: 'Canaltech', url: 'https://canaltech.com.br/rss/' }
  ];

  const results = [];
  const seenPosts = new Set();

  for (const feed of feeds) {
    try {
      const res = await fetch(feed.url, {
        signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/rss+xml, application/xml, text/xml' }
      });
      if (!res.ok) continue;

      const xml = await res.text();
      const items = xml.split('<item>').slice(1);

      for (const block of items) {
        const rawTitle = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
        const title = decodeHtml(rawTitle).replace(/^\[(?:Achados|Oferta|Promoção)\]\s*/i, '').trim();
        const link = decodeHtml((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
        const content =
          (block.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/i) || [])[1] ||
          (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || '';

        if (!isValidDealTitle(title) || seenPosts.has(title)) continue;

        const hasDealWord = /(R\$\s*\d|oferta|desconto|cupom|menor\s*preço|promoção|metade\s*do\s*preço)/i.test(title);
        const mlLinks = Array.from(
          content.matchAll(/https:\/\/(?:(?:www\.|produto\.)?mercadoli(?:vre|bre)\.com(?:\.br)?|meli\.la|tbnet\.me|canalte\.ch)\/[^"'\s<>]+/gi)
        ).map((m) => m[0]);

        if (!hasDealWord || (!/mercado\s*livre/i.test(title) && mlLinks.length === 0)) continue;

        const { price, oldPrice } = extractCashPrices(title + ' ' + decodeHtml(content));
        if (!price || price <= 0) continue;

        seenPosts.add(title);
        const imgMatch = content.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i);

        const affiliateUrl = await resolveToSpecificProductUrl(context, [...mlLinks, link]);
        if (!affiliateUrl) continue;

        results.push({
          external_id: extractExternalId(affiliateUrl),
          title,
          store: 'ml',
          category: inferCategory(title),
          old_price: oldPrice,
          price,
          coupon: null,
          temp: 55,
          image: sanitizeImage(imgMatch ? imgMatch[1] : null),
          url: affiliateUrl,
          description: 'Oferta curada e verificada no Mercado Livre.'
        });
        await sleep(120);
      }
    } catch {}
  }

  console.log(`[RSS Achados] ${results.length} produtos específicos prontos.`);
  return results;
}

// ============================================================================
// SINCRONIZAÇÃO COM SUPABASE
// ============================================================================
async function syncSupabase(offers) {
  const headers = getSupabaseHeaders();
  const cutoffDate = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();

  await fetch(
    `${SUPABASE_URL}/rest/v1/offers?created_at=lt.${encodeURIComponent(cutoffDate)}&external_id=not.like.MANUAL_*`,
    { method: 'DELETE', signal: AbortSignal.timeout(15000), headers }
  );

  await fetch(
    `${SUPABASE_URL}/rest/v1/offers?url=like.*lista.mercadolivre*&external_id=not.like.MANUAL_*`,
    { method: 'DELETE', signal: AbortSignal.timeout(15000), headers }
  );

  await fetch(
    `${SUPABASE_URL}/rest/v1/offers?title=ilike.*modelos%20pra%20comprar*&external_id=not.like.MANUAL_*`,
    { method: 'DELETE', signal: AbortSignal.timeout(15000), headers }
  );

  if (offers.length === 0) return 0;

  const existingRes = await fetch(
    `${SUPABASE_URL}/rest/v1/offers?select=external_id&limit=1000`,
    { method: 'GET', signal: AbortSignal.timeout(15000), headers }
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
    headers: getSupabaseHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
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

  console.log('Iniciando coleta automática de produtos específicos do Mercado Livre...');
  const mlApiDeals = await scrapeMercadoLivreApi();

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage']
  });

  const allCollected = [...mlApiDeals];

  try {
    const context = await browser.newContext({
      userAgent: DESKTOP_UA,
      locale: 'pt-BR',
      viewport: { width: 1366, height: 768 }
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const promobitDeals = await scrapePromobit(context);
    const gatryDeals = await scrapeGatry(context);
    const rssDeals = await scrapeRssAchados(context);

    allCollected.push(...promobitDeals, ...gatryDeals, ...rssDeals);
  } finally {
    await browser.close();
  }

  const uniqueOffers = Array.from(new Map(allCollected.map((o) => [o.external_id, o])).values());
  const insertedCount = await syncSupabase(uniqueOffers);
  console.log(`Sincronização concluída: ${uniqueOffers.length} ofertas específicas | ${insertedCount} novas salvas no Supabase.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
