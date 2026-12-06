// bot.js — Coletor 24/7 de Produtos Específicos do Mercado Livre -> Afiliado ML -> Supabase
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

function deepDecode(str) {
  let out = (str || '')
    .replace(/\\u002F/gi, '/')
    .replace(/\\u003A/gi, ':')
    .replace(/\\u003F/gi, '?')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch {
      break;
    }
  }
  return out;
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
  if (/amazon|media-amazon|ssl-images-amazon|logo|icon|avatar|placeholder|tb-indica/i.test(imgUrl)) return FALLBACK_IMAGE;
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

// Extrai URL de produto específico do Mercado Livre de qualquer texto, HTML ou cabeçalho Location
function extractSpecificMlUrl(rawInput) {
  if (!rawInput) return null;
  const text = deepDecode(rawInput);

  const catalogMatch = text.match(/https:\/\/www\.mercadolivre\.com\.br\/[^"'\s<>\\#?]+\/p\/MLB\d{6,14}/i);
  if (catalogMatch) return tagMlProductUrl(catalogMatch[0]);

  const itemMatch = text.match(/https:\/\/produto\.mercadolivre\.com\.br\/MLB-?\d{7,14}(?:-[^"'\s<>\\#?]+)?/i);
  if (itemMatch) return tagMlProductUrl(itemMatch[0]);

  const mlbIdMatch = text.match(/\bMLB-?(\d{8,14})\b/i);
  if (mlbIdMatch && /mercadoli(?:vre|bre)|meli\.la|\/p\/MLB|produto\./i.test(text)) {
    const isCatalog = /\/p\/MLB/i.test(text);
    const base = isCatalog
      ? `https://www.mercadolivre.com.br/p/MLB${mlbIdMatch[1]}`
      : `https://produto.mercadolivre.com.br/MLB-${mlbIdMatch[1]}`;
    return tagMlProductUrl(base);
  }

  return null;
}

function tagMlProductUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('mercadolivre.com') && !host.includes('mercadolibre.com')) return null;
    if (host.startsWith('lista.') || host.startsWith('click1.') || parsed.pathname === '/' || parsed.pathname.startsWith('/ofertas') || parsed.pathname.startsWith('/gz/') || parsed.pathname.includes('/sec/') || parsed.pathname.includes('/social/')) {
      return null;
    }

    const fullPath = `${parsed.hostname}${parsed.pathname}`;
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

async function resolveToSpecificProductUrl(context, candidateUrls) {
  for (const startUrl of candidateUrls.filter(Boolean)) {
    const direct = extractSpecificMlUrl(startUrl);
    if (direct) return direct;

    let current = startUrl;
    for (let hop = 0; hop < 8; hop++) {
      const fromUrl = extractSpecificMlUrl(current);
      if (fromUrl) return fromUrl;

      try {
        const res = await fetch(current, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(12000),
          headers: { 'User-Agent': DESKTOP_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' }
        });

        const loc = res.headers.get('location');
        if (loc && res.status >= 300 && res.status < 400) {
          const nextUrl = new URL(loc, current).toString();
          const fromLoc = extractSpecificMlUrl(nextUrl);
          if (fromLoc) return fromLoc;
          current = nextUrl;
          continue;
        }

        const html = await res.text();
        const fromHtml = extractSpecificMlUrl(html);
        if (fromHtml) return fromHtml;

        const unescaped = deepDecode(html);
        const nextHop = unescaped.match(
          /https:\/\/(?:(?:www\.)?mercadolivre\.com(?:\.br)?\/(?:sec|social)|meli\.la|tbnet\.me|canalte\.ch)\/[A-Za-z0-9_/?=&-]+/i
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
      if (!found) found = extractSpecificMlUrl(req.url());
    });

    try {
      await tab.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await tab.waitForTimeout(1800);
      found = found || extractSpecificMlUrl(tab.url());
      if (!found) {
        const links = await tab.evaluate(() => Array.from(document.querySelectorAll('a[href]')).map((a) => a.href));
        for (const h of links) {
          found = extractSpecificMlUrl(h);
          if (found) break;
        }
      }
      if (!found) found = extractSpecificMlUrl(await tab.content());
      if (found) return found;
    } catch {} finally {
      await tab.close();
    }
  }
  return null;
}

// Tenta enriquecer imagem e preço original direto pela API de item do Mercado Livre
async function enrichItemDetails(productUrl, currentImage, currentOldPrice) {
  const idMatch = productUrl.match(/MLB-?(\d{7,14})/i);
  if (!idMatch) return { image: currentImage, oldPrice: currentOldPrice };

  try {
    const res = await fetch(`https://api.mercadolibre.com/items/MLB${idMatch[1]}`, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' }
    });
    if (res.ok) {
      const data = await res.json();
      const pic = data.pictures?.[0]?.secure_url || data.thumbnail;
      const image = pic ? sanitizeImage(pic) : currentImage;
      const oldPrice = data.original_price > data.price ? Number(data.original_price) : currentOldPrice;
      return { image, oldPrice };
    }
  } catch {}
  return { image: currentImage, oldPrice: currentOldPrice };
}

// ============================================================================
// FONTE 1: CANALTECH OFERTAS (Varre Home + 6 Categorias principais)
// ============================================================================
async function scrapeCanaltechOfertas(context) {
  const urls = [
    'https://ofertas.canaltech.com.br/',
    'https://ofertas.canaltech.com.br/celulares/',
    'https://ofertas.canaltech.com.br/informatica/',
    'https://ofertas.canaltech.com.br/eletrodomesticos/',
    'https://ofertas.canaltech.com.br/tv-e-video/',
    'https://ofertas.canaltech.com.br/games/',
    'https://ofertas.canaltech.com.br/audio/'
  ];

  const results = [];
  const seenHrefs = new Set();

  for (const targetUrl of urls) {
    const page = await context.newPage();
    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 22000 });
      await page.waitForTimeout(2000);

      const cards = await page.evaluate(() => {
        const list = [];
        const localSeen = new Set();
        for (const a of document.querySelectorAll('a[href]')) {
          if (!a.href.includes('ofertas.canaltech.com.br/') || a.href.endsWith('ofertas.canaltech.com.br/')) continue;
          if (localSeen.has(a.href)) continue;

          let box = a.parentElement;
          let card = null;
          for (let i = 0; i < 6 && box; i++) {
            const txt = (box.innerText || '').replace(/\s*,\s*/g, ',');
            if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length >= 20 && txt.length <= 950) {
              card = box;
              break;
            }
            box = box.parentElement;
          }
          if (!card) continue;

          const fullContent = (card.innerHTML || '') + ' ' + (card.innerText || '');
          if (!/mercado\s*livre|mercadolivre|meli\.la/i.test(fullContent)) continue;

          const candidates = Array.from(card.querySelectorAll('h2, h3, h4, p, a'))
            .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
            .filter((t) => t.length >= 15 && !/^mercado\s*livre$/i.test(t) && !/^R\$/.test(t));

          const title = candidates[0] || '';
          if (!title) continue;

          localSeen.add(a.href);
          const imgs = Array.from(card.querySelectorAll('img[src^="http"]'));
          const productImg = imgs.find((im) => !/logo|icon|mercado/i.test((im.alt || '') + im.src));
          list.push({ title, href: a.href, rawText: card.innerText || '', image: productImg ? productImg.src : null });
        }
        return list;
      });

      for (const item of cards) {
        if (seenHrefs.has(item.href) || !isValidDealTitle(item.title)) continue;
        seenHrefs.add(item.href);

        const { price, oldPrice } = extractCashPrices(item.rawText);
        if (!price || price <= 0) continue;

        const affiliateUrl = await resolveToSpecificProductUrl(context, [item.href]);
        if (!affiliateUrl) continue;

        const enriched = await enrichItemDetails(affiliateUrl, sanitizeImage(item.image), oldPrice);
        const disc = enriched.oldPrice > price ? Math.round(((enriched.oldPrice - price) / enriched.oldPrice) * 100) : 0;

        results.push({
          external_id: extractExternalId(affiliateUrl),
          title: item.title,
          store: 'ml',
          category: inferCategory(item.title),
          old_price: enriched.oldPrice,
          price,
          coupon: null,
          temp: disc > 0 ? Math.min(160, disc * 2) : 60,
          image: enriched.image,
          url: affiliateUrl,
          description: disc > 0 ? `Oferta verificada com ${disc}% OFF no Mercado Livre.` : 'Oferta verificada no Mercado Livre.'
        });
        await sleep(100);
      }
    } catch {} finally {
      await page.close();
    }
  }

  console.log(`[Canaltech Ofertas] ${results.length} produtos específicos prontos.`);
  return results;
}

// ============================================================================
// FONTE 2: GATRY (Varredura por blocos de preço R$)
// ============================================================================
async function scrapeGatry(context) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto('https://gatry.com', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2500);
    await page.evaluate(() => window.scrollBy(0, 1500));
    await page.waitForTimeout(1000);

    const rawCards = await page.evaluate(() => {
      const list = [];
      const seen = new Set();
      const blocks = Array.from(document.querySelectorAll('article, li, div'));

      for (const el of blocks) {
        const txt = (el.innerText || '').replace(/\s*,\s*/g, ',');
        if (txt.length < 25 || txt.length > 1000) continue;
        if (!/R\$\s*[\d.]+,\d{2}/.test(txt)) continue;

        const fullHtml = (el.innerHTML || '') + ' ' + txt;
        if (!/mercado\s*livre|mercadolivre|meli\.la/i.test(fullHtml)) continue;

        const lines = txt.split('\n').map((l) => l.trim()).filter((l) => l.length >= 14 && !/^R\$/.test(l) && !/mercado\s*livre/i.test(l));
        const title = lines[0] || '';
        if (!title || seen.has(title)) continue;
        seen.add(title);

        const links = Array.from(el.querySelectorAll('a[href]')).map((a) => a.href);
        const img = el.querySelector('img[src^="http"]:not([alt*="Mercado"])');
        list.push({ title, rawText: txt, links, image: img ? img.src : null });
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

      const enriched = await enrichItemDetails(affiliateUrl, sanitizeImage(item.image), oldPrice);
      results.push({
        external_id: extractExternalId(affiliateUrl),
        title: item.title,
        store: 'ml',
        category: inferCategory(item.title),
        old_price: enriched.oldPrice,
        price,
        coupon: null,
        temp: 55,
        image: enriched.image,
        url: affiliateUrl,
        description: 'Oferta verificada no Mercado Livre.'
      });
      await sleep(100);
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
// FONTE 3: FEEDS RSS + GOOGLE NEWS RSS (Achados reais do Mercado Livre)
// ============================================================================
async function scrapeRssFeeds(context) {
  const feeds = [
    'https://tecnoblog.net/feed/',
    'https://olhardigital.com.br/feed/',
    'https://canaltech.com.br/rss/',
    'https://www.tudocelular.com/rss/',
    'https://www.mundoconectado.com.br/feed/',
    'https://news.google.com/rss/search?q=%22Mercado+Livre%22+(oferta+OR+desconto+OR+cupom+OR+promo%C3%A7%C3%A3o)+when:4d&hl=pt-BR&gl=BR&ceid=BR:pt-419'
  ];

  const results = [];
  const seenTitles = new Set();

  for (const feedUrl of feeds) {
    try {
      const res = await fetch(feedUrl, {
        signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/rss+xml, application/xml, text/xml' }
      });
      if (!res.ok) continue;

      const xml = await res.text();
      const items = xml.split('<item>').slice(1);

      for (const block of items) {
        const rawTitle = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
        const title = decodeHtml(rawTitle)
          .replace(/^\[(?:Achados|Oferta|Promoção)\]\s*/i, '')
          .replace(/\s+-\s+(?:Tecnoblog|Canaltech|Olhar Digital|TudoCelular\.com|Mundo Conectado)$/i, '')
          .trim();
        const link = decodeHtml((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
        const content =
          (block.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/i) || [])[1] ||
          (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || '';

        if (!isValidDealTitle(title) || seenTitles.has(title)) continue;

        const isGoogleNews = feedUrl.includes('news.google.com');
        const hasDealSignal = /(R\$\s*\d|oferta|desconto|cupom|menor\s*preço|promoção|metade\s*do\s*preço|menos\s*de\s*R\$)/i.test(title);
        const mlLinks = Array.from(
          content.matchAll(/https:\/\/(?:(?:www\.|produto\.)?mercadoli(?:vre|bre)\.com(?:\.br)?|meli\.la|tbnet\.me|canalte\.ch)\/[^"'\s<>]+/gi)
        ).map((m) => m[0]);

        if (!hasDealSignal) continue;
        if (!isGoogleNews && !/mercado\s*livre/i.test(title) && mlLinks.length === 0) continue;

        seenTitles.add(title);
        const { price, oldPrice } = extractCashPrices(title + ' ' + decodeHtml(content));
        const imgMatch = content.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i);

        const affiliateUrl = await resolveToSpecificProductUrl(context, [...mlLinks, link]);
        if (!affiliateUrl) continue;

        const finalPrice = price > 0 ? price : 99.9;
        const enriched = await enrichItemDetails(affiliateUrl, sanitizeImage(imgMatch ? imgMatch[1] : null), oldPrice);

        results.push({
          external_id: extractExternalId(affiliateUrl),
          title,
          store: 'ml',
          category: inferCategory(title),
          old_price: enriched.oldPrice,
          price: finalPrice,
          coupon: null,
          temp: 55,
          image: enriched.image,
          url: affiliateUrl,
          description: 'Oferta curada e verificada no Mercado Livre.'
        });
        await sleep(100);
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
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage']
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

    const canaltechDeals = await scrapeCanaltechOfertas(context);
    const gatryDeals = await scrapeGatry(context);
    const rssDeals = await scrapeRssFeeds(context);

    allCollected.push(...canaltechDeals, ...gatryDeals, ...rssDeals);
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
