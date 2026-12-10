// 계산서 발행 요청(2026-12-10 사용자): 판매 주문이나 명세서(주문 없이 만든 것)에 걸고,
// 담당자가 '계산서 발행' 화면에서 모아 보고 발행 완료로 처리한다.
//
// - 요청 발행일(issueDate)과 입금기한(dueDate)은 따로다. 발행일은 계산서 작성일자, 입금기한은 돈 받을 날.
// - 판매 주문으로 만든 명세서에 요청하면 그 주문에 건다(한 건이 두 번 잡히지 않게).
// 계산만 한다. 저장·알림은 server.js.

import { INVOICE_TYPES } from "./sales-orders.mjs";

const s = (v, n = 200) => String(v ?? "").trim().slice(0, n);
const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "");

export function requestInvoice(prev, body, { partner, assignee, who, now, today }) {
  const type = INVOICE_TYPES.includes(body.type) ? body.type : "세금계산서";
  return {
    ...(prev || {}),
    type,
    status: type === "미발행" ? "issued" : "requested",
    email: s(body.email ?? partner?.invoiceEmail ?? ""),
    content: s(body.content, 500),
    issueDate: day(body.issueDate) || prev?.issueDate || today,
    dueDate: day(body.dueDate) || prev?.dueDate || "",
    requestedAt: now,
    requestedBy: who,
    ...(assignee ? { assigneeId: assignee.id, assigneeName: assignee.name || assignee.email || "" } : {})
  };
}

export function issueInvoice(inv, { date, who, today }) {
  return { ...inv, status: "issued", issuedAt: day(date) || inv.issueDate || today, issuedBy: who };
}

// 계산서 화면 한 줄. orders: 판매 주문, docs: 명세서·청구서(주문에 딸린 것은 주문 쪽 줄로 본다).
export function invoiceRows({ orders = [], docs = [], partners = [] }) {
  const pById = new Map(partners.map((p) => [p.id, p]));
  const linked = new Set(orders.map((o) => o.statementId).filter(Boolean));
  const row = (source, x, extra) => {
    const p = pById.get(x.partnerId) || {};
    return {
      key: `${source}:${x.id}`, source, id: x.id, partnerId: x.partnerId || "", partnerName: p.name || x.partnerName || "",
      businessNumber: p.businessNumber || "", subtotal: Number(x.subtotal || 0), vat: Number(x.vat || 0), total: Number(x.total || 0),
      ...extra, ...(x.invoice || {})
    };
  };
  const out = [];
  for (const o of orders) {
    if (!o.invoice?.requestedAt || o.cancelledAt) continue;
    out.push(row("sales", o, { code: o.code, docNo: o.statementNo || "", title: o.title || "", orderDate: o.orderDate || "" }));
  }
  for (const d of docs) {
    if (!d.invoice?.requestedAt || linked.has(d.id)) continue;
    const first = (d.lineItems || [])[0];
    out.push(row("doc", d, { code: d.docNo, docNo: d.docNo, title: first ? `${first.itemName || ""}${d.lineItems.length > 1 ? ` 외 ${d.lineItems.length - 1}건` : ""}` : "", orderDate: d.orderDate || "" }));
  }
  return out.sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)));
}

export const isWaiting = (r) => r.status === "requested";

// 팀챗 한 글로 묶기.
export function invoiceNoticeText(rows, { assignee = "", by = "" } = {}) {
  const won = (n) => `${Math.round(Number(n || 0)).toLocaleString("ko-KR")}원`;
  const total = rows.reduce((t, r) => t + Number(r.total || 0), 0);
  const head = `[계산서 발행 요청] ${rows.length}건 · 합계 ${won(total)}${assignee ? ` · 담당 ${assignee}` : ""}${by ? ` · 요청 ${by}` : ""}`;
  const lines = rows.map((r) => `- ${r.partnerName} · ${r.type} · ${won(r.total)} · 발행일 ${r.issueDate || "-"}${r.dueDate ? ` · 입금기한 ${r.dueDate}` : ""}${r.email ? ` · ${r.email}` : ""}${r.content ? ` · ${r.content}` : ""} (${r.code})`);
  return { title: `계산서 발행 요청 ${rows.length}건 ${won(total)}`, text: `${head}\n${lines.slice(0, 30).join("\n")}${lines.length > 30 ? `\n외 ${lines.length - 30}건` : ""}` };
}
