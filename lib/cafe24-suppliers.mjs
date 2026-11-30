// 카페24 공급사 목록(관리자 › 공급사관리 › 엑셀/CSV 내려받기) 읽기와 ERP 공급사(brands) 대조.
// docs/supplier-model.md
//
// 연결 키는 공급사코드 하나다. 이름(국문·영문 섞임)으로는 연결하지 않고, 추천만 한다.
// 계좌·연락처 칸은 사장님 말로 오래된 값이 많아 저장하지 않는다(사업자번호·상호만 참고용으로).

// RFC 4180 CSV. 따옴표 안의 쉼표·줄바꿈·"" 를 처리한다.
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// 카페24 내려받기는 UTF-8(BOM) 또는 EUC-KR 이다. 깨진 글자가 나오면 EUC-KR 로 다시 읽는다.
export function decodeSupplierFile(buffer) {
  const utf8 = new TextDecoder("utf-8").decode(buffer).replace(/^﻿/, "");
  if (!utf8.includes("�")) return utf8;
  try { return new TextDecoder("euc-kr").decode(buffer); } catch { return utf8; }
}

const COLUMN = {
  name: "공급사명",
  code: "공급사코드",
  use: "사용여부",
  tradingType: "공급사유형",
  structure: "공급사구조",
  status: "거래상태",
  itemType: "거래상품유형",
  payment: "정산유형",
  period: "정산주기",
  periodDetail: "정산상세",
  bizNo: "사업자등록번호",
  bizName: "사업자상호명",
  ceo: "대표자명",
  memo: "메모",
  startDate: "거래개시일",
  stopDate: "거래중지일"
};

// 정산 방식 풀이.
//   정산유형 "P,25.00" = 수수료형 25%, "D" = 매입형
//   정산주기 C = 일정산(정산상세 A 결제완료 / B 배송시작), A = 월정산(정산상세 "31,C,31" — C 배송완료)
export function settlementOf(payment, period, detail) {
  const [kindRaw, rateRaw] = String(payment || "").split(",");
  const kind = kindRaw === "P" ? "fee" : kindRaw === "D" ? "buy" : "";
  const rate = kind === "fee" ? Number(rateRaw) || 0 : 0;
  let cycle = "";
  if (period === "C") cycle = String(detail || "").trim() === "B" ? "daily_shipped" : "daily_paid";
  else if (period === "A") cycle = /(^|,)C(,|$)/.test(String(detail || "")) ? "monthly_delivered" : "monthly";
  return { kind, rate, cycle };
}

export const CYCLE_LABEL = {
  daily_paid: "일정산 · 결제완료 후",
  daily_shipped: "일정산 · 배송시작 후",
  monthly_delivered: "월정산 · 배송완료 기준",
  monthly: "월정산"
};

export function parseSupplierList(text) {
  const rows = parseCsv(String(text || "").replace(/^\uFEFF/, ""));
  if (!rows.length) throw Object.assign(new Error("파일이 비어 있습니다."), { status: 400 });
  const head = rows[0].map((h) => String(h || "").trim());
  return parseSupplierObjects(rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""]))));
}

// 엑셀(xlsx)로 올린 경우: 머리줄 이름을 키로 하는 객체 줄들.
export function parseSupplierObjects(objects) {
  const list = (objects || []).map((o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [String(k).replace(/\*/g, "").trim(), v])));
  const has = (label) => list.some((o) => label in o);
  if (!has(COLUMN.code) || !has(COLUMN.name)) {
    throw Object.assign(new Error("카페24 공급사 목록 파일이 아닙니다(공급사명·공급사코드 칸이 없음). 공급사관리에서 내려받은 파일을 올려 주세요."), { status: 400 });
  }
  const get = (o, key) => String(o[COLUMN[key]] ?? "").trim();
  const out = [];
  const seen = new Set();
  let droppedBizNo = 0;
  for (const o of list) {
    const code = get(o, "code").toUpperCase();
    if (!/^S[0-9A-Z]{6,9}$/.test(code) || seen.has(code)) continue;
    seen.add(code);
    const s = settlementOf(get(o, "payment"), get(o, "period"), get(o, "periodDetail"));
    const bizNoRaw = get(o, "bizNo").replace(/[^0-9]/g, "");
    if (bizNoRaw && bizNoRaw.length !== 10) droppedBizNo++;
    out.push({
      code,
      name: get(o, "name").replace(/&amp;/g, "&"),
      use: get(o, "use") === "T",
      status: get(o, "status") || "",           // A 거래중 / P 거래중지 / N 미거래
      tradingType: get(o, "tradingType"),       // C 직배송 / D 사입
      structure: get(o, "structure"),           // BS 입점 / SF 사입업체 / WS 도매
      paymentKind: s.kind,                      // fee / buy
      commissionRate: s.rate,
      cycle: s.cycle,
      payment: get(o, "payment"),
      period: get(o, "period"),
      periodDetail: get(o, "periodDetail"),
      // 사업자번호는 10자리일 때만(엑셀이 지수 표기로 망가뜨린 값은 버린다) — 추천에만 쓴다
      bizNo: bizNoRaw.length === 10 ? bizNoRaw : "",
      bizName: get(o, "bizName"),
      ceo: get(o, "ceo")
    });
  }
  if (!out.length) throw Object.assign(new Error("공급사 코드(S…)가 있는 줄이 없습니다."), { status: 400 });
  Object.defineProperty(out, "droppedBizNo", { value: droppedBizNo, enumerable: false });
  return out;
}

// 관리 대상 = 사용 T + 거래중(A)
export const isManaged = (s) => Boolean(s?.use) && s.status === "A";

const norm = (s) => String(s || "").toUpperCase().replace(/[\s()[\]·.,_\-&/]|주식회사|\(주\)|㈜/g, "");

// 이름 추천: 관리명·사업자명·운영 브랜드에 카페24 공급사명/사업자명이 들어 있거나 그 반대, 또는 사업자번호가 같음.
export function suggestBrandsFor(supplier, brands) {
  const keys = [supplier.name, supplier.bizName].map(norm).filter((k) => k.length >= 2);
  const scored = [];
  for (const b of brands) {
    let score = 0;
    const bn = String(b.businessNumber || "").replace(/[^0-9]/g, "");
    if (supplier.bizNo && bn && supplier.bizNo === bn) score += 10;
    const names = [b.name, b.businessName, b.rawSheetName, ...(b.operatedBrands || []).map((x) => x.name)].map(norm).filter((k) => k.length >= 2);
    for (const k of keys) for (const n of names) {
      if (k === n) score += 6;
      else if (n.includes(k) || k.includes(n)) score += 3;
    }
    if (score) scored.push({ brandId: b.id, name: b.name, score, code: b.cafe24Supplier || "" });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 3);
}

// ERP 공급사(brands, 그날 규칙이 반영된 사본)와 카페24 공급사 대조.
//   반환: { links, deactivate, mismatches, names, ok, unmanagedLinked }
//   - 참고시트(type=reference)는 대상이 아니다.
//   - 카페24 수수료는 아직 다 고치지 않았으므로 '수수료 다름'은 "카페24를 고치세요" 쪽으로 보여 준다(화면 문구).
export function compareSuppliers(suppliers, brands) {
  const byCode = new Map((suppliers || []).map((s) => [s.code, s]));
  const live = (brands || []).filter((b) => b.type !== "reference");
  const brandsByCode = new Map();
  for (const b of live) {
    const code = String(b.cafe24Supplier || "").trim().toUpperCase();
    if (!code) continue;
    if (!brandsByCode.has(code)) brandsByCode.set(code, []);
    brandsByCode.get(code).push(b);
  }
  const links = [];
  const mismatches = [];
  const names = [];
  let ok = 0;
  for (const s of suppliers.filter(isManaged)) {
    const mine = (brandsByCode.get(s.code) || []).filter((b) => b.isActive !== false);
    if (!mine.length) {
      const unlinked = live.filter((b) => b.isActive !== false && !String(b.cafe24Supplier || "").trim());
      const inactiveLinked = (brandsByCode.get(s.code) || []).filter((b) => b.isActive === false);
      links.push({ supplier: s, suggestions: suggestBrandsFor(s, unlinked), inactiveLinked: inactiveLinked.map((b) => ({ brandId: b.id, name: b.name })) });
      continue;
    }
    let clean = true;
    for (const b of mine) {
      const issues = supplierIssues(s, b);
      if (issues.length) { clean = false; mismatches.push({ supplier: s, brandId: b.id, brandName: b.name, channel: b.channel || "", issues }); }
      if (norm(b.name) !== norm(s.name) && !norm(b.name).includes(norm(s.name)) && !norm(s.name).includes(norm(b.name))) {
        names.push({ code: s.code, cafe24Name: s.name, brandId: b.id, brandName: b.name });
      }
    }
    if (clean) ok++;
  }
  // ERP 는 정산용(활성)인데 카페24는 관리 대상이 아님
  const deactivate = [];
  for (const b of live.filter((x) => x.isActive !== false)) {
    const code = String(b.cafe24Supplier || "").trim().toUpperCase();
    if (!code) continue;
    const s = byCode.get(code);
    if (s && isManaged(s)) continue;
    deactivate.push({ brandId: b.id, brandName: b.name, code, reason: !s ? "카페24 공급사 목록에 없음(삭제됨)" : !s.use ? `카페24 사용 안 함 (${s.name})` : `카페24 거래상태 ${s.status === "P" ? "거래중지" : s.status || "-"} (${s.name})` });
  }
  // 코드가 없는 ERP 공급사: 이름이 관리 대상 공급사와 비슷하면 '연결 필요'의 추천에 이미 나온다.
  // 관리 대상이 아닌(사용 안 함·거래중지) 공급사와만 비슷하면 비활성 후보로, 아무것도 비슷하지 않으면 '코드 없음'으로.
  const suggested = new Set(links.flatMap((l) => l.suggestions.map((x) => x.brandId)));
  const orphans = [];
  const others = (suppliers || []).filter((x) => !isManaged(x));
  for (const b of live.filter((x) => x.isActive !== false && !String(x.cafe24Supplier || "").trim())) {
    if (suggested.has(b.id)) continue;
    const guess = others.map((x) => ({ x, hit: suggestBrandsFor(x, [b])[0] })).filter((g) => g.hit).sort((a, c) => c.hit.score - a.hit.score)[0];
    if (guess) deactivate.push({ brandId: b.id, brandName: b.name, code: guess.x.code, guessed: true, reason: `코드는 없지만 이름이 카페24 '${guess.x.name}'(${guess.x.use ? (guess.x.status === "P" ? "거래중지" : guess.x.status || "-") : "사용 안 함"})과 같음` });
    else orphans.push({ brandId: b.id, brandName: b.name });
  }
  return { links, deactivate, mismatches, names, ok, orphans };
}

// 공급사 하나와 ERP 공급사 하나의 정산 조건 차이.
export function supplierIssues(s, b) {
  const out = [];
  const type = b.settlementType || "prepay_fee";
  const feeTypes = ["prepay_fee", "prepay_debt", "consignment"];
  const buyLike = type === "prepay_supply" || type === "direct_purchase" || b.priceBasis === "catalog";
  const erpRate = Number(b.commissionRate || 0);
  if (s.paymentKind === "fee") {
    if (buyLike) out.push({ field: "kind", text: `카페24 수수료형(${s.commissionRate}%)인데 ERP는 ${type === "prepay_supply" ? "공급가형" : type === "direct_purchase" ? "직매입" : "단가표 기준"}` });
    else if (feeTypes.includes(type) && Math.abs(erpRate - s.commissionRate) > 0.001) {
      out.push({ field: "rate", cafe24: s.commissionRate, erp: erpRate, text: `수수료 카페24 ${s.commissionRate}% · ERP ${erpRate}%` });
    }
  } else if (s.paymentKind === "buy" && !buyLike && s.structure !== "SF") {
    // 사입업체(SF: 우리가 본사 사이트·담당자에게 주문을 넣음)는 카페24 매입형이면서 ERP는 공제 수수료로 정산하는 게 정상이다
    // (니드포펫·펫페이스 — 사장님 확인 2026-11-30).
    out.push({ field: "kind", text: `카페24 매입형(D)인데 ERP는 수수료형(${erpRate}%)` });
  }
  const shipped = b.payAfterShipping === true || b.payAfterShipping === "true";
  if (s.cycle === "monthly_delivered" && type !== "consignment") out.push({ field: "cycle", text: `카페24 월정산(배송완료)인데 ERP는 선입금` });
  if ((s.cycle === "daily_paid" || s.cycle === "daily_shipped") && type === "consignment") out.push({ field: "cycle", text: `카페24 일정산인데 ERP는 위탁(월정산)` });
  if (s.cycle === "daily_shipped" && type !== "consignment" && !shipped) out.push({ field: "cycle", text: "카페24 배송시작 후 입금인데 ERP '출고 후 입금'이 꺼져 있음" });
  if (s.cycle === "daily_paid" && shipped) out.push({ field: "cycle", text: "카페24 결제완료 후 입금인데 ERP '출고 후 입금'이 켜져 있음" });
  return out;
}
