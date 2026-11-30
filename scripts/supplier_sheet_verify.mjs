// node scripts/supplier_sheet_verify.mjs — 공급사 일괄 엑셀(빈칸 = 수정 없음, '-' = 지움, 고를 값, 규칙 시작일)
import assert from "node:assert/strict";
import { exportSupplierRows, planSupplierImport, SUPPLIER_HEADERS } from "../lib/supplier-sheet.mjs";

const brands = [
  { id: "b1", code: "BR-0001", name: "뮤니쿤트", type: "brand", isActive: true, cafe24Supplier: "S00000TM", settlementType: "prepay_debt", commissionRate: 40,
    payAfterShipping: false, operatedBrands: [{ name: "뮤니쿤트" }], bankName: "기업", bankAccount: "0411", shipForm: { enabled: true, senderName: "허소미", fileLabel: "뮤니 발주서" } },
  { id: "b2", code: "BR-0002", name: "스쿱543", type: "brand", isActive: true, cafe24Supplier: "S00000YQ", settlementType: "prepay_debt", commissionRate: 25, transferAccountId: "AC1", bankName: "신한" }
];
const rows = exportSupplierRows(brands);
assert.equal(rows[0][0], "설명");
assert.equal(rows.length, 3);
const head = SUPPLIER_HEADERS;
const asObj = (arr) => Object.fromEntries(head.map((h, i) => [h, arr[i]]));
// 그대로 다시 올리면 바뀌는 것 없음
let plan = planSupplierImport(rows.map(asObj), brands);
assert.deepEqual(plan, { changes: [], skipped: [] });

// 빈칸은 수정 없음 / 값을 바꾼 칸만
const edited = rows.map((r) => [...r]);
const col = (h) => head.indexOf(h);
for (let c = 2; c < head.length; c++) edited[1][c] = ""; // 뮤니쿤트 줄 전부 비움
edited[1][col("계약 수수료율(%)")] = "35";
edited[1][col("규칙 적용 시작일")] = "2026.12.1";
edited[1][col("입금 시점")] = "출고 후 입금";
edited[1][col("운영 브랜드")] = "뮤니쿤트, 뮤니펫";
edited[1][col("보내는 분 전화번호")] = "010-1234-5678";
edited[1][col("필수 메모")] = "-";
plan = planSupplierImport(edited.map(asObj), brands);
assert.equal(plan.changes.length, 1);
const ch = plan.changes[0];
assert.deepEqual(ch.diffs.map((d) => d.header), ["운영 브랜드", "계약 수수료율(%)", "입금 시점", "보내는 분 전화번호"]); // 필수 메모는 원래 비어 있어 '-'도 변화 없음
assert.equal(ch.body.commissionRate, 35);
assert.equal(ch.body.ruleValidFrom, "2026-12-01");
assert.equal(ch.body.payAfterShipping, true);
assert.equal(ch.body.operatedBrands, "뮤니쿤트, 뮤니펫");
// 발주양식은 묶음 — 나머지 칸을 지금 값으로 채워 지워지지 않게
assert.equal(ch.body.shipFormSenderName, "허소미");
assert.equal(ch.body.shipFormFileLabel, "뮤니 발주서");
assert.equal(ch.body.shipFormEnabled, true);
// 수수료 안 바꾸고 시작일만 적으면 무시
const onlyDate = rows.map((r) => [...r]);
onlyDate[1][col("규칙 적용 시작일")] = "2026-12-01";
assert.deepEqual(planSupplierImport(onlyDate.map(asObj), brands).changes, []);

// 고를 값이 틀리면 그 줄은 건너뜀(이유 표시), 코드로 적어도 받음
const bad = rows.map((r) => [...r]);
bad[2][col("정산유형")] = "선매입";
bad[1][col("정산유형")] = "consignment";
plan = planSupplierImport(bad.map(asObj), brands);
assert.equal(plan.skipped.length, 1);
assert.match(plan.skipped[0].reason, /정산유형/);
assert.equal(plan.changes[0].body.settlementType, "consignment");

// 계좌관리 계좌가 연결된 공급사의 은행 칸은 반영하지 않음(알림)
const bank = rows.map((r) => [...r]);
bank[2][col("입금은행명")] = "국민";
plan = planSupplierImport(bank.map(asObj), brands);
assert.equal(plan.changes.length, 0); // 은행 칸만 고쳤으면 반영할 것이 없음
assert.match(plan.skipped[0].reason, /계좌관리/);

// ID 없는 줄·모르는 ID
plan = planSupplierImport([{ ID: "", "공급사 관리명": "새거" }, { ID: "zz", "공급사 관리명": "x" }], brands);
assert.equal(plan.skipped.length, 2);

// 엑셀을 거치며 바뀐 공백·줄바꿈은 변화가 아님
{
  const b = [{ id: "b9", name: "로렌츠", type: "brand", isActive: true, requiredMemo: "실 배송규정\n10만원 미만 5,000원 " }];
  const r = exportSupplierRows(b);
  r[1][head.indexOf("필수 메모")] = "실 배송규정 10만원 미만 5,000원";
  assert.deepEqual(planSupplierImport(r.map(asObj), b).changes, []);
}

// 숫자 칸 '-' = 지움(쇼핑몰 번호)
{
  const b = [{ id: "s1", name: "B2B", type: "brand", isActive: true, cafe24ShopNo: 3 }];
  const r = exportSupplierRows(b);
  r[1][head.indexOf("카페24 쇼핑몰 번호")] = "-";
  const pl = planSupplierImport(r.map(asObj), b);
  assert.equal(pl.changes[0].body.cafe24ShopNo, "");
}

console.log("supplier_sheet_verify OK");
