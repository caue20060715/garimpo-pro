// bot.js — Coletor 24/7 (20+ Produtos Especificos ML + Fotos Oficiais mlstatic -> Supabase)
const { chromium } = require('playwright');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_KEY || '').trim();
const ML_MATT_WORD = (process.env.ML_MATT_WORD || '').trim();
const ML_MATT_TOOL = (process.env.ML_MATT_TOOL || '').trim();

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const BOT_UA = 'facebookexternalhit/1.1';
const FALLBACK_IMG =
  'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=500&q=80';
const TARGET_OFFERS = 30;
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
  if (/^(mercado\s*livre|ver\s*oferta|ir\s*para\s*loja|pegar\s*promoção|ofertas?)$/i.test(c)) {
    return false;
  }
  if (/\b(amazon|magalu|magazine\s*luiza|shopee|kabum|aliexpress|casas\s*bahia|carrefour|fast\s*shop|ponto\s*frio|extra\.com)\b/i.test(c)) {
    return false;
  }
  if (/\b(\d+\s+modelos|pra\s+comprar|para\s+comprar|melhores\s+de\s+202\d|vale\s+a\s+pena|como\s+escolher|review|análise)\b/i.test(c)) {
    return false;
  }
  return true;
}

function normalizeMlImg(u) {
  if (!u || typeof u !== 'string') return null;
  const c = u.trim().replace(/^http:\/\//i, 'https://');
  if (!/mlstatic\.com/i.test(c) || /logo|icon|avatar|placeholder|sprite/i.test(c)) {
    return null;
  }
  return c.replace(/-[IV]\.(jpg|jpeg|webp|png)$/i, '-O.$1');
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

function tagMlUrl(raw) {
  try {
    const u = new URL(raw.trim());
    const h = u.hostname.toLowerCase();
    if (!h.includes('mercadolivre.com') && !h.includes('mercadolibre.com')) return null;
    if (
      h.startsWith('lista.') ||
      h.startsWith('click1.') ||
      u.pathname === '/' ||
      u.pathname.startsWith('/ofertas') ||
      u.pathname.startsWith('/gz/') ||
      u.pathname.includes('/sec/') ||
      u.pathname.includes('/social/')
    ) {
      return null;
    }
    const pathCheck = h + u.pathname;
    if (!/\/p\/MLB\d{6,14}|MLB-?\d{7,14}/i.test(pathCheck) && !h.startsWith('produto.')) {
      return null;
    }
    const clean = new URL(u.origin + u.pathname);
    if (ML_MATT_WORD) clean.searchParams.set('matt_word', ML_MATT_WORD);
    if (ML_MATT_TOOL) clean.searchParams.set('matt_tool', ML_MATT_TOOL);
    return clean.toString();
  } catch {
    return null;
  }
}

function extractMlUrl(raw) {
  if (!raw) return null;
  const txt = deepDecode(raw);
  const m1 = txt.match(/https:\/\/www\.mercadolivre\.com\.br\/[^"'\s<>\\#?]+\/p\/MLB\d{6,14}/i);
  if (m1) return tagMlUrl(m1[0]);
  const m2 = txt.match(/https:\/\/produto\.mercadolivre\.com\.br\/MLB-?\d{7,14}(?:-[^"'\s<>\\#?]+)?/i);
  if (m2) return tagMlUrl(m2[0]);
  const id = txt.match(/\bMLB-?(\d{8,14})\b/i);
  if (id && /mercadoli(?:vre|bre)|meli\.la|\/p\/MLB|produto\./i.test(txt)) {
    const base = /\/p\/MLB/i.test(txt)
      ? 'https://www.mercadolivre.com.br/p/MLB' + id[1]
      : 'https://produto.mercadolivre.com.br/MLB-' + id[1];
    return tagMlUrl(base);
  }
  return null;
}

function getExtId(url) {
  const m = url.match(/MLB-?(\d{6,14})/i);
  if (m) return 'ML_' + m[1];
  return 'ML_' + Buffer.from(url).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 32);
}

async function resolveMlUrl(context, urls) {
  for (const start of urls.filter(Boolean)) {
    const direct = extractMlUrl(start);
    if (direct) return direct;
    let cur = start;
    for (let hop = 0; hop < 8; hop++) {
      const ok = extractMlUrl(cur);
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
          const fromLoc = extractMlUrl(cur);
          if (fromLoc) return fromLoc;
          continue;
        }
        const html = await res.text();
        const fromHtml = extractMlUrl(html);
        if (fromHtml) return fromHtml;
        const next = deepDecode(html).match(
          /https:\/\/(?:(?:www\.)?mercadolivre\.com(?:\.br)?\/(?:sec|social)|meli\.la|tbnet\.me|canalte\.ch|redir\.promobit\.com\.br)\/[A-Za-z0-9_/?=&-]+/i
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
      if (!found) found = extractMlUrl(req.url());
    });
    try {
      await tab.goto(start, { waitUntil: 'domcontentloaded', timeout: 14000 });
      await tab.waitForTimeout(1500);
      if (!found) found = extractMlUrl(tab.url());
      if (!found) {
        const hrefs = await tab.evaluate(() =>
          Array.from(document.querySelectorAll('a[href]')).map((a) => a.href)
        );
        for (const h of hrefs) {
          found = extractMlUrl(h);
          if (found) break;
        }
      }
      if (!found) found = extractMlUrl(await tab.content());
      if (found) return found;
    } catch {} finally {
      await tab.close();
    }
  }
  return null;
}

async function fetchOfficialDetails(enrichPage, affiliateUrl, price, oldPrice, cardImg) {
  let cleanUrl = affiliateUrl;
  try {
    const u = new URL(affiliateUrl);
    u.search = '';
    cleanUrl = u.toString();
  } catch {}

  let img = normalizeMlImg(cardImg);
  let finalOld = oldPrice;

  // 1. Consulta endpoint de catalogo (/products/MLB) ou item (/items/MLB)
  const idMatch = cleanUrl.match(/MLB-?(\d{7,14})/i);
  if (idMatch) {
    const mlbCode = 'MLB' + idMatch[1];
    const endpoints = cleanUrl.includes('/p/MLB')
      ? ['https://api.mercadolibre.com/products/' + mlbCode, 'https://api.mercadolibre.com/items/' + mlbCode]
      : ['https://api.mercadolibre.com/items/' + mlbCode, 'https://api.mercadolibre.com/products/' + mlbCode];

    for (const ep of endpoints) {
      if (img) break;
      try {
        const res = await fetch(ep, {
          signal: AbortSignal.timeout(7000),
          headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' }
        });
        if (!res.ok) continue;
        const data = await res.json();
        const pic = (data.pictures && data.pictures[0] && (data.pictures[0].secure_url || data.pictures[0].url)) || data.thumbnail;
        if (pic) img = normalizeMlImg(pic);
        if ((!finalOld || finalOld <= price) && data.original_price > price) {
          finalOld = Number(data.original_price);
        }
      } catch {}
    }
  }

  // 2. Consulta og:image oficial via crawler UA e desktop UA
  for (const ua of [BOT_UA, DESKTOP_UA]) {
    if (img) break;
    try {
      const res = await fetch(cleanUrl, {
        signal: AbortSignal.timeout(9000),
        headers: { 'User-Agent': ua, 'Accept-Language': 'pt-BR,pt;q=0.9' }
      });
      if (!res.ok) continue;
      const html = await res.text();
      const og =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["'](https:\/\/[^"']+)["']/i) ||
        html.match(/https:\/\/http2\.mlstatic\.com\/D_NQ_NP_[^"'\s<>\\]+\.(?:webp|jpg|jpeg)/i);
      if (og) img = normalizeMlImg(og[1] || og[0]);
    } catch {}
  }

  // 3. Fallback via navegador Chromium
  if (!img && enrichPage) {
    try {
      await enrichPage.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
      await enrichPage.waitForTimeout(1200);
      const domImg = await enrichPage.evaluate(() => {
        const m = document.querySelector('meta[property="og:image"]');
        if (m && /mlstatic\.com/i.test(m.content)) return m.content;
        const i = document.querySelector('img[src*="mlstatic.com/D_"], img[data-src*="mlstatic.com/D_"]');
        return i ? (i.getAttribute('data-src') || i.src) : null;
      });
      img = normalizeMlImg(domImg);
    } catch {}
  }

  return { image: img || FALLBACK_IMG, oldPrice: finalOld };
}

async function pushOffer(map, enrichPage, url, title, price, oldPrice, cardImg, fallbackDesc) {
  const extId = getExtId(url);
  if (map.has(extId)) return false;
  const info = await fetchOfficialDetails(enrichPage, url, price, oldPrice, cardImg);
  const disc = info.oldPrice > price ? Math.round(((info.oldPrice - price) / info.oldPrice) * 100) : 0;
  map.set(extId, {
    external_id: extId,
    title: title.trim(),
    store: 'ml',
    category: inferCategory(title),
    old_price: info.oldPrice,
    price: price,
    coupon: null,
    temp: disc > 0 ? Math.min(160, disc * 2) : 60,
    image: info.image,
    url: url,
    description: disc > 0 ? 'Oferta com ' + disc + '% OFF verificada no Mercado Livre.' : fallbackDesc
  });
  return true;
}

// ============================================================================
// FONTE 1: PELANDO MERCADO LIVRE
// ============================================================================
async function scrapePelando(context, enrichPage, map) {
  const page = await context.newPage();
  let added = 0;
  try {
    await page.goto('https://www.pelando.com.br/loja/mercado-livre', {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });
    await page.waitForTimeout(2500);
    for (let s = 0; s < 5; s++) {
      await page.evaluate(() => window.scrollBy(0, 1600));
      await page.waitForTimeout(800);
    }
    const cards = await page.evaluate(() => {
      const list = [];
      const seen = new Set();
      for (const a of document.querySelectorAll('a[href*="/d/"]')) {
        if (seen.has(a.href)) continue;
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
        const lines = (card.innerText || '')
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length >= 14 && !/^R\x24/.test(l) && !/mercado\s*livre/i.test(l));
        const title = lines[0] || '';
        if (!title) continue;
        seen.add(a.href);
        const img = card.querySelector('img[src*="mlstatic.com"]');
        const links = Array.from(card.querySelectorAll('a[href]')).map((x) => x.href);
        list.push({ title: title, rawText: card.innerText || '', links: links, cardImg: img ? img.src : null });
      }
      return list;
    });
    console.log('[Pelando ML] ' + cards.length + ' ofertas detectadas.');
    for (const item of cards) {
      if (map.size >= TARGET_OFFERS) break;
      if (!isValidTitle(item.title)) continue;
      const parsed = extractPrices(item.rawText);
      if (!parsed.price) continue;
      const url = await resolveMlUrl(context, item.links);
      if (url) {
        const ok = await pushOffer(map, enrichPage, url, item.title, parsed.price, parsed.oldPrice, item.cardImg, 'Oferta verificada no Mercado Livre.');
        if (ok) added++;
      }
      await sleep(80);
    }
  } catch (e) {
    console.error('[Pelando ML] Erro: ' + e.message);
  } finally {
    await page.close();
  }
  console.log('[Pelando ML] ' + added + ' produtos adicionados.');
}

// ============================================================================
// FONTE 2: GATRY (Rolagem profunda)
// ============================================================================
async function scrapeGatry(context, enrichPage, map) {
  if (map.size >= TARGET_OFFERS) return;
  const page = await context.newPage();
  let added = 0;
  try {
    await page.goto('https://gatry.com', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2000);
    for (let s = 0; s < 10; s++) {
      await page.evaluate(() => window.scrollBy(0, 1800));
      await page.waitForTimeout(800);
    }
    const cards = await page.evaluate(() => {
      const list = [];
      const seen = new Set();
      for (const el of document.querySelectorAll('article, li, div')) {
        const txt = (el.innerText || '').replace(/\s*,\s*/g, ',');
        if (txt.length < 25 || txt.length > 1000 || !/R\x24\s*[\d.]+,\d{2}/.test(txt)) continue;
        if (!/mercado\s*livre|mercadolivre|meli\.la/i.test((el.innerHTML || '') + ' ' + txt)) continue;
        const lines = txt
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length >= 14 && !/^R\x24/.test(l) && !/mercado\s*livre/i.test(l));
        const title = lines[0] || '';
        if (!title || seen.has(title)) continue;
        seen.add(title);
        const img = el.querySelector('img[src*="mlstatic.com"]');
        const links = Array.from(el.querySelectorAll('a[href]')).map((a) => a.href);
        list.push({ title: title, rawText: txt, links: links, cardImg: img ? img.src : null });
      }
      return list;
    });
    console.log('[Gatry] ' + cards.length + ' ofertas ML detectadas.');
    for (const item of cards) {
      if (map.size >= TARGET_OFFERS) break;
      if (!isValidTitle(item.title)) continue;
      const parsed = extractPrices(item.rawText);
      if (!parsed.price) continue;
      const url = await resolveMlUrl(context, item.links);
      if (url) {
        const ok = await pushOffer(map, enrichPage, url, item.title, parsed.price, parsed.oldPrice, item.cardImg, 'Oferta verificada no Mercado Livre.');
        if (ok) added++;
      }
      await sleep(80);
    }
  } catch (e) {
    console.error('[Gatry] Erro: ' + e.message);
  } finally {
    await page.close();
  }
  console.log('[Gatry] ' + added + ' produtos adicionados.');
}

// ============================================================================
// FONTE 3: PROMOBIT MERCADO LIVRE
// ============================================================================
async function scrapePromobit(context, enrichPage, map) {
  if (map.size >= TARGET_OFFERS) return;
  const page = await context.newPage();
  let added = 0;
  try {
    await page.goto('https://www.promobit.com.br/lojas/mercado-livre/', {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });
    await page.waitForTimeout(2500);
    for (let s = 0; s < 5; s++) {
      await page.evaluate(() => window.scrollBy(0, 1500));
      await page.waitForTimeout(750);
    }
    const cards = await page.evaluate(() => {
      const list = [];
      const seen = new Set();
      for (const a of document.querySelectorAll('a[href*="/oferta/"], a[href*="/ofertas/"]')) {
        if (seen.has(a.href) || /\/ofertas\/?$/.test(a.href)) continue;
        let box = a.parentElement;
        for (let i = 0; i < 6 && box; i++) {
          const txt = (box.innerText || '').replace(/\s*,\s*/g, ',');
          if (/R\x24\s*[\d.]+,\d{2}/.test(txt) && txt.length <= 1000) {
            seen.add(a.href);
            const h = box.querySelector('h2, h3, [class*="title"]');
            const title = (h ? h.innerText : a.innerText || '').replace(/\s+/g, ' ').trim();
            list.push({ title: title, href: a.href, rawText: txt });
            break;
          }
          box = box.parentElement;
        }
      }
      return list;
    });
    console.log('[Promobit ML] ' + cards.length + ' ofertas detectadas.');
    for (const item of cards) {
      if (map.size >= TARGET_OFFERS) break;
      if (!isValidTitle(item.title)) continue;
      const parsed = extractPrices(item.rawText);
      if (!parsed.price) continue;
      const url = await resolveMlUrl(context, [item.href]);
      if (url) {
        const ok = await pushOffer(map, enrichPage, url, item.title, parsed.price, parsed.oldPrice, null, 'Oferta verificada no Mercado Livre.');
        if (ok) added++;
      }
      await sleep(80);
    }
  } catch (e) {
    console.error('[Promobit ML] Erro: ' + e.message);
  } finally {
    await page.close();
  }
  console.log('[Promobit ML] ' + added + ' produtos adicionados.');
}

// ============================================================================
// FONTE 4: FEEDS RSS + GOOGLE NEWS RSS
// ============================================================================
async function scrapeRss(context, enrichPage, map) {
  if (map.size >= TARGET_OFFERS) return;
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
          .replace(/\s+-\s+(?:Tecnoblog|Canaltech|Olhar Digital|TudoCelular\.com|Mundo Conectado|Adrenaline|MacMagazine|Showmetech)$/i, '')
          .trim();
        const link = decodeHtml((block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
        const content =
          (block.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/i) || [])[1] ||
          (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] ||
          '';

        if (!isValidTitle(title) || seen.has(title)) continue;
        const isNews = feedUrl.includes('news.google.com');
        const hasSignal = /(R\x24\s*\d|oferta|desconto|cupom|menor\s*preço|promoção|metade\s*do\s*preço|menos\s*de\s*R\x24)/i.test(title);
        const mlLinks = Array.from(
          content.matchAll(/https:\/\/(?:(?:www\.|produto\.)?mercadoli(?:vre|bre)\.com(?:\.br)?|meli\.la|tbnet\.me|canalte\.ch)\/[^"'\s<>]+/gi)
        ).map((m) => m[0]);

        if (!hasSignal || (!isNews && !/mercado\s*livre/i.test(title) && !mlLinks.length)) continue;
        seen.add(title);
        const parsed = extractPrices(title + ' ' + decodeHtml(content));
        if (!parsed.price) continue;
        const url = await resolveMlUrl(context, mlLinks.concat([link]));
        if (url) {
          const ok = await pushOffer(map, enrichPage, url, title, parsed.price, parsed.oldPrice, null, 'Oferta curada e verificada no Mercado Livre.');
          if (ok) added++;
        }
        await sleep(80);
      }
    } catch {}
  }
  console.log('[RSS Achados] ' + added + ' produtos adicionados.');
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
    SUPABASE_URL + '/rest/v1/offers?image=not.like.*mlstatic.com*&external_id=not.like.MANUAL_*',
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
  console.log('Iniciando coleta (meta: 20+ produtos especificos ML com fotos oficiais)...');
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
    const enrichPage = await context.newPage();
    await scrapePelando(context, enrichPage, map);
    await scrapeGatry(context, enrichPage, map);
    await scrapePromobit(context, enrichPage, map);
    await scrapeRss(context, enrichPage, map);
    await enrichPage.close();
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
