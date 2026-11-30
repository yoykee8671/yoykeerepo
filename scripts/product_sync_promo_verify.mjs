// node scripts/product_sync_promo_verify.mjs — 단가표 기준 공급사의 본사 할인 따라가기 상태 전환
import assert from "node:assert/strict";
import * as ps from "../lib/product-sync.mjs";

const wooof = (price, retail = price) => ({ product_no: 1, price: `${price}.00`, retail_price: `${retail}.00`, supply_price: "10000.00",
  variants: [{ variant_code: "P1", options: [], selling: "T", display: "T", quantity: 99 }] });
const base = { sourceId: "paditpet", sourceNo: 9, settings: { priceMode: "table", restockQuantity: 99 } };
const promoIssues = (source, w, link = { sourceNo: 9 }) => ps.computeIssues({ ...base, source: { name: "x", options: [], ...source }, wooof: w, link })
  .filter((i) => ["source_promo", "promo_change", "promo_end"].includes(i.type));

// 본사 할인 시작 → '본사 할인' (할인가 적용 action, 일괄 반영 아님)
let iss = promoIssues({ price: 23000, salePrice: 5750 }, wooof(23000));
assert.equal(iss.length, 1);
assert.equal(iss[0].type, "source_promo");
assert.deepEqual(iss[0].action, { kind: "promo", patch: { price: 5750, retail_price: 23000 } });

// 따라간 뒤 같은 할인가면 아무것도 안 뜸
const follow = { before: { price: 23000, retail_price: 0, supply_price: 10000 }, sale: 5750, original: 23000 };
assert.equal(promoIssues({ price: 23000, salePrice: 5750 }, wooof(5750, 23000), { sourceNo: 9, promoFollow: follow }).length, 0);

// 할인가가 바뀜 → 다시 맞추기
iss = promoIssues({ price: 23000, salePrice: 6900 }, wooof(5750, 23000), { sourceNo: 9, promoFollow: follow });
assert.equal(iss[0].type, "promo_change");
assert.deepEqual(iss[0].action.patch, { price: 6900, retail_price: 23000 });

// 할인 끝남 → 처음 값으로 되돌리기(일괄 반영 가능)
iss = promoIssues({ price: 23000, salePrice: 23000 }, wooof(5750, 23000), { sourceNo: 9, promoFollow: follow });
assert.equal(iss[0].type, "promo_end");
assert.deepEqual(iss[0].action, { kind: "promo_revert", patch: { price: 23000, retail_price: 0, supply_price: 10000 } });

// 따라가지 않은 상품은 할인이 끝나면 조용히 사라진다
assert.equal(promoIssues({ price: 23000, salePrice: 23000 }, wooof(23000)).length, 0);

// 일반 공급사(정가 기준): 본사 할인은 '본사 할인'으로만 알리고, 따라가는 동안엔 '판매가≠정가'를 내지 않는다
const dflt = { sourceId: "munikund", sourceNo: 9, settings: { restockQuantity: 99 } };
const types = (source, w, link = { sourceNo: 9 }) => ps.computeIssues({ ...dflt, source: { name: "x", options: [], ...source }, wooof: w, link }).map((i) => i.type).sort();
assert.deepEqual(types({ price: 30000, salePrice: 24000 }, wooof(30000)), ["source_promo"]);
assert.deepEqual(types({ price: 30000, salePrice: 24000 }, wooof(24000, 30000), { sourceNo: 9, promoFollow: { before: { price: 30000 }, sale: 24000 } }), []);
assert.deepEqual(types({ price: 30000, salePrice: 30000 }, wooof(24000, 30000), { sourceNo: 9, promoFollow: { before: { price: 30000, retail_price: 0, supply_price: 20000 }, sale: 24000 } }), ["promo_end"]);
// 따라가지 않았는데 우프 판매가가 정가와 다르면 기존처럼 '판매가'
assert.deepEqual(types({ price: 30000, salePrice: 30000 }, wooof(28000, 30000)), ["price"]);
// 회원가 공급사(테일릿)는 본사 할인으로 보지 않는다(회원가 = 매입가)
assert.deepEqual(ps.computeIssues({ sourceId: "tailit", sourceNo: 9, settings: { priceMode: "member", restockQuantity: 99 }, link: { sourceNo: 9 },
  source: { name: "x", options: [], price: 20800, salePrice: 14200 }, wooof: { ...wooof(20800), supply_price: "14200.00" } }).filter((i) => i.type.startsWith("promo") || i.type === "source_promo"), []);

// 소비자가 = 본사 정가: 다르면 '소비자가'(일괄 반영 가능)
assert.deepEqual(types({ price: 30000, salePrice: 30000 }, wooof(30000, 0)), ["retail"]);
assert.deepEqual(ps.computeIssues({ ...dflt, source: { name: "x", options: [], price: 30000, salePrice: 30000 }, wooof: wooof(30000, 0), link: { sourceNo: 9 } })
  .find((i) => i.type === "retail").action, { kind: "product", patch: { retail_price: 30000 } });

// 기준 판매가(상시할인): 본사가 늘 27,000에 팔면 '본사 할인'이 아니고, 우프 판매가는 27,000이 맞다
const baseLink = { sourceNo: 9, basePrice: 27000 };
assert.deepEqual(types({ price: 30000, salePrice: 27000 }, wooof(27000, 30000), baseLink), []);
// 우프 판매가가 기준과 다르면 '판매가' → 기준 판매가로
iss = ps.computeIssues({ ...dflt, source: { name: "x", options: [], price: 30000, salePrice: 27000 }, wooof: wooof(30000, 30000), link: baseLink });
assert.deepEqual(iss.map((i) => i.type), ["price"]);
assert.deepEqual(iss[0].action.patch, { price: 27000 });
// 기준보다 더 내려가면 그때만 '본사 할인'
assert.deepEqual(types({ price: 30000, salePrice: 24000 }, wooof(27000, 30000), baseLink), ["source_promo"]);
// 따라간 할인이 끝나 본사가 상시할인가로 돌아오면 '할인 끝남' → 원래(기준) 값으로
assert.deepEqual(types({ price: 30000, salePrice: 27000 }, wooof(24000, 30000), { ...baseLink, promoFollow: { before: { price: 27000, retail_price: 30000, supply_price: 0 }, sale: 24000 } }), ["promo_end"]);
// 본사가 상시할인을 없앴으면 경고(우리가 더 싸게 팔 수 있음)
assert.deepEqual(types({ price: 30000, salePrice: 30000 }, wooof(27000, 30000), baseLink), ["base_above"]);

// 따라가던 중 기준 판매가를 적었으면, 할인이 끝날 때 기준 판매가로 되돌린다
iss = ps.computeIssues({ ...dflt, source: { name: "x", options: [], price: 30000, salePrice: 27000 }, wooof: wooof(24000, 30000),
  link: { ...baseLink, promoFollow: { before: { price: 30000, retail_price: 30000, supply_price: 18000 }, sale: 24000 } } });
assert.deepEqual(iss[0].action.patch, { price: 27000, retail_price: 30000, supply_price: 18000 });

console.log("product_sync_promo_verify OK");
