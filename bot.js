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

function isValidProductTitle(title) {
  const clean = (title || '').replace(/\s+/g, ' ').trim();
  if (clean.length < 12) return false;
  if (/^(mercado\s*livre|ver\s*oferta|ir\s*para\s*loja|pegar\s*promoção|ofertas?|mais\s*vendidos)$/i.test(clean)) {
    return false;
  }
  if (/\b(amazon|magalu|magazine\s*luiza|shopee|kabum|aliexpress|casas\s*bahia|carrefour|fast\s*shop|ponto\s*frio|extra\.com)\b/i.test(clean)) {
    return false;
  }
  return true;
}

function sanitizeProductImage(imgUrl) {
  if (!imgUrl || typeof imgUrl !== 'string') return FALLBACK_IMAGE;
  if (/amazon|media-amazon|ssl-images-amazon|logo|icon|avatar|placeholder/i.test(imgUrl)) {
    return FALLBACK_IMAGE;
  }
  return imgUrl.replace(/^http:\/\//i, 'https://');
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
    const targetPrice = parseFloat(porMatch[1].replace(/\./g, '').replace(',', '.'));
    if (Number.isFinite(targetPrice) && targetPrice >= 15) {
      const higher = matches.filter((p) => p > targetPrice * 1.05 && p < targetPrice * 4);
      return { price: targetPrice, oldPrice: higher.length > 0 ? Math.max(...higher) : 0 };
    }
  }

  if (matches.length === 0) return { price: 0, oldPrice: 0 };
  const price = Math.min(...matches);
  const higher = matches.filter((p) => p > price * 1.05 && p < price * 4);
  return { price, oldPrice: higher.length > 0 ? Math.max(...higher) : 0 };
}

function inferCategory(title) {
  const t = (title || '').toLowerCase();
  if (/(tv|smartphone|celular|iphone|samsung|galaxy|motorola|xiaomi|fone|headset|notebook|monitor|ssd|alexa|echo|kindle|tablet|carregador|power bank|caixinha|jbl|smartwatch|garmin|mouse|teclado)/.test(t)) {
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

// Aceita SOMENTE URLs de produtos específicos do Mercado Livre (com ID MLB)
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

    if (!host.includes('mercadolivre.com') && !host.includes('mercadolibre.com')) {
      return null;
    }

    if (
      host.startsWith('lista.') ||
      host.startsWith('click1.') ||
      parsed.pathname === '/' ||
      parsed.pathname.startsWith('/ofertas') ||
      parsed.pathname.startsWith('/mais-vendidos') ||
      parsed.pathname.includes('/sec/') ||
      parsed.pathname.includes('/social/') ||
      parsed.pathname.startsWith('/gz/')
    ) {
      return null;
    }

    const fullPath = decodeURIComponent(`${parsed.hostname}${parsed.pathname}`);
    const hasSpecificId =
      /\/p\/MLB\d{6,14}/i.test(fullPath) ||
      /MLB-?\d{7,14}/i.test(fullPath) ||
      host.startsWith('produto.');

    if (!hasSpecificId) return null;

    const clean = new URL(`${parsed.origin}${parsed.pathname}`);
    if (ML_MATT_WORD) clean.searchParams.set('matt_word', ML_MATT_WORD);
    if (ML_MATT_TOOL) clean.searchParams.set('matt_tool', ML_MATT_TOOL);
    return clean.toString();
  } catch {
    return null;
  }
}

function extractExternalId(cleanMlUrl) {
  const idMatch = cleanMlUrl.match(/MLB-?(\d{6,14})/i);
  if (idMatch) return `ML_${idMatch[1]}`;
  return `ML_${Buffer.from(cleanMlUrl).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 32)}`;
}

function extractSpecificUrlFromHtml(rawHtml) {
  if (!rawHtml) return null;
  const html = unescapeSlashes(rawHtml);

  const catalogMatch = html.match(
    /https:\/\/www\.mercadolivre\.com\.br\/[^"'\s<>\\]+\/p\/MLB\d{6,14}/i
  );
  if (catalogMatch) return catalogMatch[0];

  const itemMatch = html.match(
    /https:\/\/produto\.mercadolivre\.com\.br\/MLB-?\d{7,14}(?:-[^"'\s<>\\#?]+)?/i
  );
  if (itemMatch) return itemMatch[0];

  const encodedMatch = html.match(
    /https%3A%2F%2F(?:www\.|produto\.)?mercadolivre\.com\.br[^"'&\s<>]+/i
  );
  if (encodedMatch) {
    try {
      const decoded = decodeURIComponent(encodedMatch[0]);
      if (normalizeSpecificProductUrl(decoded)) return decoded;
    } catch {}
  }

  const jsonIdMatch = html.match(/"(?:catalog_product_id|item_id|product_id)"\s*:\s*"(MLB\d{7,14})"/i);
  if (jsonIdMatch) {
    return `https://www.mercadolivre.com.br/p/${jsonIdMatch[1].toUpperCase()}`;
  }

  return null;
}

async function resolveToSpecificProductUrl(context, candidateUrls) {
  const queue = candidateUrls.filter(Boolean);

  for (const startUrl of queue) {
    const alreadyValid = normalizeSpecificProductUrl(startUrl);
    if (alreadyValid) return alreadyValid;

    let current = startUrl;
    for (let hop = 0; hop < 8; hop++) {
      const validNow = normalizeSpecificProductUrl(current);
      if (validNow) return validNow;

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
        const extracted = extractSpecificUrlFromHtml(html);
        if (extracted) {
          const tagged = normalizeSpecificProductUrl(extracted);
          if (tagged) return tagged;
        }

        const unescaped = unescapeSlashes(html);
        const nextHop = unescaped.match(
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

    // Abre no Chromium para extrair o link específico de páginas /social/ ou redirecionamentos JS
    const tab = await context.newPage();
    let foundInBrowser = null;

    tab.on('request', (req) => {
      if (!foundInBrowser) {
        const valid = normalizeSpecificProductUrl(req.url());
        if (valid) foundInBrowser = valid;
      }
    });

    try {
      await tab.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await tab.waitForTimeout(2000);

      foundInBrowser = foundInBrowser || normalizeSpecificProductUrl(tab.url());

      if (!foundInBrowser) {
        const domLinks = await tab.evaluate(() =>
          Array.from(document.querySelectorAll('a[href]')).map((a) => a.href)
        );
        for (const href of domLinks) {
          const valid = normalizeSpecificProductUrl(href);
          if (valid) {
            foundInBrowser = valid;
            break;
          }
        }
      }

      if (!foundInBrowser) {
        const fromHtml = extractSpecificUrlFromHtml(await tab.content());
        if (fromHtml) foundInBrowser = normalizeSpecificProductUrl(fromHtml);
      }

      if (foundInBrowser) return foundInBrowser;
    } catch {
      // Ignora falha pontual
    } finally {
      await tab.close();
    }
  }

  return null;
}

async function enrichFromMlProductPage(productUrl, currentImage) {
  if (currentImage && currentImage !== FALLBACK_IMAGE && /mlstatic\.com/i.test(currentImage)) {
    return currentImage;
  }
  try {
    const cleanTarget = new URL(productUrl);
    cleanTarget.search = '';
    const res = await fetch(cleanTarget.toString(), {
      signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': DESKTOP_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' }
    });
    if (!res.ok) return currentImage || FALLBACK_IMAGE;
    const html = await res.text();
    const ogImg =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["'](https:\/\/[^"']+)["']/i) ||
      html.match(/https:\/\/http2\.mlstatic\.com\/D_NQ_NP_[^"'\s]+\.(?:webp|jpg|jpeg)/i);
    if (ogImg) {
      return sanitizeProductImage(ogImg[1] || ogImg[0]);
    }
  } catch {
    // Mantém imagem atual
  }
  return currentImage || FALLBACK_IMAGE;
}

// ============================================================================
// FONTE 1: VITRINES OFICIAIS DO MERCADO LIVRE
// ============================================================================
async function scrapeMercadoLivreVitrines(context) {
  const vitrines = [
    { url: 'https://www.mercadolivre.com.br/ofertas', label: 'Ofertas', requireDiscount: false },
    { url: 'https://www.mercadolivre.com.br/mais-vendidos/MLB1051', label: 'Celulares', requireDiscount: true },
    { url: 'https://www.mercadolivre.com.br/mais-vendidos/MLB1648', label: 'Informática', requireDiscount: true },
    { url: 'https://www.mercadolivre.com.br/mais-vendidos/MLB1574', label: 'Casa & Cozinha', requireDiscount: true }
  ];

  const results = [];
  const seenUrls = new Set();

  for (const vitrine of vitrines) {
    const page = await context.newPage();
    try {
      await page.goto(vitrine.url, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(2500);
      await page.evaluate(() => window.scrollBy(0, 1400));
      await page.waitForTimeout(800);

      const pageTitle = await page.title();
      const rawItems = await page.evaluate(() => {
        const anchors = Array.from(document.querySelectorAll('a[href]'));
        const list = [];
        const localSeen = new Set();

        for (const a of anchors) {
          let decodedHref = a.href || '';
          try {
            decodedHref = decodeURIComponent(decodedHref);
          } catch {}

          const prodMatch =
            decodedHref.match(/https:\/\/www\.mercadolivre\.com\.br\/[^"'\s#?]+\/p\/MLB\d{6,14}/i) ||
            decodedHref.match(/https:\/\/produto\.mercadolivre\.com\.br\/MLB-?\d{7,14}(?:-[^"'\s#?]+)?/i);

          if (!prodMatch) continue;
          const cleanProductUrl = prodMatch[0];
          if (localSeen.has(cleanProductUrl)) continue;

          let box = a.parentElement;
          let card = null;
          for (let i = 0; i < 6 && box; i++) {
            const txt = box.innerText || '';
            if (/R\$/.test(txt) && txt.length >= 20 && txt.length <= 800) {
              card = box;
              break;
            }
            box = box.parentElement;
          }
          if (!card) continue;

          const titleEl = card.querySelector('h2, h3, [class*="title"], a[title]');
          const title = (
            (titleEl && (titleEl.getAttribute('title') || titleEl.innerText)) ||
            a.getAttribute('title') ||
            a.innerText ||
            ''
          )
            .replace(/\s+/g, ' ')
            .trim();

          if (!title || title.length < 12) continue;

          const img = card.querySelector('img[src*="mlstatic.com"], img[data-src*="mlstatic.com"]');
          const imgSrc = img ? img.getAttribute('data-src') || img.src : null;

          localSeen.add(cleanProductUrl);
          list.push({ title, href: cleanProductUrl, rawText: card.innerText || '', image: imgSrc });
        }
        return list;
      });

      console.log(`[ML ${vitrine.label}] "${pageTitle}" -> ${rawItems.length} itens encontrados.`);

      for (const item of rawItems.slice(0, 12)) {
        if (!isValidProductTitle(item.title)) continue;
        const affiliateUrl = normalizeSpecificProductUrl(item.href);
        if (!affiliateUrl || seenUrls.has(affiliateUrl)) continue;

        const { price, oldPrice } = extractCashPrices(item.rawText);
        if (!price || price <= 0) continue;
        if (vitrine.requireDiscount && (!oldPrice || oldPrice <= price)) continue;

        seenUrls.add(affiliateUrl);
        const discountPct =
          oldPrice > price ? Math.round(((oldPrice - price) / oldPrice) * 100) : 0;

        results.push({
          external_id: extractExternalId(affiliateUrl),
          title: item.title,
          store: 'ml',
          category: inferCategory(item.title),
          old_price: oldPrice,
          price,
          coupon: null,
          temp: discountPct > 0 ? Math.min(160, discountPct * 2) : 60,
          image: sanitizeProductImage(item.image),
          url: affiliateUrl,
          description:
            discountPct > 0
              ? `Oferta verificada com ${discountPct}% de desconto no Mercado Livre.`
              : 'Oferta oficial em destaque no Mercado Livre.'
        });
      }
    } catch (err) {
      console.error(`[ML ${vitrine.label}] Erro: ${err.message}`);
    } finally {
      await page.close();
    }
  }

  console.log(`[ML Vitrines] Total pronto: ${results.length}.`);
  return results;
}

// ============================================================================
// FONTE 2: FEEDS RSS DE ACHADOS (Tecnoblog, Olhar Digital, Canaltech, TecMundo)
// ============================================================================
async function scrapeRssAchados(context) {
  const feeds = [
    { name: 'Tecnoblog', url: 'https://tecnoblog.net/feed/' },
    { name: 'Olhar Digital', url: 'https://olhardigital.com.br/feed/' },
    { name: 'Canaltech', url: 'https://canaltech.com.br/rss/' },
    { name: 'TecMundo', url: 'https://www.tecmundo.com.br/rss' }
  ];

  const results = [];
  const seenPosts = new Set();

  for (const feed of feeds) {
    try {
      const res = await fetch(feed.url, {
        signal: AbortSignal.timeout(15000),
        headers: {
          'User-Agent': DESKTOP_UA,
          Accept: 'application/rss+xml, application/xml, text/xml'
        }
      });

      if (!res.ok) {
        console.log(`[RSS ${feed.name}] HTTP ${res.status}`);
        continue;
      }

      const xml = await res.text();
      const items = xml.split('<item>').slice(1);
      const mlPosts = [];

      for (const block of items) {
        const rawTitle = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
        const title = decodeHtml(rawTitle)
          .replace(/^\[(?:Achados|Oferta|Promoção)\]\s*/i, '')
          .trim();
        const link = decodeHtml((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
        const content =
          (block.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/i) || [])[1] ||
          (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] ||
          '';

        if (!isValidProductTitle(title) || seenPosts.has(title)) continue;

        const hasMlInTitle = /mercado\s*livre/i.test(title);
        const mlLinks = Array.from(
          content.matchAll(
            /https:\/\/(?:(?:www\.|produto\.)?mercadoli(?:vre|bre)\.com(?:\.br)?|meli\.la|tbnet\.me|canalte\.ch)\/[^"'\s<>]+/gi
          )
        ).map((m) => m[0]);

        if (!hasMlInTitle && mlLinks.length === 0) continue;

        const { price, oldPrice } = extractCashPrices(title + ' ' + decodeHtml(content));
        if (!price || price <= 0) continue;

        seenPosts.add(title);
        const imgMatch = content.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i);

        mlPosts.push({
          title,
          postUrl: link,
          outboundLinks: mlLinks,
          price,
          oldPrice,
          image: sanitizeProductImage(imgMatch ? imgMatch[1] : null)
        });
      }

      console.log(`[RSS ${feed.name}] ${items.length} posts lidos | ${mlPosts.length} do Mercado Livre.`);

      for (const post of mlPosts.slice(0, 12)) {
        const affiliateUrl = await resolveToSpecificProductUrl(context, [
          ...post.outboundLinks,
          post.postUrl
        ]);
        if (!affiliateUrl) continue;

        const finalImage = await enrichFromMlProductPage(affiliateUrl, post.image);

        results.push({
          external_id: extractExternalId(affiliateUrl),
          title: post.title,
          store: 'ml',
          category: inferCategory(post.title),
          old_price: post.oldPrice,
          price: post.price,
          coupon: null,
          temp: 55,
          image: finalImage,
          url: affiliateUrl,
          description: 'Oferta curada e verificada no Mercado Livre.'
        });
        await sleep(120);
      }
    } catch (err) {
      console.error(`[RSS ${feed.name}] Erro: ${err.message}`);
    }
  }

  console.log(`[RSS Geral] Total convertido: ${results.length}.`);
  return results;
}

// ============================================================================
// FONTE 3: CANALTECH OFERTAS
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

    const cards = await page.evaluate(() => {
      const allLinks = Array.from(document.querySelectorAll('a[href]'));
      const seen = new Set();
      const list = [];

      for (const a of allLinks) {
        if (!a.href.includes('ofertas.canaltech.com.br/') || a.href.endsWith('ofertas.canaltech.com.br/')) continue;
        if (seen.has(a.href)) continue;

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

        seen.add(a.href);
        const imgs = Array.from(card.querySelectorAll('img[src^="http"]'));
        const productImg = imgs.find((im) => !/logo|icon|mercado/i.test((im.alt || '') + im.src));

        list.push({
          title,
          href: a.href,
          rawText: card.innerText || '',
          image: productImg ? productImg.src : null
        });
      }
      return list;
    });

    console.log(`[Canaltech Ofertas] ${cards.length} ofertas ML encontradas.`);

    for (const item of cards.slice(0, 12)) {
      if (!isValidProductTitle(item.title)) continue;
      const { price, oldPrice } = extractCashPrices(item.rawText);
      if (!price || price <= 0) continue;

      const affiliateUrl = await resolveToSpecificProductUrl(context, [item.href]);
      if (!affiliateUrl) continue;

      const finalImage = await enrichFromMlProductPage(affiliateUrl, sanitizeProductImage(item.image));

      results.push({
        external_id: extractExternalId(affiliateUrl),
        title: item.title,
        store: 'ml',
        category: inferCategory(item.title),
        old_price: oldPrice,
        price,
        coupon: null,
        temp: 50,
        image: finalImage,
        url: affiliateUrl,
        description: 'Oferta verificada no Mercado Livre.'
      });
      await sleep(120);
    }
  } catch (err) {
    console.error(`[Canaltech Ofertas] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Canaltech Ofertas] Total convertido: ${results.length}.`);
  return results;
}

// ============================================================================
// SINCRONIZAÇÃO COM SUPABASE
// ============================================================================
async function syncSupabase(offers) {
  const headers = getSupabaseHeaders();
  const fifteenDaysMs = 15 * 24 * 60 * 60 * 1000;
  const cutoffDate = new Date(Date.now() - fifteenDaysMs).toISOString();

  await fetch(
    `${SUPABASE_URL}/rest/v1/offers?created_at=lt.${encodeURIComponent(cutoffDate)}&external_id=not.like.MANUAL_*`,
    { method: 'DELETE', signal: AbortSignal.timeout(15000), headers }
  );

  await fetch(
    `${SUPABASE_URL}/rest/v1/offers?url=like.*lista.mercadolivre*&external_id=not.like.MANUAL_*`,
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

  console.log('Iniciando coleta automática de produtos específicos do Mercado Livre...');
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

    const vitrineDeals = await scrapeMercadoLivreVitrines(context);
    const rssDeals = await scrapeRssAchados(context);
    const canaltechDeals = await scrapeCanaltechOfertas(context);

    allCollected.push(...vitrineDeals, ...rssDeals, ...canaltechDeals);
  } finally {
    await browser.close();
  }

  const uniqueOffers = Array.from(new Map(allCollected.map((o) => [o.external_id, o])).values());
  const insertedCount = await syncSupabase(uniqueOffers);
  console.log(
    `Sincronização concluída: ${uniqueOffers.length} produtos específicos coletados | ${insertedCount} novos salvos no Supabase.`
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
