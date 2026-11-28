// node scripts/product_sync_promo_verify.mjs — 단가표 기준 공급사의 본사 할인 따라가기 상태 전환
import assert from "node:assert/strict";
import * as ps from "../lib/product-sync.mjs";

const wooof = (price, retail = 0) => ({ product_no: 1, price: `${price}.00`, retail_price: `${retail}.00`, supply_price: "10000.00",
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

console.log("product_sync_promo_verify OK");
