// 판매 주문 → 셀메이트 발주등록 파일(2026-12-10 사용자 요청, 테일릿부터 시험).
//
// - 주문번호는 우리 판매 주문 번호(SO-…)를 쓴다. 셀메이트가 주문번호로 중복을 거르므로
//   같은 주문을 두 번 올려도 두 번 발주되지 않는다. 주문서 하나 = 주문번호 하나.
// - 품목 1개 = 1행. 공급처·주문번호·받는 분 정보는 행마다 똑같이 반복한다.
// - 상품명이 조금 달라도 셀메이트 상품매칭이 잡는다. 상품코드는 있으면 넣는다
//   (바코드 → 카페24/단가표 코드 → 우리 품목코드).
// - 차감 줄(선금 공제·할인 등 단가가 음수)과 수량 0 줄은 출고할 물건이 아니라 뺀다.
// - 박스 줄(perBox): 판매처 설정에 따라 낱개 수량(박스 × 입수, 원래 상품명·코드)이나
//   박스코드(박스 상품코드, 박스 수)로 넣는다. 셀메이트 박스코드는 시험 중(2026-12-10).
// 계산만 한다. 엑셀 쓰기·내려주기는 server.js.

export const SELLMATE_ORDER_HEADERS = [
  "공급처", "주문번호", "상품코드", "상품명", "옵션명", "주문수량",
  "받는분성명", "받는분연락처", "우편번호", "받는분주소", "배송메세지"
];

const s = (v) => String(v ?? "").trim();

export function shippable(line) {
  // 배송비 줄은 물건이 아니라 발주에 넣지 않는다.
  return !line.isShipping && Number(line.quantity) > 0 && Number(line.unitPrice ?? 0) >= 0 && Number(line.grossUnitPrice ?? 0) >= 0 && s(line.itemName);
}

// orders: 판매 주문. supplierOf(order) → 공급처 이름, codeOf(line) → 상품코드.
export function boxLineOut(l, mode, codeOf) {
  if (!(Number(l.perBox) > 1)) return { code: codeOf(l), name: s(l.itemName), qty: Number(l.quantity) };
  if (mode === "boxCode") return { code: s(l.boxCode) || codeOf(l), name: s(l.itemName), qty: Number(l.quantity) };
  const base = { ...l, itemName: s(l.baseItemName) || s(l.itemName) };
  return { code: codeOf(base), name: base.itemName, qty: Number(l.quantity) * Number(l.perBox) };
}

export function buildSellmateOrderRows(orders, { supplierOf = (o) => o.partnerName, codeOf = () => "", boxModeOf = () => "units" } = {}) {
  const rows = [];
  const skipped = [];
  for (const o of orders || []) {
    const dp = o.deliveryPlace || {};
    const lines = (o.lineItems || []).filter(shippable);
    if (!lines.length) { skipped.push(`${o.code} 출고할 품목 없음`); continue; }
    if (!s(dp.address)) skipped.push(`${o.code} 받는 분 주소 없음`);
    const mode = boxModeOf(o);
    for (const l of lines) {
      const out = boxLineOut(l, mode, codeOf);
      rows.push([
        s(supplierOf(o)), s(o.code), s(out.code), out.name, s(l.optionName || l.spec), out.qty,
        s(dp.name || dp.contactName), s(dp.contactPhone), s(dp.zipcode), s(dp.address), s(o.deliveryMessage)
      ]);
    }
  }
  return { rows, skipped };
}

export function sellmateFileName(supplier, date = new Date()) {
  const kst = new Date(date.getTime() + 9 * 3600000).toISOString().slice(2, 10).replace(/-/g, "");
  const who = s(supplier).replace(/[\\/:*?"<>|]/g, "") || "판매주문";
  return `셀메이트발주_${who}_${kst}.xlsx`;
}
