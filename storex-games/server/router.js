import {
  HttpError,
  json,
  bad,
  str,
  int,
  bool,
  uuid,
  isoDate,
  slugify,
  SLUG_RE,
  safeEqual,
  rateLimit,
  cleanTerm,
  csvCell,
  randomHex,
  randomRef,
  UUID_RE,
} from "./lib/util.js";
import { createDb } from "./lib/db.js";
import { getUser, requireUser, requireAdmin } from "./lib/auth.js";
import {
  loadSettings,
  PUBLIC_SETTING_KEYS,
  ALL_SETTING_KEYS,
} from "./lib/settings.js";
import {
  createOrder,
  ensureCheckout,
  serializeOrder,
  getOwnOrder,
  couponFor,
} from "./lib/orders.js";
import { verifyAndApply, flagRefund, audit, logEvent } from "./lib/payments.js";
import { isConfigured } from "./lib/infinitepay.js";
import { normCombos } from "./lib/combo.js";

const PAGE_SIZE = 12;
const XBOX_VERSIONS = ["XBOX ONE E SERIES X|S", "XBOX SERIES X|S", "XBOX 360"];
const LONG_SETTING_KEYS = ["faq_text", "steps_text", "ticker_text", "legal_text", "combos_json"];
const SORTS = {
  relevance: "is_featured.desc,created_at.desc",
  price_asc: "effective_price_cents.asc",
  price_desc: "effective_price_cents.desc",
  newest: "created_at.desc",
  bestseller: "bestseller_pos.asc,created_at.desc",
};
// URL pública das imagens. Com IMG_BASE_URL (ex.: "/img") as imagens passam pelo proxy com cache
// da Cloudflare (functions/img/[[path]].js) e quase não geram egress no Supabase.
// Sem IMG_BASE_URL, usa o Storage do Supabase diretamente.
const imgUrl = (env, path) =>
  !path
    ? null
    : env.IMG_BASE_URL
      ? `${env.IMG_BASE_URL.replace(/\/$/, "")}/${path}`
      : `${env.SUPABASE_URL.replace(/\/$/, "")}/storage/v1/object/public/product-images/${path}`;
const pubProduct = (env, p) => ({
  ...p,
  image_url: imgUrl(env, p.image_path),
  image_path: undefined,
});
// Cabeçalhos do Storage: chave legacy (eyJ...) usa apikey + Bearer; chave nova (sb_secret_...) só apikey.
const svcAuth = (env) => ({
  apikey: env.SUPABASE_SERVICE_ROLE_KEY,
  ...(String(env.SUPABASE_SERVICE_ROLE_KEY).startsWith("eyJ")
    ? { Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY }
    : {}),
});

async function readJson(req, max = 50_000) {
  const t = await req.text();
  if (t.length > max)
    throw new HttpError(413, "too_large", "Requisição grande demais.");
  try {
    return t ? JSON.parse(t) : {};
  } catch {
    throw bad("JSON inválido.");
  }
}
const ORDER_STATUS = [
  "pending",
  "paid",
  "in_delivery",
  "completed",
  "cancelled",
  "expired",
  "refunded",
];
const PAY_STATUS = [
  "pending",
  "paid",
  "failed",
  "cancelled",
  "expired",
  "refunded",
];
const DELIVERY = ["pending", "delivered", "needs_review"];

// ---------- Públicas ----------
async function listProducts(ctx, _p, url) {
  const q = url.searchParams,
    f = {};
  const term = cleanTerm(q.get("q"));
  if (term)
    f.or = `(name.ilike.*${term}*,short_description.ilike.*${term}*,platform.ilike.*${term}*)`;
  if (q.get("category")) {
    if (!SLUG_RE.test(q.get("category"))) throw bad("Categoria inválida.");
    f.category_slug = "eq." + q.get("category");
  }
  if (q.get("platform")) f.platform = "eq." + cleanTerm(q.get("platform"));
  if (q.get("xbox_version")) {
    if (!XBOX_VERSIONS.includes(q.get("xbox_version")))
      throw bad("Versão do Xbox inválida.");
    f.xbox_versions = `cs.{"${q.get("xbox_version")}"}`;
  }
  if (q.get("ids")) {
    const ids = q.get("ids").split(",").slice(0, 20);
    ids.forEach((i) => uuid(i));
    f.id = `in.(${ids.join(",")})`;
  }
  const min = int(q.get("min"), "min", { min: 0, max: 1e8 }),
    max = int(q.get("max"), "max", { min: 0, max: 1e8 });
  if (min !== null && max !== null) {
    f["effective_price_cents"] = `gte.${min}`;
    f["and"] = `(effective_price_cents.lte.${max})`;
  } else if (min !== null) f.effective_price_cents = `gte.${min}`;
  else if (max !== null) f.effective_price_cents = `lte.${max}`;
  if (q.get("available") === "1") f.in_stock = "eq.true";
  if (q.get("featured") === "1") f.is_featured = "eq.true";
  if (q.get("new") === "1") f.is_new = "eq.true";
  if (q.get("upsell") === "1") f.is_upsell = "eq.true";
  if (q.get("bestseller") === "1") f.is_bestseller = "eq.true";
  if (q.get("promo") === "1") {
    f.promo_active_cents = "not.is.null";
    f.promo_ends_at = "not.is.null"; // só promoções com data de término
  }
  const page = Math.max(
      1,
      int(q.get("page") || 1, "page", { min: 1, max: 1000 }),
    ),
    size = Math.min(
      48,
      int(q.get("pageSize") || PAGE_SIZE, "pageSize", { min: 1, max: 48 }),
    );
  const { rows, count } = await ctx.db.select("catalog_products", {
    filters: f,
    order: SORTS[q.get("sort")] || SORTS.relevance,
    limit: size,
    offset: (page - 1) * size,
    count: true,
    select:
      "id,slug,name,short_description,platform,category_slug,category_name,price_cents,promo_active_cents,effective_price_cents,track_stock,stock,max_per_order,in_stock,is_featured,is_new,image_path,xbox_versions,promo_ends_at",
  });
  return json({
    items: rows.map((r) => pubProduct(ctx.env, r)),
    total: count ?? rows.length,
    page,
    pageSize: size,
  });
}
async function getProduct(ctx, { slug }) {
  if (!SLUG_RE.test(slug))
    throw new HttpError(404, "not_found", "Produto não encontrado.");
  const { rows } = await ctx.db.select("catalog_products", {
    filters: { slug: "eq." + slug },
    limit: 1,
  });
  if (!rows[0])
    throw new HttpError(404, "not_found", "Produto não encontrado.");
  const { rows: imgs } = await ctx.db.select("product_images", {
    filters: { product_id: "eq." + rows[0].id },
    order: "position.asc",
    select: "path,position",
  });
  return json({
    ...pubProduct(ctx.env, rows[0]),
    images: imgs.map((i) => imgUrl(ctx.env, i.path)),
  });
}

// fetchImpl padrão é uma função "arrow": ctx.fetch(...) chamado como método quebra na Cloudflare ("Illegal invocation") se for o fetch puro.
export function createApp({
  env,
  db,
  fetchImpl = (...a) => fetch(...a),
  now = () => new Date(),
}) {
  db =
    db ||
    createDb({
      url: env.SUPABASE_URL,
      key: env.SUPABASE_SERVICE_ROLE_KEY,
      fetchImpl,
    });
  const routes = [];
  const R = (method, path, access, fn) =>
    routes.push({
      method,
      re: new RegExp("^" + path.replace(/:(\w+)/g, "(?<$1>[^/]+)") + "/?$"),
      access,
      fn,
    });

  R("GET", "/api/config", "public", async (ctx) =>
    json(
      {
        supabaseUrl: env.SUPABASE_URL,
        supabaseAnonKey: env.SUPABASE_ANON_KEY,
        checkoutConfigured: isConfigured(env),
      },
      200,
      { "Cache-Control": "public, max-age=60" },
    ),
  );
  R("GET", "/api/settings", "public", async (ctx) =>
    json(
      await loadSettings(db, PUBLIC_SETTING_KEYS).then((s) => ({
        ...s,
        whatsapp_number: s.whatsapp_number || "",
      })),
    ),
  );
  R("GET", "/api/pages/:slug", "public", async (ctx, { slug }) => {
    const { rows } = await db.select("pages", {
      filters: { slug: "eq." + slug.replace(/[^a-z-]/g, "") },
      limit: 1,
    });
    if (!rows[0])
      throw new HttpError(404, "not_found", "Página não encontrada.");
    return json(rows[0]);
  });
  R("GET", "/api/categories", "public", async () => {
    const { rows } = await db.select("categories", {
      filters: { is_active: "eq.true" },
      order: "position.asc",
      select: "id,name,slug,description",
    });
    return json(rows);
  });
  R("GET", "/api/platforms", "public", async (ctx, _p, url) => {
    const f = {},
      c = url.searchParams.get("category");
    if (c) {
      if (!SLUG_RE.test(c)) throw bad("Categoria inválida.");
      f.category_slug = "eq." + c;
    }
    const { rows } = await db.select("catalog_products", {
      filters: f,
      select: "platform",
      limit: 1000,
    });
    return json(
      [...new Set(rows.map((r) => r.platform).filter(Boolean))].sort(),
    );
  });
  R("GET", "/api/products", "public", listProducts);
  R("GET", "/api/products/:slug", "public", getProduct);

  // ----- Analytics (anônimo: sem IP, sem cookie; o IP só alimenta o rate limit em memória) -----
  R("POST", "/api/track", "public", async (ctx) => {
    const none = () => new Response(null, { status: 204 });
    const ua = ctx.request.headers.get("user-agent") || "";
    if (!ua || /bot|crawl|spider|slurp|headless|preview|monitor/i.test(ua)) return none();
    const ip = ctx.request.headers.get("cf-connecting-ip") || ctx.request.headers.get("x-forwarded-for") || "x";
    if (!rateLimit(`tr:${ip}`, 120, 60_000)) return none();
    let b; try { b = await readJson(ctx.request, 2000); } catch { return none(); }
    if (!["page_view", "product_view", "add_to_cart", "checkout_start", "search"].includes(b.type) || typeof b.sid !== "string" || !/^[a-f0-9]{16,40}$/.test(b.sid)) return none();
    const row = {
      event_type: b.type, session_id: b.sid,
      path: typeof b.path === "string" && /^\/[\w\-/.]{0,119}$/.test(b.path) && !b.path.startsWith("/admin") ? b.path : null,
      device: /ipad|tablet/i.test(ua) ? "tablet" : /mobi|android|iphone/i.test(ua) ? "mobile" : "desktop",
      product_id: typeof b.productId === "string" && UUID_RE.test(b.productId) ? b.productId.toLowerCase() : null,
      term: b.type === "search" && typeof b.term === "string" ? b.term.trim().toLowerCase().slice(0, 40) || null : null,
      referrer: typeof b.ref === "string" && /^[a-z0-9.-]{3,80}$/i.test(b.ref) && !b.ref.endsWith(ctx.url.hostname) ? b.ref.toLowerCase() : null,
    };
    try { await db.insert("analytics_events", [row]); } catch { /* analytics nunca quebra a loja */ }
    return none();
  });

  // ---------- Cliente ----------
  R("GET", "/api/me", "user", async (ctx) => {
    const u = await requireUser(ctx);
    const { rows } = await db.select("profiles", {
      filters: { id: "eq." + u.id },
      select: "display_name,phone,role",
      limit: 1,
    });
    return json({
      id: u.id,
      email: u.email,
      confirmed: u.confirmed,
      displayName: rows[0]?.display_name ?? null,
      phone: rows[0]?.phone ?? null,
      isAdmin: rows[0]?.role === "admin",
    });
  });
  R("PATCH", "/api/me", "user", async (ctx) => {
    // lista branca: role/outros campos são ignorados
    const u = await requireUser(ctx);
    const b = await readJson(ctx.request);
    const patch = {};
    if ("displayName" in b)
      patch.display_name = str(b.displayName, "Nome", { max: 80 });
    if ("phone" in b) {
      patch.phone = str(b.phone, "Telefone", { max: 20 });
      if (patch.phone && !/^[0-9+() -]{8,20}$/.test(patch.phone))
        throw bad("Telefone inválido.");
    }
    if (!Object.keys(patch).length) throw bad("Nada para atualizar.");
    await db.upsert("profiles", [{ id: u.id, ...patch }], "id");
    return json({ ok: true });
  });
  R("POST", "/api/coupon/check", "user", async (ctx) => {
    const u = await requireUser(ctx);
    if (!rateLimit(`cp:${u.id}`, 20, 60_000))
      throw new HttpError(429, "rate_limited", "Aguarde um instante.");
    const b = await readJson(ctx.request, 500);
    const c = await couponFor(ctx, u, b.code || "x");
    return json({ valid: true, percent: c ? c.percent : 0 });
  });
  R("POST", "/api/orders", "user", async (ctx) => {
    const u = await requireUser(ctx);
    if (!rateLimit(`ord:${u.id}`, 10, 60_000))
      throw new HttpError(
        429,
        "rate_limited",
        "Muitas tentativas. Aguarde um minuto.",
      );
    const order = await createOrder(ctx, u, await readJson(ctx.request));
    let checkoutUrl = null,
      checkoutError = false;
    try {
      checkoutUrl = await ensureCheckout(ctx, order);
    } catch {
      checkoutError = true;
      console.error("checkout_link_failed");
    }
    return json(
      {
        ref: order.public_ref,
        totalCents: order.total_cents,
        checkoutUrl,
        testMode: !isConfigured(env),
        checkoutError,
      },
      201,
    );
  });
  R("GET", "/api/orders", "user", async (ctx) => {
    const u = await requireUser(ctx);
    const { rows } = await db.select("orders", {
      filters: { user_id: "eq." + u.id },
      order: "created_at.desc",
      limit: 50,
      select:
        "public_ref,status,payment_status,delivery_status,total_cents,created_at",
    });
    return json(
      rows.map((o) => ({
        ref: o.public_ref,
        status: o.status,
        paymentStatus: o.payment_status,
        deliveryStatus: o.delivery_status,
        totalCents: o.total_cents,
        createdAt: o.created_at,
      })),
    );
  });
  R("GET", "/api/orders/:ref", "user", async (ctx, { ref }) => {
    const u = await requireUser(ctx);
    const { order, items } = await getOwnOrder(ctx, u, ref);
    return json(await serializeOrder(ctx, order, items));
  });
  R("POST", "/api/orders/:ref/checkout", "user", async (ctx, { ref }) => {
    const u = await requireUser(ctx);
    const { order } = await getOwnOrder(ctx, u, ref);
    if (order.payment_status !== "pending")
      throw new HttpError(409, "conflict", "Este pedido não está pendente.");
    const url = await ensureCheckout(ctx, order).catch(() => {
      throw new HttpError(
        502,
        "checkout_unavailable",
        "Checkout indisponível. Tente novamente.",
      );
    });
    return json({ checkoutUrl: url, testMode: !isConfigured(env) });
  });
  // Retorno do checkout NÃO prova pagamento: o servidor consulta a InfinitePay.
  // Os parâmetros da URL de retorno (order_nsu do provedor, transaction_nsu, slug) servem só de entrada da consulta.
  R("POST", "/api/orders/:ref/verify", "user", async (ctx, { ref }) => {
    const u = await requireUser(ctx);
    const { order } = await getOwnOrder(ctx, u, ref);
    if (!rateLimit(`ver:${u.id}`, 20, 60_000))
      throw new HttpError(429, "rate_limited", "Aguarde um instante.");
    if (!isConfigured(env))
      return json({ paid: order.payment_status === "paid", testMode: true });
    const b = await readJson(ctx.request, 2000);
    const r = await verifyAndApply(ctx, {
      ref: order.public_ref,
      orderNsu: order.order_nsu,
      providerNsu: str(b.order_nsu, "order_nsu", { max: 80 }),
      transactionNsu: str(b.transaction_nsu, "transaction_nsu", { max: 80 }),
      slug: str(b.slug, "slug", { max: 80 }),
      source: "verify",
    });
    if (!r.ok && !r.permanent)
      throw new HttpError(
        502,
        "provider_error",
        "Não foi possível confirmar agora. Tente novamente em instantes.",
      );
    return json({ paid: Boolean(r.paid) });
  });
  R("POST", "/api/orders/:ref/whatsapp-click", "user", async (ctx, { ref }) => {
    const u = await requireUser(ctx);
    const { order } = await getOwnOrder(ctx, u, ref);
    if (order.payment_status === "paid")
      await db.update(
        "orders",
        { id: "eq." + order.id },
        { whatsapp_link_opened_at: now().toISOString() },
      );
    return json({ ok: true });
  });
  R("POST", "/api/orders/:ref/cancel", "user", async (ctx, { ref }) => {
    const u = await requireUser(ctx);
    const { order } = await getOwnOrder(ctx, u, ref);
    const upd = await db.update(
      "orders",
      { id: "eq." + order.id, payment_status: "eq.pending" },
      { payment_status: "cancelled", status: "cancelled" },
    );
    if (!upd.length)
      throw new HttpError(
        409,
        "conflict",
        "Só pedidos pendentes podem ser cancelados.",
      );
    return json({ ok: true });
  });
  R("POST", "/api/webhooks/infinitepay", "webhook", async (ctx) => {
    const ip =
      ctx.request.headers.get("cf-connecting-ip") ||
      ctx.request.headers.get("x-forwarded-for") ||
      "x";
    if (!rateLimit(`wh:${ip}`, 120, 60_000))
      throw new HttpError(429, "rate_limited", "Limite excedido.");
    if (
      env.WEBHOOK_SECRET &&
      !safeEqual(ctx.url.searchParams.get("t"), env.WEBHOOK_SECRET)
    )
      throw new HttpError(401, "unauthorized", "Não autorizado.");
    const b = await readJson(ctx.request, 20_000);

    // Diagnóstico sem segredos: compara o payload real recebido da InfinitePay
    // com order_nsu/transaction_nsu salvos no Supabase.
    // Não registrar receipt_url, dados do comprador, headers ou query string.
    console.info("infinitepay_webhook_received", {
      order_nsu: typeof b?.order_nsu === "string" ? b.order_nsu.slice(0, 80) : null,
      transaction_nsu: typeof b?.transaction_nsu === "string" ? b.transaction_nsu.slice(0, 80) : null,
      invoice_slug: typeof b?.invoice_slug === "string" ? b.invoice_slug.slice(0, 80) : null,
      slug: typeof b?.slug === "string" ? b.slug.slice(0, 80) : null,
      amount: Number.isFinite(Number(b?.amount)) ? Number(b.amount) : null,
      paid_amount: Number.isFinite(Number(b?.paid_amount)) ? Number(b.paid_amount) : null,
      event: typeof b?.event === "string" ? b.event.slice(0, 40) : null,
      status: typeof b?.status === "string" ? b.status.slice(0, 40) : null,
      has_ref: Boolean(ctx.url.searchParams.get("ref")),
      payload_keys: b && typeof b === "object" && !Array.isArray(b) ? Object.keys(b).sort() : [],
    });

    // Com API key a InfinitePay troca o order_nsu por um UUID próprio.
    // O nosso código do pedido vai na própria URL do webhook (?ref=SX...).
    const refParam = ctx.url.searchParams.get("ref");
    const ref = refParam && /^[A-Z0-9]{6,30}$/.test(refParam) ? refParam : null;
    const hasNsu = typeof b?.order_nsu === "string" && b.order_nsu.length <= 80;
    if (!hasNsu && !ref) return json({ ok: false, ignored: true }, 200);
    const r = await verifyAndApply(ctx, {
      ref,
      orderNsu: hasNsu ? b.order_nsu : null,
      providerNsu: hasNsu ? b.order_nsu : null,
      transactionNsu: str(b.transaction_nsu, "x", { max: 80 }),
      slug: str(b.invoice_slug ?? b.slug, "x", { max: 80 }),
      source: "webhook",
    });
    if (
      b.receipt_url &&
      r.paid &&
      typeof b.receipt_url === "string" &&
      /^https:\/\//.test(b.receipt_url) &&
      r.order
    )
      await db
        .update(
          "orders",
          { id: "eq." + r.order.id },
          { receipt_url: b.receipt_url.slice(0, 500) },
        )
        .catch(() => {});
    if (!r.ok && !r.permanent) return json({ ok: false }, 400); // erro transitório: provedor tentará de novo
    return json({ ok: r.ok, duplicate: Boolean(r.duplicate) }, 200);
  });

  // ---------- Admin ----------
  const adm = (method, path, fn) =>
    R(method, "/api/admin" + path, "admin", async (ctx, p, url) => {
      const a = await requireAdmin(ctx);
      return fn(ctx, p, url, a);
    });
  adm("GET", "/dashboard", async (ctx, _p, url) => {
    const to = url.searchParams.get("to")
      ? isoDate(url.searchParams.get("to"), "to")
      : now().toISOString();
    const from = url.searchParams.get("from")
      ? isoDate(url.searchParams.get("from"), "from")
      : new Date(Date.parse(to) - 30 * 864e5).toISOString();
    if (
      Date.parse(from) >= Date.parse(to) ||
      Date.parse(to) - Date.parse(from) > 400 * 864e5
    )
      throw bad("Período inválido (máx. 400 dias).");
    const bucket = ["day", "week", "month"].includes(
      url.searchParams.get("bucket"),
    )
      ? url.searchParams.get("bucket")
      : "day";
    const s = await loadSettings(db, [
      "alert_pending_hours",
      "alert_low_stock",
    ]);
    const data = await db.rpc("admin_dashboard", {
      p_from: from,
      p_to: to,
      p_tz: "America/Sao_Paulo",
      p_bucket: bucket,
      p_pending_hours: Number(s.alert_pending_hours) || 24,
      p_low_stock: Number(s.alert_low_stock) || 3,
    });
    // Lucro = faturamento − custo (só pedidos pagos com custo informado)
    const spD = (iso) =>
      new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(
        new Date(iso),
      );
    const keyOf = (iso) => {
      const d = spD(iso);
      if (bucket === "month") return d.slice(0, 7) + "-01";
      if (bucket === "week") {
        const t = new Date(d + "T00:00:00Z");
        t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
        return t.toISOString().slice(0, 10);
      }
      return d;
    };
    const { rows: paidRows } = await db.select("orders", {
      filters: {
        payment_status: "eq.paid",
        is_test: "eq.false",
        paid_at: "gte." + from,
        and: `(paid_at.lt.${to})`,
      },
      select: "total_cents,cost_cents,paid_at",
      limit: 5000,
    });
    let costSum = 0,
      revSum = 0,
      missing = 0;
    const ps = new Map();
    for (const o of paidRows) {
      if (o.cost_cents == null) {
        missing++;
        continue;
      }
      costSum += o.cost_cents;
      revSum += o.total_cents;
      const k = keyOf(o.paid_at);
      ps.set(k, (ps.get(k) || 0) + o.total_cents - o.cost_cents);
    }
    const profit = {
      cost_cents: costSum,
      revenue_cents: revSum,
      profit_cents: revSum - costSum,
      missing_cost: missing,
      series: [...ps]
        .sort(([x], [y]) => (x < y ? -1 : 1))
        .map(([d, cents]) => ({ d, cents })),
    };
        const { rows: affOs } = await db.select("orders", {
      filters: { affiliate_id: "not.is.null", payment_status: "eq.paid", is_test: "eq.false", paid_at: "gte." + from, and: `(paid_at.lt.${to})` },
      select: "affiliate_cents", limit: 5000,
    });
    const affiliates = { commission_cents: affOs.reduce((s, o) => s + o.affiliate_cents, 0), sales: affOs.length };
    const { rows: recent } = await db.select("orders", {
      order: "created_at.desc",
      limit: 10,
      select:
        "id,public_ref,created_at,total_cents,status,payment_status,delivery_status",
    });
    return json({
      ...data,
      profit,
      affiliates,
      net_available: false,
      net_note:
        "Valor líquido depende do extrato da InfinitePay (taxas não são conhecidas pelo sistema).",
      recent_orders: recent,
      generated_at: now().toISOString(),
    });
  });

  adm("GET", "/analytics", async (ctx, _p, url) => {
    const to = url.searchParams.get("to") ? isoDate(url.searchParams.get("to"), "to") : now().toISOString();
    const from = url.searchParams.get("from") ? isoDate(url.searchParams.get("from"), "from") : new Date(Date.parse(to) - 30 * 864e5).toISOString();
    if (Date.parse(from) >= Date.parse(to) || Date.parse(to) - Date.parse(from) > 400 * 864e5) throw bad("Período inválido (máx. 400 dias).");
    const bucket = ["day", "week", "month"].includes(url.searchParams.get("bucket")) ? url.searchParams.get("bucket") : "day";
    const data = await db.rpc("admin_analytics", { p_from: from, p_to: to, p_tz: "America/Sao_Paulo", p_bucket: bucket });
    return json({ ...data, generated_at: now().toISOString() });
  });

  const XV = XBOX_VERSIONS;
  const PF = (b, partial) => {
    const o = {},
      has = (k) => !partial || k in b;
    if (has("name"))
      o.name = str(b.name, "Nome", { min: 2, max: 140, required: true });
    if (has("slug") || (!partial && !b.slug)) {
      o.slug = b.slug ? slugify(b.slug) : slugify(b.name);
      if (!SLUG_RE.test(o.slug || "")) throw bad("Slug inválido.");
    }
    for (const [k, lab, max] of [
      ["long_description", "Descrição", 8000],
      ["platform", "Plataforma", 60],
      ["requirements", "Requisitos", 1000],
      ["region", "Região", 100],
      ["edition", "Edição", 100],
      ["specific_terms", "Termos", 2000],
    ])
      if (has(k)) o[k] = str(b[k], lab, { max });
    if (has("xbox_versions")) {
      const v = Array.isArray(b.xbox_versions) ? b.xbox_versions : [];
      if (!v.every((x) => XV.includes(x)))
        throw bad("Versão do Xbox inválida.");
      o.xbox_versions = [...new Set(v)];
    }
    if (has("category_id"))
      o.category_id = b.category_id ? uuid(b.category_id, "categoria") : null;
    if (has("price_cents"))
      o.price_cents = int(b.price_cents, "Preço", {
        min: 1,
        max: 1e8,
        required: true,
      });
    if (has("promo_price_cents"))
      o.promo_price_cents = int(b.promo_price_cents, "Preço promocional", {
        min: 1,
        max: 1e8,
      });
    for (const k of ["promo_starts_at", "promo_ends_at"])
      if (has(k)) o[k] = b[k] ? isoDate(b[k], k) : null;
    if (has("track_stock")) o.track_stock = bool(b.track_stock);
    if (has("stock")) o.stock = int(b.stock, "Estoque", { min: 0, max: 1e6 });
    if (has("max_per_order"))
      o.max_per_order = int(b.max_per_order ?? 1, "Máx. por pedido", {
        min: 1,
        max: 10,
      });
    for (const k of ["is_active", "is_featured", "is_new", "is_upsell"])
      if (has(k)) o[k] = bool(b[k]);
    if (
      o.promo_price_cents &&
      o.price_cents &&
      o.promo_price_cents >= o.price_cents
    )
      throw bad("Preço promocional deve ser menor que o preço.");
    if (o.track_stock && (o.stock === null || o.stock === undefined))
      throw bad("Informe o estoque.");
    if (o.track_stock === false) o.stock = null;
    return o;
  };
  // Pós-compra: apenas o campo de instruções.
  const DF = (b) => ({
    instructions: str(b.instructions, "Instruções", { max: 4000 }),
  });
  const dbErr = (e) => {
    if (e.code === "23505")
      throw new HttpError(
        409,
        "conflict",
        "Já existe um registro com esse slug.",
      );
    if (e.code === "23514" || e.code === "23503") throw bad("Dados inválidos.");
    throw e;
  };

  adm("GET", "/products", async (ctx, _p, url) => {
    const q = url.searchParams,
      f = { archived_at: "is.null" };
    const term = cleanTerm(q.get("q"));
    if (term) f.name = `ilike.*${term}*`;
    if (q.get("active") === "1") f.is_active = "eq.true";
    if (q.get("active") === "0") f.is_active = "eq.false";
    if (q.get("promo") === "1") f.promo_price_cents = "not.is.null";
    const page = Math.max(1, Number(q.get("page")) || 1);
    const { rows, count } = await db.select("products", {
      filters: f,
      order: "created_at.desc",
      limit: 20,
      offset: (page - 1) * 20,
      count: true,
      select:
        "id,slug,name,platform,price_cents,promo_price_cents,promo_starts_at,promo_ends_at,is_active,is_featured,track_stock,stock,category_id",
    });
    return json({ items: rows, total: count ?? rows.length, page });
  });
  adm("GET", "/products/:id", async (ctx, { id }) => {
    uuid(id);
    const { rows } = await db.select("products", {
      filters: { id: "eq." + id },
      limit: 1,
    });
    if (!rows[0])
      throw new HttpError(404, "not_found", "Produto não encontrado.");
    const [{ rows: d }, { rows: imgs }] = await Promise.all([
      db.select("product_delivery", {
        filters: { product_id: "eq." + id },
        limit: 1,
      }),
      db.select("product_images", {
        filters: { product_id: "eq." + id },
        order: "position.asc",
      }),
    ]);
    return json({
      ...rows[0],
      delivery: d[0] || {},
      images: imgs.map((i) => ({ id: i.id, url: imgUrl(env, i.path) })),
    });
  });
  adm("POST", "/products", async (ctx, _p, _u, a) => {
    const b = await readJson(ctx.request);
    const o = PF(b, false);
    let p;
    try {
      [p] = await db.insert("products", [o]);
    } catch (e) {
      dbErr(e);
    }
    await db.insert("product_delivery", [
      { product_id: p.id, ...DF(b.delivery || {}) },
    ]);
    await audit(ctx, a, "product.create", "product", p.id, {
      name: p.name,
      price_cents: p.price_cents,
    });
    return json(p, 201);
  });
  // Edição em massa (sem transação no REST: pode aplicar parcialmente se falhar no meio)
  adm("POST", "/products-bulk", async (ctx, _p, _u, a) => {
    const b = await readJson(ctx.request, 20000), c = b.changes || {}, o = {};
    const ids = [...new Set(Array.isArray(b.ids) ? b.ids.map((x) => uuid(x)) : [])];
    if (!ids.length || ids.length > 200) throw bad("Selecione de 1 a 200 produtos.");
    for (const k of ["is_active", "is_featured", "is_new", "is_upsell"]) if (k in c) o[k] = bool(c[k]);
    if ("category_id" in c) o.category_id = c.category_id ? uuid(c.category_id, "categoria") : null;
    if ("platform" in c) o.platform = str(c.platform, "Plataforma", { max: 60 });
    if ("max_per_order" in c) o.max_per_order = int(c.max_per_order, "Máx. por pedido", { min: 1, max: 10, required: true });
    const pn = (k, lo, hi) => { if (c[k] === undefined || c[k] === null || c[k] === "") return null; const n = Number(c[k]); if (!Number.isFinite(n) || n < lo || n > hi) throw bad("Valor inválido: " + k); return n; };
    const adj = pn("price_adjust_pct", -90, 500), promo = pn("promo_pct", 1, 90), clr = c.clear_promo === true;
    if (!Object.keys(o).length && adj === null && promo === null && !clr) throw bad("Nada para alterar.");
    const perItem = adj !== null || promo !== null;
    if (perItem && ids.length > 40) throw bad("Para alterar preços, selecione até 40 produtos por vez.");
    if (clr) Object.assign(o, { promo_price_cents: null, promo_starts_at: null, promo_ends_at: null });
    let n = 0;
    try {
      if (!perItem) n = (await db.update("products", { id: `in.(${ids.join(",")})`, archived_at: "is.null" }, o)).length;
      else {
        const { rows } = await db.select("products", { filters: { id: `in.(${ids.join(",")})`, archived_at: "is.null" }, select: "id,price_cents,promo_price_cents", limit: 40 });
        for (const p of rows) {
          const patch = { ...o }; let price = p.price_cents;
          if (adj !== null) { price = Math.round(price * (1 + adj / 100)); if (price < 1 || price > 1e8) throw bad("O ajuste gera preço inválido."); patch.price_cents = price; if (!clr && p.promo_price_cents >= price) patch.promo_price_cents = null; }
          if (promo !== null) { const pp = Math.round(price * (1 - promo / 100)); patch.promo_price_cents = pp >= 1 && pp < price ? pp : null; patch.promo_starts_at = null; patch.promo_ends_at = null; }
          await db.update("products", { id: "eq." + p.id }, patch); n++;
        }
      }
    } catch (e) { if (e instanceof HttpError) throw e; dbErr(e); }
    await audit(ctx, a, "product.bulk_update", "product", null, { ids, changes: c, updated: n });
    return json({ updated: n });
  });
  adm("PATCH", "/products/:id", async (ctx, { id }, _u, a) => {
    uuid(id);
    const b = await readJson(ctx.request);
    const o = PF(b, true);
    const { rows: before } = await db.select("products", {
      filters: { id: "eq." + id },
      limit: 1,
    });
    if (!before[0])
      throw new HttpError(404, "not_found", "Produto não encontrado.");
    let p = before[0];
    if (Object.keys(o).length) {
      try {
        [p] = await db.update("products", { id: "eq." + id }, o);
      } catch (e) {
        dbErr(e);
      }
    }
    if (b.delivery) {
      await db.upsert(
        "product_delivery",
        [
          {
            product_id: id,
            ...DF(b.delivery),
            updated_at: now().toISOString(),
          },
        ],
        "product_id",
      );
      await audit(ctx, a, "product.delivery_update", "product", id, null);
    }
    if ("price_cents" in o && o.price_cents !== before[0].price_cents)
      await audit(ctx, a, "product.price_change", "product", id, {
        from: before[0].price_cents,
        to: o.price_cents,
      });
    await audit(ctx, a, "product.update", "product", id, {
      fields: Object.keys(o),
    });
    return json(p);
  });
  adm("DELETE", "/products/:id", async (ctx, { id }, _u, a) => {
    // arquiva (preserva histórico); apaga de fato só se nunca vendido
    uuid(id);
    const { rows: used } = await db.select("order_items", {
      filters: { product_id: "eq." + id },
      limit: 1,
      select: "id",
    });
    if (used.length) {
      await db.update(
        "products",
        { id: "eq." + id },
        { is_active: false, archived_at: now().toISOString() },
      );
      await audit(ctx, a, "product.archive", "product", id, null);
      return json({ archived: true });
    }
    await db.remove("products", { id: "eq." + id });
    await audit(ctx, a, "product.delete", "product", id, null);
    return json({ deleted: true });
  });
  const MIME = {
    "image/png": ["png", [0x89, 0x50, 0x4e, 0x47]],
    "image/jpeg": ["jpg", [0xff, 0xd8, 0xff]],
    "image/webp": ["webp", [0x52, 0x49, 0x46, 0x46]],
  };
  adm("POST", "/products/:id/images", async (ctx, { id }, _u, a) => {
    uuid(id);
    const ct = (ctx.request.headers.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const m = MIME[ct];
    if (!m) throw bad("Formato inválido (use PNG, JPG ou WebP).");
    const buf = new Uint8Array(await ctx.request.arrayBuffer());
    if (!buf.length || buf.length > 2 * 1024 * 1024)
      throw bad("Imagem deve ter até 2 MB.");
    if (
      !m[1].every((x, i) => buf[i] === x) ||
      (ct === "image/webp" &&
        String.fromCharCode(...buf.slice(8, 12)) !== "WEBP")
    )
      throw bad("Conteúdo não corresponde a uma imagem válida.");
    const { rows: pr } = await db.select("products", {
      filters: { id: "eq." + id },
      select: "id",
      limit: 1,
    });
    if (!pr[0])
      throw new HttpError(404, "not_found", "Produto não encontrado.");
    const { rows: ex } = await db.select("product_images", {
      filters: { product_id: "eq." + id },
      select: "id",
    });
    if (ex.length >= 8) throw bad("Máximo de 8 imagens por produto.");
    const path = `${id}/${randomHex(12)}.${m[0]}`; // nome aleatório; o nome enviado é ignorado
    const up = await ctx.fetch(
      `${env.SUPABASE_URL.replace(/\/$/, "")}/storage/v1/object/product-images/${path}`,
      {
        method: "POST",
        headers: { ...svcAuth(env), "Content-Type": ct, "x-upsert": "false", "cache-control": "max-age=31536000" },
        body: buf,
      },
    );
    if (!up.ok)
      throw new HttpError(502, "storage_error", "Falha ao enviar a imagem.");
    const [row] = await db.insert("product_images", [
      {
        product_id: id,
        path,
        position: ex.length,
        mime_type: ct,
        size_bytes: buf.length,
      },
    ]);
    await audit(ctx, a, "product.image_add", "product", id, { image: row.id });
    return json({ id: row.id, url: imgUrl(env, path) }, 201);
  });
  adm(
    "DELETE",
    "/products/:id/images/:imageId",
    async (ctx, { id, imageId }, _u, a) => {
      uuid(id);
      uuid(imageId);
      const { rows } = await db.select("product_images", {
        filters: { id: "eq." + imageId, product_id: "eq." + id },
        limit: 1,
      });
      if (!rows[0])
        throw new HttpError(404, "not_found", "Imagem não encontrada.");
      await ctx
        .fetch(
          `${env.SUPABASE_URL.replace(/\/$/, "")}/storage/v1/object/product-images/${rows[0].path}`,
          { method: "DELETE", headers: svcAuth(env) },
        )
        .catch(() => {});
      await db.remove("product_images", { id: "eq." + imageId });
      await audit(ctx, a, "product.image_remove", "product", id, {
        image: imageId,
      });
      return json({ ok: true });
    },
  );
  adm("GET", "/categories", async () =>
    json((await db.select("categories", { order: "position.asc" })).rows),
  );
  adm("PATCH", "/categories/:id", async (ctx, { id }, _u, a) => {
    uuid(id);
    const b = await readJson(ctx.request);
    const o = {};
    if ("name" in b)
      o.name = str(b.name, "Nome", { min: 2, max: 80, required: true });
    if ("description" in b)
      o.description = str(b.description, "Descrição", { max: 500 });
    if ("is_active" in b) o.is_active = bool(b.is_active);
    if ("position" in b)
      o.position = int(b.position, "Posição", { min: 0, max: 999 });
    const r = await db.update("categories", { id: "eq." + id }, o);
    await audit(ctx, a, "category.update", "category", id, {
      fields: Object.keys(o),
    });
    return json(r[0] || {});
  });

  adm("GET", "/orders", async (ctx, _p, url) => {
    const q = url.searchParams,
      f = {};
    if (q.get("payment_status") && PAY_STATUS.includes(q.get("payment_status")))
      f.payment_status = "eq." + q.get("payment_status");
    if (q.get("status") && ORDER_STATUS.includes(q.get("status")))
      f.status = "eq." + q.get("status");
    if (q.get("delivery_status") && DELIVERY.includes(q.get("delivery_status")))
      f.delivery_status = "eq." + q.get("delivery_status");
    if (q.get("ref"))
      f.public_ref = "ilike.*" + cleanTerm(q.get("ref")).toUpperCase() + "*";
    if (q.get("from")) f.created_at = "gte." + isoDate(q.get("from"), "from");
    if (q.get("to")) f.and = `(created_at.lt.${isoDate(q.get("to"), "to")})`;
    if (q.get("whatsapp") === "1") {
      f.payment_status = "eq.paid";
      f.delivery_status = "eq.pending";
      f.whatsapp_link_opened_at = "not.is.null";
    }
    if (q.get("stale") === "1") {
      const s = await loadSettings(db, ["alert_pending_hours"]);
      f.payment_status = "eq.pending";
      f.created_at =
        "lt." +
        new Date(
          now().getTime() - (Number(s.alert_pending_hours) || 24) * 36e5,
        ).toISOString();
    }
    // Por padrão a lista não mostra "aguardando pagamento" (só vendas, canceladas e estornadas).
    if (!f.payment_status) f.payment_status = "in.(paid,cancelled,refunded)";
    const page = Math.max(1, Number(q.get("page")) || 1);
    const { rows, count } = await db.select("orders", {
      filters: f,
      order: "created_at.desc",
      limit: 20,
      offset: (page - 1) * 20,
      count: true,
      select:
        "id,public_ref,created_at,total_cents,status,payment_status,delivery_status,paid_at,is_test",
    });
    return json({ items: rows, total: count ?? rows.length, page });
  });
    adm("GET", "/orders/unseen", async () => {
    const s = await loadSettings(db, ["admin_orders_seen_at"]);
    const { count } = await db.select("orders", { filters: { payment_status: "eq.paid", is_test: "eq.false", paid_at: "gt." + (s.admin_orders_seen_at || "1970-01-01T00:00:00.000Z") }, select: "id", limit: 1, count: true });
    return json({ count: count ?? 0 });
  });
  adm("POST", "/orders/seen", async () => {
    await db.upsert("store_settings", [{ key: "admin_orders_seen_at", value: now().toISOString(), updated_at: now().toISOString() }], "key");
    return json({ ok: true });
  });
  adm("GET", "/orders/export.csv", async (ctx, _p, url) => {
    const from = isoDate(
        url.searchParams.get("from") ||
          new Date(now().getTime() - 30 * 864e5).toISOString(),
        "from",
      ),
      to = isoDate(url.searchParams.get("to") || now().toISOString(), "to");
    const { rows } = await db.select("orders", {
      filters: { created_at: "gte." + from, and: `(created_at.lt.${to})` },
      order: "created_at.desc",
      limit: 5000,
      select:
        "public_ref,created_at,status,payment_status,delivery_status,total_cents,paid_at",
    });
    const head =
      "pedido,criado_em,status,pagamento,entrega,total_reais,pago_em";
    const lines = rows.map((o) =>
      [
        o.public_ref,
        o.created_at,
        o.status,
        o.payment_status,
        o.delivery_status,
        (o.total_cents / 100).toFixed(2),
        o.paid_at || "",
      ]
        .map(csvCell)
        .join(","),
    );
    return new Response([head, ...lines].join("\n"), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="pedidos.csv"',
        "Cache-Control": "no-store",
      },
    });
  });
  adm("GET", "/orders/:id", async (ctx, { id }) => {
    uuid(id);
    const { rows } = await db.select("orders", {
      filters: { id: "eq." + id },
      limit: 1,
    });
    if (!rows[0])
      throw new HttpError(404, "not_found", "Pedido não encontrado.");
    const [{ rows: items }, { rows: notes }, { rows: events }] =
      await Promise.all([
        db.select("order_items", { filters: { order_id: "eq." + id } }),
        db.select("order_notes", {
          filters: { order_id: "eq." + id },
          order: "created_at.desc",
        }),
        db.select("payment_events", {
          filters: { order_id: "eq." + id },
          order: "created_at.desc",
          select:
            "source,validation_result,status_received,amount_cents,created_at",
        }),
      ]);
    const { checkout_url, ...o } = rows[0];
    return json({ ...o, items, notes, events });
  });
  adm("PATCH", "/orders/:id", async (ctx, { id }, _u, a) => {
    // operacional apenas; NUNCA marca como pago
    uuid(id);
    const b = await readJson(ctx.request);
    const o = {};
    if (b.status !== undefined) {
      if (!["in_delivery", "completed", "cancelled"].includes(b.status))
        throw bad("Status não permitido.");
      o.status = b.status;
    }
    if (b.delivery_status !== undefined) {
      if (!DELIVERY.includes(b.delivery_status)) throw bad("Entrega inválida.");
      o.delivery_status = b.delivery_status;
      if (b.delivery_status === "delivered")
        o.delivered_at = now().toISOString();
    }
    if ("cost_cents" in b)
      o.cost_cents = int(b.cost_cents, "Custo", { min: 0, max: 1e8 });
    if ("is_test" in b) o.is_test = bool(b.is_test);
    if (!Object.keys(o).length) throw bad("Nada para atualizar.");
    const { rows } = await db.select("orders", {
      filters: { id: "eq." + id },
      limit: 1,
    });
    if (!rows[0])
      throw new HttpError(404, "not_found", "Pedido não encontrado.");
    if (
      ["in_delivery", "completed"].includes(o.status) &&
      rows[0].payment_status !== "paid"
    )
      throw new HttpError(409, "conflict", "Pedido sem pagamento confirmado.");
    if (o.status === "cancelled" && rows[0].payment_status !== "pending")
      throw new HttpError(
        409,
        "conflict",
        "Só pedidos pendentes podem ser cancelados.",
      );
    if (o.status === "cancelled") o.payment_status = "cancelled";
    const [u] = await db.update("orders", { id: "eq." + id }, o);
    await audit(ctx, a, "order.update", "order", id, o);
    return json(u);
  });
  adm("POST", "/orders/:id/notes", async (ctx, { id }, _u, a) => {
    uuid(id);
    const b = await readJson(ctx.request, 5000);
    const note = str(b.note, "Nota", { min: 1, max: 2000, required: true });
    const [n] = await db.insert("order_notes", [
      { order_id: id, author_id: a.id, note },
    ]);
    return json(n, 201);
  });
  adm("POST", "/orders/:id/reconcile", async (ctx, { id }, _u, a) => {
    uuid(id);
    const { rows } = await db.select("orders", {
      filters: { id: "eq." + id },
      limit: 1,
    });
    if (!rows[0])
      throw new HttpError(404, "not_found", "Pedido não encontrado.");
    if (!isConfigured(env))
      throw new HttpError(
        409,
        "not_configured",
        "InfinitePay não configurada.",
      );
    const r = await verifyAndApply(ctx, {
      ref: rows[0].public_ref,
      orderNsu: rows[0].order_nsu,
      transactionNsu: rows[0].transaction_nsu,
      slug: rows[0].invoice_slug,
      source: "reconcile",
    });
    await audit(ctx, a, "order.reconcile", "order", id, {
      paid: Boolean(r.paid),
      reason: r.reason || null,
    });
    return json({ paid: Boolean(r.paid), reason: r.reason || null });
  });
  adm("POST", "/orders/:id/flag-refund", async (ctx, { id }, _u, a) => {
    uuid(id);
    const b = await readJson(ctx.request, 3000);
    await flagRefund(ctx, a, id, b.justification);
    return json({ ok: true });
  });
  adm("POST", "/reconcile", async (ctx, _p, _u, a) => {
    // expira pedidos pendentes antigos (após conferir com a InfinitePay)
    const hours = Number(env.PENDING_EXPIRE_HOURS) || 48;
    const cutoff = new Date(now().getTime() - hours * 36e5).toISOString();
    const { rows } = await db.select("orders", {
      filters: { payment_status: "eq.pending", created_at: "lt." + cutoff },
      limit: 100,
    });
    let expired = 0,
      paid = 0;
    for (const o of rows) {
      const r = isConfigured(env)
        ? await verifyAndApply(ctx, {
            ref: o.public_ref,
            orderNsu: o.order_nsu,
            transactionNsu: o.transaction_nsu,
            slug: o.invoice_slug,
            source: "reconcile",
          })
        : { ok: false };
      if (r.paid) {
        paid++;
        continue;
      }
      if (r.ok || !isConfigured(env)) {
        const u = await db.update(
          "orders",
          { id: "eq." + o.id, payment_status: "eq.pending" },
          { payment_status: "expired", status: "expired" },
        );
        expired += u.length;
      }
    }
    await audit(ctx, a, "orders.reconcile_batch", "order", null, {
      checked: rows.length,
      expired,
      paid,
    });
    return json({ checked: rows.length, expired, paid });
  });
  adm("GET", "/settings", async () => {
    const s = await loadSettings(db, ALL_SETTING_KEYS);
    const { rows } = await db.select("pages", { order: "slug.asc" });
    return json({ settings: s, pages: rows });
  });
  adm("PUT", "/settings", async (ctx, _p, _u, a) => {
    const b = await readJson(ctx.request);
    const rows = [];
    for (const k of ALL_SETTING_KEYS)
      if (k in b) {
        let v = String(b[k] ?? "").trim();
        if (k === "combos_json") v = normCombos(v);
        if (v.length > (LONG_SETTING_KEYS.includes(k) ? 3500 : 1000))
          throw bad(`${k} longo demais.`);
        if (k === "whatsapp_number" && v && !/^\d{10,15}$/.test(v))
          throw bad("WhatsApp: use só dígitos com DDI (ex.: 5511999999999).");
        if (k === "instagram_url" && v && !/^https:\/\//.test(v))
          throw bad("URL do Instagram deve começar com https://");
        if (k.startsWith("alert_") && !/^\d{1,4}$/.test(v))
          throw bad(`${k} deve ser número.`);
        if (k === "combo_enabled" && !/^[01]$/.test(v))
          throw bad("combo_enabled inválido.");
        if (
          (k.startsWith("sec_") || k === "popup_enabled") &&
          !/^[01]$/.test(v)
        )
          throw bad(`${k} inválido.`);
        if (/^combo_(qty|unit_cents|price_cents)$/.test(k) && !/^\d{1,8}$/.test(v))
          throw bad(`${k} deve ser número.`);
        rows.push({ key: k, value: v, updated_at: now().toISOString() });
      }
    if (b.combo_enabled === "1") {
      const q = Number(b.combo_qty),
        u = Number(b.combo_unit_cents),
        p = Number(b.combo_price_cents);
      if (!(Number.isInteger(q) && q >= 2 && q <= 10 && u > 0 && p > 0 && p < q * u))
        throw bad(
          "Combo inválido: o preço do combo deve ser menor que quantidade × preço unitário.",
        );
    }
    if (rows.length) await db.upsert("store_settings", rows, "key");
    await audit(ctx, a, "settings.update", "settings", null, {
      keys: rows.map((r) => r.key),
    });
    return json({ ok: true });
  });

  // ----- Cupons -----
  adm("GET", "/coupons", async () =>
    json((await db.select("coupons", { order: "created_at.desc" })).rows),
  );
  adm("POST", "/coupons", async (ctx, _p, _u, a) => {
    const b = await readJson(ctx.request, 1000);
    const code = String(b.code || "").trim().toUpperCase();
    if (!/^[A-Z0-9]{3,20}$/.test(code))
      throw bad("Código: 3 a 20 letras/números, sem espaços.");
    const percent = int(b.percent, "Desconto", { min: 1, max: 90, required: true });
    const expires_at = b.expires_at ? isoDate(b.expires_at, "Validade") : null;
    if (expires_at && Date.parse(expires_at) <= now().getTime()) throw bad("A validade deve ser futura.");
    try {
      await db.insert("coupons", [{ code, percent, expires_at }]);
    } catch (e) {
      if (e.code === "23505")
        throw new HttpError(409, "conflict", "Esse cupom já existe.");
      throw e;
    }
    await audit(ctx, a, "coupon.create", "coupon", code, { percent });
    return json({ ok: true }, 201);
  });
  adm("DELETE", "/coupons/:code", async (ctx, { code }, _u, a) => {
    if (!/^[A-Z0-9]{3,20}$/.test(code)) throw bad("Cupom inválido.");
    await db.remove("coupons", { code: "eq." + code });
    await audit(ctx, a, "coupon.delete", "coupon", code, null);
    return json({ ok: true });
  });

  // ----- Mais vendidos (escolhidos pelo admin) -----
  adm("GET", "/bestsellers", async () =>
    json(
      (
        await db.select("products", {
          filters: { archived_at: "is.null", is_active: "eq.true" },
          order: "name.asc",
          limit: 500,
          select: "id,name,platform,is_bestseller,bestseller_pos",
        })
      ).rows,
    ),
  );
  adm("PUT", "/bestsellers", async (ctx, _p, _u, a) => {
    const b = await readJson(ctx.request, 20000);
    const ids = [
      ...new Set(
        Array.isArray(b.ids) ? b.ids.slice(0, 40).map((x) => uuid(x)) : [],
      ),
    ];
    await db.update(
      "products",
      { is_bestseller: "eq.true" },
      { is_bestseller: false, bestseller_pos: 0 },
    );
    for (let i = 0; i < ids.length; i++)
      await db.update(
        "products",
        { id: "eq." + ids[i] },
        { is_bestseller: true, bestseller_pos: i + 1 },
      );
    await audit(ctx, a, "bestsellers.update", "products", null, {
      count: ids.length,
    });
    return json({ ok: true, count: ids.length });
  });

  adm("PUT", "/pages/:slug", async (ctx, { slug }, _u, a) => {
    if (!/^[a-z-]{2,40}$/.test(slug)) throw bad("Página inválida.");
    const b = await readJson(ctx.request, 30_000);
    await db.upsert(
      "pages",
      [
        {
          slug,
          title: str(b.title, "Título", { min: 2, max: 120, required: true }),
          body: str(b.body, "Texto", { max: 20000 }) || "",
          updated_at: now().toISOString(),
        },
      ],
      "slug",
    );
    await audit(ctx, a, "page.update", "page", slug, null);
    return json({ ok: true });
  });
  adm("GET", "/audit", async (ctx, _p, url) => {
    const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
    const { rows, count } = await db.select("audit_log", {
      order: "created_at.desc",
      limit: 30,
      offset: (page - 1) * 30,
      count: true,
    });
    return json({ items: rows, total: count ?? rows.length, page });
  });

  // ---------- Afiliados ----------
  const AFF_RE = /^[a-z0-9-]{3,30}$/;
  const spDay = (iso) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date(iso));
  const pctOf = (v) => { const n = Number(v); if (!Number.isFinite(n) || n < 0.01 || n > 90) throw bad("Porcentagem: de 0,01 a 90."); return Math.round(n * 100) / 100; };
  const affDup = (e) => { if (e.code === "23505") throw new HttpError(409, "conflict", "Esse código ou usuário já é afiliado."); throw e; };
  const affOrders = (filters, select) =>
    db.select("orders", { filters: { affiliate_id: "not.is.null", payment_status: "eq.paid", is_test: "eq.false", ...filters }, select, limit: 5000 }).then((r) => r.rows);

  R("GET", "/api/affiliate/me", "user", async (ctx) => {
    const u = await requireUser(ctx);
    const { rows } = await db.select("affiliates", { filters: { user_id: "eq." + u.id }, limit: 1 });
    const a = rows[0];
    if (!a) throw new HttpError(404, "not_found", "Você não é afiliado.");
    const os = await affOrders({ affiliate_id: "eq." + a.id }, "affiliate_cents,paid_at");
    const month = spDay(now().toISOString()).slice(0, 7);
    const days = new Map();
    let total = 0, mon = 0;
    for (const o of os) {
      total += o.affiliate_cents;
      const d = spDay(o.paid_at);
      if (d.startsWith(month)) mon += o.affiliate_cents;
      const x = days.get(d) || { sales: 0, cents: 0 };
      x.sales++; x.cents += o.affiliate_cents; days.set(d, x);
    }
    const series = [];
    for (let i = 29; i >= 0; i--) { const d = spDay(new Date(now().getTime() - i * 864e5).toISOString()); series.push({ d, ...(days.get(d) || { sales: 0, cents: 0 }) }); }
    return json({
      code: a.code, percent: Number(a.percent), active: a.is_active,
      link: `${env.APP_BASE_URL.replace(/\/$/, "")}/?ref=${a.code}`,
      sales: os.length, commission_cents: total, month_commission_cents: mon, series,
    });
  });

  adm("GET", "/affiliates", async (ctx, _p, url) => {
    const from = isoDate(url.searchParams.get("from") || "2020-01-01T00:00:00Z", "from");
    const to = url.searchParams.get("to") ? isoDate(url.searchParams.get("to"), "to") : now().toISOString();
    const { rows: affs } = await db.select("affiliates", { order: "created_at.desc", limit: 500 });
    const os = await affOrders({ paid_at: "gte." + from, and: `(paid_at.lt.${to})` }, "affiliate_id,total_cents,affiliate_cents");
    const m = new Map();
    for (const o of os) { const x = m.get(o.affiliate_id) || { sales: 0, revenue_cents: 0, commission_cents: 0 }; x.sales++; x.revenue_cents += o.total_cents; x.commission_cents += o.affiliate_cents; m.set(o.affiliate_id, x); }
    const items = affs.map((a) => ({ ...a, percent: Number(a.percent), ...(m.get(a.id) || { sales: 0, revenue_cents: 0, commission_cents: 0 }) }));
    const sum = (k) => items.reduce((s, i) => s + i[k], 0);
    return json({ items, totals: { sales: sum("sales"), revenue_cents: sum("revenue_cents"), commission_cents: sum("commission_cents") } });
  });
  adm("POST", "/affiliates", async (ctx, _p, _u, a) => {
    const b = await readJson(ctx.request, 1000);
    const email = str(b.email, "E-mail", { max: 200, required: true }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad("E-mail inválido.");
    const percent = pctOf(b.percent);
    const code = b.code ? slugify(b.code) : randomRef("", 6).toLowerCase();
    if (!AFF_RE.test(code)) throw bad("Código: 3 a 30 letras minúsculas, números ou hífen.");
    const uid = await db.rpc("find_user_by_email", { p_email: email });
    if (!uid) throw new HttpError(404, "not_found", "Nenhum usuário com esse e-mail. A pessoa precisa criar a conta antes.");
    let row;
    try { [row] = await db.insert("affiliates", [{ user_id: uid, email, code, percent }]); } catch (e) { affDup(e); }
    await audit(ctx, a, "affiliate.create", "affiliate", row.id, { code, percent });
    return json(row, 201);
  });
  adm("PATCH", "/affiliates/:id", async (ctx, { id }, _u, a) => {
    uuid(id);
    const b = await readJson(ctx.request, 1000), o = {};
    if ("percent" in b) o.percent = pctOf(b.percent);
    if ("code" in b) { const c = slugify(b.code); if (!AFF_RE.test(c)) throw bad("Código: 3 a 30 letras minúsculas, números ou hífen."); o.code = c; }
    if ("is_active" in b) o.is_active = bool(b.is_active);
    if (!Object.keys(o).length) throw bad("Nada para atualizar.");
    let r;
    try { [r] = await db.update("affiliates", { id: "eq." + id }, o); } catch (e) { affDup(e); }
    if (!r) throw new HttpError(404, "not_found", "Afiliado não encontrado.");
    await audit(ctx, a, "affiliate.update", "affiliate", id, o);
    return json(r);
  });

  return async function handle(request) {
    const url = new URL(request.url);
    try {
      if (
        !env.SUPABASE_URL ||
        !env.SUPABASE_SERVICE_ROLE_KEY ||
        !env.SUPABASE_ANON_KEY
      )
        throw new HttpError(503, "not_configured", "Servidor não configurado.");
      if (request.method === "OPTIONS")
        return new Response(null, { status: 204 });
      for (const r of routes) {
        if (r.method !== request.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const ctx = { request, env, db, fetch: fetchImpl, now, url };
        return await r.fn(ctx, m.groups || {}, url);
      }
      throw new HttpError(404, "not_found", "Rota não encontrada.");
    } catch (e) {
      if (e instanceof HttpError)
        return json(
          { error: e.code, message: e.message, ...(e.extra || {}) },
          e.status,
        );
      console.error("internal_error", e?.code || e?.message?.slice(0, 80)); // sem stack/segredos
      return json(
        {
          error: "internal",
          message: "Erro interno. Tente novamente em instantes.",
        },
        500,
      );
    }
  };
}
export { getUser, logEvent, UUID_RE };