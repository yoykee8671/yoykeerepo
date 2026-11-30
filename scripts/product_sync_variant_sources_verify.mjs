// node scripts/product_sync_variant_sources_verify.mjs — 옵션별 본사 상품(우프 1상품의 옵션마다 본사 상품이 따로)
// 예: 우프 25718 패리스독 피너츠 이모지 라텍스 2개입 A/B/C세트 = 테일릿 800/801/802
import assert from "node:assert/strict";
import * as ps from "../lib/product-sync.mjs";

const snap = (no, set, { price = 5800, salePrice = 3770, selling = true, missing = false, soldOut = false } = {}) => ({
  name: `[패리스독]피너츠 이모지 라텍스 2개입(${set}세트)[온/오프라인 가능]`, price, salePrice, listed: true, missing, soldOut,
  options: [{ code: `O${no}`, label: `피너츠이모지 라텍스2개입(${set}세트)`, values: [`피너츠이모지 라텍스2개입(${set}세트)`], display: true, selling, additionalAmount: 0 }]
});
const variant = (code, set, { add = 0, qty = 99 } = {}) => ({ variant_code: code, options: [{ name: "세트", value: `${set}세트` }],
  additional_amount: `${add}.00`, selling: "T", display: "T", use_inventory: "T", display_soldout: "T", quantity: qty });
const wooof = (variants) => ({ product_no: 25718, price: "5800.00", retail_price: "5800.00", supply_price: "3770.00", variants });
const link = { sourceNo: 801, variantSources: { "A세트": 800, "B세트": 801, "C세트": 802 },
  // 예전에 잘못 적힌 옵션 대응표가 남아 있어도 무시돼야 한다
  optionMap: { "피너츠 이모지 라텍스2개입(B세트)": "B세트,피너츠 이모지 라텍스2개입(A세트) = A세트" } };
const settings = { priceMode: "member", restockQuantity: 99 };
const run = (snaps, variants, l = link) => {
  const source = ps.composeVariantSource(l, (no) => snaps[no], variants);
  return ps.computeIssues({ sourceId: "tailit", sourceNo: 801, source, wooof: wooof(variants), link: l, settings });
};

assert.deepEqual(ps.linkSourceNos(link), [801, 800, 802]);
assert.deepEqual(ps.linkSourceNos({ sourceNo: 5 }), [5]);

// 모두 같으면 아무것도 안 뜬다(옵션 짝이 우프 옵션값 그대로 맞음)
const all = { 800: snap(800, "A"), 801: snap(801, "B"), 802: snap(802, "C") };
const V = [variant("A", "A"), variant("B", "B"), variant("C", "C")];
assert.deepEqual(run(all, V).map((i) => i.type), []);

// B세트(본사 801)만 품절 → B 옵션만 품절
let iss = run({ ...all, 801: snap(801, "B", { selling: false }) }, V);
assert.deepEqual(iss.map((i) => `${i.type}:${i.variantCode}`), ["soldout:B"]);

// 본사 C세트 상품 자체가 품절/삭제 → C만
assert.deepEqual(run({ ...all, 802: snap(802, "C", { soldOut: true }) }, V).map((i) => `${i.type}:${i.variantCode}`), ["soldout:C"]);
assert.deepEqual(run({ ...all, 802: snap(802, "C", { missing: true }) }, V).map((i) => `${i.type}:${i.variantCode}`), ["soldout:C"]);

// 우프 A세트가 품절인데 본사 800은 판매 중 → A 재입고
assert.deepEqual(run(all, [variant("A", "A", { qty: 0 }), variant("B", "B"), variant("C", "C")]).map((i) => `${i.type}:${i.variantCode}`), ["restock:A"]);

// C세트 본사 정가가 500원 비싸면 → C 옵션 추가금 500
iss = run({ ...all, 802: snap(802, "C", { price: 6300 }) }, V);
assert.deepEqual(iss.map((i) => `${i.type}:${i.variantCode}`), ["option_price:C"]);
assert.deepEqual(iss[0].action.patches, [{ variant_code: "C", additional_amount: 500 }]);

// 판매가·회원가는 추가금 0원인 옵션의 본사 상품 기준(A). 정가가 바뀌면 '판매가', 회원가가 바뀌면 '매입가'
iss = run({ 800: snap(800, "A", { price: 6000, salePrice: 3900 }), 801: snap(801, "B", { price: 6000, salePrice: 3900 }), 802: snap(802, "C", { price: 6000, salePrice: 3900 }) }, V);
assert.deepEqual(iss.map((i) => i.type).sort(), ["price", "retail", "supply_price"]);
assert.equal(iss.find((i) => i.type === "price").to, 6000);

// 지정한 본사 상품을 아직 못 읽었으면 판단하지 않는다
assert.deepEqual(run({ 800: snap(800, "A"), 801: snap(801, "B") }, V).map((i) => i.type), ["source_unreadable"]);

// 지정하지 않은 우프 옵션(D세트)은 '우프 옵션 짝 없음'
assert.deepEqual(run(all, [...V, variant("D", "D")]).map((i) => `${i.type}:${i.variantCode}`), ["variant_unmatched:D"]);

// 옵션값이 둘인 우프 품목: "빨강 / L" 로 적거나 "빨강/L" 로 적어도 된다
const two = { variant_code: "R", options: [{ name: "색", value: "빨강" }, { name: "크기", value: "L" }], additional_amount: "0.00", selling: "T", display: "T", quantity: 9 };
const comp = ps.composeVariantSource({ sourceNo: 1, variantSources: { "빨강/L": 1 } }, () => snap(1, "A"), [two]);
assert.equal(comp.options.length, 1);
assert.deepEqual(comp.options[0].values, ["빨강", "L"]);

// 옵션별 본사 상품이 없으면 예전처럼 본사 상품 하나
assert.equal(ps.composeVariantSource({ sourceNo: 1 }, () => snap(1, "A"), V), null);

console.log("product_sync_variant_sources_verify OK");
