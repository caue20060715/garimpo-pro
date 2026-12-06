// bot.js — Coletor 24/7 Revisado (Pelando + Gatry + Hardmob + Promobit -> Afiliado ML -> Supabase)
const { chromium } = require('playwright');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const ML_MATT_WORD = process.env.ML_MATT_WORD || '';
const ML_MATT_TOOL = process.env.ML_MATT_TOOL || '';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getSupabaseHeaders(extra = {}) {
  const headers = {
    apikey: SUPABASE_SERVICE_KEY,
    ...extra
  };
  if (SUPABASE_SERVICE_KEY && SUPABASE_SERVICE_KEY.startsWith('eyJ')) {
    headers.Authorization = `Bearer ${SUPABASE_SERVICE_KEY}`;
  }
  return headers;
}

function inferCategory(title) {
  const t = (title || '').toLowerCase();
  if (/(tv|smartphone|celular|iphone|samsung|galaxy|motorola|xiaomi|fone|headset|notebook|monitor|ssd|alexa|echo|kindle|tablet|carregador|power bank|caixinha|jbl)/.test(t)) {
    return 'Eletrônicos';
  }
  if (/(air fryer|fritadeira|cafeteira|liquidificador|panela|aspirador|micro-ondas|geladeira|fogão|cozinha|mop|ferro de passar|ventilador)/.test(t)) {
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

// Limpa tags de afiliados de terceiros e aplica exclusivamente suas tags do Mercado Livre
function normalizeAndTagMlUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();

    if (!host.includes('mercadolivre.com') && !host.includes('mercadolibre.com')) {
      return null;
    }

    // Extrai URL de destino se vier encapsulada em parâmetros de redirecionamento
    for (const key of ['url', 'redirect', 'target', 'u']) {
      const embedded = parsed.searchParams.get(key);
      if (embedded && embedded.includes('mercadolivre.com')) {
        return normalizeAndTagMlUrl(decodeURIComponent(embedded));
      }
    }

    // Converte links curtos /sec/ ou /social/ para URL direta do produto pelo MLB ID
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
  if (directOutboundUrl) {
    const resolved = await followHttpRedirects(directOutboundUrl);
    const tagged = normalizeAndTagMlUrl(resolved);
    if (tagged) return tagged;
  }

  if (dealPageUrl) {
    const resolved = await followHttpRedirects(dealPageUrl);
    const tagged = normalizeAndTagMlUrl(resolved);
    if (tagged) return tagged;

    // Fallback via Chromium quando o botão de ir para a loja é montado via JavaScript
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
      await tab.waitForTimeout(1800);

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
      // Ignora falha isolada de um card
    } finally {
      await tab.close();
    }
  }

  return null;
}

// ============================================================================
// FONTE 1: GATRY (Verifica texto e atributos HTML/alt para identificar ML)
// ============================================================================
async function scrapeGatry(context) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto('https://gatry.com', { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2500);
    const title = await page.title();

    const rawCards = await page.evaluate(() => {
      const articles = Array.from(document.querySelectorAll('article, .promocao'));
      const list = [];

      for (const art of articles) {
        const html = art.innerHTML || '';
        const text = art.innerText || '';
        if (!/mercado\s*livre|mercadolivre\.com/i.test(html + ' ' + text)) continue;

        const titleEl = art.querySelector('h3 a, h3, h2 a, h2');
        const itemTitle = (titleEl ? titleEl.innerText : '').replace(/\s+/g, ' ').trim();
        if (!itemTitle) continue;

        const priceMatch = text.match(/R\$\s*([\d.]+,\d{2})/);
        if (!priceMatch) continue;
        const price = parseFloat(priceMatch[1].replace(/\./g, '').replace(',', '.'));
        if (!price || price <= 0) continue;

        const detailLink = art.querySelector('a[href*="/promocao/detalhe/"]');
        const outLink = art.querySelector('a[href*="/promocao/ir/"], a[href*="mercadolivre.com"], a[href*="mercadolibre.com"]');
        const img = art.querySelector('img:not([alt*="Mercado"])');

        list.push({
          title: itemTitle,
          href: detailLink ? detailLink.href : null,
          outbound: outLink ? outLink.href : null,
          price,
          image: img ? (img.getAttribute('data-src') || img.src || null) : null
        });
      }
      return list;
    });

    console.log(`[Gatry] Título: "${title}" | ${rawCards.length} ofertas ML detectadas.`);

    for (const item of rawCards.slice(0, 15)) {
      const affiliateUrl = await resolveDealToMlAffiliate(context, item.href, item.outbound);
      if (!affiliateUrl) continue;

      results.push({
        external_id: extractExternalId(affiliateUrl, item.title),
        title: item.title,
        store: 'ml',
        category: inferCategory(item.title),
        old_price: null,
        price: item.price,
        coupon: null,
        temp: 45,
        image: item.image,
        url: affiliateUrl,
        description: 'Oferta selecionada automaticamente no Mercado Livre.'
      });
      await sleep(150);
    }
  } catch (err) {
    console.error(`[Gatry] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Gatry] ${results.length} ofertas convertidas com seu link de afiliado.`);
  return results;
}

// ============================================================================
// FONTE 2: PELANDO (Lê __NEXT_DATA__ e links /d/ da loja Mercado Livre)
// ============================================================================
async function scrapePelando(context) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto('https://www.pelando.com.br/lojas/mercado-livre', {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });
    await page.waitForTimeout(3000);
    const title = await page.title();

    const rawCards = await page.evaluate(() => {
      const list = [];
      const seen = new Set();

      // 1. Tenta extrair via JSON embutido do Next.js
      const nextScript = document.getElementById('__NEXT_DATA__');
      if (nextScript) {
        try {
          const json = JSON.parse(nextScript.textContent);
          const walk = (node) => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
              node.forEach(walk);
              return;
            }
            if (node.title && (node.price || node.amount) && (node.slug || node.sourceUrl || node.url)) {
              const slugUrl = node.slug ? `https://www.pelando.com.br/d/${node.slug}` : node.url;
              const outUrl = node.sourceUrl || node.affiliateUrl || null;
              const rawPrice = Number(node.price ?? node.amount);
              if (slugUrl && rawPrice > 0 && !seen.has(slugUrl)) {
                seen.add(slugUrl);
                list.push({
                  title: String(node.title).trim(),
                  href: slugUrl,
                  outbound: outUrl,
                  price: rawPrice > 10000 && Number.isInteger(rawPrice) ? rawPrice / 100 : rawPrice,
                  image: node.image?.url || node.imageUrl || null
                });
              }
            }
            Object.values(node).forEach(walk);
          };
          walk(json);
        } catch {}
      }

      // 2. Fallback pelo DOM para links /d/
      if (list.length === 0) {
        const anchors = Array.from(document.querySelectorAll('a[href*="/d/"]'));
        for (const a of anchors) {
          if (seen.has(a.href)) continue;
          let box = a.parentElement;
          let card = null;
          for (let i = 0; i < 6 && box; i++) {
            const txt = box.innerText || '';
            if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length <= 800) {
              card = box;
              break;
            }
            box = box.parentElement;
          }
          if (!card) continue;

          const cardText = card.innerText || '';
          const priceMatch = cardText.match(/R\$\s*([\d.]+,\d{2})/);
          if (!priceMatch) continue;
          const price = parseFloat(priceMatch[1].replace(/\./g, '').replace(',', '.'));
          const itemTitle = (a.innerText || a.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
          if (!itemTitle || itemTitle.length < 6 || !price) continue;

          seen.add(a.href);
          const img = card.querySelector('img');
          list.push({
            title: itemTitle,
            href: a.href,
            outbound: null,
            price,
            image: img ? (img.getAttribute('data-src') || img.src || null) : null
          });
        }
      }

      return list;
    });

    console.log(`[Pelando ML] Título: "${title}" | ${rawCards.length} cards encontrados.`);

    for (const item of rawCards.slice(0, 15)) {
      const affiliateUrl = await resolveDealToMlAffiliate(context, item.href, item.outbound);
      if (!affiliateUrl) continue;

      results.push({
        external_id: extractExternalId(affiliateUrl, item.title),
        title: item.title,
        store: 'ml',
        category: inferCategory(item.title),
        old_price: null,
        price: item.price,
        coupon: null,
        temp: 50,
        image: item.image,
        url: affiliateUrl,
        description: 'Oferta em destaque selecionada automaticamente no Mercado Livre.'
      });
      await sleep(150);
    }
  } catch (err) {
    console.error(`[Pelando ML] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Pelando ML] ${results.length} ofertas convertidas com seu link de afiliado.`);
  return results;
}

// ============================================================================
// FONTE 3: HARDMOB PROMOÇÕES (Fórum BR leve sem bloqueio de data center)
// ============================================================================
async function scrapeHardmob(context) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto('https://www.hardmob.com.br/forums/407-Promocoes', {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });
    await page.waitForTimeout(2500);
    const title = await page.title();

    const threads = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a.title, a[id^="thread_title_"]'));
      const list = [];
      for (const a of links) {
        const rawTitle = (a.innerText || '').trim();
        if (!/\[(mercado\s*livre|ml)\]/i.test(rawTitle)) continue;

        const priceMatch = rawTitle.match(/R\$\s*([\d.]+(?:,\d{2})?)/i);
        const price = priceMatch
          ? parseFloat(priceMatch[1].replace(/\./g, '').replace(',', '.'))
          : null;

        const cleanTitle = rawTitle
          .replace(/^\[[^\]]+\]\s*/g, '')
          .replace(/[-–]\s*R\$\s*[\d.,]+.*$/i, '')
          .trim();

        if (cleanTitle && price > 0) {
          list.push({ title: cleanTitle, href: a.href, price });
        }
      }
      return list;
    });

    console.log(`[Hardmob ML] Título: "${title}" | ${threads.length} tópicos ML encontrados.`);

    for (const thread of threads.slice(0, 10)) {
      const tab = await context.newPage();
      try {
        await tab.goto(thread.href, { waitUntil: 'domcontentloaded', timeout: 15000 });
        const postData = await tab.evaluate(() => {
          const post = document.querySelector('.postcontent, .content');
          if (!post) return null;
          const mlAnchor = post.querySelector('a[href*="mercadolivre.com"], a[href*="mercadolibre.com"]');
          const img = post.querySelector('img[src^="http"]');
          return {
            url: mlAnchor ? mlAnchor.href : null,
            image: img && !img.src.includes('hardmob') ? img.src : null
          };
        });

        if (postData && postData.url) {
          const affiliateUrl = await resolveDealToMlAffiliate(context, null, postData.url);
          if (affiliateUrl) {
            results.push({
              external_id: extractExternalId(affiliateUrl, thread.title),
              title: thread.title,
              store: 'ml',
              category: inferCategory(thread.title),
              old_price: null,
              price: thread.price,
              coupon: null,
              temp: 40,
              image: postData.image,
              url: affiliateUrl,
              description: 'Oferta verificada automaticamente no Mercado Livre.'
            });
          }
        }
      } catch {
        // Ignora tópico inacessível
      } finally {
        await tab.close();
      }
    }
  } catch (err) {
    console.error(`[Hardmob ML] Erro: ${err.message}`);
  } finally {
    await page.close();
  }

  console.log(`[Hardmob ML] ${results.length} ofertas convertidas com seu link de afiliado.`);
  return results;
}

// ============================================================================
// SINCRONIZAÇÃO COM SUPABASE
// ============================================================================
async function syncSupabase(offers) {
  const cutoffDate = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  await fetch(
    `${SUPABASE_URL}/rest/v1/offers?created_at=lt.${encodeURIComponent(cutoffDate)}&external_id=not.like.MANUAL_*`,
    {
      method: 'DELETE',
      headers: getSupabaseHeaders()
    }
  );

  if (offers.length === 0) return;

  const res = await fetch(`${SUPABASE_URL}/rest/v1/offers?on_conflict=external_id`, {
    method: 'POST',
    headers: getSupabaseHeaders({
      'Content-Type': 'application/json',
      Prefer: 'resolution=ignore-duplicates,return=minimal'
    }),
    body: JSON.stringify(offers)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Erro ao gravar no Supabase: ${res.status} - ${errText}`);
  }
}

async function run() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    throw new Error('Defina SUPABASE_URL e SUPABASE_SERVICE_KEY.');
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
    const pelandoDeals = await scrapePelando(context);
    const hardmobDeals = await scrapeHardmob(context);

    allCollected.push(...gatryDeals, ...pelandoDeals, ...hardmobDeals);
  } finally {
    await browser.close();
  }

  const uniqueOffers = Array.from(new Map(allCollected.map((o) => [o.external_id, o])).values());
  await syncSupabase(uniqueOffers);
  console.log(`Sincronização concluída: ${uniqueOffers.length} ofertas processadas e salvas no site.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
