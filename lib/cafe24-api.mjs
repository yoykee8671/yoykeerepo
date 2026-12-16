// Cafe24 Admin API client — OAuth 2.0 + order retrieval.
//
// Unlike clobe (a public PKCE client), Cafe24 issues a client_secret and
// authenticates the token endpoint with HTTP Basic, so the secret must come
// from the environment and never reach the database or the browser.
//
// Token lifetimes are short by Cafe24's design: access 2 hours, refresh
// 2 weeks. A mall left untouched for a fortnight therefore needs a human to
// reconnect — callers should surface that rather than retrying forever.

import crypto from "node:crypto";

const API_VERSION = "2026-03-01";
const REQUEST_TIMEOUT_MS = 30000;
// 없는 이름을 하나라도 섞으면 authorize 단계에서 invalid_scope 로 통째로
// 거부된다(mall.read_supply 가 실제로 그랬다). 그래서 기본은 정산에 필요한
// 읽기 하나만 요청한다.
//
// 주문 상태 쓰기(PUT /api/v2/admin/orders 의 process_status)는 앱 권한을 켜는
// 것과 별개로 토큰이 그 scope 를 들고 있어야 한다. 준비되면 환경변수로 켠다:
//   CAFE24_SCOPE=mall.read_order,mall.write_order
// 바꾼 뒤에는 기존 토큰에 새 권한이 없으므로 재연결이 필요하다.
//
// 앱이 실제로 쓰는 권한(주문 조회 — 주문매칭, 상품 읽기·쓰기 — 상품동기화)은 환경변수와
// 상관없이 항상 요청한다. 환경변수에 상품 권한만 적으면 주문 권한이 빠진 토큰이 발급돼
// 주문매칭(입금요청 수집)이 막혔다(2026-10-15). 환경변수에는 추가 권한(예: 주문 쓰기)만
// 적으면 된다.
const REQUIRED_SCOPES = ["mall.read_order", "mall.read_product", "mall.write_product"];
export const CAFE24_SCOPE = [...new Set([
  ...REQUIRED_SCOPES,
  ...String(process.env.CAFE24_SCOPE || "").split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
])].join(",");

// Cafe24 refuses date ranges of three months or more in a single call.
const MAX_RANGE_DAYS = 80;
const MAX_PAGES = 40;
const PAGE_SIZE = 500;

// 화면(관리/설정 › 연동 설정)에서 넣은 앱 정보가 있으면 그것을, 없으면 환경변수를 쓴다(2026-12-16 사용자:
// 카페24 앱을 지웠다 다시 설치하면 Client Secret 이 바뀌는데 서버 설정을 고칠 사람이 없다).
let runtimeCredentials = {};
export function setCafe24Credentials(creds = {}) {
  runtimeCredentials = {
    mallId: String(creds.mallId || "").trim(),
    clientId: String(creds.clientId || "").trim(),
    clientSecret: String(creds.clientSecret || "").trim()
  };
}
export function cafe24CredentialSource() {
  return runtimeCredentials.clientId && runtimeCredentials.clientSecret && runtimeCredentials.mallId ? "settings" : "env";
}

export function cafe24Config() {
  if (cafe24CredentialSource() === "settings") return { ...runtimeCredentials };
  return {
    mallId: String(process.env.CAFE24_MALL_ID || "").trim(),
    clientId: String(process.env.CAFE24_CLIENT_ID || "").trim(),
    clientSecret: String(process.env.CAFE24_CLIENT_SECRET || "").trim()
  };
}

export function cafe24Configured() {
  const { mallId, clientId, clientSecret } = cafe24Config();
  return Boolean(mallId && clientId && clientSecret);
}

function apiBase() {
  // 시험용: 가짜 카페24 서버로 돌릴 때만 쓴다. 운영 환경에는 두지 않는다.
  const override = String(process.env.CAFE24_API_BASE || "").trim().replace(/\/$/, "");
  if (override) return override;
  const { mallId } = cafe24Config();
  if (!mallId) throw new Error("CAFE24_MALL_ID 가 설정되지 않았습니다.");
  return `https://${mallId}.cafe24api.com`;
}

export function buildAuthorizeUrl({ redirectUri, state }) {
  const { clientId } = cafe24Config();
  if (!clientId) throw new Error("CAFE24_CLIENT_ID 가 설정되지 않았습니다.");
  const url = new URL(`${apiBase()}/api/v2/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("state", state);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", CAFE24_SCOPE);
  return url.toString();
}

export function createState() {
  return crypto.randomBytes(24).toString("hex");
}

export async function exchangeCode({ code, redirectUri }) {
  return tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
}

export async function refreshTokens({ refreshToken }) {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
}

async function tokenRequest(params) {
  const { clientId, clientSecret } = cafe24Config();
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const payload = await fetchJson(`${apiBase()}/api/v2/oauth/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams(params).toString()
  });
  if (!payload.access_token) throw new Error("카페24 토큰 발급에 실패했습니다.");
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token || "",
    expiresAt: normaliseExpiry(payload.expires_at, ACCESS_TOKEN_LIFETIME_MS),
    refreshTokenExpiresAt: payload.refresh_token_expires_at
      ? normaliseExpiry(payload.refresh_token_expires_at, REFRESH_TOKEN_LIFETIME_MS)
      : "",
    mallId: payload.mall_id || cafe24Config().mallId
  };
}

const ACCESS_TOKEN_LIFETIME_MS = 2 * 60 * 60 * 1000;
const REFRESH_TOKEN_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

// 앱의 타임존 설정과 맞춰야 한다. 개발자센터에서 Asia/Seoul 로 두었다.
const CAFE24_UTC_OFFSET = String(process.env.CAFE24_UTC_OFFSET || "+09:00").trim();

// Cafe24 reports expiry as wall-clock in the app's configured timezone with no
// offset ("2026-08-05T10:16:44.000"). Read on a UTC server that lands nine
// hours late, so a dead token looks alive, never refreshes, and every call
// comes back invalid_token.
//
// Two defences: attach the offset when none is given, and never trust the
// result beyond the lifetime the token actually has. Taking the earlier of the
// two means a wrong clock can only shorten validity, never extend it.
function normaliseExpiry(value, lifetimeMs) {
  const conservative = Date.now() + lifetimeMs;
  const text = String(value || "").trim();
  if (!text) return new Date(conservative).toISOString();
  const hasOffset = /([zZ]|[+-]\d{2}:?\d{2})$/.test(text);
  const parsed = new Date(hasOffset ? text : `${text.replace(" ", "T")}${CAFE24_UTC_OFFSET}`);
  if (Number.isNaN(parsed.getTime())) return new Date(conservative).toISOString();
  return new Date(Math.min(parsed.getTime(), conservative)).toISOString();
}

export async function apiGet(accessToken, path, params = {}) {
  const url = new URL(`${apiBase()}${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return fetchJson(url.toString(), {
    method: "GET",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "X-Cafe24-Api-Version": API_VERSION
    }
  });
}

// Splits a range into chunks Cafe24 will accept and pages through each. Returns
// raw order objects with their items embedded, newest call order preserved.
export async function fetchOrders(
  accessToken,
  { startDate, endDate, dateType = "order_date", supplierId = "", shopNos = [1] }
) {
  const chunks = splitRange(startDate, endDate);
  // 멀티쇼핑몰: shop_no를 빼면 카페24는 1번 쇼핑몰 주문만 돌려준다. 2번 이후
  // 쇼핑몰 주문이 조용히 빠지므로, 쓰는 쇼핑몰을 모두 돌면서 가져온다.
  const shops = (Array.isArray(shopNos) && shopNos.length ? shopNos : [1])
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n > 0);
  const orders = [];
  for (const shopNo of shops) {
    for (const chunk of chunks) {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const payload = await apiGet(accessToken, "/api/v2/admin/orders", {
          shop_no: shopNo,
          start_date: chunk.startDate,
          end_date: chunk.endDate,
          date_type: dateType,
          supplier_id: supplierId,
          embed: "items",
          limit: PAGE_SIZE,
          offset: page * PAGE_SIZE
        });
        const batch = payload.orders || [];
        // 어느 쇼핑몰에서 온 주문인지는 뒤에서 구분할 일이 생기므로 남겨둔다.
        for (const order of batch) {
          if (order.shop_no === undefined) order.shop_no = shopNo;
        }
        orders.push(...batch);
        if (batch.length < PAGE_SIZE) break;
      }
    }
  }
  return orders;
}

// 주문번호로 주문을 받는다(수령인·품목 포함). 쇼핑몰마다 돌며 찾은 것만 모은다.
export async function fetchOrdersByIds(accessToken, orderIds, { shopNos = [1] } = {}) {
  const ids = [...new Set((orderIds || []).map(String).filter(Boolean))];
  const found = new Map();
  for (const shopNo of shopNos) {
    const left = ids.filter((id) => !found.has(id));
    for (let i = 0; i < left.length; i += 50) {
      const payload = await apiGet(accessToken, "/api/v2/admin/orders", {
        shop_no: shopNo, order_id: left.slice(i, i + 50).join(","), embed: "items,receivers", limit: 100
      });
      for (const order of payload.orders || []) { if (order.shop_no === undefined) order.shop_no = shopNo; found.set(String(order.order_id), order); }
    }
  }
  return ids.map((id) => found.get(id)).filter(Boolean);
}

// 고객CS용: 주문 품목만(받는 사람·연락처는 받지 않는다 — embed 에 receivers 를 넣지 않음).
export async function fetchOrderItemsOnly(accessToken, orderId, { shopNos = [1] } = {}) {
  for (const shopNo of shopNos) {
    const payload = await apiGet(accessToken, "/api/v2/admin/orders", { shop_no: shopNo, order_id: String(orderId), embed: "items", limit: 1 });
    const order = (payload.orders || [])[0];
    if (order) return { ...order, shop_no: shopNo };
  }
  return null;
}

// 멀티쇼핑몰 목록. 설정 화면에서 "몇 번이 무슨 몰인지" 보여주기 위한 것으로,
// 수집 자체는 저장된 번호만 쓴다.
export async function fetchShops(accessToken) {
  const payload = await apiGet(accessToken, "/api/v2/admin/shops", {});
  return (payload.shops || []).map((shop) => ({
    shopNo: Number(shop.shop_no),
    shopName: String(shop.shop_name || ""),
    businessCountryCode: String(shop.business_country_code || ""),
    active: shop.active !== "F" && shop.active !== false
  }));
}

function splitRange(startDate, endDate) {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error("조회 기간이 올바르지 않습니다 (yyyy-MM-dd).");
  }
  const chunks = [];
  let cursor = start;
  while (cursor <= end) {
    const chunkEnd = new Date(cursor);
    chunkEnd.setUTCDate(chunkEnd.getUTCDate() + MAX_RANGE_DAYS - 1);
    chunks.push({
      startDate: cursor.toISOString().slice(0, 10),
      endDate: (chunkEnd > end ? end : chunkEnd).toISOString().slice(0, 10)
    });
    cursor = new Date(chunkEnd);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return chunks;
}

// 카페24 호출 제한은 몰 단위 leaky bucket 이다. 상품 동기화처럼 여러 번 연달아
// 쓰는 작업은 버킷이 차면 429 를 받는다 — 잠깐 쉬었다가 다시 보낸다.
const RATE_LIMIT_RETRIES = 4;

async function fetchJson(url, options, attempt = 0) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs || REQUEST_TIMEOUT_MS);
  let response;
  try {
    const { timeoutMs, ...fetchOptions } = options || {};
    response = await fetch(url, { ...fetchOptions, signal: controller.signal });
  } catch (error) {
    if (error.name === "AbortError") throw new Error("카페24 응답이 지연됩니다. 잠시 후 다시 시도하세요.");
    throw new Error(`카페24에 연결하지 못했습니다: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
    const wait = Number(response.headers.get("retry-after")) * 1000 || 1500 * (attempt + 1);
    await new Promise((resolve) => setTimeout(resolve, wait));
    return fetchJson(url, options, attempt + 1);
  }
  // 버킷이 거의 찼으면 다음 호출 전에 조금 쉰다 ("12/40" 형식).
  const callLimit = String(response.headers.get("x-api-call-limit") || "");
  const [used, size] = callLimit.split("/").map(Number);
  if (used && size && used >= size - 5) await new Promise((resolve) => setTimeout(resolve, 1000));

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`카페24 응답을 해석하지 못했습니다 (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    const detail = data?.error?.message || data?.error_description || data?.error || `HTTP ${response.status}`;
    // 상품 권한(mall.read_product / mall.write_product)이 없는 토큰으로 상품 API 를
    // 부르면 403 이 온다. 무엇을 해야 하는지 바로 알 수 있게 덧붙인다.
    // 어떤 권한이 빠졌는지 호출 경로로 알려 준다(주문 / 상품).
    const needed = /\/orders/.test(url) ? "주문 조회(mall.read_order)" : /\/products/.test(url) ? "상품 읽기·쓰기(mall.read_product, mall.write_product)" : "필요한 권한";
    const scopeHint = response.status === 403 && /scope|permission|권한|insufficient/i.test(String(detail))
      ? ` — 카페24 토큰에 ${needed} 권한이 없습니다. 카페24 개발자센터 앱 권한을 확인하고, 주문매칭 또는 상품동기화 화면에서 카페24를 다시 연결하세요.`
      : "";
    const error = new Error(`카페24 요청 실패: ${typeof detail === "string" ? detail : JSON.stringify(detail)}${scopeHint}`);
    error.status = response.status;
    // 401 means the token is dead; the refresh token may be gone too, in which
    // case only a fresh human authorisation can recover it.
    error.needsReauth = response.status === 401;
    throw error;
  }
  return data;
}

// --- 상품 (공급사 상품 동기화) ----------------------------------------------
//
// 필요한 권한: mall.read_product, mall.write_product. 기존 주문 권한과 함께
// CAFE24_SCOPE 에 나열한다(예: mall.read_order,mall.read_product,mall.write_product).
// 상품 등록·수정은 1번 쇼핑몰(본점) 기준이다.

const PRODUCT_SHOP_NO = 1;

async function apiSend(accessToken, method, path, body, { timeoutMs } = {}) {
  return fetchJson(`${apiBase()}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "X-Cafe24-Api-Version": API_VERSION
    },
    body: JSON.stringify(body),
    timeoutMs
  });
}

// 상품번호 여러 개를 품목(variants)까지 한 번에. 100개씩 끊어 부른다.
export async function fetchProductsWithVariants(accessToken, productNos) {
  const nos = [...new Set((productNos || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const products = [];
  for (let i = 0; i < nos.length; i += 100) {
    const chunk = nos.slice(i, i + 100);
    const payload = await apiGet(accessToken, "/api/v2/admin/products", {
      shop_no: PRODUCT_SHOP_NO,
      product_no: chunk.join(","),
      embed: "variants",
      limit: 100
    });
    products.push(...(payload.products || []));
  }
  // 목록 조회에 품목이 안 딸려 오는 경우를 대비해 빠진 것만 따로 받는다.
  for (const product of products) {
    if (Array.isArray(product.variants)) continue;
    const payload = await apiGet(accessToken, `/api/v2/admin/products/${product.product_no}/variants`, {
      shop_no: PRODUCT_SHOP_NO
    });
    product.variants = payload.variants || [];
  }
  return products;
}

// 혜택(프로모션)이 반영된 표시가격. 혜택 권한(mall.read_promotion) 없이 상품 권한으로 읽힌다.
export async function fetchDiscountPrices(accessToken, productNos) {
  const nos = [...new Set((productNos || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = [];
  for (let i = 0; i < nos.length; i += 100) {
    const payload = await apiGet(accessToken, "/api/v2/admin/products", {
      shop_no: PRODUCT_SHOP_NO, product_no: nos.slice(i, i + 100).join(","), embed: "discountprice", limit: 100
    });
    for (const p of payload.products || []) {
      const d = p.discountprice || {};
      out.push({ productNo: Number(p.product_no), price: Number(p.price), pcDiscountPrice: Number(d.pc_discount_price || 0), mobileDiscountPrice: Number(d.mobile_discount_price || 0) });
    }
  }
  return out;
}

export async function fetchProduct(accessToken, productNo) {
  const payload = await apiGet(accessToken, `/api/v2/admin/products/${Number(productNo)}`, {
    shop_no: PRODUCT_SHOP_NO,
    embed: "variants"
  });
  return payload.product || null;
}

// 상품명으로 우프 상품 찾기 (연결표 화면의 검색용).
export async function searchProducts(accessToken, { productName = "", supplierCode = "", limit = 50, offset = 0 } = {}) {
  const payload = await apiGet(accessToken, "/api/v2/admin/products", {
    shop_no: PRODUCT_SHOP_NO,
    product_name: productName,
    supplier_code: supplierCode,
    limit: Math.min(100, Math.max(1, limit)),
    ...(offset ? { offset: Math.max(0, Number(offset) || 0) } : {})
  });
  return payload.products || [];
}

// 가격 점검용: 기본몰에서 진열·판매 중인 상품 전부(가격 칸만). 카페24 목록은 offset 8000 까지만 넘길 수 있다.
export async function listLiveProducts(accessToken, { onPage } = {}) {
  const out = [];
  for (let offset = 0; offset <= 8000; offset += 100) {
    const payload = await apiGet(accessToken, "/api/v2/admin/products", {
      shop_no: PRODUCT_SHOP_NO,
      display: "T",
      selling: "T",
      limit: 100,
      ...(offset ? { offset } : {}),
      fields: "product_no,product_name,product_code,custom_product_code,supplier_code,price,retail_price,supply_price,display,selling,tax_type,updated_date"
    });
    const list = payload.products || [];
    out.push(...list);
    onPage?.(out.length);
    if (list.length < 100) break;
  }
  return out;
}

// 품목 여러 개의 재고·판매상태·추가금을 한 번에 (상품당 최대 100품목).
export async function updateVariants(accessToken, productNo, patches) {
  if (!patches?.length) return [];
  const payload = await apiSend(accessToken, "PUT", `/api/v2/admin/products/${Number(productNo)}/variants`, {
    shop_no: PRODUCT_SHOP_NO,
    requests: patches
  });
  return payload.variants || [];
}

export async function updateProduct(accessToken, productNo, request) {
  const payload = await apiSend(accessToken, "PUT", `/api/v2/admin/products/${Number(productNo)}`, {
    shop_no: PRODUCT_SHOP_NO,
    request
  });
  return payload.product || null;
}

// 상세설명용 이미지 업로드. base64(접두어 없이)를 받아 우프 쪽 주소를 돌려준다.
// 한 번에 최대 20장이지만 이미지가 커서 요청 크기를 줄이려고 몇 장씩 나눠 보낸다.
export async function uploadEditorImages(accessToken, base64Images) {
  const paths = [];
  const MAX_BATCH_BYTES = 12 * 1024 * 1024;
  let batch = [];
  let batchBytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const payload = await apiSend(accessToken, "POST", "/api/v2/admin/products/images", {
      requests: batch.map((image) => ({ image }))
    }, { timeoutMs: 120000 });
    // 응답은 {"images":[{"path":...}]} 형태다(문서 예시는 안쪽 배열만 보여 준다).
    const images = Array.isArray(payload) ? payload : (Array.isArray(payload.images) ? payload.images : []);
    if (images.length !== batch.length) {
      throw new Error(`상세이미지 업로드 결과가 맞지 않습니다 (보낸 ${batch.length}장, 받은 ${images.length}장).`);
    }
    for (const item of images) paths.push(item.path);
    batch = [];
    batchBytes = 0;
  };
  for (const image of base64Images) {
    if (batch.length >= 10 || batchBytes + image.length > MAX_BATCH_BYTES) await flush();
    batch.push(image);
    batchBytes += image.length;
  }
  await flush();
  return paths;
}

export async function createProduct(accessToken, request) {
  const payload = await apiSend(accessToken, "POST", "/api/v2/admin/products", {
    shop_no: PRODUCT_SHOP_NO,
    request
  }, { timeoutMs: 60000 });
  return payload.product || null;
}

// 대표이미지 — 대표이미지 등록(A)으로 올리면 목록·축소 이미지도 카페24가 만든다.
export async function uploadMainImage(accessToken, productNo, dataUri) {
  const payload = await apiSend(accessToken, "POST", `/api/v2/admin/products/${Number(productNo)}/images`, {
    shop_no: PRODUCT_SHOP_NO,
    request: { image_upload_type: "A", detail_image: dataUri }
  }, { timeoutMs: 120000 });
  return payload.image || payload.images || null;
}

// 추가이미지 — 한 호출 30MB, 최대 20장.
export async function addAdditionalImages(accessToken, productNo, dataUris) {
  if (!dataUris?.length) return null;
  const MAX_CALL_BYTES = 25 * 1024 * 1024;
  let last = null;
  let batch = [];
  let bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const payload = await apiSend(accessToken, "POST", `/api/v2/admin/products/${Number(productNo)}/additionalimages`, {
      shop_no: PRODUCT_SHOP_NO,
      request: { additional_image: batch }
    }, { timeoutMs: 120000 });
    last = payload.additionalimage || payload;
    batch = [];
    bytes = 0;
  };
  for (const uri of dataUris.slice(0, 20)) {
    if (bytes + uri.length > MAX_CALL_BYTES) await flush();
    batch.push(uri);
    bytes += uri.length;
  }
  await flush();
  return last;
}

// 상품 옵션 구조(옵션명·옵션값). 옵션값 이름을 고칠 때 바꾸기 전 값이 필요하다.
export async function fetchOptions(accessToken, productNo) {
  const payload = await apiGet(accessToken, `/api/v2/admin/products/${Number(productNo)}/options`, {
    shop_no: PRODUCT_SHOP_NO
  });
  return payload.option || payload.options || null;
}

// 옵션값 이름만 바꾼다. 카페24는 이 수정으로 품목(재고·추가금)을 초기화하지 않는다.
// 옵션 개수·값 개수는 그대로여야 한다(추가·삭제는 이 API로 못 한다).
export async function updateOptionTexts(accessToken, productNo, { originalOptions, options, optionListType, optionPresetCode }) {
  const payload = await apiSend(accessToken, "PUT", `/api/v2/admin/products/${Number(productNo)}/options`, {
    shop_no: PRODUCT_SHOP_NO,
    request: {
      ...(optionListType ? { option_list_type: optionListType } : {}),
      ...(optionPresetCode ? { option_preset_code: optionPresetCode } : {}),
      original_options: originalOptions,
      options
    }
  });
  return payload.option || payload.options || null;
}

// 1번(기본몰) 외 쇼핑몰의 상품 판매·진열 상태.
export async function updateProductInShop(accessToken, productNo, shopNo, request) {
  const payload = await apiSend(accessToken, "PUT", `/api/v2/admin/products/${Number(productNo)}`, {
    shop_no: Number(shopNo),
    request
  });
  return payload.product || null;
}

// 무통장 · 입금전 주문(자동 입금확인용). 상태 필터가 버전에 따라 무시돼도 부르는 쪽에서 paid=F 로 한 번 더 거른다.
export async function fetchUnpaidCashOrders(accessToken, { startDate, endDate, shopNos = [1] }) {
  const out = [];
  for (const shopNo of shopNos.map(Number).filter((n) => Number.isInteger(n) && n > 0)) {
    for (let page = 0; page < 10; page += 1) {
      const payload = await apiGet(accessToken, "/api/v2/admin/orders", {
        shop_no: shopNo, start_date: startDate, end_date: endDate, date_type: "order_date",
        payment_method: "cash", order_status: "N00", limit: 500, offset: page * 500
      });
      const batch = payload.orders || [];
      for (const o of batch) if (o.shop_no === undefined) o.shop_no = shopNo;
      out.push(...batch);
      if (batch.length < 500) break;
    }
  }
  return out;
}

// 주문 상태를 배송준비중(prepare)으로. PUT /api/v2/admin/orders, 한 번에 100건까지,
// 품주코드(order_item_code)를 주면 그 품목만 바뀐다(한 주문에 여러 브랜드가 섞여 있을 때).
// requests: [{ orderId, itemCodes }]. WRITE_ORDER(mall.write_order) 권한이 있어야 한다.
export async function markOrdersPrepare(accessToken, shopNo, requests) {
  const results = [];
  for (let i = 0; i < requests.length; i += 100) {
    const payload = await apiSend(accessToken, "PUT", "/api/v2/admin/orders", {
      shop_no: Number(shopNo),
      requests: requests.slice(i, i + 100).map((r) => ({
        order_id: r.orderId,
        process_status: "prepare",
        ...(r.itemCodes?.length ? { order_item_code: r.itemCodes } : {})
      }))
    });
    results.push(...(payload.orders || []));
  }
  return results;
}

// 문자(SMS/LMS) — 알림(notification) 권한이 있어야 한다. 한국어 쇼핑몰만, 1초에 1건.
export async function fetchSmsSenders(accessToken) {
  const payload = await apiGet(accessToken, "/api/v2/admin/sms/senders", { limit: 100 });
  return (payload.senders || []).map((s) => ({ senderNo: Number(s.sender_no), sender: String(s.sender || ""), authStatus: String(s.auth_status || "") }));
}
export async function fetchSmsBalance(accessToken) {
  const payload = await apiGet(accessToken, "/api/v2/admin/sms/balance");
  return payload.balance || payload.sms || payload;
}
export async function sendSms(accessToken, { shopNo = 1, senderNo, content, recipients, type = "SMS", title = "" }) {
  const request = { sender_no: Number(senderNo), content, recipients, type, exclude_unsubscriber: "F" };
  if (type === "LMS" && title) request.title = title;
  const payload = await apiSend(accessToken, "POST", "/api/v2/admin/sms", { shop_no: Number(shopNo), request });
  return payload.sms || payload;
}

// 입금확인(입금처리). 한 번에 10건까지. mall.write_order 권한이 있어야 한다.
export async function markOrdersPaid(accessToken, shopNo, orderIds) {
  const results = [];
  for (let i = 0; i < orderIds.length; i += 10) {
    const payload = await apiSend(accessToken, "PUT", "/api/v2/admin/payments", {
      shop_no: Number(shopNo),
      requests: orderIds.slice(i, i + 10).map((orderId) => ({ order_id: orderId, status: "paid", auto_paid: "T" }))
    });
    results.push(...(payload.payments || []));
  }
  return results;
}
