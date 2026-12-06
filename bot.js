// bot.js — Coletor 24/7 (25+ Produtos Específicos ML + Fotos Oficiais mlstatic -> Supabase)
const { chromium } = require('playwright');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_KEY || '').trim();
const ML_MATT_WORD = (process.env.ML_MATT_WORD || '').trim();
const ML_MATT_TOOL = (process.env.ML_MATT_TOOL || '').trim();

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const PREVIEW_UA = 'WhatsApp/2.23.20.0';
const FALLBACK_IMG = 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=500&q=80';
const TARGET_OFFERS = 32;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sbHeaders(extra = {}) {
  const h = { apikey: SUPABASE_SERVICE_KEY, ...extra };
  if (SUPABASE_SERVICE_KEY.startsWith('eyJ')) h.Authorization = `Bearer ${SUPABASE_SERVICE_KEY}`;
  return h;
}

function decodeHtml(s) {
  return (s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function deepDecode(s) {
  let out = (s || '').replace(/\\u002F/gi, '/').replace(/\\u003A/gi, ':').replace(/\\u003F/gi, '?').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  for (let i = 0; i < 3; i++) {
    try { const n = decodeURIComponent(out); if (n === out) break; out = n; } catch { break; }
  }
  return out;
}

function isValidTitle(t) {
  const c = (t || '').replace(/\s+/g, ' ').trim();
  if (c.length < 12) return false;
  if (/^(mercado\s*livre|ver\s*oferta|ir\s*para\s*loja|pegar\s*promoção|ofertas?)$/i.test(c)) return false;
  if (/\b(amazon|magalu|magazine\s*luiza|shopee|kabum|aliexpress|casas\s*bahia|carrefour|fast\s*shop|ponto\s*frio|extra\.com)\b/i.test(c)) return false;
  if (/\b(\d+\s+modelos|pra\s+comprar|para\s+comprar|melhores\s+de\s+202\d|vale\s+a\s+pena|como\s+escolher|review|análise)\b/i.test(c)) return false;
  return true;
}

function normalizeMlImg(u) {
  if (!u || typeof u !== 'string') return null;
  const c = u.trim().replace(/^http:\/\//i, 'https://');
  if (!/mlstatic\.com/i.test(c) || /logo|icon|avatar|placeholder|sprite/i.test(c)) return null;
  return c.replace(/-[IV]\.(jpg|jpeg|webp|png)$/i, '-O.$1');
}

function extractPrices(txt) {
  const c = (txt || '').replace(/\s*,\s*/g, ',').replace(/\s*\.\s*/g, '.')
    .replace(/\b\d{1,2}\s*x\s*(?:de\s*)?R\$\s*[\d.]+,\d{2}/gi, ' ')
    .replace(/(?:parcelas?|frete|prime|assinatura|economize|desconto\s*de)\s*(?:de\s*)?R\$\s*[\d.]+,\d{2}/gi, ' ');
  const por = c.match(/(?:por|a\s*partir\s*de|apenas|sai\s*por)\s*R\$\s*([\d.]+,\d{2})/i);
  const all = Array.from(c.matchAll(/R\$\s*([\d.]+,\d{2})/g)).map((m) => parseFloat(m[1].replace(/\./g, '').replace(',', '.'))).filter((n) => Number.isFinite(n) && n >= 15);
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
  if (/(tv|smartphone|celular|iphone|samsung|galaxy|motorola|xiaomi|fone|headset|notebook|monitor|ssd|alexa|echo|kindle|tablet|carregador|power bank|caixinha|jbl|smartwatch|garmin|mouse|teclado|roteador)/.test(s)) return 'Eletrônicos';
  if (/(air fryer|fritadeira|cafeteira|liquidificador|panela|aspirador|micro-ondas|geladeira|fogão|cozinha|mop|ferro de passar|ventilador|lavadora|furadeira)/.test(s)) return 'Casa & Cozinha';
  if (/(ps5|playstation|xbox|nintendo|switch|controle|dualsense|jogo|game|gamer)/.test(s)) return 'Games';
  if (/(tênis|tenis|camiseta|bermuda|mochila|jaqueta|corrida|academia|whey|creatina|chinelo|sapato|perfume)/.test(s)) return 'Moda & Esporte';
  return 'Ofertas';
}

function tagMlUrl(raw) {
  try {
    const u = new URL(raw.trim());
    const h = u.hostname.toLowerCase();
    if (!h.includes('mercadolivre.com') && !h.includes('mercadolibre.com')) return null;
    if (h.startsWith('lista.') || h.startsWith('click1.') || u.pathname === '/' || u.pathname.startsWith('/ofertas') || u.pathname.startsWith('/gz/') || u.pathname.includes('/sec/') || u.pathname.includes('/social/')) return null;
    if (!/\/p\/MLB\d{6,14}|MLB-?\d{7,14}/i.test(`${h}${u.pathname}`) && !h.startsWith('produto.')) return null;
    const clean = new URL(`${u.origin}${u.pathname}`);
    if (ML_MATT_WORD) clean.searchParams.set('matt_word', ML_MATT_WORD);
    if (ML_MATT_TOOL) clean.searchParams.set('matt_tool', ML_MATT_TOOL);
    return clean.toString();
  } catch { return null; }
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
    return tagMlUrl(/\/p\/MLB/i.test(txt) ? `https://www.mercadolivre.com.br/p/MLB${id[1]}` : `https://produto.mercadolivre.com.br/MLB-${id[1]}`);
  }
  return null;
}

function getExtId(url) {
  const m = url.match(/MLB-?(\d{6,14})/i);
  return m ? `ML_${m[1]}` : `ML_${Buffer.from(url).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 32)}`;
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
        const res = await fetch(cur, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { 'User-Agent': DESKTOP_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' } });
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
        const next = deepDecode(html).match(/https:\/\/(?:(?:www\.)?mercadolivre\.com(?:\.br)?\/(?:sec|social)|meli\.la|tbnet\.me|canalte\.ch|redir\.promobit\.com\.br)\/[A-Za-z0-9_/?=&-]+/i);
        if (next && next[0] !== cur) { cur = next[0]; continue; }
      } catch { break; }
      break;
    }
    const tab = await context.newPage();
    let found = null;
    tab.on('request', (req) => { if (!found) found = extractMlUrl(req.url()); });
    try {
      await tab.goto(start, { waitUntil: 'domcontentloaded', timeout: 14000 });
      await tab.waitForTimeout(1500);
      found = found || extractMlUrl(tab.url());
      if (!found) {
        const hrefs = await tab.evaluate(() => Array.from(document.querySelectorAll('a[href]')).map((a) => a.href));
        for (const h of hrefs) { found = extractMlUrl(h); if (found) break; }
      }
      if (!found) found = extractMlUrl(await tab.content());
      if (found) return found;
    } catch {} finally { await tab.close(); }
  }
  return null;
}

async function fetchOfficialDetails(enrichPage, affiliateUrl, price, oldPrice) {
  let cleanUrl = affiliateUrl;
  try { const u = new URL(affiliateUrl); u.search = ''; cleanUrl = u.toString(); } catch {}
  let img = null;
  let finalOld = oldPrice;
  for (const ua of [PREVIEW_UA, DESKTOP_UA]) {
    if (img) break;
    try {
      const res = await fetch(cleanUrl, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': ua, 'Accept-Language': 'pt-BR,pt;q=0.9' } });
      if (!res.ok) continue;
      const html = await res.text();
      const og = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["'](https:\/\/[^"']+)["']/i) || html.match(/https:\/\/http2\.mlstatic\.com\/D_NQ_NP_[^"'\s<>\\]+\.(?:webp|jpg|jpeg)/i);
      if (og) img = normalizeMlImg(og[1] || og[0]);
      if (!finalOld || finalOld <= price) {
        const orig = html.match(/"original_price"\s*:\s*(\d+(?:\.\d+)?)/i);
        if (orig && Number(orig[1]) > price) finalOld = Number(orig[1]);
      }
    } catch {}
  }
  if (!img && enrichPage) {
    try {
      await enrichPage.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
      await enrichPage.waitForTimeout(1200);
      const domImg = await enrichPage.evaluate(() => {
        const m = document.querySelector('meta[property="og:image"]');
        if (m && /mlstatic\.com/i.test(m.content)) return m.content;
        const i = document.querySelector('img[src*="http2.mlstatic.com/D_"], img[data-src*="http2.mlstatic.com/D_"]');
        return i ? (i.getAttribute('data-src') || i.src) : null;
      });
      img = normalizeMlImg(domImg);
    } catch {}
  }
  return { image: img || FALLBACK_IMG, oldPrice: finalOld };
}

async function pushOffer(map, enrichPage, url, title, price, oldPrice, fallbackDesc) {
  const extId = getExtId(url);
  if (map.has(extId)) return false;
  const info = await fetchOfficialDetails(enrichPage, url, price, oldPrice);
  const disc = info.oldPrice > price ? Math.round(((info.oldPrice - price) / info.oldPrice) * 100) : 0;
  map.set(extId, {
    external_id: extId, title: title.trim(), store: 'ml', category: inferCategory(title),
    old_price: info.oldPrice, price, coupon: null, temp: disc > 0 ? Math.min(160, disc * 2) : 60,
    image: info.image, url, description: disc > 0 ? `Oferta com ${disc}% OFF verificada no Mercado Livre.` : fallbackDesc
  });
  return true;
}

async function scrapeGatry(context, enrichPage, map) {
  const page = await context.newPage();
  let added = 0;
  try {
    await page.goto('https://gatry.com', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2000);
    for (let s = 0; s < 8; s++) { await page.evaluate(() => window.scrollBy(0, 1800)); await page.waitForTimeout(800); }
    const cards = await page.evaluate(() => {
      const list = [], seen = new Set();
      for (const el of document.querySelectorAll('article, li, div')) {
        const txt = (el.innerText || '').replace(/\s*,\s*/g, ',');
        if (txt.length < 25 || txt.length > 1000 || !/R\$\s*[\d.]+,\d{2}/.test(txt)) continue;
        if (!/mercado\s*livre|mercadolivre|meli\.la/i.test((el.innerHTML || '') + ' ' + txt)) continue;
        const lines = txt.split('\n').map((l) => l.trim()).filter((l) => l.length >= 14 && !/^R\$/.test(l) && !/mercado\s*livre/i.test(l));
        const title = lines[0] || '';
        if (!title || seen.has(title)) continue;
        seen.add(title);
        list.push({ title, rawText: txt, links: Array.from(el.querySelectorAll('a[href]')).map((a) => a.href) });
      }
      return list;
    });
    console.log(`[Gatry] ${cards.length} ofertas ML detectadas.`);
    for (const item of cards) {
      if (map.size >= TARGET_OFFERS) break;
      if (!isValidTitle(item.title)) continue;
      const { price, oldPrice } = extractPrices(item.rawText);
      if (!price) continue;
      const url = await resolveMlUrl(context, item.links);
      if (url && await pushOffer(map, enrichPage, url, item.title, price, oldPrice, 'Oferta verificada no Mercado Livre.')) added++;
      await sleep(80);
    }
  } catch (e) { console.error(`[Gatry] Erro: ${e.message}`); } finally { await page.close(); } console.log(`[Gatry] ${added} produtos adicionados.`);
}

async function scrapePromobit(context, enrichPage, map) {
  if (map.size >= TARGET_OFFERS) return;
  const page = await context.newPage();
  let added = 0;
  try {
    await page.goto('https://www.promobit.com.br/lojas/mercado-livre/', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2500);
    for (let s = 0; s < 4; s++) { await page.evaluate(() => window.scrollBy(0, 1500)); await page.waitForTimeout(750); }
    const cards = await page.evaluate(() => {
      const list = [], seen = new Set();
      const nextEl = document.getElementById('__NEXT_DATA__');
      if (nextEl) {
        try {
          const walk = (n) => {
            if (!n || typeof n !== 'object') return;
            if (Array.isArray(n)) { n.forEach(walk); return; }
            const title = n.offerTitle || n.title, price = Number(n.offerPrice ?? n.price), slug = n.offerSlug || n.slug;
            if (title && price > 15 && slug && !seen.has(slug)) {
              seen.add(slug);
              list.push({ title: String(title).trim(), href: slug.startsWith('http') ? slug : `https://www.promobit.com.br/oferta/${slug}/`, price, oldPrice: Number(n.offerOldPrice ?? n.oldPrice ?? 0) \vert{}\vert{} 0 }); } Object.values(n).forEach(walk); }; walk(JSON.parse(nextEl.textContent)); } catch {} } if (!list.length) { for (const a of document.querySelectorAll('a[href*="/oferta/"], a[href*="/ofertas/"]')) { if (seen.has(a.href) \vert{}\vert{} /\/ofertas\/?$/.test(a.href)) continue; let box = a.parentElement; for (let i = 0; i < 6 && box; i++) { const txt = (box.innerText \vert{}\vert{} '').replace(/\s*,\s*/g, ','); if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length <= 1000) { seen.add(a.href); const h = box.querySelector('h2, h3, [class*="title"]'); list.push({ title: (h ? h.innerText : a.innerText \vert{}\vert{} '').replace(/\s+/g, ' ').trim(), href: a.href, rawText: txt }); break; } box = box.parentElement; } } } return list; }); console.log(`[Promobit ML] ${cards.length} ofertas detectadas.`);
    for (const item of cards) {
      if (map.size >= TARGET_OFFERS) break;
      if (!isValidTitle(item.title)) continue;
      let price = item.price || 0, oldPrice = item.oldPrice || 0;
      if (!price && item.rawText) ({ price, oldPrice } = extractPrices(item.rawText));
      if (!price) continue;
      const url = await resolveMlUrl(context, [item.href]);
      if (url && await pushOffer(map, enrichPage, url, item.title, price, oldPrice, 'Oferta verificada no Mercado Livre.')) added++;
      await sleep(80);
    }
  } catch (e) { console.error(`[Promobit ML
