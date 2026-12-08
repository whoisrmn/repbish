// Verify.MN (https://verify.mn): QPay invoices for checkout and Notify SMS for order messages.
// Keys live only in the server environment: VERIFY_API_KEY, VERIFY_CALLBACK_SECRET.
const encoder = new TextEncoder();
const invoiceIdPattern = /^[A-Za-z0-9_-]{1,100}$/;

async function verifyRequest(env, path, data, key) {
  const headers = { Authorization: "Bearer " + env.VERIFY_API_KEY };
  if (data) {
    headers["Content-Type"] = "application/json";
    headers["Idempotency-Key"] = key;
  }
  const response = await fetch("https://api.verify.mn" + path, {
    method: data ? "POST" : "GET", headers,
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(8000), redirect: "error"
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Verify.MN " + path.split("/")[1] + " HTTP " + response.status + " " + (body.code ?? body.error ?? ""));
  return body;
}

// Callback signature: header "t=<unix>,s=<hex>", HMAC-SHA256(secret, "<t>.<path>?<query>") over the URL exactly as
// Verify.MN requested it (before any proxy stripped a sub-path), within 5 minutes.
async function verifyCallback(secret, header, target, now = Date.now()) {
  if (!secret) return false;
  const match = /^t=(\d{9,11}),s=([0-9a-f]{64})$/.exec(header);
  if (!match || Math.abs(now / 1000 - Number(match[1])) > 300) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signature = Uint8Array.from(match[2].match(/../g), pair => parseInt(pair, 16));
  return crypto.subtle.verify("HMAC", key, signature, encoder.encode(match[1] + "." + target));
}

// The bank-app buttons QPay returns: keep a short name and a link that opens an app, never script or data URLs.
function bankLinks(urls) {
  if (!Array.isArray(urls)) return [];
  return urls.slice(0, 30).flatMap(item => {
    const name = typeof item?.name === "string" ? item.name.trim().slice(0, 40) : "";
    const link = typeof item?.link === "string" ? item.link : "";
    const scheme = /^([a-z][a-z0-9+.-]{1,30}):/i.exec(link)?.[1].toLowerCase();
    if (!name || !scheme || link.length > 2048 || ["javascript", "data", "vbscript", "file", "http", "blob"].includes(scheme)) return [];
    return [{ name, link }];
  });
}
