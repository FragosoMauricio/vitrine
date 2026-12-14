/**
 * Vitrine — automação de links de afiliado (Cloudflare Worker, plano gratuito)
 *
 * Variáveis (Settings → Variables and Secrets) — use "Secret" para as chaves:
 *   ADMIN_KEY          senha que você digita no painel (obrigatória)
 *   ALLOWED_ORIGIN     endereço do seu site, ex: https://seunome.github.io  (opcional, recomendado)
 *   SHOPEE_APP_ID      App ID do Shopee Afiliados → Open API      (opcional)
 *   SHOPEE_SECRET      Secret do Shopee Afiliados → Open API      (opcional)
 *   ALI_APP_KEY        App Key do AliExpress Portals → API        (opcional)
 *   ALI_APP_SECRET     App Secret do AliExpress Portals → API     (opcional)
 *   ALI_TRACKING_ID    Tracking ID do AliExpress Portals          (opcional)
 *   ML_WORD / ML_TOOL  valores matt_word / matt_tool do Mercado Livre (opcional; o painel também envia)
 *
 * Rotas (POST, JSON, cabeçalho X-Admin-Key):
 *   /status   → quais integrações estão ativas
 *   /convert  {url} → {url (afiliado), store, title, image, price}
 *   /meta     {url} → {title, image, price}
 */

const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36';

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allow = env.ALLOWED_ORIGIN ? (origin === env.ALLOWED_ORIGIN ? origin : 'null') : '*';
    const cors = {
      'Access-Control-Allow-Origin': allow,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
      'Content-Type': 'application/json; charset=utf-8',
    };
    const out = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: cors });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'POST') return out({ error: 'Use POST' }, 405);
    if (!env.ADMIN_KEY || req.headers.get('X-Admin-Key') !== env.ADMIN_KEY) return out({ error: 'Senha do Worker incorreta' }, 401);

    const path = new URL(req.url).pathname.replace(/\/$/, '');
    let body = {};
    try { body = await req.json(); } catch {}
    const mlWord = env.ML_WORD || body.mlWord, mlTool = env.ML_TOOL || body.mlTool;

    try {
      if (path === '/status') {
        return out({ ok: true, shopee: !!(env.SHOPEE_APP_ID && env.SHOPEE_SECRET), aliexpress: !!(env.ALI_APP_KEY && env.ALI_APP_SECRET && env.ALI_TRACKING_ID), ml: !!(mlWord && mlTool) });
      }
      const url = String(body.url || '').trim();
      if (!/^https?:\/\//i.test(url)) return out({ error: 'Link inválido' }, 400);

      if (path === '/meta') return out(await pageMeta(url));

      if (path === '/convert') {
        const store = detectStore(url);
        let res = { url, store };
        if (store === 'shopee') res = { ...res, ...(await shopee(url, env)) };
        else if (store === 'aliexpress') res = { ...res, ...(await aliexpress(url, env)) };
        else if (store === 'ml') res = { ...res, ...(await mercadoLivre(url, mlWord, mlTool)) };
        if (!res.title || !res.image) {
          const m = await pageMeta(res.finalUrl || url).catch(() => ({}));
          res.title ||= m.title; res.image ||= m.image; res.price ||= m.price;
        }
        delete res.finalUrl;
        return out(res);
      }
      return out({ error: 'Rota não encontrada' }, 404);
    } catch (e) {
      return out({ error: String(e.message || e) }, 500);
    }
  },
};

function detectStore(u) {
  const h = new URL(u).hostname;
  if (/shopee|shope\.ee|shp\.ee/.test(h)) return 'shopee';
  if (/mercadoliv|mercadolib|meli\.la/.test(h)) return 'ml';
  if (/aliexpress/.test(h)) return 'aliexpress';
  return 'outro';
}

async function resolve(url) {
  const r = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA, 'Accept-Language': 'pt-BR,pt;q=0.9' } });
  return { finalUrl: r.url || url, html: await r.text().catch(() => '') };
}

async function pageMeta(url) {
  const { finalUrl, html } = await resolve(url);
  const pick = (re) => { const m = html.match(re); return m ? decodeEntities(m[1]).trim() : ''; };
  const meta = (p) => pick(new RegExp(`<meta[^>]+(?:property|name)=["']${p}["'][^>]+content=["']([^"']+)`, 'i')) || pick(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${p}["']`, 'i'));
  let title = meta('og:title') || pick(/<title[^>]*>([^<]+)/i);
  title = title.replace(/\s*[|\-–]\s*(Mercado Livre|Shopee Brasil|AliExpress).*$/i, '');
  const price = meta('product:price:amount') || meta('og:price:amount') || pick(/"price"\s*:\s*"?([\d.,]+)/);
  return { finalUrl, title, image: meta('og:image') || meta('twitter:image'), price };
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/* ---------------- Mercado Livre ---------------- */
async function mercadoLivre(url, word, tool) {
  if (/meli\.la|matt_tool=/.test(url)) return {};
  if (!word || !tool) return { warning: 'Preencha matt_word e matt_tool' };
  const u = new URL(url);
  u.hash = '';
  u.searchParams.set('matt_word', word);
  u.searchParams.set('matt_tool', tool);
  return { url: u.toString() };
}

/* ---------------- Shopee (Open API de Afiliados, Brasil) ---------------- */
async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function shopeeGql(query, env) {
  const payload = JSON.stringify({ query });
  const ts = Math.floor(Date.now() / 1000);
  const sig = await sha256Hex(env.SHOPEE_APP_ID + ts + payload + env.SHOPEE_SECRET);
  const r = await fetch('https://open-api.affiliate.shopee.com.br/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `SHA256 Credential=${env.SHOPEE_APP_ID}, Timestamp=${ts}, Signature=${sig}` },
    body: payload,
  });
  const j = await r.json();
  if (j.errors?.length) throw new Error('Shopee: ' + j.errors[0].message);
  return j.data;
}
async function shopee(url, env) {
  if (/s\.shopee\.com\.br|shope\.ee|shp\.ee/.test(url) && !env.SHOPEE_APP_ID) return {};
  if (!env.SHOPEE_APP_ID || !env.SHOPEE_SECRET) return { warning: 'Chaves da Shopee não configuradas' };
  const { finalUrl } = await resolve(url).catch(() => ({ finalUrl: url }));
  const clean = finalUrl.split('?')[0];
  const res = { finalUrl: clean };
  const ids = clean.match(/i\.(\d+)\.(\d+)/) || clean.match(/product\/(\d+)\/(\d+)/);
  if (ids) {
    try {
      const d = await shopeeGql(`{productOfferV2(shopId:${ids[1]},itemId:${ids[2]},limit:1){nodes{productName imageUrl priceMin offerLink}}}`, env);
      const n = d?.productOfferV2?.nodes?.[0];
      if (n) Object.assign(res, { title: n.productName, image: n.imageUrl, price: n.priceMin });
    } catch {}
  }
  const d = await shopeeGql(`mutation{generateShortLink(input:{originUrl:${JSON.stringify(clean)},subIds:["linkbio"]}){shortLink}}`, env);
  if (d?.generateShortLink?.shortLink) res.url = d.generateShortLink.shortLink;
  return res;
}

/* ---------------- AliExpress (Open Platform / Portals) ---------------- */
async function hmacHex(key, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(s)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}
async function aliCall(method, params, env) {
  const p = { app_key: env.ALI_APP_KEY, method, sign_method: 'sha256', timestamp: String(Date.now()), format: 'json', v: '2.0', ...params };
  const base = Object.keys(p).sort().map((k) => k + p[k]).join('');
  p.sign = await hmacHex(env.ALI_APP_SECRET, base);
  const r = await fetch('https://api-sg.aliexpress.com/sync', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' }, body: new URLSearchParams(p) });
  const j = await r.json();
  if (j.error_response) throw new Error('AliExpress: ' + (j.error_response.msg || j.error_response.code));
  return j;
}
async function aliexpress(url, env) {
  if (!env.ALI_APP_KEY || !env.ALI_APP_SECRET || !env.ALI_TRACKING_ID) return /s\.click\.aliexpress/.test(url) ? {} : { warning: 'Chaves do AliExpress não configuradas' };
  const { finalUrl } = await resolve(url).catch(() => ({ finalUrl: url }));
  const clean = finalUrl.split('?')[0];
  const res = { finalUrl: clean };
  const id = (clean.match(/item\/(\d+)\.html/) || [])[1];
  if (id) {
    try {
      const j = await aliCall('aliexpress.affiliate.productdetail.get', { product_ids: id, target_currency: 'BRL', target_language: 'PT', country: 'BR', tracking_id: env.ALI_TRACKING_ID }, env);
      const pr = j.aliexpress_affiliate_productdetail_get_response?.resp_result?.result?.products?.product?.[0];
      if (pr) Object.assign(res, { title: pr.product_title, image: pr.product_main_image_url, price: pr.target_sale_price, url: pr.promotion_link || undefined });
    } catch {}
  }
  if (!res.url) {
    const j = await aliCall('aliexpress.affiliate.link.generate', { promotion_link_type: '0', source_values: clean, tracking_id: env.ALI_TRACKING_ID }, env);
    const l = j.aliexpress_affiliate_link_generate_response?.resp_result?.result?.promotion_links?.promotion_link?.[0]?.promotion_link;
    if (l) res.url = l;
  }
  if (!res.url) delete res.url;
  return res;
}
