// bot.js — Coletor Público Mercado Livre -> Supabase (Sem necessidade de DevCenter)
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const ML_MATT_WORD = process.env.ML_MATT_WORD || '';
const ML_MATT_TOOL = process.env.ML_MATT_TOOL || '';

const SEARCH_QUERIES = [
  { term: 'air fryer', category: 'Casa & Cozinha', minDiscount: 15 },
  { term: 'smart tv 4k', category: 'Eletrônicos', minDiscount: 12 },
  { term: 'fone bluetooth', category: 'Eletrônicos', minDiscount: 18 },
  { term: 'notebook', category: 'Eletrônicos', minDiscount: 12 },
  { term: 'controle ps5', category: 'Games', minDiscount: 12 },
  { term: 'cafeteira expresso', category: 'Casa & Cozinha', minDiscount: 15 },
  { term: 'tenis corrida', category: 'Moda & Esporte', minDiscount: 20 }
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

function buildMlAffiliateUrl(rawUrl) {
  try {
    const cleanUrl = rawUrl.split('#')[0].split('?')[0];
    const url = new URL(cleanUrl);
    if (ML_MATT_WORD) url.searchParams.set('matt_word', ML_MATT_WORD);
    if (ML_MATT_TOOL) url.searchParams.set('matt_tool', ML_MATT_TOOL);
    return url.toString();
  } catch {
    return rawUrl;
  }
}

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

function parsePriceBlock(htmlSnippet) {
  const fracMatch = htmlSnippet.match(/andes-money-amount__fraction[^>]*>([\d.]+)</);
  if (!fracMatch) return null;
  const whole = parseFloat(fracMatch[1].replace(/\./g, ''));
  const centsMatch = htmlSnippet.match(/andes-money-amount__cents[^>]*>(\d+)</);
  const cents = centsMatch ? parseFloat(centsMatch[1]) / 100 : 0;
  return whole + cents;
}

async function fetchMercadoLivreDeals({ term, category, minDiscount }) {
  const slug = term.trim().toLowerCase().replace(/\s+/g, '-');
  const pageUrl = `https://lista.mercadolivre.com.br/${encodeURIComponent(slug)}_NoIndex_True`;

  try {
    const res = await fetch(pageUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
        'Cache-Control': 'no-cache'
      }
    });

    if (!res.ok) {
      console.error(`[ML] Erro HTTP ${res.status} ao aceder a "${term}"`);
      return [];
    }

    const html = await res.text();
    const cards = html.split(/class="ui-search-layout__item|class="poly-card/).slice(1);
    const deals = [];

    for (const card of cards.slice(0, 20)) {
      const linkMatch = card.match(/href="(https:\/\/(?:produto|www)\.mercadolivre\.com\.br\/[^"]+)"/);
      if (!linkMatch) continue;

      const productUrl = linkMatch[1];
      const idMatch = productUrl.match(/MLB-?(\d+)/i);
      if (!idMatch) continue;

      const titleMatch =
        card.match(/poly-component__title[^>]*>([\s\S]*?)<\/a>/) ||
        card.match(/ui-search-item__title[^>]*>([\s\S]*?)<\/h2>/) ||
        card.match(/title="([^"]+)"/);
      const title = decodeHtml(titleMatch ? titleMatch[1] : '');
      if (!title) continue;

      // Extrai preço anterior e preço atual
      const prevSection = card.match(/andes-money-amount--previous[\s\S]{0,400}/);
      const oldPrice = prevSection ? parsePriceBlock(prevSection[0]) : null;

      const currSection =
        card.match(/poly-price__current[\s\S]{0,450}/) ||
        card.match(/ui-search-price__second-line[\s\S]{0,450}/);
      const price = currSection ? parsePriceBlock(currSection[0]) : null;

      if (!price || !oldPrice || oldPrice <= price) continue;

      const discountPct = Math.round(((oldPrice - price) / oldPrice) * 100);
      if (discountPct < minDiscount) continue;

      const imgMatch =
        card.match(/data-src="(https:\/\/http2\.mlstatic\.com\/[^"]+)"/) ||
        card.match(/src="(https:\/\/http2\.mlstatic\.com\/[^"]+)"/);
      const image = imgMatch ? imgMatch[1].replace('-I.jpg', '-O.jpg').replace('-V.webp', '-O.webp') : null;

      const hasFreeShipping = /Frete gr[aá]tis/i.test(card);

      deals.push({
        external_id: `ML_${idMatch[1]}`,
        title,
        store: 'ml',
        category,
        old_price: oldPrice,
        price,
        coupon: null,
        temp: Math.min(160, discountPct * 2),
        image,
        url: buildMlAffiliateUrl(productUrl),
        description: `Oferta verificada com ${discountPct}% de desconto no Mercado Livre.${hasFreeShipping ? ' Frete grátis disponível.' : ''}`
      });
    }

    return deals;
  } catch (err) {
    console.error(`[ML] Falha na busca "${term}":`, err.message);
    return [];
  }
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
    throw new Error('Define SUPABASE_URL e SUPABASE_SERVICE_KEY nas variáveis de ambiente.');
  }

  console.log('A iniciar recolha de ofertas do Mercado Livre...');
  const collected = [];

  for (const query of SEARCH_QUERIES) {
    const mlDeals = await fetchMercadoLivreDeals(query);
    console.log(`[ML] "${query.term}" -> ${mlDeals.length} ofertas`);
    collected.push(...mlDeals);
    await sleep(600);
  }

  const uniqueOffers = Array.from(new Map(collected.map((o) => [o.external_id, o])).values());

  await syncSupabase(uniqueOffers);
  console.log(`Sincronização concluída: ${uniqueOffers.length} ofertas processadas.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
