// bot.js — Coletor 24/7 (25+ Produtos Específicos ML + Fotos Oficiais mlstatic -> Supabase)
const { chromium } = require('playwright');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_KEY || '').trim();
const ML_MATT_WORD = (process.env.ML_MATT_WORD || '').trim();
const ML_MATT_TOOL = (process.env.ML_MATT_TOOL || '').trim();

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const PREVIEW_UA = 'WhatsApp/2.23.20.0';
const FALLBACK_IMAGE =
  'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=500&q=80';

const TARGET_MIN_OFFERS = 32;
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

function normalizeMlImage(imgUrl) {
  if (!imgUrl || typeof imgUrl !== 'string') return null;
  const clean = imgUrl.trim().replace(/^http:\/\//i, 'https://');
  if (!/mlstatic\.com/i.test(clean)) return null;
  if (/logo|icon|avatar|placeholder|sprite/i.test(clean)) return null;
  return clean.replace(/-[IV]\.(jpg|jpeg|webp|png)$/i, '-O.$1');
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
  if (/(tv|smartphone|celular|iphone|samsung|galaxy|motorola|xiaomi|fone|headset|notebook|monitor|ssd|alexa|echo|kindle|tablet|carregador|power bank|caixinha|jbl|smartwatch|garmin|mouse|teclado|roteador|impressora)/.test(t)) return 'Eletrônicos';
  if (/(air fryer|fritadeira|cafeteira|liquidificador|panela|aspirador|micro-ondas|geladeira|fogão|cozinha|mop|ferro de passar|ventilador|lavadora|furadeira|parafusadeira)/.test(t)) return 'Casa & Cozinha';
  if (/(ps5|playstation|xbox|nintendo|switch|controle|dualsense|jogo|game|gamer)/.test(t)) return 'Games';
  if (/(tênis|tenis|camiseta|bermuda|mochila|jaqueta|corrida|academia|whey|creatina|chinelo|sapato|perfume)/.test(t)) return 'Moda & Esporte';
  return 'Ofertas';
}

function tagMlProductUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('mercadolivre.com') && !host.includes('mercadolibre.com')) return null;
    if (
      host.startsWith('lista.') ||
      host.startsWith('click1.') ||
      parsed.pathname === '/' ||
      parsed.pathname.startsWith('/ofertas') ||
      parsed.pathname.startsWith('/gz/') ||
      parsed.pathname.includes('/sec/') ||
      parsed.pathname.includes('/social/')
    ) {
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
          signal: AbortSignal.timeout(10000),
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
          /https:\/\/(?:(?:www\.)?mercadolivre\.com(?:\.br)?\/(?:sec|social)|meli\.la|tbnet\.me|canalte\.ch|redir\.promobit\.com\.br)\/[A-Za-z0-9_/?=&-]+/i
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
      await tab.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 14000 });
      await tab.waitForTimeout(1600);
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

// Busca a foto oficial (http2.mlstatic.com) direto na página específica do produto no Mercado Livre
async function fetchOfficialProductDetails(enrichPage, affiliateUrl, fallbackTitle, price, oldPrice) {
  let cleanUrl = affiliateUrl;
  try {
    const u = new URL(affiliateUrl);
    u.search = '';
    cleanUrl = u.toString();
  } catch {}

  let officialImage = null;
  let finalOldPrice = oldPrice;

  // 1. Consulta leve com User-Agent de pré-visualização (retorna og:image oficial do anúncio)
  for (const ua of [PREVIEW_UA, DESKTOP_UA]) {
    if (officialImage) break;
    try {
      const res = await fetch(cleanUrl, {
        signal: AbortSignal.timeout(10000),
        headers: { 'User-Agent': ua, 'Accept-Language': 'pt-BR,pt;q=0.9' }
      });
      if (!res.ok) continue;
      const html = await res.text();

      const ogImg =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["'](https:\/\/[^"']+)["']/i) ||
        html.match(/https:\/\/http2\.mlstatic\.com\/D_NQ_NP_[^"'\s<>\\]+\.(?:webp|jpg|jpeg)/i);
      if (ogImg) {
        officialImage = normalizeMlImage(ogImg[1] || ogImg[0]);
      }

      if (!finalOldPrice || finalOldPrice <= price) {
        const origMatch = html.match(/"original_price"\s*:\s*(\d+(?:\.\d+)?)/i);
        if (origMatch && Number(origMatch[1]) > price) {
          finalOldPrice = Number(origMatch[1]);
        }
      }
    } catch {}
  }

  // 2. Fallback via Chromium caso o fetch direto não tenha retornado a foto mlstatic
  if (!officialImage && enrichPage) {
    try {
      await enrichPage.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
      await enrichPage.waitForTimeout(1200);
      const domImg = await enrichPage.evaluate(() => {
        const meta = document.querySelector('meta[property="og:image"]');
        if (meta && /mlstatic\.com/i.test(meta.content)) return meta.content;
        const img = document.querySelector('img[src*="http2.mlstatic.com/D_"], img[data-src*="http2.mlstatic.com/D_"]');
        return img ? (img.getAttribute('data-src') || img.src) : null;
      });
      officialImage = normalizeMlImage(domImg);
    } catch {}
  }

  return {
    title: fallbackTitle,
    image: officialImage || FALLBACK_IMAGE,
    price,
    oldPrice: finalOldPrice
  };
}

// ============================================================================
// FONTE 1: GATRY (Com rolagem profunda para capturar 60+ promoções recentes)
// ============================================================================
async function scrapeGatry(context, enrichPage, collectedMap) {
  const page = await context.newPage();
  let added = 0;

  try {
    await page.goto('https://gatry.com', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2000);

    for (let s = 0; s < 8; s++) {
      await page.evaluate(() => window.scrollBy(0, 1800));
      await page.waitForTimeout(850);
    }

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

        const lines = txt
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length >= 14 && !/^R\$/.test(l) && !/mercado\s*livre/i.test(l));
        const title = lines[0] || '';
        if (!title || seen.has(title)) continue;
        seen.add(title);

        const links = Array.from(el.querySelectorAll('a[href]')).map((a) => a.href);
        list.push({ title, rawText: txt, links });
      }
      return list;
    });

    console.log(`[Gatry] ${rawCards.length} ofertas ML detectadas após rolagem.`);

    for (const item of rawCards) {
      if (collectedMap.size >= TARGET_MIN_OFFERS) break;
      if (!isValidDealTitle(item.title)) continue;

      const { price, oldPrice } = extractCashPrices(item.rawText);
      if (!price || price <= 0) continue;

      const affiliateUrl = await resolveToSpecificProductUrl(context, item.links);
      if (!affiliateUrl) continue;

      const extId = extractExternalId(affiliateUrl);
      if (collectedMap.has(extId)) continue;

      const details = await fetchOfficialProductDetails(enrichPage, affiliateUrl, item.title, price, oldPrice);
      const disc = details.oldPrice > details.price ? Math.round(((details.oldPrice - details.price) / details.oldPrice) * 100) : 0;

      collectedMap.set(extId, {
        external_id: extId,
        title: details.title,
        store: 'ml',
        category: inferCategory(details.title),
        old_price: details.oldPrice,
        price: details.price,
        coupon: null,
        temp: disc > 0 ? Math.min(160, disc * 2) : 60,
        image: details.image,
        url: affiliateUrl,
        description: disc > 0 ? `Oferta com ${disc}% OFF verificada no Mercado Livre.` : 'Oferta verificada no Mercado Livre.'
      });
      added++;
      await sleep(100);
    }
  } catch (err) {
    console.error(`[Gatry] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Gatry] ${added} produtos específicos adicionados.`);
}

// ============================================================================
// FONTE 2: PROMOBIT MERCADO LIVRE (JSON + Links /oferta/ e /ofertas/)
// ============================================================================
async function scrapePromobit(context, enrichPage, collectedMap) {
  if (collectedMap.size >= TARGET_MIN_OFFERS) return;
  const page = await context.newPage();
  let added = 0;

  try {
    await page.goto('https://www.promobit.com.br/lojas/mercado-livre/', {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });
    await page.waitForTimeout(2500);
    for (let s = 0; s < 4; s++) {
      await page.evaluate(() => window.scrollBy(0, 1500));
      await page.waitForTimeout(800);
    }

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
              list.push({
                title: String(title).trim(),
                href: slug.startsWith('http') ? slug : `https://www.promobit.com.br/oferta/${slug}/`,
                price,
                oldPrice: Number(node.offerOldPrice ?? node.oldPrice ?? 0) || 0
              });
            }
            Object.values(node).forEach(walk);
          };
          walk(json);
        } catch {}
      }

      if (list.length === 0) {
        for (const a of document.querySelectorAll('a[href*="/oferta/"], a[href*="/ofertas/"]')) {
          if (seen.has(a.href) || /\/ofertas\/?$/.test(a.href)) continue;
          let box = a.parentElement;
          for (let i = 0; i < 6 && box; i++) {
            const txt = (box.innerText || '').replace(/\s*,\s*/g, ',');
            if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length <= 1000) {
              seen.add(a.href);
              const heading = box.querySelector('h2, h3, [class*="title"]');
              const title = (heading ? heading.innerText : a.innerText || '').replace(/\s+/g, ' ').trim();
              list.push({ title, href: a.href, rawText: txt });
              break;
            }
            box = box.parentElement;
          }
        }
      }
      return list;
    });

    console.log(`[Promobit ML] ${rawCards.length} ofertas detectadas.`);

    for (const item of rawCards) {
      if (collectedMap.size >= TARGET_MIN_OFFERS) break;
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

      const extId = extractExternalId(affiliateUrl);
      if (collectedMap.has(extId)) continue;

      const details = await fetchOfficialProductDetails(enrichPage, affiliateUrl, item.title, price, oldPrice);
      const disc = details.oldPrice > details.price ? Math.round(((details.oldPrice - details.price) / details.oldPrice) * 100) : 0;

      collectedMap.set(extId, {
        external_id: extId,
        title: details.title,
        store: 'ml',
        category: inferCategory(details.title),
        old_price: details.oldPrice,
        price: details.price,
        coupon: null,
        temp: disc > 0 ? Math.min(160, disc * 2) : 60,
        image: details.image,
        url: affiliateUrl,
        description: disc > 0 ? `Oferta com ${disc}% OFF verificada no Mercado Livre.` : 'Oferta verificada no Mercado Livre.'
      });
      added++;
      await sleep(100);
    }
  } catch (err) {
    console.error(`[Promobit ML] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Promobit ML] ${added} produtos específicos adicionados.`);
}

// ============================================================================
// FONTE 3: CANALTECH OFERTAS (Home + 6 Categorias)
// ============================================================================
async function scrapeCanaltechOfertas(context, enrichPage, collectedMap) {
  if (collectedMap.size >= TARGET_MIN_OFFERS) return;
  const urls = [
    'https://ofertas.canaltech.com.br/',
    'https://ofertas.canaltech.com.br/celulares/',
    'https://ofertas.canaltech.com.br/informatica/',
    'https://ofertas.canaltech.com.br/eletrodomesticos/',
    'https://ofertas.canaltech.com.br/tv-e-video/',
    'https://ofertas.canaltech.com.br/games/',
    'https://ofertas.canaltech.com.br/audio/'
  ];

  let added = 0;
  const seenHrefs = new Set();

  for (const targetUrl of urls) {
    if (collectedMap.size >= TARGET_MIN_OFFERS) break;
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
          list.push({ title, href: a.href, rawText: card.innerText || '' });
        }
        return list;
      });

      for (const item of cards) {
        if (collectedMap.size >= TARGET_MIN_OFFERS) break;
        if (seenHrefs.has(item.href) || !isValidDealTitle(item.title)) continue;
        seenHrefs.add(item.href);

        const { price, oldPrice } = extractCashPrices(item.rawText);
        if (!price || price <= 0) continue;

        const affiliateUrl = await resolveToSpecificProductUrl(context, [item.href]);
        if (!affiliateUrl) continue;

        const extId = extractExternalId(affiliateUrl);
        if (collectedMap.has(extId)) continue;

        const details = await fetchOfficialProductDetails(enrichPage, affiliateUrl, item.title, price, oldPrice);
        const disc = details.oldPrice > details.price ? Math.round(((details.oldPrice - details.price) / details.oldPrice) * 100) : 0;

        collectedMap.set(extId, {
          external_id: extId,
          title: details.title,
          store: 'ml',
          category: inferCategory(details.title),
          old_price: details.oldPrice,
          price: details.price,
          coupon: null,
          temp: disc > 0 ? Math.min(160, disc * 2) : 60,
          image: details.image,
          url: affiliateUrl,
          description: disc > 0 ? `Oferta com ${disc}% OFF verificada no Mercado Livre.` : 'Oferta verificada no Mercado Livre.'
        });
        added++;
        await sleep(100);
      }
    } catch {} finally {
      await page.close();
    }
  }

  console.log(`[Canaltech Ofertas] ${added} produtos específicos adicionados.`);
}

// ============================================================================
// FONTE 4: FEEDS RSS + GOOGLE NEWS RSS (Achados do Mercado Livre)
// ============================================================================
async function scrapeRssFeeds(context, enrichPage, collectedMap) {
  if (collectedMap.size >= TARGET_MIN_OFFERS) return;
  const feeds = [
    'https://tecnoblog.net/feed/',
    'https://www.tudocelular.com/rss/',
    'https://olhardigital.com.br/feed/',
    'https://canaltech.com.br/rss/',
    'https://www.mundoconectado.com.br/feed/',
    'https://www.adrenaline.com.br/feed/',
    'https://macmagazine.com.br/feed/',
    'https://showmetech.com.br/feed/',
    'https://news.google.com/rss/search?q=%22Mercado+Livre%22+(oferta+OR+desconto+OR+cupom+OR+promo%C3%A7%C3%A3o+OR+%22menor+pre%C3%A7o%22)+when:7d&hl=pt-BR&gl=BR&ceid=BR:pt-419'
  ];

  let added = 0;
  const seenTitles = new Set();

  for (const feedUrl of feeds) {
    if (collectedMap.size >= TARGET_MIN_OFFERS) break;
    try {
      const res = await fetch(feedUrl, {
        signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/rss+xml, application/xml, text/xml' }
      });
      if (!res.ok) continue;

      const xml = await res.text();
      const items = xml.split('<item>').slice(1);

      for (const block of items) {
        if (collectedMap.size >= TARGET_MIN_OFFERS) break;
        const rawTitle = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
        const title = decodeHtml(rawTitle)
          .replace(/^\[(?:Achados|Oferta|Promoção)\]\s*/i, '')
          .replace(/\s+-\s+(?:Tecnoblog|Canaltech|Olhar Digital|TudoCelular\.com|Mundo Conectado|Adrenaline|MacMagazine|Showmetech)$/i, '')
          .trim();
        const link = decodeHtml((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
        const content =
          (block.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/i) || [])[1] ||
          (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || '';

        if (!isValidDealTitle(title) || seenTitles.has(title)) continue;

        const isGoogleNews = feedUrl.includes('news.google.com');
        const hasDealSignal = /(R\$\s*\d|oferta|desconto|cup
