// node scripts/price_asof_verify.mjs — 단가표는 주문일 기준(행사 단가·예정 개정), 빈 현재 판매가 처리
import assert from "node:assert/strict";
import { loadServerFunctions } from "./lib/server-fns.mjs";

const f = loadServerFunctions(["getLatestPriceCatalog", "buildCanonPriceMatcher", "priceDraft", "normalizePriceFields", "draftAsOf", "kstToday", "computeSettlementResult"]);

const brand = { id: "b1", name: "패디", priceBasis: "catalog", settlementType: "prepay_debt", commissionRate: 0, cafe24Supplier: "S1", shippingPolicyType: "free" };
const row = (extra) => ({ id: `p${Math.random()}`, code: "IT-1", brandId: "b1", itemCode: "", itemName: "오리 5kg", isActive: true, updatedAt: "2026-11-01T00:00:00Z", ...extra });
const db = {
  brands: [brand],
  promotionRules: [],
  priceAliases: [],
  priceEntries: [
    row({ originalPrice: 30000, salePrice: 30000, currentSalePrice: 30000, supplyPrice: 20000, effectiveFrom: "2026-01-01" }),
    // 본사 할인 따라가기로 생긴 행사 줄(끝나서 닫힘)
    row({ originalPrice: 30000, salePrice: 24000, currentSalePrice: 24000, supplyPrice: 16000, effectiveFrom: "2026-12-01", effectiveTo: "2026-12-05" }),
    // 미리 넣어 둔 내년 개정
    row({ originalPrice: 32000, salePrice: 32000, currentSalePrice: 32000, supplyPrice: 21000, effectiveFrom: "2027-01-01" })
  ]
};
const priceOn = (asOf) => f.getLatestPriceCatalog(db, "b1", asOf)[0].currentSalePrice;
assert.equal(priceOn("2026-11-01"), 30000);
assert.equal(priceOn("2026-12-03"), 24000); // 행사 기간 주문
assert.equal(priceOn("2026-12-10"), 30000); // 행사 끝난 뒤
assert.equal(priceOn("2027-02-01"), 32000); // 개정 뒤
// 오늘 기준: 시작일이 미래인 개정 줄은 오늘 가격이 아니다
if (f.kstToday() < "2026-12-01") assert.equal(f.getLatestPriceCatalog(db, "b1")[0].currentSalePrice, 30000);
// 예정 줄밖에 없는 새 품목은 그대로 보인다(목록에서 사라지지 않게)
const onlyFuture = { ...db, priceEntries: [row({ itemName: "신상", originalPrice: 9000, salePrice: 9000, currentSalePrice: 9000, effectiveFrom: "2099-01-01" })] };
assert.equal(f.getLatestPriceCatalog(onlyFuture, "b1", "2026-12-01").length, 1);

// 매칭도 같은 날짜
assert.equal(f.buildCanonPriceMatcher(db, brand, "2026-12-03").match("오리 5kg").price, 24000);
assert.equal(f.buildCanonPriceMatcher(db, brand, "2026-12-10").match("오리 5kg").price, 30000);

// 자동 입금요청 초안: 주문일 기준
assert.equal(f.draftAsOf({ orderedAt: "2026-12-03T10:00:00+09:00" }), "2026-12-03");
assert.equal(f.draftAsOf({ orderNo: "20261204-0000012" }), "2026-12-04");
const draft = (orderedAt) => ({ brandId: "b1", orderNo: "20261203-0000001", orderedAt, cafe24ShippingFee: 0,
  lineItems: [{ itemName: "오리 5kg", itemCode: "", quantity: 2, originalPrice: 30000, unitSalePrice: 24000, totalSaleAmount: 48000, unitSupplyPrice: 0 }] });
assert.equal(f.priceDraft(db, draft("2026-12-03T10:00:00+09:00")).productSalesAmount, 48000);
assert.equal(f.priceDraft(db, draft("2026-12-10T10:00:00+09:00")).productSalesAmount, 60000);

// 수수료율도 주문일 기준 계약 규칙
const ruled = {
  ...db,
  brands: [{ id: "b2", name: "수수료", settlementType: "prepay_fee", commissionRate: 30, shippingPolicyType: "free",
    ruleHistory: [{ validFrom: "2000-01-01", commissionRate: 25, shippingPolicyType: "free" }, { validFrom: "2026-12-01", commissionRate: 30, shippingPolicyType: "free" }] }]
};
const feeDraft = (orderedAt) => ({ brandId: "b2", orderNo: "x", orderedAt, cafe24ShippingFee: 0,
  lineItems: [{ itemName: "A", quantity: 1, originalPrice: 10000, unitSalePrice: 10000, totalSaleAmount: 10000 }] });
assert.equal(f.priceDraft(ruled, feeDraft("2026-11-30T23:00:00+09:00")).commissionRate, 25);
assert.equal(f.priceDraft(ruled, feeDraft("2026-12-01T00:10:00+09:00")).commissionRate, 30);

// 현재 판매가를 비우면 원판매가 − 할인금액, 0으로 저장된 줄은 그대로 0(기존 데이터는 바꾸지 않는다)
assert.equal(f.normalizePriceFields({ originalPrice: 30000, discountPrice: 5000, salePrice: "" }).currentSalePrice, 25000);
assert.equal(f.normalizePriceFields({ originalPrice: 30000 }).currentSalePrice, 30000);
assert.equal(f.normalizePriceFields({ originalPrice: 30000, salePrice: 0 }).currentSalePrice, 0);
assert.equal(f.normalizePriceFields({ consumerPrice: 12000, salePrice: "11,000" }).currentSalePrice, 11000);

// 월 정산서(선입금, 단가표 기준): 행사 기간 주문은 행사가로 맞고, 개정을 늦게 넣어 '만든 날' 단가로 만든 입금요청은 경고로
{
  const sdb = { ...db, brands: [{ ...brand, cafe24Supplier: "패디" }], requests: [] };
  const crow = (orderNo, qty = 1) => ({ "주문번호": orderNo, "품목별 주문번호": `${orderNo}-01`, "공급사": "패디", "주문상품명(기본)": "오리 5kg", "상품옵션(기본)": "", "수량": String(qty),
    "배송완료일": "2026-12-08 10:00:00", "송장번호": "1", "환불상태": "", "환불완료일": "" });
  const req = (orderNo, sales, createdAt) => ({ id: orderNo, brandId: "b1", orderNo, status: "paid", paidAt: createdAt, productSalesAmount: sales, shippingFee: 0, depositAmount: sales,
    createdAt, lineItems: [{ itemName: "오리 5kg", quantity: 1, totalSaleAmount: sales }] });
  sdb.requests = [req("20261203-0000001", 24000, "2026-12-03T02:00:00Z"), req("20261207-0000002", 30000, "2026-12-07T02:00:00Z")];
  const r = f.computeSettlementResult(sdb, sdb.brands[0], 2026, 12, [crow("20261203-0000001"), crow("20261207-0000002")], []);
  assert.equal(r.errors.filter((e) => e.type === "amount_mismatch").length, 0, JSON.stringify(r.errors));
  // 같은 주문인데 입금요청이 정가로 만들어졌다면(행사 줄을 늦게 넣음) → 만든 날 단가와 같으면 경고, 아니면 오류
  sdb.requests[0] = req("20261203-0000001", 30000, "2026-12-03T02:00:00Z");
  const r2 = f.computeSettlementResult(sdb, sdb.brands[0], 2026, 12, [crow("20261203-0000001")], []);
  assert.equal(r2.errors.filter((e) => e.type === "amount_mismatch").length, 1);
  sdb.requests[0] = req("20261203-0000001", 30000, "2026-12-07T02:00:00Z");
  const r3 = f.computeSettlementResult(sdb, sdb.brands[0], 2026, 12, [crow("20261203-0000001")], []);
  assert.equal(r3.errors.filter((e) => e.type === "amount_mismatch").length, 0);
  assert.ok(r3.warnings.some((w) => w.includes("입금요청을 만든 2026-12-07 단가")));
}

console.log("price_asof_verify OK");
