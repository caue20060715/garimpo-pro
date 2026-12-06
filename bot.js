// bot.js — Coletor Automático Mercado Livre -> Supabase
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const ML_MATT_WORD = process.env.ML_MATT_WORD || '';
const ML_MATT_TOOL = process.env.ML_MATT_TOOL || '';

// Buscas monitoradas automaticamente (edite termos e descontos mínimos como quiser)
const SEARCH_QUERIES = [
  { term: 'air fryer', category: 'Casa & Cozinha', minDiscount: 18 },
  { term: 'smart tv 4k', category: 'Eletrônicos', minDiscount: 15 },
  { term: 'fone bluetooth', category: 'Eletrônicos', minDiscount: 20 },
  { term: 'notebook', category: 'Eletrônicos', minDiscount: 15 },
  { term: 'controle ps5', category: 'Games', minDiscount: 15 },
  { term: 'cafeteira expresso', category: 'Casa & Cozinha', minDiscount: 20 },
  { term: 'tenis corrida', category: 'Moda & Esporte', minDiscount: 25 }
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

function buildMlAffiliateUrl(permalink) {
  try {
    const url = new URL(permalink);
    if (ML_MATT_WORD) url.searchParams.set('matt_word', ML_MATT_WORD);
    if (ML_MATT_TOOL) url.searchParams.set('matt_tool', ML_MATT_TOOL);
    return url.toString();
  } catch {
    return permalink;
  }
}

async function fetchMercadoLivreDeals({ term, category, minDiscount }) {
  const endpoint = `https://api.mercadolibre.com/sites/MLB/search?q=${encodeURIComponent(term)}&condition=new&limit=15`;

  try {
    const res = await fetch(endpoint, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GarimpoMLBot/1.0)' }
    });

    if (!res.ok) {
      console.error(`[ML] Erro HTTP ${res.status} ao buscar "${term}"`);
      return [];
    }

    const data = await res.json();
    const deals = [];

    for (const item of data.results || []) {
      if (!item.original_price || item.original_price <= item.price) continue;

      const discountPct = Math.round(((item.original_price - item.price) / item.original_price) * 100);
      if (discountPct < minDiscount) continue;

      const highResImage = (item.thumbnail || '')
        .replace('-I.jpg', '-O.jpg')
        .replace('http://', 'https://');

      deals.push({
        external_id: `ML_${item.id}`,
        title: item.title,
        store: 'ml',
        category,
        old_price: item.original_price,
        price: item.price,
        coupon: null,
        temp: Math.min(160, discountPct * 2),
        image: highResImage,
        url: buildMlAffiliateUrl(item.permalink),
        description: `Oferta verificada com ${discountPct}% de desconto no Mercado Livre.${item.shipping?.free_shipping ? ' Frete grátis disponível.' : ''}`
      });
    }

    return deals;
  } catch (err) {
    console.error(`[ML] Falha na busca "${term}":`, err.message);
    return [];
  }
}

async function syncSupabase(offers) {
  // Limpa ofertas automáticas com mais de 15 dias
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
    throw new Error('Defina SUPABASE_URL e SUPABASE_SERVICE_KEY nas variáveis de ambiente.');
  }

  console.log('Iniciando coleta automática de ofertas no Mercado Livre...');
  const collected = [];

  for (const query of SEARCH_QUERIES) {
    const mlDeals = await fetchMercadoLivreDeals(query);
    console.log(`[ML] "${query.term}" -> ${mlDeals.length} ofertas`);
    collected.push(...mlDeals);
    await sleep(300);
  }

  const uniqueOffers = Array.from(new Map(collected.map((o) => [o.external_id, o])).values());

  await syncSupabase(uniqueOffers);
  console.log(`Sincronização concluída: ${uniqueOffers.length} ofertas processadas.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
