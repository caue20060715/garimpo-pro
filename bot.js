// bot.js — Coletor 24/7 Sem Supervisão (Chrome Headless + Radar Backup) -> Supabase
const fs = require('fs');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const ML_MATT_WORD = process.env.ML_MATT_WORD || '';
const ML_MATT_TOOL = process.env.ML_MATT_TOOL || '';

const TARGET_PAGES = [
  { url: 'https://www.mercadolivre.com.br/ofertas?page=1', category: 'Ofertas', minDiscount: 15 },
  { url: 'https://lista.mercadolivre.com.br/air-fryer_NoIndex_True', category: 'Casa & Cozinha', minDiscount: 15 },
  { url: 'https://lista.mercadolivre.com.br/smart-tv-4k_NoIndex_True', category: 'Eletrônicos', minDiscount: 12 },
  { url: 'https://lista.mercadolivre.com.br/fone-bluetooth_NoIndex_True', category: 'Eletrônicos', minDiscount: 18 },
  { url: 'https://lista.mercadolivre.com.br/notebook_NoIndex_True', category: 'Eletrônicos', minDiscount: 12 },
  { url: 'https://lista.mercadolivre.com.br/controle-ps5_NoIndex_True', category: 'Games', minDiscount: 12 }
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getSupabaseHeaders(extra = {}) {
  const headers = {
    'apikey': SUPABASE_SERVICE_KEY,
    ...extra
  };
  if (SUPABASE_SERVICE_KEY.startsWith('eyJ')) {
    headers['Authorization'] = `Bearer ${SUPABASE_SERVICE_KEY}`;
  }
  return headers;
}

// Limpa qualquer tag anterior e injeta exclusivamente o seu link de afiliado
function buildMlAffiliateUrl(rawUrl) {
  try {
    const cleanBase = rawUrl.split('#')[0].split('?')[0];
    const url = new URL(cleanBase);
    if (ML_MATT_WORD) url.searchParams.set('matt_word', ML_MATT_WORD);
    if (ML_MATT_TOOL) url.searchParams.set('matt_tool', ML_MATT_TOOL);
    return url.toString();
  } catch {
    return rawUrl;
  }
}

function extractMlExternalId(cleanUrl, title) {
  const idMatch = cleanUrl.match(/MLB-?(\d+)/i);
  if (idMatch) return `ML_${idMatch[1]}`;
  const slug = title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
  return `ML_HASH_${slug}`;
}

async function resolveMercadoLivreUrl(rawUrl) {
  try {
    let target = rawUrl.trim();
    if (target.includes('mercadolivre.com/sec/') || target.includes('mercadolibre.com/sec/')) {
      const res = await fetch(target, {
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }
      });
      target = res.url || target;
      if (target.includes('/social/')) {
        const html = await res.text();
        const mlbMatch = html.match(/https:\/\/(?:www|produto)\.mercadolivre\.com\.br\/[^"'\s\\]+MLB-?\d+[^"'\s\\]*/i);
        if (mlbMatch) {
          target = mlbMatch[0];
        } else {
          const idOnly = html.match(/MLB-?(\d{8,14})/i);
          if (idOnly) target = `https://produto.mercadolivre.com.br/MLB-${idOnly[1]}`;
        }
      }
    }
    if (!target.includes('mercadolivre.com.br')) return null;
    return buildMlAffiliateUrl(target);
  } catch {
    return null;
  }
}

// ============================================================================
// CAMADA 1: NAVEGADOR GOOGLE CHROME REAL (Playwright Core)
// ============================================================================
async function collectWithRealChrome() {
  const chromePath = '/usr/bin/google-chrome';
  if (!fs.existsSync(chromePath)) {
    console.log('[Chrome] Binário não encontrado, avançando para Camada 2...');
    return [];
  }

  let playwright;
  try {
    playwright = require('playwright-core');
  } catch {
    console.log('[Chrome] playwright-core não instalado, avançando para Camada 2...');
    return [];
  }

  const browser = await playwright.chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage'
    ]
  });

  const collected = [];

  try {
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      locale: 'pt-BR',
      viewport: { width: 1366, height: 768 }
    });

    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const page = await context.newPage();

    for (const target of TARGET_PAGES) {
      try {
        await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await page.waitForTimeout(3500);

        const rawItems = await page.evaluate(() => {
          const cards = document.querySelectorAll('.ui-search-layout__item, .poly-card, .promotion-item');
          const list = [];
          cards.forEach((c) => {
            const a = c.querySelector('a[href*="mercadolivre.com.br"]');
            const t = c.querySelector('.poly-component__title, .promotion-item__title, .ui-search-item__title, h2, h3');
            const curr = c.querySelector('.poly-price__current .andes-money-amount__fraction, .promotion-item__price .andes-money-amount__fraction, .ui-search-price__second-line .andes-money-amount__fraction');
            const prev = c.querySelector('.andes-money-amount--previous .andes-money-amount__fraction');
            const img = c.querySelector('img');
            if (!a || !t || !curr) return;

            const price = parseFloat(curr.innerText.replace(/\./g, '').replace(',', '.'));
            const oldPrice = prev ? parseFloat(prev.innerText.replace(/\./g, '').replace(',', '.')) : 0;
            const rawImg = img ? (img.getAttribute('data-src') || img.src || '') : '';
            const freeShip = /Frete gr[aá]tis/i.test(c.innerText);

            list.push({
              title: t.innerText.trim(),
              url: a.href,
              price,
              oldPrice,
              image: rawImg,
              freeShip
            });
          });
          return list;
        });

        let added = 0;
        for (const item of rawItems) {
          if (!item.price || !item.oldPrice || item.oldPrice <= item.price) continue;
          const discountPct = Math.round(((item.oldPrice - item.price) / item.oldPrice) * 100);
          if (discountPct < target.minDiscount) continue;

          const affiliateUrl = buildMlAffiliateUrl(item.url);
          collected.push({
            external_id: extractMlExternalId(affiliateUrl, item.title),
            title: item.title,
            store: 'ml',
            category: target.category,
            old_price: item.oldPrice,
            price: item.price,
            coupon: null,
            temp: Math.min(160, discountPct * 2),
            image: item.image.replace('-I.jpg', '-O.jpg').replace('-V.webp', '-O.webp') || null,
            url: affiliateUrl,
            description: `Oferta verificada com ${discountPct}% de desconto no Mercado Livre.${item.freeShip ? ' Frete grátis disponível.' : ''}`
          });
          added++;
        }

        console.log(`[Chrome] ${target.url} -> ${added} ofertas`);
      } catch (err) {
        console.log(`[Chrome] Falha em ${target.url}: ${err.message}`);
      }
    }
  } finally {
    await browser.close();
  }

  return collected;
}

// ============================================================================
// CAMADA 2: RADAR PÚBLICO DE BACKUP (Caso o IP do servidor seja barrado)
// ============================================================================
function decodeHtml(str) {
  return (str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/<[^>]*>/g, '')
    .trim();
}

async function collectFromPublicRadar() {
  console.log('[Radar Backup] Buscando ofertas públicas do Mercado Livre...');
  const collected = [];

  try {
    const res = await fetch('https://gatry.com', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9'
      }
    });

    if (!res.ok) {
      console.log(`[Radar Backup] HTTP ${res.status}`);
      return [];
    }

    const html = await res.text();
    const articles = html.split('<article').slice(1);

    for (const art of articles) {
      if (!/mercadolivre\.com|mercadolibre\.com/i.test(art)) continue;

      const linkMatch = art.match(/href="(https:\/\/[^"]*mercadoli(?:vre|bre)\.com[^"]*)"/i);
      if (!linkMatch) continue;

      const titleMatch =
        art.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i) ||
        art.match(/alt="([^"]+)"/i);
      const title = decodeHtml(titleMatch ? titleMatch[1] : '');
      if (!title) continue;

      const priceMatch = art.match(/R\$\s*([\d.]+,\d{2})/);
      if (!priceMatch) continue;
      const price = parseFloat(priceMatch[1].replace(/\./g, '').replace(',', '.'));
      if (!price || price <= 0) continue;

      const imgMatch = art.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i);
      const image = imgMatch ? imgMatch[1] : null;

      const affiliateUrl = await resolveMercadoLivreUrl(linkMatch[1]);
      if (!affiliateUrl) continue;

      collected.push({
        external_id: extractMlExternalId(affiliateUrl, title),
        title,
        store: 'ml',
        category: 'Ofertas',
        old_price: null,
        price,
        coupon: null,
        temp: 35,
        image,
        url: affiliateUrl,
        description: 'Oferta em destaque selecionada automaticamente no Mercado Livre.'
      });

      await sleep(250);
    }
  } catch (err) {
    console.error('[Radar Backup] Erro:', err.message);
  }

  console.log(`[Radar Backup] ${collected.length} ofertas convertidas com seu link de afiliado.`);
  return collected;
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
      'Prefer': 'resolution=ignore-duplicates,return=minimal'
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

  console.log('Iniciando atualização automática 24/7...');
  let deals = await collectWithRealChrome();

  if (deals.length === 0) {
    deals = await collectFromPublicRadar();
  }

  const uniqueOffers = Array.from(new Map(deals.map((o) => [o.external_id, o])).values());
  await syncSupabase(uniqueOffers);
  console.log(`Sincronização concluída: ${uniqueOffers.length} ofertas processadas.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
