// Aplica as melhorias v4. Uso (raiz do projeto): node scripts/apply-melhorias.mjs
// Confere TODOS os trechos antes de gravar (cada um deve existir exatamente 1x). Cria .bak. Seguro rodar de novo.
import { readFileSync, writeFileSync, copyFileSync, existsSync, appendFileSync } from 'node:fs';

const S = String.raw;
// string -> regex tolerante a espaços/quebras de linha
const T = s => new RegExp(s.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*'));

// ---------------- shop.js ----------------
const SHOP_HELPERS = S`const BANNERS = [
  ["/assets/banner.webp", "/produtos", "StoreX Games: o mascote em um trono de terno roxo, com controle e dinheiro. Jogos, assinaturas e serviços digitais."],
  ["/assets/banner-assinaturas.webp", "/categoria/packs-assinaturas", "Assinaturas: YouTube Premium, Netflix, HBO Max, ChatGPT, Paramount+, Prime Video e Gemini."],
  ["/assets/banner-gta6.webp", "/categoria/jogos-videogames", "GTA VI para Xbox Series X|S a partir de R$ 49,99."],
  ["/assets/banner-cursos.webp", "/categoria/packs-assinaturas", "Cursos famosos: marketing digital, vendas e finanças, com acesso imediato."],
];
function bannerCarousel() {
  const slides = BANNERS.map(([src, href, alt], i) =>
    a(href, { class: "bn-slide" + (i ? "" : " on"), tabindex: i ? "-1" : null, "aria-hidden": i ? "true" : null },
      h("img", { src, alt, width: 1000, height: 549, decoding: "async", fetchpriority: i ? null : "high" })));
  const box = h("div", { class: "bn" }, slides);
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    let cur = 0, paused = false;
    for (const [ev, v] of [["pointerenter", true], ["pointerleave", false], ["focusin", true], ["focusout", false]])
      box.addEventListener(ev, () => (paused = v));
    const t = setInterval(() => {
      if (!box.isConnected) return clearInterval(t);
      if (paused || document.hidden) return;
      slides[cur].classList.remove("on"); slides[cur].setAttribute("aria-hidden", "true"); slides[cur].tabIndex = -1;
      cur = (cur + 1) % slides.length;
      slides[cur].classList.add("on"); slides[cur].removeAttribute("aria-hidden"); slides[cur].tabIndex = 0;
    }, 4000);
  }
  return box;
}
// Descrição recolhida (~7 linhas) com "Ver mais / Ver menos"; o botão só aparece se houver o que expandir.
function collapsible(text) {
  const box = h("div", { class: "clamp" }, text.split("\n").filter(Boolean).map((t) => h("p", {}, t)));
  const btn = h("button", { class: "link", type: "button", hidden: true, "aria-expanded": "false",
    onclick: () => { const o = box.classList.toggle("open"); btn.textContent = o ? "Ver menos" : "Ver mais"; btn.setAttribute("aria-expanded", String(o)); } }, "Ver mais");
  requestAnimationFrame(() => { btn.hidden = box.scrollHeight <= box.clientHeight + 2; });
  return h("div", {}, box, btn);
}
// "Leve também" compacto (linha: miniatura, nome, selo de desconto, preço, botão +).
function upsellRow(p) {
  const max = Math.min(p.max_per_order || 1, p.track_stock ? p.stock || 0 : 10), pct = off(p);
  return h("div", { class: "up-row" },
    imgOrPlaceholder(p.image_url, "", "thumb sm"),
    h("div", { class: "up-info" }, a("/produto/" + p.slug, {}, p.name), pct > 0 && h("span", { class: "bdg bdg-off" }, pct + "% OFF"), priceBlock(p)),
    h("button", { class: "btn btn-sm btn-primary", type: "button", "aria-label": "Adicionar " + p.name, onclick: () => { addToCart(p.id, 1, max); setTimeout(cart, 200); } }, icon("plus", { size: 18 })));
}
// "Você também pode gostar": 4 produtos aleatórios (exceto o atual) no fim da página do produto.
async function youMayLike(p) {
  const root = $(".pdp");
  if (!root) return;
  try {
    const r = await api("/api/products?pageSize=48&available=1", { auth: false });
    const pool = r.items.filter((x) => x.id !== p.id);
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    const pick = pool.slice(0, 4);
    if (!pick.length || !root.isConnected) return;
    const s = h("section", { class: "more-like" }, h("h2", {}, "Você também pode gostar"), h("div", { class: "grid" }, pick.map(productCard)));
    root.append(s); observeReveal(s);
  } catch { /* opcional */ }
}
export async function product(slug) {`;

// ---------------- admin.js ----------------
const ADMIN_PROMOS = S`// ---------- Promoções ----------
async function promosPage(path) {
  const out = h('div', {}, loading()), box = h('div'), res = h('div'), q = h('input', { type: 'search', placeholder: 'Buscar produto para promover', 'aria-label': 'Buscar produto' });
  const toIso = v => new Date(v).toISOString(), local = iso => { const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
  const st = p => { const n = Date.now(); return p.promo_ends_at && Date.parse(p.promo_ends_at) <= n ? 'Expirada' : p.promo_starts_at && Date.parse(p.promo_starts_at) > n ? 'Agendada' : 'Ativa'; };
  shell(path, h('h1', {}, 'Promoções'), h('p', { class: 'note' }, 'O preço promocional aparece em amarelo na loja até a data final e depois volta ao normal sozinho.'), box,
    h('h2', {}, 'Nova promoção'), h('form', { class: 'row', onsubmit: e => { e.preventDefault(); search(); } }, q, h('button', { class: 'btn', type: 'submit' }, 'Buscar')), res, h('h2', {}, 'Promoções cadastradas'), out);
  function edit(p) {
    const price = h('input', { type: 'number', step: '0.01', min: '0.01', required: true, value: p.promo_price_cents ? (p.promo_price_cents / 100).toFixed(2) : '' });
    const end = h('input', { type: 'datetime-local', required: true, value: p.promo_ends_at ? local(p.promo_ends_at) : '' });
    const start = h('input', { type: 'datetime-local', value: p.promo_starts_at ? local(p.promo_starts_at) : '' });
    box.replaceChildren(h('form', { class: 'form card', onsubmit: async e => {
      e.preventDefault(); const c = Math.round(Number(price.value) * 100);
      if (c >= p.price_cents) return toast('A promoção deve ser menor que o preço normal (' + money(p.price_cents) + ').', 'err');
      if (Date.parse(toIso(end.value)) <= Date.now()) return toast('A data final deve ser futura.', 'err');
      try { await api('/api/admin/products/' + p.id, { method: 'PATCH', body: { promo_price_cents: c, promo_starts_at: start.value ? toIso(start.value) : null, promo_ends_at: toIso(end.value) } }); toast('Promoção salva.'); box.replaceChildren(); res.replaceChildren(); load(); } catch (er) { toast(er.message, 'err'); }
    } }, h('h3', {}, p.name + ' (preço normal ' + money(p.price_cents) + ')'), field('Preço promocional (R$)', price), field('Início (opcional)', start, 'Vazio = começa agora.'), field('Termina em', end),
      h('div', { class: 'row' }, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Salvar promoção'), h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => box.replaceChildren() }, 'Cancelar'))));
  }
  async function search() { try { const r = await api('/api/admin/products?page=1&q=' + encodeURIComponent(q.value)); res.replaceChildren(r.items.length ? h('ul', {}, r.items.slice(0, 10).map(p => h('li', { class: 'row' }, h('span', {}, p.name + ' · ' + money(p.price_cents)), h('button', { class: 'btn btn-sm', type: 'button', onclick: () => edit(p) }, 'Promover')))) : empty('Nenhum produto encontrado.')); } catch (e) { res.replaceChildren(errorBox(e.message)); } }
  async function load(pg = 1) {
    try {
      const r = await api('/api/admin/products?promo=1&page=' + pg);
      out.replaceChildren(tbl(['Produto', 'Normal', 'Promoção', 'Até', 'Status', ''], r.items.map(p => h('tr', {}, h('td', {}, p.name), h('td', {}, money(p.price_cents)), h('td', {}, money(p.promo_price_cents)), h('td', {}, p.promo_ends_at ? fmtDate(p.promo_ends_at) : 'Sem prazo'), h('td', {}, st(p)),
        h('td', {}, h('div', { class: 'row' }, h('button', { class: 'btn btn-sm', type: 'button', onclick: () => edit(p) }, 'Editar'),
          h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: async () => { if (!confirm('Encerrar a promoção de ' + p.name + '?')) return; try { await api('/api/admin/products/' + p.id, { method: 'PATCH', body: { promo_price_cents: null, promo_starts_at: null, promo_ends_at: null } }); load(pg); } catch (er) { toast(er.message, 'err'); } } }, 'Encerrar')))))), pager({ ...r, pageSize: 20 }, load));
    } catch (e) { out.replaceChildren(errorBox(e.message, () => load(pg))); }
  }
  load();
}

async function settingsPage(path) {`;

const ROUTES = S`  adm("GET", "/orders/unseen", async () => {
    const s = await loadSettings(db, ["admin_orders_seen_at"]);
    const { count } = await db.select("orders", { filters: { payment_status: "eq.paid", is_test: "eq.false", paid_at: "gt." + (s.admin_orders_seen_at || "1970-01-01T00:00:00.000Z") }, select: "id", limit: 1, count: true });
    return json({ count: count ?? 0 });
  });
  adm("POST", "/orders/seen", async () => {
    await db.upsert("store_settings", [{ key: "admin_orders_seen_at", value: now().toISOString(), updated_at: now().toISOString() }], "key");
    return json({ ok: true });
  });
  adm("GET", "/orders/export.csv",`;

const APP_DOT = S`setAcct(); let isAdm = null;
  const refreshDot = async () => {
    if (!isLoggedIn()) { dot.hidden = true; return; }
    if (isAdm === false) return;
    try {
      if (isAdm === null) isAdm = (await api('/api/me')).isAdmin;
      if (!isAdm) { dot.hidden = true; return; }
      const r = await api('/api/admin/orders/unseen'); dot.hidden = !r.count;
      acct.setAttribute('aria-label', r.count ? 'Minha conta (novas vendas)' : 'Minha conta');
    } catch { /* tenta de novo na próxima */ }
  };
  onAuth(() => { setAcct(); isAdm = null; refreshDot(); });
  window.addEventListener('route', refreshDot); window.addEventListener('adm-seen', () => { dot.hidden = true; });
  setInterval(() => { if (!document.hidden) refreshDot(); }, 60000); refreshDot();`;

const CSS = S`
/* ===== melhorias v4 ===== */
.clamp{max-height:11em;overflow:hidden}.clamp.open{max-height:none}
.pdp .more-like{grid-column:1/-1;margin-top:18px}
.price strong.promo{color:var(--gold)}
.notif-dot{position:absolute;top:-4px;right:-4px;width:12px;height:12px;border-radius:50%;background:var(--err);box-shadow:0 0 0 2px var(--bg),0 0 10px var(--err)}
.notif-dot[hidden]{display:none}
.frame .bn{position:relative;aspect-ratio:1000/549;overflow:hidden;border-radius:21px}
.bn-slide{position:absolute;inset:0;display:block;opacity:0;visibility:hidden;transition:opacity .8s var(--ease),visibility .8s}
.bn-slide.on{opacity:1;visibility:visible}
.frame .bn img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:0}
.up-list{display:grid;gap:8px;max-width:760px}
.up-row{display:flex;align-items:center;gap:12px;padding:8px 10px;border:1px solid var(--line2);border-radius:var(--r);background:rgba(255,255,255,.04)}
.up-row .thumb.sm{width:56px;border-radius:10px}
.up-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;align-items:flex-start}
.up-info>a{color:var(--t);font-weight:700;font-size:.88rem;text-decoration:none;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.up-info .price strong{font-size:.95rem}
.up-row .btn{min-width:40px;padding:6px 10px}
/* rolagem: entrada suave e escalonada dos cards */
.pcard.reveal.in{animation:rise .7s var(--ease) var(--d,0s) backwards}
.rail-track .pcard.reveal.in{animation:none}
.grid>.pcard:nth-child(4n+2){--d:.07s}.grid>.pcard:nth-child(4n+3){--d:.14s}.grid>.pcard:nth-child(4n+4){--d:.21s}
`;

// ---------------- plano ----------------
const plan = [
  { file: 'public/js/shop.js', done: 'function bannerCarousel', edits: [
    { re: T('export async function product(slug) {'), to: SHOP_HELPERS },
    { re: /p\.long_description\s*\.split\("\\n"\)\s*\.filter\(Boolean\)\s*\.map\(\(t\) => h\("p", \{\}, t\)\)/, to: 'collapsible(p.long_description)' },
    { re: T('h("strong", {}, money(p.promo_active_cents))'), to: 'h("strong", { class: "promo" }, money(p.promo_active_cents))' },
    { re: T('} catch (e) { setPage("Produto não encontrado"'), to: 'youMayLike(p);\n  } catch (e) {\n    setPage("Produto não encontrado"' },
    { re: /\.map\(\(p\) => \{\s*const c = productCard\(p\);[\s\S]*?return c;\s*\}\)/, to: '.map(upsellRow)' },
    { re: T('h("div", { class: "grid" }, more)'), to: 'h("div", { class: "up-list" }, more)' },
    { re: T('{ class: "section wrap" }'), to: '{ class: "section wrap reveal" }' },
    { re: T('const [b, f, n] = await Promise.all(['), to: 'const [pr, b, f, n] = await Promise.all([\n    on("sec_promo") ? strip("Promoções", "Ofertas por tempo limitado", "promo=1", "/produtos?promo=1") : null,' },
    { re: T('sx.append(...[b, f, n].filter(Boolean))'), to: 'sx.append(...[pr, b, f, n].filter(Boolean))' },
    { re: /h\("img", \{\s*src: "\/assets\/banner\.webp",[\s\S]*?fetchpriority: "high",?\s*\}\)/, to: 'bannerCarousel()' },
  ] },
  { file: 'public/js/admin.js', done: 'async function promosPage', edits: [
    { re: T("['/admin/cupons', 'Cupons', 'tag'],"), to: "['/admin/cupons', 'Cupons', 'tag'], ['/admin/promocoes', 'Promoções', 'tag']," },
    { re: T("if (path === '/admin/cupons') return couponsPage(path);"), to: "if (path === '/admin/cupons') return couponsPage(path);\n  if (path === '/admin/promocoes') return promosPage(path);" },
    { re: T('async function settingsPage(path) {'), to: ADMIN_PROMOS },
    { re: T("pc = h('input', { type: 'number', min: 1, max: 90, value: 5 });"), to: "pc = h('input', { type: 'number', min: 1, max: 90, value: 5 }), exp = h('input', { type: 'datetime-local' });" },
    { re: T('body: { code: code.value, percent: Number(pc.value) }'), to: "body: { code: code.value, percent: Number(pc.value), expires_at: exp.value ? new Date(exp.value).toISOString() : null }" },
    { re: T("field('Desconto (%)', pc),"), to: "field('Desconto (%)', pc), field('Válido até (opcional)', exp, 'Vazio = sem prazo.')," },
    { re: T("tbl(['Código', 'Desconto', ''], rows.map(c => h('tr', {}, h('td', {}, c.code), h('td', {}, c.percent + '%'),"), to: "tbl(['Código', 'Desconto', 'Validade', ''], rows.map(c => h('tr', {}, h('td', {}, c.code), h('td', {}, c.percent + '%'), h('td', {}, c.expires_at ? fmtDate(c.expires_at) + (Date.parse(c.expires_at) < Date.now() ? ' (expirado)' : '') : 'Sem prazo')," },
    { re: T("['sec_bestseller', 'sec_featured', 'sec_new', 'sec_how', 'sec_faq', 'popup_enabled']"), to: "['sec_promo', 'sec_bestseller', 'sec_featured', 'sec_new', 'sec_how', 'sec_faq', 'popup_enabled']" },
    { re: T("h('label', { class: 'check' }, sec.sec_bestseller, ' Mais vendidos'),"), to: "h('label', { class: 'check' }, sec.sec_promo, ' Promoções'), h('label', { class: 'check' }, sec.sec_bestseller, ' Mais vendidos')," },
    { re: T('async function orders(path) {'), to: "async function orders(path) {\n  api('/api/admin/orders/seen', { method: 'POST' }).then(() => window.dispatchEvent(new Event('adm-seen'))).catch(() => {});" },
  ] },
  { file: 'public/js/app.js', done: 'const refreshDot', edits: [
    { re: T("const acct = a('/entrar', { class: 'icon-btn', 'aria-label': 'Minha conta' }, icon('user', { size: 22 }), acctLabel);"), to: "const dot = h('span', { class: 'notif-dot', hidden: true, 'aria-hidden': 'true' }); const acct = a('/entrar', { class: 'icon-btn', 'aria-label': 'Minha conta' }, icon('user', { size: 22 }), acctLabel, dot);" },
    { re: T('setAcct(); onAuth(setAcct);'), to: APP_DOT },
  ] },
  { file: 'server/lib/settings.js', done: "'sec_promo'", edits: [
    { re: T("'sec_bestseller',"), to: "'sec_bestseller', 'sec_promo'," },
  ] },
  { file: 'server/lib/orders.js', done: 'Cupom expirado', edits: [
    { re: /const \{ rows \} = await ctx\.db\.select\("orders", \{\s*filters: \{ user_id: "eq\." \+ user\.id, payment_status: "in\.\(paid,pending\)" \},[\s\S]*?primeira compra\.",?\s*\);\s*return \{ code: cr\[0\]\.code/,
      to: 'if (cr[0].expires_at && Date.parse(cr[0].expires_at) <= ctx.now().getTime())\n    throw new HttpError(422, "coupon", "Cupom expirado.");\n  return { code: cr[0].code' },
  ] },
  { file: 'server/router.js', done: 'orders/unseen', edits: [
    { re: T('if (q.get("bestseller") === "1") f.is_bestseller = "eq.true";'), to: 'if (q.get("bestseller") === "1") f.is_bestseller = "eq.true";\n  if (q.get("promo") === "1") f.promo_active_cents = "not.is.null";' },
    { re: T('"id,slug,name,platform,price_cents,promo_price_cents,is_active,is_featured,track_stock,stock,category_id"'), to: '"id,slug,name,platform,price_cents,promo_price_cents,promo_starts_at,promo_ends_at,is_active,is_featured,track_stock,stock,category_id"' },
    { re: T('if (q.get("active") === "0") f.is_active = "eq.false";'), to: 'if (q.get("active") === "0") f.is_active = "eq.false";\n    if (q.get("promo") === "1") f.promo_price_cents = "not.is.null";' },
    { re: /try \{\s*await db\.insert\("coupons", \[\{ code, percent \}\]\);/, to: 'const expires_at = b.expires_at ? isoDate(b.expires_at, "Validade") : null;\n    if (expires_at && Date.parse(expires_at) <= now().getTime()) throw bad("A validade deve ser futura.");\n    try {\n      await db.insert("coupons", [{ code, percent, expires_at }]);' },
    { re: T('adm("GET", "/orders/export.csv",'), to: ROUTES },
  ] },
];

// 1) confere tudo antes de gravar
const out = []; let failed = false;
for (const p of plan) {
  if (!existsSync(p.file)) { console.error('NÃO ACHEI', p.file, '- rode na raiz do projeto'); failed = true; continue; }
  let src = readFileSync(p.file, 'utf8');
  if (src.includes(p.done)) { console.log('já aplicado:', p.file); continue; }
  for (const e of p.edits) {
    const n = [...src.matchAll(new RegExp(e.re.source, 'g'))].length;
    if (n !== 1) { console.error(`ERRO em ${p.file}: trecho ${String(e.re).slice(0, 90)}... encontrado ${n}x (esperado 1).`); failed = true; src = null; break; }
    src = src.replace(e.re, () => e.to);
  }
  if (src !== null) out.push([p.file, src]);
}
if (failed) { console.error('\nNada foi alterado. Me envie esta saída.'); process.exit(1); }
// 2) grava
for (const [f, s] of out) { copyFileSync(f, f + '.bak'); writeFileSync(f, s); console.log('alterado:', f, '(backup .bak)'); }
const css = 'public/css/style.css';
if (!readFileSync(css, 'utf8').includes('melhorias v4')) { copyFileSync(css, css + '.bak'); appendFileSync(css, CSS); console.log('alterado:', css); }
console.log('\nOK. Rode a migração 012 no Supabase, depois: npm test');
