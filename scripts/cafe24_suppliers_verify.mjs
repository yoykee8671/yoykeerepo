// node scripts/cafe24_suppliers_verify.mjs — 카페24 공급사 목록 읽기·ERP 대조 규칙
import assert from "node:assert/strict";
import { buildRequestDrafts } from "../lib/cafe24-collect.mjs";
import { loadServerFunctions } from "./lib/server-fns.mjs";
import { parseSupplierList, settlementOf, compareSuppliers, suggestBrandsFor, decodeSupplierFile, isManaged } from "../lib/cafe24-suppliers.mjs";

const head = "공급사명*,공급사코드,사용여부*,공급사유형*,공급사구조*,거래상태*,거래상품유형,정산유형*,정산주기,정산상세,계좌은행,계좌번호,사업자등록번호,사업자상호명";
const csv = [
  head,
  'MUNIKUND,S00000TM,T,C,BS,A,반려동물 용품,"P,25.00",C,A,기업은행,04111540401018,477-08-00910,뮤니쿤트',
  'SCOOP543,S00000YQ,T,C,BS,A,반려동물 용품,"P,25.00",C,B,기업은행,,,',
  'BONJOUR TOUTOU,S0000BAK,T,C,BS,A,반려동물 용품,"P,25.00",A,"31,C,31",신한은행,110-287-572801,,',
  'PADITPET,S00000DA,T,C,SF,A,반려동물 용품,D,C,A,신한은행,140-010-476830,105-87-73212,㈜아카바코퍼레이션',
  'NOONOOSOOM,S0000BGM,T,C,BS,P,반려동물 용품,"P,25.00",A,"31,C,31",,,,누누숨',
  'YOSEMITE,S00000SH,F,C,BS,N,반려동물 용품,"P,25.00",A,"1,A,20",,,,',
  'COCO,S00000XR,T,C,BS,A,반려동물 용품,"P,25.00",C,A,농협,312-0138-497-91,,',
  'HONEST MEAL,S00000RB,T,C,BS,A,반려동물 용품,"P,27.00",C,A,하나은행,1.3391E+13,1968700976,어니스트밀 주식회사',
  ''
].join("\r\n");
const list = parseSupplierList("﻿" + csv);
assert.equal(list.length, 8);
assert.deepEqual(settlementOf("P,25.00", "C", "A"), { kind: "fee", rate: 25, cycle: "daily_paid" });
assert.deepEqual(settlementOf("P,25.00", "C", "B"), { kind: "fee", rate: 25, cycle: "daily_shipped" });
assert.deepEqual(settlementOf("P,25.00", "A", "31,C,31"), { kind: "fee", rate: 25, cycle: "monthly_delivered" });
assert.deepEqual(settlementOf("D", "C", "A"), { kind: "buy", rate: 0, cycle: "daily_paid" });
const mun = list.find((s) => s.code === "S00000TM");
assert.equal(mun.bizNo, "4770800910");
assert.equal(list.find((s) => s.code === "S00000RB").bizNo, "1968700976");
assert.equal(isManaged(list.find((s) => s.code === "S0000BGM")), false); // 거래중지
assert.equal(isManaged(list.find((s) => s.code === "S00000SH")), false); // 사용 안 함
// 계좌 칸은 저장하지 않는다
assert.equal(JSON.stringify(list).includes("04111540401018"), false);

// 파일 형식 확인
assert.throws(() => parseSupplierList("a,b\n1,2"), /공급사 목록 파일이 아닙니다/);
// EUC-KR 파일도 읽는다
const euc = Buffer.from([0xb0, 0xf8, 0xb1, 0xde, 0xbb, 0xe7, 0xb8, 0xed]); // "공급사명" in EUC-KR
assert.equal(decodeSupplierFile(euc), "공급사명");

const brands = [
  { id: "b1", name: "뮤니쿤트", type: "brand", isActive: true, cafe24Supplier: "S00000TM", settlementType: "prepay_debt", commissionRate: 40 },
  { id: "b2", name: "스쿱543", type: "brand", isActive: true, cafe24Supplier: "S00000YQ", settlementType: "prepay_debt", commissionRate: 25, payAfterShipping: false },
  { id: "b3", name: "봉쥬르뚜뚜", type: "brand", isActive: true, cafe24Supplier: "S0000BAK", settlementType: "consignment", commissionRate: 25 },
  { id: "b4", name: "아카바코퍼레이션 (패디펫)", type: "brand", isActive: true, cafe24Supplier: "S00000DA", settlementType: "prepay_debt", priceBasis: "catalog", commissionRate: 0 },
  { id: "b5", name: "누누숨", type: "brand", isActive: true, cafe24Supplier: "", settlementType: "prepay_fee", commissionRate: 25 },
  { id: "b6", name: "테일하이", type: "brand", isActive: true, cafe24Supplier: "S00000SH", settlementType: "prepay_debt", commissionRate: 25 },
  { id: "b7", name: "위러브코코", type: "brand", isActive: true, cafe24Supplier: "", businessName: "COCO", settlementType: "consignment", commissionRate: 25 },
  { id: "b8", name: "어니스트밀", type: "brand", isActive: true, cafe24Supplier: "S00000RB", settlementType: "prepay_debt", commissionRate: 25 },
  { id: "r1", name: "패디펫_푸드 단가표", type: "reference", isActive: false, cafe24Supplier: "S00000DA" }
];
const r = compareSuppliers(list, brands);
const issuesOf = (id) => r.mismatches.filter((m) => m.brandId === id).flatMap((m) => m.issues.map((i) => i.field));
assert.deepEqual(issuesOf("b1"), ["rate"]);       // 25 vs 40
assert.deepEqual(issuesOf("b2"), ["cycle"]);      // 배송시작 후인데 출고 후 입금 꺼짐
assert.deepEqual(issuesOf("b3"), []);             // 위탁·월정산 맞음
assert.deepEqual(issuesOf("b4"), []);             // 매입형 ↔ 단가표 기준
assert.deepEqual(issuesOf("b8"), ["rate"]);       // 27 vs 25
assert.equal(r.ok, 2);
// 테일하이: 카페24 사용 안 함 → 비활성 후보
assert.deepEqual(r.deactivate.map((d) => d.brandId), ["b6", "b5"]); // 누누숨은 코드가 없지만 이름이 거래중지 공급사와 같음
assert.equal(r.deactivate.find((d) => d.brandId === "b5").guessed, true);
// COCO: ERP 연결 없음, '위러브코코' 추천
const coco = r.links.find((l) => l.supplier.code === "S00000XR");
assert.ok(coco);
assert.equal(coco.suggestions[0]?.brandId, "b7");
// 참고시트는 대조하지 않는다
assert.ok(!r.mismatches.some((m) => m.brandId === "r1"));
// 사업자번호 같으면 강하게 추천
assert.equal(suggestBrandsFor({ name: "HONEST MEAL", bizName: "", bizNo: "1968700976" }, [{ id: "x", name: "어니스트밀", businessNumber: "196-87-00976" }])[0].score >= 10, true);

// 자동 입금요청 수집: 거래중지·참고시트는 받지 않고, 같은 코드의 B2B 단위는 B2B몰(쇼핑몰 번호) 주문만 받는다
{
  const order = (id, shop, code) => ({ order_id: id, shop_no: shop, paid: "T", order_date: "2026-11-30T10:00:00+09:00",
    items: [{ supplier_id: code, supplier_name: code, order_item_code: `${id}-1`, product_price: "10000.00", option_price: "0.00", quantity: 1, order_status: "N20" }] });
  const units = [
    { id: "on", name: "트러스티(온라인)", cafe24Supplier: "S0000CDF", isActive: true, type: "brand" },
    { id: "b2b", name: "트러스티(B2B)", cafe24Supplier: "S0000CDF", cafe24ShopNo: 3, isActive: true, type: "brand" },
    { id: "off", name: "온힐", cafe24Supplier: "S0000CEX", isActive: false, type: "brand" },
    { id: "ref", name: "단가표", cafe24Supplier: "S00000DA", isActive: false, type: "reference" }
  ];
  const r = buildRequestDrafts({ orders: [order("A", 1, "S0000CDF"), order("B", 3, "S0000CDF"), order("C", 1, "S0000CEX"), order("D", 1, "S00000DA")], brands: units });
  assert.deepEqual(r.drafts.map((d) => `${d.orderNo}:${d.brandId}`), ["A:on", "B:b2b"]);
}

// 사입업체(SF)는 카페24 매입형 + ERP 공제 수수료가 정상(니드포펫·펫페이스)
import("../lib/cafe24-suppliers.mjs").then(({ supplierIssues }) => {
  assert.deepEqual(supplierIssues({ paymentKind: "buy", structure: "SF", cycle: "daily_paid" }, { settlementType: "prepay_fee", commissionRate: 30 }), []);
  assert.equal(supplierIssues({ paymentKind: "buy", structure: "BS", cycle: "daily_paid" }, { settlementType: "prepay_fee", commissionRate: 30 })[0].field, "kind");
  console.log("cafe24_suppliers_verify OK (SF)");
});
// 월 정산: 같은 코드의 온라인/B2B 단위를 쇼핑몰 번호로 가른다, 중복 연결 막기
{
  const f = loadServerFunctions(["cafe24RowMatchesBrand", "assertNoCodeClash", "cleanSupplierCode"]);
  const on = { id: "on", cafe24Supplier: "S0000CDF", isActive: true, type: "brand" };
  const b2b = { id: "b2b", cafe24Supplier: "S0000CDF", cafe24ShopNo: 3, isActive: true, type: "brand" };
  const db = { brands: [on, b2b] };
  const row = (shop) => ({ "공급사": "S0000CDF", "공급사명": "트러스티푸드", ...(shop ? { "쇼핑몰": String(shop) } : {}) });
  assert.equal(f.cafe24RowMatchesBrand(row(1), on, db), true);
  assert.equal(f.cafe24RowMatchesBrand(row(3), on, db), false);
  assert.equal(f.cafe24RowMatchesBrand(row(3), b2b, db), true);
  assert.equal(f.cafe24RowMatchesBrand(row(0), on, db), true); // 쇼핑몰 칸 없는 줄 = 기본몰
  assert.equal(f.cafe24RowMatchesBrand(row(3), on), true);      // db 없이 부르면 예전처럼 코드만
  assert.throws(() => f.assertNoCodeClash(db, { id: "x", cafe24Supplier: "S0000CDF", isActive: true, type: "brand" }), /이미 거래중인/);
  f.assertNoCodeClash(db, { id: "x", cafe24Supplier: "S0000CDF", cafe24ShopNo: 5, isActive: true, type: "brand" }); // 다른 쇼핑몰이면 허용
  f.assertNoCodeClash(db, { id: "x", cafe24Supplier: "S0000CDF", isActive: false, type: "brand" });             // 거래중지는 허용
  assert.equal(f.cleanSupplierCode(" s00000tm "), "S00000TM");
  assert.throws(() => f.cleanSupplierCode("KOGONGCAT"), /S로 시작하는 코드/);
}

console.log("cafe24_suppliers_verify OK");
