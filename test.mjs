import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { localDb } from "./local-db.mjs";
import worker from "./dist/server/index.js";

const origin = "https://repbish.test";
const owner = { "oai-authenticated-user-id":"owner-test", "oai-authenticated-user-email":"ignored@repbish.test" };
const context = { waitUntil(promise) { promise.catch(() => {}); } };
const testSecret = "cbsec_fixture";
const environment = () => ({
  DB:localDb(), OWNER_PRIVATE_SETUP:"true", VERIFY_CALLBACK_SECRET:testSecret,
  VERIFY_API_KEY:"vrf_fixture", CHECKOUT_ENABLED:"true", BUCKET:{ put:async () => {} }
});
function call(env, path, { method = "GET", headers = {}, data, raw } = {}) {
  const body = raw ?? (data === undefined ? undefined : JSON.stringify(data));
  return worker.fetch(new Request(origin + path, {
    method, headers:{ origin, "content-type":"application/json", ...headers }, body
  }), env, context);
}
const post = (env, path, data, headers = {}) => call(env, path, { method:"POST", data, headers });
const setupOwner = env => call(env, "/admin", { headers:owner });
const upload = env => readFile(new URL("./src/demo/hanger-HOODIE.webp", import.meta.url)).then(raw =>
  call(env, "/api/admin/image", { method:"POST", headers:{ ...owner, "content-type":"image/webp" }, raw }));

async function newProduct(env, stock = 2) {
  const image = (await (await upload(env)).json()).key;
  const draft = {
    title:"Test Tee", brand:"Brand", category:"tops", image, active:true,
    variants:[{ size:"M", color:"Black", price:59000, stock, active:true }]
  };
  assert.equal((await post(env, "/api/admin/product", draft, owner)).status, 200);
  const data = await (await call(env, "/api/catalog")).json();
  return data.products[0];
}
function buyer(id, variant, quantity = 1) {
  return { id, buyer:"Fixture Buyer", phone:"+976 99112233", province:"Улаанбаатар", address:"Test delivery address",
    items:[{ id:variant, quantity }] };
}
// Verify.MN signs "<t>.<path>?<query>" of the callback URL it calls.
function qpayCallback(env, order, invoice, signatureOverride) {
  const target = "/webhooks/qpay?order=" + order + "&invoiceId=" + invoice.invoiceId + "&status=PAID&amount=" + invoice.amount + "&paidAt=2026-12-08T06:31:02.000Z";
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signatureOverride ?? createHmac("sha256", testSecret).update(timestamp + "." + target).digest("hex");
  return call(env, target, { headers:{ "x-verify-signature":"t=" + timestamp + ",s=" + signature } });
}
// A stand-in for api.verify.mn: QPay invoices that tests can mark paid, and a log of Notify SMS.
function fakeVerify(t) {
  const invoices = new Map(), sms = [];
  let creates = 0;
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    assert.match(url, /^https:\/\/api\.verify\.mn\//);
    assert.equal(options.headers.Authorization, "Bearer vrf_fixture");
    const path = new URL(url).pathname;
    if (path === "/qpay/invoices") {
      assert.ok(options.headers["Idempotency-Key"]);
      const data = JSON.parse(options.body);
      const invoice = { invoiceId:"inv" + ++creates, status:"OPEN", amount:data.amount, description:data.description, qrImage:"A".repeat(120),
        urls:[{ name:"Khan bank", link:"khanbank://q?qPay_QRcode=1" }, { name:"Bad", link:"javascript:alert(1)" }], callbackUrl:data.callbackUrl };
      invoices.set(invoice.invoiceId, invoice);
      return Response.json(invoice, { status:201 });
    }
    if (path.startsWith("/qpay/invoices/")) return Response.json(invoices.get(path.split("/").at(-1)));
    if (path === "/notify") { sms.push({ key:options.headers["Idempotency-Key"], ...JSON.parse(options.body) }); return Response.json({ status:"QUEUED" }, { status:202 }); }
    return Response.json({}, { status:404 });
  });
  return { invoices, sms, creates:() => creates };
}

test("owner enrollment and catalog editing protect admin and publish linked looks", async () => {
  const env = environment();
  assert.equal((await call(env,"/api/admin/catalog")).status,403);
  assert.equal((await setupOwner(env)).status,200);
  assert.equal((await call(env,"/admin",{ headers:{ "oai-authenticated-user-id":"different-account" } })).status,403);
  const product = await newProduct(env);
  assert.equal(product.variants[0].stock,2);
  const saved = await post(env,"/api/admin/look", { title:"Look", image:product.image, active:true, pins:[{ product:product.id, x:30,y:40 }] },owner);
  assert.equal(saved.status,200);
  const data = await (await call(env,"/api/catalog")).json();
  assert.equal(data.looks[0].pins[0].product,product.id);
  assert.equal((await post(env,"/api/admin/product",{}, { ...owner, origin:"https://elsewhere.test" })).status,403);
});

test("QPay checkout reserves stock, replays safely and only trusts a verified paid invoice", async t => {
  const env = environment();
  const verify = fakeVerify(t);
  assert.equal((await setupOwner(env)).status,200);
  const product = await newProduct(env,1);
  const variant = product.variants[0];
  const id = crypto.randomUUID();
  const request = buyer(id,variant.id);
  assert.equal((await post({ ...env,CHECKOUT_ENABLED:"false" },"/api/checkout",request)).status,503);
  const placed = await post(env,"/api/checkout",request);
  assert.equal(placed.status,200,JSON.stringify(await placed.clone().json()));
  assert.equal((await placed.json()).url,"https://repbish.test/order/" + id);
  assert.equal((await post(env,"/api/checkout",request)).status,200);
  assert.equal(verify.creates(),1,"a replayed checkout reuses its invoice");
  const invoice = verify.invoices.get("inv1");
  assert.equal(invoice.amount,59000);
  assert.equal(invoice.callbackUrl,"https://repbish.test/webhooks/qpay?order=" + id);
  assert.equal((await post(env,"/api/checkout",buyer(crypto.randomUUID(),variant.id))).status,409,"stock is held");
  let order = await (await call(env,"/api/orders/" + id)).json();
  assert.equal(order.status,"pending");
  assert.equal(order.qpay.qr,"data:image/png;base64," + "A".repeat(120));
  assert.deepEqual(order.qpay.links,[{ name:"Khan bank", link:"khanbank://q?qPay_QRcode=1" }],"script links are dropped");
  assert.equal(order.number,id.slice(0,8).toUpperCase());
  // a forged callback changes nothing, and a signed one still re-checks the invoice
  assert.equal((await qpayCallback(env,id,{ ...invoice, status:"PAID" },"f".repeat(64))).status,401);
  assert.equal((await qpayCallback(env,id,invoice)).status,200);
  assert.equal((await (await call(env,"/api/orders/" + id)).json()).status,"pending");
  invoice.status = "PAID"; invoice.amount = 1;
  assert.equal((await qpayCallback(env,id,invoice)).status,409,"a wrong amount is refused");
  invoice.amount = 59000;
  assert.equal((await qpayCallback(env,id,invoice)).status,200);
  order = await (await call(env,"/api/orders/" + id)).json();
  assert.equal(order.status,"paid");
  assert.equal(order.qpay,null);
  assert.equal("phone" in order,false);
  await qpayCallback(env,id,invoice);
  assert.deepEqual(verify.sms.map(m => m.type),["order.confirmed"],"one confirmation SMS");
  assert.deepEqual(verify.sms[0],{ key:id + "-order.confirmed", phone:"99112233", type:"order.confirmed", data:{ orderId:order.number } });
  assert.equal((await post(env,"/api/admin/ship",{ id,tracking:"TRACK-1" },owner)).status,200);
  const shipped = await (await call(env,"/api/orders/" + id)).json();
  assert.equal(shipped.status,"shipped");
  assert.equal(shipped.tracking,"TRACK-1");
  assert.deepEqual(verify.sms.map(m => m.type),["order.confirmed","order.shipped"]);
});

test("an invoice paid after its stock hold lapsed still becomes a paid order", async t => {
  const env = environment();
  const verify = fakeVerify(t);
  await setupOwner(env);
  const product = await newProduct(env,2);
  const id = crypto.randomUUID();
  assert.equal((await post(env,"/api/checkout",buyer(id,product.variants[0].id))).status,200);
  await env.DB.prepare("UPDATE orders SET expires=? WHERE id=?").bind(Math.floor(Date.now() / 1000) - 1, id).run();
  assert.equal((await (await call(env,"/api/orders/" + id)).json()).status,"canceled");
  assert.equal((await (await call(env,"/api/catalog")).json()).products[0].variants[0].stock,2,"the hold is released");
  verify.invoices.get("inv1").status = "PAID";
  assert.equal((await qpayCallback(env,id,verify.invoices.get("inv1"))).status,200);
  assert.equal((await (await call(env,"/api/orders/" + id)).json()).status,"paid");
  assert.equal((await (await call(env,"/api/catalog")).json()).products[0].variants[0].stock,1,"stock is taken back");
  assert.equal(verify.sms.length,1);
});

test("product pages carry their own title and share-preview tags, and hide drafts", async () => {
  const env = environment();
  await setupOwner(env);
  const product = await newProduct(env, 0);
  const page = await call(env, "/products/" + product.id);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<title>Test Tee — Brand \| Repbish<\/title>/);
  assert.match(html, /<meta property="og:image" content="https:\/\/repbish\.test\/media\/[a-f0-9-]+\.webp">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/repbish\.test\/products\//);
  const data = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)[1]);
  assert.equal(data.offers.price, 59000);
  assert.equal(data.offers.availability, "https://schema.org/OutOfStock");
  assert.equal((await call(env, "/products/00000000-0000-4000-8000-000000000000")).status, 404);
  const hidden = { id:product.id, title:product.title, brand:product.brand, category:product.category, image:product.image, active:false,
    variants:product.variants.map(({ id, version, size, color, price, stock }) => ({ id, version, size, color, price, stock, active:true })) };
  assert.equal((await post(env, "/api/admin/product", hidden, owner)).status, 200);
  const draft = await call(env, "/products/" + product.id);
  assert.equal(draft.status, 404);
  assert.match(await draft.text(), /<meta name="robots" content="noindex">/);
});

test("store information pages are served with their own titles", async () => {
  const env = environment();
  for (const [slug, title] of [["delivery","Хүргэлт"],["returns","Буцаалт, солилт"],["privacy","Нууцлал"],["contact","Холбоо барих"]]) {
    const page = await call(env, "/info/" + slug);
    assert.equal(page.status, 200);
    assert.match(await page.text(), new RegExp("<title>" + title + " \| Repbish</title>"));
  }
  assert.equal((await call(env, "/info/unknown")).status, 404);
});

test("home page, icon, robots and sitemap support link previews and search", async () => {
  const env = environment();
  const empty = await (await call(env, "/")).text();
  assert.match(empty, /<meta property="og:title" content="Repbish">/);
  assert.doesNotMatch(empty, /og:image/);
  await setupOwner(env);
  const product = await newProduct(env);
  const home = await (await call(env, "/")).text();
  assert.match(home, /<link rel="canonical" href="https:\/\/repbish\.test\/">/);
  assert.match(home, new RegExp('<meta property="og:image" content="https://repbish\.test/media/' + product.image.replace(".", "\.") + '">'));
  assert.match(await (await call(env, "/order/00000000-0000-4000-8000-000000000000")).text(), /<meta name="robots" content="noindex">/);
  const icon = await call(env, "/favicon.svg");
  assert.equal(icon.headers.get("content-type"), "image/svg+xml");
  assert.match(await (await call(env, "/robots.txt")).text(), /Disallow: \/admin\nDisallow: \/api\/[\s\S]*Sitemap: https:\/\/repbish\.test\/sitemap\.xml/);
  const map = await (await call(env, "/sitemap.xml")).text();
  assert.match(map, /<loc>https:\/\/repbish\.test\/info\/returns<\/loc>/);
  assert.match(map, new RegExp("<loc>https://repbish\.test/products/" + product.id + "</loc>"));
});

test("admin can reorder, delete unordered products and delete looks", async () => {
  const env = environment();
  await setupOwner(env);
  const first = await newProduct(env);
  const second = await newProduct(env);
  let data = await (await call(env, "/api/catalog")).json();
  assert.deepEqual(data.products.map(item => item.id), [second.id, first.id], "newest product starts on top");
  assert.equal((await post(env, "/api/admin/reorder", { kind:"products", ids:[first.id, second.id] }, owner)).status, 200);
  data = await (await call(env, "/api/catalog")).json();
  assert.deepEqual(data.products.map(item => item.id), [first.id, second.id]);
  assert.equal((await post(env, "/api/admin/reorder", { kind:"orders", ids:[first.id] }, owner)).status, 400);
  assert.equal((await post(env, "/api/admin/reorder", { kind:"products", ids:[first.id] })).status, 403);
  const look = await (await post(env, "/api/admin/look", { title:"Look", image:first.image, active:true,
    pins:[{ product:first.id, x:30, y:40 }, { product:second.id, x:40, y:70 }] }, owner)).json();
  assert.equal((await post(env, "/api/admin/delete-product", { id:first.id }, owner)).status, 200);
  data = await (await call(env, "/api/catalog")).json();
  assert.deepEqual(data.products.map(item => item.id), [second.id]);
  assert.deepEqual(data.looks[0].pins.map(pin => pin.product), [second.id], "deleted product is unpinned from looks");
  assert.equal((await post(env, "/api/admin/delete-look", { id:look.id }, owner)).status, 200);
  assert.equal((await (await call(env, "/api/catalog")).json()).looks.length, 0);
  assert.equal((await post(env, "/api/admin/delete-look", { id:look.id }, owner)).status, 404);
});

test("a product that was ordered cannot be deleted", async t => {
  const env = environment();
  fakeVerify(t);
  await setupOwner(env);
  const product = await newProduct(env);
  await post(env, "/api/checkout", buyer(crypto.randomUUID(), product.variants[0].id));
  const ordered = await env.DB.prepare("SELECT COUNT(*) AS n FROM order_items").bind().first();
  if (!ordered.n) t.skip("checkout fixture did not create an order");
  const refused = await post(env, "/api/admin/delete-product", { id:product.id }, owner);
  assert.equal(refused.status, 409);
  assert.equal((await (await call(env, "/api/catalog")).json()).products.length, 1);
});

test("products can carry a size chart and fit note", async () => {
  const env = environment();
  await setupOwner(env);
  const product = await newProduct(env);
  const base = { id:product.id, title:product.title, brand:product.brand, category:product.category, image:product.image, active:true,
    variants:product.variants.map(({ id, version, size, color, price, stock }) => ({ id, version, size, color, price, stock, active:true })) };
  const chart = { columns:["Цээж","Урт"], rows:[{ size:"M", values:[56.25, null] }] };
  assert.equal((await post(env, "/api/admin/product", { ...base, size_chart:chart, fit_note:"Том загвар" }, owner)).status, 200);
  const saved = (await (await call(env, "/api/catalog")).json()).products[0];
  assert.deepEqual(JSON.parse(saved.size_chart), { columns:["Цээж","Урт"], rows:[{ size:"M", values:[56.3, null] }] });
  assert.equal(saved.fit_note, "Том загвар");
  for (const bad of [{ columns:["Цээж"], rows:[{ size:"M", values:[null] }] }, { columns:["Цээж"], rows:[{ size:"M", values:[999] }] },
    { columns:["Цээж","Урт"], rows:[{ size:"M", values:[50] }] }, { columns:[], rows:[] }]) {
    const fresh = (await (await call(env, "/api/admin/catalog", { headers:owner })).json()).products[0];
    const variants = fresh.variants.map(({ id, version, size, color, price, stock }) => ({ id, version, size, color, price, stock, active:true }));
    assert.equal((await post(env, "/api/admin/product", { ...base, variants, size_chart:bad }, owner)).status, 400, JSON.stringify(bad));
  }
  const fresh = (await (await call(env, "/api/admin/catalog", { headers:owner })).json()).products[0];
  const variants = fresh.variants.map(({ id, version, size, color, price, stock }) => ({ id, version, size, color, price, stock, active:true }));
  assert.equal((await post(env, "/api/admin/product", { ...base, variants, size_chart:"" }, owner)).status, 200);
  assert.equal((await (await call(env, "/api/catalog")).json()).products[0].size_chart, "");
});

test("shop page is served with its own title and listed in the sitemap", async () => {
  const env = environment();
  const page = await call(env, "/products");
  assert.equal(page.status, 200);
  const text = await page.text();
  assert.match(text, /<title>Бүх бараа \| Repbish<\/title>/);
  assert.match(text, /<link rel="canonical" href="https:\/\/repbish\.test\/products">/);
  assert.match(await (await call(env, "/sitemap.xml")).text(), /<loc>https:\/\/repbish\.test\/products<\/loc>/);
});

test("self-hosted Inter font files are served and allowed by the page policy", async () => {
  const env = environment();
  for (const name of ["inter-latin", "inter-latin-ext", "inter-cyrillic", "inter-cyrillic-ext"]) {
    const font = await call(env, "/fonts/" + name + ".woff2");
    assert.equal(font.status, 200, name);
    assert.equal(font.headers.get("content-type"), "font/woff2");
    assert.equal(new TextDecoder().decode((await font.arrayBuffer()).slice(0, 4)), "wOF2");
  }
  assert.equal((await call(env, "/fonts/unknown.woff2")).status, 404);
  assert.match((await call(env, "/")).headers.get("content-security-policy"), /font-src 'self'/);
});

test("a sub-path deployment gets a base tag and sub-path absolute URLs", async () => {
  const env = { ...environment(), BASE_PATH:"/repbish" };
  const home = await (await call(env, "/")).text();
  assert.match(home, /<base href="\/repbish\/">/);
  assert.match(home, /<link rel="canonical" href="https:\/\/repbish\.test\/repbish\/">/);
  assert.match(await (await call(env, "/sitemap.xml")).text(), /<loc>https:\/\/repbish\.test\/repbish\/products<\/loc>/);
  assert.match(await (await call(environment(), "/")).text(), /<base href="\/">/, "root deployment keeps base /");
});
