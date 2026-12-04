// 고객CS 문자: 주문 품절·출고 지연 등을 주문 고객에게 알린다(2026-12-04 사용자 요청, 대표만 시험 중).
//
// - pay 는 고객 연락처를 끌어오지 않는다. 받는 번호는 담당자가 붙여 넣고, 기록에는 가린 번호만 남긴다.
// - 상품명·옵션·수량은 주문번호로 불러와(입금요청에 저장된 품목, 없으면 카페24 주문 품목) 문구에 채운다.
// - 문구는 템플릿 + {변수}. 보내기 전에 담당자가 고칠 수 있다.
// 계산만 한다. 발송·저장은 server.js.

import { isMobile, smsBytes } from "./ship-notify.mjs";

export { isMobile, smsBytes };

export const CS_VARS = ["주문번호", "주문자", "브랜드", "상품", "상품목록", "예상출고일", "환불금액", "대체상품", "고객센터"];

export const DEFAULT_CS_TEMPLATES = [
  { id: "soldout_before", name: "품절 안내(입금 전)", text: "[우프] {주문자}님, 주문하신 {상품}이(가) 본사 품절로 출고가 어렵게 되었습니다. 해당 주문은 취소 처리해 드리겠습니다. 불편을 드려 죄송합니다. 문의: {고객센터}" },
  { id: "soldout_refund", name: "품절 안내(입금 후·환불)", text: "[우프] {주문자}님, 주문하신 {상품}이(가) 본사 품절로 출고가 어렵게 되었습니다. 결제하신 {환불금액}원은 환불해 드리겠습니다. 불편을 드려 죄송합니다. 문의: {고객센터}" },
  { id: "partial", name: "일부 품절(부분 취소)", text: "[우프] {주문자}님, 주문({주문번호}) 중 {상품}이(가) 본사 품절로 출고가 어렵습니다. 해당 상품({환불금액}원)만 부분 취소·환불해 드리고, 나머지 상품은 정상 출고됩니다. 불편을 드려 죄송합니다. 문의: {고객센터}" },
  { id: "delay", name: "출고 지연", text: "[우프] {주문자}님, 주문하신 {상품}이(가) 본사 사정으로 출고가 지연되어 {예상출고일} 출고 예정입니다. 기다리게 해드려 죄송합니다. 문의: {고객센터}" },
  { id: "substitute", name: "대체 상품 제안", text: "[우프] {주문자}님, 주문하신 {상품}이(가) 본사 품절입니다. {대체상품}(으)로 변경해 보내드릴 수 있는데, 원하시면 회신 부탁드립니다. 원치 않으시면 취소·환불해 드리겠습니다. 문의: {고객센터}" },
  { id: "free", name: "직접 쓰기", text: "[우프] {주문자}님, " }
];

export function templatesOf(saved) {
  return Array.isArray(saved) && saved.length ? saved : DEFAULT_CS_TEMPLATES;
}

const won = (n) => Math.round(Number(n || 0)).toLocaleString("ko-KR");

// 품목 이름: "상품명(옵션) ×2"
export function itemLabel(it, { withQty = true } = {}) {
  const opt = String(it.optionName || "").trim();
  return `${String(it.itemName || "").trim()}${opt ? `(${opt})` : ""}${withQty && Number(it.quantity) > 1 ? ` ×${Number(it.quantity)}` : ""}`;
}

// 고른 품목으로 변수 채우기. 여러 개면 {상품}은 "A 외 n건", {상품목록}은 줄바꿈 목록.
export function buildVars(order, picked, extra = {}) {
  const items = picked.length ? picked : order.items || [];
  const first = items[0] ? itemLabel(items[0], { withQty: false }) : "";
  const refund = items.reduce((s, it) => s + Number(it.amount ?? (Number(it.unitPrice || 0) * Number(it.quantity || 1))), 0);
  return {
    주문번호: order.orderNo || "",
    주문자: order.customerName || "고객",
    브랜드: order.brandName || "",
    상품: items.length > 1 ? `${first} 외 ${items.length - 1}건` : first,
    상품목록: items.map((it) => `- ${itemLabel(it)}`).join("\n"),
    예상출고일: extra.예상출고일 || "",
    환불금액: extra.환불금액 || (refund ? won(refund) : ""),
    대체상품: extra.대체상품 || "",
    고객센터: extra.고객센터 || ""
  };
}

export function fillCsTemplate(text, vars) {
  // 값이 빈 칸은 {칸} 그대로 남겨 보내기 전에 걸리게 한다.
  return String(text || "").replace(/\{([^}]+)\}/g, (m, key) => (key in vars && vars[key] !== "" ? vars[key] : m));
}

// 아직 채워지지 않은 변수(예: {예상출고일})가 남았으면 보내기 전에 알려 준다.
export function unfilled(text) {
  return [...new Set((String(text || "").match(/\{([^}]+)\}/g) || []).map((m) => m.slice(1, -1)))];
}

export const digitsOnly = (v) => String(v || "").replace(/\D/g, "");
export function maskPhone(v) {
  const d = digitsOnly(v);
  return d.length >= 10 ? `${d.slice(0, 3)}-****-${d.slice(-4)}` : "***";
}
// 90byte 넘으면 장문(LMS).
export const smsType = (text) => (smsBytes(text) > 90 ? "LMS" : "SMS");

// 입금요청(pay 에 저장된 주문)에서 품목 → CS 주문 모양.
export function orderFromRequest(r) {
  return {
    source: "request", orderNo: r.orderNo || "", brandName: r.brandName || "", customerName: r.customerName || "",
    status: r.status || "", paid: r.status === "paid",
    items: (r.lineItems || []).map((l, i) => ({ key: l.orderItemCode || `L${i}`, itemName: l.itemName || "", optionName: l.optionName || "",
      quantity: Number(l.quantity || 1), unitPrice: Number(l.unitSalePrice || 0), amount: Number(l.totalSaleAmount || 0) }))
  };
}
// 카페24 주문(품목만 받은 것) → CS 주문 모양. 주문자 이름은 문구에만 쓰고 저장하지 않는다.
export function orderFromCafe24(o, brandBySupplier = () => "") {
  const items = (o.items || []).map((it, i) => {
    const qty = Math.max(1, Number(it.quantity || 1));
    const unit = Number(it.product_price || 0) + Number(it.option_price || 0);
    return { key: it.order_item_code || `L${i}`, itemName: it.product_name || it.product_name_default || "", optionName: it.option_value || "",
      quantity: qty, unitPrice: unit, amount: unit * qty, supplierId: it.supplier_id || "", status: it.order_status || "" };
  });
  return { source: "cafe24", orderNo: String(o.order_id || ""), brandName: [...new Set(items.map((it) => brandBySupplier(it.supplierId)).filter(Boolean))].join(", "),
    customerName: o.billing_name || "", status: o.paid === "T" ? "paid" : "", paid: o.paid === "T", items };
}
