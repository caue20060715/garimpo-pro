// bot.js — Coletor 24/7 Multi-Lojas (Mercado Livre + Amazon + Shopee -> Supabase)
const { chromium } = require('playwright');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_KEY || '').trim();
const ML_MATT_WORD = (process.env.ML_MATT_WORD || '').trim();
const ML_MATT_TOOL = (process.env.ML_MATT_TOOL || '').trim();
const AMAZON_TAG = (process.env.AMAZON_TAG || '').trim();
const SHOPEE_AFFILIATE_ID = (process.env.SHOPEE_AFFILIATE_ID || '').trim();

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const BOT_UA = 'facebookexternalhit/1.1';
const FALLBACK_IMG =
  'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=500&q=80';
const TARGET_OFFERS = 36;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sbHeaders(extra) {
  const h = Object.assign({ apikey: SUPABASE_SERVICE_KEY }, extra || {});
  if (SUPABASE_SERVICE_KEY.startsWith('eyJ')) {
    h.Authorization = 'Bearer ' + SUPABASE_SERVICE_KEY;
  }
  return h;
}

function decodeHtml(s) {
  return (s || '')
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

function deepDecode(s) {
  let out = (s || '')
    .replace(/\\u002F/gi, '/')
    .replace(/\\u003A/gi, ':')
    .replace(/\\u003F/gi, '?')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
  for (let i = 0; i < 3; i++) {
    try {
      const n = decodeURIComponent(out);
      if (n === out) break;
      out = n;
    } catch {
      break;
    }
  }
  return out;
}

function isValidTitle(t) {
  const c = (t || '').replace(/\s+/g, ' ').trim();
  if (c.length < 12) return false;
  if (/^(mercado\s*livre|amazon|shopee|ver\s*oferta|ir\s*para\s*loja|pegar\s*promoção|ofertas?)$/i.test(c)) {
    return false;
  }
  if (/\b(magalu|magazine\s*luiza|kabum|aliexpress|casas\s*bahia|carrefour|fast\s*shop|ponto\s*frio|extra\.com)\b/i.test(c)) {
    return false;
  }
  if (/\b(\d+\s+modelos|pra\s+comprar|para\s+comprar|melhores\s+de\s+202\d|vale\s+a\s+pena|como\s+escolher|review|análise)\b/i.test(c)) {
    return false;
  }
  return true;
}

function cleanProductImg(u) {
  if (!u || typeof u !== 'string') return null;
  let c = u.trim().replace(/^http:\/\//i, 'https://');
  if (!c.startsWith('https://')) return null;
  if (/logo|icon|avatar|placeholder|sprite|badge|selo|usuario|user|perfil|blank|pixel/i.test(c)) {
    return null;
  }
  if (/mlstatic\.com/i.test(c)) {
    c = c.replace(/-[IV]\.(jpg|jpeg|webp|png)$/i, '-O.$1');
  }
  return c;
}

function extractPrices(txt) {
  const c = (txt || '')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*\.\s*/g, '.')
    .replace(/\b\d{1,2}\s*x\s*(?:de\s*)?R\x24\s*[\d.]+,\d{2}/gi, ' ')
    .replace(/(?:parcelas?|frete|prime|assinatura|economize|desconto\s*de)\s*(?:de\s*)?R\x24\s*[\d.]+,\d{2}/gi, ' ');

  const por = c.match(/(?:por|a\s*partir\s*de|apenas|sai\s*por)\s*R\x24\s*([\d.]+,\d{2})/i);
  const all = Array.from(c.matchAll(/R\x24\s*([\d.]+,\d{2})/g))
    .map((m) => parseFloat(m[1].replace(/\./g, '').replace(',', '.')))
    .filter((n) => Number.isFinite(n) && n >= 15);

  if (por) {
    const t = parseFloat(por[1].replace(/\./g, '').replace(',', '.'));
    if (Number.isFinite(t) && t >= 15) {
      const hi = all.filter((p) => p > t * 1.05 && p < t * 4);
      return { price: t, oldPrice: hi.length ? Math.max(...hi) : 0 };
    }
  }
  if (!all.length) return { price: 0, oldPrice: 0 };
  const price = Math.min(...all);
  const hi = all.filter((p) => p > price * 1.05 && p < price * 4);
  return { price, oldPrice: hi.length ? Math.max(...hi) : 0 };
}

function inferCategory(t) {
  const s = (t || '').toLowerCase();
  if (/(tv|smartphone|celular|iphone|samsung|galaxy|motorola|xiaomi|fone|headset|notebook|monitor|ssd|alexa|echo|kindle|tablet|carregador|power bank|caixinha|jbl|smartwatch|garmin|mouse|teclado|roteador)/.test(s)) {
    return 'Eletrônicos';
  }
  if (/(air fryer|fritadeira|cafeteira|liquidificador|panela|aspirador|micro-ondas|geladeira|fogão|cozinha|mop|ferro de passar|ventilador|lavadora|furadeira)/.test(s)) {
    return 'Casa & Cozinha';
  }
  if (/(ps5|playstation|xbox|nintendo|switch|controle|dualsense|jogo|game|gamer)/.test(s)) {
    return 'Games';
  }
  if (/(tênis|tenis|camiseta|bermuda|mochila|jaqueta|corrida|academia|whey|creatina|chinelo|sapato|perfume)/.test(s)) {
    return 'Moda & Esporte';
  }
  return 'Ofertas';
}

// ============================================================================
// CONVERSOR UNIVERSAL DE PRODUTOS ESPECIFICOS (ML + AMAZON + SHOPEE)
// ============================================================================
function extractSpecificProduct(raw) {
  if (!raw) return null;
  const txt = deepDecode(raw);

  // 1. MERCADO LIVRE
  if (ML_MATT_WORD) {
    const mlCat = txt.match(/https:\/\/www\.mercadolivre\.com\.br\/[^"'\s<>\\#?]+\/p\/MLB\d{6,14}/i);
    const mlItem = txt.match(/https:\/\/produto\.mercadolivre\.com\.br\/MLB-?\d{7,14}(?:-[^"'\s<>\\#?]+)?/i);
    const mlId = txt.match(/\bMLB-?(\d{8,14})\b/i);

    let cleanMl = null;
    if (mlCat) {
      cleanMl = mlCat[0];
    } else if (mlItem) {
      cleanMl = mlItem[0];
    } else if (mlId && /mercadoli(?:vre|bre)|meli\.la|\/p\/MLB|produto\./i.test(txt)) {
      cleanMl = /\/p\/MLB/i.test(txt)
        ? 'https://www.mercadolivre.com.br/p/MLB' + mlId[1]
        : 'https://produto.mercadolivre.com.br/MLB-' + mlId[1];
    }

    if (cleanMl) {
      try {
        const u = new URL(cleanMl);
        if (!u.hostname.startsWith('lista.') && !u.pathname.startsWith('/ofertas')) {
          const tagged = new URL(u.origin + u.pathname);
          tagged.searchParams.set('matt_word', ML_MATT_WORD);
          if (ML_MATT_TOOL) tagged.searchParams.set('matt_tool', ML_MATT_TOOL);
          const idNum = cleanMl.match(/MLB-?(\d{6,14})/i);
          return {
            store: 'ml',
            storeName: 'Mercado Livre',
            externalId: 'ML_' + (idNum ? idNum[1] : Date.now()),
            cleanUrl: u.origin + u.pathname,
            affiliateUrl: tagged.toString()
          };
        }
      } catch {}
    }
  }

  // 2. AMAZON BRASIL (Exige ASIN de 10 caracteres em /dp/ ou /gp/product/)
  if (AMAZON_TAG) {
    const amzMatch = txt.match(
      /https?:\/\/(?:www\.)?amazon\.com\.br\/(?:[^"'\s<>\\#?]*\/)?(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:[/?#"'&\s<>]|$)/i
    );
    if (amzMatch) {
      const asin = amzMatch[1].toUpperCase();
      const cleanAmz = 'https://www.amazon.com.br/dp/' + asin;
      const taggedAmz = cleanAmz + '?tag=' + encodeURIComponent(AMAZON_TAG) + '&linkCode=ogi&th=1&psc=1';
      return {
        store: 'amazon',
        storeName: 'Amazon',
        externalId: 'AMZ_' + asin,
        cleanUrl: cleanAmz,
        affiliateUrl: taggedAmz
      };
    }
  }

  // 3. SHOPEE BRASIL (Exige shopId e itemId especificos do produto)
  if (SHOPEE_AFFILIATE_ID) {
    const shpSlug = txt.match(/https?:\/\/(?:www\.)?shopee\.com\.br\/[^"'\s<>\\#?]+-i\.(\d+)\.(\d+)/i);
    const shpProd = txt.match(/https?:\/\/(?:www\.)?shopee\.com\.br\/product\/(\d+)\/(\d+)/i);
    const m = shpSlug || shpProd;
    if (m) {
      const shopId = m[1];
      const itemId = m[2];
      const cleanShp = 'https://shopee.com.br/product/' + shopId + '/' + itemId;
      const taggedShp =
        'https://s.shopee.com.br/an_redir?origin_link=' +
        encodeURIComponent(cleanShp) +
        '&affiliate_id=' +
        encodeURIComponent(SHOPEE_AFFILIATE_ID) +
        '&sub_id=garimpopro';
      return {
        store: 'shopee',
        storeName: 'Shopee',
        externalId: 'SHP_' + shopId + '_' + itemId,
        cleanUrl: cleanShp,
        affiliateUrl: taggedShp
      };
    }
  }

  return null;
}

async function resolveProductLink(context, urls) {
  for (const start of urls.filter(Boolean)) {
    const direct = extractSpecificProduct(start);
    if (direct) return direct;

    let cur = start;
    for (let hop = 0; hop < 8; hop++) {
      const ok = extractSpecificProduct(cur);
      if (ok) return ok;
      try {
        const res = await fetch(cur, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
          headers: { 'User-Agent': DESKTOP_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' }
        });
        const loc = res.headers.get('location');
        if (loc && res.status >= 300 && res.status < 400) {
          cur = new URL(loc, cur).toString();
          const fromLoc = extractSpecificProduct(cur);
          if (fromLoc) return fromLoc;
          continue;
        }
        const html = await res.text();
        const fromHtml = extractSpecificProduct(html);
        if (fromHtml) return fromHtml;

        const next = deepDecode(html).match(
          /https:\/\/(?:(?:www\.)?mercadolivre\.com(?:\.br)?\/(?:sec|social)|meli\.la|amzn\.to|s\.shopee\.com\.br|shope\.ee|tbnet\.me|canalte\.ch|redir\.promobit\.com\.br)\/[A-Za-z0-9_/?=&-]+/i
        );
        if (next && next[0] !== cur) {
          cur = next[0];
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
      if (!found) found = extractSpecificProduct(req.url());
    });
    try {
      await tab.goto(start, { waitUntil: 'domcontentloaded', timeout: 14000 });
      await tab.waitForTimeout(2000);
      if (!found) found = extractSpecificProduct(tab.url());
      if (!found) {
        const hrefs = await tab.evaluate(() =>
          Array.from(document.querySelectorAll('a[href]')).map((a) => a.href)
        );
        for (const h of hrefs) {
          found = extractSpecificProduct(h);
          if (found) break;
        }
      }
      if (!found) found = extractSpecificProduct(await tab.content());
      if (found) return found;
    } catch {} finally {
      await tab.close();
    }
  }
  return null;
}

async function fetchProductDetails(prod, price, oldPrice, sourceImg) {
  let officialImg = null;
  let finalOld = oldPrice;

  if (prod.store === 'ml') {
    const idMatch = prod.cleanUrl.match(/MLB-?(\d{7,14})/i);
    if (idMatch) {
      const mlbCode = 'MLB' + idMatch[1];
      const eps = prod.cleanUrl.includes('/p/MLB')
        ? ['https://api.mercadolibre.com/products/' + mlbCode, 'https://api.mercadolibre.com/items/' + mlbCode]
        : ['https://api.mercadolibre.com/items/' + mlbCode, 'https://api.mercadolibre.com/products/' + mlbCode];

      for (const ep of eps) {
        if (officialImg) break;
        try {
          const res = await fetch(ep, {
            signal: AbortSignal.timeout(6000),
            headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' }
          });
          if (!res.ok) continue;
          const data = await res.json();
          const pic =
            (data.pictures && data.pictures[0] && (data.pictures[0].secure_url || data.pictures[0].url)) ||
            data.thumbnail;
          if (pic && /mlstatic\.com/i.test(pic)) officialImg = cleanProductImg(pic);
          if ((!finalOld || finalOld <= price) && data.original_price > price) {
            finalOld = Number(data.original_price);
          }
        } catch {}
      }
    }
  }

  if (!officialImg && (prod.store === 'ml' || prod.store === 'amazon')) {
    try {
      const res = await fetch(prod.cleanUrl, {
        signal: AbortSignal.timeout(7000),
        headers: { 'User-Agent': BOT_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' }
      });
      if (res.ok) {
        const html = await res.text();
        const og = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["'](https:\/\/[^"']+)["']/i);
        if (og && /(mlstatic\.com|media-amazon\.com|ssl-images-amazon\.com)/i.test(og[1])) {
          officialImg = cleanProductImg(og[1]);
        }
      }
    } catch {}
  }

  const validSource = cleanProductImg(sourceImg);
  return {
    image: officialImg || validSource || FALLBACK_IMG,
    oldPrice: finalOld
  };
}

async function pushOffer(map, prod, title, price, oldPrice, sourceImg) {
  if (map.has(prod.externalId)) return false;
  const info = await fetchProductDetails(prod, price, oldPrice, sourceImg);
  const disc = info.oldPrice > price ? Math.round(((info.oldPrice - price) / info.oldPrice) * 100) : 0;
  map.set(prod.externalId, {
    external_id: prod.externalId,
    title: title.trim(),
    store: prod.store,
    category: inferCategory(title),
    old_price: info.oldPrice,
    price: price,
    coupon: null,
    temp: disc > 0 ? Math.min(160, disc * 2) : 60,
    image: info.image,
    url: prod.affiliateUrl,
    description:
      disc > 0
        ? 'Oferta com ' + disc + '% OFF verificada na ' + prod.storeName + '.'
        : 'Oferta verificada na ' + prod.storeName + '.'
  });
  return true;
}

// ============================================================================
// FONTE 1: GATRY (Varre 15 paginas de ofertas para ML, Amazon e Shopee)
// ============================================================================
async function scrapeGatry(context, map) {
  const page = await context.newPage();
  let added = 0;
  const seenTitles = new Set();

  try {
    for (let pg = 1; pg <= 15; pg++) {
      if (map.size >= TARGET_OFFERS) break;
      const targetUrl = pg === 1 ? 'https://gatry.com' : 'https://gatry.com/home/mais_ofertas?pagina=' + pg;
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(1300);

      const cards = await page.evaluate(() => {
        const list = [];
        const localSeen = new Set();
        for (const el of document.querySelectorAll('article, li, div')) {
          const txt = (el.innerText || '').replace(/\s*,\s*/g, ',');
          if (txt.length < 25 || txt.length > 1000 || !/R\x24\s*[\d.]+,\d{2}/.test(txt)) continue;
          const full = (el.innerHTML || '') + ' ' + txt;
          if (!/mercado\s*livre|mercadolivre|meli\.la|amazon\.com\.br|amzn\.to|shopee\.com\.br|shope\.ee/i.test(full)) {
            continue;
          }
          const lines = txt
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length >= 14 && !/^R\x24/.test(l) && !/^(mercado\s*livre|amazon|shopee)$/i.test(l));
          const title = lines[0] || '';
          if (!title || localSeen.has(title)) continue;
          localSeen.add(title);

          const imgs = Array.from(el.querySelectorAll('img[src^="http"]'));
          const prodImg = imgs.find(
            (im) =>
              !/avatar|usuario|user|logo|icon|mercado|amazon|shopee/i.test((im.alt || '') + (im.className || '') + im.src) &&
              (im.naturalWidth === 0 || im.naturalWidth >= 80)
          );
          const links = Array.from(el.querySelectorAll('a[href]')).map((a) => a.href);
          list.push({ title: title, rawText: txt, links: links, cardImg: prodImg ? prodImg.src : null });
        }
        return list;
      });

      for (const item of cards) {
        if (map.size >= TARGET_OFFERS) break;
        if (seenTitles.has(item.title) || !isValidTitle(item.title)) continue;
        seenTitles.add(item.title);
        const parsed = extractPrices(item.rawText);
        if (!parsed.price) continue;
        const prod = await resolveProductLink(context, item.links);
        if (prod && (await pushOffer(map, prod, item.title, parsed.price, parsed.oldPrice, item.cardImg))) {
          added++;
        }
        await sleep(70);
      }
    }
  } catch (e) {
    console.error('[Gatry] Erro: ' + e.message);
  } finally {
    await page.close();
  }
  console.log('[Gatry] ' + added + ' produtos especificos adicionados.');
}

// ============================================================================
// FONTE 2: FEEDS RSS (Tecnoblog Achados + Portais + Google News)
// ============================================================================
async function scrapeRss(context, map) {
  if (map.size >= TARGET_OFFERS) return;
  const feeds = [
    'https://tecnoblog.net/achados/feed/',
    'https://tecnoblog.net/feed/',
    'https://www.tudocelular.com/rss/',
    'https://olhardigital.com.br/feed/',
    'https://canaltech.com.br/rss/',
    'https://www.mundoconectado.com.br/feed/',
    'https://www.adrenaline.com.br/feed/',
    'https://www.melhorescartoes.com.br/feed',
    'https://news.google.com/rss/search?q=(%22Mercado+Livre%22+OR+Amazon+OR+Shopee)+(oferta+OR+desconto+OR+cupom+OR+promo%C3%A7%C3%A3o)+when:7d&hl=pt-BR&gl=BR&ceid=BR:pt-419'
  ];
  let added = 0;
  const seen = new Set();

  for (const feedUrl of feeds) {
    if (map.size >= TARGET_OFFERS) break;
    try {
      const res = await fetch(feedUrl, {
        signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/rss+xml, application/xml, text/xml' }
      });
      if (!res.ok) continue;
      const items = (await res.text()).split('<item>').slice(1);
      for (const block of items) {
        if (map.size >= TARGET_OFFERS) break;
        const title = decodeHtml((block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '')
          .replace(/^\[(?:Achados|Oferta|Promoção)\]\s*/i, '')
          .replace(/\s+-\s+(?:Tecnoblog|Canaltech|Olhar Digital|TudoCelular\.com|Mundo Conectado|Adrenaline|Melhores Cartões)$/i, '')
          .trim();
        const link = decodeHtml((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
        const content =
          (block.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/i) || [])[1] ||
          (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] ||
          '';

        if (!isValidTitle(title) || seen.has(title)) continue;
        const isAchados = feedUrl.includes('/achados/');
        const isNews = feedUrl.includes('news.google.com');
        const hasSignal =
          isAchados ||
          /(R\x24\s*\d|oferta|desconto|cupom|menor\s*preço|promoção|metade\s*do\s*preço|menos\s*de\s*R\x24)/i.test(title);
        const storeLinks = Array.from(
          content.matchAll(
            /https:\/\/(?:(?:www\.|produto\.)?mercadoli(?:vre|bre)\.com(?:\.br)?|meli\.la|(?:www\.)?amazon\.com\.br|amzn\.to|(?:www\.|s\.)?shopee\.com\.br|shope\.ee|tbnet\.me|canalte\.ch)\/[^"'\s<>]+/gi
          )
        ).map((m) => m[0]);

        if (!hasSignal || (!isNews && !/mercado\s*livre|amazon|shopee/i.test(title) && !storeLinks.length)) {
          continue;
        }
        seen.add(title);
        const parsed = extractPrices(title + ' ' + decodeHtml(content));
        if (!parsed.price) continue;

        const imgMatch = content.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i);
        const postImg = imgMatch ? imgMatch[1] : null;

        const prod = await resolveProductLink(context, storeLinks.concat([link]));
        if (prod && (await pushOffer(map, prod, title, parsed.price, parsed.oldPrice, postImg))) {
          added++;
        }
        await sleep(70);
      }
    } catch {}
  }
  console.log('[RSS Achados] ' + added + ' produtos especificos adicionados.');
}

// ============================================================================
// FONTE 3: AGREGADORES (Promobit ML/Amazon/Shopee + Canaltech Ofertas)
// ============================================================================
async function scrapeAggregators(context, map) {
  if (map.size >= TARGET_OFFERS) return;
  const targets = [
    'https://www.promobit.com.br/lojas/mercadolivre/',
    'https://www.promobit.com.br/lojas/amazon/',
    'https://www.promobit.com.br/lojas/shopee/',
    'https://ofertas.canaltech.com.br/',
    'https://ofertas.canaltech.com.br/celulares/',
    'https://ofertas.canaltech.com.br/informatica/'
  ];
  let added = 0;
  const seen = new Set();

  for (const target of targets) {
    if (map.size >= TARGET_OFFERS) break;
    const page = await context.newPage();
    try {
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 22000 });
      await page.waitForTimeout(2000);
      const cards = await page.evaluate(() => {
        const list = [];
        const local = new Set();
        for (const a of document.querySelectorAll('a[href*="/oferta/"], a[href*="ofertas.canaltech.com.br/"]')) {
          if (a.href.endsWith('ofertas.canaltech.com.br/') || local.has(a.href)) continue;
          let box = a.parentElement;
          let card = null;
          for (let i = 0; i < 6 && box; i++) {
            const txt = (box.innerText || '').replace(/\s*,\s*/g, ',');
            if (/R\x24\s*[\d.]+,\d{2}/.test(txt) && txt.length >= 20 && txt.length <= 1000) {
              card = box;
              break;
            }
            box = box.parentElement;
          }
          if (!card) continue;
          const title = Array.from(card.querySelectorAll('h2, h3, h4, p, a'))
            .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
            .find((t) => t.length >= 15 && !/^(mercado\s*livre|amazon|shopee)$/i.test(t) && !/^R\x24/.test(t)) || '';
          const img = card.querySelector('img[src^="http"]:not([alt*="Mercado"]):not([alt*="Amazon"]):not([alt*="Shopee"])');
          if (title) {
            local.add(a.href);
            list.push({ title: title, href: a.href, rawText: card.innerText || '', cardImg: img ? img.src : null });
          }
        }
        return list;
      });

      for (const item of cards) {
        if (map.size >= TARGET_OFFERS) break;
        if (seen.has(item.href) || !isValidTitle(item.title)) continue;
        seen.add(item.href);
        const parsed = extractPrices(item.rawText);
        if (!parsed.price) continue;
        const prod = await resolveProductLink(context, [item.href]);
        if (prod && (await pushOffer(map, prod, item.title, parsed.price, parsed.oldPrice, item.cardImg))) {
          added++;
        }
        await sleep(70);
      }
    } catch {} finally {
      await page.close();
    }
  }
  console.log('[Agregadores] ' + added + ' produtos especificos adicionados.');
}

// ============================================================================
// SINCRONIZAÇÃO COM SUPABASE
// ============================================================================
async function syncSupabase(offers) {
  const headers = sbHeaders();
  const cutoff = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();

  await fetch(
    SUPABASE_URL + '/rest/v1/offers?created_at=lt.' + encodeURIComponent(cutoff) + '&external_id=not.like.MANUAL_*',
    { method: 'DELETE', signal: AbortSignal.timeout(15000), headers: headers }
  );

  await fetch(
    SUPABASE_URL + '/rest/v1/offers?image=like.*unsplash.com*&external_id=not.like.MANUAL_*',
    { method: 'DELETE', signal: AbortSignal.timeout(15000), headers: headers }
  );

  if (!offers.length) return 0;

  const exRes = await fetch(
    SUPABASE_URL + '/rest/v1/offers?select=external_id&limit=1000',
    { method: 'GET', signal: AbortSignal.timeout(15000), headers: headers }
  );
  const existing = new Set(
    exRes.ok ? (await exRes.json()).map((r) => r.external_id).filter(Boolean) : []
  );
  const fresh = offers.filter((o) => !existing.has(o.external_id));
  if (!fresh.length) return 0;

  const res = await fetch(SUPABASE_URL + '/rest/v1/offers', {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: sbHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
    body: JSON.stringify(fresh)
  });
  if (!res.ok) throw new Error('Erro Supabase: ' + res.status + ' - ' + (await res.text()));
  return fresh.length;
}

async function run() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    throw new Error('Defina SUPABASE_URL e SUPABASE_SERVICE_KEY nos Secrets.');
  }
  console.log('Iniciando coleta multi-lojas (ML + Amazon + Shopee)...');
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage']
  });
  const map = new Map();
  try {
    const context = await browser.newContext({
      userAgent: DESKTOP_UA,
      locale: 'pt-BR',
      viewport: { width: 1366, height: 768 }
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    await scrapeGatry(context, map);
    await scrapeRss(context, map);
    await scrapeAggregators(context, map);
  } finally {
    await browser.close();
  }

  const list = Array.from(map.values());
  const inserted = await syncSupabase(list);
  console.log('Sincronizacao concluida: ' + list.length + ' produtos especificos | ' + inserted + ' novos salvos no Supabase.');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
