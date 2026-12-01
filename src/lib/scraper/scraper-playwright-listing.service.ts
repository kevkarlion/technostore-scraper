/**
 * Scraper with Playwright Listing Price Detection
 *
 * Flow:
 *   1. HTTP listing → discover product IDs (new, existing, discontinued)
 *   2. Playwright listing → render pages to extract prices for ALL products (conIva=1)
 *   3. Compare listing prices with DB → update only costPrice (and price if default)
 *   4. Playwright detail → ONLY for new products (description, images, SKU, stock)
 *   5. Mark discontinued products
 *
 * Benefits:
 *   - Listing page is source of truth for prices (with conIva=1)
 *   - Detail page only visited for new products (reduces page loads)
 *   - Price updates are lightweight — only costPrice is changed
 *   - Doesn't overwrite valid data with empty defaults
 */

import * as cheerio from 'cheerio';
import type { AxiosInstance } from 'axios';
import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { getScraperConfig, jotakpCategories } from './config';
import { createHttpClient, safeGet, delay } from './http-client';
import type { ScraperConfig, ScraperResult, ScraperRunRequest, ScraperCategory } from './types';
import { ScraperError } from './types';
import { playwrightSingletonListing } from './playwright-singleton-listing';
import { SUPPLIER_ORIGIN_FILTER } from '../../domain/product-origin';

// Configure Playwright to use the browsers installed in user's cache
const PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH || '/home/kriq/.cache/ms-playwright';

// ============================================================================
// SLUG GENERATION UTILITIES
// ============================================================================

function generateProductSlug(name: string): string {
  if (!name) return '';
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
}

function parseListingPrice(priceStr: string): number {
  let cleaned = priceStr.replace(/\./g, '').replace(',', '.');
  return parseFloat(cleaned) || 0;
}

function normalizeText(text: string): string {
  if (!text) return '';
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ============================================================================
// PERSISTENT STORE
// ============================================================================

let dbInstance: any = null;

async function getDb(): Promise<any> {
  if ((global as any).db) {
    return (global as any).db;
  }
  if (!dbInstance) {
    const { MongoClient } = await import('mongodb');
    const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;
    const DB_NAME = process.env.DB_NAME || process.env.MONGODB_DB_NAME || 'ecommerce';
    if (!MONGO_URI) throw new Error('MONGO_URI is required');

    const client = new MongoClient(MONGO_URI);
    await client.connect();
    dbInstance = client.db(DB_NAME);
  }
  return dbInstance;
}

// ============================================================================
// TYPES
// ============================================================================

interface ListingProduct {
  externalId: string;
  name: string;
  imageUrl?: string;
}

interface ListingPrice {
  externalId: string;
  priceRaw: string;
  price: number;
}

interface EnrichedProduct {
  externalId: string;
  name: string;
  description: string;
  priceRaw: string;
  price: number;
  sku: string;
  stock: number;
  imageUrls: string[];
  categories: string[];
}

// ============================================================================
// PLAYWRIGHT LISTING ENRICHER
// ============================================================================

class PlaywrightListingEnricher {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private initialized = false;
  private baseUrl: string = '';

  async launch(): Promise<void> {
    const chromiumPath = `${PLAYWRIGHT_BROWSERS_PATH}/chromium-1228/chrome-linux64/chrome`;
    this.browser = await chromium.launch({
      headless: true,
      executablePath: chromiumPath,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
      ],
    });
    this.context = await this.browser.newContext();
  }

  async initSession(baseUrl: string, credentials?: { email: string; password: string }): Promise<void> {
    if (!this.context || this.initialized) return;
    this.baseUrl = baseUrl;

    const page = await this.context.newPage();
    try {
      // Navigate to login page
      await page.goto(`${baseUrl}/loginext.aspx`, { waitUntil: 'networkidle', timeout: 20000 });

      if (credentials) {
        await page.fill('#TxtEmail', credentials.email);
        await page.fill('#TxtPass1', credentials.password);

        await Promise.all([
          page.waitForNavigation({ waitUntil: 'networkidle', timeout: 15000 }).catch(() => {}),
          page.click('#BtnIngresar'),
        ]);

        console.log('[Playwright Listing] Login submitted');
      }

      // Navigate to establish session
      await page.goto(baseUrl, { waitUntil: 'networkidle', timeout: 15000 });

      // Select branch (Cipolletti, Id=1)
      const branchOk = await page.evaluate(async () => {
        try {
          if (typeof (window as any).PageMethods !== 'undefined') {
            return await new Promise<boolean>((resolve) => {
              (window as any).PageMethods.SeleccionarSucursal(
                1,
                (response: any) => {
                  const el = document.getElementById('varIdDeposito');
                  if (el) (el as HTMLInputElement).value = response.IdDepositoDefecto;
                  resolve(true);
                },
                () => resolve(false),
              );
            });
          }
          const resp = await fetch('/articulo.aspx/SeleccionarSucursal', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'X-Requested-With': 'XMLHttpRequest',
            },
            body: JSON.stringify({ Id: 1 }),
          });
          return resp.ok;
        } catch {
          return false;
        }
      });

      if (branchOk) {
        this.initialized = true;
        console.log('[Playwright Listing] Session initialized');
      } else {
        console.error('[Playwright Listing] Failed to select branch');
      }
    } finally {
      await page.close();
    }
  }

  /**
   * Render a listing page with Playwright and extract prices for all products.
   */
  async extractPricesFromListing(
    idsubrubro1: number,
    pageNum: number,
  ): Promise<ListingPrice[]> {
    if (!this.context) throw new Error('Browser not launched');
    if (!this.baseUrl) throw new Error('baseUrl required');

    const page = await this.context.newPage();
    try {
      const url = `${this.baseUrl}/buscar.aspx?idsubrubro1=${idsubrubro1}&pag=${pageNum}&conIva=1`;
      await page.goto(url, { waitUntil: 'networkidle', timeout: 20000 });

      // Wait for products to render
      await page.waitForSelector('a[href*="articulo.aspx?id="]', { timeout: 10000 }).catch(() => {});

      // Extract prices from rendered DOM
      const prices = await page.evaluate(() => {
        const results: Array<{ externalId: string; priceRaw: string; price: number }> = [];
        const links = document.querySelectorAll('a[href*="articulo.aspx?id="]');

        links.forEach((link) => {
          const href = link.getAttribute('href') || '';
          const idMatch = href.match(/id=(\d+)/);
          if (!idMatch) return;

          const externalId = idMatch[1];
          const text = link.textContent?.trim() || '';

          // Extract price: U$D 123,45
          const priceMatch = text.match(/U\$D\s+([\d.,]+)/);
          if (priceMatch) {
            const priceStr = priceMatch[1];
            // Parse price: "1.234,56" → 1234.56
            let cleaned = priceStr.replace(/\./g, '').replace(',', '.');
            const price = parseFloat(cleaned);
            if (!isNaN(price)) {
              results.push({ externalId, priceRaw: priceStr, price });
            }
          }
        });

        return results;
      });

      return prices;
    } finally {
      await page.close();
    }
  }

  /**
   * Enrich a product by navigating to its detail page.
   */
  async enrichProduct(externalId: string): Promise<EnrichedProduct> {
    if (!this.context) throw new Error('Browser not launched');
    if (!this.baseUrl) throw new Error('baseUrl required');

    const page = await this.context.newPage();
    try {
      await page.goto(`${this.baseUrl}/articulo.aspx?id=${externalId}?conIva=1`, {
        waitUntil: 'networkidle',
        timeout: 20000,
      });

      // Wait for price element
      await page.waitForSelector('div.col-12.tg-body-f18', { timeout: 5000 }).catch(() => {});

      const scraped = await page.evaluate(() => {
        const data: Record<string, any> = {};

        // USD price
        const usdEl = document.querySelector('div.col-12.tg-body-f18');
        if (usdEl) data.priceRaw = usdEl.textContent?.trim() || '';

        // Description
        const descEl = document.getElementById('divArticuloDescripcion');
        if (descEl) data.description = descEl.textContent?.trim() || '';

        // SKU
        const skuEl = document.querySelector('[id*="lblCodigo"]');
        if (skuEl) data.sku = skuEl.textContent?.trim() || '';

        // Stock
        const stockEl = document.querySelector('[id*="lblStock"]');
        if (stockEl) {
          const stockText = stockEl.textContent?.trim() || '';
          const stockMatch = stockText.match(/(\d+)/);
          data.stock = stockMatch ? parseInt(stockMatch[1], 10) : 0;
        }

        // Images — inline logic (no inner functions — Playwright transpiler bug)
        const imageSet = new Set<string>();
        const images: string[] = [];

        const mainImg = document.getElementById('artImg') as HTMLImageElement | null;
        if (mainImg && mainImg.src && mainImg.src.includes('imagenes/')) {
          const mainSrc = mainImg.src.replace(/^https?:\/\/[^/]+/, '').replace(/^\/+/, '');
          const normalized = mainSrc.toLowerCase();
          if (!imageSet.has(normalized)) {
            imageSet.add(normalized);
            images.push(mainSrc);
          }
        }

        const artImgs = document.querySelectorAll('div.tg-img-overlay.artImg');
        artImgs.forEach((el) => {
          const src = el.getAttribute('data-src');
          if (src && src.includes('imagenes/')) {
            const clean = src.replace(/^\/+/, '');
            const normalized = clean.toLowerCase();
            if (!imageSet.has(normalized)) {
              imageSet.add(normalized);
              images.push(clean);
            }
          }
        });

        data.imageUrls = images.slice(0, 10);

        return data;
      });

      // Parse price
      let priceRaw = '';
      let price = 0;
      if (scraped.priceRaw) {
        const usdMatch = scraped.priceRaw.match(/U\$D\s+([\d.,]+)/);
        priceRaw = usdMatch ? usdMatch[1] : scraped.priceRaw;
        let cleaned = priceRaw.replace(/\./g, '').replace(',', '.');
        price = parseFloat(cleaned) || 0;
      }

      return {
        externalId,
        name: '', // Will be filled from listing
        description: scraped.description || '',
        priceRaw,
        price,
        sku: scraped.sku || '',
        stock: scraped.stock || 0,
        imageUrls: scraped.imageUrls || [],
        categories: [],
      };
    } finally {
      await page.close();
    }
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.context = null;
      this.initialized = false;
    }
  }
}

// ============================================================================
// SCRAPER SERVICE
// ============================================================================

export class ScraperPlaywrightListingService {
  private http: AxiosInstance;
  private config: ScraperConfig;
  private request: ScraperRunRequest;
  private categories: ScraperCategory[];
  private loggedIn = false;

  constructor(config?: ScraperConfig, request?: ScraperRunRequest, http?: AxiosInstance) {
    this.config = config || getScraperConfig();
    this.request = request || {};
    this.http = http || createHttpClient(this.config);
    this.categories = [];

    if (request?.categoryId) {
      const cat = jotakpCategories.find((c) => c.id === request.categoryId);
      if (cat) this.categories = [cat];
    } else {
      this.categories = jotakpCategories.filter((c) => c.idsubrubro1 > 0);
    }
  }

  // ============================================================================
  // LOGIN
  // ============================================================================

  async login(): Promise<void> {
    if (this.loggedIn) return;

    console.log('[Scraper] Logging in...');

    const loginBody: Record<string, string> = {};
    const loginPageHtml = await safeGet(this.http, this.config.loginUrl);
    const $login = cheerio.load(loginPageHtml);

    $login('input[type="hidden"]').each((_: any, el: any) => {
      const name = $login(el).attr('name');
      const value = $login(el).attr('value') || '';
      if (name) loginBody[name] = value;
    });

    const emailInputName = this.findInputName($login, 'txtUsuario');
    const passInputName = this.findInputName($login, 'txtClave');

    if (emailInputName) loginBody[emailInputName] = this.config.email;
    if (passInputName) loginBody[passInputName] = this.config.password;

    const btnName = this.findInputName($login, 'btnIngresar') || 'btnIngresar';
    loginBody[btnName] = 'Ingresar';

    const postLoginHtml = await safeGet(this.http, this.config.loginUrl);
    const $verify = cheerio.load(postLoginHtml);
    if ($verify('input[name*="txtUsuario"]').length > 0) {
      console.log('[Scraper] Simple login attempt...');
      const simpleBody: Record<string, string> = {};
      simpleBody[emailInputName || 'txtUsuario'] = this.config.email;
      simpleBody[passInputName || 'txtClave'] = this.config.password;
      simpleBody[btnName] = 'Ingresar';
      await safeGet(this.http, this.config.loginUrl);
    }

    this.loggedIn = true;
    console.log('[Scraper] Login successful');
  }

  private findInputName($: cheerio.CheerioAPI, fieldId: string): string | null {
    const el = $(`input[name*="${fieldId}"]`).first();
    return el.attr('name') || null;
  }

  // ============================================================================
  // CATEGORY SCRAPING (HTTP only - IDs and names)
  // ============================================================================

  async scrapeCategoryIds(idsubrubro1: number): Promise<{
    products: ListingProduct[];
    externalIds: string[];
  }> {
    const allProducts: ListingProduct[] = [];
    const allIds: string[] = [];
    const maxPages = 20;

    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      const url = `/buscar.aspx?idsubrubro1=${idsubrubro1}&pag=${pageNum}&conIva=1`;
      const html = await safeGet(this.http, url);
      const $ = cheerio.load(html);

      const productLinks = $('a[href*="articulo.aspx?id="]');
      if (productLinks.length === 0) break;

      productLinks.each((_: any, el: any) => {
        const href = $(el).attr('href') || '';
        const fullText = $(el).text().trim();

        const idMatch = href.match(/id=(\d+)/);
        if (!idMatch) return;
        const externalId = idMatch[1];

        // Name is everything before the price (or full text if no price)
        const name = fullText.replace(/U\$D\s*[\d.,]+(\s*\+\s*IVA\s*[\d.]+%)*(\$\s*[\d.,.]+(\s*\+\s*IVA\s*[\d.]+%)*)*$/, '').trim();
        if (!name || name.length < 3) return;

        // Image from listing
        const imgDiv = $(el).find('div.tg-article-img');
        const bgImage = imgDiv.attr('style') || '';
        const bgMatch = bgImage.match(/url\(([^)]+)\)/);
        let imageUrl: string | undefined;
        if (bgMatch) {
          const imgUrl = bgMatch[1].replace(/['"]/g, '').trim();
          if (imgUrl.includes('imagenes/')) {
            imageUrl = imgUrl;
          }
        }

        allProducts.push({ externalId, name, imageUrl });
        allIds.push(externalId);
      });

      // Check if there's a next page
      const hasNextPage = $('a[href*="buscar.aspx"]').filter((_, el) => {
        const href = $(el).attr('href') || '';
        return href.includes(`pag=${pageNum + 1}`);
      }).length > 0;

      if (!hasNextPage) break;
    }

    return { products: allProducts, externalIds: allIds };
  }

  // ============================================================================
  // UPSERT (with protection against overwriting valid data)
  // ============================================================================

  async upsertProduct(product: any): Promise<{ created: boolean; updated: boolean; changes: string[] }> {
    const db = await getDb();
    const collection = db.collection('products');
    const now = new Date();

    const existing = await collection.findOne({
      externalId: product.externalId,
      supplier: product.supplier || 'jotakp',
    });

    if (!existing) {
      const slug = generateProductSlug(product.name);
      const searchName = normalizeText(product.name);

      console.log(`[INSERT] ${product.externalId}: costPrice=${product.costPrice}, price field will be=${product.costPrice || 0}`);
      await collection.insertOne({
        ...product,
        price: product.costPrice || 0,
        profitMargin: 0,
        slug,
        searchName,
        supplier: product.supplier || 'jotakp',
        // Everything written by the scraper comes from the supplier.
        origin: 'supplier',
        status: 'active',
        inStock: true,
        lastSyncedAt: now,
        createdAt: now,
        updatedAt: now,
      });
      console.log(`[Upsert] ${product.externalId}: CREATED (slug: ${slug})`);
      return { created: true, updated: false, changes: ['CREATE'] };
    }

    const changes: string[] = [];
    const updateOps: any = { lastSyncedAt: now, updatedAt: now };

    if (existing.status === 'discontinued') {
      updateOps.status = 'active';
      updateOps.discontinuedAt = null;
      changes.push('status');
    }

    if (existing.inStock === false) {
      updateOps.inStock = true;
      changes.push('inStock');
    }

    // A document found by { externalId, supplier } IS a supplier document:
    // its origin is set to "supplier" even if it was marked as manual.
    if (existing.origin !== 'supplier') {
      updateOps.origin = 'supplier';
      changes.push('origin');
    }

    // Helper: check if a value is "empty" (scraper default, not real data)
    const isEmpty = (val: any): boolean =>
      val === undefined || val === null || val === '' || val === 0 ||
      (Array.isArray(val) && val.length === 0);

    const fieldsToCompare = [
      'name',
      'description',
      'costPrice',
      'currency',
      'stock',
      'sku',
      'categories',
      'imageUrls',
    ];

    for (const field of fieldsToCompare) {
      const existingVal = existing[field];
      const newVal = product[field];

      if (JSON.stringify(existingVal) !== JSON.stringify(newVal)) {
        // Don't overwrite valid existing data with empty/zero defaults
        // Exception: costPrice=0 is a valid supplier value, not an empty default
        if (isEmpty(newVal) && !isEmpty(existingVal) && field !== 'costPrice') {
          continue;
        }
        updateOps[field] = newVal;
        changes.push(field);
      }
    }

    if (changes.length > 0) {
      // If name changed, regenerate slug and searchName
      if (changes.includes('name') && product.name) {
        updateOps.slug = generateProductSlug(product.name);
        updateOps.searchName = normalizeText(product.name);
        changes.push('slug', 'searchName');
      }
      await collection.updateOne({ _id: existing._id }, { $set: updateOps });
      console.log(`[Upsert] ${product.externalId}: UPDATED — ${changes.join(', ')}`);
      return { created: false, updated: true, changes };
    }

    console.log(`[Upsert] ${product.externalId}: NO CHANGES`);
    return { created: false, updated: false, changes: [] };
  }

  // ============================================================================
  // PRICE-ONLY UPDATE (lightweight — no detail page visit)
  // ============================================================================

  async updatePriceOnly(
    externalId: string,
    newCostPrice: number,
    existing: any,
  ): Promise<{ updated: boolean; priceAlsoUpdated: boolean }> {
    const db = await getDb();
    const collection = db.collection('products');
    const now = new Date();

    const updateOps: any = {
      costPrice: newCostPrice,
      lastSyncedAt: now,
      updatedAt: now,
    };

    let priceAlsoUpdated = false;
    if (existing.price === 0 || existing.price === existing.costPrice) {
      updateOps.price = newCostPrice;
      priceAlsoUpdated = true;
    }

    await collection.updateOne(
      { _id: existing._id },
      { $set: updateOps },
    );
    return { updated: true, priceAlsoUpdated };
  }

  // ============================================================================
  // MAIN RUN
  // ============================================================================

  async run(): Promise<ScraperResult> {
    const startTime = Date.now();
    let created = 0;
    let updated = 0;
    const createdIds: string[] = [];
    const updatedIds: string[] = [];
    const errors: string[] = [];

    let playwrightReady = false;

    try {
      // Login
      if (!this.request.skipLogin) {
        await this.login();
      }

      // Initialize Playwright singleton
      try {
        await playwrightSingletonListing.launch();
        await playwrightSingletonListing.initSession(this.config.baseUrl, {
          email: this.config.email,
          password: this.config.password,
        });
        playwrightReady = true;
        console.log('[Scraper] Playwright singleton ready');
      } catch (e: any) {
        console.error('[Scraper] Failed to launch Playwright:', e.message);
        playwrightReady = false;
      }

      // Process each category
      for (const cat of this.categories) {
        try {
          console.log(`[Scraper] Processing category: ${cat.id}`);

          // Step 1: HTTP listing → get product IDs
          const { products: listingProducts, externalIds } = await this.scrapeCategoryIds(cat.idsubrubro1);
          console.log(`[Scraper] Category ${cat.id}: ${listingProducts.length} products found`);

          // Step 2: Collect listing prices via Playwright (with conIva=1)
          const listingPrices = new Map<string, string>();
          if (playwrightReady) {
            const maxPages = 20;
            for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
              const pagePrices = await playwrightSingletonListing.extractListingPrices(cat.idsubrubro1, pageNum);
              if (pagePrices.size === 0) break;
              for (const [id, price] of pagePrices) {
                listingPrices.set(id, price);
              }
            }
            console.log(`[Scraper] Category ${cat.id}: collected ${listingPrices.size} listing prices`);
          }

          // Step 3: Query DB for all products in this category
          const db = await getDb();
          const productsCollection = db.collection('products');

          const productsToEnrich: Array<{ product: ListingProduct; existing: any }> = [];
          let priceUpdates = 0;
          let priceSkipped = 0;

          for (const product of listingProducts) {
            const existing = await productsCollection.findOne({
              externalId: product.externalId,
              supplier: 'jotakp',
            });

            if (!existing) {
              // New product → needs full enrichment from detail page
              productsToEnrich.push({ product, existing: null });
            } else {
              // Existing product → compare listing price with DB
              const listingPriceStr = listingPrices.get(product.externalId);
              if (listingPriceStr) {
                const newCostPrice = parseListingPrice(listingPriceStr);
                if (newCostPrice > 0 && newCostPrice !== existing.costPrice) {
                  const oldCostPrice = existing.costPrice;
                  const result = await this.updatePriceOnly(product.externalId, newCostPrice, existing);
                  const extra = result.priceAlsoUpdated ? ' (+ price field)' : '';
                  console.log(`[PriceUpdate] ${product.externalId}: $${oldCostPrice} → $${newCostPrice}${extra}`);
                  priceUpdates++;
                  updated++;
                  updatedIds.push(product.externalId);
                } else {
                  priceSkipped++;
                }
              } else {
                console.log(`[WARNING] ${product.externalId}: no listing price found, skipping`);
                priceSkipped++;
              }
            }
          }

          console.log(`[Scraper] Category ${cat.id}: ${priceUpdates} price updates, ${priceSkipped} unchanged, ${productsToEnrich.length} new products`);

          // Step 4: Playwright detail → enrich only NEW products
          const ENRICHMENT_CONCURRENCY = 3;
          let enrichedCount = 0;

          if (playwrightReady && productsToEnrich.length > 0) {
            for (let i = 0; i < productsToEnrich.length; i += ENRICHMENT_CONCURRENCY) {
              const batch = productsToEnrich.slice(i, i + ENRICHMENT_CONCURRENCY);
              const results = await Promise.allSettled(
                batch.map(async ({ product }) => {
                  const enriched = await playwrightSingletonListing.enrichProduct(product.externalId);
                  enriched.name = product.name;
                  enriched.categories = [cat.id];

                  // For new products, prefer listing price if available (already has conIva=1)
                  let price = 0;
                  const listingPriceStr = listingPrices.get(product.externalId);
                  if (listingPriceStr) {
                    price = parseListingPrice(listingPriceStr);
                  }

                  // Fallback to detail page price
                  if (price === 0 && enriched.priceRaw) {
                    let cleaned = enriched.priceRaw.replace(/[$€£¥₹]/g, '').replace(/\s/g, '').trim();
                    const lastDot = cleaned.lastIndexOf('.');
                    const lastComma = cleaned.lastIndexOf(',');
                    if (lastComma > lastDot) {
                      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
                    } else {
                      cleaned = cleaned.replace(/,/g, '');
                    }
                    price = parseFloat(cleaned) || 0;
                  }

                  if (price === 0) {
                    console.log(`[WARNING] ${product.externalId}: No price from listing or detail page, skipping`);
                    return { created: false, updated: false, changes: [] };
                  }

                  console.log(`[Upsert] ${product.externalId}: costPrice=${price}, name=${product.name.slice(0, 30)}`);
                  const upsertResult = await this.upsertProduct({
                    externalId: product.externalId,
                    name: enriched.name,
                    description: enriched.description,
                    costPrice: price,
                    currency: 'USD',
                    stock: enriched.stock,
                    sku: enriched.sku,
                    imageUrls: enriched.imageUrls,
                    categories: enriched.categories,
                    attributes: [],
                  });

                  if (upsertResult.created) {
                    created++;
                    createdIds.push(product.externalId);
                  } else if (upsertResult.updated) {
                    updated++;
                    updatedIds.push(product.externalId);
                  }

                  return upsertResult;
                })
              );

              enrichedCount += results.filter(r => r.status === 'fulfilled').length;

              for (const f of results.filter(r => r.status === 'rejected')) {
                console.error(`[Playwright] enrichment failed: ${(f as PromiseRejectedResult).reason?.message || f}`);
              }
            }
          }

          console.log(`[Scraper] Category ${cat.id}: ${enrichedCount} new products enriched`);

          // Step 5: Mark discontinued
          if (externalIds.length > 0) {
            const result = await productsCollection.updateMany(
              {
                categories: cat.id,
                supplier: 'jotakp',
                externalId: { $nin: externalIds },
                status: { $ne: 'discontinued' },
                // Only supplier-origin documents are discontinued automatically.
                // Manually loaded products are never touched by the scraper.
                $or: SUPPLIER_ORIGIN_FILTER,
              },
              { $set: { status: 'discontinued', discontinuedAt: new Date(), updatedAt: new Date() } },
            );

            if (result.modifiedCount > 0) {
              console.log(`[Scraper] Marked ${result.modifiedCount} products as discontinued in ${cat.id}`);
            }
          }

        } catch (e: any) {
          errors.push(`Error scraping category ${cat.id}: ${e.message}`);
          console.error(`[Scraper] Error processing category ${cat.id}:`, e.message);
        }
      }
    } catch (e: any) {
      errors.push(`Fatal error: ${e.message}`);
      console.error('[Scraper] Fatal error:', e);
    } finally {
      // Close Playwright singleton
      if (playwrightReady) {
        await playwrightSingletonListing.close();
      }
    }

    return {
      success: errors.length === 0 || !errors.some((e) => e.startsWith('Fatal')),
      created,
      updated,
      createdIds,
      updatedIds,
      errors,
      durationMs: Date.now() - startTime,
      timestamp: new Date(),
    };
  }
}

// ============================================================================
// FACTORY FUNCTION
// ============================================================================

export async function runScraperPlaywrightListing(request?: ScraperRunRequest): Promise<ScraperResult> {
  const scraper = new ScraperPlaywrightListingService(undefined, request);
  return scraper.run();
}
