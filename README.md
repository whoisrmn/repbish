# Repbish

Independent Mongolian storefront for sourced apparel. The customer-facing site uses plain HTML, CSS, and JavaScript. The server uses a Cloudflare Worker, D1 for catalog and orders, and R2 for images.

## Local development

Run with Node.js 24 or newer.

```sh
npm run build
npm test
npm run dev
```

The default URL is `http://127.0.0.1:4317/`. The admin is at `/admin`. The preview binds to loopback, uses a separate SQLite database and local image files under `.local/`, and keeps checkout disabled. An empty catalog displays clearly labeled, non-purchasable examples. Actual products come from the admin.

## Catalog and looks

- For each product, enter the source brand, product name, description, and category. Add one variant for each size and color, with an integer MNT price and stock count. Published products require a main image. For the rail, upload a transparent image with the whole hanger in view. A second front-facing photo is optional and appears on hover or keyboard focus.
- To publish a look, upload a full-body, head-to-toe photo of the model with a transparent background (PNG or WebP, portrait). The storefront lines looks up side by side on white, so photos with a background or a landscape frame look out of place; the admin warns about both. Then select one product at a time and click the image to place the pin. Pin placement is relative to the original image. A published look displays links to its published products.
- Products and looks show in the admin list in storefront order. Use ↑ ↓ to move one; the top item comes first on the rack and in Try the Look. New items start at the top. "Хуулбар үүсгэх" opens a draft copy with the same photos and sizes and no stock. "Устгах" permanently deletes a product (and unpins it from looks) only if it was never ordered; otherwise untick "Дэлгүүрт харуулах" to hide it.
- Under "Хэмжээний заавар", "Хэмжээнүүдээс хүснэгт үүсгэх" builds a measurement table (cm, measured flat) from the sizes entered above, with suggested columns for the category; rename columns as needed. Add an optional fit note. Products with a chart show a "Хэмжээний заавар" button next to the sizes on the product page and in the quick view.
- The Orders tab shows customer delivery details, payment status, and the items purchased. Mark a paid order shipped and enter a tracking reference if available.

## Hosting and payments

The build produces the Worker at `dist/server/index.js`. The hosting manifest declares the `DB` and `BUCKET` bindings. All five migrations in `drizzle/` (0001–0005) must be applied in order. 0003 adds the display order for products and looks, 0004 adds per-product size charts and 0005 adds the QPay invoice fields to orders; apply them to the hosted D1 database before deploying this version. The Node server (`serve.mjs`) applies them by itself.

The hosted owner claims the admin by opening `/admin` while the Site is confirmed owner-private and `OWNER_PRIVATE_SETUP=true`. The stable Site user ID is stored in D1. Disable `OWNER_PRIVATE_SETUP` before switching to public access. For deployments with a trusted identity gateway, `ADMIN_EMAIL` can instead allow exactly one gateway-verified account.

Configure the following in the hosting service’s private runtime environment:

| Key | Value |
| --- | --- |
| `VERIFY_API_KEY` | The Verify.MN project’s API key (`vrf_…`), with QPay and Notify switched on |
| `VERIFY_CALLBACK_SECRET` | The project’s callback secret (Connection section); lets Verify.MN confirm payments instantly |
| `VERIFY_SMS` | Optional; `false` stops order SMS |
| `CHECKOUT_ENABLED` | Set to `true` when the merchant is ready to accept payments |

Payments go through QPay via [Verify.MN](https://verify.mn). Checkout creates a QPay invoice and opens the order page, which shows the QR code and bank-app buttons and re-checks the invoice every 3 seconds. Each invoice also carries the callback `https://YOUR-STORE/webhooks/qpay?order=<id>`; the server checks its `x-verify-signature` and then asks Verify.MN for the invoice again, so an order is marked paid only when its own invoice is PAID for exactly the order amount. Stock is held for an hour; an invoice paid after that still becomes a paid order and takes its stock back. When a payment is confirmed the buyer gets the `order.confirmed` SMS, and `order.shipped` when the admin marks the order shipped (70 ₮ each, from the Verify.MN balance). The project needs a payout bank account (for QPay) and an approved SMS brand name (for Notify).

Checkout accepts a Mongolian phone number and a local province or Ulaanbaatar address. Delivery is free nationwide. The tests use a stubbed Verify.MN API and signed callback fixtures. Live payment and production DNS must be verified with the actual merchant account and domain before launch.

## Self-hosting on a VPS (Node + Nginx)

`serve.mjs` runs the same built worker on a plain Node server (Node 22.13+ for `node:sqlite`) with SQLite and images on disk, bound to `127.0.0.1`. It is used for the sub-path deployment at `https://larp1t.space/repbish`.

```sh
npm run build
PORT=4320 PUBLIC_ORIGIN=https://larp1t.space BASE_PATH=/repbish DATA_DIR=./data ADMIN_PASSWORD=... npm start
```

- `BASE_PATH` makes every page carry `<base href="/repbish/">`; all storefront links are relative, so the same build also works at a domain root (`BASE_PATH` empty).
- Nginx proxies `location /repbish/ { proxy_pass http://127.0.0.1:4320/; }` (the trailing slash strips the prefix). Allow uploads with `client_max_body_size 5m`.
- `/admin` asks for HTTP Basic auth: user `admin`, password `ADMIN_PASSWORD`. Visitor-supplied `oai-*` identity headers are always dropped. Without `ADMIN_PASSWORD` the admin is off.
- Checkout stays off until `CHECKOUT_ENABLED=true` and `VERIFY_API_KEY` are set.
