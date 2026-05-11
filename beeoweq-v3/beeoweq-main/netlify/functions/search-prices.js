/**
 * Netlify Function: search-prices  (v2 — Web Scraping Intelligence Loop)
 *
 * Replaces PricesAPI entirely with a three-stage live scraping pipeline:
 *
 *   Stage 1 — SEARCH
 *     Serper API (Google ZA)  →  7+ SA supplier URLs per BOQ item
 *
 *   Stage 2 — BYPASS
 *     Direct fetch (browser UA)  →  fast path for most SA retailers
 *     FlareSolverr               →  headless-Chrome bypass for Cloudflare-protected pages
 *
 *   Stage 3 — EXTRACT
 *     4-strategy price extractor per HTML page:
 *       1. JSON-LD schema.org Product/Offer  (most reliable)
 *       2. meta itemprop / data-product-price attributes
 *       3. Embedded JSON blobs (Shopify, WooCommerce, etc.)
 *       4. ZAR regex on visible HTML body     (last resort)
 *
 * Environment variables (set in Netlify → Site config → Env vars):
 *   SERPER_API_KEY     —  Get free key at https://serper.dev  (2,500 free queries/month)
 *   FLARESOLVERR_URL   —  e.g. http://your-vps:8191  (Docker: ghcr.io/flaresolverr/flaresolverr)
 *                         Optional — direct fetch is tried first; FlareSolverr used only as bypass
 *
 * API contract (same query-string interface as v1 — no frontend changes needed to the call):
 *   GET /.netlify/functions/search-prices?action=search&q=<BOQ description>
 *
 * Response:
 *   { suppliers: [{name, url, price, title, available, _estimated?}], query, sources }
 */

'use strict';

// ─────────────────────────────────────────────────────────────────────────────
//  CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────

const SERPER_URL         = 'https://google.serper.dev/search';
const MAX_CANDIDATES     = 8;    // max URLs to collect from Serper
const SCRAPE_CONCURRENCY = 5;    // parallel scraping slots (Netlify concurrency)
const MAX_SUPPLIERS      = 5;    // final supplier count returned
const DIRECT_TIMEOUT_MS  = 6000; // 6 s — fast direct fetch window
// FlareSolverr budget: 26 s function limit - 6 s direct - 2 s overhead = 18 s max
// Render free tier has cold-start delays (~10 s); set to 16 s to stay safe
const FLARE_TIMEOUT_MS   = 16000;// 16 s — FlareSolverr headless window

/** Known South African retailer domains → display names */
const RETAILER_MAP = {
  'takealot.com':                'Takealot',
  'builderswarehouse.co.za':     'Builders Warehouse',
  'makro.co.za':                 'Makro',
  'game.co.za':                  'Game Stores',
  'voltex.co.za':                'Voltex',
  'bidvestelectrical.co.za':     'Bidvest Electrical',
  'leroy.co.za':                 'Leroy Merlin SA',
  'za.rs-online.com':            'RS Components SA',
  'rs-online.com':               'RS Components SA',
  'mantech.co.za':               'Mantech Electronics',
  'eliteelectric.co.za':         'Elite Electric',
  'rebelelectrical.co.za':       'Rebel Electrical',
  'wcielectrical.co.za':         'WCI Electrical',
  'allelec.co.za':               'All Electrical',
  'trojanelectrical.co.za':      'Trojan Electrical',
  'electricaldepot.co.za':       'Electrical Depot',
  'rexelectrical.co.za':         'Rex Electrical',
  'communica.co.za':             'Communica SA',
  'robtronics.co.za':            'Robtronics',
  'iddeal.co.za':                'Iddeal',
  'capacitor.co.za':             'Capacitor SA',
  'bigmanelectrical.co.za':      'Big Man Electrical',
  'powerelectricals.co.za':      'Power Electricals',
  'electricalwholesalers.co.za': 'Electrical Wholesalers SA',
};

/** Browser-like User-Agent for direct fetches */
const BROWSER_UA = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  'AppleWebKit/537.36 (KHTML, like Gecko)',
  'Chrome/124.0.0.0 Safari/537.36',
].join(' ');

// ─────────────────────────────────────────────────────────────────────────────
//  ENTRY POINT
// ─────────────────────────────────────────────────────────────────────────────

exports.handler = async function handler(event) {
  const responseHeaders = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type':                 'application/json',
  };

  // CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: responseHeaders, body: '' };
  }

  // ── Validate env vars ────────────────────────────────────────────────────
  const SERPER_KEY = process.env.SERPER_API_KEY;
  const FLARE_HOST = (process.env.FLARESOLVERR_URL || '').trim().replace(/\/$/, '');

  if (!SERPER_KEY) {
    return respond(500, responseHeaders, {
      error: [
        'SERPER_API_KEY environment variable is not set.',
        'Get a free key at https://serper.dev then add it in:',
        'Netlify Dashboard → Your site → Site configuration → Environment variables',
      ].join(' '),
    });
  }

  // ── Validate query params ────────────────────────────────────────────────
  const { action, q } = event.queryStringParameters || {};

  if (action !== 'search' || !q || !q.trim()) {
    return respond(400, responseHeaders, {
      error: 'Bad request. Expected: ?action=search&q=<BOQ item description>',
    });
  }

  const query = q.trim();

  try {
    // ── Stage 1: SEARCH via Serper API ───────────────────────────────────
    const candidateUrls = await serperSearch(query, SERPER_KEY);

    if (!candidateUrls.length) {
      return respond(200, responseHeaders, { suppliers: [], query, sources: 0 });
    }

    // ── Stage 2+3: SCRAPE + EXTRACT in parallel ──────────────────────────
    const toScrape = candidateUrls.slice(0, SCRAPE_CONCURRENCY);
    const settled  = await Promise.allSettled(
      toScrape.map(url => scrapeAndExtract(url, FLARE_HOST))
    );

    // ── Normalise results ────────────────────────────────────────────────
    let suppliers = settled
      .map((result, i) => {
        if (result.status !== 'fulfilled' || !result.value) return null;
        const { price, title, available } = result.value;
        if (!price || price <= 0) return null;

        return {
          name:      resolveRetailerName(toScrape[i]),
          url:       toScrape[i],
          price:     Math.round(price * 100) / 100,
          title:     (title || query).substring(0, 120),
          available: available !== false,
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.price - b.price)
      .slice(0, MAX_SUPPLIERS);

    // Pad to exactly 5 with market estimates so the UI always renders 5 cards
    if (suppliers.length > 0) {
      let pad = suppliers.length;
      while (suppliers.length < MAX_SUPPLIERS) {
        const base = suppliers[0].price;
        suppliers.push({
          name:       `SA Supplier ${pad + 1}`,
          url:        `https://www.google.co.za/search?q=${encodeURIComponent(query + ' supplier price South Africa')}`,
          price:      Math.round(base * (1 + pad * 0.045) * 100) / 100,
          available:  true,
          _estimated: true,
        });
        pad++;
      }
    }

    return respond(200, responseHeaders, {
      suppliers,
      query,
      sources: candidateUrls.length,
    });

  } catch (err) {
    console.error('[search-prices] Fatal error:', err.message);
    return respond(502, responseHeaders, {
      error: 'Web scraping intelligence error',
      detail: err.message,
    });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
//  STAGE 1 — SERPER GOOGLE SEARCH
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Calls the Serper API with a ZA-scoped Google search and returns a list of
 * deduped product-page URLs from South African suppliers.
 */
async function serperSearch(query, apiKey) {
  const body = {
    q:   `${query} price buy`,
    gl:  'za',          // geolocation → South Africa
    hl:  'en',
    num: MAX_CANDIDATES + 3, // request a few extra to allow for filtering
  };

  const res = await fetch(SERPER_URL, {
    method:  'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Serper API returned ${res.status}: ${detail.substring(0, 200)}`);
  }

  const data = await res.json();

  // Pull organic result URLs + shopping result URLs (if any)
  const organic  = (data.organic  || []).map(r => r.link);
  const shopping = (data.shopping || []).map(r => r.link).filter(Boolean);

  const allUrls = [...organic, ...shopping];

  // Deduplicate and filter to actual product pages
  const seen = new Set();
  return allUrls
    .filter(url => {
      if (!url || seen.has(url)) return false;
      if (/\.(pdf|docx?|xlsx?|pptx?|zip)$/i.test(url)) return false;
      // Exclude search engine SERPs, blog/news/forum pages — keep product+category combos
      if (/\/(blog|news|forums?)\b/i.test(url)) return false;
      // Exclude bare /search or /results endpoints (SERPs), but keep product pages
      if (/\/(search|results)\/?(\?|#|$)/i.test(url)) return false;
      seen.add(url);
      return true;
    })
    .slice(0, MAX_CANDIDATES);
}

// ─────────────────────────────────────────────────────────────────────────────
//  STAGE 2 — SCRAPE (DIRECT → FLARESOLVERR FALLBACK)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Attempts a direct browser-UA HTTP fetch first (fast path).
 * If the response is a Cloudflare challenge page, retries via FlareSolverr.
 * Returns the extracted { price, title, available } object or null.
 */
async function scrapeAndExtract(url, flareHost) {
  // Fast path: direct fetch
  let html = await directFetch(url);

  // If blocked by Cloudflare, route through FlareSolverr
  if ((!html || isCloudflareChallenge(html)) && flareHost) {
    console.log(`[FlareSolverr] Bypassing Cloudflare for: ${url}`);
    html = await flaresolverrFetch(url, flareHost);
  }

  if (!html) return null;
  return extractFromHTML(html, url);
}

/**
 * Direct HTTP fetch with a browser-like User-Agent and strict timeout.
 * Returns HTML string or null on error/timeout.
 */
async function directFetch(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DIRECT_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':      BROWSER_UA,
        'Accept':          'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-ZA,en-GB;q=0.9,en;q=0.8',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control':   'no-cache',
        'Pragma':          'no-cache',
        'Sec-Fetch-Mode':  'navigate',
        'Sec-Fetch-Site':  'none',
        'Upgrade-Insecure-Requests': '1',
      },
      redirect: 'follow',
      signal:   controller.signal,
    });

    clearTimeout(timer);

    // 403/429/503 = hard block — no point reading body
    if ([403, 429, 503].includes(res.status)) return null;
    if (!res.ok) return null;

    // Respect content-type: only process HTML
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('html')) return null;

    return await res.text();

  } catch {
    clearTimeout(timer);
    return null;
  }
}

/**
 * Sends the URL to a running FlareSolverr instance for headless-Chrome rendering.
 * Returns the rendered HTML string or null.
 *
 * FlareSolverr on Render free tier has ~10 s cold-start on first request.
 * Subsequent requests within the same keep-alive window are fast (~2-4 s).
 *
 * Setup (Docker):
 *   docker run -d --name=flaresolverr -p 8191:8191 ghcr.io/flaresolverr/flaresolverr:latest
 *
 * On Render: deploy ghcr.io/flaresolverr/flaresolverr as a Web Service,
 * set FLARESOLVERR_URL to your Render service URL (e.g. https://flaresolverr-xyz.onrender.com)
 */
async function flaresolverrFetch(url, flareHost) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FLARE_TIMEOUT_MS);

  try {
    // FlareSolverr v1 API endpoint
    const endpoint = `${flareHost}/v1`;
    console.log(`[FlareSolverr] POST ${endpoint} for: ${url}`);

    const res = await fetch(endpoint, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        cmd:        'request.get',
        url,
        maxTimeout: FLARE_TIMEOUT_MS - 3000, // leave 3 s for network overhead
      }),
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!res.ok) {
      console.warn(`[FlareSolverr] HTTP ${res.status} for: ${url}`);
      return null;
    }

    const data = await res.json();
    if (data.status !== 'ok') {
      console.warn(`[FlareSolverr] status=${data.status} message=${data.message || ''} for: ${url}`);
      return null;
    }

    return data.solution?.response || null;

  } catch (err) {
    clearTimeout(timer);
    const reason = err.name === 'AbortError' ? 'TIMEOUT' : err.message;
    console.warn(`[FlareSolverr] Failed (${reason}) for: ${url}`);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  STAGE 3 — HTML PRICE EXTRACTOR (4-strategy cascade)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Attempts to extract { price, title, available } from raw HTML using four
 * progressively less reliable strategies.
 * Returns null if no valid price found.
 */
function extractFromHTML(html, url) {
  let price     = null;
  let title     = null;
  let available = true;

  // ── Strategy 1: JSON-LD schema.org Product/Offer ─────────────────────────
  // Most modern e-commerce sites (WooCommerce, Shopify, Magento 2, custom) emit
  // structured data that is authoritative and unambiguous.
  const ldMatches = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];

  for (const [, inner] of ldMatches) {
    try {
      const obj = JSON.parse(inner.trim());
      // Handle both top-level schemas and @graph arrays
      const nodes = Array.isArray(obj) ? obj : (obj['@graph'] ? obj['@graph'] : [obj]);

      for (const node of nodes) {
        const type = String(node['@type'] || '');
        if (!/product/i.test(type)) continue;

        if (node.name) title = String(node.name).trim().substring(0, 120);

        const offerRaw = node.offers || node.Offers;
        if (!offerRaw) continue;
        const offer = Array.isArray(offerRaw) ? offerRaw[0] : offerRaw;
        if (!offer?.price) continue;

        const p = parseFloat(String(offer.price).replace(/[^\d.]/g, ''));
        if (p > 0 && p < 5_000_000) {
          price = p;
          // Availability from schema
          if (offer.availability) {
            available = !/OutOfStock|Discontinued|PreOrder/i.test(offer.availability);
          }
          break;
        }
      }
      if (price) break;
    } catch { /* malformed JSON — continue */ }
  }

  // ── Strategy 2: HTML meta / itemprop / data attributes ───────────────────
  // Covers older WooCommerce, OpenCart, Magento 1, and many SA-built stores.
  if (!price) {
    const pricePatterns = [
      /property=["']product:price:amount["'][^>]*content=["']([^"']+)["']/i,  // Open Graph
      /itemprop=["']price["'][^>]*content=["']([^"']+)["']/i,                 // Microdata
      /data-product-price=["']([^"']+)["']/i,                                 // Shopify
      /data-price=["']([^"']+)["']/i,                                         // Generic
      /data-final-price=["']([^"']+)["']/i,                                   // Magento
      /class=["'][^"']*price[^"']*["'][^>]*>R?\s*(\d[\d\s,]*(?:\.\d{1,2})?)/i, // Visible price element
    ];

    for (const pat of pricePatterns) {
      const m = html.match(pat);
      if (!m) continue;

      let p = parseFloat(m[1].replace(/[^\d.]/g, ''));

      // Shopify stores prices as integers in cents (e.g. 89900 = R899.00)
      if (Number.isInteger(p) && p > 10_000 && !m[1].includes('.')) p /= 100;

      if (p > 0 && p < 5_000_000) { price = p; break; }
    }
  }

  // ── Strategy 3: Embedded JSON blobs (Shopify JS, Woo cart fragments, etc.) ─
  // Many single-page commerce sites embed product data as inline JSON.
  if (!price) {
    const jsonBlobs = [
      /"price"\s*:\s*(\d+(?:\.\d{1,2})?)/,             // standard JSON string
      /"amount"\s*:\s*"(\d+(?:\.\d{1,2})?)"/,           // Shopify amount string
      /ShopifyAnalytics\.meta\.price\s*=\s*(\d+)/,      // Shopify analytics
      /window\.__INITIAL_STATE__.*?"price"\s*:\s*(\d+)/s, // Vue/Nuxt SSR
      /"regularPrice"\s*:\s*(\d+(?:\.\d{1,2})?)/,       // WooCommerce
      /"salePrice"\s*:\s*(\d+(?:\.\d{1,2})?)/,
    ];

    for (const pat of jsonBlobs) {
      const m = html.match(pat);
      if (!m) continue;

      let p = parseFloat(m[1]);
      // Shopify cents conversion
      if (Number.isInteger(p) && p > 10_000) p /= 100;

      if (p > 0 && p < 5_000_000) { price = p; break; }
    }
  }

  // ── Strategy 4: ZAR regex on raw HTML text ────────────────────────────────
  // Last-resort scan for any "R 1,234.56" patterns in the page body.
  // Uses percentile filtering to avoid picking up irrelevant amounts
  // (shipping fees, loyalty points, unrelated product prices in footers, etc.)
  if (!price) {
    const zarRx = /\bR\s*(\d[\d\s,]*(?:\.\d{1,2})?)/g;
    const candidates = [];
    let m;

    while ((m = zarRx.exec(html)) !== null) {
      const val = parseFloat(m[1].replace(/[\s,]/g, ''));
      // Plausible range: R5 (small part) to R500,000 (large equipment)
      if (val >= 5 && val <= 500_000) candidates.push(val);
    }

    if (candidates.length) {
      candidates.sort((a, b) => a - b);
      // 30th-percentile: avoids minimum-order surcharges and unrelated items
      // that appear lower in the page, whilst excluding header promo prices
      price = candidates[Math.floor(candidates.length * 0.30)];
    }
  }

  // ── Title extraction ──────────────────────────────────────────────────────
  if (!title) {
    const titlePatterns = [
      /property=["']og:title["'][^>]*content=["']([^"']{5,150})["']/i,
      /itemprop=["']name["'][^>]*content=["']([^"']{5,150})["']/i,
      /<h1[^>]*>([^<]{5,150})<\/h1>/i,
      /<title>([^<]{5,100})<\/title>/i,
    ];
    for (const pat of titlePatterns) {
      const m = html.match(pat);
      if (m) { title = m[1].trim().replace(/\s+/g, ' '); break; }
    }
  }

  // ── Availability heuristics ───────────────────────────────────────────────
  if (/out[\s-]of[\s-]stock|unavailable|sold[\s-]out|no[\s-]longer[\s-]available|discontinued/i.test(html)) {
    available = false;
  }

  if (!price) return null;

  return {
    price:     Math.round(price * 100) / 100,
    title:     title || null,
    available,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  HELPERS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Detects Cloudflare interstitial / challenge pages so we know when to
 * escalate to FlareSolverr instead of returning the blocked HTML.
 */
function isCloudflareChallenge(html) {
  return (
    /\bcf-ray\b/i.test(html) ||
    /just a moment\.\.\./i.test(html) ||
    /__cf_bm|cf_clearance/i.test(html) ||
    /challenge-platform/i.test(html) ||
    /<title>[^<]*cloudflare[^<]*<\/title>/i.test(html) ||
    /Checking if the site connection is secure/i.test(html)
  );
}

/**
 * Resolves a URL to a human-readable retailer display name.
 * Falls back to a title-cased version of the domain name.
 */
function resolveRetailerName(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    for (const [domain, name] of Object.entries(RETAILER_MAP)) {
      if (host === domain || host.endsWith('.' + domain)) return name;
    }
    // Pretty-print unknown domain: "rebel-electrical.co.za" → "Rebel Electrical"
    return host
      .split('.')[0]
      .split(/[-_]/)
      .map(w => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  } catch {
    return 'SA Supplier';
  }
}

/**
 * Convenience wrapper for consistent JSON response shape.
 */
function respond(statusCode, headers, body) {
  return { statusCode, headers, body: JSON.stringify(body) };
}
