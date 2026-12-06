// bot.js — Coletor 24/7 Sem Supervisão (Vitrines BR -> Link Afiliado ML -> Supabase)
const { chromium } = require('playwright');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const ML_MATT_WORD = process.env.ML_MATT_WORD || '';
const ML_MATT_TOOL = process.env.ML_MATT_TOOL || '';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

// Limpa qualquer tag de terceiros e monta a URL final com suas tags do Mercado Livre
function normalizeAndTagMlUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();

    if (!host.includes('mercadolivre.com') && !host.includes('mercadolibre.com')) {
      return null;
    }

    // Se for link /social/ com parâmetro ?url= embutido, extrai o destino real
    const embeddedUrl = parsed.searchParams.get('url');
    if (embeddedUrl && embeddedUrl.includes('mercadolivre.com')) {
      return normalizeAndTagMlUrl(decodeURIComponent(embeddedUrl));
    }

    // Se ainda for link curto /sec/ ou /social/, converte para URL direta do produto pelo MLB ID
    if (parsed.pathname.includes('/sec/') || parsed.pathname.includes('/social/')) {
      const idMatch = rawUrl.match(/MLB-?(\d{7,14})/i);
      if (!idMatch) return null;
      const direct = new URL(`https://produto.mercadolivre.com.br/MLB-${idMatch[1]}`);
      if (ML_MATT_WORD) direct.searchParams.set('matt_word', ML_MATT_WORD);
      if (ML_MATT_TOOL) direct.searchParams.set('matt_tool', ML_MATT_TOOL);
      return direct.toString();
    }

    // Mantém apenas o caminho limpo do produto e aplica suas tags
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

// Segue redirecionamentos HTTP passo a passo sem cair em bloqueio de página final
async function followHttpRedirects(startUrl) {
  let current = startUrl;
  for (let hop = 0; hop < 8; hop++) {
    if (current.includes('mercadolivre.com.br') && !current.includes('/sec/') && !current.includes('/social/')) {
      return current;
    }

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

    // Se retornou HTML, procura link direto do Mercado Livre dentro da página
    const html = await res.text();
    const directMatch =
      html.match(/https:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\/[^"'\s<>\\]+MLB-?\d+[^"'\s<>\\]*/i) ||
      html.match(/https:\/\/mercadolivre\.com\/sec\/[A-Za-z0-9]+/i);

    if (directMatch && directMatch[0] !== current) {
      current = directMatch[0];
      continue;
    }

    break;
  }
  return current;
}

// Resolve o link da oferta usando HTTP rápido ou aba do Chromium
async function resolveDealToMlAffiliate(context, dealPageUrl, directOutboundUrl) {
  try {
    if (directOutboundUrl) {
      const resolved = await followHttpRedirects(directOutboundUrl);
      const tagged = normalizeAndTagMlUrl(resolved);
      if (tagged) return tagged;
    }

    if (dealPageUrl) {
      const resolved = await followHttpRedirects(dealPageUrl);
      const tagged = normalizeAndTagMlUrl(resolved);
      if (tagged) return tagged;

      // Fallback via Chromium para páginas que montam o botão "Ir para loja" via JS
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
        await tab.waitForTimeout(2000);

        const outHref = await tab.evaluate(() => {
          const a = document.querySelector('a[href*="/ir/"], a[href*="mercadolivre.com"], a[href*="mercadolibre.com"]');
          return a ? a.href : null;
        });

        if (outHref) {
          const stepUrl = await followHttpRedirects(outHref);
          const taggedStep = normalizeAndTagMlUrl(stepUrl);
          if (taggedStep) return taggedStep;
        }

        if (capturedMlUrl) {
          const stepUrl = await followHttpRedirects(capturedMlUrl);
          const taggedCap = normalizeAndTagMlUrl(stepUrl);
          if (taggedCap) return taggedCap;
        }
      } finally {
        await tab.close();
      }
    }
  } catch {
    // Ignora falha pontual de um card e segue para o próximo
  }
  return null;
}

// Extrator estrutural de cards para vitrines brasileiras
async function scrapeShowcase(context, { name, url, linkPattern, requireMlMention }) {
  const page = await context.newPage();
  const results = [];

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(3500);
    await page.evaluate(() => window.scrollBy(0, 1800));
    await page.waitForTimeout(1500);

    const rawCards = await page.evaluate(
      ({ linkRegexStr, requireMl }) => {
        const linkRegex = new RegExp(linkRegexStr, 'i');
        const anchors = Array.from(document.querySelectorAll('a[href]'));
        const seenHrefs = new Set();
        const extracted = [];

        for (const a of anchors) {
          const href = a.href;
          if (!href || seenHrefs.has(href)) continue;
          if (!linkRegex.test(href)) continue;
          if (/\/(categorias?|lojas?|cupons?|usuarios?|perfil|login|cadastro|comentar)\b/i.test(href)) continue;

          // Sobe na árvore DOM até encontrar o container do card que contém o preço
          let box = a.parentElement;
          let card = null;
          for (let i = 0; i < 6 && box; i++) {
            const txt = box.innerText || '';
            if (/R\$\s*[\d.]+,\d{2}/.test(txt) && txt.length >= 20 && txt.length <= 900) {
              card = box;
              break;
            }
            box = box.parentElement;
          }
          if (!card) continue;

          const cardText = card.innerText || '';
          if (requireMl && !/mercado\s*livre/i.test(cardText)) continue;

          seenHrefs.add(href);

          // Título
          const titleEl = card.querySelector('h1, h2, h3, h4, [class*="title"], [class*="nome"], [class*="descricao"]');
          let title = (titleEl ? titleEl.innerText : a.getAttribute('title') || a.innerText || '')
            .replace(/\s+/g, ' ')
            .trim();
          if (title.length < 8) {
            const lines = cardText
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l.length >= 12 && !/^R\$/.test(l) && !/mercado\s*livre/i.test(l));
            title = lines[0] || '';
          }
          if (!title || title.length < 6) continue;

          // Preços (se houver 2 valores, o maior é o preço antigo e o menor é o promocional)
          const priceMatches = Array.from(cardText.matchAll(/R\$\s*([\d.]+,\d{2})/g)).map((m) =>
            parseFloat(m[1].replace(/\./g, '').replace(',', '.'))
          );
          const validPrices = priceMatches.filter((n) => n > 0);
          if (validPrices.length === 0) continue;

          const price = Math.min(...validPrices);
          const maxPrice = Math.max(...validPrices);
          const oldPrice = maxPrice > price ? maxPrice : null;

          // Imagem do produto
          const imgs = Array.from(card.querySelectorAll('img'));
          let image = null;
          for (const img of imgs) {
            const src = img.getAttribute('data-src') || img.src || '';
            if (src.startsWith('http') && !src.includes('avatar') && !src.includes('logo')) {
              image = src;
              break;
            }
          }

          // Link de saída direto se já estiver visível no card
          const outLinkEl = card.querySelector('a[href*="/ir/"], a[href*="mercadolivre.com"], a[href*="mercadolibre.com"]');
          const outbound = outLinkEl ? outLinkEl.href : null;

          extracted.push({ title, href, outbound, price, oldPrice, image });
        }

        return extracted;
      },
      { linkRegexStr: linkPattern, requireMl: requireMlMention }
    );

    console.log(`[${name}] ${rawCards.length} cards encontrados na vitrine.`);

    for (const item of rawCards.slice(0, 15)) {
      const affiliateUrl = await resolveDealToMlAffiliate(context, item.href, item.outbound);
      if (!affiliateUrl) continue;

      const discountPct =
        item.oldPrice && item.oldPrice > item.price
          ? Math.round(((item.oldPrice - item.price) / item.oldPrice) * 100)
          : 0;

      results.push({
        external_id: extractExternalId(affiliateUrl, item.title),
        title: item.title,
        store: 'ml',
        category: inferCategory(item.title),
        old_price: item.oldPrice,
        price: item.price,
        coupon: null,
        temp: discountPct > 0 ? Math.min(160, discountPct * 2) : 45,
        image: item.image,
        url: affiliateUrl,
        description:
          discountPct > 0
            ? `Oferta verificada com ${discountPct}% de desconto no Mercado Livre.`
            : 'Oferta em destaque selecionada automaticamente no Mercado Livre.'
      });

      await sleep(200);
    }

    console.log(`[${name}] ${results.length} ofertas convertidas com seu link de afiliado.`);
  } catch (err) {
    console.error(`[${name}] Falha ao ler vitrine: ${err.message}`);
  } finally {
    await page.close();
  }

  return results;
}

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
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const allCollected = [];

  try {
    const context = await browser.newContext({
      userAgent: DESKTOP_UA,
      locale: 'pt-BR',
      viewport: { width: 1366, height: 768 }
    });

    const sources = [
      {
        name: 'Pelando ML',
        url: 'https://www.pelando.com.br/lojas/mercado-livre',
        linkPattern: 'pelando\\.com\\.br\\/ofertas\\/',
        requireMlMention: false
      },
      {
        name: 'Promobit ML',
        url: 'https://www.promobit.com.br/lojas/mercado-livre/',
        linkPattern: 'promobit\\.com\\.br\\/oferta\\/',
        requireMlMention: false
      },
      {
        name: 'Gatry',
        url: 'https://gatry.com',
        linkPattern: 'gatry\\.com\\/promocao\\/',
        requireMlMention: true
      }
    ];

    for (const src of sources) {
      const deals = await scrapeShowcase(context, src);
      allCollected.push(...deals);
    }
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
