// 공급사 일괄 엑셀: 전체 공급사를 한 파일로 내려받고, 고쳐서 한 번에 올린다.
//   - 1행 머리글, 2행 '설명'(ID 칸이 "설명"인 줄은 읽지 않음), 3행부터 공급사
//   - 빈칸 = 수정 없음(기존 값 유지). 글자 칸을 비우려면 "-" 를 적는다.
//   - ID 칸으로 공급사를 찾는다(숨김 칸). 새 공급사는 화면에서 만든다.
//   - 프로모션 규칙·계약 규칙 이력·공유 링크처럼 자주 바뀌거나 연동되는 정보는 넣지 않는다.
// 반영은 server.js applyBrandEdit(화면 저장과 같은 검사·계약 규칙 이력 처리)로 한다.

const yesNo = { true: "Y", false: "N" };
export const SUPPLIER_LABELS = {
  type: { brand: "공급사", reference: "참고시트" },
  isActive: { true: "거래중", false: "거래중지" },
  settlementType: {
    prepay_debt: "선매입-채권",
    prepay_fee: "선매입-일반(수수료)",
    prepay_supply: "선매입-일반(공급가)",
    consignment: "위탁",
    direct_purchase: "직매입(사업자가)"
  },
  payAfterShipping: { false: "주문 즉시 입금요청", true: "출고 후 입금" },
  settlementDateBasis: { order: "주문일 기준", delivered: "배송완료일 기준" },
  priceBasis: { cafe24: "카페24 결제액 기준", catalog: "단가표 정가 기준" },
  hasReceivable: { false: "없음", true: "있음" },
  shippingPolicyType: { free: "무료배송", flat: "고정배송비", threshold: "N원 미만 배송비" },
  shippingThresholdBase: { sales: "제품매출 기준", supply: "공급가 기준" },
  cutoffType: { time: "시간 지정", after_shipment: "출고완료 확인 후 입금", consignment: "위탁입금" },
  autoCreateRequests: yesNo,
  shipSmsMode: { off: "안 보냄", manual: "버튼으로 보냄", auto: "입금완료 때 자동" },
  shipMailMode: { off: "안 보냄", manual: "버튼으로 보냄", auto: "입금완료 때 자동" },
  shipFormEnabled: { true: "사용", false: "안 씀" },
  businessUnit: { wooof: "우프(입점)", pb: "PB", npb: "NPB", service: "용역" }
};

// [머리글, 키, 종류, 설명]. 종류: id | readonly | text | number | enum | list | date | hour
export const SUPPLIER_COLUMNS = [
  ["ID", "id", "id", "건드리지 마세요(공급사를 찾는 키)"],
  ["코드", "code", "readonly", "ERP 공급사 코드(보기용)"],
  ["공급사 관리명", "name", "text", "직원이 부르는 이름. 입금요청·정산서·공유 페이지에 쓰임"],
  ["구분", "type", "enum", "공급사 / 참고시트"],
  ["거래 상태", "isActive", "enum", "거래중 / 거래중지(목록·공유·월 정산·자동 입금요청에서 빠짐)"],
  ["카페24 공급사코드", "cafe24Supplier", "text", "S로 시작하는 코드(예: S00000TM). 카페24와 연결하는 키"],
  ["카페24 쇼핑몰 번호", "cafe24ShopNo", "number", "B2B몰처럼 같은 코드를 따로 정산할 때만(예: 3). 보통 비움"],
  ["운영 브랜드", "operatedBrands", "list", "이 공급사가 운영하는 브랜드, 쉼표로(예: 시카로, 논스톱)"],
  ["정산유형", "settlementType", "enum", "선매입-채권 / 선매입-일반(수수료) / 선매입-일반(공급가) / 위탁 / 직매입(사업자가)"],
  ["계약 수수료율(%)", "commissionRate", "number", "기본 계약 수수료(프로모션 제외). 숫자만"],
  ["규칙 적용 시작일", "ruleValidFrom", "date", "수수료·배송비를 바꿀 때 그 날짜부터 새 규칙(YYYY-MM-DD). 비우면 지금 규칙을 고침"],
  ["입금 시점", "payAfterShipping", "enum", "주문 즉시 입금요청 / 출고 후 입금"],
  ["정산 월 기준일", "settlementDateBasis", "enum", "주문일 기준 / 배송완료일 기준"],
  ["정산 금액 기준", "priceBasis", "enum", "카페24 결제액 기준 / 단가표 정가 기준"],
  ["채권액", "hasReceivable", "enum", "없음 / 있음"],
  ["총 채권액", "receivableTotal", "number", "숫자만"],
  ["위탁 입금 기한", "consignmentDueDay", "text", "예: 익월 말일"],
  ["기본 배송비 규칙", "shippingPolicyType", "enum", "무료배송 / 고정배송비 / N원 미만 배송비"],
  ["고정 배송비", "shippingFlatFee", "number", "고정배송비일 때"],
  ["기준 주문금액", "shippingThresholdAmount", "number", "N원 미만 배송비일 때 N"],
  ["기준 미만 배송비", "shippingThresholdFee", "number", "N원 미만일 때 배송비"],
  ["배송비 기준금액", "shippingThresholdBase", "enum", "제품매출 기준 / 공급가 기준"],
  ["출고 기준", "cutoffType", "enum", "시간 지정 / 출고완료 확인 후 입금 / 위탁입금"],
  ["출고 마감시간", "cutoffHour", "hour", "0~23(시)"],
  ["출고마감/정산 메모", "cutoffNote", "text", ""],
  ["필수 메모", "requiredMemo", "text", "입금요청에 꼭 붙일 메모·계좌 확인"],
  ["사업자명", "businessName", "text", ""],
  ["사업자번호", "businessNumber", "text", "000-00-00000"],
  ["대표자명", "representativeName", "text", ""],
  ["연결 거래처 코드", "partnerCode", "text", "거래 > 거래처의 우프코드(같은 회사면)"],
  ["사업부", "businessUnit", "enum", "우프(입점) / PB / NPB / 용역"],
  ["입금은행명", "bankName", "text", "계좌관리 계좌를 연결해 둔 공급사는 그 계좌가 우선(여기서 못 바꿈)"],
  ["통장계좌번호", "bankAccount", "text", "숫자만, 텍스트로"],
  ["계좌예금주명", "depositorName", "text", ""],
  ["은행 거래처 라벨", "bankLabel", "text", "비우면 관리명"],
  ["출금통장표시 기본값", "withdrawMemo", "text", "비우면 '관리명+선매입'"],
  ["자동 입금요청 생성", "autoCreateRequests", "enum", "Y / N"],
  ["Google Sheets 아카이브 URL", "googleSheetUrl", "text", ""],
  ["주문배송 담당 연락처", "shipContactPhone", "text", "휴대폰"],
  ["주문배송 담당 이메일", "shipContactEmail", "text", ""],
  ["출고 알림 문자", "shipSmsMode", "enum", "안 보냄 / 버튼으로 보냄 / 입금완료 때 자동"],
  ["출고 알림 메일", "shipMailMode", "enum", "안 보냄 / 버튼으로 보냄 / 입금완료 때 자동"],
  ["발주양식 사용", "shipFormEnabled", "enum", "사용 / 안 씀"],
  ["발주양식 파일 이름", "shipFormFileLabel", "text", ""],
  ["보내는 분 성명", "shipFormSenderName", "text", ""],
  ["보내는 분 전화번호", "shipFormSenderPhone", "text", ""],
  ["보내는 분 주소", "shipFormSenderAddress", "text", ""]
];

export const SUPPLIER_HEADERS = SUPPLIER_COLUMNS.map((c) => c[0]);

export const SUPPLIER_NOTES = [
  "공급사 일괄 수정 양식 작성방법",
  "",
  "1. 자사몰관리 > 공급사 > [엑셀 내려받기]로 받은 파일을 고쳐서 [엑셀 올리기]로 올린다. 올리면 바뀌는 칸을 먼저 보여 주고, [반영]을 눌러야 적용된다.",
  "2. 빈칸은 '수정 없음'이다(기존 값 그대로). 글자 칸을 지우려면 '-' 를 적는다.",
  "3. 2행(ID 칸이 '설명')은 칸별 작성 규칙이라 읽지 않는다. 지우지 않아도 된다.",
  "4. ID 칸(숨김)으로 공급사를 찾는다. ID를 지우거나 바꾸지 않는다. 새 공급사는 화면에서 만든다.",
  "5. 고를 값이 있는 칸(정산유형·입금 시점 등)은 설명에 적힌 글자 그대로 적는다(영문 코드도 받음).",
  "6. 수수료·배송비를 날짜부터 바꾸려면 '규칙 적용 시작일'을 적는다. 비우면 지금 적용 중인 규칙을 고친다(지난 정산에도 영향).",
  "7. 카페24 공급사코드는 S로 시작하는 코드만. 이미 다른 거래중 공급사에 연결된 코드는 막힌다.",
  "8. 프로모션 규칙·계약 규칙 이력·공유 링크는 이 파일에 없다(화면에서 관리).",
  "9. 계좌관리 계좌를 연결해 둔 공급사는 입금은행·계좌번호·예금주가 그 계좌를 따른다."
];

const boolKeys = new Set(["isActive", "payAfterShipping", "hasReceivable", "autoCreateRequests", "shipFormEnabled"]);

// 공급사의 지금 값(엑셀에 쓰는 값)
export function currentValue(brand, key) {
  const shipForm = brand.shipForm || {};
  const map = {
    shipFormEnabled: shipForm.enabled === true,
    shipFormFileLabel: shipForm.fileLabel || "",
    shipFormSenderName: shipForm.senderName || "",
    shipFormSenderPhone: shipForm.senderPhone || "",
    shipFormSenderAddress: shipForm.senderAddress || ""
  };
  if (key in map) return map[key];
  if (key === "isActive") return brand.isActive !== false;
  if (key === "type") return brand.type || "brand";
  if (key === "operatedBrands") return (brand.operatedBrands || []).map((x) => x.name);
  if (key === "settlementType") return brand.settlementType || "prepay_fee";
  if (key === "priceBasis") return brand.priceBasis === "catalog" ? "catalog" : "cafe24";
  if (key === "shippingPolicyType") return brand.shippingPolicyType || "free";
  if (key === "shippingThresholdBase") return brand.shippingThresholdBase === "supply" ? "supply" : "sales";
  if (key === "settlementDateBasis") return brand.settlementDateBasis || (brand.settlementType === "consignment" ? "delivered" : "order");
  if (key === "cutoffType") return brand.cutoffType || "time";
  if (key === "shipSmsMode" || key === "shipMailMode") return brand[key] || "off";
  if (boolKeys.has(key)) return brand[key] === true || brand[key] === "true";
  if (key === "ruleValidFrom") return "";
  const v = brand[key];
  return v === undefined || v === null ? "" : v;
}

function display(key, value) {
  const labels = SUPPLIER_LABELS[key];
  if (Array.isArray(value)) return value.join(", ");
  if (labels) return labels[String(value)] ?? String(value ?? "");
  return value === undefined || value === null ? "" : String(value);
}

export function exportSupplierRows(brands) {
  const explain = SUPPLIER_COLUMNS.map(([, key, , hint], i) => (i === 0 ? "설명" : hint));
  const rows = (brands || []).map((b) => SUPPLIER_COLUMNS.map(([, key]) => display(key, currentValue(b, key))));
  return [explain, ...rows];
}

const num = (v) => {
  const n = Number(String(v ?? "").replace(/[,\s원%]/g, ""));
  return Number.isFinite(n) ? n : NaN;
};

function parseCell(key, kind, raw) {
  const text = String(raw ?? "").trim();
  if (kind === "enum") {
    const labels = SUPPLIER_LABELS[key] || {};
    const hit = Object.entries(labels).find(([code, label]) => text === label || text.toLowerCase() === code.toLowerCase()
      || label.replace(/\s/g, "") === text.replace(/\s/g, ""));
    if (!hit) throw new Error(`'${text}'는 고를 수 있는 값이 아닙니다(${Object.values(labels).join(" / ")})`);
    const code = hit[0];
    return boolKeys.has(key) ? code === "true" : code;
  }
  if (kind === "number") {
    if (text === "-") return key === "cafe24ShopNo" ? "" : 0;
    const n = num(text);
    if (!Number.isFinite(n)) throw new Error(`'${text}'는 숫자가 아닙니다`);
    return n;
  }
  if (kind === "date") {
    const m = text.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
    if (!m) throw new Error(`'${text}'는 날짜(YYYY-MM-DD)가 아닙니다`);
    return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  }
  if (kind === "hour") {
    const n = Number(text.replace(/:00$/, "").replace(/시$/, ""));
    if (!Number.isInteger(n) || n < 0 || n > 23) throw new Error(`'${text}'는 0~23 시가 아닙니다`);
    return String(n).padStart(2, "0");
  }
  if (kind === "list") return text === "-" ? [] : text.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  return text === "-" ? "" : text;
}

// 엑셀을 거치면 줄바꿈·앞뒤 공백이 달라진다 — 글자는 공백을 하나로 모아 비교한다.
const squash = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const same = (a, b) => {
  if (typeof a === "number" || typeof b === "number") return Number(a || 0) === Number(b || 0);
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify((a || []).map(squash)) === JSON.stringify((b || []).map(squash));
  if (typeof a === "boolean" || typeof b === "boolean") return Boolean(a) === Boolean(b);
  return squash(a) === squash(b);
};

// 올린 줄들 → 공급사별로 바뀌는 칸. rows = [{머리글: 값}] (머리글 1행 기준, 데이터는 2행부터)
export function planSupplierImport(rows, brands) {
  const byId = new Map((brands || []).map((b) => [b.id, b]));
  const changes = [];
  const skipped = [];
  const seen = new Set();
  rows.forEach((row, index) => {
    const rowNo = index + 2;
    const rowId = String(row.ID ?? "").trim();
    if (rowId === "설명") return;
    const values = SUPPLIER_COLUMNS.slice(2).map(([header]) => String(row[header] ?? "").trim());
    if (!rowId && values.every((v) => !v)) return; // 빈 줄
    if (!rowId) { skipped.push({ row: rowNo, reason: "ID가 없습니다. 새 공급사는 화면에서 만드세요." }); return; }
    const brand = byId.get(rowId);
    if (!brand) { skipped.push({ row: rowNo, reason: `ID(${rowId})에 맞는 공급사가 없습니다.` }); return; }
    if (seen.has(rowId)) { skipped.push({ row: rowNo, name: brand.name, reason: "같은 공급사가 두 번 들어 있습니다(먼저 나온 줄만 씀)." }); return; }
    seen.add(rowId);
    const body = {};
    const diffs = [];
    const errors = [];
    for (const [header, key, kind] of SUPPLIER_COLUMNS) {
      if (kind === "id" || kind === "readonly") continue;
      const raw = row[header];
      if (raw === undefined || raw === null || String(raw).trim() === "") continue; // 빈칸 = 수정 없음
      let value;
      try { value = parseCell(key, kind, raw); } catch (error) { errors.push(`${header}: ${error.message}`); continue; }
      if (key === "ruleValidFrom") { body.ruleValidFrom = value; continue; }
      const now = currentValue(brand, key);
      if (same(now, value)) continue;
      body[key] = key === "operatedBrands" ? value.join(", ") : value;
      diffs.push({ header, from: display(key, now), to: display(key, value) });
    }
    if (errors.length) { skipped.push({ row: rowNo, name: brand.name, reason: errors.join(" · ") }); return; }
    if (!diffs.length) return;
    // 계좌관리 계좌가 연결된 공급사는 은행 칸이 그 계좌를 따른다 — 바꾼다고 적어도 반영되지 않는다.
    const notes = [];
    if (brand.transferAccountId && ["bankName", "bankAccount", "depositorName"].some((k) => k in body)) {
      for (const k of ["bankName", "bankAccount", "depositorName"]) delete body[k];
      notes.push("계좌관리 계좌가 연결돼 있어 은행·계좌·예금주는 바꾸지 않음");
    }
    // 발주양식은 한 묶음으로 저장된다 — 고친 칸만 오면 나머지가 지워지지 않게 지금 값으로 채운다.
    if (Object.keys(body).some((k) => k.startsWith("shipForm"))) {
      for (const k of ["shipFormEnabled", "shipFormFileLabel", "shipFormSenderName", "shipFormSenderPhone", "shipFormSenderAddress"]) {
        if (!(k in body)) body[k] = currentValue(brand, k);
      }
    }
    if (body.ruleValidFrom && !Object.keys(body).some((k) => ["commissionRate", "shippingPolicyType", "shippingFlatFee", "shippingThresholdAmount", "shippingThresholdFee", "shippingThresholdBase"].includes(k))) {
      delete body.ruleValidFrom; // 규칙 칸을 안 바꿨으면 시작일만으로 새 규칙을 만들지 않는다
    }
    const realDiffs = diffs.filter((d) => !(brand.transferAccountId && ["입금은행명", "통장계좌번호", "계좌예금주명"].includes(d.header)));
    if (!realDiffs.length) {
      // 바꾼 칸이 계좌관리 계좌가 정하는 은행 칸뿐이면 반영할 것이 없다
      if (notes.length) skipped.push({ row: rowNo, name: brand.name, reason: notes.join(" · ") });
      return;
    }
    changes.push({ row: rowNo, brandId: brand.id, name: brand.name, body, diffs: realDiffs, notes, ruleValidFrom: body.ruleValidFrom || "" });
  });
  return { changes, skipped };
}
