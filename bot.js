// bot.js — Coletor 24/7 de Produtos Específicos do Mercado Livre -> Afiliado ML -> Supabase
let playwrightLib;
try {
  playwrightLib = require('playwright');
} catch {
  playwrightLib = require('playwright-core');
}
const { chromium } = playwrightLib;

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
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isOtherStoreTitle(title) {
  return /\b(amazon|magalu|magazine\s*luiza|shopee|kabum|aliexpress|casas\s*bahia|carrefour|fast\s*shop|ponto\s*frio|extra\.com)\b/i.test(
    title || ''
  );
}

function isValidProductTitle(title) {
  const clean = (title || '').replace(/\s+/g, ' ').trim();
  if (clean.length < 12) return false;
  if (/^(mercado\s*livre|ver\s*oferta|ir\s*para\s*loja|pegar\s*promoção|ofertas?)$/i.test(clean)) {
    return false;
  }
  if (isOtherStoreTitle(clean)) return false;
  return true;
}

function sanitizeProductImage(imgUrl) {
  if (!imgUrl || typeof imgUrl !== 'string') return FALLBACK_IMAGE;
  if (/amazon|media-amazon|ssl-images-amazon|logo|icon|avatar|placeholder/i.test(imgUrl)) {
    return FALLBACK_IMAGE;
  }
  return imgUrl.replace(/^http:\/\//i, 'https://');
}

// Extrai preços à vista ignorando parcelas (ex: "10x de R$ 113,34") e assinaturas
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
      const higherPrices = matches.filter((p) => p > targetPrice * 1.05 && p < targetPrice * 4);
      const oldPrice = higherPrices.length > 0 ? Math.max(...higherPrices) : 0;
      return { price: targetPrice, oldPrice };
    }
  }

  if (matches.length === 0) return { price: 0, oldPrice: 0 };
  const price = Math.min(...matches);
  const higherPrices = matches.filter((p) => p > price * 1.05 && p < price * 4);
  const oldPrice = higherPrices.length > 0 ? Math.max(...higherPrices) : 0;
  return { price, oldPrice };
}

function inferCategory(title) {
  const t = (title || '').toLowerCase();
  if (/(tv|smartphone|celular|iphone|samsung|galaxy|motorola|xiaomi|fone|headset|notebook|monitor|ssd|alexa|echo|kindle|tablet|carregador|power bank|caixinha|jbl|smartwatch|garmin)/.test(t)) {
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

// Garante que o link aponte EXCLUSIVAMENTE para um produto específico do Mercado Livre (com MLB ID)
function normalizeSpecificProductUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();

    for (const key of ['url', 'redirect', 'target', 'u', 'dest', 'link']) {
      const embedded = parsed.searchParams.get(key);
      if (embedded && /mercadoli(?:vre|bre)\.com/i.test(decodeURIComponent(embedded))) {
        return normalizeSpecificProductUrl(decodeURIComponent(embedded));
      }
    }

    if (!host.includes('mercadolivre.com') && !host.includes('mercadolibre.com')) {
      return null;
    }

    // Rejeita páginas de busca, categorias, vitrines genéricas e links curtos não resolvidos
    if (
      host.startsWith('lista.') ||
      parsed.pathname === '/' ||
      parsed.pathname.startsWith('/ofertas') ||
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

    if (!hasSpecificId) {
      return null;
    }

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

function extractSpecificUrlFromHtml(html) {
  if (!html) return null;

  const catalogMatch = html.match(
    /https:\/\/www\.mercadolivre\.com\.br\/[a-z0-9-]+\/p\/MLB\d{6,14}/i
  );
  if (catalogMatch) return catalogMatch[0];

  const itemMatch = html.match(
    /https:\/\/produto\.mercadolivre\.com\.br\/MLB-?\d{7,14}-[a-z0-9-]+/i
  );
  if (itemMatch) return itemMatch[0];

  const canonicalMatch =
    html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["'](https:\/\/[^"']+)["']/i) ||
    html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["'](https:\/\/[^"']+)["']/i);
  if (canonicalMatch && normalizeSpecificProductUrl(canonicalMatch[1])) {
    return canonicalMatch[1];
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
        const extractedProductUrl = extractSpecificUrlFromHtml(html);
        if (extractedProductUrl) {
          const tagged = normalizeSpecificProductUrl(extractedProductUrl);
          if (tagged) return tagged;
        }

        const nextHopMatch = html.match(
          /https:\/\/(?:mercadolivre\.com\/sec|meli\.la|tbnet\.me)\/[A-Za-z0-9_-]+/i
        );
        if (nextHopMatch && nextHopMatch[0] !== current) {
          current = nextHopMatch[0];
          continue;
        }
      } catch {
        break;
      }
      break;
    }

    // Fallback via navegador real para seguir redirecionamentos JavaScript
    if (/meli\.la|tbnet\.me|mercadolivre\.com\/sec|\/ir\/|\/out\/|tecnoblog\.net|canaltech\.com/i.test(startUrl)) {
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
        await tab.waitForTimeout(2200);

        if (!foundInBrowser) {
          foundInBrowser = normalizeSpecificProductUrl(tab.url());
        }

        if (!foundInBrowser) {
          const domUrls = await tab.evaluate(() => {
            const list = [];
            const canonical = document.querySelector('link[rel="canonical"]');
            if (canonical) list.push(canonical.href);
            const ogUrl = document.querySelector('meta[property="og:url"]');
            if (ogUrl) list.push(ogUrl.content);
            for (const a of document.querySelectorAll('a[href]')) {
              if (/MLB-?\d{6,14}|\/p\/MLB/i.test(a.href)) list.push(a.href);
            }
            return list;
          });

          for (const u of domUrls) {
            const valid = normalizeSpecificProductUrl(u);
            if (valid) {
              foundInBrowser = valid;
              break;
            }
          }
        }

        if (foundInBrowser) return foundInBrowser;
      } catch {
        // Ignora falha pontual
      } finally {
        await tab.close();
      }
    }
  }

  return null;
}

// Busca foto oficial do produto direto no Mercado Livre quando a fonte não trouxer imagem válida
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

// =================================
