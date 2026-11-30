// node scripts/price_audit_verify.mjs — 가격 기준(소비자가·공급가) 점검 규칙
import assert from "node:assert/strict";
import { supplyRuleFor, auditProduct, commissionSupply } from "../lib/price-model.mjs";
import { registerSupplyPrice, buildCreateRequest } from "../lib/product-register.mjs";
import { buildAudit, confirmFix, catalogExpectation, supplyHoldReason, createPriceAudit } from "../lib/price-audit.mjs";

// 규칙: 단가표 기준 > 직매입(회원가) > 수수료형 > 직접
assert.deepEqual(supplyRuleFor({ settlementType: "prepay_fee", commissionRate: 35 }), { kind: "commission", rate: 35 });
assert.deepEqual(supplyRuleFor({ settlementType: "consignment", commissionRate: 25 }), { kind: "commission", rate: 25 });
assert.deepEqual(supplyRuleFor({ settlementType: "prepay_debt", commissionRate: 0, priceBasis: "catalog" }), { kind: "catalog" });
assert.deepEqual(supplyRuleFor({ settlementType: "direct_purchase" }), { kind: "member" });
assert.deepEqual(supplyRuleFor({ settlementType: "prepay_supply", commissionRate: 0 }), { kind: "manual" });
assert.deepEqual(supplyRuleFor(null), { kind: "none" });
assert.equal(commissionSupply(30000, 35), 19500);

const p = (price, retail, supply) => ({ product_no: 1, price: `${price}.00`, retail_price: `${retail}.00`, supply_price: `${supply}.00` });
// 수수료 브랜드: 공급가 = 판매가 → '미입력', 고칠 값 = 판매가×(1−수수료율)
let r = auditProduct({ product: p(30000, 30000, 30000), rule: { kind: "commission", rate: 35 } });
assert.equal(r.flags[0].code, "supply_unset");
assert.deepEqual(r.fix, { supply_price: 19500 });
// 반올림 오차(10원 이내)는 맞는 것으로
r = auditProduct({ product: p(30000, 30000, 19505), rule: { kind: "commission", rate: 35 } });
assert.equal(r.flags.length, 0);
// 이미 다른 공급가(개별 공급가일 수 있음) → 'differs'
r = auditProduct({ product: p(30000, 30000, 18000), rule: { kind: "commission", rate: 35 } });
assert.equal(r.flags[0].code, "supply_differs");
// 소비자가 비었거나 판매가보다 낮음
assert.equal(auditProduct({ product: p(30000, 0, 19500), rule: { kind: "commission", rate: 35 } }).flags[0].code, "retail_empty");
assert.equal(auditProduct({ product: p(30000, 20000, 19500), rule: { kind: "commission", rate: 35 } }).flags[0].code, "retail_below");
// 단가표 브랜드: 매칭 없으면 표시만, 있으면 단가표 값으로
assert.equal(auditProduct({ product: p(23000, 23000, 23000), rule: { kind: "catalog" } }).flags[0].code, "catalog_unlinked");
r = auditProduct({ product: p(23000, 23000, 23000), rule: { kind: "catalog" }, catalog: { retail: 25000, price: 23000, supply: 14000 } });
assert.deepEqual(r.flags.map((f) => f.code), ["retail_catalog", "supply_catalog"]);
assert.deepEqual(r.fix, { retail_price: 25000, supply_price: 14000 });
// 혜택: 표시가 < 판매가일 때만
assert.equal(auditProduct({ product: p(30000, 30000, 19500), rule: { kind: "commission", rate: 35 }, benefitPrice: 27000 }).benefit, 27000);
assert.equal(auditProduct({ product: p(30000, 30000, 19500), rule: { kind: "commission", rate: 35 }, benefitPrice: 30000 }).benefit, 0);

// 묶음(1+1 등): 단가표 값 × 묶음 수량, 옵션마다 다르면 판단하지 않음
const entries = new Map([["IT-1", { originalPrice: 10000, currentSalePrice: 9000, supplyPrice: 6000 }], ["IT-2", { originalPrice: 12000, currentSalePrice: 12000, supplyPrice: 7000 }]]);
assert.deepEqual(catalogExpectation([{ entryCode: "IT-1", qty: 2 }], entries), { retail: 20000, price: 18000, supply: 12000 });
assert.deepEqual(catalogExpectation([{ entryCode: "IT-1" }, { entryCode: "IT-2" }], entries), { multi: true });

// 전체 묶기: 공급사 코드 → 브랜드, 같은 코드 여러 브랜드면 수수료 규칙이 있는 쪽
const brands = [
  { id: "b1", name: "트러스티(B2B)", cafe24Supplier: "S1", settlementType: "prepay_debt", commissionRate: 0 },
  { id: "b2", name: "트러스티(온라인)", cafe24Supplier: "s1", settlementType: "prepay_fee", commissionRate: 25 },
  { id: "b3", name: "패디펫", cafe24Supplier: "S2", settlementType: "prepay_debt", priceBasis: "catalog" }
];
const products = [
  { product_no: 10, product_name: "A", supplier_code: "S1", price: "20000.00", retail_price: "20000.00", supply_price: "20000.00" },
  { product_no: 11, product_name: "B", supplier_code: "S1", price: "20000.00", retail_price: "20000.00", supply_price: "15000.00" },
  { product_no: 20, product_name: "C", supplier_code: "S2", price: "9500.00", retail_price: "9500.00", supply_price: "9500.00" },
  { product_no: 30, product_name: "D", supplier_code: "S9", price: "5000.00", retail_price: "5000.00", supply_price: "5000.00" }
];
const audit = buildAudit({
  products, discounts: [{ productNo: 11, pcDiscountPrice: 18000, mobileDiscountPrice: 18000 }], brands, today: "2026-11-28",
  links: [{ productNo: 20, status: "linked", entryCode: "IT-1", qty: 1 }], catalogFor: () => entries
});
const g = Object.fromEntries(audit.groups.map((x) => [x.supplierCode, x]));
assert.equal(g.S1.rule.kind, "commission");
assert.equal(g.S1.brandName, "트러스티(B2B) / 트러스티(온라인)");
assert.equal(g.S1.flagged, 1); // 11번은 수수료 기준(15000)과 맞음
assert.equal(g.S1.benefit, 1);
assert.deepEqual(g.S2.rows[0].fix, { retail_price: 10000, supply_price: 6000 });
assert.equal(g.S2.rows[0].flags.find((f) => f.field === "price").code, "price_catalog"); // 판매가는 표시만
assert.equal(g.S9.rows[0].flags[0].code, "brand_missing");
assert.equal(audit.total, 4);

// 반영 직전 확인: 다시 계산한 값과 같을 때만 쓴다
assert.deepEqual(confirmFix({ supply_price: 13000 }, { fix: { supply_price: 13000 } }), { supply_price: 13000 });
assert.deepEqual(confirmFix({ supply_price: 13000 }, { fix: { supply_price: 13500 } }), {});
assert.deepEqual(confirmFix({ supply_price: 13000, price: 1 }, { fix: { supply_price: 13000 } }), { supply_price: 13000 }); // 판매가는 받지 않는다

// 공급가 일괄 맞추기 보류: 배송비 기준이 공급가 / 공급가형 / 한 코드에 정산 조건이 다른 브랜드
assert.match(supplyHoldReason([{ name: "펫페이스", settlementType: "prepay_fee", commissionRate: 65, shippingThresholdBase: "supply" }]), /배송비/);
assert.match(supplyHoldReason([{ name: "리케이", settlementType: "prepay_supply" }]), /공급가형/);
assert.equal(supplyHoldReason([{ name: "누핀", settlementType: "prepay_fee", commissionRate: 35 }]), "");
assert.equal(g.S1.supplyHold.includes("정산 조건이 다른"), true); // 트러스티 온라인/B2B
assert.equal(g.S1.rows.find((r) => r.productNo === 10).fix.supply_price, undefined);
assert.ok(g.S1.rows.find((r) => r.productNo === 10).hold);

// 상품동기화가 본사 정가로 소비자가를 맞추는 공급사는 단가표 정가로 소비자가를 덮지 않는다(기준 하나)
const synced = buildAudit({ products: [products[2]], discounts: [], brands, today: "2026-11-28",
  links: [{ productNo: 20, status: "linked", entryCode: "IT-1", qty: 1 }], catalogFor: () => entries, syncedCodes: ["S2"] });
assert.deepEqual(synced.groups[0].rows[0].fix, { supply_price: 6000 });
// 본사 할인을 판매가로 따라가는 중 + 혜택 → 이중 할인
const dbl = buildAudit({ products: [products[1]], discounts: [{ productNo: 11, pcDiscountPrice: 18000 }], brands: [brands[1]], today: "2026-11-28",
  catalogFor: () => entries, follows: new Map([[11, { sale: 20000, original: 25000 }]]) });
assert.ok(dbl.groups[0].rows[0].flags.some((f) => f.code === "double_discount"));

// 반영: 쓴 뒤 판매가가 바뀌면(카페24 자동 계산) 즉시 되돌리고 멈춘다
{
  const writes = [];
  const store = new Map([[1, { product_no: 1, product_name: "X", supplier_code: "S3", price: "30000.00", retail_price: "30000.00", supply_price: "30000.00" }],
    [2, { product_no: 2, product_name: "Y", supplier_code: "S3", price: "20000.00", retail_price: "20000.00", supply_price: "20000.00" }]]);
  let shift = true;
  const api = {
    fetchProductsWithVariants: async (_t, nos) => nos.map((n) => ({ ...store.get(n) })),
    fetchProduct: async (_t, no) => ({ ...store.get(no), price: shift ? "27000.00" : store.get(no).price }),
    updateProduct: async (_t, no, patch) => { writes.push({ no, patch }); }
  };
  const pa = createPriceAudit({ withCafe24: (run) => run("tok"), api, readDb: async () => ({ brands: [{ id: "b9", name: "Z", cafe24Supplier: "S3", settlementType: "prepay_fee", commissionRate: 30 }] }),
    listLinks: async () => [], catalogFor: () => new Map(), effectiveBrand: (b) => b, today: () => "2026-11-28", log: { error() {} } });
  await pa.apply([{ productNo: 1, fix: { supply_price: 21000 } }, { productNo: 2, fix: { supply_price: 14000 } }], "t");
  for (let i = 0; i < 50 && pa.state().job.status === "running"; i++) await new Promise((r) => setTimeout(r, 10));
  const res = pa.state().job.result;
  assert.equal(res.applied.length, 0);
  assert.equal(res.failed.length, 1);
  assert.ok(res.stopped);
  assert.deepEqual(writes, [{ no: 1, patch: { supply_price: 21000 } }, { no: 1, patch: { price: 30000, supply_price: 30000, retail_price: 30000 } }]); // 2번은 쓰지 않음
  // 판매가가 그대로면 정상 반영
  shift = false; writes.length = 0;
  await pa.apply([{ productNo: 2, fix: { supply_price: 14000 } }], "t");
  for (let i = 0; i < 50 && pa.state().job.status === "running"; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(pa.state().job.result.applied.length, 1);
  assert.deepEqual(writes, [{ no: 2, patch: { supply_price: 14000 } }]);
}

// 수수료 0% 선입금 등은 공급가가 입금액에 영향 없음 → 점검·차단 안 함
assert.deepEqual(supplyRuleFor({ settlementType: "prepay_debt", commissionRate: 0 }), { kind: "open" });
assert.equal(auditProduct({ product: p(30000, 30000, 30000), rule: { kind: "open" } }).flags.length, 0);
// 회원가 사이트 공급사 코드는 수수료 규칙으로 덮지 않는다
const mem = buildAudit({ products: [products[0]], discounts: [], brands: [brands[1]], today: "2026-11-28", catalogFor: () => entries, memberCodes: ["S1"] });
assert.equal(mem.groups[0].rule.kind, "member");
assert.deepEqual(mem.groups[0].rows, []);
// 본사 할인을 따라가는 상품은 공급가를 여기서 고치지 않는다
const fol = buildAudit({ products: [products[0]], discounts: [], brands: [brands[1]], today: "2026-11-28", catalogFor: () => entries, follows: new Map([[10, { sale: 18000 }]]) });
assert.equal(fol.groups[0].rows[0].fix.supply_price, undefined);
assert.match(fol.groups[0].rows[0].hold, /따라가는 중/);

// 신상품 등록: 공급가는 브랜드 규칙, 소비자가 = 정가
assert.equal(registerSupplyPrice(30000, {}, { price: "10000.00", supply_price: "7000.00" }, { kind: "commission", rate: 35 }), 19500);
assert.equal(registerSupplyPrice(30000, { salePrice: 21000 }, null, { kind: "member" }), 21000);
assert.equal(registerSupplyPrice(30000, {}, { price: "10000.00", supply_price: "7000.00" }, null), 21000); // 규칙 없으면 기준 상품 비율
const created = buildCreateRequest({ source: { sourceNo: 1, name: "x", price: 30000, options: [] }, template: { price: "10000.00", supply_price: "7000.00" },
  settings: { id: "munikund", supplyRule: { kind: "commission", rate: 40 } }, productName: "x", descriptionHtml: "" });
assert.equal(created.retail_price, 30000);
assert.equal(created.supply_price, 18000);

console.log("price_audit_verify OK");
