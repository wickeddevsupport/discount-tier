import express from "express";
import crypto from "crypto";
import fetch from "node-fetch";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "https://tier-pricing-discount-production-2f08.up.railway.app";
const CLIENT_ID = process.env.SHOPIFY_API_KEY || "ea37327071079a155fbdd95f4fc71022";
const CLIENT_SECRET = process.env.SHOPIFY_API_SECRET || "";
const SCOPES = "write_discounts,read_discounts,read_products,write_products,read_metaobjects";
const API_VERSION = "2026-01";

// In-memory token store (use a DB for production)
const tokenStore = {};

function verifyHmac(query) {
  const { hmac, ...rest } = query;
  const message = Object.keys(rest).sort().map(k => `${k}=${rest[k]}`).join("&");
  const digest = crypto.createHmac("sha256", CLIENT_SECRET).update(message).digest("hex");
  return digest === hmac;
}

function gql(shop, token, query, variables = {}) {
  return fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  }).then(r => r.json());
}

// ── OAuth ──────────────────────────────────────────────────────────────────

app.get("/", (req, res) => {
  const shop = req.query.shop;
  if (!shop) {
    return res.send(`<h2>Tier Pricing App</h2><form method="GET"><input name="shop" placeholder="your-store.myshopify.com" style="padding:8px;width:300px"><button type="submit" style="padding:8px 16px;margin-left:8px">Install</button></form>`);
  }
  const redirectUri = `${HOST}/callback`;
  const authUrl = `https://${shop}/admin/oauth/authorize?client_id=${CLIENT_ID}&scope=${SCOPES}&redirect_uri=${encodeURIComponent(redirectUri)}&state=nonce`;
  res.redirect(authUrl);
});

app.get("/callback", async (req, res) => {
  const { shop, code } = req.query;
  if (!shop || !code) return res.status(400).send("Missing shop or code");

  const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code }),
  });
  const tokenText = await tokenRes.text();
  let tokenData;
  try { tokenData = JSON.parse(tokenText); } catch {
    return res.status(500).send(`Token exchange failed: ${tokenText.substring(0, 500)}`);
  }
  const token = tokenData.access_token;
  if (!token) return res.status(500).send(`Failed to get token: ${JSON.stringify(tokenData)}`);

  tokenStore[shop] = token;

  // Get function ID and create discount if not exists
  const fnData = await gql(shop, token, `{ shopifyFunctions(first: 20) { nodes { id title apiType } } }`);
  const fn = (fnData?.data?.shopifyFunctions?.nodes ?? []).find(
    f => f.title?.toLowerCase().includes("tier") || f.apiType === "discount"
  );

  if (fn) {
    const discountData = await gql(shop, token, `
      mutation {
        discountAutomaticAppCreate(automaticAppDiscount: {
          title: "Tier Pricing"
          functionId: "${fn.id}"
          startsAt: "2024-01-01T00:00:00Z"
          discountClasses: [PRODUCT]
          combinesWith: {
            orderDiscounts: true
            productDiscounts: true
            shippingDiscounts: true
          }
        }) {
          automaticAppDiscount { discountId }
          userErrors { field message }
        }
      }
    `);
    const errors = discountData?.data?.discountAutomaticAppCreate?.userErrors ?? [];
    console.log(errors.length ? `Discount note: ${errors[0].message}` : `✅ Discount created`);
  }

  res.redirect(`/admin?shop=${shop}`);
});

// ── Admin UI ───────────────────────────────────────────────────────────────

app.get("/admin", (req, res) => {
  res.send(readFileSync(join(__dirname, "views/admin.html"), "utf8"));
});

app.get("/admin/product/:id", (req, res) => {
  res.send(readFileSync(join(__dirname, "views/product.html"), "utf8"));
});

// ── API: product list ──────────────────────────────────────────────────────

app.get("/api/products", async (req, res) => {
  const { shop, after, query } = req.query;
  const token = tokenStore[shop];
  if (!token) return res.status(401).json({ error: "Not authenticated. Please reinstall the app." });

  const searchFilter = query ? `, query: "${query}"` : "";
  const afterCursor = after ? `, after: "${after}"` : "";

  const data = await gql(shop, token, `{
    products(first: 20${searchFilter}${afterCursor}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        title
        featuredImage { url }
        variants(first: 1) { nodes { id } }
        priceChart: metafield(namespace: "custom", key: "price_chart_tiers") { value }
      }
    }
  }`);

  const nodes = data?.data?.products?.nodes ?? [];
  const pageInfo = data?.data?.products?.pageInfo ?? {};

  res.json({
    products: nodes.map(p => ({
      id: p.id.split("/").pop(),
      title: p.title,
      image: p.featuredImage?.url ?? null,
      variantCount: p.variants?.nodes?.length ?? 0,
      hasTiers: !!p.priceChart?.value,
    })),
    hasNextPage: pageInfo.hasNextPage ?? false,
    endCursor: pageInfo.endCursor ?? null,
  });
});

// ── API: get product tiers ─────────────────────────────────────────────────

app.get("/api/product/:id/tiers", async (req, res) => {
  const { shop } = req.query;
  const token = tokenStore[shop];
  if (!token) return res.status(401).json({ error: "Not authenticated. Please reinstall the app." });

  const gid = `gid://shopify/Product/${req.params.id}`;
  const data = await gql(shop, token, `{
    product(id: "${gid}") {
      id title
      featuredImage { url }
      variants(first: 1) { nodes { id } }
      priceChart: metafield(namespace: "custom", key: "price_chart_tiers") { value }
    }
  }`);

  const product = data?.data?.product;
  if (!product) return res.status(404).json({ error: "Product not found" });

  // Parse existing tiers into { embroidery: Tier[], vegan-leather: Tier[] }
  let parsedTiers = null;
  if (product.priceChart?.value) {
    try {
      const raw = JSON.parse(product.priceChart.value);
      const charts = Array.isArray(raw) ? raw : [raw];
      parsedTiers = {};
      for (const chart of charts) {
      const rawKey = String(chart?.tab_key?.value ?? chart?.tab_key ?? "")
        .toLowerCase().trim().replace(/[\s_]+/g, "-");
      // Normalise "vegan" → "vegan-leather" to match UI key
      const key = rawKey === "vegan" ? "vegan-leather" : rawKey;
        const qtys = chart?.quantities ?? chart?.quantity_labels?.value ?? chart?.quantity_labels ?? [];
        const prices = chart?.prices ?? chart?.price_values?.value ?? chart?.price_values ?? [];
        if (!key || !qtys.length) continue;
        parsedTiers[key] = qtys.map((q, i) => ({
          qty: parseInt(String(q).replace(/\D/g, ""), 10),
          price: parseFloat(String(prices[i] ?? 0).replace(/[^0-9.]/g, "")),
        })).filter(t => !isNaN(t.qty) && !isNaN(t.price));
      }
    } catch { parsedTiers = null; }
  }

  res.json({
    id: product.id.split("/").pop(),
    title: product.title,
    image: product.featuredImage?.url ?? null,
    variantCount: product.variants?.nodes?.length ?? 0,
    tiers: parsedTiers,
  });
});

// ── API: save product tiers ────────────────────────────────────────────────

app.post("/api/product/:id/tiers", async (req, res) => {
  const { shop } = req.query;
  const token = tokenStore[shop];
  if (!token) return res.status(401).json({ error: "Not authenticated. Please reinstall the app." });

  const payload = req.body; // { embroidery: [{qty, price}], "vegan-leather": [{qty, price}] }

  // Build the JSON array in Shape A format the function already reads
  const charts = Object.entries(payload)
    .filter(([, tiers]) => tiers.length > 0)
    .map(([key, tiers]) => ({
      tab_key: key,
      quantities: tiers.map(t => t.qty),
      prices: tiers.map(t => t.price),
    }));

  const gid = `gid://shopify/Product/${req.params.id}`;

  // Upsert the metafield
  const data = await gql(shop, token, `
    mutation productUpdate($input: ProductInput!) {
      productUpdate(input: $input) {
        product { id }
        userErrors { field message }
      }
    }
  `, {
    input: {
      id: gid,
      metafields: [{
        namespace: "custom",
        key: "price_chart_tiers",
        type: "json",
        value: JSON.stringify(charts),
      }],
    },
  });

  const errors = data?.data?.productUpdate?.userErrors ?? [];
  if (errors.length) return res.json({ ok: false, error: errors[0].message });

  res.json({ ok: true });
});

// ── API: collections search ────────────────────────────────────────────────

app.get("/api/collections", async (req, res) => {
  const { shop, query } = req.query;
  const token = tokenStore[shop];
  if (!token) return res.status(401).json({ error: "Not authenticated. Please reinstall the app." });

  const searchFilter = query ? `, query: "${query}"` : "";

  const data = await gql(shop, token, `{
    collections(first: 20${searchFilter}) {
      nodes {
        id
        title
        image { url }
        productsCount { count }
      }
    }
  }`);

  const nodes = data?.data?.collections?.nodes ?? [];
  res.json({
    collections: nodes.map(c => ({
      id: c.id.split("/").pop(),
      gid: c.id,
      title: c.title,
      image: c.image?.url ?? null,
      productsCount: c.productsCount?.count ?? 0,
    })),
  });
});
// Uses discountNodes (covers every discount type) and also returns everything it saw.
async function findTierAutomaticDiscounts(shop, token) {
  const found = [];
  const seen = [];
  let after = null;
  for (let page = 0; page < 10; page++) {
    const data = await gql(shop, token, `
      query($after: String) {
        discountNodes(first: 100, after: $after) {
          nodes {
            id
            discount {
              __typename
              ... on DiscountAutomaticApp {
                discountId
                title
                status
                discountClasses
                combinesWith { productDiscounts orderDiscounts shippingDiscounts }
                appDiscountType { appKey functionId title }
              }
              ... on DiscountCodeApp { title status appDiscountType { appKey } }
              ... on DiscountAutomaticBasic { title status }
              ... on DiscountAutomaticBxgy { title status }
              ... on DiscountAutomaticFreeShipping { title status }
              ... on DiscountCodeBasic { title status }
              ... on DiscountCodeBxgy { title status }
              ... on DiscountCodeFreeShipping { title status }
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    `, { after });
    if (data?.errors) return { found, seen, errors: Array.isArray(data.errors) ? data.errors : [{ message: String(data.errors) }] };
    const conn = data?.data?.discountNodes;
    for (const n of conn?.nodes ?? []) {
      const d = n.discount ?? {};
      seen.push({ id: n.id, type: d.__typename, title: d.title, status: d.status, appKey: d.appDiscountType?.appKey ?? null });
      // discountAutomaticAppUpdate needs the DiscountAutomaticNode id, which discountId holds
      if (d.__typename === "DiscountAutomaticApp" && d.appDiscountType?.appKey === CLIENT_ID) found.push({ ...d, id: d.discountId ?? n.id.replace("/DiscountNode/", "/DiscountAutomaticNode/") });
    }
    if (!conn?.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return { found, seen, errors: null };
}

// Read-only: shows this app's discounts so we can check setup without the Shopify admin.
app.get("/api/debug/discounts", async (req, res) => {
  const { shop } = req.query;
  const token = tokenStore[shop];
  if (!token) return res.status(401).json({ error: "Not authenticated" });
  const auto = await findTierAutomaticDiscounts(shop, token);
  const { codes } = await readPromoMetafield(shop, token);
  const promoInShopify = [];
  for (const c of codes) {
    const node = await findCodeDiscount(shop, token, String(c.code).toUpperCase().trim());
    promoInShopify.push({ code: c.code, existsInShopify: !!node, createdByThisApp: isOurPromoDiscount(node),
      oncePerCustomerInShopify: node?.codeDiscount?.appliesOncePerCustomer ?? null });
  }
  res.json({ appClientIdUsed: CLIENT_ID, tierAutomaticDiscounts: auto.found, allDiscountsSeen: auto.seen, errors: auto.errors, promoCodes: promoInShopify });
});

// ── One-time fix: let the Tier Pricing discount combine with promo codes ──────

app.get("/api/fix-discount-combinations", async (req, res) => {
  const { shop } = req.query;
  const token = tokenStore[shop];
  if (!token) return res.status(401).json({ error: "Not authenticated" });

  const { found, seen, errors: listErrors } = await findTierAutomaticDiscounts(shop, token);
  if (listErrors) return res.json({ ok: false, error: listErrors[0]?.message ?? "Could not list discounts" });
  if (!found.length) return res.json({ ok: false, error: "Tier Pricing discount not found", appClientIdUsed: CLIENT_ID, discountsSeen: seen });

  const results = [];
  for (const d of found) {
    const updateData = await gql(shop, token, `
      mutation discountAutomaticAppUpdate($id: ID!, $automaticAppDiscount: DiscountAutomaticAppInput!) {
        discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $automaticAppDiscount) {
          automaticAppDiscount { title combinesWith { productDiscounts orderDiscounts shippingDiscounts } }
          userErrors { field message }
        }
      }
    `, {
      id: d.id,
      automaticAppDiscount: {
        combinesWith: { orderDiscounts: true, productDiscounts: true, shippingDiscounts: true },
      },
    });
    const errs = updateData?.data?.discountAutomaticAppUpdate?.userErrors ?? updateData?.errors ?? [];
    results.push(errs.length
      ? { title: d.title, ok: false, error: errs[0].message }
      : { title: d.title, ok: true, combinesWith: updateData.data.discountAutomaticAppUpdate.automaticAppDiscount.combinesWith });
  }
  res.json({ ok: results.every(r => r.ok), results });
});

app.get("/api/promo-codes", async (req, res) => {
  const { shop } = req.query;
  const token = tokenStore[shop];
  if (!token) return res.status(401).json({ error: "Not authenticated. Please reinstall the app." });

  const data = await gql(shop, token, `{
    shop {
      metafield(namespace: "custom", key: "promo_codes") {
        value
      }
    }
  }`);

  const raw = data?.data?.shop?.metafield?.value;
  let codes = [];
  if (raw) {
    try { codes = JSON.parse(raw); } catch { codes = []; }
  }
  const freeSlots = (await findFreeSlots(shop, token, codes)).length;
  res.json({ codes, freeSlots });
});

// ── Promo codes → real Shopify code discounts ─────────────────────────────
//
// Shopify only lets a discount function see codes that exist in Shopify, so
// every promo code is also created as a code discount backed by our function.
// Its settings live in the discount's `tier_pricing.promo` metafield, and the
// function applies the promo on top of the tier price.

const PROMO_TITLE_PREFIX = "Promo code (Tier Pricing): ";
const FUNCTION_HANDLE = "tier-pricing-discount"; // handle in extensions/tier-pricing-discount/shopify.extension.toml

async function findCodeDiscount(shop, token, code) {
  const data = await gql(shop, token, `
    query($code: String!) {
      codeDiscountNodeByCode(code: $code) {
        id
        codeDiscount {
          __typename
          ... on DiscountCodeApp { title discountClasses appliesOncePerCustomer }
          ... on DiscountCodeBasic { title appliesOncePerCustomer }
          ... on DiscountCodeBxgy { title }
        }
      }
    }
  `, { code });
  return data?.data?.codeDiscountNodeByCode ?? null;
}

const OUR_PROMO_TYPES = ["DiscountCodeApp", "DiscountCodeBasic", "DiscountCodeBxgy"];

function isOurPromoDiscount(node) {
  return OUR_PROMO_TYPES.includes(node?.codeDiscount?.__typename) &&
    String(node.codeDiscount.title ?? "").startsWith(PROMO_TITLE_PREFIX);
}

// ── Native fallback (no Shopify Function) ─────────────────────────────────
//
// Shopify only lets custom apps activate NEW function discounts on Shopify Plus
// stores ("Shop must be on a Shopify Plus plan to activate functions from a
// custom app"). Stitch Rebellion is not on Plus, so new promo codes are created
// as normal Shopify discount codes instead. They work on every plan, show up the
// same way in the cart, and combine with the Tier Pricing discount.
// They are ORDER discounts (like the function promo codes), because Shopify gives
// each cart line only one product discount and the hats already get Tier Pricing.
// Limit: Shopify counts every cart item toward an order discount's minimum
// quantity (add-ons too), not only hats.
// Supported this way: track-only and $ off the whole order.

const PLUS_ONLY_ERROR = /shopify plus/i;

// existingId: update that normal Shopify discount in place instead of creating
// one. Updating keeps Shopify's usage history, so "one use per customer" still
// remembers who already used the code.
async function createNativePromo(shop, token, config, base, existingId = null) {
  const { code } = config;
  const minimum = config.minQty > 0 ? { quantity: { greaterThanOrEqualToQuantity: String(config.minQty) } } : null;
  const common = {
    title: base.title,
    code,
    endsAt: base.endsAt,
    context: { all: "ALL" },
    combinesWith: { productDiscounts: true, orderDiscounts: false, shippingDiscounts: true },
    ...("appliesOncePerCustomer" in base ? { appliesOncePerCustomer: base.appliesOncePerCustomer } : {}),
    ...(existingId ? {} : { startsAt: new Date().toISOString() }),
  };

  if (nativeSupported(config)) {
    // Order discount (items: all) so it stacks with the Tier Pricing product discount.
    const amount = config.type === "trackonly" ? "0.01" : String(config.value);
    const d = {
      ...common,
      minimumRequirement: minimum,
      customerGets: {
        value: { discountAmount: { amount, appliesOnEachItem: false } },
        items: { all: true },
      },
    };
    const data = existingId
      ? await gql(shop, token, `
          mutation($id: ID!, $d: DiscountCodeBasicInput!) {
            discountCodeBasicUpdate(id: $id, basicCodeDiscount: $d) { userErrors { field message } }
          }
        `, { id: existingId, d })
      : await gql(shop, token, `
          mutation($d: DiscountCodeBasicInput!) {
            discountCodeBasicCreate(basicCodeDiscount: $d) { userErrors { field message } }
          }
        `, { d });
    const result = existingId ? data?.data?.discountCodeBasicUpdate : data?.data?.discountCodeBasicCreate;
    const errs = result?.userErrors ?? data?.errors ?? [];
    return errs.length ? `${code}: ${errs[0].message}` : null;
  }

  return `${code}: Shopify only allows this code type on Shopify Plus stores. Track-only and $ off the order codes still work.`;
}

async function resolveCollectionProductIds(shop, token, collectionIds) {
  const ids = [];
  for (const collectionId of collectionIds) {
    let after = null;
    for (let page = 0; page < 20; page++) {
      const data = await gql(shop, token, `
        query($id: ID!, $after: String) {
          collection(id: $id) {
            products(first: 250, after: $after) { nodes { id } pageInfo { hasNextPage endCursor } }
          }
        }
      `, { id: collectionId, after });
      const products = data?.data?.collection?.products;
      if (!products) break;
      for (const p of products.nodes) if (!ids.includes(p.id)) ids.push(p.id);
      if (!products.pageInfo.hasNextPage) break;
      after = products.pageInfo.endCursor;
    }
  }
  return ids;
}

async function syncOnePromo(shop, token, promo, ctx = { freeSlots: [] }) {
  const code = String(promo.code).toUpperCase().trim();
  const isOrder = promo.discountLevel === "order";
  const isNone = promo.type === "none";

  // Settings the function reads. Collections are resolved to product IDs here.
  let productIds = Array.isArray(promo.productIds) ? promo.productIds : [];
  if (!isOrder && !isNone && promo.appliesTo === "collections") {
    productIds = await resolveCollectionProductIds(shop, token, promo.collectionIds ?? []);
  }

  // minQtyProductIds: specific products that count toward the minimum qty
  const minQtyProductIds = Array.isArray(promo.minQtyProductIds) ? promo.minQtyProductIds : [];

  const config = {
    code,
    discountLevel: (isOrder || promo.type === "gift" || isNone) ? "order" : "product",
    type: isNone ? "trackonly" : promo.type,
    value: isNone ? 0.01 : promo.value,
    appliesTo: (isOrder || isNone) ? "all" : (promo.appliesTo ?? "all"),
    productIds,
    expires: promo.expires ?? "",
    minQty: Math.max(0, parseInt(promo.minQty ?? 0, 10) || 0),
    minQtyProductIds, // if set, only these products count toward minQty
    message: isNone ? String(promo.message ?? "") : "",
    giftProductIds: Array.isArray(promo.giftProductIds) ? promo.giftProductIds : [],
    giftQty: Math.max(0, parseInt(promo.giftQty ?? 0, 10) || 0),
  };

  const discountInput = {
    title: PROMO_TITLE_PREFIX + code,
    discountClasses: ["ORDER"],
    combinesWith: { productDiscounts: true, orderDiscounts: false, shippingDiscounts: true },
    endsAt: promo.expires ? `${promo.expires}T23:59:59Z` : null,
    // One use per customer: Shopify enforces it at checkout. Only sent when the
    // code has the setting saved, so codes saved before this keep what Shopify has.
    ...(typeof promo.oncePerCustomer === "boolean" ? { appliesOncePerCustomer: promo.oncePerCustomer } : {}),
  };
  const configMetafield = { namespace: "tier_pricing", key: "promo", type: "json", value: JSON.stringify(config) };

  let existing = await findCodeDiscount(shop, token, code);

  // App discounts are never deleted and recreated: Shopify blocks creating new
  // ones on non-Plus stores, so every existing one is kept and updated in place.

  if (existing && !isOurPromoDiscount(existing)) {
    return `${code}: this code is already used by another discount in Shopify. Delete or rename that one first.`;
  }

  // Codes made as normal Shopify discounts (no Plus). Ones with no minimum stay
  // normal codes (they work fine and don't use a slot). Ones with a minimum move
  // into a free app slot, so only hats count; with no slot they are left as they are.
  if (existing && existing.codeDiscount.__typename !== "DiscountCodeApp") {
    if (nativeSupported(config) && config.minQty === 0 && existing.codeDiscount.__typename === "DiscountCodeBasic") {
      return createNativePromo(shop, token, config, discountInput, existing.id);
    }
    if (nativeSupported(config) && config.minQty === 0) {
      const del = await deleteNativeDiscount(shop, token, existing.id, code);
      if (del) return del;
      return createNativePromo(shop, token, config, discountInput);
    }
    if (!ctx.freeSlots.length) return noSlotError(code);
    const del = await deleteNativeDiscount(shop, token, existing.id, code);
    if (del) return del;
    existing = null;
  }

  if (existing) return updateAppDiscount(shop, token, existing.id, discountInput, configMetafield, code);

  const data = await gql(shop, token, `
    mutation($d: DiscountCodeAppInput!) {
      discountCodeAppCreate(codeAppDiscount: $d) {
        codeAppDiscount { discountId }
        userErrors { field message }
      }
    }
  `, {
    d: {
      ...discountInput,
      functionHandle: FUNCTION_HANDLE,
      code,
      startsAt: new Date().toISOString(),
      context: { all: "ALL" },
      metafields: [configMetafield],
    },
  });
  const errs = data?.data?.discountCodeAppCreate?.userErrors ?? data?.errors ?? [];
  if (errs.length && PLUS_ONLY_ERROR.test(String(errs[0].message))) {
    // Not on Plus: reuse a free app slot (an old app discount that no code uses now).
    const slot = ctx.freeSlots.shift();
    if (slot) {
      console.log(`${code}: reusing app discount slot ${slot.id}`);
      return updateAppDiscount(shop, token, slot.id,
        { ...discountInput, code, startsAt: new Date().toISOString() }, configMetafield, code);
    }
    // No slot left. A normal Shopify code is only safe with no minimum quantity,
    // because Shopify counts add-ons toward an order discount's minimum.
    if (nativeSupported(config) && config.minQty === 0) return createNativePromo(shop, token, config, discountInput);
    return noSlotError(code);
  }
  return errs.length ? `${code}: ${errs[0].message}` : null;
}

function nativeSupported(config) {
  return config.type === "trackonly" || (config.type === "fixed" && config.discountLevel === "order");
}

function noSlotError(code) {
  return `${code}: no free code slots left. Shopify only lets this store reuse the codes it already has. ` +
    `Delete a code you no longer need (for example an expired one), then add ${code} again.`;
}

async function updateAppDiscount(shop, token, id, d, configMetafield, code) {
  const data = await gql(shop, token, `
    mutation($id: ID!, $d: DiscountCodeAppInput!) {
      discountCodeAppUpdate(id: $id, codeAppDiscount: $d) { userErrors { field message } }
    }
  `, { id, d });
  const errs = data?.data?.discountCodeAppUpdate?.userErrors ?? data?.errors ?? [];
  if (errs.length) return `${code}: ${errs[0].message}`;
  if (!configMetafield) return null;
  const mf = await gql(shop, token, `
    mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }
  `, { m: [{ ownerId: id, ...configMetafield }] });
  const mfErrs = mf?.data?.metafieldsSet?.userErrors ?? mf?.errors ?? [];
  return mfErrs.length ? `${code}: ${mfErrs[0].message}` : null;
}

// -- App discount slots ---------------------------------------------------
//
// On a non-Plus store Shopify blocks creating NEW app (function) discounts, but
// still lets the app update the ones it already has. So app discounts are never
// deleted: a removed promo code "parks" its discount as a free slot (expired,
// random unusable code), and the next new promo code takes that slot over.
// Parked slots show as "Promo code (Tier Pricing): free slot (do not delete)"
// in Shopify admin.

const SLOT_TITLE = PROMO_TITLE_PREFIX + "free slot (do not delete)";

async function listOurAppDiscounts(shop, token) {
  // Same listing as findTierAutomaticDiscounts (known to work on this store).
  // Every app promo discount is titled PROMO_TITLE_PREFIX + code, and parked
  // slots are titled SLOT_TITLE, so the code is read from the title.
  const out = [];
  let after = null;
  for (let page = 0; page < 10; page++) {
    const data = await gql(shop, token, `
      query($after: String) {
        discountNodes(first: 100, after: $after) {
          nodes { id discount { __typename ... on DiscountCodeApp { title appDiscountType { appKey } } } }
          pageInfo { hasNextPage endCursor }
        }
      }
    `, { after });
    if (data?.errors) { console.log("listOurAppDiscounts errors:", JSON.stringify(data.errors)); break; }
    const conn = data?.data?.discountNodes;
    if (!conn) break;
    for (const n of conn.nodes) {
      const d = n.discount;
      const title = String(d?.title ?? "");
      if (d?.__typename !== "DiscountCodeApp" || !title.startsWith(PROMO_TITLE_PREFIX)) continue;
      if (d.appDiscountType?.appKey && d.appDiscountType.appKey !== CLIENT_ID) continue;
      const code = title === SLOT_TITLE ? "" : title.slice(PROMO_TITLE_PREFIX.length).toUpperCase().trim();
      // App discount ids for discountCodeAppUpdate are DiscountCodeNode ids.
      out.push({ id: n.id.replace("/DiscountNode/", "/DiscountCodeNode/"), code });
    }
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return out;
}

async function findFreeSlots(shop, token, codes) {
  const inUse = new Set(codes.map(c => String(c.code).toUpperCase().trim()));
  return (await listOurAppDiscounts(shop, token)).filter(d => !inUse.has(d.code));
}

async function parkAppDiscount(shop, token, id, code) {
  const slotCode = "TPSLOT-" + Math.random().toString(36).slice(2, 10).toUpperCase();
  return updateAppDiscount(shop, token, id, {
    title: SLOT_TITLE,
    code: slotCode,
    startsAt: "2020-01-01T00:00:00Z",
    endsAt: "2020-01-02T00:00:00Z",
    appliesOncePerCustomer: false,
  }, null, code);
}

async function deleteNativeDiscount(shop, token, id, code) {
  const data = await gql(shop, token, `
    mutation($id: ID!) { discountCodeDelete(id: $id) { userErrors { field message } } }
  `, { id });
  const errs = data?.data?.discountCodeDelete?.userErrors ?? data?.errors ?? [];
  return errs.length ? `${code}: ${errs[0].message}` : null;
}

async function deletePromoDiscount(shop, token, code) {
  const existing = await findCodeDiscount(shop, token, String(code).toUpperCase().trim());
  if (!existing || !isOurPromoDiscount(existing)) return null; // never touch discounts we didn't create
  if (existing.codeDiscount.__typename === "DiscountCodeApp") return parkAppDiscount(shop, token, existing.id, code);
  return deleteNativeDiscount(shop, token, existing.id, code);
}

async function syncPromoCodes(shop, token, codes, previousCodes = []) {
  const errors = [];
  // Removed codes first, so their app slots are free for new codes in the same save.
  const keep = codes.map(c => String(c.code).toUpperCase().trim());
  for (const old of previousCodes) {
    const oldCode = String(old.code).toUpperCase().trim();
    if (keep.includes(oldCode)) continue;
    const err = await deletePromoDiscount(shop, token, oldCode);
    if (err) errors.push(err);
  }
  const ctx = { freeSlots: await findFreeSlots(shop, token, codes) };
  errors.failedCodes = [];
  for (const promo of codes) {
    const err = await syncOnePromo(shop, token, promo, ctx);
    if (err) { errors.push(err); errors.failedCodes.push(String(promo.code).toUpperCase().trim()); }
  }
  return errors;
}

// Track-only codes: still write metafield for theme cart page display,
// but now they also exist as real Shopify discounts ($0.01) so they work at checkout too.
async function writeTrackingCodes(shop, token, shopId, codes) {
  const today = new Date().toISOString().slice(0, 10);
  const tracking = codes
    // Track-only codes are now real Shopify discount codes ($0.01), so the cart page must
    // apply them as discount codes. Publishing them here made the cart save them as a
    // note only, so they never reached checkout. Keep the metafield, but empty.
    .filter(() => false)
    .map(c => ({
      code: String(c.code).toUpperCase().trim(),
      minQty: Math.max(0, parseInt(c.minQty ?? 0, 10) || 0),
      minQtyProductIds: Array.isArray(c.minQtyProductIds) ? c.minQtyProductIds : [],
      message: String(c.message ?? ""),
      expires: c.expires ?? "",
    }));
  const data = await gql(shop, token, `
    mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }
  `, { m: [{ ownerId: shopId, namespace: "custom", key: "tracking_codes", type: "json", value: JSON.stringify(tracking) }] });
  const errs = data?.data?.metafieldsSet?.userErrors ?? data?.errors ?? [];
  return errs.length ? `Tracking codes: ${errs[0].message}` : null;
}

async function readPromoMetafield(shop, token) {
  const data = await gql(shop, token, `{ shop { id metafield(namespace: "custom", key: "promo_codes") { value } } }`);
  let codes = [];
  try { codes = JSON.parse(data?.data?.shop?.metafield?.value ?? "[]"); } catch { codes = []; }
  return { shopId: data?.data?.shop?.id, codes: Array.isArray(codes) ? codes : [] };
}

// ── API: save promo codes (full replace) ──────────────────────────────────

app.post("/api/promo-codes", async (req, res) => {
  const { shop } = req.query;
  const token = tokenStore[shop];
  if (!token) return res.status(401).json({ error: "Not authenticated. Please reinstall the app." });

  const { codes } = req.body; // array of PromoCode objects
  if (!Array.isArray(codes)) return res.status(400).json({ error: "codes must be an array" });

  const { shopId, codes: previousCodes } = await readPromoMetafield(shop, token);
  if (!shopId) return res.status(500).json({ error: "Could not get shop ID" });

  // 1. Create / update / delete the real Shopify code discounts
  const syncErrors = await syncPromoCodes(shop, token, codes, previousCodes);
  if (syncErrors.length) {
    console.log("Promo sync errors:", syncErrors);
    // Keep the saved list in step with Shopify: removals already happened, and a
    // new code that failed was not made, so leave it out of the list.
    const before = new Set(previousCodes.map(c => String(c.code).toUpperCase().trim()));
    const failedNew = new Set((syncErrors.failedCodes ?? []).filter(c => !before.has(c)));
    const saved = codes.filter(c => !failedNew.has(String(c.code).toUpperCase().trim()));
    await gql(shop, token, `
      mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }
    `, { m: [{ ownerId: shopId, namespace: "custom", key: "promo_codes", type: "json", value: JSON.stringify(saved) }] });
    return res.json({ ok: false, error: syncErrors.join(" | ") });
  }

  // 2. Save the list for the admin UI
  const data = await gql(shop, token, `
    mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { key value }
        userErrors { field message }
      }
    }
  `, {
    metafields: [{
      ownerId: shopId,
      namespace: "custom",
      key: "promo_codes",
      type: "json",
      value: JSON.stringify(codes),
    }],
  });

  const errors = data?.data?.metafieldsSet?.userErrors ?? [];
  if (errors.length) return res.json({ ok: false, error: errors[0].message });

  const trackErr = await writeTrackingCodes(shop, token, shopId, codes);
  if (trackErr) return res.json({ ok: false, error: trackErr });
  res.json({ ok: true });
});

// ── One-time: create Shopify code discounts for promo codes saved before this fix ──

app.get("/api/promo-codes/sync", async (req, res) => {
  const { shop } = req.query;
  const token = tokenStore[shop];
  if (!token) return res.status(401).json({ error: "Not authenticated. Please reinstall the app." });
  const { shopId, codes } = await readPromoMetafield(shop, token);
  const errors = await syncPromoCodes(shop, token, codes, []);
  const trackErr = shopId ? await writeTrackingCodes(shop, token, shopId, codes) : "Could not get shop ID";
  if (trackErr) errors.push(trackErr);
  res.json({ ok: errors.length === 0, synced: codes.map(c => c.code), errors });
});

app.listen(PORT, () => {
  console.log(`Server running on ${HOST}`);
});
