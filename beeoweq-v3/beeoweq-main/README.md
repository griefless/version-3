# Morambol Supplies — BOQ Price Intelligence System (v2)

A professional tender pricing system for Morambol Supplies.
Upload any South African client BOQ → independent live web scraping loop → full competitive report.

> **v2:** PricesAPI replaced with a self-contained scraping pipeline:
> Serper API (Google ZA) + FlareSolverr (Cloudflare bypass) + 4-strategy HTML price extractor.
> No third-party pricing DB dependency — prices come straight from SA supplier source HTML.

---

## Architecture

```
BOQ Upload (xlsx/xls/csv)
        |
  BOQ Parser (XLSX.js)
        |  per line item
  +-------------------------------------------------------------+
  |  Netlify Function: search-prices.js                        |
  |                                                             |
  |  Stage 1 - SEARCH                                           |
  |    Serper API  ->  Google ZA search  ->  8 SA URLs          |
  |                                                             |
  |  Stage 2 - BYPASS (per URL, parallel x5)                   |
  |    Direct fetch (browser UA)  --> HTML                      |
  |    Cloudflare detected?  -->  FlareSolverr  -->  HTML       |
  |                                                             |
  |  Stage 3 - EXTRACT (per HTML)                               |
  |    1. JSON-LD schema.org Product/Offer  (best)              |
  |    2. meta itemprop / data-price attrs                      |
  |    3. Embedded JSON blobs (Shopify/Woo/Magento)             |
  |    4. ZAR regex on body text            (fallback)          |
  |                                                             |
  |  -> Rank by price -> top 5 SA suppliers returned            |
  +-------------------------------------------------------------+
        |
  Report: BOQ Overview . Supplier Prices . Best-Price Quote . SA Compliance
```

---

## Project structure

```
morambol-boq/
+-- netlify.toml                  <- Netlify config
+-- package.json
+-- public/
|   +-- index.html                <- Full front-end (single-file SPA)
+-- netlify/
    +-- functions/
        +-- search-prices.js      <- Serverless scraping function (v2)
```

---

## Step 1 — Get your Serper API key (free, required)

1. Go to https://serper.dev and create a free account
2. Copy your API key — you get 2,500 free Google searches/month
3. Each BOQ line item uses 1 search call

---

## Step 2 — Deploy FlareSolverr on Render (free, recommended)

FlareSolverr is a headless-Chrome proxy that bypasses Cloudflare protection on SA
retailer pages. Without it the system still works but skips protected pages.

### Deploy on Render (free tier)

1. Go to https://render.com and sign up / log in
2. Click **New** -> **Web Service**
3. Choose **Deploy an existing image from a registry**
4. Image URL: `ghcr.io/flaresolverr/flaresolverr:latest`
5. Settings:
   - **Name:** `flaresolverr` (or any name)
   - **Region:** Frankfurt (closest to SA with free tier)
   - **Instance type:** Free
   - **Port:** `8191`
6. Under **Environment** add:
   - `LOG_LEVEL` = `info`
7. Click **Deploy Web Service**
8. Wait for it to go live — copy the URL, e.g.:
   `https://flaresolverr-xxxx.onrender.com`

> **Important:** Render free tier services sleep after 15 minutes of inactivity.
> The first FlareSolverr call after sleep has a ~10 s cold-start delay.
> This is within the 16 s budget set in search-prices.js.
> If you need no cold starts, upgrade to Render Starter ($7/mo) or use a VPS.

---

## Step 3 — Deploy to Netlify

### Option A — GitHub + Netlify (recommended)

1. Push this folder to a GitHub repo
2. Go to https://app.netlify.com -> "Add new site" -> "Import from Git"
3. Connect your repo
4. Build settings (auto-detected from netlify.toml):
   - Publish directory: `public`
   - Functions directory: `netlify/functions`
   - Build command: *(leave blank)*
5. Click **Deploy site**

### Option B — Netlify Drop (fastest, no GitHub needed)

1. Go to https://app.netlify.com/drop
2. Drag the entire `morambol-boq/` folder onto the page
3. Netlify auto-detects netlify.toml and deploys

### Option C — Netlify CLI

```bash
npm install -g netlify-cli
netlify login
cd morambol-boq
netlify deploy --prod
```

---

## Step 4 — Set environment variables in Netlify

After deploying go to:
**Netlify Dashboard -> Your site -> Site configuration -> Environment variables**

Add these two variables:

| Key | Value | Required |
|-----|-------|----------|
| `SERPER_API_KEY` | Your key from serper.dev | YES |
| `FLARESOLVERR_URL` | Your Render URL, e.g. `https://flaresolverr-xxxx.onrender.com` | Recommended |

After adding variables: **Deploys -> Trigger deploy -> Deploy site** to apply them.

---

## Local development

```bash
# Install Netlify CLI
npm install

# Set env vars
echo "SERPER_API_KEY=your_key_here" >> .env
echo "FLARESOLVERR_URL=https://flaresolverr-xxxx.onrender.com" >> .env

# Start local dev server (simulates functions + env vars)
npm run dev
# Open http://localhost:8888
```

---

## Timeout budget (how it all fits)

```
Netlify function hard limit:       26 s
  Direct fetch timeout:             6 s  (fast path)
  FlareSolverr timeout:            16 s  (headless Chrome)
  Overhead / JSON parse:            4 s
                                  ----
  Total max wall-clock:            26 s  (safe)

Browser fetch timeout:             30 s  (4 s margin over function)
```

5 URLs are scraped in parallel so wall-clock time equals the slowest single
scrape, not the sum. On most BOQ items without Cloudflare pages you will see
results in 3-8 s per item.

---

## Render FlareSolverr — Cloudflare bypass for SA sites

Sites that commonly require FlareSolverr bypass:
- Certain Takealot sub-pages
- Builders Warehouse product pages
- Some electrical wholesaler sites

Sites that work with direct fetch (no FlareSolverr needed):
- Voltex, Bidvest Electrical, Mantech, RS Components SA
- Most small SA electrical supplier sites

---

## HTML price extraction strategies

| # | Strategy | Covers |
|---|----------|--------|
| 1 | JSON-LD schema.org Product/Offer | WooCommerce, Magento 2, Shopify, most modern SA sites |
| 2 | HTML meta / itemprop / data-price | Magento 1, OpenCart, older custom SA stores |
| 3 | Embedded JSON blobs | Shopify (cents), WooCommerce cart fragments, Vue/Nuxt SSR |
| 4 | ZAR regex `R 1,234.56` | Any SA page with visible prices (last resort, 30th-percentile filtered) |

---

## SA compliance covered

- CIDB Act 38 of 2000 — contractor grading
- OHS Act 85/1993 — Construction Regulations 2014
- Electrical Installation Regulations 2009 — CoC requirements
- SANS 1507 / SANS 60227 — cable standards
- SANS 1808 — HDPE ducting
- SANS 60947-2 / SANS 61008 — switchgear
- SANS 10142-1 — wiring code / earthing
- SANS 10100-1 — structural concrete
- VAT Act 89/1991 — 15% VAT
- BBBEE Act 53/2003 — supplier compliance
- Companies Act 71/2008 — CIPC + CSD registration

---

## Customisation

| What | Where |
|------|-------|
| Add/rename SA retailers | `RETAILER_MAP` in `netlify/functions/search-prices.js` |
| Tune Serper search query | `buildSearchQuery()` in `public/index.html` |
| Change VAT rate | `meta.vat = 0.15` in `public/index.html` |
| Change country | `gl: 'za'` in `serperSearch()` in `search-prices.js` |
| Adjust scraping concurrency | `SCRAPE_CONCURRENCY` in `search-prices.js` |
| Price extraction tuning | `extractFromHTML()` in `search-prices.js` |
| Company branding | `.topbar` section in `public/index.html` |
| FlareSolverr timeout | `FLARE_TIMEOUT_MS` in `search-prices.js` |
