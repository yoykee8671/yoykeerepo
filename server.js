import http from "node:http";
import { readFile, writeFile, mkdir, stat, unlink, rm, rename } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import { gzip as gzipCb } from "node:zlib";
import pg from "pg";
import * as clobe from "./lib/clobe-mcp.mjs";
import { reconcile } from "./lib/clobe-reconcile.mjs";
import * as cafe24 from "./lib/cafe24-api.mjs";
import { cafe24OrdersToRows, compareRows } from "./lib/cafe24-rows.mjs";
import { buildRequestDrafts, findShippedAwaiting, planPrepare } from "./lib/cafe24-collect.mjs";
import * as shipNotify from "./lib/ship-notify.mjs";
import * as shipForm from "./lib/ship-form.mjs";
import * as sellmateOrder from "./lib/sellmate-order-form.mjs";
import * as invoiceReq from "./lib/invoice-requests.mjs";
import * as teamAlerts from "./lib/team-alerts.mjs";
import * as mailer from "./lib/mailer.mjs";
import { createProductSyncService } from "./lib/product-sync-service.mjs";
import * as priceModel from "./lib/price-model.mjs";
import { createPriceAudit } from "./lib/price-audit.mjs";
import * as cafe24Suppliers from "./lib/cafe24-suppliers.mjs";
import * as supplierSheet from "./lib/supplier-sheet.mjs";
import { DEFAULT_GUIDES } from "./lib/guide-defaults.mjs";
import { createErpStore } from "./lib/erp-store.mjs";
import * as payments from "./lib/payment-requests.mjs";
import * as cashReport from "./lib/cash-report.mjs";
import * as sales from "./lib/sales-orders.mjs";
import * as inventory from "./lib/inventory.mjs";
import * as legacy from "./lib/legacy-migration.mjs";
import * as pricing from "./lib/channel-pricing.mjs";
import * as production from "./lib/production-cost.mjs";
import * as loansLib from "./lib/loans.mjs";
import * as proposals from "./lib/setup-proposals.mjs";
import * as monthly from "./lib/monthly-board.mjs";
import * as closing from "./lib/closing.mjs";
import * as notify from "./lib/notify.mjs";
import * as depositConfirm from "./lib/deposit-confirm.mjs";
import * as notionArchive from "./lib/notion-archive.mjs";
import * as sellmate from "./lib/sellmate.mjs";
import * as brandInfo from "./lib/brand-info.mjs";
import * as rehab from "./lib/rehab-plan.mjs";
import * as cashFlow from "./lib/cash-flow.mjs";
import * as productMatch from "./lib/product-match.mjs";
import * as imwebSource from "./lib/brand-source-imweb.mjs";
import * as supplierOrder from "./lib/supplier-order-imweb.mjs";
import * as prodItems from "./lib/prod-items.mjs";
import * as poReceipt from "./lib/po-receipt.mjs";
import * as csMsg from "./lib/cs-messages.mjs";
import { matchOptions as matchSourceOptions } from "./lib/product-sync.mjs";
import { setAtPath } from "./lib/sync-merge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_PATH = path.join(DATA_DIR, "db.json");
const PRICE_WORKBOOK_SCRIPT = path.join(__dirname, "scripts", "price_entry_excel.py");
const SETTLEMENT_SCRIPT = path.join(__dirname, "scripts", "settlement_excel.py");
const PURCHASE_ORDER_SCRIPT = path.join(__dirname, "scripts", "purchase_order_excel.py");
const XLSX_PARSE_SCRIPT = path.join(__dirname, "scripts", "xlsx_to_json.py");
const ROWS_TO_XLSX_SCRIPT = path.join(__dirname, "scripts", "rows_to_xlsx.py");
const HANA_ACCOUNTS_SCRIPT = path.join(__dirname, "scripts", "hana_accounts.py");
const PRODUCTION_EXTRACT_SCRIPT = path.join(__dirname, "scripts", "v2_extract_production.py");
// 생산비 구글시트(링크 공개). 시트를 다른 곳으로 옮기면 PRODUCTION_SHEET_ID 로 바꾼다.
const PRODUCTION_SHEET_ID = process.env.PRODUCTION_SHEET_ID || "1xuvDKLTBZ4AgFsk3nYNnCKmRnz_-Z2os";
const LOAN_EXTRACT_SCRIPT = path.join(__dirname, "scripts", "v2_extract_loans.py");
// 2026년 대출금 관리대장(구글드라이브 엑셀 파일). 옛 시트는 1_7bKONJvSWSH5wzciqHkfIRbZS6fmqVY.
const LOAN_SHEET_ID = process.env.LOAN_SHEET_ID || "1gEQBHaYhgemwBEErrm6bwwfI5W5mPm6V";
const MONTHLY_EXTRACT_SCRIPT = path.join(__dirname, "scripts", "v2_extract_monthly.py");
const MONTHLY_SHEET_ID = process.env.MONTHLY_SHEET_ID || "1_fg3KbjmZrJzFTf1w2LLkjoxYj2DuweYFdDIOp3Qumo";
const REHAB_EXTRACT_SCRIPT = path.join(__dirname, "scripts", "v2_extract_rehab.py");
const REHAB_SHEET_ID = process.env.REHAB_SHEET_ID || "1p3cLIiqHzXsiNcbkRkNgv7LAwRvkXS_DkD3qiHd1_w4";
const CASHFLOW_EXTRACT_SCRIPT = path.join(__dirname, "scripts", "v2_extract_cashflow.py");
// 2026_현금흐름표(구글드라이브 엑셀 파일).
const CASHFLOW_SHEET_ID = process.env.CASHFLOW_SHEET_ID || "1QPVZQ8aN0gVpFwoWTyxWXjddF6neJAGH";
const HANA_TRANSFER_SCRIPT = path.join(__dirname, "scripts", "hana_transfer_xlsx.py");
const NPB_PARSE_SCRIPT = path.join(__dirname, "scripts", "npb_parse.py");
const NPB_XLSX_SCRIPT = path.join(__dirname, "scripts", "npb_settlement_xlsx.py");
const NPB_INVOICE_SCRIPT = path.join(__dirname, "scripts", "npb_invoice_xlsx.py");
const NPB_PICKY_SCRIPT = path.join(__dirname, "scripts", "npb_settlement_picky.py");
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "0.0.0.0";
const execFileAsync = promisify(execFile);
const DATABASE_URL = String(process.env.DATABASE_URL || "").trim();
const POSTGRES_STATE_ROW_ID = "primary";
const pgPool = DATABASE_URL ? new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: /supabase\.(co|com)/.test(DATABASE_URL) ? { rejectUnauthorized: false } : undefined
}) : null;

const SESSION_TTL_MS = 1000 * 60 * 60 * 12;
const sessions = new Map();

const sheetTabs = [
  ["1629213714", "입금요청시트"],
  ["1994375587", "테일릿(주미스)"],
  ["618044748", "펫페이스"],
  ["1125741887", "니드포펫"],
  ["1983204101", "릴리스키친"],
  ["1067605749", "페슬러"],
  ["201514557", "아롬나옴"],
  ["991553456", "몽슈슈"],
  ["1295564434", "로렌츠(B2B)"],
  ["1163941819", "카네브"],
  ["372470142", "봉쥬르뚜뚜"],
  ["1839023503", "퍼펫"],
  ["611366063", "레인보우스토리"],
  ["1980884453", "오고니아"],
  ["1925576713", "안스펫"],
  ["50374302", "헤이마"],
  ["751496302", "누핀"],
  ["571607962", "기타(지급요청메모용)"],
  ["1035008371", "아카바코퍼레이션 (패디펫)"],
  ["364389214", "►패디펫_푸드 단가표 (25년 6월 23일 부)"],
  ["2006844602", "►패디펫_푸드 단가표"],
  ["617964825", "페치 (테일스키친)"],
  ["346995459", "퍼피갤러리"],
  ["267857250", "미티본(펫대디)"],
  ["1521587436", "오느루"],
  ["1683923643", "포포네"],
  ["1969678380", "주로(에이파크)"],
  ["1590140829", "쉬오트"],
  ["1206380947", "인히어런트"],
  ["849628223", "어니스트밀"],
  ["1139693981", "스윙도츠"],
  ["400134206", "골드로니"],
  ["809516537", "펫츠그린"],
  ["1641386426", "플러쉬퍼피"],
  ["2146581801", "앤블랭크"],
  ["1828764435", "뮤니쿤트"],
  ["167415920", "누누숨"],
  ["126453398", "고공캣"],
  ["1155954780", "클러스터라운드"],
  ["11416949", "아인솝"],
  ["850492291", "분독"],
  ["495476590", "리케이(아이그룸)"],
  ["580439968", "►리케이 단가표"],
  ["1271914960", "펫에스테(GLC)"],
  ["1756547147", "베럴즈"],
  ["1902629733", "트러스티푸드(림피드)"],
  ["1681815453", "온힐"],
  ["1380278539", "온힐 단가표"],
  ["1800358557", "브릿지독"],
  ["1603933775", "리꼬르소"],
  ["169372212", "포사이어티 (시카로 / 논스톱)"],
  ["1587321387", "지노네이처 (포엣미)"],
  ["192550830", "빌리스벳"],
  ["1818471631", "이비야야(도기파크)"],
  ["1390007758", "위러브코코"],
  ["130404279", "복슬강아지"],
  ["348275423", "스쿱543"],
  ["1694285939", "쿠루름"],
  ["226098046", "룰루키친"],
  ["206742817", "테일하이"],
  ["310148050", "꼬뜨cote"],
  ["1840456707", "닥터웰릿(곰곰연구소)"],
  ["1791042675", "콘디(삼보첨단)"],
  ["849984962", "프롬한라(벨아벨팜)"],
  ["1801710840", "리카리카"],
  ["1194146522", "아롬나옴 단가표"],
  ["726485810", "패디펫_후르타 단가표"],
  ["2093782878", "아카바_푸드 단가표"],
  ["536027763", "아카바_3월행사공급가"],
  ["174749298", "온힐_어드밴스/인스팅트 단가표"],
  ["1957958785", "시트양식"],
  ["1113795844", "템플릿 양식"],
  ["708304631", "주미스2501"]
];

const importedRequests = [
  {
    brandName: "펫페이스",
    displayBrandName: "★펫페이스",
    orderNo: "주문건 노란색 표기",
    customerName: "9월입금오류 (수식)",
    depositAmount: 37800,
    expectedDepositDate: "",
    cutoffNote: "출고마감:   오후 2 시",
    sourceSheet: "펫페이스",
    sourceRow: 106,
    requiredMemo: "",
    businessName: "주식회사 리딩펫",
    businessNumber: "897-81-01377",
    depositorName: "주식회사 리딩펫"
  },
  {
    brandName: "펫페이스",
    displayBrandName: "★펫페이스",
    orderNo: "주문건 노란색 표기",
    customerName: "10월입금오류 (수식)",
    depositAmount: 8400,
    expectedDepositDate: "",
    cutoffNote: "출고마감:   오후 2 시",
    sourceSheet: "펫페이스",
    sourceRow: 111,
    requiredMemo: "",
    businessName: "주식회사 리딩펫",
    businessNumber: "897-81-01377",
    depositorName: "주식회사 리딩펫"
  },
  {
    brandName: "봉쥬르뚜뚜",
    displayBrandName: "★봉쥬르뚜뚜",
    orderNo: "20260320-0000042",
    customerName: "Mhkang",
    depositAmount: 27000,
    expectedDepositDate: "",
    cutoffNote: "위탁정산",
    sourceSheet: "봉쥬르뚜뚜",
    sourceRow: 22,
    requiredMemo: "",
    businessName: "봉쥬르뚜뚜",
    businessNumber: "197-16-02773",
    depositorName: "박혜준"
  },
  {
    brandName: "스쿱543",
    displayBrandName: "스쿱543",
    orderNo: "20260409-0000301",
    customerName: "임동희",
    depositAmount: 39500,
    expectedDepositDate: "",
    cutoffNote: "송장입력 후 지급",
    sourceSheet: "스쿱543",
    sourceRow: 52,
    requiredMemo: "",
    businessName: "스쿱543",
    businessNumber: "204-38-52312",
    depositorName: "홍성진(스쿱543)"
  },
  {
    brandName: "트러스티푸드",
    displayBrandName: "트러스티푸드",
    orderNo: "20260415-0000616",
    customerName: "최혜영",
    depositAmount: 206400,
    expectedDepositDate: "",
    cutoffNote: "출고마감시간",
    sourceSheet: "트러스티푸드(림피드)",
    sourceRow: 32,
    requiredMemo: "b2b",
    businessName: "림피드 주식회사",
    businessNumber: "455-86-01649",
    depositorName: "림피드(주)"
  }
];

const settlementTypes = new Set(["prepay_debt", "prepay_fee", "prepay_supply", "consignment", "direct_purchase"]);
const partnerCategories = new Set(["production", "sales", "purchase", "issuer"]);
// 거래처 분류(대표 확정 2026-11-17): 자사(발행자) 말고는 모두 '거래처'. 1차 분류 태그(여러 개) + 1차 아래 2차 분류.
// 2차 분류·발주방식·증빙구분은 기본 목록 + 화면에서 추가(settings/partnerOptions).
const PARTNER_ROLES = { production: "생산", sales: "판매", purchase: "매입", service: "서비스", etc: "기타" };
const PARTNER_OPTION_DEFAULTS = {
  sub: {
    production: ["제조(봉제·임가공)", "턴키 생산", "원자재(원단)", "부자재", "충전재·속솜", "외주가공(본딩·염색·자수·프린트)", "포장재", "라벨·인쇄물"],
    sales: ["소매", "도매", "대리점", "동물병원", "입점 채널", "공구"],
    purchase: ["직매입", "선매입", "위탁", "새벽배송"],
    service: ["물류·배송", "마케팅·광고", "컨텐츠·촬영", "인쇄", "경영·세무·법무", "교육", "외주용역", "서비스 이용"],
    etc: ["개인정산", "직원", "세금·공과", "기타"]
  },
  orderMethods: ["메일", "사업자몰", "개별요청", "문자", "카카오톡", "전화", "개인정산"],
  evidenceTypes: ["발행 후 입금", "입금 후 발행", "월말까지 발행", "월말 or 익월초 이내", "출고일 익월초 일괄 발행", "익월 5일 또는 10일", "발주일 or 거래명세서 발행일",
    "월말 역발행", "상대측발행완료", "시스템 자동발행", "카드전표", "현금영수증", "프리랜서(원천징수)", "기부금영수증", "증빙 없음"]
};
async function partnerOptions() {
  const saved = (await erp.get("settings", "partnerOptions")) || {};
  const sub = {};
  for (const k of Object.keys(PARTNER_ROLES)) sub[k] = [...new Set([...(PARTNER_OPTION_DEFAULTS.sub[k] || []), ...((saved.sub || {})[k] || [])])];
  return { roles: PARTNER_ROLES, sub,
    orderMethods: [...new Set([...PARTNER_OPTION_DEFAULTS.orderMethods, ...(saved.orderMethods || [])])],
    evidenceTypes: [...new Set([...PARTNER_OPTION_DEFAULTS.evidenceTypes, ...(saved.evidenceTypes || [])])] };
}
// 예전 역할 키 → 새 1차/2차
const LEGACY_ROLE_MAP = { brand: ["purchase", "선매입"], marketing: ["service", "마케팅·광고"], personal: ["etc", "개인정산"] };
const NOTION_SUB = { 새벽배송: "새벽배송", 직매입: "직매입", 선매입: "선매입", 우프배송: "직매입", PICKYPARK: "위탁", 컨텐츠: "컨텐츠·촬영", 오프라인: "마케팅·광고",
  인쇄물: "인쇄", 경영: "경영·세무·법무", 서비스이용: "서비스 이용", 교육: "교육", 세금: "세금·공과", 개인정산: "개인정산", 직원: "직원",
  "대리점(도매)": "대리점", "동물병원(도매)": "동물병원", 외주용역: "외주용역" };
export function normalizePartnerRoles(partner) {
  let changed = false;
  const roles = [];
  const subs = new Set(partner.subRoles || []);
  for (const r of partner.roles || []) {
    if (PARTNER_ROLES[r]) roles.push(r);
    else if (LEGACY_ROLE_MAP[r]) { roles.push(LEGACY_ROLE_MAP[r][0]); subs.add(LEGACY_ROLE_MAP[r][1]); changed = true; }
    else changed = true; // issuer 등은 역할이 아니라 구분
  }
  if (partner.notionCategory && NOTION_SUB[partner.notionCategory] && !subs.has(NOTION_SUB[partner.notionCategory]) && !(partner.subRoles || []).length) { subs.add(NOTION_SUB[partner.notionCategory]); changed = true; }
  if (!roles.length && partner.category !== "issuer") { roles.push(partner.category === "sales" ? "sales" : partner.category === "purchase" ? "purchase" : "production"); changed = true; }
  const uniq = [...new Set(roles)];
  if (uniq.join() !== (partner.roles || []).join() || [...subs].join() !== (partner.subRoles || []).join()) changed = true;
  partner.roles = partner.category === "issuer" ? [] : uniq;
  partner.subRoles = [...subs];
  return changed;
}
export function formatBizNo(v) {
  const d = String(v || "").replace(/\D/g, "");
  return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` : String(v || "").trim();
}
function applyPartnerExtras(partner, body) {
  if (body.kind === "issuer") partner.category = "issuer";
  else if (body.kind === "partner" && partner.category === "issuer") partner.category = "production";
  if (Array.isArray(body.roles)) partner.roles = [...new Set(body.roles.map(String).filter((r) => PARTNER_ROLES[r]))];
  if (Array.isArray(body.subRoles)) partner.subRoles = [...new Set(body.subRoles.map((x) => String(x).trim()).filter(Boolean))].slice(0, 20);
  if (partner.category !== "issuer") {
    const first = (partner.roles || [])[0];
    partner.category = first === "sales" ? "sales" : first === "purchase" ? "purchase" : first === "production" ? "production" : (partner.roles || []).includes("production") ? "production" : "purchase";
  }
  partner.businessNumber = formatBizNo(partner.businessNumber);
  if ("aliases" in body) {
    const list = Array.isArray(body.aliases) ? body.aliases : String(body.aliases || "").split(/[,\n]/);
    partner.aliases = [...new Set(list.map((x) => String(x || "").trim()).filter((x) => x && x !== partner.name))].slice(0, 30);
  }
  if ("payoutAccountType" in body) partner.payoutAccountType = body.payoutAccountType === "virtual" ? "virtual" : "fixed";
  normalizePartnerRoles(partner);
}
// public/app.js의 PARTNER_CATEGORY_LABELS와 동일한 라벨 — 엑셀 내보내기/
// 업로드에서 "분류" 열을 사람이 읽는 한글로 주고받기 위해 서버에도 둔다.
const PARTNER_CATEGORY_LABELS = { production: "생산업체", sales: "판매납품처", purchase: "매입공급처", issuer: "발행자(자사)" };
const PARTNER_CATEGORY_LABEL_TO_KEY = Object.fromEntries(
  Object.entries(PARTNER_CATEGORY_LABELS).map(([key, label]) => [label, key])
);
export const EVIDENCE_TYPES = { issue: "정발행(세금계산서)", reverse: "역발행(세금계산서)", expense: "지출증빙", etc: "기타" };
const purchaseOrderStatuses = new Set(["ordered", "in_production", "received", "cancelled"]);
// 거래처별 지급 시점(발주서에서 지급요청을 만들 때 기한 기본값). 2026-11-25 사용자: 거래처마다 다름.
export const PAYMENT_TIMINGS = { prepay: "선결제(발주·견적 후 바로)", after_receipt: "입고 후", monthly: "월말 묶음", net60: "납품 후 60일" };
const money = (n) => `${Math.round(Number(n || 0)).toLocaleString("ko-KR")}원`;
function poPaymentDueDate(partner, po) {
  const t = partner?.paymentTiming || "";
  if (t === "prepay") return kstToday();
  if (t === "monthly") { const d = new Date(`${(po.orderDate || kstToday()).slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); }
  return ""; // 입고 후·납품 후 60일은 입고(납품)일이 정해지면 그때 정한다
}
// 발주서에 이어진 지급요청 요약(목록·확정 화면에서 쓴다).
function poPaySummary(po, list) {
  const linked = list.filter((p) => p.poId === po.id && p.status !== "cancelled");
  const paid = linked.filter((p) => p.status === "paid").reduce((s, p) => s + Number(p.amount || 0), 0);
  const requested = linked.reduce((s, p) => s + Number(p.amount || 0), 0);
  return { count: linked.length, requested, paid, open: requested - paid, diff: Number(po.total || 0) - requested - Number(po.diffSettled || 0),
    items: linked.map((p) => ({ id: p.id, code: p.code || "", amount: p.amount, status: p.status, dueDate: p.dueDate || "", paidAt: p.paidAt || "" })) };
}
// 발주서·거래명세서·청구서·견적서는 담기는 내용(수신처/품목/금액)이 같아서 한
// 컬렉션에 두고 docType으로만 가른다. 문서번호 앞자리는 양식마다 달리 준다.
const tradeDocTypes = new Set(["purchase_order", "statement", "invoice", "quote"]);
const TRADE_DOC_PREFIXES = {
  purchase_order: "PO",
  statement: "TS",
  invoice: "IV",
  quote: "QT"
};
const TRADE_DOC_LABELS = {
  purchase_order: "발주서",
  statement: "거래명세서",
  invoice: "청구서",
  quote: "견적서"
};
const shippingPolicyTypes = new Set(["free", "flat", "threshold"]);
const requestStatuses = new Set(["pending", "await_deposit", "paid", "hold", "error", "consignment_unpaid", "deleted"]);
// Statuses that still represent an unpaid, live obligation (counted in 대기금액).
const PENDING_STATUSES = ["pending", "await_deposit"];

function inferSettlementType(row = {}) {
  const text = `${row.cutoffNote || ""} ${row.requiredMemo || ""}`;
  if (text.includes("위탁")) return "consignment";
  return "prepay_fee";
}

function inferCutoffType(note = "") {
  if (note.includes("위탁")) return "consignment";
  if (note.includes("송장") || note.includes("출고완료")) return "after_shipment";
  return "time";
}

function inferCutoffHour(note = "") {
  const match = String(note).match(/오(?:전|후)\s*(\d{1,2})\s*시/);
  if (!match) return "";
  let hour = Number(match[1]);
  if (note.includes("오후") && hour < 12) hour += 12;
  if (note.includes("오전") && hour === 12) hour = 0;
  return hour >= 8 && hour <= 19 ? String(hour).padStart(2, "0") : "";
}

function number(value, fallback = 0) {
  // Tolerate thousands separators (e.g. "3,000") from comma-formatted inputs.
  const parsed = Number(typeof value === "string" ? value.replace(/,/g, "").trim() : value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function dateOnly(value) {
  const text = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function normalizeSearchText(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// Cafe24 화면에서 복사하거나 자동 추출한 주문번호에는 "첫주문" 같은 배지
// 텍스트와 탭 문자가 딸려 온다. 번호 형식(YYYYMMDD-NNNNNNN)으로 시작하면
// 번호만 남기고, 그 외 형식은 공백 정리만 한다.
function normalizeOrderNo(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const match = text.match(/^(\d{8}-\d{6,8})\b/);
  return match ? match[1] : text;
}

function normalizeItemKey(itemCode, itemName) {
  return `${String(itemCode || "").trim().toLowerCase()}::${String(itemName || "").trim().toLowerCase()}`;
}

function shippingRuleText(policyType, flatFee, thresholdAmount, thresholdFee, thresholdBase = "sales") {
  if (policyType === "flat") return flatFee > 0 ? `무조건 ${flatFee.toLocaleString("ko-KR")}원` : "무조건 0원";
  if (policyType === "threshold") {
    const base = thresholdBase === "supply" ? "공급가" : "제품매출";
    return `${base} ${thresholdAmount.toLocaleString("ko-KR")}원 미만 ${thresholdFee.toLocaleString("ko-KR")}원`;
  }
  return "무료배송";
}

function normalizeShippingPolicy(input = {}, current = {}) {
  const policyType = shippingPolicyTypes.has(input.shippingPolicyType) ? input.shippingPolicyType : current.shippingPolicyType || "free";
  const shippingFlatFee = number(input.shippingFlatFee, number(current.shippingFlatFee));
  const shippingThresholdAmount = number(input.shippingThresholdAmount, number(current.shippingThresholdAmount));
  const shippingThresholdFee = number(input.shippingThresholdFee, number(current.shippingThresholdFee));
  // 배송비 N-미만 기준을 어느 금액으로 잴지: "sales" = 제품매출(고객 기준, 기본),
  // "supply" = 공급가 합계(할인 반영 후 실입금 기준, 펫페이스 등 특이 브랜드).
  const shippingThresholdBase = ["sales", "supply"].includes(input.shippingThresholdBase)
    ? input.shippingThresholdBase
    : (current.shippingThresholdBase === "supply" ? "supply" : "sales");
  return {
    shippingPolicyType: policyType,
    shippingFlatFee,
    shippingThresholdAmount,
    shippingThresholdFee,
    shippingThresholdBase,
    shippingRule: shippingRuleText(policyType, shippingFlatFee, shippingThresholdAmount, shippingThresholdFee, shippingThresholdBase)
  };
}

// --- 브랜드 규칙 유효기간 (계약 변경 이력) --------------------------------
//
// 계약이 바뀌면(예: 릴리스키친 2026-08-01부터 수수료 20%→25%, 무료배송→4,000원)
// 브랜드 필드를 덮어쓰는 것으로 끝내면 과거 정산이 새 규칙으로 계산돼 전부 오류가
// 난다. 그래서 규칙은 버전으로 쌓고, 정산할 때 그 주문이 배송완료된 시점에
// 유효했던 버전을 골라 쓴다.
//
// brand 최상위 필드는 "오늘 유효한 버전"의 사본으로 유지된다 — 신규 입금요청과
// 기존 화면들이 그대로 동작하고, 미래 날짜로 예약해둔 변경이 당겨 적용되지 않는다.
const BRAND_RULE_FIELDS = [
  "commissionRate",
  "shippingPolicyType",
  "shippingFlatFee",
  "shippingThresholdAmount",
  "shippingThresholdFee",
  "shippingThresholdBase",
  "shippingRule"
];

// 이력이 없던 시절의 데이터를 덮기 위한 최초 버전의 시작일.
const BRAND_RULE_EPOCH = "2000-01-01";

function pickBrandRuleFields(source = {}) {
  const rule = {};
  for (const key of BRAND_RULE_FIELDS) rule[key] = source[key];
  return rule;
}

// 기준일 정규화. dateOnly 는 정확히 yyyy-MM-dd 만 받아들이는데 now() 는 ISO
// 타임스탬프를 주므로, 여기서 날짜 부분만 떼어낸다. 이걸 빠뜨리면 기준일이
// 빈 문자열이 되어 어떤 버전도 매칭되지 않고 늘 최초 버전으로 떨어진다.
function asOfDate(value) {
  const text = String(value || "").trim();
  const direct = dateOnly(text);
  if (direct) return direct;
  const head = text.slice(0, 10);
  return dateOnly(head) || dateOnly(new Date().toISOString().slice(0, 10));
}

function buildBrandRule(source, validFrom, note = "") {
  return {
    id: id("brule"),
    validFrom: validFrom ? asOfDate(validFrom) : BRAND_RULE_EPOCH,
    ...pickBrandRuleFields(source),
    note: String(note || ""),
    createdAt: now()
  };
}

// 정렬된 이력에서 asOf 시점에 유효한 버전을 고른다. asOf 가 최초 버전보다도
// 이르면 최초 버전을 쓴다 — 그 이전 계약은 기록이 없으므로 가장 오래된 것이
// 최선의 근사다.
function brandRuleAt(brand, asOf) {
  const history = Array.isArray(brand?.ruleHistory) ? brand.ruleHistory : [];
  if (!history.length) return null;
  const sorted = [...history].sort((a, b) => String(a.validFrom).localeCompare(String(b.validFrom)));
  const target = asOfDate(asOf);
  let chosen = null;
  for (const rule of sorted) {
    if (String(rule.validFrom) <= target) chosen = rule;
  }
  return chosen || sorted[0];
}

// asOf 시점 규칙이 반영된 브랜드 사본. 배송비 헬퍼들이 평범한 객체를 받으므로
// 그대로 넘겨 쓸 수 있다.
function effectiveBrand(brand, asOf) {
  const rule = brandRuleAt(brand, asOf);
  return rule ? { ...brand, ...pickBrandRuleFields(rule) } : brand;
}

// 최상위 규칙 필드를 "오늘 유효한 버전"으로 맞춘다.
function syncBrandCurrentRules(brand) {
  const rule = brandRuleAt(brand, now());
  if (!rule) return false;
  let changed = false;
  for (const key of BRAND_RULE_FIELDS) {
    if (brand[key] !== rule[key]) {
      brand[key] = rule[key];
      changed = true;
    }
  }
  return changed;
}

// 정산월을 가르는 날짜 기준. 명시적으로 고르지 않은 브랜드는 기존 동작을
// 그대로 유지한다 — 위탁은 배송완료일, 나머지는 주문일.
const settlementDateBases = new Set(["order", "delivered"]);

function brandSettlementDateBasis(brand = {}) {
  if (settlementDateBases.has(brand.settlementDateBasis)) return brand.settlementDateBasis;
  return brand.settlementType === "consignment" ? "delivered" : "order";
}

// 배송비 임계 기준금액 선택: 기본은 제품매출, 브랜드 설정이 supply면 공급가 합계.
function shippingThresholdBaseAmount(brand = {}, { salesAmount = 0, supplyAmount = 0 } = {}) {
  return brand.shippingThresholdBase === "supply" ? number(supplyAmount) : number(salesAmount);
}

function calculateBaseShippingFee(brand = {}, productSalesAmount = 0) {
  const policyType = shippingPolicyTypes.has(brand.shippingPolicyType) ? brand.shippingPolicyType : "free";
  if (policyType === "flat") return Math.max(0, number(brand.shippingFlatFee));
  if (policyType === "threshold") {
    const thresholdAmount = Math.max(0, number(brand.shippingThresholdAmount));
    const thresholdFee = Math.max(0, number(brand.shippingThresholdFee));
    return productSalesAmount < thresholdAmount ? thresholdFee : 0;
  }
  return 0;
}

function normalizePriceFields(entry = {}) {
  const blank = (v) => v === undefined || v === null || String(v).trim() === "";
  const originalPrice = blank(entry.originalPrice) ? number(entry.consumerPrice) : number(entry.originalPrice);
  // 할인금액은 '금액'이다(현재 판매가 = 원판매가 − 할인금액). 현재 판매가를 비워 두면 그렇게 채운다.
  // 예전에는 number("") 가 0 을 돌려줘 빈칸이 0원으로 저장됐고, 0원 줄은 정산 단가표 매칭에서 빠졌다.
  const discountPrice = number(entry.discountPrice);
  const currentSalePrice = blank(entry.salePrice)
    ? Math.max(0, originalPrice - (discountPrice > 0 && discountPrice < originalPrice ? discountPrice : 0))
    : number(entry.salePrice);
  return {
    originalPrice,
    consumerPrice: originalPrice,
    discountPrice,
    salePrice: currentSalePrice,
    currentSalePrice
  };
}

function promotionRuleWithRefs(db, rule) {
  const brand = db.brands.find((item) => item.id === rule.brandId);
  return {
    ...rule,
    brandName: brand?.name || "",
    targetItemLabels: sanitizePromotionTargets(rule.targetItems).map((item) => item.label)
  };
}

function isPromotionRuleActive(rule, onDate = "") {
  const targetDate = dateOnly(onDate) || kstToday();
  const from = dateOnly(rule.validFrom) || "0000-01-01";
  const to = dateOnly(rule.validTo) || "9999-12-31";
  return rule.isActive !== false && from <= targetDate && targetDate <= to;
}

function getActivePromotionRule(db, brandId = "", onDate = "") {
  return (db.promotionRules || [])
    .filter((rule) => (!brandId || rule.brandId === brandId) && isPromotionRuleActive(rule, onDate))
    .sort((a, b) => (b.validFrom || "").localeCompare(a.validFrom || "") || b.updatedAt.localeCompare(a.updatedAt))[0] || null;
}

function getActivePromotionRules(db, brandId = "", onDate = "") {
  return (db.promotionRules || [])
    .filter((rule) => (!brandId || rule.brandId === brandId) && isPromotionRuleActive(rule, onDate))
    .sort((a, b) => {
      if ((a.scopeType || "all") !== (b.scopeType || "all")) return (a.scopeType || "all") === "items" ? -1 : 1;
      return (b.validFrom || "").localeCompare(a.validFrom || "") || b.updatedAt.localeCompare(a.updatedAt);
    });
}

function effectiveRuleRate(rule, brandRate) {
  if (!rule) return brandRate;
  if (rule.commissionRate === null || rule.commissionRate === undefined || rule.commissionRate === "") return brandRate;
  return number(rule.commissionRate);
}

function computeDiscountAmount(rule, productSales) {
  if (!rule) return 0;
  const value = number(rule.discountValue);
  if (!value) return 0;
  if (rule.discountValueType === "percent") {
    return Math.round((number(productSales) * value) / 100);
  }
  if (rule.discountValueType === "fixed") {
    return Math.min(value, number(productSales));
  }
  return 0;
}

function buildPromotionContext(db, brand = {}, lineItems = [], onDate = "", manualRuleId = "") {
  const activeRules = getActivePromotionRules(db, brand?.id, onDate);
  const brandRate = number(brand?.commissionRate);
  // Price-discount rules apply ONLY when explicitly picked per line; they never
  // auto-apply. Baseline rules (no price discount) keep their auto behavior.
  const autoRules = activeRules.filter((rule) => !(number(rule.discountValue) > 0));
  const allRule = autoRules.find((rule) => (rule.scopeType || "all") === "all") || null;
  const itemRules = autoRules.filter((rule) => (rule.scopeType || "all") === "items");
  if (!lineItems.length) {
    // No per-line breakdown to pick from — this is the whole-request "적용
    // 프로모션" field. A manual pick (e.g. a promotion whose period already
    // ended, applied to a late-filed deposit) overrides the date-active guess,
    // regardless of period, as long as an admin hasn't turned the rule off.
    const manualRule = manualRuleId
      ? (db.promotionRules || []).find((rule) => rule.id === manualRuleId && rule.brandId === brand?.id && rule.isActive !== false)
      : null;
    const rule = manualRule || allRule;
    if (!rule) return null;
    return {
      primaryRuleId: rule.id,
      name: rule.name,
      commissionRate: effectiveRuleRate(rule, brandRate),
      commissionAmount: null,
      discountValueType: rule.discountValueType || "",
      discountValue: number(rule.discountValue),
      appliedRules: [promotionRuleWithRefs(db, rule)]
    };
  }
  // Explicit per-line picks may name a rule whose period already ended (a late
  // deposit request being corrected after the fact) — look those up across all
  // of the brand's rules, not just the ones active on onDate. Auto-matching
  // above stays restricted to activeRules so an expired rule never re-attaches
  // itself to unrelated requests on its own.
  const explicitLookupRules = (db.promotionRules || [])
    .filter((rule) => (!brand?.id || rule.brandId === brand.id) && rule.isActive !== false);
  const rulesById = new Map(explicitLookupRules.map((rule) => [rule.id, rule]));
  let salesTotal = 0;
  let commissionTotal = 0;
  let discountTotal = 0;
  const appliedRules = [];
  const seen = new Set();
  for (const item of lineItems) {
    const lineSales = number(item.totalSaleAmount);
    if (!lineSales) continue;
    salesTotal += lineSales;
    // Rule resolution priority: explicit per-line pick (ignores targetItems) >
    // auto-match by item key > brand-wide "all" rule.
    const key = normalizeItemKey(item.itemCode, item.itemName);
    const explicitRule = item.promotionRuleId ? rulesById.get(item.promotionRuleId) || null : null;
    const itemRule = explicitRule || itemRules.find((rule) => sanitizePromotionTargets(rule.targetItems).some((target) => target.key === key)) || null;
    const matchedRule = itemRule || allRule;
    const lineDiscount = computeDiscountAmount(matchedRule, lineSales);
    const rate = effectiveRuleRate(matchedRule, brandRate);
    discountTotal += lineDiscount;
    commissionTotal += Math.round(Math.max(0, lineSales - lineDiscount) * (rate / 100));
    if (matchedRule && !seen.has(matchedRule.id)) {
      seen.add(matchedRule.id);
      appliedRules.push(promotionRuleWithRefs(db, matchedRule));
    }
  }
  if (!appliedRules.length) return allRule ? {
    primaryRuleId: allRule.id,
    name: allRule.name,
    commissionRate: effectiveRuleRate(allRule, brandRate),
    commissionAmount: null,
    discountValueType: allRule.discountValueType || "",
    discountValue: number(allRule.discountValue),
    appliedRules: [promotionRuleWithRefs(db, allRule)]
  } : null;
  const netSalesTotal = Math.max(0, salesTotal - discountTotal);
  return {
    primaryRuleId: appliedRules.length === 1 ? appliedRules[0].id : "",
    name: appliedRules.length === 1 ? appliedRules[0].name : `품목별 프로모션 ${appliedRules.length}건`,
    commissionRate: netSalesTotal > 0 ? Number(((commissionTotal / netSalesTotal) * 100).toFixed(2)) : brandRate,
    commissionAmount: commissionTotal,
    discountAmount: discountTotal,
    discountValueType: allRule?.discountValueType || "",
    discountValue: allRule ? number(allRule.discountValue) : 0,
    appliedRules
  };
}

function now() {
  return new Date().toISOString();
}

function id(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function normalizeName(name) {
  return String(name || "").replace(/^★/, "").trim();
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || "").split(":");
  if (!salt || !hash) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function publicAdmin(admin) {
  const { passwordHash, ...safe } = admin;
  // owner 는 저장값과 무관하게 전권이고, 아직 권한을 지정하지 않은 계정은
  // 지금 실제로 적용되는 기본값을 그대로 보여준다 — 화면과 동작이 어긋나지
  // 않게 한다.
  return {
    ...safe,
    permissions: admin.role === "owner" ? fullPermissions() : actorPermissions(admin)
  };
}

// owner 가 한 명도 없게 되는 변경을 막는다. 그렇게 되면 권한을 되돌릴 수 있는
// 사람이 아무도 남지 않는다.
function isLastActiveOwner(db, adminId) {
  const owners = db.admins.filter((item) => item.role === "owner" && item.isActive !== false);
  return owners.length <= 1 && owners.some((item) => item.id === adminId);
}

function fullPermissions() {
  const all = {};
  for (const menu of MENU_REGISTRY) all[menu.key] = [...menu.actions];
  return all;
}

// 픽키 3PL 실비 기준 (2026-09 정산부터). 택배사가 CJ대한통운으로 바뀌고
// 물류비가 1,300 → 800원, 합포비가 새로 생겼다.
//
// shipTypes 의 금액은 VAT 포함이다 — 청구서 합계가 "vat포함" 이고 기존
// 유형(본사 3,300/550 등)도 그렇게 적혀 있다. 단가표(threePlTable)는 양식대로
// VAT 별도 정가를 적는다.
//
// - 일반 택배는 합포를 포함해 모두 소형(2,500)으로 센다.
// - 합포비: 한 송장에 2개 이상이면 1개를 넘는 수량 × 100원. 박스단위 출고는 제외.
// - 박스단위 출고: 한 송장에 박스 입수(45g 100개, 180g 32개) 이상이면 박스로
//   센다(올림). 박스당 중형 4,000 + 물류비 800.
// - 용달 출고: 박스당 포장비(800)만. 용달 운송비 자체는 지금처럼 별도청구.
const NPB_DOTEON_QUICK = { key: "quick", label: "퀵/용달", freight: 0, handling: 0, manual: true, vatSplit: true };

const NPB_PICKY_LOGISTICS_2026_09 = {
  from: "2026-09",
  shipTypes: [
    { key: "3pl", label: "3PL 출고 (택배·소형)", freight: 2750, handling: 880 },
    { key: "3pl_box", label: "3PL 박스단위 출고 (중형)", freight: 4400, handling: 880,
      source: "3pl", unitLabel: "박스" },
    { key: "3pl_bundle", label: "합포비 (1개 초과분)", freight: 0, handling: 110,
      source: "3pl", unitLabel: "개", handlingLabel: "합포비", itemCount: true },
    { key: "3pl_truck", label: "용달 출고 포장비", freight: 0, handling: 880, unitLabel: "박스" },
    { key: "hq", label: "본사 출고 (택배)", freight: 3300, handling: 550 },
    { key: "quick", label: "용달/퀵", freight: 0, handling: 0, manual: true, excludeFromTotal: true }
  ],
  // 박스 입수. 상품명에 키워드가 들어 있으면 그 입수를 쓴다.
  boxUnits: [
    { keyword: "45g", units: 100 },
    { keyword: "180g", units: 32 }
  ],
  threePlTable: [
    { group: "3PL 단가표", item: "보관료", unitPrice: 4000, unit: "월/평당", note: "청구제외 / 한시적 무상제공" },
    { group: "3PL 단가표", item: "입고비용", unitPrice: null, unit: "건", note: "청구제외 / 한시적 무상제공" },
    { group: "3PL 단가표", item: "물류솔루션", unitPrice: 300000, unit: "월별", note: "청구제외 / 한시적 무상제공" },
    { group: "3PL 단가표", item: "택배운임비", unitPrice: 2500, unit: "건", note: "CJ대한통운(소형)" },
    { group: "3PL 단가표", item: "택배운임비", unitPrice: 4000, unit: "건", note: "CJ대한통운(중형이상) / 박스단위 출고" },
    { group: "3PL 단가표", item: "추가운임(제주도서산간)", unitPrice: null,
      unitPriceLabel: "3,000~4,000", unit: "건", note: "지역HUB별 상이" },
    { group: "3PL 단가표", item: "물류비", unitPrice: 800, unit: "건",
      note: "포장·부자재 등 기본단가 (박스단위·용달 출고는 박스당)" },
    { group: "3PL 단가표", item: "합포비", unitPrice: 100, unit: "개",
      note: "한 박스에 2개 이상 출고 시 1개 초과 수량에만 부과 / 박스단위 출고 제외" },
    { group: "3PL 단가표", item: "박스단위 출고", unitPrice: 4800, unit: "박스",
      note: "택배비 4,000 + 포장비 800 / 필바이츠 45g(5P) 100개입, 180g(20P) 32개입" },
    { group: "본사출고", item: "택배운임비", unitPrice: 3000, unit: "건", note: "로젠택배(소형)" },
    { group: "본사출고", item: "택배운임비", unitPrice: 4000, unit: "건", note: "로젠택배(중형이상)" },
    { group: "본사출고", item: "추가운임(제주도서산간)", unitPrice: null,
      unitPriceLabel: "3,000~4,000", unit: "건", note: "지역HUB별 상이" },
    { group: "본사출고", item: "부자재(박스)", unitPrice: 500, unit: "건", note: "" },
    { group: "본사출고", item: "", unitPrice: null, unit: "",
      note: "본사출고시 보관료/입고비/물류솔루션비 등 없음" }
  ],
  invoiceFootnotes: [
    "입고비용 및 보관비용은 현재 입출고 건수가 작아 청구에 포함하지 않으며, \n 운송실비(당사가 3PL 지불하는 택배사운임비 + 물류비 + 합포비) 청구기준만 그대로 기재합니다.",
    "퀵/용달 등 별도 운송비 발생시에는 개별기재합니다. 용달 출고분은 박스당 포장비만 청구합니다."
  ]
};

// 정산월에 맞는 실비 기준. periods 중 from 이 그 달 이하인 마지막 것을 기본
// 설정 위에 얹는다. 달을 모르면 기본 설정 그대로다.
export function npbCostConfigForMonth(costConfig, month) {
  const cfg = costConfig || {};
  const periods = Array.isArray(cfg.periods) ? cfg.periods : [];
  const m = String(month || "");
  const hit = m
    ? periods.filter((p) => p && p.from && String(p.from) <= m)
      .sort((a, b) => String(a.from).localeCompare(String(b.from))).pop()
    : null;
  if (!hit) return cfg;
  const { from, ...override } = hit;
  return { ...cfg, ...override, periodFrom: from };
}

// NPB (도톤 운영대행) namespace seed — brand DOTEON, products, channels, and
// per-channel line templates. Stored under db.npb via readDb/writeDb (C2-blob).
export function buildNpbNamespace() {
  const createdAt = now();
  const brand = {
    id: "doteon",
    name: "도톤",
    costConfig: {
      smallShip: 2650, // VAT-included, documentation-only (never recomputed)
      largeShip: 4400,
      pickPack: 1430,
      // 출고 유형별 실비. 유형이 브랜드마다 다르다 — 도톤은 소형/대형으로
      // 갈리고, 픽키는 출고지(3PL/본사)로 갈린다. 목록으로 두면 계산식을
      // 건드리지 않고 유형을 늘릴 수 있다.
      shipTypes: [
        { key: "small", label: "소형 출고", freight: 2650, handling: 1430 },
        { key: "large", label: "대형 출고", freight: 4400, handling: 1430 },
        // 퀵·용달은 건마다 금액이 달라 VAT 포함 합계를 직접 적는다(2026-12-09 사용자).
        // 다른 실비처럼 합계에 넣어 정산에서 공제하고, 공급가/VAT 는 자동으로 나눠 보여 준다.
        NPB_DOTEON_QUICK
      ],
      // 실비를 정산에서 공제하지 않고 별도 청구할지. 브랜드마다 다르다.
      billSeparately: false,
      threePlTable: [
        { item: "보관료", unitPrice: null, unit: "월/평당", note: "청구제외" },
        { item: "입고비용", unitPrice: 0, unit: "건", note: "청구제외" },
        { item: "택배운임비", unitPrice: 2500, unit: "건", note: "로젠택배(소형)" },
        { item: "택배운임비", unitPrice: 4000, unit: "건", note: "로젠택배(중대형)" },
        { item: "물류비", unitPrice: 1300, unit: "건", note: "부자재/피킹/패킹" }
      ]
    }
  };

  // 픽키도기클럽(사업자 픽키파크) — 제품 필바이츠. 실비(물류·광고)는 정산에서
  // 공제하지 않고 별도 청구한다.
  const pickyBrand = {
    id: "pickydog",
    name: "픽키도기클럽",
    businessName: "픽키파크",
    productLine: "필바이츠",
    // 정산서 양식. 도톤과 표가 달라 생성기가 갈린다.
    settlementLayout: "picky",
    // 이익분배(3사 분배)는 도톤 운영대행 구조에만 있다. 픽키는 정산주체별
    // 소계로 갈음한다.
    profitSplitEnabled: false,
    costConfig: {
      billSeparately: true,
      shipTypes: [
        { key: "3pl", label: "3PL 출고 (택배)", freight: 2650, handling: 1430 },
        { key: "hq", label: "본사 출고 (택배)", freight: 3300, handling: 550 },
        // 용달·퀵은 건마다 금액이 달라 실비를 직접 적는다.
        { key: "quick", label: "용달/퀵", freight: 0, handling: 0, manual: true, excludeFromTotal: true }
      ],
      // 청구서에 그대로 실리는 값들이다. 여기서 고치면 발행되는 양식이 바뀐다.
      // 항목을 고치면 이 번호를 올려야 이미 만들어진 DB 에도 반영된다.
      invoiceFormatVersion: 3,
      invoiceTitle: "운송/물류 내역 확인 & 청구서",
      issuerName: "(주)우프컴퍼니",
      paymentTerms: "발행일로부터 14일 이내",
      basisLabel: "운송장번호 발행 기준",
      // 단가표. group 으로 3PL 과 본사출고를 가른다. 범위로 적는 항목
      // (제주도서산간)은 숫자가 아니라 unitPriceLabel 로 적는다.
      threePlTable: [
        { group: "3PL 단가표", item: "보관료", unitPrice: 4000, unit: "월/평당", note: "청구제외 / 한시적 무상제공" },
        { group: "3PL 단가표", item: "입고비용", unitPrice: null, unit: "건", note: "청구제외 / 한시적 무상제공" },
        { group: "3PL 단가표", item: "물류솔루션", unitPrice: 300000, unit: "월별", note: "청구제외 / 한시적 무상제공" },
        { group: "3PL 단가표", item: "택배운임비", unitPrice: 2500, unit: "건", note: "로젠택배(소형)" },
        { group: "3PL 단가표", item: "택배운임비", unitPrice: 4000, unit: "건", note: "로젠택배(중형이상)" },
        { group: "3PL 단가표", item: "추가운임(제주도서산간)", unitPrice: null,
          unitPriceLabel: "3,000~4,000", unit: "건", note: "지역HUB별 상이" },
        { group: "3PL 단가표", item: "물류사용비", unitPrice: 1300, unit: "건",
          note: "박스 및 물류 부자재 / 피킹작업 / 건별 패킹작업 / 반품회수 및 양품화 / 송장처리 / 쿠팡 등 송장부착 / 명세서 및 쉬핑라벨 문서처리" },
        { group: "본사출고", item: "택배운임비", unitPrice: 3000, unit: "건", note: "로젠택배(소형)" },
        { group: "본사출고", item: "택배운임비", unitPrice: 4000, unit: "건", note: "로젠택배(중형이상)" },
        { group: "본사출고", item: "추가운임(제주도서산간)", unitPrice: null,
          unitPriceLabel: "3,000~4,000", unit: "건", note: "지역HUB별 상이" },
        { group: "본사출고", item: "부자재(박스)", unitPrice: 500, unit: "건", note: "" },
        { group: "본사출고", item: "", unitPrice: null, unit: "",
          note: "본사출고시 보관료/입고비/물류솔루션비 등 없음" }
      ],
      // 정산월별로 바뀌는 실비 기준. from 이후 달은 위 값 대신 이 값을 쓴다.
      // 지난달 정산·청구서가 새 단가로 다시 그려지면 안 되므로 덮어쓰지 않고
      // 기간으로 나눈다.
      periods: [NPB_PICKY_LOGISTICS_2026_09],
      // 비용집계 표 아래에 붙는 주석. 줄바꿈은 양식 그대로 둔다.
      invoiceFootnotes: [
        "입고비용 및 보관비용은 현재 입출고 건수가 작아 청구에 포함하지 않으며, \n 운송실비(당사가 3PL 지불하는 택배사운임비 + 물류사용비) 청구기준만 그대로 기재합니다.",
        "퀵/용달 등 별도 운송비 발생시에는 개별기재합니다."
      ],
      // [메모/특이사항] 블록.
      invoiceNotes: [
        "재고이동(오프라인 위탁진열/ 판매시 정산)",
        "비매출: 협찬, 진열품, 샘플 등의 무상사용",
        "불용이슈: 패키지 손상/파손"
      ],
      // 광고비는 이 시트에 누적된다. 정산에는 넣지 않고 별도 청구한다.
      adCostSheetUrl: "https://docs.google.com/spreadsheets/d/1RA45qIvKCGRh5evCtiXMmpypdNb8gxvKWAkwfu-MHz0/edit",
      // 청구서 뒤에 붙일 시트 탭과 그 순서. 여기 적힌 것만 DB_ 를 붙여 싣는다.
      // (주별 리스트처럼 청구 근거가 아닌 탭은 뺀다.) 비워 두면 전부 싣는다.
      adSheetTabs: [
        "월별 네이버 광고비 소진 내역",
        "월별 메타 광고비 소진 내역",
        "월별 광고비 소진액 합계"
      ]
    },
  };

  // 번들 구성이 상품마다 다르다 — 45g 는 1·3·5·10개 묶음이 있고 180g 는 낱개뿐이다.
  // "필바이츠 상품 목록 및 SKU 정보 최신" 기준.
  const pickyPackTiers45 = [
    { tier: "1개", ea: 1, listPrice: 6800 },
    { tier: "3개", ea: 3, listPrice: 20400 },
    { tier: "5개", ea: 5, listPrice: 34000 },
    { tier: "10개", ea: 10, listPrice: 68000 }
  ];
  const pickyPackTiers180 = [{ tier: "1개", ea: 1, listPrice: 26900 }];

  // 판매처가 부르는 이름이 제각각이라 키워드를 "이 중 하나" 형태로 둔다.
  // 45g 계열은 45g / 5개입 / N팩 으로, 180g 계열은 180g / 20개입 / N박스 로
  // 불린다. 치킨은 이름에 맛을 안 적으므로 비건 표시가 없는 것을 치킨으로 본다.
  // 15P·20P 처럼 개수만 적어 보내는 판매처도 있다. 45g 는 5개들이라 5의 배수,
  // 180g 박스는 20P 한 종류다.
  //
  // "박스" 만으로 180g 을 가리면 안 된다 — "(수량=100개(박스단위 5% 추가할인))"
  // 같은 할인 문구가 45g 주문을 180g 으로 끌고 간다. 숫자가 붙은 형태만 본다.
  const boxWords = ["1박스", "2박스", "3박스", "4박스", "5박스"];
  const size45 = ["45g", "5개입", "팩", "5p", "15p", "25p", "50p"];
  const size180 = ["180g", "20개입", ...boxWords, "20p"];
  const veganWords = ["비건", "고구마", "피넛"];
  // 인식 키워드를 고치면 이 번호를 올린다. 마이그레이션이 그때만 다시 씌운다 —
  // 조건 없이 매번 덮으면 화면에서 고친 값을 잃고, 한 번만 씌우면 지금처럼
  // 두 번째 수정이 반영되지 않는다.
  const PICKY_KEYWORDS_VERSION = 3;
  // 바코드·원가의 출처는 "필바이츠 상품 목록 및 SKU 정보 최신.xlsx" 다. 그 표는
  // SKU 단위라 번들에는 바코드가 없다 — 번들 정가는 위 packTiers 가 출처다.
  // 원가는 VAT 포함가이고, 정가도 VAT 포함이라 공헌이익(정가−원가)은 같은 기준끼리
  // 뺀다. 화면에서 원가를 고칠 수 있으므로 파일이 바뀔 때만 다시 씌우도록
  // 이 번호를 올린다(키워드 버전과 같은 방식).
  const PICKY_CATALOG_VERSION = 1;
  const pickyProducts = [
    {
      id: "pb45_chicken", brandId: "pickydog", barcode: "8809879544071",
      name: "픽키도기클럽 필바이츠 45g (5개입) - 치킨 오리지널", listPrice: 6800,
      // 쿠팡은 "45g 3개 혼합맛" 으로 판다. 맛이 섞인 묶음이지만 재고·정산 모두
      // 치킨 오리지널로 집계하기로 했다(2026-08 운영 확인).
      nameKeywords: [size45], excludeKeywords: [...veganWords, "180g", "20개입", ...boxWords, "20p"],
      skuCodes: ["P000BLOX"], piecesPerUnit: 5,
      costPrice: 1500, supplyPrice: 0, safetyStock: 0,
      packTiers: pickyPackTiers45
    },
    {
      id: "pb180_chicken", brandId: "pickydog", barcode: "8809879544255",
      name: "픽키도기클럽 필바이츠 180g (20개입) - 치킨 오리지널", listPrice: 26900,
      nameKeywords: [size180], excludeKeywords: veganWords, skuCodes: [], piecesPerUnit: 20,
      costPrice: 5100, supplyPrice: 0, safetyStock: 0,
      packTiers: pickyPackTiers180
    },
    {
      id: "pb45_vegan", brandId: "pickydog", barcode: "8809990970018",
      name: "픽키도기클럽 필바이츠 45g (5개입) - 비건 고구마와 피넛버터", listPrice: 6800,
      nameKeywords: [size45, veganWords], excludeKeywords: ["180g", "20개입", ...boxWords, "20p"],
      skuCodes: [], piecesPerUnit: 5,
      costPrice: 1500, supplyPrice: 0, safetyStock: 0,
      packTiers: pickyPackTiers45
    },
    {
      id: "pb180_vegan", brandId: "pickydog", barcode: "8809990970025",
      name: "픽키도기클럽 필바이츠 180g (20개입) - 비건 고구마와 피넛버터", listPrice: 26900,
      nameKeywords: [size180, veganWords], skuCodes: [], piecesPerUnit: 20,
      costPrice: 5100, supplyPrice: 0, safetyStock: 0,
      packTiers: pickyPackTiers180
    }
  ].map((p) => ({
    ...p, keywordsVersion: PICKY_KEYWORDS_VERSION, catalogVersion: PICKY_CATALOG_VERSION
  }));

  // 정산서의 채널·수수료율을 그대로 옮겼다. 정산형태는 계산서를 누가 발행하는지
  // 구분하는 값이라 계산에는 쓰지 않고 표기용으로 남긴다.
  //
  // basis 는 "무엇을 진실로 볼 것인가" 다. 정산자료를 주는 채널(네이버·쿠팡)은
  // 그쪽 숫자가 진실이고, 수량만 주는 채널(카페24)은 우리 상품표가 진실이다.
  //   saleBasis file = 파일 금액 우선 / list = 정가표 × 수량
  //   feeBasis  rate = 계약 수수료율 / fee = 파일의 수수료 / settle = 파일 정산금 역산
  //
  // 집계기준(dateBasis)은 채널마다 달라 정산서에 그대로 적는다 — 파일 자체가
  // 이미 그 기준으로 뽑혀 오므로 계산에는 쓰지 않는다.
  // 채널마다 자료 사정이 달라 한 규칙으로 묶을 수 없다. 업로드한 파일을 어디까지
  // 믿고 어디서 손볼지를 채널이 정한다.
  //   direct    파일 그대로 반영 (검수 없이 확정)
  //   review    파싱 검수표에서 행별로 고친 뒤 확정  (기본)
  //   worksheet 일단 반영하고 워크시트에서 고친다
  //   summary   품목 내역 없이 채널 합계만 워크시트에 적는다
  //             — 우프를 거치지 않고 그쪽 사업자로 직접 계산서가 나가는 거래처.
  //               내역을 한 줄씩 맞출 실익이 없다.
  const pickyChannels = [
    { code: "picky_b2c", name: "wooof-cafe24", feeRate: 0.1, settleBy: "우프",
      // shopbetters 는 카페24 쇼핑몰 ID — 자사몰 내보내기 파일명이 이걸로 시작한다.
      filenameKeywords: ["b2c", "자사", "cafe24", "csfe24", "shopbetters"],
      dateBasis: "배송완료일",
      note: "자사몰" },
    { code: "picky_betters_ss", name: "betters_sm_st", feeRate: 0.05, settleBy: "우프",
      filenameKeywords: ["베럴즈", "betters"], dateBasis: "구매확정일",
      // 배송비는 베럴즈 스토어가 가져간다 — 우리 매출이 아니다.
      includeShipping: false, note: "베럴즈스토어(네이버스마트스토어)" },
    { code: "picky_b2b", name: "wooof-B2B", feeRate: 0.05, settleBy: "우프",
      filenameKeywords: ["b2b"], dateBasis: "배송완료일",
      // 쿠팡 발주 건이 B2B 내보내기에도 함께 나온다. 쿠팡 명세서에도 같은
      // 건이 있어 그대로 두면 이중 계상된다.
      excludeKeywords: ["쿠팡발주전용", "쿠팡발주"],
      note: "대리점 역할의 사업자몰 (병원·오프라인·대량구매)" },
    { code: "picky_tailit", name: "테일릿(대리점)", feeRate: 0.52, settleBy: "우프",
      filenameKeywords: ["대리점", "테일릿"], dateBasis: "배송완료일",
      note: "대리점 공급가 그대로 정산 (우프마진 공제 없음)" },
    { code: "picky_coupang", name: "coupang", feeRate: 0, settleBy: "우프",
      filenameKeywords: ["쿠팡", "coupang"], feeNote: "품목별상이",
      dateBasis: "쿠팡 입고명세서 일자", shippingNote: "쿠팡배송",
      // 쿠팡 파일에는 공급가만 있고 정가가 없다. 매출은 상품표 정가,
      // 정산은 파일의 총단가(VAT포함 공급가) 합.
      saleBasis: "list", feeBasis: "settle",
      // 쿠팡은 아직 치킨 오리지널만 판매등록돼 있다 (비건 미등록, 2026-08 확인).
      productIds: ["pb45_chicken", "pb180_chicken"],
      // 쿠팡 명세서의 '총단가' 는 이름과 달리 라인 합계(VAT 포함 공급가)다.
      // 이름만으로는 알 수 없어 기본 매핑을 채널에 박아 둔다.
      columnMap: { settle: "총단가" },
      note: "쿠팡 수수료만 공제 / 우프마진 없이 그대로 정산" },
    // 픽키도기클럽 스토어와 픽키파크 스토어는 정산상 같은 채널로 본다.
    // 스토어가 둘이라 마감자료가 두 개 오지만 합쳐서 한 줄로 정산한다.
    { code: "picky_smartstore", name: "smartstore", feeRate: 0, settleBy: "픽키파크",
      filenameKeywords: ["smartstore", "스마트스토어", "픽키도기클럽", "픽키파크스토어"],
      feeNote: "네이버기준",
      dateBasis: "네이버 계산서발행 일자", saleBasis: "file", feeBasis: "fee",
      entryMode: "summary",
      note: "직접발행 (정산서 전달) / 픽키도기클럽·픽키파크 스토어 합산" },
    { code: "picky_kurly", name: "kurly", feeRate: 0.35, settleBy: "픽키파크",
      filenameKeywords: ["컬리", "kurly"], dateBasis: "컬리 계산서 발행 일자",
      shippingNote: "컬리배송", note: "직접발행 (정산서 전달)" },
    { code: "picky_sparkpet", name: "sparkpet", feeRate: 0.35, settleBy: "픽키파크",
      filenameKeywords: ["스파크펫", "sparkpet"], dateBasis: "월 정산서 기준",
      shippingNote: "자체배송",
      // 스파크펫 위탁판매내역에는 다른 브랜드(도톤·베럴즈) 품목이 함께 온다.
      // 픽키 정산에 들어갈 것은 필바이츠뿐이라 올릴 때 걸러낸다 — 뺀 줄은
      // 업로드 경고로 알려 준다.
      excludeKeywords: ["도톤", "베럴즈"],
      note: "직접발행 (정산서 전달)" },
    { code: "picky_pharmasquare", name: "파마스퀘어", feeRate: 0.45, settleBy: "픽키파크",
      filenameKeywords: ["파마스퀘어", "엘피네트웍스"], dateBasis: "월 정산서 기준",
      shippingNote: "자체배송", manualEntry: true,
      note: "직접발행 (정산서 전달) / 자료가 이미지로 와 수기 입력" },
    { code: "picky_mongshu", name: "몽슈슈", feeRate: 0.4, settleBy: "우프",
      filenameKeywords: ["몽슈슈"], dateBasis: "월 정산서 기준",
      shippingNote: "매장위탁판매", note: "몽슈슈 수수료만 공제 / 우프 마진 없이 그대로 정산" },
    { code: "picky_popup", name: "팝업", feeRate: 0.25, settleBy: "우프",
      filenameKeywords: ["행사", "팝업", "철수마켓"], dateBasis: "최종매출기준",
      shippingNote: "현장판매", note: "우프(PG수수료)만 공제 후 전체입금" }
  ].map((c, i) => ({
    ...c, brandId: "pickydog", category: "온라인", archetype: "consignment",
    calcType: "rate_on_sale", salePrice: 6800, supplyPrice: null,
    saleBasis: c.saleBasis || "file", feeBasis: c.feeBasis || "rate",
    entryMode: c.entryMode || "review",
    includeShipping: c.includeShipping !== false,
    manualEntry: c.manualEntry === true,
    vatIncluded: true, active: true, sortOrder: 100 + i
  }));

  // nameKeywords 의 바깥 배열은 AND, 안쪽 배열은 OR 이다 (npbMatchProduct).
  // 도톤 두 상품은 동의어를 바깥에 늘어놓는 바람에 "풋클리너"와 "발세정제"와
  // "Foot Cleaner" 가 한 이름에 전부 들어 있어야 매칭됐고, 그런 이름은 없어서
  // 모든 파일 줄이 미식별로 빠졌다. 동의어는 한 묶음(OR)이 맞다.
  const DOTEON_KEYWORDS_VERSION = 2;
  const products = [
    {
      id: "fc", brandId: "doteon", barcode: "8809879544118",
      name: "도톤 포레스트 워터리스 풋클리너 100ml", listPrice: 22000,
      nameKeywords: [["풋클리너", "발세정제", "foot cleaner", "footcleaner"]],
      skuCodes: ["BT25DTFC"],
      keywordsVersion: DOTEON_KEYWORDS_VERSION
    },
    {
      id: "os", brandId: "doteon", barcode: "8809879544101",
      name: "도톤 포레스트 아웃도어 스프레이 150ml", listPrice: 22000,
      // "스프레이" 한 단어만 들어 있어도 이 브랜드에서는 이 상품뿐이다.
      nameKeywords: [["아웃도어", "스프레이", "해충방지", "outdoor spray", "outdoorspray"]],
      // 풋클리너가 스프레이 형태로 불리는 파일이 있으면 두 상품이 같이 잡혀
      // 사람에게 넘어간다. 그 경우를 막아 아웃도어 스프레이만 남긴다.
      excludeKeywords: ["풋클리너", "발세정제", "foot cleaner"],
      skuCodes: ["BT25OS"],
      keywordsVersion: DOTEON_KEYWORDS_VERSION
    }
  ];

  // archetype drives UI labels/adjust behavior; calcType drives the math
  // (위탁/자사/대리점 = rate_on_sale, 매입 = margin_supply on 공급가).
  const channels = [
    {
      code: "mongshu", name: "몽슈슈", category: "위탁재고", archetype: "consignment",
      calcType: "rate_on_sale", salePrice: 22000, feeRate: 0.4, supplyPrice: 13200,
      priceLabel: "정가", vatIncluded: true, feeAdjustable: false,
      // 몽슈슈가 행사를 걸면 그 할인을 우프와 반반 부담한다. 20% 행사면 우프가
      // 10%. 할인율은 행사마다 달라 채널 상수가 아니라 정산월별 입력값이다
      // (settlement.promoRates). 계산은 npbEnrichLine 참고.
      promoSplit: true,
      filenameKeywords: ["몽슈슈"], active: true
    },
    {
      code: "smartstore", name: "스마트스토어", category: "직매출", archetype: "direct",
      calcType: "rate_on_sale", salePrice: 19800, feeRate: 0.05, supplyPrice: null,
      priceLabel: "프로모션가", vatIncluded: true, feeAdjustable: false, filenameKeywords: ["스마트스토어"], active: true
    },
    {
      code: "tailit", name: "테일릿", category: "대리점", archetype: "agency",
      calcType: "rate_on_sale", salePrice: 22000, feeRate: 0.52, supplyPrice: 10560,
      priceLabel: "정가", vatIncluded: true, feeAdjustable: false,
      filenameKeywords: ["대리점"], active: true
    },
    {
      code: "emart", name: "몰리스(이마트)", category: "위탁재고", archetype: "consignment",
      calcType: "rate_on_sale", salePrice: 22000, feeRate: 0.3, supplyPrice: 15400,
      priceLabel: "정가", vatIncluded: true, feeAdjustable: false,
      // 파일의 납품금액은 매출이 아니라 VAT 를 뺀 정산액이다 (14,000 × 1.1 =
      // 15,400 = 공급가). 그대로 매출로 쓰면 22,000 짜리가 14,000 에 팔린 것이
      // 되고 거기서 수수료까지 또 떼여 정산이 두 번 깎인다. 매출은 정가표로
      // 잡는다 — 정답지도 그렇게 계산한다(5월 4개 = 88,000 / 26,400 / 61,600).
      saleBasis: "list",
      filenameKeywords: ["emart", "몰리스"], active: true
    },
    {
      code: "wooofmall", name: "우프자사몰", category: "직매출", archetype: "direct",
      calcType: "rate_on_sale", salePrice: 19800, feeRate: 0.05, supplyPrice: null,
      priceLabel: "프로모션가", vatIncluded: true, feeAdjustable: false, filenameKeywords: ["cafe24"], active: true
    },
    {
      code: "gongu", name: "자사몰-공구", category: "직매출", archetype: "direct",
      calcType: "rate_on_sale", salePrice: null, feeRate: 0.25, supplyPrice: null,
      vatIncluded: true, feeAdjustable: false, filenameKeywords: ["영이공구"],
      tiers: [
        { tier: "1개", eaPerUnit: 1, salePrice: 16500, discountRate: 0.25 },
        { tier: "2개", eaPerUnit: 2, salePrice: 14960, discountRate: 0.32 },
        { tier: "3개", eaPerUnit: 3, salePrice: 14080, discountRate: 0.36 }
      ],
      active: true
    },
    {
      code: "b2b", name: "우프B2B사업자몰", category: "매입", archetype: "purchase",
      calcType: "rate_on_sale", salePrice: 13200, feeRate: 0.05, supplyPrice: null,
      vatIncluded: true, feeAdjustable: false, filenameKeywords: ["b2b"], active: true
    },
    {
      code: "kurly", name: "컬리", category: "위탁", archetype: "consignment",
      calcType: "rate_on_sale", salePrice: 22000, feeRate: 0.3, supplyPrice: null,
      priceLabel: "할인가", vatIncluded: true, feeAdjustable: true,
      filenameKeywords: ["컬리"], active: true
    },
    {
      code: "coupang", name: "쿠팡", category: "매입", archetype: "purchase",
      calcType: "rate_on_sale", salePrice: 22000, feeRate: 0.37, supplyPrice: 13860,
      priceLabel: "판매가", vatIncluded: true, feeAdjustable: false, bundle: true,
      filenameKeywords: ["쿠팡"], active: true
    },
    {
      code: "pharmasquare", name: "파마스퀘어", category: "대리점", archetype: "agency",
      calcType: "rate_on_sale", salePrice: 22000, feeRate: 0.45, supplyPrice: null,
      vatIncluded: true, feeAdjustable: false, filenameKeywords: ["파마스퀘어"], active: true
    },
    {
      code: "tarimarket", name: "태리마켓(행사)", category: "행사", archetype: "consignment",
      calcType: "rate_on_sale", salePrice: 15000, feeRate: 0.2, supplyPrice: null,
      vatIncluded: true, feeAdjustable: true, filenameKeywords: ["행사", "태리마켓"], active: true
    }
  ];
  channels.forEach((channel, index) => {
    channel.brandId = "doteon";
    channel.sortOrder = index + 1;
  });

  // Per-channel line templates that seed a monthly grid. 공구 expands per tier.
  const channelLineConfigs = [];
  let lineSeq = 0;
  for (const channel of channels) {
    if (channel.tiers) {
      for (const tier of channel.tiers) {
        channelLineConfigs.push({
          channelCode: channel.code, productId: "os",
          lineLabel: `DOTEON Outdoor Spray ${tier.tier}`,
          listPrice: 22000, salePrice: tier.salePrice, feeRate: channel.feeRate,
          supplyPrice: null, discountRate: tier.discountRate,
          eaPerUnit: tier.eaPerUnit, sortOrder: ++lineSeq
        });
      }
      continue;
    }
    for (const product of products) {
      channelLineConfigs.push({
        channelCode: channel.code, productId: product.id,
        lineLabel: product.id === "fc" ? "DOTEON Foot Cleaner" : "DOTEON Outdoor Spray",
        listPrice: 22000, salePrice: channel.salePrice, feeRate: channel.feeRate,
        supplyPrice: channel.supplyPrice, discountRate: null,
        eaPerUnit: 1, sortOrder: ++lineSeq
      });
    }
  }

  return {
    version: 1,
    createdAt,
    brands: [brand, pickyBrand],
    products: [...products, ...pickyProducts],
    channels: [...channels, ...pickyChannels],
    channelLineConfigs,
    defaultProfitSplit: [
      { partyName: "유씨엘주식회사", ratio: 0.4, sortOrder: 1 },
      { partyName: "우프컴퍼니(주)", ratio: 0.3, sortOrder: 2 },
      { partyName: "재계약중", ratio: 0.3, sortOrder: 3 }
    ],
    settlements: [],
    productAliases: [],
    // 채널별로 "이 열이 매출" 이라고 사람이 고쳐 준 매핑. 자동 추정이 틀린
    // 채널은 한 번 고치면 다음 달부터 그대로 적용된다.
    columnMaps: {},
    // 실비(운임/광고) 청구서. 정산과 분리해 따로 발행하고 입금을 확인한다.
    invoices: []
  };
}

function buildInitialDb() {
  const createdAt = now();
  const brandByName = new Map();
  const brands = [];

  for (const [sheetId, rawName] of sheetTabs) {
    if (rawName === "입금요청시트") continue;
    const isPriceSheet = /단가표|템플릿|양식|행사공급가|주미스2501/.test(rawName);
    const brand = {
      id: id("brand"),
      sheetId,
      name: rawName.replace(/^►|^\s*►/, "").trim(),
      rawSheetName: rawName,
      type: isPriceSheet ? "reference" : "brand",
      settlementType: "prepay_fee",
      commissionRate: 0,
      hasReceivable: false,
      receivableTotal: 0,
      consignmentDueDay: "",
      shippingPolicyType: "free",
      shippingFlatFee: 0,
      shippingThresholdAmount: 0,
      shippingThresholdFee: 0,
      shippingThresholdBase: "sales",
      shippingRule: "무료배송",
      promotionSummary: "",
      isActive: !isPriceSheet,
      starred: rawName.startsWith("★"),
      businessName: "",
      businessNumber: "",
      representativeName: "",
      bankName: "",
      bankAccount: "",
      accountHolder: "",
      depositorName: "",
      cutoffNote: "",
      cutoffType: "time",
      cutoffHour: "",
      requiredMemo: "",
      googleSheetUrl: "",
      shareToken: crypto.randomBytes(12).toString("hex"),
      ruleHistory: [],
      createdAt,
      updatedAt: createdAt
    };
    brand.ruleHistory = [buildBrandRule(brand, BRAND_RULE_EPOCH, "최초 등록 규칙")];
    brands.push(brand);
    brandByName.set(normalizeName(rawName), brand);
  }

  for (const row of importedRequests) {
    const key = normalizeName(row.sourceSheet || row.brandName);
    const brand = brandByName.get(key) || brandByName.get(normalizeName(row.brandName));
    if (!brand) continue;
    brand.businessName ||= row.businessName;
    brand.businessNumber ||= row.businessNumber;
    brand.depositorName ||= row.depositorName;
    brand.accountHolder ||= row.depositorName;
    brand.cutoffNote ||= row.cutoffNote;
    brand.cutoffType = inferCutoffType(brand.cutoffNote);
    brand.cutoffHour = inferCutoffHour(brand.cutoffNote);
    brand.settlementType = inferSettlementType(row);
    brand.requiredMemo ||= row.requiredMemo;
  }

  const requests = importedRequests.map((row) => {
    const brand =
      brandByName.get(normalizeName(row.sourceSheet)) ||
      brandByName.get(normalizeName(row.brandName));
    return {
      id: id("req"),
      brandId: brand?.id || "",
      brandName: row.displayBrandName || row.brandName,
      orderNo: row.orderNo,
      customerName: row.customerName,
      depositAmount: row.depositAmount,
      productSalesAmount: row.depositAmount,
      baseShippingFee: 0,
      extraShippingFee: 0,
      extraShippingNote: "",
      shippingFee: 0,
      promotionRuleId: "",
      promotionRuleName: "",
      appliedPromotionRules: [],
      commissionRate: brand?.commissionRate || 0,
      commissionAmount: 0,
      supplyAmount: 0,
      receivableDeduction: 0,
      settlementType: brand?.settlementType || inferSettlementType(row),
      expectedDepositDate: row.expectedDepositDate,
      cutoffNote: row.cutoffNote,
      sourceSheet: row.sourceSheet,
      sourceRow: row.sourceRow,
      requiredMemo: row.requiredMemo,
      businessName: row.businessName,
      businessNumber: row.businessNumber,
      depositorName: row.depositorName,
      status: (brand?.settlementType || inferSettlementType(row)) === "consignment" ? "consignment_unpaid" : "pending",
      paidAmount: "",
      paidAt: "",
      createdAt,
      updatedAt: createdAt
    };
  });

  let adminPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (!adminPassword) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("BOOTSTRAP_ADMIN_PASSWORD must be set when bootstrapping in production.");
    }
    adminPassword = crypto.randomBytes(12).toString("base64url");
    console.warn(`[bootstrap] Generated temporary admin password: ${adminPassword}`);
  }
  const admin = {
    id: id("admin"),
    name: process.env.BOOTSTRAP_ADMIN_NAME || "Owner",
    email: process.env.BOOTSTRAP_ADMIN_EMAIL || "owner@wooofpay.local",
    role: "owner",
    isActive: true,
    passwordHash: hashPassword(adminPassword),
    createdAt,
    updatedAt: createdAt
  };

  return {
    version: 1,
    createdAt,
    admins: [admin],
    brands,
    priceEntries: [],
    priceAliases: [],
    promotionRules: [],
    partners: [defaultIssuerPartner(createdAt)],
    materials: [],
    purchaseOrders: [],
    deliveryPlaces: [],
    transferAccounts: [],
    requests,
    auditLogs: [
      {
        id: id("audit"),
        actorId: admin.id,
        actorName: admin.name,
        action: "bootstrap",
        entityType: "system",
        entityId: "initial",
        summary: "Google Sheets 구조를 기준으로 초기 데이터 생성",
        before: null,
        after: {
          brandCount: brands.length,
          requestCount: requests.length,
          source: "2026_선매입 브랜드 관리대장"
        },
        at: createdAt
      }
    ],
    archiveHistory: [],
    paymentLogs: [],
    npb: buildNpbNamespace(),
    clobe: buildClobeNamespace()
  };
}

const MIGRATION_WRITE_ATTEMPTS = 5;

// v2 레코드 저장소(지급요청 등). app_state 덩어리와 따로 한 건씩 저장한다.
const erp = createErpStore({ pool: pgPool, dataDir: DATA_DIR });

// 월 마감(lib/closing.mjs). 마감한 달이면 오류를 보내고 false.
async function closingState() {
  return (await erp.get("settings", "closing")) || { id: "closing", lockedThrough: "", history: [] };
}
// 메신저 공유함(lib/notify.mjs). 알림을 쌓고, 자동 발송이 켜진 종류면 채널톡으로도 보낸다.
// 실패해도 원래 일(저장)은 막지 않는다.
async function messengerSettings() {
  return { ...notify.DEFAULT_MESSENGER, ...((await erp.get("settings", "messenger")) || {}) };
}
async function teamAlertSettings() {
  const cfg = { id: "teamAlerts", ...teamAlerts.DEFAULT_TEAM_ALERTS, ...((await erp.get("settings", "teamAlerts")) || {}) };
  if (!cfg.events || typeof cfg.events !== "object" || Array.isArray(cfg.events)) cfg.events = {};
  return cfg;
}
// 팀챗 알림: 슬랙 봇으로 보낸다(채널톡이 슬랙 채널을 팀챗 방으로 옮겨 줌). 실패해도 업무 흐름은 막지 않는다.
async function postTeam(cfg, notice, plan) {
  let token = "";
  try { token = cfg.botToken ? clobe.openSecret(cfg.botToken) : ""; } catch { token = ""; }
  return teamAlerts.postSlackBot({ token, channel: cfg.channel || "#notice", text: teamAlerts.slackTextFor(notice, plan) });
}
async function sendTeamAlert(kind, notice) {
  try {
    const cfg = await teamAlertSettings();
    const plan = teamAlerts.planAuto(cfg, kind);
    if (!plan) return null;
    return await postTeam(cfg, notice, plan);
  } catch (error) {
    console.error("team alert failed", kind, error.message);
    return { error: error.message };
  }
}
// 요청할 때 '팀챗 전송'을 체크했거나, 나중에 골라서 보낼 때.
async function sendTeamManual(event, notice) {
  const cfg = await teamAlertSettings();
  if (!cfg.enabled) throw new Error("팀챗 알림이 꺼져 있습니다(관리/설정 › 알림 설정).");
  if (!teamAlerts.eventConfig(cfg, event)) throw new Error("알 수 없는 알림 종류입니다.");
  return postTeam(cfg, notice, { event });
}
// 증빙 발행(거래명세서·발주서·청구서·계산서 등)은 공유함에 '안 보낸 것'으로 쌓는다 — 보낼 건은 골라서 복사.
async function pushEvidence(items, by = "", ref = {}) {
  try {
    const n = notify.noticeFor("evidence", { items });
    if (!n.items.length) return;
    await erp.put("notices", { id: id("ntc"), kind: "evidence", title: n.title, text: n.text, items: n.items, refType: ref.type || "", refId: ref.id || "", createdAt: now(), createdBy: by, shares: [] });
  } catch (error) { console.error("evidence notice failed", error.message); }
}
function tradeDocEvidence(db, po) {
  const cat = { purchase_order: "발주서", statement: "거래명세서", invoice: "청구서" }[po.docType];
  if (!cat) return null; // 견적서는 증빙이 아니다
  const partner = (db.partners || []).find((x) => x.id === po.partnerId);
  const first = (po.lineItems || [])[0];
  const what = first ? `${first.itemName || ""}${po.lineItems.length > 1 ? ` 외 ${po.lineItems.length - 1}건` : ""}` : "";
  return { cat, partner: partner?.name || "", amount: Number(po.total || 0), memo: [what, po.docNo].filter(Boolean).join(" · ") };
}
// 나중에 골라 팀챗으로 보낸 건: 그 건의 등록 알림을 공유함에서 '보냄'으로.
async function markNoticesShared(kinds, ids, by) {
  for (const n of await erp.list("notices")) {
    if (!kinds.includes(n.kind) || !ids.has(n.refId) || (n.shares || []).length) continue;
    await erp.put("notices", { ...n, shares: [{ at: now(), by, via: "팀챗" }] });
  }
}
function requestBatchNotice(list, source, by) {
  return teamAlerts.requestsNotice(list, by);
}
function paymentBatchNotice(list, by) {
  return teamAlerts.paymentsNotice(list, by);
}

// opts.teamSend: 요청할 때 '팀챗 전송'을 체크한 경우. 팀챗으로 나간 알림은 메신저 공유함의 '안 보낸 것'에 남기지 않는다.
async function pushNotice(kind, data = {}, ref = {}, opts = {}) {
  try {
    const n = notify.noticeFor(kind, data);
    const teamNotice = teamAlerts.teamNoticeFor(kind, data) || n;
    const team = opts.teamSend
      ? await sendTeamManual(teamAlerts.eventOf(kind), teamNotice).then(() => ({ ok: true }), (e) => { console.error("team send failed", e.message); return { error: e.message }; })
      : await sendTeamAlert(kind, teamNotice);
    const rec = { id: id("ntc"), kind, title: n.title, text: n.text, ...(n.items ? { items: n.items } : {}), refType: ref.type || "", refId: ref.id || "", createdAt: now(), shares: [] };
    if (team?.ok) rec.shares.push({ at: now(), by: "자동", via: "팀챗" });
    const cfg = await messengerSettings();
    if (cfg.mode !== "off" && (cfg.autoKinds || []).includes(kind)) {
      const r = await notify.sendToChannel(cfg, rec.text);
      rec.shares.push({ at: now(), by: "자동", via: r.ok ? `채널톡(${cfg.mode === "test" ? "시험" : "팀챗"})` : "채널톡 실패", error: r.ok ? "" : r.error });
    }
    await erp.put("notices", rec);
  } catch (error) {
    console.error("notice failed", error.message);
  }
}

// 그 달 마감 점검(화면과 마감 요청이 같은 계산을 쓴다).
async function computeClosingCheck(db, month) {
  const brandList = db.brands.filter((b) => (b.type || "brand") === "brand");
  const [records, pays, questions, moves, runs, products, settingsList, salesOrders] = await Promise.all([
    erp.list("monthlyBoard"), erp.list("payments"), erp.list("setupQuestions"),
    erp.list("stockMoves"), erp.list("stockRuns"), erp.list("stockProducts"), erp.list("stockSettings"), erp.list("salesOrders").catch(() => [])]);
  const lastDay = `${month}-31`;
  const overdueSales = salesOrders.filter((o) => o.dueDate && o.dueDate <= lastDay && sales.remaining(o) > 0 && !["cancelled", "on_hold"].includes(sales.deriveStage(o)))
    .map((o) => `${o.code || ""} ${o.partnerName || ""} ${Math.round(sales.remaining(o)).toLocaleString("ko-KR")}원`.trim());
  const boardRows = monthly.boardRows({ brands: brandList, requests: db.requests, records, ym: month });
  const stock = inventory.stockStatus({ materials: db.materials || [], moves, runs, products, settings: Object.fromEntries(settingsList.map((x) => [x.id, x])) });
  return closing.closingCheck({ month, requests: db.requests, requestMonth: monthly.requestMonth, payments: pays, boardRows, questions, stock, overdueSales });
}

// 카페24 무통장 입금전 ↔ 클로브 입금 자동 입금확인(lib/deposit-confirm.mjs).
// mode: off(안 함) / preview(맞춰 보기만, 화면에 후보) / auto(확실한 건은 카페24에 입금확인).
// 운영 직원은 통장 내역을 보지 않고, 결과 알림(주문번호·입금자·금액)만 메신저 공유함으로 받는다.
const DEPOSIT_CONFIRM_DEFAULT = { id: "depositConfirm", mode: "off", windowDays: 7, lookbackDays: 10, accountIds: [] };
async function depositConfirmSettings() {
  return { ...DEPOSIT_CONFIRM_DEFAULT, ...((await erp.get("settings", "depositConfirm")) || {}) };
}
let depositConfirmRunning = false;
async function runDepositConfirm({ apply = false, by = "자동" } = {}) {
  if (depositConfirmRunning) return { ok: false, error: "이미 확인 중입니다." };
  depositConfirmRunning = true;
  const cfg = await depositConfirmSettings();
  const lastRun = { at: now(), by, apply, sure: [], check: [], confirmed: [], errors: [] };
  try {
    const db = await readDb();
    if (!cafe24IsConnected(db)) throw new Error("카페24가 연결되지 않았습니다.");
    if (!clobeIsConnected(db)) throw new Error("클로브가 연결되지 않았습니다.");
    const today = kstToday();
    const startDate = new Date(Date.parse(`${today}T00:00:00+09:00`) - Number(cfg.lookbackDays || 10) * 86400000 + 9 * 3600000).toISOString().slice(0, 10);
    const rawOrders = await withCafe24Token(db, (token) => cafe24.fetchUnpaidCashOrders(token, { startDate, endDate: today, shopNos: cafe24ShopNos(db) }));
    const orders = depositConfirm.unpaidCashOrders(rawOrders);
    const txs = await clobeFetchTransactions(db, { startDate, endDate: today, direction: "IN" });
    const deposits = depositConfirm.incomingDeposits(txs, { accountIds: cfg.accountIds || [] });
    const done = await erp.list("depositConfirms");
    const result = depositConfirm.matchDeposits(orders, deposits, { usedTxIds: done.map((x) => x.txId), windowDays: Number(cfg.windowDays || 7) });
    lastRun.unpaidCount = orders.length;
    lastRun.sure = result.sure.map((m) => ({ ...m.order, tx: m.tx }));
    lastRun.check = result.check.map((c) => ({ ...c.order, reason: c.reason, txs: c.txs }));
    if (apply && result.sure.length) {
      const byShop = new Map();
      for (const m of result.sure) (byShop.get(m.order.shopNo) || byShop.set(m.order.shopNo, []).get(m.order.shopNo)).push(m);
      for (const [shopNo, list] of byShop) {
        try {
          const res = await withCafe24Token(db, (token) => cafe24.markOrdersPaid(token, shopNo, list.map((m) => m.order.orderId)));
          const okIds = new Set(res.filter((x) => String(x.status) === "paid").map((x) => String(x.order_id)));
          for (const m of list) {
            if (!okIds.has(m.order.orderId)) { lastRun.errors.push({ orderId: m.order.orderId, error: "카페24가 입금확인을 돌려주지 않음" }); continue; }
            const rec = { id: `dc:${m.order.orderId}`, orderId: m.order.orderId, shopNo, amount: m.order.amount, depositor: m.order.depositor,
              txId: m.tx.txId, txAt: m.tx.at, txName: m.tx.name, at: now(), by };
            await erp.put("depositConfirms", rec);
            lastRun.confirmed.push(rec);
          }
        } catch (error) {
          for (const m of list) lastRun.errors.push({ orderId: m.order.orderId, error: error.message });
        }
      }
      if (lastRun.confirmed.length) pushNotice("deposit_confirm", { items: lastRun.confirmed, by }, { type: "cafe24", id: lastRun.confirmed[0].orderId });
    }
    lastRun.ok = true;
  } catch (error) {
    lastRun.ok = false;
    lastRun.error = error.message;
  } finally {
    depositConfirmRunning = false;
  }
  await erp.put("settings", { ...(await depositConfirmSettings()), lastRun });
  return lastRun;
}
// ---- 출고 알림(브랜드 담당자에게 문자·메일) ----------------------------------
async function shipNotifySettings() {
  const cfg = { id: "shipNotify", senderNo: 0, templates: null, mailUser: "wooof.betters@gmail.com", mailPass: "", ...((await erp.get("settings", "shipNotify")) || {}) };
  // 메일 계정은 화면에서 넣은 값(암호화 저장)을 쓴다.
  let pass = "";
  try { pass = clobe.openSecret(cfg.mailPass); } catch { pass = ""; }
  mailer.setMailConfig({ user: cfg.mailUser, pass });
  return cfg;
}
// 한 브랜드의 요청 여러 건을 한 통으로 보내고, 결과를 각 요청에 적는다.
async function sendShipNotice(db, { brand, requests, channel, templateId, by }) {
  const cfg = await shipNotifySettings();
  const list = shipNotify.templatesOf(cfg)[channel];
  const brandTpl = channel === "sms" ? brand.shipSmsTemplateId : brand.shipMailTemplateId;
  const tpl = list.find((t) => t.id === templateId) || list.find((t) => t.id === brandTpl) || list[0];
  const vars = shipNotify.templateVars(brand, requests);
  const result = { ok: false, at: now(), by, templateId: tpl.id };
  try {
    if (channel === "sms") {
      const to = shipNotify.resolveShipPhone(brand, db.partners);
      if (!to.value) throw new Error("문자 받을 휴대폰 번호가 없습니다(브랜드 › 주문배송 담당 연락처).");
      if (!cfg.senderNo) throw new Error("발신번호가 정해지지 않았습니다(출고 알림 설정에서 고르세요).");
      const content = shipNotify.fillTemplate(tpl.text, vars);
      const type = shipNotify.smsBytes(content) > 90 ? "LMS" : "SMS";
      await withCafe24Token(db, (token) => cafe24.sendSms(token, { shopNo: 1, senderNo: cfg.senderNo, content, recipients: [to.value], type, title: type === "LMS" ? `[우프] ${brand.name}` : "" }));
      Object.assign(result, { ok: true, to: to.value, type, text: content });
    } else {
      const to = shipNotify.resolveShipEmail(brand, db.partners);
      if (!to.value) throw new Error("메일 받을 주소가 없습니다(브랜드 › 주문배송 담당 이메일).");
      const subject = shipNotify.fillTemplate(tpl.subject, vars);
      await mailer.sendMail({ to: to.value, subject, text: shipNotify.fillTemplate(tpl.body, vars) });
      Object.assign(result, { ok: true, to: to.value, subject });
    }
  } catch (error) {
    result.error = error.message;
  }
  return result;
}
function applyShipResult(request, channel, result) {
  const prev = request.shipNotify?.[channel] || {};
  const history = [...(prev.history || []), { at: result.at, ok: result.ok, by: result.by, to: result.to || "", error: result.error || "" }].slice(-5);
  request.shipNotify = { ...(request.shipNotify || {}), [channel]: { ...result, tries: (prev.tries || 0) + 1, history } };
}
// 브랜드별로 묶어서 보낸다. 문자는 1초에 1건이라 사이를 띄운다.
async function sendShipGroups(db, items, { by, templates = {} }) {
  const groups = new Map();
  for (const { request, brand, channel } of items) {
    const key = `${brand.id}:${channel}`;
    if (!groups.has(key)) groups.set(key, { brand, channel, requests: [] });
    groups.get(key).requests.push(request);
  }
  const out = [];
  let lastSms = 0;
  for (const g of groups.values()) {
    if (g.channel === "sms") { const wait = 1100 - (Date.now() - lastSms); if (wait > 0) await new Promise((r) => setTimeout(r, wait)); lastSms = Date.now(); }
    const result = await sendShipNotice(db, { ...g, templateId: templates[g.channel], by });
    out.push({ brandName: g.brand.name, channel: g.channel, requestIds: g.requests.map((r) => r.id), ...result });
  }
  return out;
}
// 결과를 최신 DB에 다시 적는다(보내는 동안 다른 사람이 저장했을 수 있다).
async function saveShipResults(results, actorName) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fresh = await readDb();
      for (const res of results) {
        for (const id of res.requestIds) {
          const r = fresh.requests.find((x) => x.id === id);
          if (r) applyShipResult(r, res.channel, res);
        }
        addAudit(fresh, { name: actorName, role: "system" }, "notify", "request", res.requestIds[0],
          `출고 ${res.channel === "sms" ? "문자" : "메일"} ${res.ok ? "발송" : "실패"}: ${res.brandName} ${res.requestIds.length}건${res.ok ? ` → ${res.to}` : ` (${res.error})`}`, null, null);
      }
      await writeDb(fresh);
      return;
    } catch (error) {
      if (attempt === 2) console.error("ship notify save failed", error.message);
    }
  }
}
let shipNotifyRunning = false;
async function shipNotifyTick() {
  if (shipNotifyRunning) return;
  shipNotifyRunning = true;
  try {
    const db = await readDb();
    const due = shipNotify.dueAutoNotices(db);
    if (!due.length) return;
    // 먼저 '보내는 중'으로 저장해 두어, 저장 충돌로 결과가 빠져도 두 번 나가지 않게 한다.
    for (const d of due) d.request.shipNotify = { ...(d.request.shipNotify || {}), [d.channel]: { ...(d.request.shipNotify?.[d.channel] || {}), pendingAt: now() } };
    await writeDb(db);
    const results = await sendShipGroups(db, due, { by: "자동" });
    await saveShipResults(results, "자동");
  } catch (error) {
    console.error("ship notify tick failed", error.message);
  } finally {
    shipNotifyRunning = false;
  }
}

async function depositConfirmTick() {
  try {
    const cfg = await depositConfirmSettings();
    if (cfg.mode === "auto") await runDepositConfirm({ apply: true, by: "자동" });
    else if (cfg.mode === "preview") await runDepositConfirm({ apply: false, by: "자동(미리보기)" });
  } catch (error) {
    console.error("deposit confirm tick failed", error.message);
  }
}

// 여러 건을 한꺼번에 바꾸는 API: 마감한 달의 입금요청은 빼고 처리한다.
async function lockedRequestFilter() {
  const c = await closingState();
  return (r) => closing.isLocked(c, monthly.requestMonth(r));
}
const lockedSkipMessage = (n) => `마감한 달의 입금요청 ${n}건은 바꾸지 않았습니다(대표가 정산 › 월 마감에서 풀어야 합니다).`;

async function guardOpenMonth(res, month) {
  const c = await closingState();
  if (!closing.isLocked(c, month)) return true;
  sendJson(res, 423, { error: closing.lockedMessage(month), locked: true });
  return false;
}

let ensureDbPromise = null;
async function ensureDb() {
  if (!ensureDbPromise) ensureDbPromise = doEnsureDb();
  return ensureDbPromise;
}
async function doEnsureDb() {
  if (pgPool) {
    await ensurePostgresDb();
    await erp.init();
    return;
  }
  await erp.init();
  await mkdir(DATA_DIR, { recursive: true });
  try {
    await stat(DB_PATH);
    const db = JSON.parse(await readFile(DB_PATH, "utf8"));
    const { db: migrated, changed } = migrateDb(db);
    if (changed) await writeJson(DB_PATH, migrated);
  } catch {
    await writeJson(DB_PATH, buildInitialDb());
  }
}

async function ensurePostgresDb() {
  await pgPool.query(`
    create table if not exists app_state (
      id text primary key,
      state jsonb not null,
      updated_at timestamptz not null default now()
    )
  `);

  // 배포는 롤링이라, 새 인스턴스가 마이그레이션을 쓰는 동안 구버전 인스턴스가
  // 아직 살아서 같은 행에 쓴다. 낙관적 잠금이 409 로 거절하는 건 정상 동작이고,
  // 여기서 그대로 던지면 새 인스턴스가 부팅 중에 죽어 배포 전체가 실패한다
  // (실제로 #23 배포가 이렇게 넘어갔다). 최신 상태를 다시 읽어 얹는다.
  for (let attempt = 0; attempt < MIGRATION_WRITE_ATTEMPTS; attempt += 1) {
    const current = await pgPool.query("select state from app_state where id = $1", [POSTGRES_STATE_ROW_ID]);
    let next;
    if (current.rowCount) {
      const { db: migrated, changed } = migrateDb(current.rows[0].state || {});
      if (!changed) return;
      next = migrated;
    } else {
      try {
        next = migrateDb(JSON.parse(await readFile(DB_PATH, "utf8"))).db;
      } catch {
        next = buildInitialDb();
      }
    }
    try {
      await writePostgresDb(next);
      return;
    } catch (error) {
      if (error.status !== 409) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  // 계속 밀렸다면 다른 인스턴스가 쉬지 않고 쓰고 있다는 뜻이다. 서비스를 세우는
  // 것보다는 뜨는 편이 낫다 — 빠진 키는 없는 값으로 읽히고, 다음 재기동 때 다시
  // 시도한다.
  console.error("[db] 스키마 마이그레이션 쓰기가 계속 충돌해 이번 기동에서는 건너뜁니다.");
}

function migrateDb(db) {
  let changed = false;
  const touch = (object, key, value) => {
    if (!(key in object)) {
      object[key] = value;
      changed = true;
    }
  };

  for (const brand of db.brands || []) {
    touch(brand, "settlementType", inferSettlementType(brand));
    if (!settlementTypes.has(brand.settlementType)) {
      brand.settlementType = "prepay_fee";
      changed = true;
    }
    touch(brand, "commissionRate", 0);
    touch(brand, "hasReceivable", false);
    touch(brand, "receivableTotal", 0);
    touch(brand, "consignmentDueDay", "");
    touch(brand, "shippingPolicyType", "free");
    touch(brand, "shippingFlatFee", 0);
    touch(brand, "shippingThresholdAmount", 0);
    touch(brand, "shippingThresholdFee", 0);
    touch(brand, "shippingThresholdBase", "sales");
    touch(brand, "settlementDateBasis", brand.settlementType === "consignment" ? "delivered" : "order");
    // 출고 후 입금 브랜드: 주문 시점엔 입금대기로 두고, 송장이 찍히면 입금요청으로
    // 올린다. 지금까지는 배송 메모에 글로만 적혀 있어 자동화가 읽을 수 없었다.
    touch(brand, "payAfterShipping", false);
    touch(brand, "shippingRule", "");
    // 규칙 이력이 없는 기존 브랜드는 현재 규칙을 최초 버전으로 이관한다.
    // 시작일을 EPOCH 로 두어 과거 정산이 지금과 동일하게 계산되도록 한다.
    if (!Array.isArray(brand.ruleHistory) || !brand.ruleHistory.length) {
      brand.ruleHistory = [buildBrandRule(brand, BRAND_RULE_EPOCH, "최초 등록 규칙 (자동 이관)")];
      changed = true;
    }
    if (!shippingPolicyTypes.has(brand.shippingPolicyType)) {
      brand.shippingPolicyType = "free";
      changed = true;
    }
    brand.shippingFlatFee = number(brand.shippingFlatFee);
    brand.shippingThresholdAmount = number(brand.shippingThresholdAmount);
    brand.shippingThresholdFee = number(brand.shippingThresholdFee);
    const normalizedShipping = normalizeShippingPolicy(brand, brand);
    if (brand.shippingRule !== normalizedShipping.shippingRule) {
      brand.shippingRule = normalizedShipping.shippingRule;
      changed = true;
    }
    touch(brand, "promotionSummary", "");
    touch(brand, "representativeName", "");
    touch(brand, "bankName", "");
    touch(brand, "bankAccount", "");
    touch(brand, "accountHolder", brand.depositorName || "");
    touch(brand, "cutoffType", inferCutoffType(brand.cutoffNote));
    touch(brand, "cutoffHour", inferCutoffHour(brand.cutoffNote));
  }

  for (const request of db.requests || []) {
    const brand = (db.brands || []).find((item) => item.id === request.brandId);
    const cleanOrderNo = normalizeOrderNo(request.orderNo);
    if (request.orderNo !== cleanOrderNo) {
      request.orderNo = cleanOrderNo;
      changed = true;
    }
    touch(request, "productSalesAmount", number(request.depositAmount));
    touch(request, "baseShippingFee", number(request.shippingFee));
    touch(request, "extraShippingFee", 0);
    touch(request, "extraShippingNote", "");
    touch(request, "shippingFee", 0);
    touch(request, "promotionRuleId", "");
    touch(request, "promotionRuleName", "");
    touch(request, "appliedPromotionRules", []);
    touch(request, "commissionRate", number(brand?.commissionRate));
    touch(request, "commissionAmount", 0);
    touch(request, "supplyAmount", 0);
    touch(request, "receivableDeduction", 0);
    touch(request, "settlementType", brand?.settlementType || "prepay_fee");
    touch(request, "lineItems", []);
    if (!requestStatuses.has(request.status)) {
      request.status = request.settlementType === "consignment" ? "consignment_unpaid" : "pending";
      changed = true;
    }
    if (request.settlementType === "consignment" && request.status === "pending") {
      request.status = "consignment_unpaid";
      changed = true;
    }
  }

  touch(db, "archiveHistory", []);
  touch(db, "paymentLogs", []);
  touch(db, "auditLogs", []);
  touch(db, "priceEntries", []);
  touch(db, "priceAliases", []);
  touch(db, "promotionRules", []);
  touch(db, "partners", []);
  touch(db, "materials", []);
  touch(db, "purchaseOrders", []);
  touch(db, "salesChannels", []);
  touch(db, "deliveryPlaces", []);
  // 자주 쓰는 입금계좌(하나은행 목록). 브랜드가 여기서 계좌를 골라 이체등록
  // 양식의 기본값으로 쓴다.
  touch(db, "transferAccounts", []);
  // 발주서만 있던 시절에 저장된 문서는 docType이 없다 -- 전부 발주서로 본다.
  for (const po of db.purchaseOrders || []) {
    touch(po, "docType", "purchase_order");
    touch(po, "dueDate", "");
  }
  // 코드(바코드)는 나중에 생긴 선택 항목이다.
  for (const material of db.materials || []) {
    touch(material, "itemCode", "");
  }
  // 자동 등록은 나중에 생긴 선택 항목 -- 꺼진 상태가 지금까지의 동작이다.
  for (const brand of db.brands || []) {
    touch(brand, "autoCreateRequests", false);
  }
  if (!(db.partners || []).some((p) => p.category === "issuer")) {
    db.partners = db.partners || [];
    db.partners.push(defaultIssuerPartner());
    changed = true;
  }
  for (const rule of db.promotionRules || []) {
    touch(rule, "scopeType", "all");
    touch(rule, "discountKind", "");
    touch(rule, "discountValueType", "");
    touch(rule, "discountValue", 0);
    touch(rule, "discountDetails", "");
    touch(rule, "targetItems", []);
  }

  // NPB namespace: seed whole on first run, else merge only missing top-level
  // keys (idempotent — never clobber existing db.npb data).
  if (!db.npb || typeof db.npb !== "object") {
    db.npb = buildNpbNamespace();
    changed = true;
  } else {
    const npbSeed = buildNpbNamespace();
    for (const key of Object.keys(npbSeed)) touch(db.npb, key, npbSeed[key]);
    // touch 는 최상위 키만 채운다. 브랜드·채널·상품은 이미 존재하는 배열이라
    // 새로 추가된 항목이 들어가지 못하므로 id 기준으로 병합한다. 이미 있는
    // 항목은 손대지 않는다 — 화면에서 고친 값을 덮어쓰면 안 된다.
    const mergeById = (listKey, idKey) => {
      const current = Array.isArray(db.npb[listKey]) ? db.npb[listKey] : [];
      const have = new Set(current.map((item) => String(item?.[idKey] ?? "")));
      const missing = (npbSeed[listKey] || []).filter(
        (item) => !have.has(String(item?.[idKey] ?? ""))
      );
      if (missing.length) {
        db.npb[listKey] = [...current, ...missing];
        changed = true;
      }
    };
    mergeById("brands", "id");
    mergeById("products", "id");
    mergeById("channels", "code");

    // 상품 인식 키워드를 시드 버전에 맞춘다. 실제 판매처 상품명에는 맛이 안
    // 적혀 있고("치킨"은 어디에도 없다), 할인 문구가 용량처럼 보이는 경우도
    // 있어("박스단위 5% 추가할인") 키워드를 몇 번 고쳐야 했다. 화면에 키워드
    // 편집 UI 는 없으므로 시드가 유일한 출처다.
    const seededProducts = new Map((npbSeed.products || []).map((p) => [p.id, p]));
    for (const product of db.npb.products || []) {
      const seeded = seededProducts.get(product.id);
      if (!seeded) continue;
      // 원가·공급가·안전재고는 키워드 버전과 무관하게 비어 있으면 채운다.
      for (const key of ["costPrice", "supplyPrice", "safetyStock"]) {
        if (product[key] === undefined && seeded[key] !== undefined) {
          product[key] = number(seeded[key]);
          changed = true;
        }
      }
      // 상품표(바코드·원가)가 갱신되면 카탈로그 버전으로 다시 씌운다. 위의
      // "비어 있으면 채운다" 로는 부족하다 — 값이 0 이나 빈 문자열로 이미 들어가
      // 있으면 채워진 것으로 보여 새 값이 영영 반영되지 않는다. 화면에서 고친
      // 원가를 매번 덮지 않도록 버전이 오를 때만 씌운다.
      if (seeded.catalogVersion && number(product.catalogVersion) < seeded.catalogVersion) {
        if (seeded.barcode) product.barcode = seeded.barcode;
        if (seeded.costPrice !== undefined) product.costPrice = number(seeded.costPrice);
        product.catalogVersion = seeded.catalogVersion;
        changed = true;
      }
      if (!Array.isArray(seeded.nameKeywords)) continue;
      if (!seeded.keywordsVersion) continue;
      if (number(product.keywordsVersion) < seeded.keywordsVersion) {
        product.keywordsVersion = seeded.keywordsVersion;
        product.nameKeywords = seeded.nameKeywords;
        product.excludeKeywords = seeded.excludeKeywords || [];
        if (seeded.piecesPerUnit) product.piecesPerUnit = seeded.piecesPerUnit;
        if (!product.barcode && seeded.barcode) product.barcode = seeded.barcode;
        changed = true;
      }
    }

    // 브랜드가 다른 채널에 붙은 정산 라인을 걷어낸다. 채널 매칭이 브랜드를
    // 가리지 않던 때 픽키 파일이 도톤 채널(smartstore/coupang)에 붙어 저장됐고,
    // 그 줄은 화면에 유령 채널로 남는다. 다시 올리면 제대로 들어간다.
    for (const settlement of db.npb.settlements || []) {
      const own = new Set(
        (db.npb.channels || [])
          .filter((c) => npbSameBrand(c.brandId, settlement.brand))
          .map((c) => String(c.code))
      );
      if (!own.size) continue;
      const kept = (settlement.lines || []).filter((line) => own.has(String(line.channel)));
      if (kept.length !== (settlement.lines || []).length) {
        settlement.lines = kept;
        for (const code of Object.keys(settlement.uploads || {})) {
          if (!own.has(code)) delete settlement.uploads[code];
        }
        changed = true;
      }
    }

    // 감춘 품목의 재고 줄을 걷어낸다. 화면은 이제 활성 품목만 그리므로 저장된
    // 줄만 남아 다음 저장 때 되살아난다. 값이 남아 있으면 손대지 않는다 —
    // 지울 수 있는 건 처음부터 0 이었던 껍데기뿐이다.
    const hiddenProducts = new Set(
      (db.npb.products || []).filter((p) => p.active === false).map((p) => p.id)
    );
    // periodMonth 를 채운다. 없으면 전월 이월도 광고비 월 필터도 동작하지 않는다.
    for (const settlement of db.npb.settlements || []) {
      touch(settlement, "promoRates", {});
      // "이달 내역 없음" 표시는 나중에 생겼다. 비어 있으면 아무 표시도 없는
      // 지금까지의 모습 그대로다.
      touch(settlement, "noSales", {});
      if (hiddenProducts.size && Array.isArray(settlement.inventory)) {
        const kept = settlement.inventory.filter((row) => {
          const key = String(row?.productKey || row?.productId || "");
          if (!hiddenProducts.has(key)) return true;
          return ["opening", "inbound", "outbound", "sold", "nonSale", "closing"]
            .some((field) => number(row?.[field]) !== 0);
        });
        if (kept.length !== settlement.inventory.length) {
          settlement.inventory = kept;
          changed = true;
        }
      }
      const want = npbPeriodMonth(settlement);
      if (want && settlement.periodMonth !== want) {
        settlement.periodMonth = want;
        changed = true;
      }
    }

    // 첫 시드에서 맛만으로 갈랐던 상품(pb_chicken/pb_vegan)은 45g·180g 구분이
    // 없어 SKU 목록과 맞지 않는다. 쓰인 적이 없으면 감춘다 — 지우지는 않는다.
    const referenced = new Set(
      (db.npb.settlements || []).flatMap((s) => (s.lines || []).map((l) => l.productKey))
    );
    for (const product of db.npb.products || []) {
      if (!["pb_chicken", "pb_vegan"].includes(product.id)) continue;
      if (referenced.has(product.id) || product.active === false) continue;
      product.active = false;
      product.retiredNote = "45g/180g 구분 SKU로 대체됨";
      changed = true;
    }

    // 픽키파크 스토어는 별도 채널로 뒀다가 같은 채널로 정리했다. 이미 만들어진
    // 채널과 거기 붙은 줄·업로드 기록을 smartstore 로 옮긴 뒤 채널을 지운다.
    const mergedChannels = { picky_smartstore_park: "picky_smartstore" };
    for (const [from, to] of Object.entries(mergedChannels)) {
      if (!(db.npb.channels || []).some((c) => c.code === from)) continue;
      for (const settlement of db.npb.settlements || []) {
        for (const line of settlement.lines || []) {
          if (line.channel === from) { line.channel = to; changed = true; }
        }
        const upload = settlement.uploads?.[from];
        if (upload) {
          if (!settlement.uploads[to]) settlement.uploads[to] = { ...upload, channel: to };
          delete settlement.uploads[from];
          changed = true;
        }
      }
      db.npb.channels = (db.npb.channels || []).filter((c) => c.code !== from);
      changed = true;
    }

    // 정산서에 그대로 찍히는 채널 이름을 6월 정산서 표기로 맞춘다. 예전 시드
    // 기본값 그대로일 때만 바꾼다 — 화면에서 직접 고친 이름은 건드리지 않는다.
    const renames = {
      picky_b2c: ["wooof-B2C", "wooof-cafe24"],
      picky_coupang: ["쿠팡", "coupang"],
      picky_smartstore: ["스마트스토어", "smartstore"],
      picky_kurly: ["마켓컬리", "kurly"],
      picky_sparkpet: ["스파크펫", "sparkpet"],
      picky_popup: ["팝업/외부행사", "팝업"]
    };
    for (const channel of db.npb.channels || []) {
      const rename = renames[channel.code];
      if (rename && channel.name === rename[0]) {
        channel.name = rename[1];
        changed = true;
      }
    }

    // 채널에 뒤늦게 붙은 설정(금액 기준·집계기준·배송비 포함 여부)을 시드에서
    // 채운다. 이미 값이 있으면 손대지 않는다 — 화면에서 고친 것이 우선이다.
    const seededChannels = new Map((npbSeed.channels || []).map((c) => [c.code, c]));
    for (const channel of db.npb.channels || []) {
      const seeded = seededChannels.get(channel.code);
      if (!seeded) continue;
      for (const key of ["saleBasis", "feeBasis", "includeShipping", "manualEntry",
        "dateBasis", "shippingNote", "note", "columnMap", "excludeKeywords",
        "productIds", "entryMode", "promoSplit"]) {
        if (channel[key] === undefined && seeded[key] !== undefined) {
          channel[key] = seeded[key];
          changed = true;
        }
      }
      // 파일명 키워드는 덮지 않고 더한다. 시드에 새로 붙은 키워드(철수마켓 등)가
      // 기존 채널에 들어가지 못해 그 파일만 매번 손으로 채널을 골라야 했다.
      const have = new Set((channel.filenameKeywords || []).map((k) => String(k).toLowerCase()));
      const add = (seeded.filenameKeywords || []).filter((k) => !have.has(String(k).toLowerCase()));
      if (add.length) {
        channel.filenameKeywords = [...(channel.filenameKeywords || []), ...add];
        changed = true;
      }
    }

    // 출고 실비를 유형 목록으로 옮긴다. 기존 브랜드는 소형/대형 단가를 그대로
    // 옮겨 담아 금액이 바뀌지 않는다.
    for (const npbBrand of db.npb.brands || []) {
      const cfg = npbBrand.costConfig || (npbBrand.costConfig = {});
      if (!Array.isArray(cfg.shipTypes) || !cfg.shipTypes.length) {
        cfg.shipTypes = [
          { key: "small", label: "소형 출고", freight: number(cfg.smallShip), handling: number(cfg.pickPack) },
          { key: "large", label: "대형 출고", freight: number(cfg.largeShip), handling: number(cfg.pickPack) }
        ];
        changed = true;
      }
      // 도톤 퀵/용달 수기 줄(2026-12-09). 이미 만든 DB 에는 시드가 닿지 않아 한 번만 붙인다.
      if (npbBrand.id === "doteon" && !cfg.quickAdded) {
        if (!cfg.shipTypes.some((t) => t.key === NPB_DOTEON_QUICK.key)) cfg.shipTypes.push({ ...NPB_DOTEON_QUICK });
        cfg.quickAdded = true;
        changed = true;
      }
      if (cfg.billSeparately === undefined) {
        cfg.billSeparately = false;
        changed = true;
      }
      // 시드에 뒤늦게 붙은 필드는 브랜드가 이미 존재하면 병합에서 빠진다.
      // 값이 비어 있을 때만 채운다 — 화면에서 고친 값을 덮어쓰지 않는다.
      const seeded = (npbSeed.brands || []).find((b) => b.id === npbBrand.id);
      if (seeded) {
        for (const key of ["businessName", "productLine", "settlementLayout", "profitSplitEnabled"]) {
          if (npbBrand[key] === undefined && seeded[key] !== undefined) {
            npbBrand[key] = seeded[key];
            changed = true;
          }
        }
        if (!cfg.adCostSheetUrl && seeded.costConfig?.adCostSheetUrl) {
          cfg.adCostSheetUrl = seeded.costConfig.adCostSheetUrl;
          changed = true;
        }
        // 정산월별 실비 기준(periods)은 없을 때만 채운다. 버전을 올려 양식 값을
        // 통째로 다시 씌우면 화면에서 고친 단가표까지 덮여 지난달 청구서가 바뀐다.
        if (!Array.isArray(cfg.periods) && Array.isArray(seeded.costConfig?.periods)) {
          cfg.periods = seeded.costConfig.periods;
          changed = true;
        }
        if (!Array.isArray(cfg.threePlTable) || !cfg.threePlTable.length) {
          if (seeded.costConfig?.threePlTable) {
            cfg.threePlTable = seeded.costConfig.threePlTable;
            changed = true;
          }
        }
        // 청구서 양식에 실리는 값(단가표·집계기준·주석). "비어 있으면 채운다"
        // 로는 이미 옛 표를 들고 있는 DB 에 새 항목이 닿지 않으므로 버전으로
        // 가른다. 화면에서 고친 값은 버전이 오를 때만 다시 씌워진다.
        const wantVersion = number(seeded.costConfig?.invoiceFormatVersion);
        if (wantVersion && number(cfg.invoiceFormatVersion) < wantVersion) {
          for (const key of ["basisLabel", "threePlTable", "invoiceFootnotes", "invoiceNotes",
            "invoiceTitle", "issuerName", "paymentTerms", "adSheetTabs"]) {
            if (seeded.costConfig?.[key] !== undefined) cfg[key] = seeded.costConfig[key];
          }
          cfg.invoiceFormatVersion = wantVersion;
          changed = true;
        }
      }
    }
  }

  // Clobe (클로브ai) connection state. Tokens live here rather than in env
  // because they are issued per-user at runtime and rotate on refresh.
  if (!db.clobe || typeof db.clobe !== "object") {
    db.clobe = buildClobeNamespace();
    changed = true;
  } else {
    const clobeSeed = buildClobeNamespace();
    for (const key of Object.keys(clobeSeed)) touch(db.clobe, key, clobeSeed[key]);
  }

  // Cafe24 Admin API connection state, same shape and lifecycle as db.clobe.
  if (!db.cafe24 || typeof db.cafe24 !== "object") {
    db.cafe24 = buildCafe24Namespace();
    changed = true;
  } else {
    const cafe24Seed = buildCafe24Namespace();
    for (const key of Object.keys(cafe24Seed)) touch(db.cafe24, key, cafe24Seed[key]);
  }
  // v2 지급요청 권한. 이미 권한을 저장한 관리자는 새 메뉴가 비어 있으므로,
  // 입금요청 권한에 맞춰 한 번 채운다(요청자 → 요청, 입금완료 처리자 → 확인·처리).
  for (const admin of db.admins || []) {
    const perms = admin.permissions;
    if (!perms || typeof perms !== "object" || Array.isArray(perms.payments)) continue;
    const req = Array.isArray(perms.requests) ? perms.requests : [];
    const grant = [];
    if (req.includes("view")) grant.push("view", "create", "edit");
    if (req.includes("pay")) grant.push("confirm", "pay");
    perms.payments = grant;
    changed = true;
  }
  // v2 판매 메뉴: 거래관리를 쓰던 사람은 주문·명세서까지, 입금완료 처리 권한자는
  // 계산서 발행·입금 확인까지.
  for (const admin of db.admins || []) {
    const perms = admin.permissions;
    if (!perms || typeof perms !== "object" || Array.isArray(perms.sales)) continue;
    const grant = [];
    if (Array.isArray(perms.procurement) && perms.procurement.includes("view")) grant.push("view", "create", "edit");
    if (Array.isArray(perms.requests) && perms.requests.includes("pay")) grant.push("invoice", "receive");
    perms.sales = [...new Set(grant)];
    changed = true;
  }
  // v2 생산·재고: 거래관리를 쓰던 사람에게 같은 범위로 연다.
  for (const admin of db.admins || []) {
    const perms = admin.permissions;
    if (!perms || typeof perms !== "object" || Array.isArray(perms.stock)) continue;
    const proc = Array.isArray(perms.procurement) ? perms.procurement : [];
    perms.stock = proc.includes("view") ? (proc.includes("edit") ? ["view", "edit"] : ["view"]) : [];
    changed = true;
  }
  // v2 자금 메뉴: 입금완료 처리 권한자(경영지원)에게 열어 둔다.
  for (const admin of db.admins || []) {
    const perms = admin.permissions;
    if (!perms || typeof perms !== "object" || Array.isArray(perms.cash)) continue;
    perms.cash = Array.isArray(perms.requests) && perms.requests.includes("pay") ? ["view", "edit"] : [];
    changed = true;
  }

  for (const item of db.materials || []) if (classifyLegacyItem(item, db.partners || [])) changed = true;
  for (const partner of db.partners || []) {
    if (normalizePartnerRoles(partner)) changed = true;
    const biz = formatBizNo(partner.businessNumber);
    if (biz !== (partner.businessNumber || "")) { partner.businessNumber = biz; changed = true; }
  }
  // 우프코드 일괄 부여(처음 한 번). 이후에는 저장할 때마다 새 항목에 붙는다.
  if (assignCodes(db) > 0) changed = true;
  return { db, changed };
}

function buildCafe24Namespace() {
  return {
    accessToken: "",
    refreshToken: "",
    expiresAt: "",
    refreshTokenExpiresAt: "",
    mallId: "",
    connectedBy: "",
    connectedAt: "",
    lastSyncAt: "",
    // 주문을 가져올 멀티쇼핑몰 번호. 1번은 본점이라 항상 들어간다.
    shopNos: [1, 3]
  };
}

// 저장된 쇼핑몰 번호. 비어 있으면 1번만 본다(카페24 기본 동작과 같다).
function cafe24ShopNos(db) {
  const saved = db.cafe24?.shopNos;
  const nums = (Array.isArray(saved) ? saved : [])
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n > 0);
  return nums.length ? [...new Set(nums)].sort((a, b) => a - b) : [1];
}

function buildClobeNamespace() {
  return {
    clientId: "",
    redirectUri: "",
    accessToken: "",
    refreshToken: "",
    expiresAt: "",
    companyId: "",
    companyName: "",
    accountIds: [],
    windowDays: 7,
    connectedBy: "",
    connectedAt: "",
    lastSyncAt: "",
    // 갱신이 거부된 시각. 클로브는 카페24와 달리 갱신 토큰 만료 시각을 알려주지
    // 않아서 미리 알 방법이 없다 — 거부당한 사실을 남겨 두는 것이 최선이다.
    reauthRequiredAt: ""
  };
}

let cachedDb = null;
// In-flight read shared by every caller. A page load fires ten API calls at
// once; without this they each see an empty cache and each fetch and parse the
// whole state blob — on a 0.5 vCPU instance those parses serialise and even a
// 340-byte response waits behind them.
let cachedDbPromise = null;
let cachedDbAt = 0;

// The whole state is one JSON document, so every write replaces it entirely.
// A cache that never expires therefore lets a stale instance overwrite newer
// data — that actually happened: a local server holding a pre-migration
// snapshot wiped a brand that another instance had just added. The TTL keeps
// the read savings while bounding how stale a snapshot can get, and the
// revision check below makes an overwrite impossible rather than merely rare.
const DB_CACHE_TTL_MS = 3000;

async function readDb() {
  await ensureDb();
  if (pgPool) {
    if (cachedDb && Date.now() - cachedDbAt < DB_CACHE_TTL_MS) return cachedDb;
    if (!cachedDbPromise) {
      cachedDbPromise = readPostgresDb()
        .then((db) => {
          cachedDb = db;
          cachedDbAt = Date.now();
          return db;
        })
        .finally(() => {
          cachedDbPromise = null;
        });
    }
    return cachedDbPromise;
  }
  return JSON.parse(await readFile(DB_PATH, "utf8"));
}

// ---------------------------------------------------------------------------
// 우프코드 (v2 통합 고유코드). 브랜드·거래처·원부자재·납품지·관리자·단가표
// 품목·입금계좌에 사람이 읽는 코드를 붙인다. 이름이 겹치거나 바뀌어도 연결은
// 코드로 한다. 한 번 붙은 코드는 바뀌지 않고, 지운 코드도 다시 쓰지 않는다
// (db.codeSeq 가 지금까지 쓴 가장 큰 번호를 기억한다).
// 명세서·발주서는 이미 문서번호(docNo)가 있어 그것을 코드로 쓴다.
// ---------------------------------------------------------------------------
// --- v2 자금 도우미 ---
// 자금보고를 내는 사업자. 클로브에 둘이 따로 있다.
// 'betters' = 개인사업자 Betters(교영). 브랜드 Betters(PB) 매출은 우프컴퍼니 것이다 — 섞지 말 것(사업구조 지침 2026-11-15).
const CASH_COMPANIES = [
  { key: "wooof", name: "우프컴퍼니", match: "우프" },
  { key: "betters", name: "Betters(개인사업자)", match: "베럴즈" }
];
let clobeContextCache = { at: 0, companies: [] };

// 우프는 연결할 때 고정한 companyId, 그 밖의 회사는 클로브 계정의 회사 목록에서
// 이름으로 찾는다(1시간 캐시).
async function clobeCompanyIdFor(db, company) {
  if (!db.clobe?.connectedAt && !db.clobe?.refreshToken) return "";
  if (company.key === "wooof") return db.clobe.companyId || "";
  if (Date.now() - clobeContextCache.at > 3600 * 1000) {
    const ctx = await clobeCall(db, "get_my_context", {});
    clobeContextCache = { at: Date.now(), companies: ctx.companies || [] };
  }
  return clobeContextCache.companies.find((c) => String(c.companyName || "").includes(company.match))?.companyId || "";
}

// --- v2 지급요청 도우미 ---
const PAYMENT_SETTING_DEFAULTS = {
  approvalThreshold: payments.DEFAULT_APPROVAL_THRESHOLD,
  withdrawAccounts: payments.DEFAULT_WITHDRAW_ACCOUNTS
};

// 공급사(브랜드) 수정 — 화면 저장(PUT)과 엑셀 일괄 수정이 같은 검사·계약 규칙 이력 처리를 거친다.
// body 에 있는 칸만 바꾼다. 검사에서 막히면 brand 를 건드리기 전에 400 을 던진다.
function applyBrandEdit(db, actor, brand, body, summary = "") {
  const before = { ...brand };
  // 카페24 연결 검사는 brand 를 고치기 전에 한다 — 검사에서 막혔는데 반쯤 고친 값이 캐시에 남으면
  // 다른 요청의 저장 때 같이 기록된다. 코드는 바뀔 때만 검사한다(예전 이름 연결 공급사도 다른 칸은 저장되게).
  const nextCode = "cafe24Supplier" in body && String(body.cafe24Supplier || "").trim().toUpperCase() !== String(before.cafe24Supplier || "").toUpperCase()
    ? cleanSupplierCode(body.cafe24Supplier) : String(before.cafe24Supplier || "");
  const nextShop = "cafe24ShopNo" in body ? cleanShopNo(body.cafe24ShopNo) : (before.cafe24ShopNo || null);
  const nextActive = "isActive" in body ? !(body.isActive === false || body.isActive === "false") : before.isActive !== false;
  const nextType = "type" in body ? body.type : before.type;
  // 관리명은 겹치면 안 된다(단가표 전체 엑셀이 '브랜드명' 칸으로 공급사를 찾는다).
  const nextName = "name" in body ? String(body.name || "").trim() : before.name;
  if (nextName !== before.name && db.brands.some((b) => b.id !== brand.id && String(b.name || "").trim() === nextName)) {
    throw Object.assign(new Error(`관리명 '${nextName}'은 이미 다른 공급사가 쓰고 있습니다.`), { status: 400 });
  }
  if (nextCode !== String(before.cafe24Supplier || "") || nextShop !== (before.cafe24ShopNo || null) || nextActive !== (before.isActive !== false) || nextType !== before.type) {
    assertNoCodeClash(db, { id: brand.id, cafe24Supplier: nextCode, cafe24ShopNo: nextShop, isActive: nextActive, type: nextType });
  }
  for (const key of [
    "name",
    "type",
    "settlementType",
    "commissionRate",
    "hasReceivable",
    "receivableTotal",
    "consignmentDueDay",
    "shippingPolicyType",
    "shippingFlatFee",
    "shippingThresholdAmount",
    "shippingThresholdFee",
    "shippingThresholdBase",
    "settlementDateBasis",
    "payAfterShipping",
    "isActive",
    "starred",
    "businessName",
    "businessNumber",
    "representativeName",
    "bankName",
    "bankAccount",
    "accountHolder",
    "depositorName",
    "cutoffNote",
    "cutoffType",
    "cutoffHour",
    "requiredMemo",
    "googleSheetUrl",
    "cafe24Supplier",
    "bankLabel",
    "transferAccountId",
    "withdrawMemo",
    "partnerCode",
    "businessUnit",
    "priceBasis",
    "claimKind",
    "claimNote",
    "shipContactPhone",
    "shipContactEmail",
    "shipSmsMode",
    "shipMailMode",
    "shipSmsTemplateId",
    "shipMailTemplateId"
  ]) {
    if (key in body) brand[key] = body[key];
  }
  // 증빙유형(2026-12-04): 정발행·역발행(세금계산서)·지출증빙·기타, 고르지 않으면 빈칸.
  if ("evidenceType" in body) brand.evidenceType = EVIDENCE_TYPES[body.evidenceType] ? body.evidenceType : "";
  // 출고 알림: 모드 검사, '자동'을 켠 시각을 남겨 그 뒤 입금완료 건만 자동으로 보낸다.
  for (const [modeKey, sinceKey] of [["shipSmsMode", "shipSmsAutoSince"], ["shipMailMode", "shipMailAutoSince"]]) {
    if (!(modeKey in body)) continue;
    if (!shipNotify.SHIP_MODES[brand[modeKey]]) brand[modeKey] = "off";
    if (brand[modeKey] === "auto" && before[modeKey] !== "auto") brand[sinceKey] = now();
    if (brand[modeKey] !== "auto") brand[sinceKey] = "";
  }
  // 택배 발주양식 설정(보내는 분 고정값)
  if ("shipFormEnabled" in body) {
    brand.shipForm = {
      enabled: body.shipFormEnabled === true || body.shipFormEnabled === "true" || body.shipFormEnabled === "on",
      senderName: String(body.shipFormSenderName || "").trim().slice(0, 60),
      senderPhone: String(body.shipFormSenderPhone || "").trim().slice(0, 30),
      senderAddress: String(body.shipFormSenderAddress || "").trim().slice(0, 200),
      fileLabel: String(body.shipFormFileLabel || `${brand.name} 발주서`).trim().slice(0, 60)
    };
  }
  for (const k of ["shipFormEnabled", "shipFormSenderName", "shipFormSenderPhone", "shipFormSenderAddress", "shipFormFileLabel"]) delete brand[k];
  if ("shipContactPhone" in body) brand.shipContactPhone = String(body.shipContactPhone || "").replace(/[^\d-]/g, "").slice(0, 20);
  if ("shipContactEmail" in body) brand.shipContactEmail = String(body.shipContactEmail || "").trim().slice(0, 120);
  // 채권 종류: rehab(회생채권 — 계획표 채권자), separate(회생채권 아님·별도 변제), cash-only(계획표 현금변제만, 차감 없음), none(채권자 아님)
  if ("claimKind" in body && !["", "rehab", "separate", "cash-only", "none"].includes(brand.claimKind)) brand.claimKind = "";
  if ("claimNote" in body) brand.claimNote = String(body.claimNote || "").slice(0, 300);
  if ("withdrawMemo" in body) brand.withdrawMemo = String(body.withdrawMemo || "").trim();
  if ("businessUnit" in body && !BUSINESS_UNITS[brand.businessUnit]) brand.businessUnit = "";
  applyTransferAccount(db, brand);
  if ("autoCreateRequests" in body) {
    brand.autoCreateRequests = body.autoCreateRequests === true || body.autoCreateRequests === "true";
  }
  if (brand.priceBasis !== "catalog") brand.priceBasis = "cafe24";
  // 카페24 공급사 연결은 코드(S…)로만 한다(위에서 검사한 값) — docs/supplier-model.md
  brand.cafe24Supplier = nextCode;
  brand.cafe24ShopNo = nextShop;
  if ("operatedBrands" in body) brand.operatedBrands = cleanOperatedBrands(body.operatedBrands);
  brand.commissionRate = number(brand.commissionRate);
  brand.receivableTotal = number(brand.receivableTotal);
  brand.hasReceivable = brand.hasReceivable === true || brand.hasReceivable === "true";
  if (!settlementTypes.has(brand.settlementType)) brand.settlementType = "prepay_fee";
  if (!settlementDateBases.has(brand.settlementDateBasis)) {
    brand.settlementDateBasis = brandSettlementDateBasis(brand);
  }
  brand.payAfterShipping = brand.payAfterShipping === true || brand.payAfterShipping === "true";
  Object.assign(brand, normalizeShippingPolicy(brand, before));

  // 계약 규칙 변경: ruleValidFrom 이 오면 덮어쓰지 않고 그 날짜의 버전을
  // 새로 쌓는다. 같은 날짜가 이미 있으면 그 버전을 고쳐 쓴다(오타 정정).
  // 그러고 나서 최상위 필드를 "오늘 유효한 버전"으로 되돌린다 — 미래로
  // 예약한 변경이 지금 만드는 입금요청에 당겨 적용되면 안 되기 때문.
  const ruleValidFrom = dateOnly(body.ruleValidFrom);
  if (ruleValidFrom) {
    if (!Array.isArray(brand.ruleHistory)) brand.ruleHistory = [];
    const existing = brand.ruleHistory.find((item) => item.validFrom === ruleValidFrom);
    if (existing) {
      Object.assign(existing, pickBrandRuleFields(brand), { note: String(body.ruleNote ?? existing.note ?? "") });
    } else {
      brand.ruleHistory.push(buildBrandRule(brand, ruleValidFrom, body.ruleNote || ""));
    }
    brand.ruleHistory.sort((a, b) => String(a.validFrom).localeCompare(String(b.validFrom)));
    syncBrandCurrentRules(brand);
  } else if (Array.isArray(brand.ruleHistory) && brand.ruleHistory.length) {
    // 시작일 없이 규칙을 고치면 "지금 유효한 버전"을 그 자리에서 수정한 것으로 본다.
    const current = brandRuleAt(brand, now());
    if (current) Object.assign(current, pickBrandRuleFields(brand));
  }

  brand.updatedAt = now();
  addAudit(db, actor, "update", "brand", brand.id, summary || `${brand.name} 브랜드 수정`, before, brand);
  return before;
}

// 대조에서 기본으로 빼는 내부용 카페24 공급사(우프배송사입·개인결제창·우프테스트계정). 화면에서 바꿀 수 있다.
const DEFAULT_IGNORED_SUPPLIERS = ["S00000PP", "S0000CBC", "S0000CAF"];

async function cafe24SupplierView(db) {
  const snap = await erp.get("cafe24Suppliers", "latest");
  if (!snap) return { snapshot: null, suppliers: [], compare: null, ignored: DEFAULT_IGNORED_SUPPLIERS };
  const ignored = new Set(snap.ignored || []);
  const today = kstToday();
  const brands = db.brands.map((b) => ({ ...effectiveBrand(b, today), id: b.id }));
  // 대조에서 뺀(내부용) 공급사는 '연결 필요'에서만 뺀다 — 목록 전체에서 빼면 거기 연결된 공급사가 '목록에 없음'으로 뜬다.
  const compare = cafe24Suppliers.compareSuppliers(snap.suppliers, brands);
  compare.links = compare.links.filter((l) => !ignored.has(l.supplier.code));
  // 한 코드에 정산 단위가 둘 이상인데 쇼핑몰 번호로 나뉘지 않은 곳(자동 수집 때 한쪽으로만 묶임)
  const units = new Map();
  for (const b of brands.filter((x) => x.isActive !== false && x.type !== "reference" && x.cafe24Supplier)) {
    const k = String(b.cafe24Supplier).toUpperCase();
    if (!units.has(k)) units.set(k, []);
    units.get(k).push(b);
  }
  compare.shared = [...units.entries()].filter(([, list]) => list.length > 1)
    .map(([code, list]) => ({ code, units: list.map((b) => ({ brandId: b.id, name: b.name, shopNo: b.cafe24ShopNo || null })), split: new Set(list.map((b) => b.cafe24ShopNo || 0)).size === list.length }));
  return {
    snapshot: { at: snap.at, by: snap.by, fileName: snap.fileName, count: snap.suppliers.length, managed: snap.suppliers.filter(cafe24Suppliers.isManaged).length },
    suppliers: snap.suppliers,
    ignored: [...ignored],
    compare,
    cycleLabels: cafe24Suppliers.CYCLE_LABEL
  };
}

// 카페24 공급사로 ERP 공급사 초안 만들기. 계좌·사업자·배송비는 비워 둔다(카페24 목록의 값은 오래된 것이 많음).
function draftBrandFromSupplier(s) {
  const settlementType = s.cycle === "monthly_delivered" ? "consignment" : s.paymentKind === "buy" ? "prepay_supply" : "prepay_fee";
  return {
    id: id("brand"), sheetId: "", name: s.name, rawSheetName: s.name, type: "brand", settlementType,
    commissionRate: s.paymentKind === "fee" ? s.commissionRate : 0, hasReceivable: false, receivableTotal: 0, consignmentDueDay: "",
    isActive: true, starred: false, businessName: s.bizName || "", businessNumber: "", representativeName: "",
    bankName: "", bankAccount: "", accountHolder: "", depositorName: "", cutoffNote: "", cutoffType: "", cutoffHour: "", requiredMemo: "",
    googleSheetUrl: "", cafe24Supplier: s.code, cafe24ShopNo: null, operatedBrands: [], autoCreateRequests: false, bankLabel: "",
    payAfterShipping: s.cycle === "daily_shipped", settlementDateBasis: s.cycle === "monthly_delivered" ? "delivered" : "order",
    shippingPolicyType: "none", shippingFlatFee: 0, shippingThresholdAmount: 0, shippingThresholdFee: 0, shippingThresholdBase: "sales", shippingRule: "",
    priceBasis: "cafe24", promotionSummary: "", ruleHistory: [], shareToken: crypto.randomBytes(12).toString("hex"),
    note: "카페24 공급사 목록으로 만든 초안 — 계좌·사업자·배송비·수수료 확인 필요", createdAt: now(), updatedAt: now()
  };
}

// 카페24 공급사코드: S + 영숫자 6~9자리. 이름을 넣으면 거절한다(연결은 코드로만).
function cleanSupplierCode(value) {
  const text = String(value || "").trim().toUpperCase();
  if (!text) return "";
  if (!/^S[0-9A-Z]{6,9}$/.test(text)) throw Object.assign(new Error(`카페24 공급사코드는 S로 시작하는 코드로 적어 주세요(예: S00000TM). 받은 값: ${String(value).slice(0, 30)}`), { status: 400 });
  return text;
}

// 거래중 공급사끼리 같은 공급사코드 + 같은 쇼핑몰 번호를 쓰면 자동 입금요청·월 정산이 한쪽으로 섞인다 — 막는다.
function assertNoCodeClash(db, unit) {
  const code = String(unit.cafe24Supplier || "").toUpperCase();
  if (!code || unit.isActive === false || unit.type === "reference") return;
  const clash = db.brands.find((b) => b.id !== unit.id && b.isActive !== false && b.type !== "reference"
    && String(b.cafe24Supplier || "").toUpperCase() === code && (b.cafe24ShopNo || null) === (unit.cafe24ShopNo || null));
  if (clash) throw Object.assign(new Error(`카페24 공급사코드 ${code}는 이미 거래중인 '${clash.name}'에 연결돼 있습니다. B2B몰처럼 따로 정산하면 한쪽에 쇼핑몰 번호를 지정하세요.`), { status: 400 });
}

// 같은 공급사코드를 쓰는 정산 단위가 둘일 때(온라인 / B2B몰) 어느 쇼핑몰 주문을 받는지. 비우면 나머지 쇼핑몰 전부.
function cleanShopNo(value) {
  const n = Number(String(value ?? "").trim());
  return Number.isInteger(n) && n > 1 && n < 100 ? n : null;
}

// 운영 브랜드: 한 공급사(거래처)가 운영하는 브랜드 이름들. 쉼표·줄바꿈으로 받는다.
function cleanOperatedBrands(value) {
  const list = Array.isArray(value) ? value.map((x) => (typeof x === "string" ? x : x?.name)) : String(value || "").split(/[,\n]/);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const name = String(raw || "").trim().slice(0, 40);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name });
  }
  return out.slice(0, 20);
}

// ISO 시각 → 한국 날짜(YYYY-MM-DD). 없거나 이상하면 "".
function kstDateOf(iso) {
  const t = Date.parse(String(iso || ""));
  return Number.isFinite(t) ? new Date(t + 9 * 3600 * 1000).toISOString().slice(0, 10) : "";
}

// 한국 시간 기준 오늘 (서버는 UTC 로 돈다).
function kstToday() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

// 지급요청 번호: PR-YYMM-001 (한국 시간 기준 달). 지운 번호는 다시 쓰지 않도록
// 그 달의 가장 큰 번호 다음을 쓴다.
function nextPaymentCode(list, createdAt) {
  const kst = new Date(new Date(createdAt).getTime() + 9 * 3600 * 1000).toISOString();
  const prefix = `PR-${kst.slice(2, 4)}${kst.slice(5, 7)}-`;
  const max = (list || []).reduce((m, p) => {
    const code = String(p.code || "");
    return code.startsWith(prefix) ? Math.max(m, Number(code.slice(prefix.length)) || 0) : m;
  }, 0);
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

// 사업부(손익 단위). KPI 설계(kpi/DESIGN.md)·AI_CFO 지표정의와 같은 구분.
export const BUSINESS_UNITS = {
  wooof: "우프(입점)",
  pb: "PB",
  npb: "NPB",
  service: "용역"
};

// 품목 목록(대표 확정 2026-11-17): ① 자재(종류별) · ② 제품(우리 완제품 SKU) · ④ 거래처 상품.
// 한 저장소(db.materials)에 두고 itemKind·materialType 으로 나눠 따로 보여 준다(기존 연결을 깨지 않게).
export const ITEM_KINDS = { material: "자재", product: "제품(우리 완제품)", vendorProduct: "거래처 상품" };
export const MATERIAL_TYPES = { RM: "원자재(원단)", SB: "부자재", PK: "포장재", LB: "공임", OP: "외주가공", FR: "운임", OT: "1회성 비용" };
export function itemPrefix(item) {
  if (item.itemKind === "product") return "P";
  if (item.itemKind === "vendorProduct") return "V";
  return MATERIAL_TYPES[item.materialType] ? item.materialType : "SB";
}
// 예전 원부자재(카테고리만 있던 것)를 종류로 나눈다. 처음 한 번.
export function classifyLegacyItem(item, partners = []) {
  if (item.itemKind) return false;
  const cat = String(item.category || "").trim();
  const partner = partners.find((x) => x.id === item.partnerId);
  const ours = /베럴즈|우프|wooof/i.test(partner?.name || "");
  const typeByCat = { 부자재: "SB", 원자재: "RM", 원단: "RM", 포장재: "PK", 공임: "LB", 운송비: "FR", 운임: "FR", 외주가공: "OP" };
  if (typeByCat[cat]) { item.itemKind = "material"; item.materialType = typeByCat[cat]; }
  else item.itemKind = ours ? "product" : "vendorProduct";
  item.kindAuto = true; // 자동 분류 — 셀메이트 규칙이 더 정확하면 고쳐도 된다(사람이 고르면 false)
  if (item.code && /^MT-/.test(item.code)) { item.legacyCodes = [...new Set([...(item.legacyCodes || []), item.code])]; item.code = ""; }
  return true;
}

export const CODE_SCHEMES = [
  { collection: "brands", prefix: "BR", width: 4, label: "브랜드" },
  { collection: "partners", prefix: "PT", width: 4, label: "거래처" },
  { collection: "materials", prefix: "MT", prefixFor: (item) => itemPrefix(item), width: 4, label: "품목" },
  { collection: "deliveryPlaces", prefix: "DP", width: 3, label: "납품지" },
  { collection: "admins", prefix: "AD", width: 2, label: "관리자" },
  // 단가표는 가격이 바뀔 때마다 줄이 새로 생긴다(가격 이력). 코드는 줄이 아니라
  // 품목(같은 브랜드의 같은 상품코드, 없으면 같은 품목명)에 붙여 이력끼리 공유한다.
  { collection: "priceEntries", prefix: "IT", width: 5, label: "단가표 품목",
    groupKey: (e) => `${e.brandId || ""}|${String(e.itemCode || "").trim() || String(e.itemName || "").trim()}` },
  { collection: "transferAccounts", prefix: "AC", width: 4, label: "입금계좌" },
  { collection: "salesChannels", prefix: "CH", width: 3, label: "판매처" }
];

// 코드가 없는 항목에 번호를 붙인다. 만든 순서(createdAt)대로 붙여 오래된
// 것이 작은 번호를 갖는다. 붙인 개수를 돌려준다.
export function assignCodes(db) {
  if (!db.codeSeq || typeof db.codeSeq !== "object") db.codeSeq = {};
  let assigned = 0;
  for (const scheme of CODE_SCHEMES) {
    const list = Array.isArray(db[scheme.collection]) ? db[scheme.collection] : [];
    if (scheme.prefixFor) {
      // 종류마다 접두어가 다르다(RM-0001, SB-0001, P-0001, V-0001 …). 종류가 바뀌면 새 코드, 예전 코드는 legacyCodes.
      const seqs = {};
      for (const item of list) {
        const m = String(item?.code || "").match(/^([A-Z]+)-(\d+)$/);
        if (m) seqs[m[1]] = Math.max(seqs[m[1]] || number(db.codeSeq[m[1]]), Number(m[2]));
      }
      const todo = list.filter((item) => item && typeof item === "object" && !String(item.code || "").startsWith(`${scheme.prefixFor(item)}-`))
        .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
      for (const item of todo) {
        const pre = scheme.prefixFor(item);
        if (item.code) item.legacyCodes = [...new Set([...(item.legacyCodes || []), item.code])];
        seqs[pre] = Math.max(seqs[pre] || 0, number(db.codeSeq[pre])) + 1;
        item.code = `${pre}-${String(seqs[pre]).padStart(scheme.width, "0")}`;
        assigned += 1;
      }
      for (const [pre, n] of Object.entries(seqs)) db.codeSeq[pre] = Math.max(number(db.codeSeq[pre]), n);
      continue;
    }
    const pattern = new RegExp(`^${scheme.prefix}-(\\d+)$`);
    let seq = number(db.codeSeq[scheme.prefix]);
    for (const item of list) {
      const m = String(item?.code || "").match(pattern);
      if (m) seq = Math.max(seq, Number(m[1]));
    }
    const missing = list
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item && typeof item === "object" && !pattern.test(String(item.code || "")))
      .sort((a, b) => String(a.item.createdAt || "").localeCompare(String(b.item.createdAt || "")) || a.index - b.index);
    // 같은 품목끼리 코드를 나눠 쓰는 경우, 이미 코드가 있는 형제의 코드를 쓴다.
    const shared = new Map();
    if (scheme.groupKey) {
      for (const item of list) {
        if (item && pattern.test(String(item.code || ""))) {
          const key = scheme.groupKey(item);
          if (!shared.has(key)) shared.set(key, item.code);
        }
      }
    }
    for (const { item } of missing) {
      const key = scheme.groupKey ? scheme.groupKey(item) : null;
      if (key && shared.has(key)) {
        item.code = shared.get(key);
      } else {
        seq += 1;
        item.code = `${scheme.prefix}-${String(seq).padStart(scheme.width, "0")}`;
        if (key) shared.set(key, item.code);
      }
      assigned += 1;
    }
    db.codeSeq[scheme.prefix] = seq;
  }
  return assigned;
}

// 품목 추가 정보: 종류·자재 종류·발주단위(MOQ)·권장 발주 단위·단위 환산·발주 유의사항·대체 공급처·바코드·포장 규격.
function applyItemExtras(item, body) {
  if (body.itemKind && ITEM_KINDS[body.itemKind]) { if (body.itemKind !== item.itemKind || "businessUnit" in body) item.kindAuto = false; item.itemKind = body.itemKind; }
  if (!item.itemKind) item.itemKind = "material";
  if ("materialType" in body) item.materialType = MATERIAL_TYPES[body.materialType] ? body.materialType : "";
  if (item.itemKind === "material" && !MATERIAL_TYPES[item.materialType]) item.materialType = "SB";
  for (const k of ["moq", "orderMultiple", "unitPerOrder", "weightG", "widthMm", "depthMm", "heightMm", "packQty"]) {
    if (k in body) item[k] = body[k] === "" || body[k] == null ? "" : number(String(body[k]).replace(/,/g, ""));
  }
  if ("businessUnit" in body) item.businessUnit = ["pb", "npb", ""].includes(body.businessUnit) ? body.businessUnit : "";
  if ("needsReview" in body) item.needsReview = body.needsReview === true || body.needsReview === "true";
  // 단종·마지막 재고(다시 주문 안 함). 재고가 남아 있는 동안은 보이고, 발주 목록에서는 경고한다.
  if ("discontinued" in body) item.discontinued = body.discontinued === true || body.discontinued === "true" || body.discontinued === "on";
  // 생산처 팩스(상세내역)에 적히는 이름들 — 상세내역 줄을 이 품목에 추천할 때 쓴다.
  if ("aliases" in body) {
    const list = Array.isArray(body.aliases) ? body.aliases : String(body.aliases || "").split(/[,\n]/);
    item.aliases = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))].slice(0, 30);
  }
  if ("sizeTag" in body) item.sizeTag = String(body.sizeTag || "").trim().toUpperCase().slice(0, 10);
  if ("validFrom" in body) item.validFrom = dateOnly(body.validFrom) || "";
  for (const k of ["baseUnit", "orderNote", "barcode", "group", "spec", "storage"]) {
    if (k in body) item[k] = String(body[k] ?? "").trim().slice(0, k === "orderNote" ? 1000 : 200);
  }
  if ("altPartnerIds" in body) item.altPartnerIds = (Array.isArray(body.altPartnerIds) ? body.altPartnerIds : String(body.altPartnerIds || "").split(",")).map((x) => String(x).trim()).filter(Boolean).slice(0, 10);
}

// 거래처에 적힌 결제 계좌도 계좌관리 목록에 넣어, 모든 계좌가 고유 코드(AC-)를 갖게 한다
// (대표 결정 2026-11-18). 같은 계좌번호가 이미 있으면 거래처 연결만 붙인다.
function syncPartnerAccounts(db) {
  if (!Array.isArray(db.transferAccounts)) db.transferAccounts = [];
  const byNumber = new Map(db.transferAccounts.map((a) => [normalizeAccountNumber(a.accountNumber), a]));
  for (const partner of db.partners || []) {
    const accountNumber = normalizeAccountNumber(partner.bankAccount);
    if (accountNumber.length < 8) continue;
    const existing = byNumber.get(accountNumber);
    if (existing) {
      if (!existing.partnerId) existing.partnerId = partner.id;
      continue;
    }
    const account = {
      id: id("acct"), bankName: String(partner.bankName || "").trim(), accountNumber,
      alias: partner.name || "", holder: String(partner.depositorName || partner.businessName || "").trim(),
      source: "partner", partnerId: partner.id, createdAt: now(), updatedAt: now()
    };
    db.transferAccounts.push(account);
    byNumber.set(accountNumber, account);
  }
}

async function writeDb(db) {
  // 어떤 경로로 만들어졌든(화면·엑셀 일괄·카페24 자동 생성) 저장 전에 코드를 붙인다.
  syncPartnerAccounts(db);
  assignCodes(db);
  if (pgPool) {
    await writePostgresDb(db);
    cachedDb = db;
    cachedDbAt = Date.now();
    return;
  }
  await writeJson(DB_PATH, db);
}

async function readPostgresDb() {
  const result = await pgPool.query("select state from app_state where id = $1", [POSTGRES_STATE_ROW_ID]);
  if (!result.rowCount) {
    const seed = buildInitialDb();
    await writePostgresDb(seed);
    return seed;
  }
  return result.rows[0].state;
}

// Every write replaces the whole document, so two instances that both read
// before either wrote will silently destroy each other's changes. The write is
// therefore conditional on the revision that was read: if the stored revision
// moved, someone else wrote first and this write is refused rather than
// applied on top of a stale snapshot.
async function writePostgresDb(db) {
  const prevRev = Number(db.__rev || 0);
  const nextRev = prevRev + 1;
  const next = { ...db, __rev: nextRev };
  const result = await pgPool.query(
    `
      insert into app_state (id, state, updated_at)
      values ($1, $2::jsonb, now())
      on conflict (id)
      do update set state = excluded.state, updated_at = now()
      where coalesce((app_state.state->>'__rev')::bigint, 0) = $3
    `,
    [POSTGRES_STATE_ROW_ID, JSON.stringify(next), prevRev]
  );
  if (!result.rowCount) {
    // 다른 인스턴스가 먼저 저장했다. 낡은 스냅샷을 덮어쓰지 않고 실패시킨다.
    cachedDb = null;
    cachedDbAt = 0;
    const error = new Error(
      "다른 곳에서 먼저 저장되었습니다. 화면을 새로고침한 뒤 다시 시도하세요."
    );
    error.status = 409;
    throw error;
  }
  db.__rev = nextRev;
}

// 파일 저장(로컬·시험용 — 운영은 Postgres). 임시 파일에 쓴 뒤 바꿔치기해서, 쓰는 도중 다른 요청이
// 반쯤 쓴 파일을 읽지 않게 한다.
async function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, file);
}

function addAudit(db, actor, action, entityType, entityId, summary, before, after) {
  db.auditLogs.unshift({
    id: id("audit"),
    actorId: actor?.id || "system",
    actorName: actor?.name || "System",
    action,
    entityType,
    entityId,
    summary,
    before: before ?? null,
    after: after ?? null,
    at: now()
  });
  db.auditLogs = db.auditLogs.slice(0, 2000);
}

// gzip-compress text responses when the client supports it; cuts transfer size
// of large JSON payloads (request lists, audit logs) dramatically. Small bodies
// are sent raw since compression overhead isn't worth it under ~1KB.
const gzipAsync = promisify(gzipCb);

function endMaybeGzip(res, status, headers, body) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const accept = res.req?.headers?.["accept-encoding"] || "";
  if (buffer.length < 1024 || !/\bgzip\b/.test(accept)) {
    res.writeHead(status, headers);
    res.end(buffer);
    return;
  }
  // Compress off the event loop. gzipSync blocks every other in-flight request
  // for its duration, which is exactly the wrong thing when ten responses are
  // being produced at once.
  gzipAsync(buffer)
    .then((zipped) => {
      res.writeHead(status, { ...headers, "content-encoding": "gzip", vary: "accept-encoding" });
      res.end(zipped);
    })
    .catch(() => {
      res.writeHead(status, headers);
      res.end(buffer);
    });
}

function sendJson(res, status, data, headers = {}) {
  endMaybeGzip(res, status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers
  }, JSON.stringify(data));
}

function sendText(res, status, text, type = "text/plain; charset=utf-8", headers = {}) {
  endMaybeGzip(res, status, {
    "content-type": type,
    "cache-control": "no-store",
    ...headers
  }, text);
}

function sendBuffer(res, status, content, type = "application/octet-stream", headers = {}) {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    ...headers
  });
  res.end(content);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await unlink(filePath);
  } catch {}
}

async function runPriceWorkbookScript(args) {
  const { stdout, stderr } = await execFileAsync("python3", [PRICE_WORKBOOK_SCRIPT, ...args], {
    cwd: __dirname,
    maxBuffer: 10 * 1024 * 1024
  });
  if (stderr?.trim()) {
    console.error(stderr.trim());
  }
  return stdout;
}

function priceWorkbookRows(db, brand) {
  return getLatestPriceCatalog(db, brand.id).map((entry) => ({
    entryId: entry.id,
    action: "수정",
    brandName: brand.name,
    itemCode: entry.itemCode,
    itemName: entry.itemName,
    spec: entry.spec,
    unit: entry.unit,
    supplyPrice: number(entry.supplyPrice),
    originalPrice: number(entry.originalPrice, entry.consumerPrice),
    discountPrice: number(entry.discountPrice),
    salePrice: number(entry.salePrice),
    effectiveFrom: entry.effectiveFrom,
    barcode: entry.barcode,
    isActive: entry.isActive !== false,
    note: entry.note || ""
  }));
}

// brand 가 없으면 단가표가 있는 모든 공급사(참고시트 포함)를 한 파일로 — '브랜드명' 칸으로 구분한다.
async function buildPriceWorkbookTemplate(db, brand) {
  const tmpBase = path.join(os.tmpdir(), `wooofpay-price-template-${crypto.randomBytes(8).toString("hex")}`);
  const inputPath = `${tmpBase}.json`;
  const outputPath = `${tmpBase}.xlsx`;
  const rows = brand ? priceWorkbookRows(db, brand)
    : db.brands.slice().sort((a, b) => (a.type === "reference") - (b.type === "reference") || String(a.name).localeCompare(String(b.name), "ko"))
      .flatMap((b) => priceWorkbookRows(db, b));
  try {
    await writeFile(inputPath, JSON.stringify({ brandName: brand ? brand.name : "전체(브랜드명 칸으로 구분)", rows }, null, 2), "utf8");
    await runPriceWorkbookScript(["export", "--input", inputPath, "--output", outputPath]);
    return await readFile(outputPath);
  } finally {
    await safeUnlink(inputPath);
    await safeUnlink(outputPath);
  }
}

async function parsePriceWorkbookUpload(body = {}) {
  const fileBase64 = String(body.fileBase64 || "").trim();
  if (!fileBase64) {
    throw new Error("업로드할 Excel 파일을 선택하세요.");
  }
  const fileBuffer = Buffer.from(fileBase64, "base64");
  const extension = path.extname(String(body.fileName || "")).toLowerCase() || ".xlsx";
  const tmpPath = path.join(os.tmpdir(), `wooofpay-price-import-${crypto.randomBytes(8).toString("hex")}${extension}`);
  try {
    await writeFile(tmpPath, fileBuffer);
    const stdout = await runPriceWorkbookScript(["import", "--input", tmpPath]);
    const parsed = JSON.parse(stdout || "{}");
    return Array.isArray(parsed.rows) ? parsed.rows : [];
  } finally {
    await safeUnlink(tmpPath);
  }
}

// ---------------------------------------------------------------------------
// Generic "목록을 엑셀로 다운로드 / 엑셀로 일괄 업로드" support, shared by the
// 거래처/원부자재/납품지 master-data screens. Each table just declares its
// column list (Korean header <-> field key, ID always first for round-trip
// matching on re-upload); everything else is one shared writer/reader.
// ---------------------------------------------------------------------------

// 생산비 시트를 내려받아 추출한다(구글시트 → xlsx → JSON).
async function extractProductionSheet() {
  return extractSheetWith(PRODUCTION_SHEET_ID, PRODUCTION_EXTRACT_SCRIPT, "생산비 시트");
}

// 링크 공개 구글시트를 xlsx 로 받아 추출 스크립트로 읽는다.
async function extractSheetWith(sheetId, script, label) {
  const resp = await fetch(`https://docs.google.com/spreadsheets/d/${sheetId}/export?format=xlsx`, { redirect: "follow" });
  if (!resp.ok) throw new Error(`${label}를 받지 못했습니다(${resp.status}). 링크 공유가 켜져 있는지 확인하세요.`);
  const buffer = Buffer.from(await resp.arrayBuffer());
  if (buffer.subarray(0, 2).toString() !== "PK") throw new Error(`${label}가 엑셀 파일로 오지 않았습니다. 링크 공유를 확인하세요.`);
  const tmpPath = path.join(os.tmpdir(), `wooofpay-sheet-${crypto.randomBytes(8).toString("hex")}.xlsx`);
  try {
    await writeFile(tmpPath, buffer);
    const { stdout } = await execFileAsync("python3", [script, "--input", tmpPath], { cwd: __dirname, maxBuffer: 50 * 1024 * 1024 });
    return JSON.parse(stdout || "{}");
  } finally {
    await safeUnlink(tmpPath);
  }
}

// 하나은행 '자주쓰는입금계좌관리' 파일을 읽는다.
async function parseHanaAccountsUpload(base64, fileName = "") {
  const given = path.extname(String(fileName || "")).toLowerCase();
  const ext = [".xlsx", ".xls"].includes(given) ? given : ".xlsx";
  const tmpPath = path.join(os.tmpdir(), `wooofpay-accts-${crypto.randomBytes(8).toString("hex")}${ext}`);
  try {
    await writeFile(tmpPath, Buffer.from(base64, "base64"));
    const { stdout } = await execFileAsync("python3", [HANA_ACCOUNTS_SCRIPT, "--input", tmpPath], {
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024
    });
    const parsed = JSON.parse(stdout || "{}");
    if (parsed.error) throw new Error(parsed.error);
    return Array.isArray(parsed.accounts) ? parsed.accounts : [];
  } finally {
    await safeUnlink(tmpPath);
  }
}

// 하나은행 다계좌이체(이체등록) 엑셀.
async function buildHanaTransferXlsx(rows) {
  const tmpBase = path.join(os.tmpdir(), `wooofpay-transfer-${crypto.randomBytes(8).toString("hex")}`);
  const inputPath = `${tmpBase}.json`;
  const outputPath = `${tmpBase}.xlsx`;
  try {
    await writeFile(inputPath, JSON.stringify(rows), "utf8");
    await execFileAsync("python3", [HANA_TRANSFER_SCRIPT, "--input", inputPath, "--output", outputPath], {
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024
    });
    return await readFile(outputPath);
  } finally {
    await safeUnlink(inputPath);
    await safeUnlink(outputPath);
  }
}

// 입금요청 한 건의 이체등록 줄. 은행·계좌는 브랜드 설정, 금액은 이번에 보낼
// 금액(업체실입금 − 외상차감 − 기지급), 출금통장표시는 건별 값이 없으면 브랜드 기본값.
function transferRowForRequest(db, request) {
  const brand = db.brands.find((item) => item.id === request.brandId);
  const amount = Math.max(0, Math.round(
    number(request.depositAmount) - number(request.creditUsedAmount) - number(request.priorPaidAmount)
  ));
  const account = normalizeAccountNumber(brand?.bankAccount);
  const memo = String(request.withdrawMemo ?? "").trim();
  return {
    requestId: request.id,
    brandName: brand?.name || request.brandName || "",
    orderNo: request.orderNo || "",
    bank: String(brand?.bankName || "").trim(),
    account,
    amount,
    withdrawMemo: memo || (brand ? brandWithdrawMemo(brand) : ""),
    depositMemo: String(request.depositMemo || "").trim()
  };
}

// 명세서를 지우면 그 명세서로 이어진 판매 주문의 연결을 끊는다(주문은 '명세서 전' 단계로 돌아간다).
async function unlinkSalesStatement(po, actor) {
  if (po?.docType !== "statement") return;
  for (const o of await erp.list("salesOrders")) {
    if (o.statementId !== po.id) continue;
    delete o.statementId;
    delete o.statementNo;
    o.history = [...(o.history || []), { at: now(), by: actor?.name || "", action: "명세서 삭제", note: po.docNo }].slice(-50);
    o.updatedAt = now();
    await erp.put("salesOrders", o);
  }
}

async function buildRowsXlsx(sheetName, headers, rows, notes = null, options = {}) {
  const tmpBase = path.join(os.tmpdir(), `wooofpay-rows-${crypto.randomBytes(8).toString("hex")}`);
  const inputPath = `${tmpBase}.json`;
  const outputPath = `${tmpBase}.xlsx`;
  try {
    await writeFile(inputPath, JSON.stringify({ sheetName, headers, rows, notes, ...options }), "utf8");
    await execFileAsync("python3", [ROWS_TO_XLSX_SCRIPT, "--input", inputPath, "--output", outputPath], {
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024
    });
    return await readFile(outputPath);
  } finally {
    await safeUnlink(inputPath);
    await safeUnlink(outputPath);
  }
}

// Returns the first sheet's rows as {headerText: cellValue} objects — the
// same shape parseBankXlsxUpload's caller unwraps, just without assuming
// which sheet name to look for (a re-uploaded export always has one sheet).
async function parseUploadedXlsxRows(body = {}) {
  const fileBase64 = String(body.fileBase64 || "").trim();
  if (!fileBase64) {
    throw new Error("업로드할 Excel 파일을 선택하세요.");
  }
  const fileBuffer = Buffer.from(fileBase64, "base64");
  const extension = path.extname(String(body.fileName || "")).toLowerCase() || ".xlsx";
  const tmpPath = path.join(os.tmpdir(), `wooofpay-rows-import-${crypto.randomBytes(8).toString("hex")}${extension}`);
  try {
    await writeFile(tmpPath, fileBuffer);
    const { stdout } = await execFileAsync("python3", [XLSX_PARSE_SCRIPT, "--input", tmpPath], {
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024
    });
    const parsed = JSON.parse(stdout || "{}");
    const sheets = parsed.sheets || {};
    const firstKey = Object.keys(sheets)[0];
    return firstKey ? sheets[firstKey] : [];
  } finally {
    await safeUnlink(tmpPath);
  }
}

// ---------------------------------------------------------------------------
// Monthly settlement engine (정산): reconcile data1(입금요청, DB) ×
// data2(카페24 CSV) × data3(은행 XLSX) and render a 정산내역서 xlsx.
// ---------------------------------------------------------------------------

// Minimal RFC-4180-ish CSV parser (handles quotes, embedded commas/newlines).
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field); field = "";
    } else if (ch === "\n") {
      row.push(field); rows.push(row); row = []; field = "";
    } else if (ch === "\r") {
      // ignore; handled by \n
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function parseCafe24Csv(base64) {
  const buf = Buffer.from(base64, "base64");
  // cafe24 exports UTF-8 (with BOM); fall back to raw utf8.
  const text = buf.toString("utf8");
  const rows = parseCsv(text).filter((r) => r.some((c) => String(c).trim() !== ""));
  if (!rows.length) return [];
  const header = rows[0].map((h) => String(h).trim());
  return rows.slice(1).map((r) => {
    const obj = {};
    header.forEach((h, i) => { obj[h] = r[i] != null ? String(r[i]).trim() : ""; });
    return obj;
  });
}

// 업로드 엑셀의 모든 탭을 { 탭이름: [행 객체] } 로 읽는다(첫 줄 = 머리글).
async function parseXlsxAllSheets(base64, fileName = "") {
  const given = path.extname(String(fileName || "")).toLowerCase();
  const ext = [".xlsx", ".xlsm", ".xls"].includes(given) ? given : ".xlsx";
  const tmpPath = path.join(os.tmpdir(), `wooofpay-up-${crypto.randomBytes(8).toString("hex")}${ext}`);
  try {
    await writeFile(tmpPath, Buffer.from(base64, "base64"));
    const { stdout } = await execFileAsync("python3", [XLSX_PARSE_SCRIPT, "--input", tmpPath], { cwd: __dirname, maxBuffer: 50 * 1024 * 1024 });
    return JSON.parse(stdout || "{}").sheets || {};
  } finally {
    await safeUnlink(tmpPath);
  }
}

// 업로드 파일을 임시로 떨어뜨려 xlsx_to_json.py 로 읽는다.
//
// 확장자를 그대로 넘겨야 한다. 전에는 무조건 .xlsx 로 썼기 때문에 택배사가
// 주는 구형 .xls 와 CSV 가 openpyxl 에서 바로 터졌다 — 재고 입출고 내역이
// 매달 파싱 오류였던 이유다.
async function parseBankXlsxUpload(base64, fileName = "") {
  const buf = Buffer.from(base64, "base64");
  const given = path.extname(String(fileName || "")).toLowerCase();
  const ext = [".xlsx", ".xlsm", ".xls", ".csv", ".txt"].includes(given) ? given : ".xlsx";
  const tmpPath = path.join(os.tmpdir(), `wooofpay-bank-${crypto.randomBytes(8).toString("hex")}${ext}`);
  try {
    await writeFile(tmpPath, buf);
    const { stdout } = await execFileAsync("python3", [XLSX_PARSE_SCRIPT, "--input", tmpPath], {
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024
    });
    const parsed = JSON.parse(stdout || "{}");
    const sheets = parsed.sheets || {};
    const firstKey = Object.keys(sheets)[0];
    return firstKey ? sheets[firstKey] : [];
  } finally {
    await safeUnlink(tmpPath);
  }
}

function distinctCafe24Suppliers(rows) {
  const map = new Map();
  for (const r of rows) {
    const code = r["공급사"] || "";
    const name = r["공급사명"] || "";
    const key = code || name;
    if (!key) continue;
    if (!map.has(key)) map.set(key, { code, name, count: 0 });
    map.get(key).count++;
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

// Does a cafe24 row belong to the given brand's supplier mapping?
// db 를 주면 같은 공급사코드를 나눠 쓰는 단위(온라인 / B2B몰)를 쇼핑몰 번호로 가른다 — 자동 입금요청 수집과 같은 규칙:
// 쇼핑몰 번호를 정한 단위는 그 쇼핑몰 주문만, 안 정한 단위는 다른 단위가 가져가지 않은 쇼핑몰 주문만.
// 쇼핑몰 칸이 없는 줄(올린 엑셀)은 기본몰(1)로 본다.
function cafe24RowMatchesBrand(row, brand, db = null) {
  const target = String(brand.cafe24Supplier || "").trim().toUpperCase();
  if (!target) return false;
  const code = String(row["공급사"] || "").trim().toUpperCase();
  const name = String(row["공급사명"] || "").trim().toUpperCase();
  if (!(target === code || target === name)) return false;
  if (!db) return true;
  const shop = Number(row["쇼핑몰"] || 1) || 1;
  if (brand.cafe24ShopNo) return Number(brand.cafe24ShopNo) === shop;
  const claimed = (db.brands || []).some((b) => b.id !== brand.id && b.isActive !== false && b.type !== "reference"
    && String(b.cafe24Supplier || "").trim().toUpperCase() === target && Number(b.cafe24ShopNo) === shop);
  return !claimed;
}

// cafe24 날짜 컬럼은 내보내기마다 형식이 다르다: "2026-06-15", "2026.7.7 12:19"
// (점 구분·월/일 0 미패딩), "2026/07/15", "20260615 13:20:00".
//
// 구분자를 지우고 앞 8자리를 취하는 방식은 0 미패딩 형식에서 조용히 망가진다 —
// "2026.7.7 12:19" 이 "2026-77-12" 가 되어 어떤 실제 날짜보다도 커지고, 계약
// 규칙이 미래 버전으로 잘못 잡힌다. 그래서 구분자가 있으면 자리별로 파싱한다.
function cafe24DateOnly(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  const parts = text.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (parts) {
    const [, y, m, d] = parts;
    const month = Number(m);
    const day = Number(d);
    if (month < 1 || month > 12 || day < 1 || day > 31) return "";
    return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  const digits = text.replace(/[^0-9]/g, "");
  if (digits.length < 8) return "";
  const month = Number(digits.slice(4, 6));
  const day = Number(digits.slice(6, 8));
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

function cafe24RowIsCancelled(row) {
  return Boolean(
    String(row["환불완료일"] || "").trim() ||
    String(row["취소처리중[환불완료] 처리일"] || "").trim() ||
    String(row["환불상태"] || "").trim() ||
    number(row["총 실제 환불금액"]) > 0
  );
}

// Unit sale price for a cafe24 line = 판매가 + 옵션추가 가격 (options change the
// price, e.g. 7,900 + 1,000 = 8,900). Note the "옵션+판매가" column is a UNIT
// price (does NOT include quantity), so the line total is always unit × 수량.
// 단가 = 옵션까지 포함한 1개 가격.
//
// 내보내기 형식마다 컬럼이 다르다. 어떤 파일은 "판매가" + "옵션추가 가격" 으로
// 나뉘어 오고, 어떤 파일은 "옵션+판매가" 한 컬럼에 합쳐서 온다. 후자만 있는
// 파일에서 "옵션추가 가격" 을 찾으면 0 이 되어 옵션가가 통째로 빠진다 —
// 2026-07 파일 417행 중 80행이 여기 해당했고, 옵션이 45,000원인 상품이
// 25,000원으로 계산됐다. 합쳐진 컬럼이 있으면 그것을 우선한다.
function cafe24UnitPrice(row) {
  const combined = number(row["옵션+판매가"]);
  if (combined > 0) return combined;
  return number(row["판매가"]) + number(row["옵션추가 가격"]);
}
function cafe24RowSaleAmount(row) {
  return cafe24UnitPrice(row) * Math.max(1, number(row["수량"], 1));
}
// Order-level shipping from cafe24. 공급사 기본 배송비 repeats on each row of an
// order, so take it once (max); add 개별/지역별 배송비. Handles either export's
// column names.
function cafe24OrderShipping(rows) {
  const maxCol = (name) => Math.max(0, ...rows.map((r) => number(r[name])));
  const base = Math.max(maxCol("공급사 기본 배송비"), maxCol("기본배송비"));
  const indiv = maxCol("개별배송비");
  const region = Math.max(maxCol("지역별 배송비"), maxCol("지역배송비추가"));
  return base + indiv + region;
}

// Normalize a bank party/label for fuzzy comparison: uppercase, drop spaces and
// legal-entity suffixes, keep hangul/latin/digits only. Brackets are unwrapped
// rather than deleted — only the punctuation goes, the content stays — because
// which side carries the brand differs by row: "베럴즈（BETTERS）" wants the outer
// text, but "김지연(고공캣)" (개인 예금주 + 브랜드) puts the brand *inside* the
// brackets. Deleting bracket spans used to erase 고공캣 entirely from rows like
// that, so bank_missing fired even though the withdrawal was right there.
// "온힐 송도점" → 온힐송도점 / "베럴즈（BETTERS）" → 베럴즈BETTERS / "김지연(고공캣)" → 김지연고공캣
// — the substring match in bankRowMatchesBrand finds the brand key in any of these.
function normalizeBankParty(value) {
  return String(value || "")
    .replace(/주식회사|㈜|\(주\)/g, " ")
    .replace(/[（(【\[)）】\]]/g, " ")
    .toUpperCase()
    .replace(/[^0-9A-Z가-힣]/g, "");
}
// Does a bank row belong to the brand? Similarity match across 거래처 라벨·거래자명·
// 적요: a brand key matches when it is contained in (or contains) the normalized
// field, so branch/legal-entity suffixes don't break matching.
function bankRowMatchesBrand(row, brandKeys) {
  const fields = [row["거래처 라벨"], row["거래자명"], row["적요"]].map(normalizeBankParty).filter(Boolean);
  return brandKeys.some((k) => k && fields.some((f) => f.includes(k) || k.includes(f)));
}

// Collect a brand's bank movements across the whole file. Returns withdrawals
// (출금, for per-order matching) and the total of deposits (입금, e.g. refunds
// of mis-payments) so callers can net them — grabbing only 출금 overstates the
// paid total when a refund came back.
function bankBrandMovements(bankRows, brand) {
  const brandKeys = [String(brand.bankLabel || "").trim(), String(brand.name || "").trim()]
    .map(normalizeBankParty)
    .filter(Boolean);
  const rows = [];
  const deposits = [];
  const coverage = new Set();
  for (const r of bankRows) {
    const y = Number(r["거래 연도"] || 0);
    const m = Number(r["거래 월"] || 0);
    if (y && m) coverage.add(`${y}-${String(m).padStart(2, "0")}`);
    const out = number(r["출금"]);
    const inn = number(r["입금"]);
    if (!out && !inn) continue;
    if (!bankRowMatchesBrand(r, brandKeys)) continue;
    const base = { ym: y && m ? `${y}-${String(m).padStart(2, "0")}` : "", date: r["거래일시"] || "", memo: r["적요"] || "" };
    if (out) rows.push({ ...base, amount: out, used: false });
    if (inn) deposits.push({ ...base, amount: inn });
  }
  return { rows, deposits, coverage };
}

// Canonical(정가) price matcher for catalog-basis brands (예: 고공캣). Matches a
// cafe24 product name against the brand's price catalog + aliases; the longest
// matched text wins so "캣모나이트 리필 (3개입)" beats "캣모나이트".
// 카페24 품목 행을 정산서 라인으로 펼친다.
//
// 합계는 입금요청 금액(실제로 지급한 금액)에 맞춰야 하므로 품목별 비중대로
// 나눠 담고 잔돈은 가장 큰 라인에 얹는다. 그래야 총액과 품목 단위가 둘 다
// 지켜진다 — 카페24 원금액을 그대로 쓰면 할인·쿠폰 처리 차이만큼 총액이 어긋난다.
function explodeOrderRows(rowsOfOrder, billedTotal) {
  const base = rowsOfOrder.map((row) => {
    const quantity = Math.max(1, number(row["수량"], 1));
    const unit = cafe24UnitPrice(row);
    return {
      orderItemCode: String(row["품목별 주문번호"] || "").trim(),
      optionName: String(row["상품옵션(기본)"] || "").trim(),
      itemName: row["주문상품명(기본)"] || "",
      quantity,
      originalPrice: unit,
      gross: Math.max(0, unit * quantity - number(row["상품별 추가할인금액"]))
    };
  });
  if (!base.length) return [];
  const grossTotal = base.reduce((sum, item) => sum + item.gross, 0);
  const target = number(billedTotal);

  let allocated = 0;
  const scaled = base.map((item, index) => {
    const share = grossTotal > 0 && target > 0
      ? Math.round((item.gross / grossTotal) * target)
      : (index === 0 ? target : 0);
    allocated += share;
    return { ...item, totalSaleAmount: share };
  });
  if (target > 0 && allocated !== target) {
    const biggest = scaled.reduce((a, b) => (b.totalSaleAmount > a.totalSaleAmount ? b : a));
    biggest.totalSaleAmount += target - allocated;
  }
  return scaled.map((item) => ({
    orderItemCode: item.orderItemCode,
    optionName: item.optionName,
    itemName: item.itemName,
    quantity: item.quantity,
    originalPrice: item.originalPrice,
    unitSalePrice: Math.round(item.totalSaleAmount / item.quantity),
    totalSaleAmount: item.totalSaleAmount
  }));
}

// 상품명을 비교 가능한 토큰으로 자른다.
//
// 묶음 수량 표기가 자리마다 다르다 — 단가표는 "리필 3P", 카페24는
// "리필 (3개입) 고양이 스크래쳐". 글자 포함만 보면 둘 다 "캣모나이트"를
// 물고 있어 3개입 리필(23,000)이 본품(57,000)으로 잡힌다. 수량은 #3 으로
// 통일해 세고, 나머지는 낱말로 비교한다.
function catalogTokens(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^0-9a-z가-힣]+/g, " ")
    .replace(/(\d+)\s*(개입|개|입|팩|포|pcs|pc|ea|p)(?![0-9a-z가-힣])/g, " #$1 ")
    .split(/\s+/)
    .filter(Boolean);
}

// asOf: 그 날짜에 유효했던 단가표·별칭으로 맞춘다(주문일). 비우면 오늘.
//   행사 기간 단가(본사 할인 따라가기)가 끝난 뒤 월말 정산을 돌려도 주문 당시 가격으로 계산되게.
function buildCanonPriceMatcher(db, brand, asOf = "") {
  const strip = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");
  const byCode = new Map();
  const entries = [];
  for (const entry of getLatestPriceCatalog(db, brand.id, asOf)) {
    const priced = normalizePriceFields(entry);
    const hit = {
      key: strip(entry.itemName || entry.itemCode),
      tokens: catalogTokens(entry.itemName || entry.itemCode),
      label: entry.itemName || entry.itemCode,
      price: number(priced.currentSalePrice),
      // 정가(원판매가). 없으면 판매가와 같다고 본다 — 할인율 0.
      original: number(priced.originalPrice) || number(priced.currentSalePrice)
    };
    if (!hit.key || hit.price <= 0) continue;
    entries.push(hit);
    // 품번이 있으면 이름 표기가 흔들려도 정확히 집힌다. 바코드·단가표 코드(IT-)도 같이 —
    // 상품 매칭에서 카페24 자체 품목코드에 넣은 값이 주문에 실려 온다.
    for (const c of [entry.itemCode, entry.barcode, entry.code]) {
      const code = strip(c);
      if (code && !byCode.has(code)) byCode.set(code, hit);
    }
  }
  const today = dateOnly(asOf) || kstToday();
  for (const alias of db.priceAliases || []) {
    if (alias.brandId !== brand.id || alias.isActive === false) continue;
    const from = dateOnly(alias.validFrom) || "0000-01-01";
    const to = dateOnly(alias.validTo) || "9999-12-31";
    if (today < from || today > to) continue;
    const target = (db.priceEntries || []).find((item) => item.id === alias.priceEntryId);
    if (!target) continue;
    const priced = normalizePriceFields(target);
    const price = number(priced.currentSalePrice);
    if (price > 0) {
      entries.push({
        key: strip(alias.aliasText),
        tokens: catalogTokens(alias.aliasText),
        label: alias.aliasText,
        price,
        original: number(priced.originalPrice) || price
      });
    }
  }
  return {
    hasCatalog: entries.length > 0,
    match(productName, itemCode = "", altCode = "") {
      for (const c of [itemCode, altCode]) {
        const code = strip(c);
        if (code && byCode.has(code)) return byCode.get(code);
      }
      // ① 낱말 대조: 단가표 품목명의 낱말이 상품명에 모두 있으면 후보다.
      // 낱말이 많이 겹치는 쪽이 이긴다 — "리필 3P"가 "캣모나이트"를 이긴다.
      const nameTokens = new Set(catalogTokens(productName));
      let best = null;
      let bestScore = 0;
      for (const e of entries) {
        if (!e.tokens.length || !e.tokens.every((t) => nameTokens.has(t))) continue;
        const score = e.tokens.length * 1000 + e.tokens.join("").length;
        if (score > bestScore) { best = e; bestScore = score; }
      }
      if (best) return best;
      // ② 낱말로 못 잡으면 예전처럼 글자 포함으로 본다. 가장 길게 물린 쪽이 이긴다.
      const name = strip(productName);
      for (const e of entries) {
        if (name.includes(e.key) && (!best || e.key.length > best.key.length)) best = e;
      }
      return best;
    }
  };
}

// 입금요청에 수기로 적은 품목명이 단가표에 없을 때, 사람이 "이거 같은 상품
// 맞아요?" 고를 수 있게 후보를 골라준다. buildCanonPriceMatcher.match()는 자동
// 가격보정을 위해 "가장 그럴듯한 하나"만 확정해서 돌려주지만, 여기서는 담당자가
// 매번 조금씩 다르게 적은 이름(예: "리필 3P" / "리필3p" / "캣모나이트 리필(3개입)")
// 사이에서 사람이 직접 고르도록 점수순 여러 개를 보여준다 — 잘못 연결하는 것보다
// 사람이 판단하게 두는 편이 안전하다.
function suggestPriceCatalogMatches(db, brand, itemName, limit = 5) {
  const strip = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");
  const nameTokens = new Set(catalogTokens(itemName));
  const name = strip(itemName);
  if (!nameTokens.size && !name) return [];
  const scored = [];
  for (const entry of getLatestPriceCatalog(db, brand.id)) {
    const label = entry.itemName || entry.itemCode || "";
    if (!label) continue;
    const tokens = catalogTokens(label);
    const overlap = tokens.filter((t) => nameTokens.has(t)).length;
    const key = strip(label);
    const substringHit = Boolean(key) && Boolean(name) && (name.includes(key) || key.includes(name));
    if (!overlap && !substringHit) continue;
    const priced = normalizePriceFields(entry);
    scored.push({
      priceEntryId: entry.id,
      itemName: entry.itemName || "",
      itemCode: entry.itemCode || "",
      currentSalePrice: number(priced.currentSalePrice),
      score: overlap * 1000 + (substringHit ? 500 : 0) + Math.min(key.length, name.length || key.length)
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ score, ...rest }) => rest);
}

// 정가 기준 브랜드의 라인 금액을 단가표로 보정한다.
//
// 고공캣처럼 상품별 가격이 고정된 브랜드는 카페24의 고객 결제액(쿠폰·할인이
// 섞여 건마다 다르다)이 정산 기준이 아니다. 같은 리필 3P 가 어떤 주문에서는
// 정가 25,500 / 어떤 주문에서는 23,000 으로 찍혀 정산서의 정가·할인율 칸이
// 건마다 달라지는 것을 막는다. 총액은 위쪽 catalog 검증에서 이미 입금요청과
// 대조되므로, 여기서 바꾸는 것은 "어느 가격으로 적느냐"뿐이다.
// 단가표에 없는 품목은 손대지 않는다 — 조용히 0원으로 만드는 것이 최악이다.
function applyCanonPricesToItems(items, canon) {
  return items.map((item) => {
    const hit = canon.match(item.itemName, item.itemCode, item.customVariantCode);
    if (!hit) return item;
    const quantity = Math.max(1, number(item.quantity, 1));
    return {
      ...item,
      originalPrice: hit.original,
      unitSalePrice: hit.price,
      totalSaleAmount: hit.price * quantity
    };
  });
}

// 정가 기준 브랜드의 카페24 자동수집 초안에도 위와 같은 단가표 보정을 적용한다.
// 정산 때만 대조하면 이미 만들어진 입금요청이 카페24 결제액으로 굳어버리므로,
// 초안 계산 시점부터 단가표 가격을 쓰고 매칭 실패는 자동선택에서 빼 사람이 보게 한다.
function applyCatalogBasisToDraft(db, brand, lineItems, asOf = "") {
  if (brand.priceBasis !== "catalog") {
    return { lineItems, catalogMismatch: false, catalogUnmatched: [] };
  }
  const canon = buildCanonPriceMatcher(db, brand, asOf);
  if (!canon.hasCatalog) {
    return { lineItems, catalogMismatch: true, catalogUnmatched: [], catalogNote: "단가표에 등록된 품목이 없습니다" };
  }
  const catalogUnmatched = [];
  const priced = lineItems.map((item) => {
    const hit = canon.match(item.itemName, item.itemCode, item.customVariantCode);
    if (!hit) {
      catalogUnmatched.push(item.itemName || item.itemCode);
      return item;
    }
    const quantity = Math.max(1, number(item.quantity, 1));
    return { ...item, originalPrice: hit.original, unitSalePrice: hit.price, totalSaleAmount: hit.price * quantity };
  });
  return { lineItems: priced, catalogMismatch: catalogUnmatched.length > 0, catalogUnmatched };
}

// 브랜드의 카페24 행을 정산월로 가른다.
//
// 어느 날짜로 정산월을 가를지는 브랜드 설정(settlementDateBasis)을 따른다.
//   delivered : [배송완료일]이 정산월인 건 (주문일 무관) — 위탁 기본값
//   order     : [주문일](주문번호 앞 8자리)이 정산월 + 출고완료된 건 — 그 외 기본값
// 계약이 브랜드마다 다르므로 정산유형에 묶지 않고 브랜드별로 고르게 둔다.
//
// "출고완료"는 배송완료일뿐 아니라 송장(운송장)번호 등록만으로도 인정한다.
// 송장은 찍혔는데 배송완료 처리가 늦어(배송중/배송대기 단계에 머물러) 정산에서
// 통째로 누락되는 일이 실제로 있었다 — 예: 복슬강아지 0829 주문. 입금은
// 이미 끝났는데 시스템 배송완료 마킹만 안 된 것이었다.
//
// 정산 실행과 목록 스캔이 같은 함수를 봐야 "목록에는 대상이 있다는데 돌리면
// 0건"이 생기지 않는다. 그래서 판정은 여기 한 곳에만 둔다.
function splitCafe24RowsByMonth(brand, brandRows, monthPrefix) {
  const dateBasis = brandSettlementDateBasis(brand);
  const byDelivered = dateBasis === "delivered";
  const ymOf = (raw) => String(cafe24DateOnly(raw) || "").replace(/[^0-9]/g, "").slice(0, 6);
  const cancels = [];
  const includedByOrder = new Map(); // orderNo -> [정산 포함 cafe24 rows]
  const allRowsByOrder = new Map(); // orderNo -> [all non-cancelled rows] (부분배송 대조용)
  let excludedCount = 0;
  for (const r of brandRows) {
    const orderNo = String(r["주문번호"] || "").trim();
    const orderDate = orderNo.slice(0, 8);
    const deliveredDate = String(r["배송완료일"] || "").trim();
    const delivered = Boolean(deliveredDate);
    const shipped = delivered || Boolean(String(r["송장번호"] || "").trim());
    if (cafe24RowIsCancelled(r)) {
      cancels.push({
        itemNo: r["품목별 주문번호"] || orderNo,
        name: r["주문상품명(기본)"] || "",
        optionName: String(r["상품옵션(기본)"] || "").trim(),
        qty: number(r["수량"]),
        saleTotal: cafe24RowSaleAmount(r),
        reason: r["환불상태"] || (r["환불완료일"] ? "환불완료" : "취소/교환"),
        note: r["환불완료일"] || r["취소처리중[환불완료] 처리일"] || ""
      });
      continue;
    }
    const included = byDelivered
      ? (delivered && ymOf(deliveredDate) === monthPrefix)      // 배송완료월 기준
      : (orderDate.startsWith(monthPrefix) && shipped);         // 주문일 기준 + 출고완료(송장 등록 포함)
    const inScope = byDelivered ? included : orderDate.startsWith(monthPrefix);
    if (inScope) {
      if (!allRowsByOrder.has(orderNo)) allRowsByOrder.set(orderNo, []);
      allRowsByOrder.get(orderNo).push(r);
    }
    if (included) {
      if (!includedByOrder.has(orderNo)) includedByOrder.set(orderNo, []);
      includedByOrder.get(orderNo).push(r);
    } else {
      excludedCount++;
    }
  }
  return { dateBasis, byDelivered, includedByOrder, allRowsByOrder, cancels, excludedCount };
}

// 정산 목록용 사전 스캔. 브랜드를 하나씩 돌려 보지 않고도 "이 달에 정산할
// 내역이 있는 업체"를 목록에서 바로 가리기 위한 요약이다.
//
// 카페24 조회는 공급사별로 나뉘지 않는다 — 한 달치를 한 번(기준일이 갈리면
// 두 번) 받아 브랜드별로 나눠 세면 되므로 비용은 정산 한 번과 같다.
// 판정은 splitCafe24RowsByMonth 를 그대로 쓰므로 실제 정산 결과와 어긋나지 않는다.
function scanSettlementTargets(db, year, month, rowsForBasis) {
  const monthPrefix = `${year}${String(month).padStart(2, "0")}`;
  const requestKeys = new Set();
  for (const req of db.requests || []) {
    if (req.status === "deleted") continue;
    requestKeys.add(`${req.brandId}::${String(req.orderNo || "").trim()}`);
  }
  const targets = [];
  for (const brand of db.brands || []) {
    if (brand.isActive === false || brand.type === "reference") continue;
    const base = {
      brandId: brand.id,
      name: brand.name || "",
      settlementType: brand.settlementType || "prepay_fee",
      dateBasis: brandSettlementDateBasis(brand)
    };
    if (!String(brand.cafe24Supplier || "").trim()) {
      // 공급사 매핑이 없으면 셀 수가 없다. "0건"과 섞이면 매핑을 빠뜨린 채
      // 넘어가므로 따로 표시한다.
      targets.push({ ...base, status: "unmapped", orderCount: 0, itemCount: 0, cancelCount: 0, missingRequestCount: 0 });
      continue;
    }
    const rows = rowsForBasis(base.dateBasis).filter((r) => cafe24RowMatchesBrand(r, brand, db));
    const split = splitCafe24RowsByMonth(brand, rows, monthPrefix);
    let itemCount = 0;
    let missingRequestCount = 0;
    const isConsignment = base.settlementType === "consignment";
    for (const [orderNo, list] of split.includedByOrder) {
      itemCount += list.length;
      // 위탁은 입금요청 자체가 없는 구조라 누락으로 세면 전건이 빨갛게 된다.
      if (!isConsignment && !requestKeys.has(`${brand.id}::${orderNo}`)) missingRequestCount++;
    }
    targets.push({
      ...base,
      status: split.includedByOrder.size ? "ready" : "empty",
      orderCount: split.includedByOrder.size,
      itemCount,
      cancelCount: split.cancels.length,
      missingRequestCount
    });
  }
  const rank = { ready: 0, unmapped: 1, empty: 2 };
  return targets.sort((a, b) =>
    rank[a.status] - rank[b.status] ||
    b.orderCount - a.orderCount ||
    a.name.localeCompare(b.name, "ko"));
}

// Core reconciliation. Returns { needsMapping, suppliers, errors, warnings,
// summary, lines, cancels, excludedCount, settlementType }.
function computeSettlementResult(db, brand, year, month, cafe24Rows, bankRows) {
  const monthPrefix = `${year}${String(month).padStart(2, "0")}`;
  const settlementType = brand.settlementType || "prepay_fee";
  const suppliers = distinctCafe24Suppliers(cafe24Rows);

  // 정산서 머리말에 찍히는 대표 요율. 건별 요율이 갈릴 수 있으므로 정산월
  // 말일 기준 규칙을 대표값으로 쓰고, 실제로 섞였다면 아래에서 경고를 낸다.
  const periodEnd = new Date(Date.UTC(Number(year), Number(month), 0)).toISOString().slice(0, 10);
  const rate = number(effectiveBrand(brand, periodEnd).commissionRate);

  // 계약 규칙은 "이 정산이 그 건을 어느 달로 묶는지"와 같은 날짜로 고른다.
  // 선매입은 주문일로 정산월을 가르므로 주문일, 위탁은 배송완료월로 가르므로
  // 배송완료일이다. 기준이 어긋나면 7/31 주문·8/3 배송완료 건이 7월 정산에
  // 들어가면서 8월 요율로 계산되는 모순이 생긴다.
  // settlementType 은 정산 흐름 자체를 가르는 구조적 값이라 건별로 흔들면
  // 안 되므로 브랜드 현재값을 그대로 쓴다.
  const appliedRules = new Map(); // validFrom -> 적용 건수
  const ruleFor = (asOf) => {
    const target = asOf || `${year}-${String(month).padStart(2, "0")}-01`;
    const rule = brandRuleAt(brand, target);
    if (rule) appliedRules.set(rule.validFrom, (appliedRules.get(rule.validFrom) || 0) + 1);
    return rule ? { ...brand, ...pickBrandRuleFields(rule) } : brand;
  };
  // 주문 단위 규칙: 한 주문 안의 품목은 같은 규칙으로 계산되어야 하므로
  // 주문당 날짜 하나로 정한다.
  const ruleForOrder = (orderNo, rowsOfOrder) => {
    if (brandSettlementDateBasis(brand) === "delivered") {
      const dates = rowsOfOrder.map((r) => cafe24DateOnly(r["배송완료일"])).filter(Boolean).sort();
      return ruleFor(dates.length ? dates[dates.length - 1] : "");
    }
    return ruleFor(cafe24DateOnly(String(orderNo || "").slice(0, 8)));
  };

  if (!String(brand.cafe24Supplier || "").trim()) {
    return { needsMapping: true, suppliers, settlementType };
  }

  // data2: cafe24 rows for this brand
  const brandRows = cafe24Rows.filter((r) => cafe24RowMatchesBrand(r, brand, db));

  const isConsignment = settlementType === "consignment";
  const { includedByOrder, allRowsByOrder, cancels, excludedCount } =
    splitCafe24RowsByMonth(brand, brandRows, monthPrefix);

  // data1: wooofpay 입금요청 for this brand, keyed by orderNo
  const reqByOrder = new Map();
  for (const req of db.requests) {
    if (req.brandId !== brand.id || req.status === "deleted") continue;
    reqByOrder.set(String(req.orderNo || "").trim(), req);
  }

  const errors = [];
  const warnings = [];
  const lines = [];
  let seq = 0;
  // 금액 대조 기준: "catalog"(정가/단가표 — 예: 고공캣)이면 카페24 결제액 대신
  // 단가표 정가로 기대금액을 재계산해 검증한다. 기본은 카페24 결제액 기준.
  const priceBasis = brand.priceBasis === "catalog" ? "catalog" : "cafe24";
  // 단가표는 주문일 기준(행사 단가가 끝난 뒤 정산해도 주문 당시 단가). 날짜마다 한 번만 만든다.
  const canonCache = new Map();
  const canonAt = (orderNo) => {
    const date = cafe24DateOnly(String(orderNo || "").slice(0, 8)) || "";
    if (!canonCache.has(date)) canonCache.set(date, buildCanonPriceMatcher(db, brand, date));
    return canonCache.get(date);
  };
  const canon = priceBasis === "catalog" ? buildCanonPriceMatcher(db, brand) : null;
  // 단가표에 없어서 보정하지 못한 품목. 조용히 카페24 금액으로 남는 자리라
  // 반드시 드러낸다.
  const canonMissed = new Set();
  if (canon && !canon.hasCatalog) {
    warnings.push("정가(단가표) 기준 브랜드인데 단가표에 판매가 있는 품목이 없습니다 — 단가표를 먼저 등록하세요.");
  }
  const sumSales = (rows) => rows.reduce((s, r) => s + cafe24RowSaleAmount(r), 0);
  const sumItemDisc = (rows) => rows.reduce((s, r) => s + number(r["상품별 추가할인금액"]), 0);
  const orderCoupon = (rows) => rows.reduce((mx, r) => Math.max(mx, number(r["쿠폰 할인금액(최종)"]), number(r["주문서 쿠폰 할인금액"])), 0);

  // 위탁: 입금요청(data1)이 없다. 카페24 데이터로만 정산서 라인을 구성한다.
  if (isConsignment) {
    for (const [orderNo, rowsOfOrder] of includedByOrder) {
      const orderShip = cafe24OrderShipping(rowsOfOrder);
      const orderBrand = ruleForOrder(orderNo, rowsOfOrder);
      const orderRate = number(orderBrand.commissionRate);
      rowsOfOrder.forEach((r, idx) => {
        seq++;
        const qty = Math.max(1, number(r["수량"], 1));
        // 정가 기준 브랜드는 카페24 결제액 대신 단가표 가격을 쓴다.
        const useHere = priceBasis === "catalog" && canonAt(orderNo).hasCatalog;
        const hit = useHere ? canonAt(orderNo).match(r["주문상품명(기본)"]) : null;
        if (useHere && !hit) canonMissed.add(String(r["주문상품명(기본)"] || "").trim());
        const original = hit ? hit.original : cafe24UnitPrice(r);  // 소비자가(정가) 단가 = 판매가+옵션
        const lineDisc = hit ? 0 : number(r["상품별 추가할인금액"]);  // 라인 총 할인
        const discRate = original > 0 && qty > 0 ? Math.max(0, Number((lineDisc / (qty * original)).toFixed(4))) : 0;
        const unitSale = hit ? hit.price : Math.round(original * (1 - discRate));
        // 단가표로 덮어쓴 줄은 할인율도 정가 대비로 다시 낸다 — 안 그러면
        // 정가 25,500 / 판매 23,000 인데 할인율만 0 으로 남는다.
        const discountRate = hit
          ? (original > 0 ? Math.max(0, Number((1 - unitSale / original).toFixed(4))) : 0)
          : discRate;
        const saleTotal = hit ? hit.price * qty : Math.max(0, original * qty - lineDisc);
        const commissionWon = Math.round(saleTotal * (orderRate / 100));
        lines.push({
          itemNo: r["품목별 주문번호"] || `${orderNo}-${String(idx + 1).padStart(2, "0")}`,
          name: r["주문상품명(기본)"] || "",
          qty,
          consumer: unitSale,
          original,
          discountRate,
          saleTotal,
          ship: idx === 0 ? orderShip : 0,
          refundShip: 0,
          ratePct: orderRate,
          commissionWon,
          supplyAmt: saleTotal - commissionWon,
          payDate: "",
          optionName: r["상품옵션(기본)"] || "",
          note: r["상품별 추가할인 상세"] || ""
        });
      });
    }
  } else
  for (const [orderNo, rowsOfOrder] of includedByOrder) {
    const req = reqByOrder.get(orderNo);
    if (!req) {
      errors.push({ orderNo, type: "missing_request", message: `카페24 배송완료 주문이 입금요청에 없습니다: ${orderNo}` });
      continue;
    }
    // 위탁은 계산서 발행 후 익월 말 입금이라 정산 시점에 미입금이 정상 → 미입금 체크 제외.
    if (!isConsignment) {
      const paid = req.status === "paid" || Boolean(req.paidAt);
      if (!paid) {
        errors.push({ orderNo, type: "unpaid", message: `입금완료되지 않은 주문입니다: ${orderNo}` });
      }
    }
    const orderBrand = ruleForOrder(orderNo, rowsOfOrder);
    const orderRate = number(orderBrand.commissionRate);
    const wooofSales = number(req.productSalesAmount);
    if (priceBasis === "catalog" && canonAt(orderNo).hasCatalog) {
      // 정가 기준: 카페24 품목을 단가표 정가로 환산해 기대금액 계산.
      // 주문일 단가표로 계산한다. 다르면 입금요청을 만든 날의 단가표로도 맞춰 본다 — 단가 개정을 며칠 늦게
      // 넣으면(시작일 = 넣은 날) 그 사이 주문의 입금요청은 새 단가로 만들어졌기 때문이다. 이때는 오류가 아니라 경고.
      const expectedWith = (matcher) => {
        let total = 0;
        const missed = [];
        for (const r of rowsOfOrder) {
          const hit = matcher.match(r["주문상품명(기본)"]);
          if (!hit) missed.push(String(r["주문상품명(기본)"] || "").trim());
          else total += hit.price * Math.max(1, number(r["수량"], 1));
        }
        return { total, missed };
      };
      const atOrder = expectedWith(canonAt(orderNo));
      let expected = atOrder.total;
      const unmatched = atOrder.missed;
      if (!unmatched.length && wooofSales && Math.abs(expected - wooofSales) > 1) {
        const madeOn = kstDateOf(req.createdAt);
        const atMade = madeOn ? expectedWith(buildCanonPriceMatcher(db, brand, madeOn)) : null;
        if (atMade && !atMade.missed.length && Math.abs(atMade.total - wooofSales) <= 1) {
          warnings.push(`${orderNo}: 주문일 단가(${expected.toLocaleString()})가 아니라 입금요청을 만든 ${madeOn} 단가(${atMade.total.toLocaleString()})로 계산됐습니다 — 단가 개정 시작일을 확인하세요.`);
          expected = atMade.total;
        }
      }
      if (unmatched.length) {
        errors.push({
          orderNo,
          type: "catalog_unmatched",
          message: `정가표 매칭 실패 ${orderNo}: ${[...new Set(unmatched)].join(", ")} — 단가표에 품목 또는 별칭을 등록하세요.`
        });
      } else if (wooofSales && Math.abs(expected - wooofSales) > 1) {
        errors.push({
          orderNo,
          type: "amount_mismatch",
          message: `정가 기준 금액 불일치 ${orderNo}: 정가 ${expected.toLocaleString()} vs 입금요청 ${wooofSales.toLocaleString()}`
        });
      } else {
        const shipBase = shippingThresholdBaseAmount(orderBrand, {
          salesAmount: expected,
          supplyAmount: number(req.supplyAmount)
        });
        const expectedShip = calculateBaseShippingFee(orderBrand, shipBase);
        const reqShip = number(req.shippingFee);
        if (Math.abs(expectedShip - reqShip) > 1) {
          errors.push({
            orderNo,
            type: "ship_mismatch",
            message: `배송비 불일치 ${orderNo}: 정책상 ${expectedShip.toLocaleString()} vs 입금요청 ${reqShip.toLocaleString()}`
          });
        }
      }
    } else {
      // 카페24 결제액 기준: 할인/쿠폰/부분배송을 감안한 후보 금액 중 하나와
      // 일치하면 통과 (할인 부담 주체가 브랜드별로 달라 후보 방식으로 수용).
      const allRows = allRowsByOrder.get(orderNo) || rowsOfOrder;
      const partial = allRows.length > rowsOfOrder.length;
      const sets = partial ? [rowsOfOrder, allRows] : [rowsOfOrder];
      const candidates = new Set();
      for (const rows of sets) {
        const list = sumSales(rows);
        const disc = sumItemDisc(rows);
        const coupon = orderCoupon(rows);
        [list, list - disc, list - coupon, list - disc - coupon].forEach((v) => candidates.add(Math.round(v)));
      }
      const cafeSales = sumSales(rowsOfOrder);
      if (cafeSales && wooofSales && ![...candidates].some((c) => Math.abs(c - wooofSales) <= 1)) {
        const cand = [...candidates].filter((c) => c > 0).sort((a, b) => b - a).map((c) => c.toLocaleString()).join(" / ");
        errors.push({
          orderNo,
          type: "amount_mismatch",
          message: `금액 불일치 ${orderNo}: 입금요청 ${wooofSales.toLocaleString()} — 카페24 기준 후보(정가/할인/쿠폰${partial ? "/부분배송" : ""} 반영): ${cand}`
        });
      } else if (partial) {
        warnings.push(`부분배송 주문 ${orderNo}: 일부 품목만 배송완료 상태입니다 — 정산 포함 범위를 확인하세요.`);
      }
    }
    // 정산서는 품목별 주문번호 단위로 한 줄씩 나와야 한다. 입금요청에 품목
    // 내역이 없는 건(총액만 입력한 경우)은 예전처럼 카페24 품목으로 펼친다 —
    // 한 줄로 접으면 서로 다른 상품이 수량만 합쳐진 채 사라진다.
    const items = sanitizeLineItems(req.lineItems);
    const rawDetail = items.length ? items : explodeOrderRows(rowsOfOrder, wooofSales);
    // 정가 기준 브랜드는 단가표 가격으로 덮어쓴다. 카페24 결제액을 비중대로
    // 쪼갠 값이 아니라 고정 단가가 정산의 진실이다.
    // 단가표 유무도 주문일 기준(오늘 단가표가 비었어도 그때 유효한 줄이 있으면 그 단가로).
    const useCanonHere = priceBasis === "catalog" && canonAt(orderNo).hasCatalog;
    const detail = useCanonHere ? applyCanonPricesToItems(rawDetail, canonAt(orderNo)) : rawDetail;
    if (useCanonHere) {
      for (const it of rawDetail) {
        if (!canonAt(orderNo).match(it.itemName, it.itemCode, it.customVariantCode)) canonMissed.add(String(it.itemName || it.itemCode || "").trim());
      }
    }
    const orderShip = number(req.shippingFee);
    detail.forEach((it, idx) => {
      seq++;
      const saleTotal = number(it.totalSaleAmount, number(it.unitSalePrice) * number(it.quantity));
      const commissionWon = Math.round(saleTotal * (orderRate / 100));
      const unitSale = number(it.unitSalePrice);            // 현재판매가(할인가)
      const original = number(it.originalPrice) || unitSale; // 원판매가(정가)
      const discountRate = original > 0 ? Math.max(0, Number((1 - unitSale / original).toFixed(4))) : 0;
      lines.push({
        // 진짜 품목별 주문번호를 쓴다. 순번으로 지어내면 -02/-03 품목이 전부
        // -01 로 찍혀 원본 주문과 대조가 안 된다.
        itemNo: it.orderItemCode || `${orderNo}-${String(idx + 1).padStart(2, "0")}`,
        name: it.itemName || it.itemCode || "",
        qty: number(it.quantity) || 1,
        consumer: unitSale,
        original,                 // 원판매가(정가) 단가
        discountRate,             // 할인율 (fraction) — 위탁 상세 시트용
        saleTotal,
        ship: idx === 0 ? orderShip : 0,
        refundShip: 0,
        ratePct: orderRate,
        commissionWon,
        supplyAmt: saleTotal - commissionWon,
        payDate: req.paidAt || "",
        optionName: it.optionName || "",
        note: it.note || ""
      });
    });
  }

  if (canonMissed.size) {
    warnings.push(`단가표에 없어 정가 보정을 못 한 품목 ${canonMissed.size}종: ${[...canonMissed].join(", ")} — 카페24 결제액 그대로 계산됐습니다.`);
  }

  // 한 정산 안에서 계약 규칙이 갈렸으면 반드시 드러낸다 — 조용히 섞이면
  // 합계만 보고는 어느 요율이 적용됐는지 알 수 없다.
  if (appliedRules.size > 1) {
    const detail = [...appliedRules.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([validFrom, count]) => {
        const rule = (brand.ruleHistory || []).find((item) => item.validFrom === validFrom);
        const rateText = rule ? `수수료 ${number(rule.commissionRate)}%` : "";
        const shipText = rule?.shippingRule ? ` · ${rule.shippingRule}` : "";
        return `${validFrom}~ (${rateText}${shipText}) ${count}건`;
      })
      .join(" / ");
    warnings.push(`이 정산에 계약 규칙 ${appliedRules.size}개 버전이 적용됐습니다 — ${detail}`);
  }

  const salesTotal = lines.reduce((s, l) => s + l.saleTotal, 0);
  const shipTotal = lines.reduce((s, l) => s + l.ship, 0);
  const refundShipTotal = lines.reduce((s, l) => s + l.refundShip, 0);
  const commissionTotal = lines.reduce((s, l) => s + l.commissionWon, 0);
  const isDebt = settlementType === "prepay_debt";
  const deliveredSupply = isDebt ? salesTotal : salesTotal - commissionTotal;
  const finalAmount = deliveredSupply + shipTotal + refundShipTotal;

  // data3: 은행 출금 대조 — 주문건별 매칭. 정산에 포함된 각 주문의 입금액과
  // 동일한 출금이 브랜드 앞으로 존재하는지 건별 확인한다. 은행 파일이 5~7월 등
  // 여러 달을 담고 있어도 정산월에 한정하지 않고 파일 전체 범위에서 찾는다
  // (배송 후 입금하는 업체는 월 경계를 넘어가기도 하므로).
  let bankMonthTotal = 0;
  if (isConsignment) {
    // 위탁은 계산서 발행 후 익월 말에 입금하므로 이번 정산 시점 통장 내역과
    // 대조할 것이 없다. 은행 대조를 건너뛰고 카페24(배송완료 기준)로만 정산한다.
    warnings.push("위탁 정산은 익월 말 입금이라 은행 출금 대조를 하지 않습니다 (카페24 배송완료 기준으로만 집계).");
  } else if (bankRows.length) {
    const { rows: bankBrand, deposits: bankDeposits, coverage } = bankBrandMovements(bankRows, brand);
    const coverageList = [...coverage].sort();
    const coverageLabel = coverageList.length
      ? (coverageList.length === 1 ? coverageList[0] : `${coverageList[0]}~${coverageList[coverageList.length - 1]}`)
      : "";
    for (const [orderNo] of includedByOrder) {
      const req = reqByOrder.get(orderNo);
      if (!req) continue;
      // 이번에 실제 나가는 금액 = paidAmount(있으면) 또는
      // 업체실입금 − 외상차감 − 기지급(부족분만 이번에 송금).
      const expect = Math.round(number(req.paidAmount) || Math.max(0, number(req.depositAmount) - number(req.creditUsedAmount) - number(req.priorPaidAmount)));
      if (!expect) continue;
      // 파일 전체 범위에서 동일 금액 출금을 찾는다(월 무관).
      const hit = bankBrand.find((r) => !r.used && Math.abs(r.amount - expect) <= 1);
      if (hit) {
        hit.used = true;
        bankMonthTotal += hit.amount;
        continue;
      }
      const paidYm = String(req.paidAt || "").slice(0, 7);
      if (paidYm && coverage.size && !coverage.has(paidYm)) {
        // 입금일이 업로드된 은행 파일 범위 밖 → 오류 아님(다른 달 파일 확인 필요).
        warnings.push(`은행 파일 범위(${coverageLabel}) 밖 입금 추정: ${orderNo} (입금액 ${expect.toLocaleString()}원, 입금일 ${paidYm}) — 해당 기간 은행 내역을 함께 올리면 대조됩니다.`);
      } else {
        errors.push({
          orderNo,
          type: "bank_missing",
          message: `은행 출금 내역 없음: ${orderNo} (입금액 ${expect.toLocaleString()}원)`
        });
      }
    }
    // 입금(환불) 반영: 오입금 환불 등으로 브랜드가 우리에게 돌려준 금액은
    // 순 지급액에서 차감해야 총액이 맞는다. 은행 출금합 = 매칭 출금 − 입금(환불).
    const depositTotal = bankDeposits.reduce((s, r) => s + r.amount, 0);
    if (depositTotal > 0) {
      bankMonthTotal -= depositTotal;
      warnings.push(`브랜드 입금(환불 등) ${bankDeposits.length}건 (합 ${depositTotal.toLocaleString()}원)을 순 출금액에서 차감했습니다 — 오입금 환불 여부를 확인하세요.`);
    }
    // 매칭 안 된 출금을 건별 분류: (a)어떤 주문 입금액과도 안 맞으면 과입금/오입금
    // 의심 → 오류, (b)이번 정산 포함 주문(이미 매칭됨) 금액과 같으면 중복입금 의심
    // → 오류, (c)타 기간 주문 금액과 같으면 정보(경고). 두 번 입금·잘못 입금을
    // 놓치지 않도록 반드시 체크해서 알려준다.
    const allExpects = [];
    for (const req of reqByOrder.values()) {
      const e = Math.round(number(req.paidAmount) || Math.max(0, number(req.depositAmount) - number(req.creditUsedAmount) - number(req.priorPaidAmount)));
      if (e) allExpects.push({ orderNo: String(req.orderNo || "").trim(), expect: e, included: includedByOrder.has(String(req.orderNo || "").trim()) });
    }
    const settlementYm = `${year}-${String(month).padStart(2, "0")}`;
    for (const lw of bankBrand.filter((r) => !r.used)) {
      const info = (lw.date ? `${lw.date} ` : "") + (lw.memo || "").trim();
      // 앞뒤 달 출금은 (배송 후 익월 입금 등) 주문 매칭 용도로만 쓰고, 과입금·중복
      // 체크 대상에서는 제외한다 → 정보 경고만. 과입금/중복 판정은 정산월 내 출금만.
      const inMonth = !lw.ym || lw.ym === settlementYm;
      if (!inMonth) {
        warnings.push(`정산월 밖 출금 ${lw.amount.toLocaleString()}원 (${lw.ym}) — 전월/익월 정산건 추정, 해당 월 정산에서 확인하세요. (${info})`);
        continue;
      }
      const near = allExpects.filter((a) => Math.abs(a.expect - lw.amount) <= 1);
      if (near.some((a) => a.included)) {
        errors.push({ type: "bank_duplicate", message: `중복입금 의심 ${lw.amount.toLocaleString()}원 — ${near.find((a) => a.included).orderNo} 입금액과 동일 (${info})` });
      } else if (near.length) {
        warnings.push(`타 기간 주문 추정 출금 ${lw.amount.toLocaleString()}원 — ${near[0].orderNo} (${info})`);
      } else {
        errors.push({ type: "bank_overpaid", message: `매칭 안 되는 출금 ${lw.amount.toLocaleString()}원 (과입금/오입금 의심) — ${info || "적요 없음"}` });
      }
    }
  } else {
    warnings.push("은행 파일이 업로드되지 않아 출금 대조를 건너뜁니다.");
  }

  // lines는 includedByOrder(Map) 순서 그대로 쌓인다 — 카페24 API가 주문을 최신순
  // (역순)으로 주면 정산서 온라인 시트도 그대로 역순이 된다. 품목별 주문번호가
  // "주문일자-순번-품목순번" 형태라 문자열 오름차순 정렬이 곧 주문일 오름차순 +
  // 같은 주문 안에서는 품목번호 작은 순이 된다.
  lines.sort((a, b) => String(a.itemNo).localeCompare(String(b.itemNo)));

  return {
    needsMapping: false,
    suppliers,
    settlementType,
    rate,
    errors,
    warnings,
    excludedCount,
    cancels,
    lines,
    summary: {
      salesTotal, shipTotal, refundShipTotal, commissionTotal,
      deliveredSupply, finalAmount, bankTotal: bankMonthTotal, orderCount: includedByOrder.size
    }
  };
}

// ---------------------------------------------------------------------------
// NPB (도톤 운영대행) settlement calc engine — pure functions, no I/O.
// Golden-master reproduction gate: scripts/npb_calc_verify.mjs (2/3/4월).
// ---------------------------------------------------------------------------

// One settlement line -> money totals. rate_on_sale (위탁/자사/대리점):
// 매출=salePrice*qty, 공제=round(매출*feeRate), 정산=매출-공제. margin_supply
// (매입, 공급가 고정): 매출=판매가*qty, 정산=공급가*qty, 공제=매출-정산.
// eaPerUnit affects 정가/총수량 only; salePrice is already per order/bundle.
// 채널별 끝자리 처리. 판매처 정산서가 소수로 오는 채널이 있어(스파크펫
// 1,089,049.1 / 공제 381,167.15) 받는 쪽 표와 1원씩 어긋난다. 어느 쪽으로
// 맞출지는 거래처마다 다르므로 채널 설정에서 고른다.
//
// 기본값은 "안 함" 이다 — 켜지 않은 채널은 지금과 똑같이 계산되므로 이미
// 확정한 달의 금액이 설정 추가만으로 달라지지 않는다.
export const NPB_ROUNDING_MODES = [
  { value: "", label: "그대로 (소수 유지)" },
  { value: "round", label: "반올림" },
  { value: "ceil", label: "올림" },
  { value: "floor", label: "내림" }
];

export function npbRound(value, mode) {
  const n = number(value);
  if (!Number.isFinite(n)) return 0;
  if (mode === "round") return Math.round(n);
  if (mode === "ceil") return Math.ceil(n);
  if (mode === "floor") return Math.floor(n);
  return n;
}

export function npbComputeLine(line) {
  const qty = number(line.qty);
  const ea = number(line.eaPerUnit, 1) || 1;
  const mode = String(line.rounding || "");
  const r = (v) => npbRound(v, mode);
  const listTotal = r(line.listAmount != null
    ? number(line.listAmount)
    : number(line.listPrice) * qty * ea);
  if (line.calcType === "margin_supply") {
    const saleTotal = r(line.saleAmount != null ? number(line.saleAmount) : number(line.salePrice) * qty);
    const settleTotal = r(line.settleAmount != null
      ? number(line.settleAmount)
      : number(line.supplyPrice) * qty);
    return { listTotal, saleTotal, feeTotal: saleTotal - settleTotal, settleTotal };
  }
  const saleTotal = r(line.saleAmount != null ? number(line.saleAmount) : number(line.salePrice) * qty);
  // 정산금이 파일에 있으면 공제는 역산한다 — 매출·공제·정산 셋이 서로 안 맞는
  // 정산서가 나가는 것이 가장 나쁜 결과다.
  if (line.settleAmount != null) {
    const settleTotal = r(line.settleAmount);
    return { listTotal, saleTotal, feeTotal: saleTotal - settleTotal, settleTotal };
  }
  // 요율로 낸 공제는 설정이 없어도 원 단위로 떨어뜨린다 (전부터 그랬다).
  const feeTotal = line.feeAmount != null
    ? r(line.feeAmount)
    : (mode ? npbRound(saleTotal * number(line.feeRate), mode)
      : Math.round(saleTotal * number(line.feeRate)));
  return { listTotal, saleTotal, feeTotal, settleTotal: saleTotal - feeTotal };
}

// Rollup over lines (4-step 종합정산). 실판매계=Σ매출; 할인계=정가-실판매;
// 매출계=실판매-공제; 이익=매출계-실비-이월손실. carryOver is the prior month's
// unrecovered net loss carried forward (0 unless a previous month ran negative;
// e.g. 3월 answer key = 매출계-실비-89860 where 89860 is |2월 이익|).
export function npbComputeRollup(lines, logisticsCost, carryOver = 0) {
  let qtyTotal = 0;
  let listTotal = 0;
  let realSaleTotal = 0;
  let feeTotal = 0;
  let shippingTotal = 0;
  for (const line of lines) {
    const computed = npbComputeLine(line);
    qtyTotal += number(line.qty) * (number(line.eaPerUnit, 1) || 1);
    listTotal += computed.listTotal;
    realSaleTotal += computed.saleTotal;
    feeTotal += computed.feeTotal;
    shippingTotal += number(line.shippingAmount);
  }
  const revenueTotal = realSaleTotal - feeTotal;
  const cost = number(logisticsCost);
  const carry = number(carryOver);
  return {
    qtyTotal,
    listTotal,
    shippingTotal,
    // 정가 - 할인 + 배송비 = 최종결제. 할인은 나머지에서 되짚는다 — 파일의
    // 할인 열을 그대로 쓰면 그 열이 없는 채널과 섞여 총계가 어긋난다.
    discountTotal: listTotal + shippingTotal - realSaleTotal,
    realSaleTotal,
    feeTotal,
    revenueTotal,
    logisticsCost: cost,
    carryOver: carry,
    profit: revenueTotal - cost - carry
  };
}

// 실비(운임/물류) = 소형*(택배소형+피킹) + 중대형*(택배중대형+피킹). Unit costs
// are VAT-included documentation values from costConfig.
// 출고 유형별 실비. counts 는 { 유형키: 건수 } 또는 { 유형키: { count, amount } }.
// 용달·퀵처럼 건마다 금액이 다른 유형(manual)은 적어 넣은 금액을 그대로 쓴다.
// 유형 목록이 없는 예전 브랜드는 소형/대형 단가로 자동 구성해 결과가 같다.
export function npbComputeShipping(counts, costConfig) {
  const cfg = costConfig || {};
  const types = Array.isArray(cfg.shipTypes) && cfg.shipTypes.length
    ? cfg.shipTypes
    : [
        { key: "small", label: "소형 출고", freight: number(cfg.smallShip), handling: number(cfg.pickPack) },
        { key: "large", label: "대형 출고", freight: number(cfg.largeShip), handling: number(cfg.pickPack) }
      ];
  const breakdown = types.map((t) => {
    const raw = counts?.[t.key];
    const entry = raw && typeof raw === "object" ? raw : { count: raw };
    const count = number(entry.count);
    const unit = number(t.freight) + number(t.handling);
    const amount = t.manual ? number(entry.amount) : count * unit;
    // VAT 포함 합계로 적는 줄은 공급가/VAT 를 나눠 둔다(공급가 = 합계 / 1.1 반올림).
    const supply = t.vatSplit ? Math.round(amount / 1.1) : null;
    return {
      key: t.key,
      label: t.label || t.key,
      manual: Boolean(t.manual),
      // 합포비처럼 건이 아니라 개수로 세는 항목. 출고 건수 합계에는 넣지 않는다.
      itemCount: Boolean(t.itemCount),
      source: t.source || "",
      unitLabel: t.unitLabel || "건",
      handlingLabel: t.handlingLabel || "",
      // 용달·퀵처럼 건별 사정이 다른 운송은 합계에 넣지 않고 개별 기재한다.
      excludeFromTotal: Boolean(t.excludeFromTotal),
      vatSplit: Boolean(t.vatSplit),
      ...(t.vatSplit ? { supply, vat: amount - supply } : {}),
      count,
      freight: number(t.freight),
      handling: number(t.handling),
      amount
    };
  });
  const counted = breakdown.filter((b) => !b.excludeFromTotal);
  return {
    total: counted.reduce((sum, b) => sum + b.amount, 0),
    countTotal: counted.filter((b) => !b.itemCount).reduce((sum, b) => sum + b.count, 0),
    // 합계에서 뺀 항목도 청구 근거로 남긴다.
    separateTotal: breakdown.filter((b) => b.excludeFromTotal).reduce((sum, b) => sum + b.amount, 0),
    breakdown
  };
}

export function npbComputeLogistics(shipCountSmall, shipCountLarge, costConfig) {
  const cfg = costConfig || {};
  const pickPack = number(cfg.pickPack);
  return number(shipCountSmall) * (number(cfg.smallShip) + pickPack)
    + number(shipCountLarge) * (number(cfg.largeShip) + pickPack);
}

// 이익 3사 분배. Excluded party contributes ratio 0; remaining ratios are
// renormalized so they still sum to 1 (proportional redistribution). Amount is
// ratio*profit with NO rounding (keeps .5 shares).
export function npbComputeProfitSplit(profit, parties) {
  const list = parties || [];
  const activeRatioSum = list
    .filter((party) => !party.excluded)
    .reduce((sum, party) => sum + number(party.ratio), 0);
  return list.map((party) => {
    const ratio = party.excluded || activeRatioSum <= 0
      ? 0
      : number(party.ratio) / activeRatioSum;
    return {
      party: party.party || party.partyName || "",
      ratio,
      amount: ratio * number(profit),
      excluded: Boolean(party.excluded),
      note: party.note || ""
    };
  });
}

// Resolve a parsed line's channel code (which may be the parser dispatch code,
// e.g. "molly") back to the namespace channel config ("emart"). Reverse lookup
// is computed at call time to avoid a module-load TDZ on NPB_PARSER_CHANNEL.
function npbNamespaceChannel(code) {
  for (const [ns, parser] of Object.entries(NPB_PARSER_CHANNEL)) {
    if (parser === code) return ns;
  }
  return code;
}

// 파일명으로 채널을 찾는다. 채널 설정의 filenameKeywords 를 먼저 보고, 없으면
// 채널명·코드로 매칭한다. 화면에서 채널을 추가하면 파서 코드를 고치지 않아도
// 파일명 인식이 따라오게 하는 것이 목적이다.
//
// 한 파일이 여러 채널에 걸릴 수 있다 — "DB_cafe24_영이공구_202605" 는 cafe24 와
// 영이공구 둘 다에 맞는다. 내보내기 파일명이 DB_플랫폼_채널_연월 순서라 뒤쪽이
// 더 구체적인 채널이므로, 나중에 나오는 키워드를 택한다. 잘못 고르면 매출이
// 엉뚱한 채널에 붙으므로 후보를 함께 돌려주어 화면에서 확인할 수 있게 한다.
// macOS 는 한글 파일명을 NFD 로 저장하므로 양쪽 다 NFC 로 맞춘다.
// 영문 키워드는 낱말 경계를 본다. "shopbetters_20260810.csv"(카페24 자사몰
// 내보내기 — shopbetters 는 쇼핑몰 ID다) 가 "betters" 에 걸려 베럴즈 스토어로
// 들어가고 있었다. 한글은 파일명에서 띄어쓰기를 걷어내면 낱말이 붙어 버리므로
// (픽키도기클럽스마트스토어) 경계를 따지지 않고 그대로 포함만 본다.
const ASCII_WORD = /[a-z0-9]/;

function npbKeywordAt(base, key) {
  if (!key) return -1;
  const headBounded = ASCII_WORD.test(key[0]);
  const tailBounded = ASCII_WORD.test(key[key.length - 1]);
  let from = 0;
  for (;;) {
    const at = base.indexOf(key, from);
    if (at < 0) return -1;
    const before = at > 0 ? base[at - 1] : "";
    const after = base[at + key.length] || "";
    const headOk = !headBounded || !ASCII_WORD.test(before);
    const tailOk = !tailBounded || !ASCII_WORD.test(after);
    if (headOk && tailOk) return at;
    from = at + 1;
  }
}

function npbMatchChannels(channels, fileName) {
  const base = String(fileName || "").normalize("NFC").toLowerCase().replace(/\s+/g, "");
  if (!base) return [];
  const hits = [];
  for (const channel of channels || []) {
    if (channel.active === false) continue;
    const keys = [
      ...(Array.isArray(channel.filenameKeywords) ? channel.filenameKeywords : []),
      channel.name,
      channel.code
    ]
      .map((k) => String(k || "").normalize("NFC").toLowerCase().replace(/\s+/g, ""))
      .filter(Boolean);
    let best = null;
    for (const key of keys) {
      const at = npbKeywordAt(base, key);
      if (at < 0) continue;
      if (!best || at > best.at || (at === best.at && key.length > best.length)) {
        best = { at, length: key.length, key };
      }
    }
    if (best) hits.push({ code: channel.code, name: channel.name, ...best });
  }
  hits.sort((a, b) => (b.at - a.at) || (b.length - a.length));
  return hits;
}

// 정산 하나를 계산할 때 쓰는 기준값 묶음 — 실비 단가(costConfig), 채널
// 설정(수수료율·끝자리·계산방식), 상품표 정가.
//
// **확정(발행)한 달은 그때의 기준으로만 계산한다.** 지금까지는 매번 브랜드
// 설정에서 읽었기 때문에, 실비 단가나 수수료율을 고치면 이미 보낸 과거 정산서의
// 금액까지 소급해 달라졌다. 발주서가 발행자 정보를 스냅샷으로 들고 있는 것과
// 같은 방식으로, 확정 시점의 기준을 그 정산에 박아 둔다.
function npbBases(db, settlement) {
  const brand = npbGetBrand(db, settlement.brand);
  const snap = settlement?.bases;
  if (snap && settlement.status === "final") {
    return {
      brand,
      costConfig: snap.costConfig || {},
      channels: Array.isArray(snap.channels) ? snap.channels : [],
      products: Array.isArray(snap.products) ? snap.products : [],
      snapshot: true
    };
  }
  return {
    brand,
    // 실비 단가는 정산월마다 다를 수 있다(periods). 그 달 기준을 고른다.
    costConfig: npbCostConfigForMonth(brand?.costConfig || {}, settlement?.periodMonth),
    channels: (db.npb?.channels || []).filter(
      (c) => !brand || String(c.brandId).toLowerCase() === String(brand.id).toLowerCase()
    ),
    products: (db.npb?.products || []).filter(
      (p) => !brand || npbSameBrand(p.brandId, brand.id)
    ),
    snapshot: false
  };
}

// 확정 시점의 기준을 그대로 떠 둔다. 금액에 닿는 값만 고르지 않고 통째로
// 담는다 — 어느 칸이 금액에 닿는지는 코드가 바뀌면서 달라지고, 그때 스냅샷에
// 빠진 칸이 있으면 조용히 과거가 흔들린다.
function npbSnapshotBases(db, settlement) {
  const live = npbBases(db, { ...settlement, status: "", bases: null });
  return {
    takenAt: now(),
    costConfig: structuredClone(live.costConfig),
    channels: structuredClone(live.channels),
    products: structuredClone(live.products)
  };
}

// 라인에 채널 단가·수수료를 채우고 합계·물류비·이익배분까지 다시 계산한다.
// 업로드와 워크시트 저장이 같은 경로를 쓰도록 함수로 뺐다 — 업로드 후 사람이
// [저장(계산)] 을 눌러야 숫자가 맞는 것이 병목이었다.
// 생략한 값은 저장된 값을 그대로 쓰므로, 인자 없이 불러도 안전하다.
function npbRecompute(db, settlement, opts = {}) {
  const bases = npbBases(db, settlement);
  const brand = bases.brand;
  const costConfig = bases.costConfig;
  const npbChannels = bases.channels;
  const npbProducts = bases.products;
  // 합계만 적는 채널은 줄이 하나여야 한다. 품목 방식으로 쓰다가 합계 방식으로
  // 바꾸면 예전 품목 줄이 그대로 남아, 합계와 함께 두 번 더해진다.
  //
  // 단, 합계 줄이 실제로 있을 때만 품목 줄을 걷어낸다. 합계 방식으로 지정만
  // 해 두고 합계를 아직 안 적은 채널에서 품목 줄까지 버리면 그 채널이 통째로
  // 사라져, 화면의 실시간 합계와 저장된 정산이 조용히 갈린다.
  const summaryOnly = new Set(
    npbChannels.filter((c) => (c.entryMode || "review") === "summary").map((c) => c.code)
  );
  const hasSummaryLine = new Set(
    (settlement.lines || []).filter((line) => line.summary === true).map((line) => line.channel)
  );
  const kept = (settlement.lines || []).filter(
    (line) => !summaryOnly.has(line.channel)
      || !hasSummaryLine.has(line.channel)
      || line.summary === true
  );
  const lines = kept.map(
    (line) => npbEnrichLine(line, npbChannels, npbProducts, settlement.promoRates)
  );
  settlement.lines = lines;
  // 출고 건수는 유형별로 받는다. 예전 정산은 소형/대형 두 값만 갖고 있으므로
  // 그대로 옮겨 담아 결과가 달라지지 않게 한다.
  const counts = opts?.logistics?.counts
    || settlement.logistics?.counts
    || {
      small: number(settlement.logistics?.smallCount),
      large: number(settlement.logistics?.largeCount)
    };
  if (opts?.logistics && !opts.logistics.counts) {
    if (opts.logistics.smallCount !== undefined) counts.small = number(opts.logistics.smallCount);
    if (opts.logistics.largeCount !== undefined) counts.large = number(opts.logistics.largeCount);
  }
  const shipping = npbComputeShipping(counts, costConfig);
  // 실비를 별도 청구하는 브랜드는 정산 이익에서 공제하지 않는다. 금액은 그대로
  // 산출해 청구 근거로 남긴다.
  const billSeparately = costConfig.billSeparately === true;
  const carryOver = number(opts?.carryOver, number(settlement.carryOver));
  const rollup = npbComputeRollup(lines, billSeparately ? 0 : shipping.total, carryOver);
  const parties = settlement.parties && settlement.parties.length
    ? settlement.parties
    : db.npb.defaultProfitSplit || [];
  const profitSplit = npbComputeProfitSplit(rollup.profit, parties);
  const pickPack = number(costConfig.pickPack);
  const byKey = Object.fromEntries(shipping.breakdown.map((b) => [b.key, b]));
  settlement.logistics = {
    counts,
    breakdown: shipping.breakdown,
    countTotal: shipping.countTotal,
    separateTotal: shipping.separateTotal,
    billSeparately,
    // 예전 필드도 함께 남긴다 — 정산서 출력과 과거 데이터가 이 이름을 쓴다.
    smallCount: number(counts.small),
    largeCount: number(counts.large),
    smallShip: number(costConfig.smallShip),
    largeShip: number(costConfig.largeShip),
    pickPack,
    smallTotal: number(byKey.small?.amount),
    largeTotal: number(byKey.large?.amount),
    grandTotal: shipping.total
  };
  settlement.carryOver = carryOver;
  settlement.rollup = rollup;
  settlement.profitSplit = profitSplit;
  if (Array.isArray(opts.inventory)) settlement.inventory = opts.inventory;
  settlement.updatedAt = now();
  return { rollup, logistics: settlement.logistics, profitSplit, inventory: settlement.inventory, billSeparately };
}

// 물류 입출고 원장에서 상품별 입고·출고를 뽑는다. 지금까지는 재고를 손으로
// 적어야 했다 — 파일에 이미 있는 숫자를 다시 옮겨 적는 셈이었다.
// 컬럼명은 WMS 내보내기 기준이며, 없으면 비슷한 이름을 찾는다.
export function npbInventoryFromLogistics(rows, products) {
  const pick = (row, names) => {
    for (const n of names) if (row[n] !== undefined) return row[n];
    const key = Object.keys(row).find((k) => names.some((n) => k.replace(/\s+/g, "").includes(n)));
    return key ? row[key] : undefined;
  };
  // 물류 양식이 둘이다. 입출고 원장은 입고수량·출고수량을 주고, 출고상세는
  // 주문 단위라 주문수량이 곧 출고다. 상품 식별 컬럼 이름도 다르다.
  const match = (row) => {
    const barcode = String(pick(row, ["바코드번호", "재고매칭(1)바코드번호", "바코드"]) ?? "").trim();
    const code = String(pick(row, ["상품코드", "판매처상품코드", "품목코드"]) ?? "").trim().toUpperCase();
    const name = String(pick(row, ["상품명", "재고매칭(1)상품명", "판매처상품명", "품목명"]) ?? "").trim();
    for (const p of products) {
      if (barcode && p.barcode && barcode === String(p.barcode)) return p.id;
      if (code && (p.skuCodes || []).some((sku) => code.startsWith(String(sku).toUpperCase()))) return p.id;
    }
    // 바코드·코드가 비면 이름으로 찾는다. 판매내역과 같은 매칭기를 쓴다 —
    // 여기서만 단순 비교(`name.includes(k)`)를 하고 있었는데, 픽키처럼
    // 키워드가 중첩 배열(AND/OR)인 브랜드는 한 건도 못 잡았고 제외 키워드도
    // 안 봐서 45g 출고가 180g 으로 붙을 수 있었다.
    return npbMatchProduct(name, products)?.id || "";
  };

  // 출고상세(셀메이트 ord_ordList)는 판매처 기준 주문수량과 별개로 실제로 빠진
  // 재고를 재고매칭(1~4) 칸에 적는다. 5팩 주문은 주문수량 1, 재고매칭 5다.
  // 세트는 칸마다 다른 상품이다. 칸을 각각 한 줄로 펼쳐 센다.
  const expand = (row) => {
    if (row["재고매칭(1)주문수량"] === undefined) return [row];
    const slots = [];
    for (let n = 1; n <= 4; n++) {
      const qty = row[`재고매칭(${n})주문수량`];
      if (qty === undefined || String(qty).trim() === "") continue;
      slots.push({
        바코드번호: row[`재고매칭(${n})바코드번호`] ?? "",
        상품명: row[`재고매칭(${n})상품명`] ?? "",
        주문수량: qty
      });
    }
    // 재고매칭이 비면 셀메이트가 재고 상품을 못 붙인 주문이다. 판매처
    // 주문수량으로 세면 5팩이 1개로 들어가니, 세지 않고 확인 대상으로 띄운다.
    if (!slots.length) {
      const name = String(row["판매처상품명"] ?? "").trim();
      unmatched.add(name ? `${name} (재고매칭 없음)` : "재고매칭 없는 주문");
    }
    return slots;
  };

  const totals = new Map();
  const unmatched = new Set();
  for (const row of (rows || []).flatMap((r) => (r && typeof r === "object" ? expand(r) : []))) {
    const inbound = number(pick(row, ["입고수량"]));
    const hasLedger = pick(row, ["입고수량"]) !== undefined || pick(row, ["출고수량"]) !== undefined;
    const outbound = hasLedger
      ? number(pick(row, ["출고수량"]))
      : number(pick(row, ["주문수량", "수량"]));
    if (!inbound && !outbound) continue;
    const id = match(row);
    if (!id) {
      const name = String(pick(row, ["상품명", "재고매칭(1)상품명", "판매처상품명", "품목명"]) ?? "").trim();
      if (name) unmatched.add(name);
      continue;
    }
    const cur = totals.get(id) || { inbound: 0, outbound: 0 };
    cur.inbound += inbound;
    cur.outbound += outbound;
    totals.set(id, cur);
  }
  return { totals, unmatched: [...unmatched] };
}

// 3PL 출고내역을 송장(=박스) 단위로 묶어 실비 항목별 수량을 센다.
//
// - 박스단위 출고: 송장 안에 박스 입수(boxUnits) 이상인 상품이 있으면 그
//   송장은 박스로 센다. 상품별 ceil(수량 / 입수) 를 더한다. 합포비 없음.
// - 그 밖의 송장은 일반 택배 1건이고, 재고 수량이 2개 이상이면 1개를 넘는
//   수량만큼 합포비를 센다.
// 재고 수량은 입출고 재고 집계와 같은 규칙(재고매칭 칸)으로 센다. 정산월이
// 주어지면 다른 달 출고 행은 뺀다.
export function npbCountParcels(rows, products, boxUnits, month = "") {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r === "object");
  const sizeOf = (name) => {
    const hit = (boxUnits || []).find((b) => b?.keyword && String(name || "").includes(b.keyword));
    return hit ? number(hit.units) : 0;
  };
  const names = new Map((products || []).map((p) => [p.id, p.name]));
  // 송장 칸 이름이 양식마다 조금씩 다르다("운송장 번호" 등). 공백을 빼고 찾는다.
  const invoiceCol = (row) => Object.keys(row).find((k) => /송장번호/.test(k.replace(/\s+/g, "")));
  const hasInvoiceCol = list.some((row) => invoiceCol(row));
  const groups = new Map();
  let skippedOtherMonth = 0;
  let skippedUnshipped = 0;
  list.forEach((row, i) => {
    const m = npbLogisticsRowMonth(row);
    if (month && m && m !== month) { skippedOtherMonth++; return; }
    const col = invoiceCol(row);
    const invoice = col ? String(row[col] ?? "").trim() : "";
    // 송장이 없거나(송장 칸이 있는 양식) 출고상세인데 출고일시가 없으면 아직
    // 안 나간 주문이다 — 건수·합포비에 넣지 않는다.
    if ((hasInvoiceCol && !invoice) || (row["재고매칭(1)주문수량"] !== undefined && !m)) {
      skippedUnshipped++;
      return;
    }
    const key = invoice
      || String(row["주문번호"] ?? row["판매처주문번호"] ?? "").trim()
      || `#${i}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });
  let parcels = 0;
  let boxes = 0;
  let boxParcels = 0;
  let extraUnits = 0;
  const unmatched = new Set();
  for (const groupRows of groups.values()) {
    const { totals, unmatched: miss } = npbInventoryFromLogistics(groupRows, products);
    miss.forEach((name) => unmatched.add(name));
    const items = [...totals.entries()].map(([id, t]) => ({ qty: t.outbound, size: sizeOf(names.get(id)) }));
    const isBox = items.some((it) => it.size && it.qty >= it.size);
    if (isBox) {
      boxParcels++;
      boxes += items.reduce((sum, it) => sum + (it.size ? Math.ceil(it.qty / it.size) : 0), 0);
      continue;
    }
    parcels++;
    const units = items.reduce((sum, it) => sum + it.qty, 0);
    extraUnits += Math.max(0, units - 1);
  }
  return { parcels, boxes, boxParcels, extraUnits, skippedOtherMonth, skippedUnshipped, unmatched: [...unmatched] };
}

// 입출고 행이 어느 달 것인지. 입출고 원장은 입출고일자, 출고상세는 출고일시를
// 본다. 주문일자는 쓰지 않는다 — 말일 주문이 다음 달에 나가면 재고는 다음 달에
// 빠진다. 날짜를 못 찾으면 "" 이고, 그 행은 거르지 않는다.
export function npbLogisticsRowMonth(row) {
  for (const key of ["입출고일자", "주문상품출고일시", "발송일자", "출고일자"]) {
    const m = String(row?.[key] ?? "").trim().match(/^(\d{4})[-./](\d{1,2})/);
    if (m) return `${m[1]}-${m[2].padStart(2, "0")}`;
  }
  return "";
}

// 셀메이트는 같은 내역을 CSV 로도, 진짜 엑셀(.xls/.xlsx)로도 내려준다.
// 확장자만 믿지 않고 파일 앞부분(OLE/ZIP 서명)도 본다.
export function npbIsSpreadsheetUpload(fileName, buffer) {
  const head = buffer.subarray(0, 4).toString("hex");
  if (head === "d0cf11e0" || head === "504b0304") return true;
  return /\.(xlsx|xlsm|xls)$/i.test(String(fileName || ""));
}

// 출고내역 파일에서 출고 건수를 센다.
//
// 한 출고(=한 송장)에 상품이 여러 개면 행도 여러 개다. 그래서 행을 세면 안 되고
// 송장번호를 세야 한다. 5월 3PL 파일은 209행이지만 실제 출고는 152건이었다.
// 송장번호 칸이 없는 양식은 주문번호로, 그것도 없으면 행 수로 되돌린다 —
// 어느 기준으로 셌는지 함께 돌려주어 화면에서 확인하고 고칠 수 있게 한다.
export function npbCountShipments(rows) {
  const pick = (row, names) => {
    for (const n of names) if (row[n] !== undefined && String(row[n]).trim()) return row[n];
    const key = Object.keys(row).find((k) => {
      const flat = k.replace(/\s+/g, "");
      return names.some((n) => flat.includes(n)) && String(row[k]).trim();
    });
    return key ? row[key] : undefined;
  };
  const bases = [
    { key: "invoice", label: "송장번호", names: ["송장번호", "운송장번호", "운송장"] },
    { key: "order", label: "주문번호", names: ["주문번호", "주문No", "orderNo"] }
  ];
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : [];
  for (const basis of bases) {
    const seen = new Set();
    for (const row of list) {
      const value = String(pick(row, basis.names) ?? "").trim();
      if (value) seen.add(value);
    }
    if (seen.size) return { count: seen.size, basis: basis.key, basisLabel: basis.label, rowCount: list.length };
  }
  return { count: list.length, basis: "row", basisLabel: "행 수", rowCount: list.length };
}

// 실제로 빠진 재고 수량. 판매처가 묶음으로 팔면 주문 한 건이 낱개 여러 개다 —
// 3팩 33건은 재고에서 99개가 빠진다. 재고매칭의 배수가 여기서 쓰인다.
function npbSoldPieces(settlement, productId) {
  let total = 0;
  for (const line of settlement.lines || []) {
    if (line.productKey !== productId) continue;
    total += number(line.qty) * Math.max(1, number(line.multiplier, 1));
  }
  return total;
}

// 전월 마감재고를 이번 달 기초로 이월한다. 첫 달만 손으로 넣으면 그 뒤로는
// 이어진다.
function npbPriorClosing(db, settlement) {
  const list = (db.npb.settlements || [])
    .filter((s) => s.brand === settlement.brand && s.periodMonth < settlement.periodMonth)
    .sort((a, b) => String(b.periodMonth).localeCompare(String(a.periodMonth)));
  const prior = list[0];
  if (!prior) return new Map();
  return new Map((prior.inventory || []).map((r) => [r.productKey, number(r.closing)]));
}

// 실비 청구서. 26년 6월분부터 운임/광고 실비를 매출에 합치지 않고 따로
// 발행하기로 했다 — 공헌이익을 볼 때 계정별로 갈라 보기 위해서다. 그래서
// 정산서에서는 빼고, 여기서 청구서를 따로 만들어 입금까지 확인한다.
const NPB_INVOICE_TYPES = {
  logistics: { label: "운임/물류 실비", account: "운반비" },
  ad: { label: "광고홍보 실비", account: "광고선전비" }
};

// 정산 월 기준 익월 말일. 계산서 발행(신고) 기준일도 같은 날짜를 쓴다.
function npbNextMonthEnd(periodMonth) {
  const match = String(periodMonth || "").match(/(\d{4})[.\-/](\d{1,2})/);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  // Date(y, m+1, 0) = (m+1)월의 마지막 날. month 는 1-based 이므로 그대로 넘긴다.
  const end = new Date(Date.UTC(year, month + 1, 0));
  return end.toISOString().slice(0, 10);
}

function npbBuildInvoice(db, settlement, type) {
  // 실비 청구서도 확정 시점의 단가로 그려야 한다. 단가표가 그대로 실려 나가는
  // 문서라, 설정을 고친 뒤 다시 받으면 이미 보낸 청구서와 숫자가 갈린다.
  const invoiceBases = npbBases(db, settlement);
  const brand = invoiceBases.brand;
  const meta = NPB_INVOICE_TYPES[type];
  if (!meta) throw new Error("알 수 없는 청구 유형입니다.");
  const items = [];
  // 운임/물류는 청구서 양식이 따로 있다 — 비용집계 표, 3PL 단가표, 메모, 그리고
  // 올린 출고내역 원본까지 한 파일에 담는다. 값은 전부 브랜드 설정에서 온다.
  let logisticsSheet = null;
  if (type === "logistics") {
    const cfg = invoiceBases.costConfig;
    const breakdown = settlement.logistics?.breakdown || [];
    for (const row of breakdown) {
      if (!number(row.count) && !number(row.amount)) continue;
      items.push({
        label: row.label,
        count: number(row.count),
        unit: row.manual ? 0 : number(row.freight) + number(row.handling),
        amount: number(row.amount),
        note: row.manual
          ? (row.vatSplit && number(row.amount)
            ? `건별 실비 · 공급가 ${Math.round(number(row.amount) / 1.1).toLocaleString()} + VAT ${(number(row.amount) - Math.round(number(row.amount) / 1.1)).toLocaleString()}`
            : "건별 실비")
          : row.handlingLabel && !number(row.freight)
            ? `${row.handlingLabel} ${number(row.handling).toLocaleString()} × ${number(row.count).toLocaleString()}${row.unitLabel || "건"}`
            : `운임 ${number(row.freight).toLocaleString()} + 부자재/피킹 ${number(row.handling).toLocaleString()}`
      });
    }
    // 합계는 3PL·본사만 센다. 용달/퀵은 건마다 사정이 달라 개별기재하고,
    // 마지막 청구액에서 더한다.
    const counted = breakdown.filter((row) => !row.excludeFromTotal);
    // 금액이 0 이어도 줄은 남긴다. 양식이 달마다 같은 자리에 같은 항목을 갖고
    // 있어야 지난달과 나란히 놓고 볼 수 있다.
    const separate = breakdown.filter((row) => row.excludeFromTotal);
    const subtotal = counted.reduce((sum, row) => sum + number(row.amount), 0);
    const separateTotal = separate.reduce((sum, row) => sum + number(row.amount), 0);
    logisticsSheet = {
      title: cfg.invoiceTitle || "운송/물류 내역 확인 & 청구서",
      issuerName: cfg.issuerName || "",
      paymentTerms: cfg.paymentTerms || "",
      basisLabel: cfg.basisLabel || "운송장번호 발행 기준",
      rows: counted.map((row) => ({
        label: row.label,
        count: number(row.count),
        freight: number(row.freight),
        handling: number(row.handling),
        amount: number(row.amount)
      })),
      separateRows: separate.map((row) => ({
        label: row.label, count: number(row.count), amount: number(row.amount)
      })),
      // 합포비는 개수라 출고 건수 합계에 넣지 않는다.
      countTotal: counted.filter((row) => !row.itemCount).reduce((sum, row) => sum + number(row.count), 0),
      subtotal,
      separateTotal,
      billed: subtotal + separateTotal,
      priceTable: Array.isArray(cfg.threePlTable) ? cfg.threePlTable : [],
      footnotes: Array.isArray(cfg.invoiceFootnotes) ? cfg.invoiceFootnotes : [],
      memos: Array.isArray(cfg.invoiceNotes) ? cfg.invoiceNotes : [],
      // 올린 파일 그대로. 출고 유형마다 시트 한 장씩 나간다 — 파일을 안 올린
      // 유형도 빈 장으로 둔다. 장이 통째로 없으면 안 올린 것인지 0건인지
      // 구분이 안 된다.
      // 박스단위·합포비는 3PL 파일에서 함께 센 값이라 따로 올린 파일이 없다.
      sources: breakdown.filter((row) => !row.source).map((row) => {
        const file = (settlement.shipFiles || {})[row.key] || {};
        return {
          shipType: row.key,
          // 시트 이름에는 / 를 못 쓴다.
          label: String(row.label || row.key).replace(/[\\/*?:[\]]/g, " ").trim(),
          fileName: file.fileName || "",
          basisLabel: file.basisLabel || "",
          autoCount: number(file.autoCount),
          rows: Array.isArray(file.rows) ? file.rows : []
        };
      })
    };
  } else {
    for (const item of settlement.adCost?.items || []) {
      items.push({ label: item.medium, count: 0, unit: 0, amount: number(item.amount), note: item.period || "" });
    }
  }
  const cfg = invoiceBases.costConfig;
  const total = items.reduce((sum, item) => sum + number(item.amount), 0);
  return {
    id: crypto.randomBytes(8).toString("hex"),
    brand: settlement.brand,
    brandName: brand?.name || settlement.brand,
    businessName: brand?.businessName || "",
    settlementKey: settlement.key,
    periodMonth: settlement.periodMonth,
    type,
    typeLabel: meta.label,
    account: meta.account,
    title: `${meta.label} 청구서 (${settlement.periodMonth})`,
    issuerName: cfg.issuerName || "",
    paymentTerms: cfg.paymentTerms || "",
    sheetUrl: type === "ad" ? (settlement.adCost?.sheetUrl || cfg.adCostSheetUrl || "") : "",
    sheetTabs: type === "ad" && Array.isArray(cfg.adSheetTabs) ? cfg.adSheetTabs : [],
    items,
    // 총액은 3PL·본사 합계, 청구액은 거기에 용달/퀵을 더한 값이다.
    logisticsSheet,
    total: logisticsSheet ? logisticsSheet.billed : total,
    subtotal: logisticsSheet ? logisticsSheet.subtotal : total,
    issuedAt: now(),
    dueDate: npbNextMonthEnd(settlement.periodMonth),
    paidAt: "",
    paidAmount: 0,
    note: ""
  };
}

// 광고비는 구글시트에 누적된다. 공개 링크의 CSV 내보내기를 읽으므로 별도
// 인증이 필요 없다. 정산에는 넣지 않고 별도 청구 근거로만 쓴다.
export function npbAdCostCsvUrl(sheetUrl) {
  const id = String(sheetUrl || "").match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/)?.[1];
  return id ? `https://docs.google.com/spreadsheets/d/${id}/export?format=csv` : "";
}

// 기간 셀은 첫 행에만 있고 이후 매체 행은 비어 있다 — 마지막 기간을 물려 쓴다.
// 셀메이트 재고조회(stk_stockList) CSV. 헤더:
//   공급처 | 바코드번호 | 상품명 | 옵션명 | 대표판매가 | 원가 | 현재재고 | 재고금액 | 박스당수량
// 바코드가 "8-809990970025" 처럼 첫 자리 뒤에 하이픈이 붙어 나오므로 숫자만
// 남겨 우리 상품표의 바코드와 맞춘다. 열 순서는 믿지 않고 헤더 이름으로 찾는다.
export function npbParseStockCsv(csvText) {
  const rows = parseCsv(String(csvText || "")).filter((r) => r.some((c) => String(c || "").trim()));
  if (!rows.length) return { items: [], warnings: ["빈 파일입니다."] };
  const header = rows[0].map((c) => String(c || "").trim());
  const find = (...names) => header.findIndex(
    (label) => names.some((want) => label.replace(/\s/g, "") === want)
  );
  const ci = {
    barcode: find("바코드번호", "바코드"),
    name: find("상품명"),
    stock: find("현재재고", "재고수량", "재고"),
    cost: find("원가")
  };
  const warnings = [];
  if (ci.barcode < 0) warnings.push("바코드번호 열을 찾지 못했습니다.");
  if (ci.stock < 0) warnings.push("현재재고 열을 찾지 못했습니다.");
  if (ci.barcode < 0 || ci.stock < 0) return { items: [], warnings };
  const items = [];
  for (const row of rows.slice(1)) {
    const barcode = String(row[ci.barcode] ?? "").replace(/\D/g, "");
    if (!barcode) continue;
    items.push({
      barcode,
      name: ci.name >= 0 ? String(row[ci.name] ?? "").trim() : "",
      stock: number(String(row[ci.stock] ?? "").replace(/,/g, "")),
      cost: ci.cost >= 0 ? number(String(row[ci.cost] ?? "").replace(/,/g, "")) : null
    });
  }
  return { items, warnings };
}

export function npbParseAdCost(csvText, periodMonth) {
  const rows = parseCsv(String(csvText || ""));
  const want = String(periodMonth || "").replace(/-/g, ".");
  const items = [];
  let current = "";
  for (const row of rows.slice(1)) {
    const period = String(row[0] || "").trim();
    if (period) current = period;
    const medium = String(row[1] || "").trim();
    const amount = number(String(row[2] || "").replace(/,/g, ""));
    if (!medium || !current) continue;
    // "2026.04.01~2026.04.30" 에서 앞쪽 연·월만 본다.
    const month = current.match(/(\d{4})[.\-\/](\d{1,2})/);
    if (!month) continue;
    const key = `${month[1]}.${String(Number(month[2])).padStart(2, "0")}`;
    if (want && key !== want) continue;
    items.push({ period: current, medium, amount });
  }
  return { items, total: items.reduce((sum, i) => sum + i.amount, 0) };
}

// 판매처마다 상품명이 다르다. 파서가 못 알아본 이름은 버리지 않고 여기서
// 다시 맞춰본다 — 먼저 사람이 지정해둔 별칭, 그다음 상품표 키워드.
// 그래도 모르면 사람이 한 번 지정하고, 그 지정이 별칭으로 저장돼 다음부터는
// 자동으로 인식된다.
// 정산 key 는 DOTEON_202606 처럼 대문자를 쓰고 상품·채널은 소문자 id 를 쓴다.
// 브랜드를 가릴 때는 항상 이걸로 비교한다 — 대소문자가 갈리면 상품표도 별칭도
// 빈 목록이 되어 아무것도 매칭되지 않는다.
function npbSameBrand(a, b) {
  return String(a ?? "doteon").trim().toLowerCase() === String(b ?? "doteon").trim().toLowerCase();
}

function npbNormalizeName(value) {
  return String(value || "").normalize("NFC").toLowerCase().replace(/\s+/g, "");
}

// 판매처마다 묶음을 다르게 부른다. 스마트스토어는 "(3팩/15개입)", 카페24는
// "(수량=3개)", B2B는 "x 3개묶음", 쿠팡은 SKU명 꼬리에 "45g 3개" 로 적는다.
// 어느 표현이든 "3개" 로 떨어뜨린다.
const NPB_TIER_PATTERNS = [
  /(\d+)\s*팩/,
  /수량\s*=\s*(\d+)\s*개/,
  /[x×]\s*(\d+)\s*개\s*묶음/,
  /(\d+)\s*박스/,
  /\d+\s*g\s*(\d+)\s*개(?!입)/
];

function npbGuessTier(sourceName, product) {
  const text = String(sourceName || "");
  const tiers = product?.packTiers || [];
  for (const pattern of NPB_TIER_PATTERNS) {
    const hit = text.match(pattern);
    if (!hit) continue;
    const want = `${Number(hit[1])}개`;
    const tier = tiers.find((t) => t.tier === want);
    if (tier) return tier.tier;
    // 상품표에 없는 묶음(주문마다 만드는 대량 옵션)도 개수는 살린다.
    // 정가는 낱개 정가 × 개수로 되짚는다.
    if (Number(hit[1]) > 1) return want;
  }
  // 묶음 수 대신 총 알 수만 적는 곳도 있다 — "15P", "총 50개입". 한 팩에 몇
  // 알인지 알면 되짚을 수 있다 (45g = 5알, 180g = 20알).
  const per = number(product?.piecesPerUnit);
  if (per > 0) {
    const pieces = text.match(/(\d+)\s*(?:개입|p\b|P\b)/);
    if (pieces) {
      const want = `${Number(pieces[1]) / per}개`;
      const tier = tiers.find((t) => t.tier === want);
      if (tier) return tier.tier;
    }
  }
  return tiers[0]?.tier || "";
}

// 키워드 하나는 문자열(반드시 포함) 이거나 배열(그중 하나만 있으면 됨) 이다.
// 판매처가 같은 상품을 "45g", "5개입", "3팩" 으로 제각기 부르기 때문에
// 하나만 요구하면 절반이 안 잡히고, 전부 요구하면 아무것도 안 잡힌다.
function npbKeywordHit(norm, keyword) {
  const list = Array.isArray(keyword) ? keyword : [keyword];
  return list.some((k) => k && norm.includes(npbNormalizeName(k)));
}

export function npbMatchProduct(sourceName, products) {
  const norm = npbNormalizeName(sourceName);
  if (!norm) return null;
  // 후보가 하나로 좁혀질 때만 채택한다 — 맛이나 용량을 못 가르면 임의로
  // 고르지 않고 사람에게 넘긴다.
  const hits = products.filter((p) => {
    const keywords = p.nameKeywords || [];
    if (!keywords.length) return false;
    if (!keywords.every((k) => npbKeywordHit(norm, k))) return false;
    // 치킨은 이름에 맛이 안 적힌다 — 비건 표시가 없는 것이 치킨이다.
    return !(p.excludeKeywords || []).some((k) => npbKeywordHit(norm, k));
  });
  return hits.length === 1 ? hits[0] : null;
}

// 상품이 아닌 부대비용 줄. 네이버 결제정산은 배송비를 상품과 같은 표에 섞어
// 준다 — 상품이 아니라고 버리면 배송비 매출이 통째로 빠진다(6월 231,000원).
const NPB_COST_CATEGORIES = [
  { match: ["배송비", "배송료", "운임"], category: "shipping", label: "배송비" }
];

function npbCostCategory(sourceName) {
  const norm = npbNormalizeName(sourceName);
  if (!norm) return null;
  return NPB_COST_CATEGORIES.find((c) => c.match.some((m) => norm.startsWith(npbNormalizeName(m)))) || null;
}

// 매칭은 두 단계다 (셀메이트 방식).
//
//   1. 상품명매칭 — 판매처상품명(+옵션) 이 어느 기본 SKU 인가
//   2. 재고매칭   — 그 한 건이 기본 SKU 를 몇 개 빼는가 (주문수량 × 배수)
//
// 이렇게 나누면 "3팩", "x 3개묶음", "15P", "(3팩/15개입)" 이 전부 같은 규칙
// 하나로 정리된다. 이름에서 묶음 수를 정규식으로 알아맞히려던 방식은 판매처가
// 이름을 바꾸면 바로 깨졌고, 조합형(치킨2+고구마1)은 아예 표현할 수 없었다.
//
// 별칭 하나가 기본 SKU 여럿을 가리킬 수 있다:
//   targets: [{ productId: "pb45_chicken", multiplier: 2 },
//             { productId: "pb45_vegan",   multiplier: 1 }]
function npbTierMultiplier(tier) {
  const n = Number(String(tier || "").match(/^(\d+)\s*개/)?.[1] || 0);
  return n > 0 ? n : 1;
}

function npbAliasTargets(alias) {
  const list = Array.isArray(alias?.targets) ? alias.targets.filter((t) => t && t.productId) : [];
  if (list.length) {
    return list.map((t) => ({
      productId: String(t.productId),
      multiplier: Math.max(1, number(t.multiplier, 1))
    }));
  }
  // 예전 별칭(productId + tier)은 tier 의 숫자를 배수로 읽는다.
  if (alias?.productId) {
    return [{ productId: String(alias.productId), multiplier: npbTierMultiplier(alias.tier) }];
  }
  return [];
}

// 한 판매처 줄이 기본 SKU 여럿으로 갈릴 때 금액을 나눈다. 무게는 그 SKU 가
// 차지하는 정가 몫(낱개정가 × 배수)이다.
function npbSplitMoney(money, share) {
  if (!money || share >= 1) return money;
  const out = {};
  for (const [key, value] of Object.entries(money)) {
    if (value == null) continue;
    out[key] = Math.round(number(value) * share);
  }
  return out;
}

function npbLineFromTarget(line, target, product, share, sourceName, savedUnitPrice) {
  const multiplier = Math.max(1, number(target.multiplier, 1));
  // 이 판매처 상품 한 건의 기준가. 기본은 낱개정가 × 배수이고, 묶음 할인이
  // 있으면 검수표에서 고친다.
  const listPrice = number(product?.listPrice) * multiplier;
  const label = `${product?.name || target.productId}${multiplier > 1 ? ` × ${multiplier}` : ""}`;
  return {
    ...line,
    productKey: target.productId,
    multiplier,
    // 배수를 그대로 tier 로 적는다. 1배를 빈 문자열로 두면 워크시트가 이 줄을
    // "어느 묶음에도 안 맞는 줄" 로 보고 다른 묶음 칸까지 같은 수량을 끌어간다.
    tier: `${multiplier}개`,
    label,
    sourceName,
    listPrice,
    // 지난달 확정 때 사람이 정한 기준가. 있으면 그게 기본값이 된다.
    savedUnitPrice: savedUnitPrice != null && share >= 1 ? number(savedUnitPrice) : undefined,
    money: npbSplitMoney(line.money, share),
    amounts: share >= 1 ? line.amounts : undefined
  };
}

// 매칭 규칙을 찾는 열쇠. 판매처가 상품코드를 주면 그게 가장 안정적이다 —
// 이름은 판매처가 언제든 바꾸지만 코드는 그대로다. 코드가 없는 자료(오프라인
// 행사 등)만 이름+옵션으로 잡는다.
function npbAliasKeys(line, channelCode) {
  const ch = String(channelCode || "").toLowerCase();
  const code = String(line.raw?.code || "").trim().toLowerCase();
  const name = npbNormalizeName(line.raw?.sourceName || line.label || "");
  const keys = [];
  if (code) keys.push(`${ch}::code::${code}`);
  if (name) keys.push(`${ch}::name::${name}`);
  // 채널을 안 가리던 시절에 저장된 규칙도 계속 읽는다.
  if (name) keys.push(`::name::${name}`);
  return keys;
}

function npbAliasIndex(aliases) {
  const map = new Map();
  for (const alias of aliases || []) {
    const ch = String(alias.channel || "").toLowerCase();
    const code = String(alias.sourceCode || "").trim().toLowerCase();
    const name = npbNormalizeName(alias.sourceName);
    if (code) map.set(`${ch}::code::${code}`, alias);
    if (name) map.set(`${ch}::name::${name}`, alias);
  }
  return map;
}

function npbResolveLines(lines, products, aliases, channelCode = "") {
  const index = npbAliasIndex(aliases);
  const productById = new Map((products || []).map((p) => [p.id, p]));
  const byBarcode = new Map(
    (products || []).filter((p) => p.barcode).map((p) => [String(p.barcode).trim(), p])
  );
  const resolved = [];
  const unresolved = new Map();

  const emit = (line, targets, sourceName, savedUnitPrice) => {
    const weights = targets.map((t) =>
      Math.max(1, number(productById.get(t.productId)?.listPrice, 1)) * Math.max(1, number(t.multiplier, 1))
    );
    const totalWeight = weights.reduce((sum, w) => sum + w, 0) || targets.length;
    targets.forEach((target, i) => {
      resolved.push(npbLineFromTarget(
        line, target, productById.get(target.productId), weights[i] / totalWeight, sourceName, savedUnitPrice
      ));
    });
  };

  for (const line of lines || []) {
    if (line.productKey) {
      resolved.push(line);
      continue;
    }
    const sourceName = line.raw?.sourceName || line.tier || line.label || "";
    const cost = npbCostCategory(sourceName);
    if (cost) {
      resolved.push({ ...line, productKey: "", category: cost.category, label: cost.label, tier: "" });
      continue;
    }

    // 1) 우리 바코드가 그대로 실려 오면 규칙이 필요 없다.
    const barcode = String(line.raw?.barcode || "").trim().split(".")[0];
    const byCode = barcode ? byBarcode.get(barcode) : null;
    if (byCode) {
      emit(line, [{ productId: byCode.id, multiplier: 1 }], sourceName);
      continue;
    }

    // 2) 저장된 규칙. 같은 판매처에서 코드나 이름이 같으면 그대로 넘어간다.
    let alias = null;
    for (const key of npbAliasKeys(line, channelCode)) {
      alias = index.get(key);
      if (alias) break;
    }
    if (alias?.ignore) continue;
    if (alias) {
      const targets = npbAliasTargets(alias);
      if (targets.length) { emit(line, targets, sourceName, alias.unitPrice); continue; }
    }

    // 2.5) 우리 상품코드(SKU)가 그대로 실려 오면 규칙 없이 맞는다 — 거래관리
    //      거래명세서가 그렇다. 사람이 정한 별칭(2)보다는 뒤에 둔다.
    const rawCode = String(line.raw?.code || "").trim().toUpperCase();
    const bySku = rawCode
      ? (products || []).find((p) =>
          (p.skuCodes || []).some((sku) => sku && rawCode.startsWith(String(sku).toUpperCase())))
      : null;
    if (bySku) {
      emit(line, [{ productId: bySku.id, multiplier: 1 }], sourceName);
      continue;
    }

    // 3) 규칙이 없으면 사람에게 넘긴다. 이름 키워드로 짐작한 값은 화면의
    //    기본 선택으로만 쓴다 — 조용히 적용하면 틀려도 알아챌 수가 없다.
    const guess = npbMatchProduct(sourceName, products);
    const key = npbNormalizeName(sourceName) + "::" + String(line.raw?.code || "");
    const cur = unresolved.get(key) || {
      sourceName,
      sourceCode: String(line.raw?.code || "").trim(),
      option: line.raw?.option || "",
      qty: 0,
      suggestion: guess
        ? { productId: guess.id, multiplier: npbTierMultiplier(npbGuessTier(sourceName, guess)) }
        : null
    };
    cur.qty += number(line.qtyEa ?? line.qty);
    unresolved.set(key, cur);
  }
  return { resolved, unresolved: [...unresolved.values()] };
}

// 열 매핑 학습. 자동 추정이 틀린 채널은 화면에서 한 번 고치면 그 매핑이
// 채널에 남아 다음 달 파일부터 그대로 적용된다. 파서가 숫자 열을 머리글
// 이름과 함께 전부 넘겨 주므로, 다시 올리지 않아도 되짚어 계산할 수 있다.
const NPB_MONEY_ROLES = ["list", "sale", "discount", "shipping", "fee", "settle"];

function npbColumnMapKey(brand, channelCode) {
  return `${String(brand || "").toLowerCase()}::${String(channelCode || "").toLowerCase()}`;
}

function npbSanitizeColumnMap(raw) {
  const out = {};
  for (const role of NPB_MONEY_ROLES) {
    const value = raw?.[role];
    if (value === undefined) continue;
    // 빈 문자열은 "이 역할은 파일에서 쓰지 않음" 이라는 뜻이다.
    out[role] = String(value || "").trim();
  }
  return out;
}

function npbApplyColumnMap(lines, map) {
  if (!map || !Object.keys(map).length) return lines;
  return lines.map((line) => {
    const amounts = line.amounts || {};
    const money = { ...(line.money || {}) };
    for (const [role, label] of Object.entries(map)) {
      if (!label) { delete money[role]; continue; }
      if (amounts[label] !== undefined) money[role] = amounts[label];
      else delete money[role];
    }
    return { ...line, money };
  });
}

function npbDetectChannelFromName(channels, fileName) {
  return npbMatchChannels(channels, fileName)[0]?.code || "";
}

function npbFindChannel(channels, code) {
  const want = String(code || "").trim().toLowerCase();
  if (!want) return null;
  const list = channels || [];
  const canonical = npbNamespaceChannel(want);
  return (
    list.find((c) => String(c.code).toLowerCase() === want) ||
    list.find((c) => String(c.code).toLowerCase() === canonical) ||
    null
  );
}

// Merge parsed-upload row fields (channel, productKey, qtyEa/qtyOrders, tier)
// with the channel config pricing so npbComputeLine has everything it needs.
// Convention (matches the answer keys): qty is the TOTAL EA count and salePrice
// is per-EA, so eaPerUnit collapses to 1. 공구 tier rows resolve their per-EA
// price from channel.tiers by leading digit. Fields already present on the line
// (manual grid edits) win over config defaults.
// 파일이 알려준 금액을 채널 규칙에 따라 계산에 쓸 값으로 바꾼다.
//
// 채널마다 무엇이 진실인지가 다르다. 네이버는 자기가 확정한 정산기준금액과
// 수수료를 주고, 쿠팡은 공급가만 주며 정가는 우리 상품표에만 있다. 카페24는
// 수량만 준다. 그래서 "매출을 어디서 가져올지"와 "공제를 어떻게 정할지"를
// 채널 설정으로 두고, 화면에서 바꿀 수 있게 한다.
//
//   saleBasis  file  = 파일 금액(없으면 정가표로 대체)   list = 정가표 × 수량
//   feeBasis   rate  = 매출 × 수수료율                  fee  = 파일의 수수료
//                      settle = 파일의 정산금에서 역산
function npbApplyMoney(enriched, line, channel) {
  const money = line.money || {};
  const has = (v) => v !== undefined && v !== null && v !== "";
  // 기본은 예전 동작(채널 단가표). 파일 금액을 쓰는 채널만 명시적으로 켠다 —
  // 도톤 채널들은 채널별 할인가를 단가표로 들고 있어 그대로 두어야 한다.
  const saleBasis = channel?.saleBasis || "channel";
  const feeBasis = channel?.feeBasis || "rate";
  // 고객이 낸 배송비를 매출로 볼지는 채널마다 다르다. 베럴즈 스토어처럼
  // 배송비를 판매처가 가져가는 곳은 우리 매출이 아니다.
  const includeShipping = channel ? channel.includeShipping !== false : true;

  // 배송비 줄은 그 자체가 배송비이자 결제액이다. 여기에 배송비를 한 번 더
  // 더하면 두 배가 된다.
  if (line.category === "shipping") {
    const amount = has(money.sale) ? number(money.sale) : number(money.shipping);
    enriched.listAmount = 0;
    enriched.saleAmount = amount;
    enriched.shippingAmount = amount;
    if (feeBasis === "fee" && has(money.fee)) enriched.feeAmount = number(money.fee);
    if (feeBasis === "settle" && has(money.settle)) enriched.settleAmount = number(money.settle);
    return enriched;
  }
  if (has(money.list)) enriched.listAmount = number(money.list);
  if (saleBasis === "list") {
    // 쿠팡처럼 파일에 공급가만 있고 정가가 없는 채널. 매출은 우리 상품표의
    // 정가로 잡는다.
    enriched.saleAmount = number(enriched.listPrice) * number(enriched.qty);
  } else {
    let sale = has(money.sale) ? number(money.sale) : null;
    if (sale === null && has(money.list)) {
      sale = number(money.list) - (has(money.discount) ? number(money.discount) : 0);
    }
    if (sale !== null) {
      if (includeShipping && has(money.shipping)) sale += number(money.shipping);
      enriched.saleAmount = sale;
    }
    // 정가 열이 없고 수량도 없는 파일(네이버 결제정산)은 결제액이 곧 판매가다.
    if (enriched.listAmount === undefined && sale !== null && number(enriched.qty) <= 0) {
      enriched.listAmount = sale - (has(money.shipping) && includeShipping ? number(money.shipping) : 0);
    }
    // 금액이 아예 없는 파일(카페24는 수량만 준다)은 정가 판매로 본다. 채널에
    // 박아 둔 대표 단가를 쓰면 SKU 가 여럿인 브랜드에서 전부 틀린다.
    //
    // line.salePrice 로 판단하면 안 된다 — 이 함수의 결과가 다시 저장되어
    // 다음 계산의 입력이 되므로, 직전에 채워 넣은 대표 단가가 "사람이 정한
    // 값" 처럼 보여 두 번째 계산부터 조용히 틀어진다.
    if (saleBasis === "file" && sale === null) {
      enriched.saleAmount = number(enriched.listPrice) * number(enriched.qty);
    }
  }
  if (feeBasis === "fee" && has(money.fee)) enriched.feeAmount = number(money.fee);
  if (feeBasis === "settle" && has(money.settle)) enriched.settleAmount = number(money.settle);
  if (has(money.discount)) enriched.discountAmount = number(money.discount);
  // 배송비를 판매처가 가져가는 채널은 배송비합계로도 잡지 않는다 — 매출에
  // 안 들어간 금액이 배송비 칸에만 남으면 할인이 그만큼 잘못 계산된다.
  if (includeShipping && has(money.shipping)) enriched.shippingAmount = number(money.shipping);
  return enriched;
}

// 정가는 상품표에서 온다. 묶음마다 정가가 다르므로 tier 까지 봐야 한다 —
// 45g 1개 6,800 / 3개 20,400 / 5개 34,000. 예전에는 도톤 정가 22,000 이
// 기본값이라 다른 브랜드 정가가 통째로 틀어졌다.
function npbListPrice(line, products) {
  // 사람이 고친 기준가가 가장 우선한다. 파일 추출이 기준금액을 빠뜨리고 오는
  // 일이 잦아, 화면에서 고친 값이 살아남지 않으면 고칠 방법이 없다.
  const manual = Array.isArray(line.manualFields) && line.manualFields.includes("listPrice");
  if (manual && line.listPrice != null) return number(line.listPrice);
  if (line.category) return 0;
  // 상품표를 먼저 본다. 저장된 line.listPrice 를 믿으면 안 된다 — 워크시트가
  // 한동안 도톤 정가(22,000)를 모든 줄에 박아 저장했고, 그 값을 다시 입력으로
  // 쓰면 잘못된 정가가 영영 고쳐지지 않는다. 정가는 화면에서 고칠 수 없는
  // 항목이라 상품표가 유일한 출처다.
  const product = (products || []).find((p) => p.id === line.productKey);
  if (!product) return line.listPrice != null ? number(line.listPrice) : 22000;
  const tier = (product.packTiers || []).find((t) => t.tier === line.tier);
  if (tier) return number(tier.listPrice);
  // 상품표에 없는 묶음이면 낱개 정가 × 개수. B2B 는 "수량=100개" 처럼 그때그때
  // 만든 옵션으로 팔린다.
  const count = Number(String(line.tier || "").match(/^(\d+)개$/)?.[1] || 0);
  return number(product.listPrice) * (count > 1 ? count : 1);
}

export function npbEnrichLine(line, channels, products, promoRates) {
  const channel = npbFindChannel(channels, line.channel);
  const qty = line.qty != null ? number(line.qty) : number(line.qtyEa);
  const enriched = {
    ...line,
    channel: channel ? channel.code : line.channel,
    qty,
    eaPerUnit: 1,
    listPrice: npbListPrice(line, products)
  };
  // 손으로 고친 값은 파일보다 우선한다 — 화면에서 고친 것이 무시되면
  // 고칠 방법이 없어진다.
  const manual = new Set(Array.isArray(line.manualFields) ? line.manualFields : []);
  for (const field of ["listAmount", "saleAmount", "feeAmount", "settleAmount"]) {
    if (!manual.has(field)) delete enriched[field];
  }
  npbApplyMoney(enriched, line, channel);
  // 기준가는 사람이 정한 그 판매처의 실제 단가다. 수량이 있으면 매출은 여기서
  // 나온다 — 파일 금액이 이기면 "기준가 × 수량" 과 안 맞는 매출이 찍힌다.
  // 수량이 없는 자료(네이버 결제정산)는 파일 금액을 그대로 둔다.
  //
  // 파일이 함께 준 금액(money.sale)에 기대면 안 된다. 묶음 줄에서는 그 금액이
  // 낱개가 × 주문건수로 와서 기준가와 아귀가 안 맞는다 — 10개 묶음 4건이
  // 176,800 이 아니라 17,680 으로 저장되던 자리다. 화면(npbRowMath)도 기준가
  // × 수량을 쓰므로, 여기서 갈리면 워크시트와 저장된 정산이 서로 다른 숫자를
  // 내놓는다.
  const unitPrice = number(line.unitPrice);
  // 워크시트에서 기준가를 고친 줄은 고친 값이 이겨야 한다. 손대지 않은 줄의
  // salePrice 는 이전 계산이 unitPrice 로 채워 둘이 같다 — 다르면 사람이 고친
  // 것이다. 여기서 unitPrice 로 되씌우면 화면(기준가×수량)과 저장된 정산이
  // 갈려, 미리보기·정산서의 할인계가 0 으로 나온다.
  const editedSale = line.salePrice != null
    && number(line.salePrice) > 0
    && number(line.salePrice) !== unitPrice;
  const fromUnitPrice = unitPrice > 0 && qty > 0 && !editedSale;
  // 고친 줄도 매출은 기준가 × 수량이다. 예전 재계산이 unitPrice × 수량을
  // saleAmount 에 manual 로 남겨 둔 줄이 있어, 그걸 그대로 두면 아래 manual
  // 덮어쓰기가 고친 기준가를 도로 무시한다 — 워크시트는 1,018,095 를 보여 주는데
  // 저장본은 1,034,000 이 되던 자리.
  const fromSalePrice = editedSale && qty > 0;
  if (fromUnitPrice) {
    enriched.saleAmount = unitPrice * qty;
    enriched.salePrice = unitPrice;
    delete enriched.settleAmount;
  } else if (fromSalePrice) {
    enriched.saleAmount = number(line.salePrice) * qty;
    delete enriched.settleAmount;
  }
  for (const field of ["listAmount", "saleAmount", "feeAmount", "settleAmount"]) {
    // 검수표에서 기준가·수량을 고치면 화면은 saleAmount 를 지우고 이 표시를
    // 남긴다 — "파일 금액 말고 계산해라" 라는 뜻이다. 그런데 계산해서 저장한
    // 값이 다음 재계산 때 line.saleAmount 로 돌아오므로, 그대로 되씌우면
    // 서버가 스스로 만든 값을 사람이 박은 값처럼 굳혀 버린다. 기준가로 낸
    // 매출은 그래서 되씌우지 않는다.
    if (field === "saleAmount" && (fromUnitPrice || fromSalePrice)) continue;
    if (manual.has(field) && line[field] != null) enriched[field] = number(line[field]);
  }
  if (!channel) return enriched;
  // 확정된 달은 확정 당시의 설정으로 계산해야 한다 — 저장된 값이 있으면
  // 채널 설정보다 그쪽이 우선이다.
  enriched.rounding = line.rounding != null ? String(line.rounding) : String(channel.rounding || "");
  enriched.calcType = line.calcType || channel.calcType || "rate_on_sale";
  let tierPrice = null;
  if (Array.isArray(channel.tiers) && line.tier) {
    const digit = String(line.tier).match(/(\d)/);
    const tier = digit
      ? channel.tiers.find((t) => String(t.tier).startsWith(digit[1]))
      : null;
    if (tier) tierPrice = tier.salePrice;
  }
  enriched.salePrice = line.salePrice != null
    ? number(line.salePrice)
    : number(tierPrice != null ? tierPrice : channel.salePrice);
  enriched.feeRate = line.feeRate != null ? number(line.feeRate) : number(channel.feeRate);
  enriched.supplyPrice = line.supplyPrice != null
    ? number(line.supplyPrice)
    : number(channel.supplyPrice);
  // 행사 할인을 판매처와 반반 부담하는 채널(몽슈슈). 행사가 있는 달은 정산서가
  // 표 모양을 바꾼다 — 매출을 공급가 기준으로 적고 수수료 대신 우프 부담분
  // (할인율의 절반)만 뗀다. 4월 정답지: 13,200 × 27 = 356,400, 차감 35,640,
  // 정산 320,760. 행사가 없는 달은 여느 위탁과 같다 — 5월 정답지: 22,000 × 2 =
  // 44,000, 수수료 40% = 17,600, 정산 26,400. 두 모양을 다 내야 해서 여기서
  // 갈린다. 사람이 줄에 직접 적은 값은 그대로 이긴다.
  const promoRate = number(promoRates?.[channel.code]);
  if (channel.promoSplit && promoRate > 0) {
    if (line.salePrice == null) enriched.salePrice = number(channel.supplyPrice);
    if (line.feeRate == null) enriched.feeRate = promoRate / 2;
  }
  return enriched;
}

async function generateSettlementXlsx(spec) {
  const tmpBase = path.join(os.tmpdir(), `wooofpay-settlement-${crypto.randomBytes(8).toString("hex")}`);
  const inputPath = `${tmpBase}.json`;
  const outputPath = `${tmpBase}.xlsx`;
  try {
    await writeFile(inputPath, JSON.stringify(spec), "utf8");
    await execFileAsync("python3", [SETTLEMENT_SCRIPT, "--input", inputPath, "--output", outputPath], {
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024
    });
    return await readFile(outputPath);
  } finally {
    await safeUnlink(inputPath);
    await safeUnlink(outputPath);
  }
}

// 발주서 발행자(우리 회사) 고정 정보 — 거래처마다 바뀌는 값이 아니라 상수로 둔다.
// 발행 법인이 여러 개로 늘어나면 그때 설정 화면으로 옮긴다.
const COMPANY_INFO = {
  businessName: "주식회사 우프컴퍼니",
  businessNumber: "314-87-00725",
  representativeName: "이교영",
  address: "",
  invoiceEmail: "",
  bankInfo: "KB국민은행 802-21-0429-353"
};

// 발행 법인이 여러 개(우프컴퍼니/픽키파크/베럴즈 등)로 늘어나면서 COMPANY_INFO
// 하나로는 부족해졌다 — partners 컬렉션에 "issuer" 분류를 추가해 재사용한다.
// 기존 COMPANY_INFO 값은 최초 1건을 자동 등록해 기존 동작을 그대로 유지한다.
function defaultIssuerPartner(createdAt = now()) {
  const [bankName, ...bankRest] = String(COMPANY_INFO.bankInfo || "").split(" ");
  return {
    id: id("partner"),
    category: "issuer",
    name: COMPANY_INFO.businessName,
    businessName: COMPANY_INFO.businessName,
    businessNumber: COMPANY_INFO.businessNumber,
    representativeName: COMPANY_INFO.representativeName,
    address: COMPANY_INFO.address,
    invoiceEmail: "",
    bankName: bankName || "",
    bankAccount: bankRest.join(" "),
    depositorName: "",
    orderMethod: "",
    invoiceTiming: "",
    contactName: "",
    contactPhone: "",
    contactEmail: "",
    note: "기존 고정 발행자 정보에서 자동 생성됨",
    attachments: [],
    isActive: true,
    createdAt,
    updatedAt: createdAt
  };
}

// 엑셀과 PDF는 같은 문서의 두 가지 출력이므로 사양(spec)도 한 곳에서만
// 만든다 -- 따로 조립하면 한쪽에만 필드를 추가하는 사고가 난다.
function tradeDocSpecFromPurchaseOrder(db, po) {
  const partner = db.partners.find((item) => item.id === po.partnerId);
  // 발행자는 저장 시점에 이미 스냅샷(po.issuer)으로 확정되어 있다 — 지금 다시
  // db.partners를 찾아 조립하면, 그 거래처 정보가 나중에 바뀌었을 때 예전
  // 발주서 엑셀까지 소급해서 달라진다. issuer가 없는(이 필드가 생기기 전)
  // 발주서만 COMPANY_INFO 고정값으로 대체한다.
  return {
    docType: po.docType || "purchase_order",
    docNo: po.docNo,
    orderDate: po.orderDate,
    dueDate: po.dueDate || "",
    issuer: po.issuer || COMPANY_INFO,
    partner: partner
      ? {
          name: partner.name,
          businessName: partner.businessName,
          businessNumber: partner.businessNumber,
          representativeName: partner.representativeName,
          address: partner.address,
          contactName: partner.contactName,
          contactEmail: partner.contactEmail,
          invoiceEmail: partner.invoiceEmail
        }
      : {},
    lineItems: po.lineItems,
    priceMode: po.priceMode || "supply",
    rounding: po.rounding || "",
    deliveryPlace: po.deliveryPlace,
    subtotal: po.subtotal,
    vat: po.vat,
    total: po.total,
    note: po.note
  };
}

async function writePurchaseOrderXlsx(spec, outputPath) {
  const inputPath = `${outputPath}.spec.json`;
  try {
    await writeFile(inputPath, JSON.stringify(spec), "utf8");
    await execFileAsync("python3", [PURCHASE_ORDER_SCRIPT, "--input", inputPath, "--output", outputPath], {
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024
    });
  } finally {
    await safeUnlink(inputPath);
  }
}

async function generatePurchaseOrderXlsx(spec) {
  const outputPath = path.join(os.tmpdir(), `wooofpay-po-${crypto.randomBytes(8).toString("hex")}.xlsx`);
  try {
    await writePurchaseOrderXlsx(spec, outputPath);
    return await readFile(outputPath);
  } finally {
    await safeUnlink(outputPath);
  }
}

// LibreOffice는 변환 한 번에 200MB 가까이 쓴다. 이 서버는 512MB짜리라
// 두 건이 겹치면 OOM으로 프로세스째 죽으므로, 변환은 한 줄로 세워서
// 한 번에 하나씩만 돌린다 (문서 발행은 하루 몇 건 수준이라 대기는 문제없다).
let sofficeQueue = Promise.resolve();

function runSerialized(task) {
  const run = sofficeQueue.then(task, task);
  // 다음 대기자는 성공/실패와 무관하게 이어져야 하므로 거부는 여기서 흡수한다.
  sofficeQueue = run.then(() => {}, () => {});
  return run;
}

async function convertToPdf(sourcePath, outDir) {
  // 프로필 디렉터리를 건마다 새로 주지 않으면, 같은 기본 프로필을 두
  // 프로세스가 잠글 때 변환이 조용히 실패한다.
  const profileDir = path.join(os.tmpdir(), `wooofpay-lo-${crypto.randomBytes(8).toString("hex")}`);
  try {
    await execFileAsync("soffice", [
      "--headless",
      "--norestore",
      "--nolockcheck",
      `-env:UserInstallation=file://${profileDir}`,
      "--convert-to", "pdf:calc_pdf_Export",
      "--outdir", outDir,
      sourcePath
    ], { maxBuffer: 20 * 1024 * 1024, timeout: 120000 });
  } finally {
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
  const pdfPath = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}.pdf`);
  // soffice는 변환에 실패해도 종료 코드 0으로 끝나는 경우가 있어, 결과
  // 파일이 실제로 생겼는지를 성공 판정 기준으로 삼는다.
  try {
    await stat(pdfPath);
  } catch {
    throw new Error("LibreOffice가 PDF를 만들지 못했습니다.");
  }
  return pdfPath;
}

async function generatePurchaseOrderPdf(spec) {
  const workDir = path.join(os.tmpdir(), `wooofpay-pdf-${crypto.randomBytes(8).toString("hex")}`);
  await mkdir(workDir, { recursive: true });
  try {
    const xlsxPath = path.join(workDir, "doc.xlsx");
    await writePurchaseOrderXlsx(spec, xlsxPath);
    // 엑셀 생성은 가볍고 병렬로 돌아도 되니, 무거운 변환 구간만 줄을 세운다.
    const pdfPath = await runSerialized(() => convertToPdf(xlsxPath, workDir));
    return await readFile(pdfPath);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function settlementSpecFromResult(brand, year, month, result) {
  // Statement title & filename use the wooofpay brand name (not the cafe24 supplier code).
  const supplierName = String(brand.name || brand.cafe24Supplier || "").trim();
  return {
    type: result.settlementType,
    supplierName,
    year: Number(year),
    monthLabel: `${Number(month)}/1-${Number(month)}/${new Date(Number(year), Number(month), 0).getDate()}`,
    rate: number(result.rate) / 100,
    lines: result.lines,
    cancels: result.cancels
  };
}

// --- NPB (도톤 운영대행) settlement API helpers ----------------------------

// Namespace channel codes differ from npb_parse.py's dispatch codes for a few
// channels; map before invoking the parser so the recipe is recognized.
const NPB_PARSER_CHANNEL = {
  emart: "molly",
  wooofmall: "cafe24",
  tarimarket: "terrymarket"
};

// 채널 코드 -> 샘플 양식 레시피 (npb_parse.py CHANNEL_FORMS 의 열쇠).
// 파서의 전용 레시피 이름과 채널 코드가 늘 같지는 않다 — 브랜드마다 코드에
// 접두사가 붙고, 같은 양식을 여러 채널이 쓴다(카페24 자사몰·B2B·대리점).
const NPB_SAMPLE_FORM = {
  cafe24: "cafe24", wooofmall: "cafe24", b2b: "cafe24", tailit: "cafe24",
  gongu: "gongu", mongshu: "mongshu", smartstore: "smartstore", kurly: "kurly",
  coupang: "coupang", emart: "molly", pharmasquare: "pharmasquare",
  terrymarket: "terrymarket", tarimarket: "terrymarket",
  picky_b2c: "cafe24", picky_b2b: "cafe24", picky_tailit: "cafe24",
  picky_betters_ss: "smartstore_order", picky_smartstore: "smartstore",
  picky_coupang: "coupang", picky_kurly: "kurly", picky_mongshu: "mongshu",
  picky_pharmasquare: "pharmasquare", picky_popup: "terrymarket"
};

// 파서가 실제로 찾는 열 이름을 그대로 받아 온다. 양식을 여기서 따로 적으면
// 파서와 갈라져 "양식대로 올렸는데 파싱이 안 된다" 가 된다.
let npbFormsCache = null;
async function npbChannelForms() {
  if (npbFormsCache) return npbFormsCache;
  const { stdout } = await execFileAsync("python3", [NPB_PARSE_SCRIPT, "--describe"], {
    cwd: __dirname,
    maxBuffer: 4 * 1024 * 1024
  });
  npbFormsCache = JSON.parse(stdout || "{}");
  return npbFormsCache;
}

function npbSampleFormKey(code, forms) {
  const key = String(code || "").trim();
  if (NPB_SAMPLE_FORM[key]) return NPB_SAMPLE_FORM[key];
  if (forms[key]) return key;
  // 브랜드 접두사만 붙은 코드는 떼고 다시 본다 (picky_kurly -> kurly).
  const bare = key.includes("_") ? key.slice(key.indexOf("_") + 1) : "";
  return forms[bare] ? bare : "";
}

function npbGetBrand(db, brandCode) {
  const code = String(brandCode || "").trim().toLowerCase();
  return (db.npb?.brands || []).find((item) => String(item.id).toLowerCase() === code) || null;
}

// 정산 월 문자열. period 만 저장되고 periodMonth 는 한 번도 채워진 적이 없어서
// 전월 마감재고 이월(문자열 비교)과 광고비 월 필터가 조용히 놀고 있었다.
function npbPeriodMonth(settlement) {
  const year = number(settlement?.period?.year);
  const month = number(settlement?.period?.month);
  if (!year || !month) return String(settlement?.periodMonth || "");
  return `${year}-${String(month).padStart(2, "0")}`;
}

function npbFindSettlement(db, key) {
  return (db.npb?.settlements || []).find((item) => item.key === key) || null;
}

// 파일 업로드와 거래관리(거래명세서) 가져오기가 공유하는 마무리 단계.
// 판매처 이름을 상품표·별칭으로 맞추고(npbResolveLines), 채널 규칙을 먹인 뒤
// (npbEnrichLine), 검수표의 기준가 초기값을 채운다. 두 경로가 서로 다른 줄을
// 만들면 같은 자료가 들어온 길에 따라 다른 정산이 되므로 한 곳에 둔다.
function npbPrepareChannelLines(db, settlement, channelCode, brandChannels, inputLines, opts = {}) {
  const uploadProducts = (db.npb.products || []).filter(
    (p) => npbSameBrand(p.brandId, settlement.brand) && p.active !== false
  );
  const resolvedOut = npbResolveLines(
    inputLines,
    uploadProducts,
    (db.npb.productAliases || []).filter((a) => npbSameBrand(a.brandId, settlement.brand)),
    channelCode
  );
  let resolved = resolvedOut.resolved;
  // 거래명세서(우리 양식)의 정산액은 거래처와 확정한 납품액 그 자체다. 채널의
  // 수수료율로 다시 계산하면 명세서마다 다른 납품단가가 전부 무시되므로,
  // 파일 금액을 사람이 적은 값과 같은 자격(manualFields)으로 싣는다.
  // settleAmount 는 npbResolveLines 뒤에 싣는다 — 조합형 매칭이 한 줄을 여러
  // 상품으로 가르면서 money 를 비율로 쪼개 주므로, 그 전에 실으면 같은 금액이
  // 갈라진 줄마다 통째로 복사된다.
  if (opts.settleFromMoney) {
    resolved = resolved.map((line) => {
      const settle = line.money?.settle;
      if (settle == null) return line;
      const manual = new Set(Array.isArray(line.manualFields) ? line.manualFields : []);
      manual.add("settleAmount");
      return { ...line, settleAmount: Math.round(number(settle)), manualFields: [...manual] };
    });
  }
  const parsedLines = resolved
    .map((line) => ({ ...line, channel: channelCode }))
    .map((line) => npbEnrichLine(line, brandChannels, uploadProducts, settlement.promoRates))
    .map((line) => {
      // 기준가 초기값: 파일이 알려준 매출을 수량으로 나눈 실제 단가.
      // 수량이 없는 자료(네이버)는 정가를 그대로 둔다.
      const qty = number(line.qty);
      let unit = qty > 0 && line.saleAmount != null
        ? Math.round(number(line.saleAmount) / qty)
        : number(line.listPrice);
      // 묶음인데 파일의 단가가 낱개 값인 경우가 있다 — 카페24 B2B 는
      // "수량=100개" 옵션에도 판매가 칸에 낱개 공급가를 적어 보내고
      // 수량 칸에는 주문 건수를 적는다. 낱개 정가와 비슷한 값이면
      // 묶음 단가로 환산한다.
      const multiplier = Math.max(1, number(line.multiplier, 1));
      if (multiplier > 1 && unit > 0) {
        const base = number(line.listPrice) / multiplier;
        const ratio = base > 0 ? unit / base : 0;
        if (ratio >= 0.3 && ratio <= 1.5) unit *= multiplier;
      }
      // 지난번에 정한 기준가가 있으면 그것을 쓴다. 파일의 판매가 칸은
      // 묶음 줄에서 낱개 값으로 오는 일이 잦아 그대로 믿을 수 없다.
      // 값이 다르면 덮되 무엇이 달라졌는지는 남긴다 — 판매처가 말없이
      // 공급가를 바꾼 것인지 사람이 봐야 한다.
      const saved = line.savedUnitPrice;
      if (saved != null && saved > 0) {
        const changed = unit > 0 && unit !== saved
          ? { from: saved, to: unit }
          : null;
        return { ...line, unitPrice: saved, priceChanged: changed };
      }
      return { ...line, unitPrice: unit };
    });
  return { parsedLines, unresolved: resolvedOut.unresolved };
}

// 거래관리의 거래명세서(purchaseOrders, docType=statement) 품목을 npb 업로드
// 줄 모양으로 바꾼다. 양식의 공급가(단가)는 부가세 미포함이므로 정산액은
// 부가세 포함 단가(grossUnitPrice) × 수량으로 싣는다 — 도톤 테일릿처럼
// 22,000원 정가 상품이 9,460원(부가세포함)에 납품되는 채널은 이 금액이
// 명세서마다 달라, 채널 수수료율이 아니라 문서 금액이 진실이다.
function npbLinesFromTradeDocs(docs) {
  const lines = [];
  const rawRows = [];
  for (const doc of docs) {
    for (const item of doc.lineItems || []) {
      const qty = number(item.quantity);
      if (qty <= 0) continue;
      const unitPrice = number(item.unitPrice);
      const grossUnit = number(item.grossUnitPrice)
        || unitPrice + Math.round(unitPrice * 0.1);
      const consumer = number(item.consumerPrice);
      lines.push({
        label: item.itemName,
        qtyEa: qty,
        raw: {
          sourceName: item.itemName,
          code: item.itemCode || "",
          option: item.spec || "",
          docNo: doc.docNo,
          docDate: doc.orderDate
        },
        money: {
          // 소비자정가가 적혀 있으면 매출(기준가)은 그 값이다. 없으면
          // 상품표 정가로 떨어진다 (npbEnrichLine).
          list: consumer > 0 ? consumer * qty : null,
          settle: grossUnit * qty
        }
      });
      rawRows.push({
        "문서번호": doc.docNo,
        "거래일자": doc.orderDate,
        "거래처": doc.partnerName || "",
        "품목명": item.itemName,
        "규격": item.spec || "",
        "수량": qty,
        "단가(공급가)": unitPrice,
        "단가(부가세포함)": grossUnit,
        "공급가합계": number(item.totalPrice),
        "소비자정가": consumer || ""
      });
    }
  }
  return { lines, rawRows };
}

// 정산 채널과 거래관리 거래처를 잇는 추정. 채널명(괄호 앞부분)이나 파일명
// 키워드가 거래처명에 들어 있으면 그 채널 문서로 본다 — 테일릿 채널과
// "테일릿(주미스)" 거래처처럼. 틀려도 화면에서 채널을 직접 고르면 된다.
function npbGuessChannelForPartner(brandChannels, partnerName) {
  const name = npbNormalizeName(partnerName || "");
  if (!name) return "";
  for (const channel of brandChannels) {
    const keys = [
      String(channel.name || "").split("(")[0],
      ...(channel.filenameKeywords || [])
    ].map((k) => npbNormalizeName(k)).filter((k) => k.length >= 2);
    if (keys.some((k) => name.includes(k))) return channel.code;
  }
  return "";
}

// Write the uploaded base64 to a temp file then run npb_parse.py, mirroring
// parseBankXlsxUpload. Channel is passed explicitly (temp filename is random,
// so filename-based detection can't work). Returns the parser JSON.
async function runNpbParse(base64, fileName, channel, block = null, opts = {}) {
  const buf = Buffer.from(base64 || "", "base64");
  const ext = path.extname(fileName || "") || ".xlsx";
  const tmpPath = path.join(os.tmpdir(), `wooofpay-npb-${crypto.randomBytes(8).toString("hex")}${ext}`);
  try {
    await writeFile(tmpPath, buf);
    const args = [NPB_PARSE_SCRIPT, "--input", tmpPath];
    const parserChannel = NPB_PARSER_CHANNEL[channel] || channel;
    if (parserChannel) args.push("--channel", parserChannel);
    // 자동으로 고른 표가 틀렸을 때 사람이 지정한 시트·머리글 행.
    if (block?.sheet && block?.headerRow) {
      args.push("--block-sheet", String(block.sheet));
      args.push("--block-header-row", String(number(block.headerRow)));
    }
    // 정산 월 밖의 행은 이 달 매출이 아니다. 어느 날짜로 자를지는 채널의
    // 집계기준을 따른다 (배송완료일 / 구매확정일 / 계산서 발행일 ...).
    if (opts.period) args.push("--period", String(opts.period));
    if (opts.dateBasis) args.push("--date-basis", String(opts.dateBasis));
    let stdout;
    try {
      ({ stdout } = await execFileAsync("python3", args, {
        cwd: __dirname,
        maxBuffer: 20 * 1024 * 1024
      }));
    } catch (err) {
      // Surface the real python error (stderr/traceback) instead of a generic message.
      const detail = String(err.stderr || err.message || "").trim().split("\n").pop();
      throw new Error(`파서 실행 오류: ${detail || "python3 실행 실패"}`);
    }
    try {
      return JSON.parse(stdout || "{}");
    } catch (err) {
      throw new Error(`파서 출력 해석 실패: ${String(stdout || "").slice(0, 200)}`);
    }
  } finally {
    await safeUnlink(tmpPath);
  }
}

// Build the npb_settlement_xlsx.py spec.json from a stored settlement. The
// generator is tolerant (all fields optional), so we map what we have and let
// missing sections fall back to its defaults.
// 픽키도기클럽 계열 정산서. 도톤과 표가 달라 생성기를 따로 둔다 — 도톤 쪽은
// 정답지와 바이트 단위로 맞춰 둔 코드라 손대지 않는 편이 안전하다.
//
// 26년 6월분부터 달라진 점:
//   - 실비(운임/광고)는 정산서에서 빠지고 따로 청구한다
//   - 집계 기준이 채널마다 달라 헷갈리므로, 계산서 발행(신고) 기준일과
//     집계 기간을 나눠 적는다
//   - 계산서를 픽키파크가 직접 발행하는 채널과 우프가 발행하는 채널의
//     정산합계를 갈라 적는다
// 상품표 전체(상품 × 묶음)를 정산서 순서대로. 판매데이터 시트는 안 팔린
// 품목도 0 으로 세운다 — 줄 위치가 매달 같아야 지난달과 나란히 놓고 볼 수
// 있다 (브랜드가 쓰던 양식이 그렇게 되어 있다).
function npbBrandSkuRows(products) {
  const out = [];
  for (const product of products.filter((p) => p.active !== false)) {
    const tiers = Array.isArray(product.packTiers) && product.packTiers.length
      ? product.packTiers
      : [{ tier: "1개", ea: 1 }];
    for (const tier of tiers) {
      const ea = Math.max(1, number(tier.ea, 1));
      out.push({
        key: `${product.id}|${ea}`,
        productKey: product.id,
        label: `${product.name}${ea > 1 ? ` × ${ea}` : ""}`
      });
    }
  }
  return out;
}

// 저장된 줄이 상품표의 어느 칸인지. 묶음 수는 multiplier 가 정본이고, 없으면
// tier 의 숫자를 읽는다(예전 줄).
function npbSkuRowKey(line) {
  const ea = Math.max(1, number(line.multiplier, 0) || npbTierMultiplier(line.tier) || 1);
  return `${line.productKey || ""}|${ea}`;
}

function npbBuildPickySpec(db, settlement) {
  const bases = npbBases(db, settlement);
  const brand = bases.brand;
  const skuRows = npbBrandSkuRows(bases.products);
  const allChannels = bases.channels;
  const period = settlement.period || {};
  const byCode = new Map();
  for (const line of settlement.lines || []) {
    const code = line.channelCode || line.channel || "unknown";
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(line);
  }

  // 그 달에 매출이 없던 채널도 표에 남긴다 — 엑셀에서 줄만 숨기므로 다음 달에
  // 되살릴 때 채널 목록이 그대로 있고, 받는 쪽도 빠진 채널을 알아볼 수 있다.
  const brandChannels = allChannels
    .filter((item) => item.brandId === settlement.brand)
    .sort((a, b) => number(a.sortOrder, 999) - number(b.sortOrder, 999));
  const order = new Map(allChannels.map((c, i) => [c.code, number(c.sortOrder, i)]));
  const codes = [...new Set([
    ...brandChannels.map((item) => item.code),
    // 브랜드 채널 목록에 없는 코드로 올라온 내역도 빠뜨리지 않는다.
    ...[...byCode.keys()].sort((a, b) => number(order.get(a), 999) - number(order.get(b), 999))
  ])];

  const channels = [];
  const bySettleBy = new Map();
  for (const code of codes) {
    const meta = allChannels.find((item) => item.code === code) || {};
    const lines = byCode.get(code) || [];
    const totals = { qty: 0, list: 0, shipping: 0, discount: 0, sale: 0, fee: 0, settle: 0 };
    const rows = lines.map((line) => {
      const computed = npbComputeLine(line);
      const shipping = number(line.shippingAmount);
      // 할인 = 정가 + 배송비 - 실제 판매액. 줄의 discountAmount 는 '추가 할인'만이라 B2B·스마트스토어처럼
      // 판매 단가 자체가 정가보다 낮으면 그 차이가 빠져 최종결제가 정가로 나왔다(2026-12-13 픽키 10월).
      // 정가를 모르고 판매액만 적은 줄(팝업 합계 입력)은 판매액을 그대로 싣는다(saleFixed).
      const saleFixed = computed.listTotal <= 0 && computed.saleTotal !== 0;
      const discount = saleFixed ? 0 : computed.listTotal + shipping - computed.saleTotal;
      totals.qty += number(line.qty);
      totals.list += computed.listTotal;
      totals.shipping += shipping;
      totals.discount += discount;
      totals.sale += computed.saleTotal;
      totals.fee += computed.feeTotal;
      totals.settle += computed.settleTotal;
      return {
        label: line.label || line.productKey || "",
        qty: number(line.qty),
        listTotal: computed.listTotal,
        shipping,
        discount,
        saleTotal: computed.saleTotal,
        ...(saleFixed ? { saleFixed: true } : {}),
        feeRate: number(line.feeRate),
        feeTotal: computed.feeTotal,
        settleTotal: computed.settleTotal,
        note: line.note || ""
      };
    });
    // 상품표 순서로 줄을 세우고, 안 팔린 품목은 0 으로 채운다. 상품표에 없는
    // 줄(아직 매칭 안 된 판매처 상품 등)은 뒤에 그대로 붙인다 — 숨기면 합계와
    // 줄의 합이 안 맞아 보인다.
    const byKey = new Map();
    const extras = [];
    for (const row of rows) {
      const key = row.productKey ? npbSkuRowKey(row) : "";
      if (!key || !skuRows.some((s) => s.key === key)) { extras.push(row); continue; }
      const prev = byKey.get(key);
      if (!prev) { byKey.set(key, row); continue; }
      // 같은 칸에 여러 줄이 떨어지면 더한다 (판매처 이름이 둘로 와도 한 품목).
      for (const field of ["qty", "listTotal", "shipping", "discount",
        "saleTotal", "feeTotal", "settleTotal"]) {
        prev[field] = number(prev[field]) + number(row[field]);
      }
    }
    const padded = skuRows.map((sku) => byKey.get(sku.key) || {
      label: sku.label, qty: 0, listTotal: 0, shipping: 0, discount: 0,
      saleTotal: 0, feeRate: number(meta.feeRate), feeTotal: 0, settleTotal: 0, note: ""
    });

    const settleBy = meta.settleBy || "우프";
    const bucket = bySettleBy.get(settleBy) || { sale: 0, fee: 0, settle: 0 };
    bucket.sale += totals.sale;
    bucket.fee += totals.fee;
    bucket.settle += totals.settle;
    bySettleBy.set(settleBy, bucket);
    channels.push({
      code,
      name: meta.name || code,
      dateBasis: meta.dateBasis || "",
      shippingNote: meta.shippingNote || "",
      // 요율이 품목마다 다른 채널은 숫자 대신 그 사실을 적는다.
      feeLabel: meta.feeNote || (meta.feeRate != null ? number(meta.feeRate) : ""),
      // 요율이 하나로 정해진 채널은 공제액을 엑셀에서 수식으로 묶는다.
      feeRate: meta.feeNote ? 0 : number(meta.feeRate),
      // 엑셀 수식도 화면과 같은 끝자리 규칙을 따라야 한다. 안 그러면 셀을
      // 눌러 검산할 때 화면 숫자와 1원씩 달라 보인다.
      rounding: String(meta.rounding || ""),
      settleBy,
      note: meta.note || "",
      rows: [...padded, ...extras],
      totals
    });
  }

  const rollup = settlement.rollup || {};
  return {
    title: `${brand?.businessName || ""} (${brand?.name || settlement.brand}) 월별 세부 판매 현황`,
    brandName: brand?.name || settlement.brand,
    businessName: brand?.businessName || "",
    periodMonth: settlement.periodMonth || "",
    // 파일명의 월은 집계 기준이라 신고 월과 한 달 어긋난다. 둘 다 적어 둔다.
    issueBasisDate: npbNextMonthEnd(settlement.periodMonth),
    // 정산서 표기는 "2026.6.1 - 6.30" 형식이다.
    periodRange: period.range
      || (period.month
        ? `${period.year}.${Number(period.month)}.1 - ${Number(period.month)}.${new Date(Number(period.year), Number(period.month), 0).getDate()}`
        : ""),
    rollup: {
      listTotal: number(rollup.listTotal),
      discountTotal: number(rollup.discountTotal),
      shippingTotal: number(rollup.shippingTotal),
      realSaleTotal: number(rollup.realSaleTotal),
      feeTotal: number(rollup.feeTotal),
      settleTotal: number(rollup.realSaleTotal) - number(rollup.feeTotal)
    },
    settleParties: [...bySettleBy.entries()].map(([party, sums]) => ({ party, ...sums })),
    channels,
    billSeparately: brand?.costConfig?.billSeparately === true,
    logistics: settlement.logistics || {},
    adCost: settlement.adCost || null,
    memo: settlement.memo && settlement.memo.length
      ? settlement.memo
      : ["당월부터 실비는 별도 청구예정입니다. (비용상의 계정과목 분리 목적 - 운송비/광고비 등)"],
    // 채널 파일을 올린 그대로 뒤에 붙인다. 정산서의 숫자가 어느 자료에서
    // 나왔는지는 그 자료가 같은 파일에 있어야 확인할 수 있다.
    sources: Object.values(settlement.uploads || {})
      .filter((up) => up && up.kind !== "logistics" && Array.isArray(up.rawRows) && up.rawRows.length)
      .map((up) => ({
        channel: up.channel,
        label: (channels.find((c) => c.code === up.channel) || {}).name || up.channel,
        fileName: up.fileName || "",
        rows: up.rawRows
      }))
  };
}

// 업로드 결과에 붙일 안내. 파서가 낸 경고에 서버 쪽 사정을 더한다.
function npbUploadWarnings(parsed, channel, excluded) {
  const out = [...(parsed?.warnings || [])];
  if (excluded?.length) {
    const names = [...new Set(excluded)].slice(0, 3).join(", ");
    out.push(`이 채널에서 빼기로 한 품목 ${excluded.length}행을 제외했습니다: ${names}`);
  }
  return out;
}

// 정산서 채널 표의 칸 구성. 채널 설정에서 고르게 하되(sheetLayout), 지정이
// 없으면 거래 형태(archetype/calcType)에서 고른다 -- 5월 발행본의 채널별
// 모양을 그대로 따른 기본값이라, 기존 채널은 설정하지 않아도 맞게 나온다.
const NPB_SHEET_LAYOUTS = new Set(["consignment", "direct", "wholesale", "vendor_ship"]);

function npbSheetLayout(meta) {
  if (NPB_SHEET_LAYOUTS.has(meta?.sheetLayout)) return meta.sheetLayout;
  const archetype = String(meta?.archetype || "");
  const category = String(meta?.category || "");
  if (category.includes("위탁배송")) return "vendor_ship";
  if (archetype === "consignment") return "consignment";
  // 대리점과 매입은 공급가(대리점가)로 넘기고 그 차액이 공제가 된다.
  if (archetype === "agency" || archetype === "purchase"
      || meta?.calcType === "margin_supply") return "wholesale";
  return "direct";
}

// 재고현황 칸 이름 맞추기. 저장된 줄은 opening/inbound/outbound/sold/nonSale/
// closing 인데 정산서는 기초·입고·출고·기말을 각각 전체/정상/불용으로 나눠
// 적는다. 이름이 어긋나 있어서 재고가 통째로 빈칸으로 나갔다.
function npbXlsxInventory(db, settlement) {
  const products = new Map(npbBases(db, settlement).products.map((p) => [p.id, p]));
  return (settlement.inventory || []).map((row) => {
    const key = String(row.productKey || row.productId || "");
    const product = products.get(key);
    // 출고(판매+비매출)는 입출고 내역 파일의 출고수량(outbound)을 쓴다.
    // 판매 줄 수량(sold)을 쓰면 기말(기초+입고-출고)이 저장된 closing
    // (기초+입고-outbound)과 어긋난다. 파일을 안 올린 옛 달만 sold 로 남는다.
    const nonSale = number(row.nonSale);
    const outbound = row.outbound != null ? number(row.outbound) : null;
    return {
      code: product?.barcode || "",
      name: row.name || product?.name || key,
      // 불용(파손 등)은 아직 따로 세지 않는다 -- 전량 정상으로 둔다.
      openOk: number(row.opening),
      openDead: 0,
      inIn: number(row.inbound),
      inReturn: 0,
      outSold: outbound != null ? Math.max(0, outbound - nonSale) : number(row.sold),
      outNonsale: nonSale,
      closeDead: 0
    };
  });
}

// DB)입출고목록. 입출고는 실비/청구의 입출고 내역(inoutFile) 업로드가 원장이다.
// 옛 달에는 없어진 업로드 탭의 입출고 원장(uploads.logistics)이 남아 있어
// 그쪽을 그대로 쓴다 — 이미 발행한 정산서가 달라지면 안 된다.
function npbXlsxLedger(db, settlement) {
  const inout = settlement.inoutFile;
  const legacy = settlement.uploads?.logistics;
  const rows = Array.isArray(inout?.rows) && inout.rows.length
    ? inout.rows
    : (Array.isArray(legacy?.rows) ? legacy.rows : []);
  if (!rows.length) return {};
  // 원장은 열 이름이 파일마다 조금씩 달라, 첫 행에서 본 순서를 그대로 쓴다.
  const headers = [...new Set(rows.flatMap((r) => Object.keys(r || {})))];
  const items = (settlement.inventory || []).map((row) => ({
    name: row.name,
    inSum: number(row.inbound),
    outSum: number(row.outbound)
  }));
  return {
    headers,
    rows: rows.map((r) => headers.map((h) => (r?.[h] === undefined ? null : r[h]))),
    summary: {
      // counts 값은 숫자(옛 모양) 또는 { count, amount } 둘 다 온다.
      outCount: Object.values(settlement.logistics?.counts || {})
        .reduce((sum, v) => sum + (typeof v === "object" ? number(v?.count) : number(v)), 0),
      items,
      totalIn: items.reduce((sum, it) => sum + it.inSum, 0),
      totalOut: items.reduce((sum, it) => sum + it.outSum, 0)
    }
  };
}

// 채널별 원본 시트. 숫자의 출처를 받는 쪽이 따라갈 수 있어야 한다.
// 그 달에 판매가 있는 채널만 싣는다 -- 0건 채널까지 넣으면 시트가 스무 장을
// 넘고 정작 볼 것을 못 찾는다.
function npbXlsxChannelSheets(db, settlement) {
  const sold = new Set();
  for (const line of settlement.lines || []) {
    if (number(line.qty) > 0) sold.add(line.channelCode || line.channel);
  }
  const sheets = [];
  const basesChannels = npbBases(db, settlement).channels;
  for (const [code, upload] of Object.entries(settlement.uploads || {})) {
    if (!sold.has(code) || upload.disabled) continue;
    const rows = Array.isArray(upload.rawRows) ? upload.rawRows : [];
    if (!rows.length) continue;
    const meta = basesChannels.find((c) => c.code === code);
    sheets.push({
      // 시트 이름은 31자 제한이 있고 : \ / ? * [ ] 를 못 쓴다.
      name: `DB)${String(meta?.name || code).replace(/[:\\/?*[\]]/g, " ")}`.slice(0, 31),
      rows: rows.slice(0, 5000)
    });
  }
  return sheets;
}

export function npbBuildXlsxSpec(db, settlement) {
  // 확정한 달은 확정 당시의 기준으로 그려야 한다. 설정을 고친 뒤 다시
  // 내려받았을 때 이미 보낸 정산서와 숫자가 달라지면 안 된다.
  const bases = npbBases(db, settlement);
  const brand = bases.brand;
  const costConfig = bases.costConfig;
  const period = settlement.period || {};
  const allChannels = bases.channels;
  const byCode = new Map();
  for (const line of settlement.lines || []) {
    const code = line.channelCode || line.channel || "unknown";
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(line);
  }
  const channels = [];
  for (const [code, lines] of byCode) {
    // 그 달에 판매가 있는 채널만 싣는다 — 수량 0인 채널을 빈 블록으로 넣으면
    // 시트가 길어지고 정작 볼 것을 찾기 어렵다. (DB)원본 시트도 같은 기준이다.)
    if (!lines.some((line) => number(line.qty) > 0)) continue;
    const meta = allChannels.find((item) => item.code === code);
    channels.push({
      name: meta?.name || code,
      // 칸 구성은 거래 형태에 따라 다르다. 어떤 칸을 쓸지는 파이썬이 정하고
      // (셀 주소를 아는 쪽이 수식을 써야 한다), 여기서는 줄 값만 넘긴다.
      layout: npbSheetLayout(meta),
      tag: meta?.category || "",
      desc: meta?.note || "",
      rows: lines.map((line) => {
        const listPrice = number(line.listPrice);
        const qty = number(line.qty);
        // 그 줄의 실매출(저장된 saleAmount)이 진실이다 — 정산 rollup·이익분배가
        // 이 값으로 계산됐으므로, 시트의 매출합계도 이 값과 같아야 재다운로드가
        // 정산서·워크시트와 어긋나지 않는다. saleAmount 가 없는 옛 줄만
        // 기준가×수량으로 되돌린다. 확정 여부로 가르지 않는다 — 할인 없이 확정된
        // 달(8월)은 saleAmount 가 정가×수량이라 차감이 저절로 0이 되고, 할인이
        // 반영돼 확정된 달(9월)은 차감이 제대로 잡힌다.
        const revenue = line.saleAmount != null
          ? number(line.saleAmount)
          : number(line.salePrice) * qty;
        const unit = qty > 0 ? revenue / qty : number(line.salePrice);
        return {
          label: line.label || line.lineLabel || line.productKey || "",
          listPrice,
          // 직매출 '할인반영가'(E)·표시용 단가. 실매출을 수량으로 나눈 실단가다.
          salePrice: unit,
          discountRate: listPrice > 0 ? Math.max(0, 1 - unit / listPrice) : 0,
          supplyPrice: number(meta?.supplyPrice) || unit,
          feeRate: number(line.feeRate),
          qty,
          // 위탁·매입 '프로모션차감'(H): 정가×수량 − 실매출. 매출합계 수식
          // (=정가×수량−차감)이 실매출과 같아진다. 할인 없는 달은 0.
          promoDiscount: Math.max(0, listPrice * qty - revenue)
        };
      })
    });
  }
  const profitSplit = (settlement.profitSplit || []).map((party) => ({
    partyName: party.partyName || party.party || "",
    ratio: party.ratio,
    amount: party.amount,
    note: party.note || "",
    excluded: Boolean(party.excluded)
  }));
  // 재고현황 머리글의 기준 일자. 기초재고는 조회기준일(stockFile.asOf, 보통
  // 전월 말일), 입고·출고는 정산월 1일~말일, 기말재고는 정산월 말일이다.
  // period 에 저장된 값이 있으면 그쪽이 이긴다 — 확정한 달의 표기를 지키려고.
  const py = Number(period.year);
  const pm = Number(period.month);
  const lastDay = py && pm ? new Date(py, pm, 0).getDate() : 0;
  const dotDate = (iso) => {
    const m = String(iso || "").match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    return m ? `${m[1]}.${Number(m[2])}.${Number(m[3])}` : "";
  };
  const prevY = pm === 1 ? py - 1 : py;
  const prevM = pm === 1 ? 12 : pm - 1;
  const prevEnd = py && pm ? `${prevY}.${prevM}.${new Date(prevY, prevM, 0).getDate()}` : "";
  return {
    period: {
      year: period.year,
      month: period.month,
      monthStart: period.monthStart || dotDate(settlement.stockFile?.asOf) || prevEnd,
      range: period.range || (lastDay ? `${py}.${pm}.1~${pm}.${lastDay}` : ""),
      monthEnd: period.monthEnd || (lastDay ? `${py}.${pm}.${lastDay}` : ""),
      start: period.start || "",
      end: period.end || ""
    },
    rollup: settlement.rollup || {},
    inventory: npbXlsxInventory(db, settlement),
    inventoryTotal: settlement.inventoryTotal || null,
    channelDbSheets: npbXlsxChannelSheets(db, settlement),
    profitSplit,
    profitSplitTotalRatio: settlement.rollup ? 1 : undefined,
    profitSplitTotalAmount: settlement.rollup?.profit,
    logistics: settlement.logistics || {},
    threePLTable: costConfig.threePlTable || [],
    channels,
    ledger: npbXlsxLedger(db, settlement),
    memo: settlement.memo || []
  };
}

async function generatePickyXlsx(spec) {
  const tmpBase = path.join(os.tmpdir(), `wooofpay-npb-picky-${crypto.randomBytes(8).toString("hex")}`);
  const inputPath = `${tmpBase}.json`;
  const outputPath = `${tmpBase}.xlsx`;
  try {
    await writeFile(inputPath, JSON.stringify(spec), "utf8");
    await execFileAsync("python3", [NPB_PICKY_SCRIPT, "--input", inputPath, "--output", outputPath], {
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024
    });
    return await readFile(outputPath);
  } finally {
    await safeUnlink(inputPath);
    await safeUnlink(outputPath);
  }
}

// 광고비 청구서는 구글시트 탭을 그대로 뒤에 싣는다. 시트를 통째로 xlsx 로
// 내려받아 그 위에 청구서 장을 얹는 편이, 셀을 하나씩 옮겨 적어 수식과 서식을
// 잃는 것보다 원본에 가깝다. 실패해도 청구서 자체는 나가야 하므로 조용히
// 넘어간다 — 시트가 비공개면 다운로드가 통째로 막히는 편이 더 나쁘다.
async function fetchAdCostWorkbook(sheetUrl) {
  const id = String(sheetUrl || "").match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/)?.[1];
  if (!id) return null;
  try {
    const response = await fetch(
      `https://docs.google.com/spreadsheets/d/${id}/export?format=xlsx`,
      { redirect: "follow" }
    );
    if (!response.ok) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    // 비공개면 로그인 HTML 이 온다.
    if (buffer.slice(0, 2).toString() !== "PK") return null;
    return buffer;
  } catch {
    return null;
  }
}

async function generateNpbInvoiceXlsx(invoice, sourceWorkbook = null) {
  const tmpBase = path.join(os.tmpdir(), `wooofpay-npb-invoice-${crypto.randomBytes(8).toString("hex")}`);
  const inputPath = `${tmpBase}.json`;
  const outputPath = `${tmpBase}.xlsx`;
  const sourcePath = `${tmpBase}-source.xlsx`;
  try {
    await writeFile(inputPath, JSON.stringify(invoice), "utf8");
    const args = [NPB_INVOICE_SCRIPT, "--input", inputPath, "--output", outputPath];
    if (sourceWorkbook) {
      await writeFile(sourcePath, sourceWorkbook);
      args.push("--source", sourcePath);
    }
    await execFileAsync("python3", args, { cwd: __dirname, maxBuffer: 40 * 1024 * 1024 });
    return await readFile(outputPath);
  } finally {
    await safeUnlink(inputPath);
    await safeUnlink(outputPath);
    await safeUnlink(sourcePath);
  }
}

async function generateNpbXlsx(spec) {
  const tmpBase = path.join(os.tmpdir(), `wooofpay-npb-xlsx-${crypto.randomBytes(8).toString("hex")}`);
  const inputPath = `${tmpBase}.json`;
  const outputPath = `${tmpBase}.xlsx`;
  try {
    await writeFile(inputPath, JSON.stringify(spec), "utf8");
    await execFileAsync("python3", [NPB_XLSX_SCRIPT, "--input", inputPath, "--output", outputPath], {
      cwd: __dirname,
      maxBuffer: 20 * 1024 * 1024
    });
    return await readFile(outputPath);
  } finally {
    await safeUnlink(inputPath);
    await safeUnlink(outputPath);
  }
}

function normalizeImportedAction(row = {}) {
  const action = String(row.action || "").trim().toLowerCase();
  if (action) return action;
  return row.entryId ? "update" : "create";
}

function getCookie(req, name) {
  const cookie = req.headers.cookie || "";
  const parts = cookie.split(";").map((v) => v.trim());
  for (const part of parts) {
    const [key, value] = part.split("=");
    if (key === name) return decodeURIComponent(value || "");
  }
  return "";
}

async function getActor(req) {
  const token = getCookie(req, "wooofpay_session");
  const session = sessions.get(token);
  if (!session || session.expiresAt < Date.now()) {
    sessions.delete(token);
    return null;
  }
  const db = await readDb();
  const admin = db.admins.find((item) => item.id === session.adminId && item.isActive);
  return admin || null;
}

function requireActor(actor, res) {
  if (!actor) {
    sendJson(res, 401, { error: "로그인이 필요합니다." });
    return false;
  }
  return true;
}

// --- 메뉴 권한 -------------------------------------------------------------
//
// 메뉴를 여기 한 곳에만 등록하면 관리자 화면의 권한 표에 자동으로 나온다.
// 새 메뉴가 생길 때 권한 화면을 따로 고칠 필요가 없다.
//
// owner 는 항상 전권이라 저장된 값을 보지 않는다 — 잘못 저장해서 스스로를
// 잠그는 사고를 구조적으로 막는다.
//
// actions 는 그 메뉴에서 의미가 있는 것만 적는다. 이력처럼 읽기만 있는 곳에
// 쓰기·삭제 체크박스를 두면 무엇을 허용한 건지 알 수 없어진다.
const MENU_REGISTRY = [
  { key: "dashboard", label: "대시보드", actions: ["view"] },
  { key: "requests", label: "입금요청", actions: ["view", "create", "edit", "delete", "pay"] },
  { key: "prices", label: "단가표", actions: ["view", "create", "edit", "delete"] },
  { key: "brands", label: "공급사", actions: ["view", "create", "edit", "delete"] },
  { key: "admins", label: "관리자", actions: ["view", "create", "edit", "delete"] },
  { key: "audits", label: "이력", actions: ["view"] },
  { key: "archive", label: "아카이브", actions: ["view", "edit"] },
  { key: "settlement", label: "정산(월 정산 생성·현황)", actions: ["view", "export", "edit"] },
  { key: "kpi", label: "KPI·손익", actions: ["view", "edit"] },
  { key: "pipeline", label: "주문매칭", actions: ["view", "apply"] },
  // 화면은 주문매칭 하나로 합쳤지만, 클로브 연결·대사 API 는 자기 권한을 그대로
  // 쓴다. 권한을 없애면 기존에 막아 둔 계정이 갑자기 열린다.
  { key: "reconcile", label: "주문매칭(클로브)", actions: ["view", "apply"] },
  { key: "npb", label: "npb정산", actions: ["view", "edit"] },
  { key: "procurement", label: "거래관리", actions: ["view", "create", "edit", "delete"] },
  // 공급사 상품 동기화. "실행·반영"은 우프 카페24 상품(재고·가격)을 실제로 바꾸고
  // 신규 상품을 등록한다.
  { key: "productsync", label: "상품동기화", actions: ["view", "apply"] },
  // 고객CS 문자(주문 품절·출고 지연 안내). 2026-12 대표만 시험 중 — 기본 권한은 아무에게도 주지 않는다.
  { key: "cs", label: "고객CS", actions: ["view", "send"] },
  // v2 지급요청. 요청은 누구나, 확인·처리완료는 경영지원, 허가는 대표.
  { key: "payments", label: "지급요청", actions: ["view", "create", "edit", "delete", "confirm", "approve", "pay"] },
  // v2 자금: 일일 자금보고·자금 일정(정기 나갈 돈/들어올 돈).
  { key: "cash", label: "자금", actions: ["view", "edit"] },
  // v2 판매: 주문접수 → 명세서 → 업체전달 → 청구·계산서 → 입금확인.
  { key: "sales", label: "판매", actions: ["view", "create", "edit", "invoice", "receive"] },
  // v2 생산: 원부자재 재고·제품 구성(BOM)·생산 기록.
  { key: "stock", label: "생산·재고", actions: ["view", "edit"] },
  // 사용가이드: 읽기는 로그인한 누구나(권한 없음), 글·이미지·양식 편집만 권한.
  { key: "guide", label: "사용가이드", actions: ["edit"] }
];

const ACTION_LABELS = {
  view: "접근·읽기",
  create: "등록",
  edit: "수정",
  delete: "삭제",
  pay: "입금완료 처리",
  export: "정산서 출력",
  apply: "실행·반영",
  invoice: "계산서 발행 처리",
  receive: "입금 확인",
  confirm: "확인",
  approve: "허가(고액)"
};

// 권한을 손대기 전의 동작. manager 는 지금까지 owner 와 같았고 operator 는
// 연동 메뉴만 막혀 있었다 — 그대로 옮겨와야 이 기능을 켜는 것만으로 누군가의
// 권한이 조용히 바뀌지 않는다.
function defaultPermissions(role) {
  const all = {};
  for (const menu of MENU_REGISTRY) {
    if (menu.key === "cs") { all[menu.key] = []; continue; } // 대표만(시험 중)
    if (role === "manager") {
      all[menu.key] = [...menu.actions];
      continue;
    }
    // operator 등 그 외 등급은 권한 기능을 켜기 전과 똑같이 둔다.
    // 연동 메뉴는 막혀 있었고, 관리자 메뉴는 목록 조회만 열려 있었다
    // (GET /api/admins 에는 검사가 없었고 생성·수정·삭제만 막혀 있었다).
    if (menu.key === "reconcile" || menu.key === "pipeline" || menu.key === "productsync") all[menu.key] = [];
    else if (menu.key === "payments") all[menu.key] = ["view", "create", "edit"];
    else if (menu.key === "cash") all[menu.key] = [];
    else if (menu.key === "sales") all[menu.key] = ["view", "create", "edit"];
    else if (menu.key === "stock") all[menu.key] = ["view", "edit"];
    else if (menu.key === "admins") all[menu.key] = ["view"];
    else all[menu.key] = [...menu.actions];
  }
  return all;
}

function actorPermissions(actor) {
  if (!actor) return {};
  const stored = actor.permissions && typeof actor.permissions === "object" ? actor.permissions : null;
  return stored || defaultPermissions(actor.role);
}

function can(actor, menuKey, action = "view") {
  if (!actor) return false;
  if (actor.role === "owner") return true;
  const menu = MENU_REGISTRY.find((item) => item.key === menuKey);
  if (!menu || !menu.actions.includes(action)) return false;
  const granted = actorPermissions(actor)[menuKey];
  return Array.isArray(granted) && granted.includes(action);
}

function requirePermission(actor, res, menuKey, action, message) {
  if (can(actor, menuKey, action)) return true;
  const menu = MENU_REGISTRY.find((item) => item.key === menuKey);
  sendJson(res, 403, {
    error: message || `${menu?.label || menuKey} ${ACTION_LABELS[action] || action} 권한이 없습니다.`
  });
  return false;
}

// 저장 시 정규화: 등록되지 않은 메뉴·액션은 버린다. 메뉴가 사라졌는데 권한만
// 남아 도는 것을 막는다.
function sanitizePermissions(raw) {
  const clean = {};
  for (const menu of MENU_REGISTRY) {
    const given = Array.isArray(raw?.[menu.key]) ? raw[menu.key] : [];
    const actions = menu.actions.filter((action) => given.includes(action));
    // 하위 권한만 주고 접근을 안 주면 화면에 못 들어가 아무 의미가 없다.
    if (actions.length && !actions.includes("view")) actions.unshift("view");
    clean[menu.key] = actions;
  }
  return clean;
}

function finalDepositAmount(item) {
  return Math.max(0, Number(item.depositAmount || 0) - Number(item.creditUsedAmount || 0));
}

// 채권 브랜드 ↔ 회생계획표 채권자, 그리고 그 채권자에게 낸 현금변제(선변제 + 완료된 해).
async function rehabPaidByBrand(db) {
  const [plan, pays] = await Promise.all([erp.get("rehabPlan", "current"), erp.list("rehabPayments")]);
  const map = {};
  if (plan) {
    for (const b of db.brands.filter((x) => x.hasReceivable && !["separate", "none"].includes(x.claimKind))) {
      const c = legacy.matchCreditor(b, plan.creditors || []);
      if (c) map[b.id] = { creditor: c, paid: rehab.creditorCashPaid(plan, pays, c) };
    }
  }
  return { plan, map };
}
// 브랜드 요약(채권잔액)이 바로 쓰도록 브랜드에 합계를 적어 둔다(회생계획표 가져오기·지급 기록 때).
async function recomputeRehabPaid(db) {
  const { map } = await rehabPaidByBrand(db);
  for (const b of db.brands) {
    const m = map[b.id];
    b.rehabCashPaid = m ? m.paid.reduce((s, p) => s + Number(p.amount || 0), 0) : 0;
    b.rehabCreditor = m ? m.creditor.creditor : "";
  }
}

function brandSummary(db, brandId) {
  const requests = db.requests.filter((item) => item.brandId === brandId);
  const pending = requests.filter((item) => PENDING_STATUSES.includes(item.status)).length;
  const total = requests.reduce((sum, item) => sum + finalDepositAmount(item), 0);
  const liveRequests = requests.filter((item) => item.status !== "deleted");
  const receivableDeducted = liveRequests.reduce((sum, item) => sum + Number(item.receivableDeduction || 0), 0);
  const creditBalance = liveRequests.reduce(
    (sum, item) => sum + Number(item.overpaidAmount || 0) - Number(item.creditUsedAmount || 0),
    0
  );
  const brand = db.brands.find((item) => item.id === brandId);
  // 옛 관리대장에서 이관한 주문의 차감(v2)도 함께 뺀다. 이관 때 브랜드에 합계를 적어 둔다.
  const legacyDeducted = Number(brand?.legacyReceivableDeducted || 0);
  // 회생 현금변제(연말에 계획표대로 낸 돈)도 채권총액에서 뺀다(대표 확인 2026-11-15).
  const rehabCashPaid = Number(brand?.rehabCashPaid || 0);
  const receivableRemaining = Math.max(0, Number(brand?.receivableTotal || 0) - receivableDeducted - legacyDeducted - rehabCashPaid);
  const latestCatalogCount = getLatestPriceCatalog(db, brandId).length;
  return { requestCount: requests.length, pendingCount: pending, totalAmount: total, receivableDeducted: receivableDeducted + legacyDeducted, legacyDeducted, rehabCashPaid, receivableRemaining, creditBalance, latestCatalogCount };
}

// 계좌번호는 숫자만 남긴다. 은행 이체등록 양식은 하이픈·공백을 받지 않고,
// 0 으로 시작하는 번호가 있어 숫자로 바꾸면 앞자리가 사라진다 — 문자열로 둔다.
function normalizeAccountNumber(value) {
  return String(value ?? "").replace(/\D/g, "");
}

// 브랜드가 계좌관리 목록에서 계좌를 골랐으면 은행·계좌·예금주를 그 계좌로 맞춘다.
function applyTransferAccount(db, brand) {
  const account = (db.transferAccounts || []).find((a) => a.id === brand.transferAccountId);
  if (!account) return;
  brand.bankName = account.bankName;
  brand.bankAccount = account.accountNumber;
  if (account.holder) brand.depositorName = account.holder;
}

// 출금통장표시(적요) 기본값. 브랜드에서 따로 정하지 않으면 "브랜드명+선매입".
function brandWithdrawMemo(brand) {
  const custom = String(brand?.withdrawMemo || "").trim();
  return custom || `${String(brand?.name || "").trim()}선매입`;
}

function hydrateBrand(db, brand) {
  const activePromotions = getActivePromotionRules(db, brand.id);
  return {
    ...brand,
    withdrawMemoDefault: brandWithdrawMemo(brand),
    ...brandSummary(db, brand.id),
    promotionSummary:
      activePromotions.length === 1
        ? `${activePromotions[0].name} (${number(activePromotions[0].commissionRate)}%)`
        : activePromotions.length > 1
          ? `${activePromotions.length}건 운영중`
          : ""
  };
}

function dashboard(db) {
  const activeRequests = db.requests.filter((item) => item.status !== "deleted");
  const realtimeRequests = activeRequests.filter((item) => item.settlementType !== "consignment" && item.status !== "consignment_unpaid");
  const pending = realtimeRequests.filter((item) => PENDING_STATUSES.includes(item.status));
  const paid = activeRequests.filter((item) => item.status === "paid");
  const consignmentUnpaid = activeRequests.filter((item) => item.status === "consignment_unpaid");
  const outstanding = activeRequests.filter((item) => item.status !== "paid");
  return {
    requestCount: outstanding.length,
    pendingCount: pending.length,
    paidCount: paid.length,
    totalPendingAmount: pending.reduce((sum, item) => sum + finalDepositAmount(item), 0),
    consignmentUnpaidCount: consignmentUnpaid.length,
    consignmentUnpaidAmount: consignmentUnpaid.reduce((sum, item) => sum + finalDepositAmount(item), 0),
    brandCount: db.brands.filter((item) => item.type === "brand").length,
    recentAudits: db.auditLogs.slice(0, 8),
    sourceRules: [
      "입금요청시트는 브랜드별 시트에서 미입금/지급대상 주문을 집계합니다.",
      "핵심 식별자는 주문번호, 원본 시트명, 원본 행 번호 조합입니다.",
      "선매입-채권은 제품매출 100%와 배송비를 입금 요청하고, 미공제 수수료를 채권액에서 차감합니다.",
      "선매입-일반(수수료)은 제품매출에서 계약 수수료를 차감하고 배송비를 더해 입금액을 계산합니다.",
      "선매입-일반(공급가)은 주문 품목의 공급가 합과 배송비를 입금액으로 계산합니다.",
      "위탁은 위탁-입금전 상태로 별도 필터링하고 실시간 대기금액 집계에서는 제외합니다."
    ]
  };
}

function sanitizePurchaseOrderLineItems(raw) {
  const source =
    Array.isArray(raw) ? raw : typeof raw === "string" && raw.trim() ? (() => {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })() : [];
  return source
    .map((item) => {
      // 차감 줄(반품·할인·상계)은 수량이나 단가를 음수로 적는다(2026-12-01 사용자 요청).
      const quantity = number(item.quantity);
      // 거래명세서·세금계산서 관례대로 금액은 전부 1원 단위 정수로 저장한다 —
      // 소수점이 섞여 들어와도 여기서 반올림되어 표기·합계에 소수점이 없다.
      const unitPrice = Math.round(number(item.unitPrice));
      // 부가세 포함 단가는 입력값을 그대로 보존한다 — 공급가에서 10%를 다시
      // 붙여 계산하면 포함가로 입력한 금액과 1원이 어긋날 수 있다. 값이 없는
      // (이 필드가 생기기 전의) 품목만 공급가 기준으로 되살린다.
      const grossUnitPrice = Math.round(number(item.grossUnitPrice))
        || unitPrice + Math.round(unitPrice * 0.1);
      return {
        id: item.id || id("poline"),
        materialId: String(item.materialId || "").trim(),
        itemCode: String(item.itemCode || "").trim(),
        itemName: String(item.itemName || "").trim(),
        spec: String(item.spec || "").trim(),
        consumerPrice: Math.round(Math.max(0, number(item.consumerPrice))),
        quantity,
        unit: String(item.unit || "").trim(),
        unitPrice,
        grossUnitPrice,
        totalPrice: Math.round(quantity * unitPrice),
        // 박스 줄(판매처 박스 단가): 수량 = 박스 수, perBox = 박스 입수. 셀메이트 파일에서 낱개로 풀 때 쓴다.
        ...(item.isShipping === true || item.isShipping === "true" ? { isShipping: true } : {}),
        ...(number(item.perBox) > 1 ? { perBox: Math.round(number(item.perBox)), baseItemName: String(item.baseItemName || "").trim(),
          boxCode: String(item.boxCode || "").trim() } : {})
      };
    })
    .filter((item) => item.itemName);
}

// 문서의 금액 기준(priceMode)에 따라 합계를 구한다. supply(부가세 별도)는
// 공급가 합에서 부가세를 얹고, gross(부가세 포함)는 포함가 합이 곧 총액이라
// 공급가액을 거꾸로 산출한다 — 어느 쪽이든 사용자가 입력한 기준 금액이
// 1원도 틀어지지 않는 방향으로 반올림한다.
// 끝전 처리(최종 합계 기준, 문서마다 고름). 절사는 0 쪽으로 버리고(음수도), 반올림은 0.5 를 바깥쪽으로.
export const DOC_ROUNDINGS = { "": "그대로", floor10: "1의 자리 절사", round10: "1의 자리 반올림", floor100: "10의 자리 절사",
  round100: "10의 자리 반올림", floor1000: "100의 자리 절사", round1000: "100의 자리 반올림" };
export function applyDocRounding(total, rounding) {
  const m = /^(floor|round)(10|100|1000)$/.exec(String(rounding || ""));
  if (!m) return total;
  const unit = Number(m[2]);
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  return sign * (m[1] === "floor" ? Math.trunc(abs / unit) : Math.round(abs / unit)) * unit;
}

export function purchaseOrderTotals(lineItems, priceMode, rounding = "") {
  let totals;
  if (priceMode === "gross") {
    const total = lineItems.reduce(
      (sum, item) => sum + Math.round(item.quantity * item.grossUnitPrice), 0);
    const subtotal = Math.round(total / 1.1);
    totals = { subtotal, vat: total - subtotal, total };
  } else {
    const subtotal = lineItems.reduce((sum, item) => sum + item.totalPrice, 0);
    const vat = Math.round(subtotal * 0.1);
    totals = { subtotal, vat, total: subtotal + vat };
  }
  // 끝전 처리: 포함가 문서는 끝전 처리한 합계에서 공급가·세액을 다시 나누고,
  // 별도 문서는 공급가·세액은 그대로 두고 합계만 맞춘다(차이는 roundingAdjust).
  const rounded = applyDocRounding(totals.total, rounding);
  const roundingAdjust = rounded - totals.total;
  if (roundingAdjust && priceMode === "gross") {
    const subtotal = Math.round(rounded / 1.1);
    totals = { subtotal, vat: rounded - subtotal, total: rounded };
  } else {
    totals = { ...totals, total: rounded };
  }
  allocateLineAmounts(lineItems, priceMode, totals);
  return { ...totals, roundingAdjust };
}

// 줄마다 공급가액·세액·합계를 적는다. 문서 합계가 원본이고, 줄 값은 그것을
// 나눈 것이다 — 줄마다 따로 반올림하면 줄의 합이 문서 합계와 몇 원씩 어긋난다.
// 끝전은 마지막 줄에서 맞춘다.
//  - 포함가(gross): 줄 포함합계 = 수량 x 포함단가, 줄 공급가액 = 줄 포함합계 / 1.1
//    (반올림), 세액 = 포함합계 - 공급가액. totalPrice 도 줄 공급가액으로 둔다
//    (반올림한 공급단가 x 수량으로 두면 100,450 처럼 합계와 어긋나 보였다).
//  - 별도(supply): 줄 공급가액 = 수량 x 단가, 세액 = 공급가액 x 10%.
export function allocateLineAmounts(lineItems, priceMode, totals) {
  if (!Array.isArray(lineItems) || !lineItems.length) return;
  let supplyLeft = totals.subtotal;
  let vatLeft = totals.vat;
  lineItems.forEach((item, index) => {
    const last = index === lineItems.length - 1;
    let supply;
    let vat;
    if (priceMode === "gross") {
      const gross = Math.round(item.quantity * item.grossUnitPrice);
      supply = last ? supplyLeft : Math.round(gross / 1.1);
      vat = last ? vatLeft : gross - supply;
      item.totalPrice = supply;
    } else {
      supply = item.totalPrice;
      vat = last ? vatLeft : Math.round(supply * 0.1);
    }
    item.supplyAmount = supply;
    item.vatAmount = vat;
    item.amount = supply + vat;
    supplyLeft -= supply;
    vatLeft -= vat;
  });
}

// 납품장소는 거래처와 달리 발주서 저장 시점의 스냅샷으로만 남는다 — 재사용
// 목록(deliveryPlaces)이 나중에 바뀌거나 지워져도 이미 발행한 발주서 내용은
// 그대로 유지되어야 하기 때문에, id 참조가 아니라 값 자체를 복사해 저장한다.
function sanitizeDeliveryPlace(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    name: String(source.name || "").trim(),
    address: String(source.address || "").trim(),
    contactName: String(source.contactName || "").trim(),
    contactPhone: String(source.contactPhone || "").trim(),
    zipcode: String(source.zipcode || "").trim().slice(0, 10),
    note: String(source.note || "").trim()
  };
}

// 발행자도 납품장소와 같은 이유로 스냅샷이어야 한다 — 오히려 여기가 더
// 중요하다. 발주서에는 사업자번호·대표자·계좌가 대외 문서로 찍히는데, 이걸
// issuerPartnerId 참조로만 들고 있으면 나중에 그 거래처 정보를 고치거나
// 삭제하는 순간 이미 발행한 과거 문서까지 조용히 바뀐다. 참조는 UI가 수정
// 폼에서 원래 고른 값을 다시 보여주는 용도로만 남기고, 실제 문서 내용은
// 저장 시점에 확정한 이 스냅샷을 쓴다.
function resolveIssuerSnapshot(db, issuerPartnerId) {
  const partner = (db.partners || []).find((item) => item.id === issuerPartnerId && item.category === "issuer");
  if (!partner) return null;
  return {
    businessName: partner.businessName || partner.name,
    businessNumber: partner.businessNumber,
    representativeName: partner.representativeName,
    address: partner.address,
    invoiceEmail: partner.invoiceEmail,
    bankInfo: [partner.bankName, partner.bankAccount].filter(Boolean).join(" ")
  };
}

// 문서번호는 별도 카운터를 두지 않고, 같은 날짜로 이미 저장된 발주서 개수에서
// 파생한다 — 저장된 데이터가 곧 진실이라 카운터가 어긋날 일이 없다.
function nextPurchaseOrderDocNo(db, orderDate, docType = "purchase_order") {
  const prefix = TRADE_DOC_PREFIXES[docType] || TRADE_DOC_PREFIXES.purchase_order;
  const dateKey = (dateOnly(orderDate) || now().slice(0, 10)).replaceAll("-", "");
  const sameDay = (db.purchaseOrders || []).filter((po) => String(po.docNo || "").startsWith(`${prefix}-${dateKey}-`));
  const maxSeq = sameDay.reduce((max, po) => Math.max(max, Number(String(po.docNo).slice(-3)) || 0), 0);
  return `${prefix}-${dateKey}-${String(maxSeq + 1).padStart(3, "0")}`;
}

function sanitizeLineItems(raw) {
  const source =
    Array.isArray(raw) ? raw : typeof raw === "string" && raw.trim() ? (() => {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })() : [];

  return source
    .map((item) => {
      const quantity = Math.max(1, number(item.quantity, 1));
      const unitSupplyPrice = number(item.unitSupplyPrice);
      const totalSupplyPrice = number(item.totalSupplyPrice, quantity * unitSupplyPrice);
      const originalPrice = number(item.originalPrice, number(item.consumerPrice));
      const discountPrice = number(item.discountPrice);
      // 현재판매가(unitSalePrice): explicit value if given, else 원판매가 - 할인가.
      const unitSalePrice = number(
        item.unitSalePrice,
        number(item.salePrice, Math.max(0, originalPrice - discountPrice))
      );
      const totalSaleAmount = number(item.totalSaleAmount, quantity * unitSalePrice);
      return {
        id: item.id || id("line"),
        priceEntryId: item.priceEntryId || "",
        // 품목별 주문번호(예: 20260917-0000068-01)와 옵션명. 카페24에서 온
        // 라인만 값이 있고 수기 입력 라인은 빈 값이다. 화이트리스트에서 빠져
        // 있으면 저장 시점에 통째로 사라져 정산서 품목번호가 순번으로 밀린다.
        orderItemCode: String(item.orderItemCode || "").trim(),
        optionName: String(item.optionName || "").trim(),
        itemCode: String(item.itemCode || "").trim(),
        // 카페24 품목코드·자체 품목코드(상품 매칭 기준 코드). 카페24에서 온 라인만 값이 있다.
        ...(item.variantCode ? { variantCode: String(item.variantCode).trim().slice(0, 40) } : {}),
        ...(item.customVariantCode ? { customVariantCode: String(item.customVariantCode).trim().slice(0, 60) } : {}),
        itemName: String(item.itemName || "").trim(),
        spec: String(item.spec || "").trim(),
        unit: String(item.unit || "").trim(),
        quantity,
        unitSupplyPrice,
        totalSupplyPrice,
        originalPrice,
        discountPrice,
        unitSalePrice,
        totalSaleAmount,
        promotionRuleId: String(item.promotionRuleId || "").trim(),
        effectiveFrom: dateOnly(item.effectiveFrom),
        effectiveTo: dateOnly(item.effectiveTo)
      };
    })
    .filter((item) => item.itemCode || item.itemName);
}

function sanitizePromotionTargets(raw) {
  const source =
    Array.isArray(raw) ? raw : typeof raw === "string" && raw.trim() ? (() => {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })() : [];

  return source
    .map((item) => {
      const itemCode = String(item.itemCode || "").trim();
      const itemName = String(item.itemName || "").trim();
      return {
        itemCode,
        itemName,
        key: normalizeItemKey(itemCode, itemName),
        label: itemCode && itemName ? `${itemCode} | ${itemName}` : itemName || itemCode
      };
    })
    .filter((item) => item.key !== "::");
}

function getLatestPriceCatalog(db, brandId = "", asOf = "") {
  // 한국 날짜 기준. 시작일이 오늘 이후인 개정 줄은 '예정'이라 오늘 가격이 아니다 — 오늘 유효한 줄이
  // 있으면 그 줄을 쓰고, 예정 줄밖에 없는 품목(새로 넣은 품목)만 가장 가까운 예정 줄을 쓴다.
  const today = dateOnly(asOf) || kstToday();
  const grouped = new Map();
  const upcoming = new Map();
  for (const entry of (db.priceEntries || []).filter((item) => item.isActive !== false)) {
    if (brandId && entry.brandId !== brandId) continue;
    if (entry.effectiveTo && entry.effectiveTo < today) continue;
    const key = `${entry.brandId}::${normalizeItemKey(entry.itemCode, entry.itemName)}`;
    const nextDate = entry.effectiveFrom || "";
    if (nextDate > today) {
      const soon = upcoming.get(key);
      if (!soon || nextDate < (soon.effectiveFrom || "")) upcoming.set(key, entry);
      continue;
    }
    const current = grouped.get(key);
    const currentDate = current?.effectiveFrom || "";
    if (!current || nextDate > currentDate || (nextDate === currentDate && entry.updatedAt > current.updatedAt)) {
      grouped.set(key, entry);
    }
  }
  for (const [key, entry] of upcoming) if (!grouped.has(key)) grouped.set(key, entry);
  return Array.from(grouped.values())
    .sort((a, b) =>
      a.brandId === b.brandId
        ? String(a.itemName || a.itemCode).localeCompare(String(b.itemName || b.itemCode), "ko")
        : String(a.brandId).localeCompare(String(b.brandId), "ko")
    )
    .map((entry) => ({
      ...entry,
      ...normalizePriceFields(entry),
      latestSupplyPrice: number(entry.supplyPrice),
      key: normalizeItemKey(entry.itemCode, entry.itemName)
    }));
}

// --- 기준 상품 매칭 도우미 ---------------------------------------------------
// 우프 상품 목록은 카페24에서 매번 받아오면 느려서, 마지막으로 불러온 것을 메모리에 둔다(재시작하면 다시 불러옴).
const productLinkCache = new Map();

function productLinkEntries(db, brandId) {
  return getLatestPriceCatalog(db, brandId).map((e) => {
    const base = productMatch.baseCodeOf(e);
    return {
      code: e.code, itemCode: e.itemCode || "", itemName: e.itemName || "", spec: e.spec || "", barcode: e.barcode || "",
      supplyPrice: number(e.supplyPrice), retailPrice: number(e.consumerPrice || e.originalPrice),
      salePrice: number(e.currentSalePrice || e.salePrice), baseCode: base.code, baseKind: base.kind,
      effectiveFrom: e.effectiveFrom || "", effectiveTo: e.effectiveTo || ""
    };
  });
}

function compactWooofProduct(p) {
  return {
    productNo: p.product_no, name: p.product_name, price: number(p.price), selling: p.selling === "T", display: p.display === "T",
    customCode: p.custom_product_code || "", productCode: p.product_code || "",
    variants: (p.variants || []).map((v) => ({
      code: v.variant_code, custom: v.custom_variant_code || "",
      label: (v.options || []).map((o) => o.value).filter(Boolean).join(" / "),
      options: (v.options || []).map((o) => ({ name: o.name, value: o.value })),
      add: number(v.additional_amount), selling: v.selling === "T", display: v.display === "T"
    }))
  };
}

// 우프 상품 ↔ 본사 상품(상품동기화 연결) → 우프 품목마다 본사 옵션·가격을 붙인다.
async function sourceOptionMap(cached) {
  const out = new Map();
  let state;
  try { state = await productSync.readState(); } catch { return out; }
  const wanted = new Set(cached.products.map((p) => String(p.productNo)));
  for (const src of Object.values(state.sources || {})) {
    for (const [wooofNo, link] of Object.entries(src.links || {})) {
      if (!wanted.has(String(wooofNo))) continue;
      const snap = src.snapshot?.[String(link.sourceNo)];
      const product = cached.products.find((p) => String(p.productNo) === String(wooofNo));
      if (!snap || !product) continue;
      const raw = product.variants.map((v) => ({ variant_code: v.code, options: v.options }));
      const { pairs } = matchSourceOptions(snap, raw, {
        valueMap: src.valueMap, linkValueMap: link.valueMap, optionMap: link.optionMap, sourceFilter: link.sourceFilter
      });
      for (const pair of pairs) {
        const add = number(pair.source?.additionalAmount);
        out.set(pair.variant.variant_code, {
          sourceId: src.id, sourceName: src.name, sourceNo: link.sourceNo, name: snap.name, url: snap.url || "",
          optionLabel: pair.source?.label || "", price: number(snap.price) + add,
          salePrice: snap.salePrice ? number(snap.salePrice) + add : 0, soldOut: Boolean(snap.soldOut)
        });
      }
    }
  }
  return out;
}

async function productLinkScanView(db, brandId, cached, links) {
  const entries = productLinkEntries(db, brandId);
  const linked = Object.fromEntries(links.map((l) => [l.variantCode, l]));
  const raw = cached.products.map((p) => ({
    product_no: p.productNo, product_name: p.name, price: p.price,
    variants: p.variants.map((v) => ({ variant_code: v.code, additional_amount: v.add, options: v.options }))
  }));
  const fullEntries = getLatestPriceCatalog(db, brandId);
  const suggestions = productMatch.suggestProductMatches({ products: raw, entries: fullEntries, links: linked });
  const suggest = {};
  for (const s of suggestions) {
    if (!s.best) continue;
    for (const pair of s.best.pairs) suggest[pair.variantCode] = { entryCode: pair.entryCode, score: s.best.score, model: s.best.model, priceHit: pair.priceHit };
  }
  const sources = await sourceOptionMap(cached);
  return {
    at: cached.at,
    products: cached.products.map((p) => ({
      ...p,
      variants: p.variants.map((v) => ({ ...v, retail: p.price + v.add, suggest: suggest[v.code] || null, source: sources.get(v.code) || null }))
    })),
    entryCount: entries.length
  };
}

// 재고 보관처: 우프 창고 + 생산처(공장). 납품지의 '재고 위치'로 고를 수 있다.
function stockLocationsOf(db) {
  return [
    { key: "HQ", name: "우프 창고" },
    ...(db.partners || []).filter((p) => p.category === "production" && p.isActive !== false).map((p) => ({ key: p.id, name: p.name }))
  ];
}
async function receiptCtx(db) {
  return { materials: db.materials || [], partners: db.partners || [], deliveryPlaces: db.deliveryPlaces || [],
    locations: stockLocationsOf(db), payments: await erp.list("payments").catch(() => []) };
}
// 발주서 입고: 재고(+) 기록을 쓰고 발주서를 입고완료로.
// stockMode: stock(생산 재고에 넣기) · later(확인만) · external_todo(셀메이트 반영 필요) · external_done(이미 반영) · none(반영 안 함)
async function receivePurchaseOrder(db, po, plan, { date, location, qtys = {}, by, auto, stockMode = "stock" }) {
  const mode = poReceipt.STOCK_MODES[stockMode] ? stockMode : "stock";
  const withQty = (l) => ({ ...l, qty: Math.round(Number(qtys[l.materialId] ?? l.qty) * 1000) / 1000 });
  const stockLines = plan.lines.map(withQty);
  const prodLines = (plan.productLines || []).map(withQty);
  let moves = [];
  if (mode === "stock" && stockLines.length) {
    moves = poReceipt.receiptMoves(po, { ...plan, lines: stockLines }, { date, location, by, auto });
    if (!moves.length) throw new Error("재고에 넣을 줄이 없습니다(입고 위치·수량 확인).");
  }
  const ids = [];
  for (const m of moves) {
    const rec = { ...m, id: id("mv"), createdAt: now() };
    await erp.put("stockMoves", rec);
    ids.push(rec.id);
  }
  const loc = stockLocationsOf(db).find((l) => l.key === (moves[0]?.location || location));
  const { pendingMode, pendingLines } = poReceipt.pendingAfterReceipt(mode, mode === "stock" ? [] : stockLines, prodLines);
  po.status = "received";
  po.receipt = { at: now(), date, by, auto: Boolean(auto), stockMode: mode, location: moves[0]?.location || location || "", locationName: loc?.name || "", moveIds: ids,
    lines: [...stockLines, ...prodLines].map((l) => ({ materialId: l.materialId, qty: l.qty, kind: l.kind || "material" })),
    pendingMode, pendingLines: pendingLines.map((l) => ({ materialId: l.materialId, name: l.name, qty: l.qty, unit: l.unit, kind: l.kind || "material" })) };
  po.updatedAt = now();
  addAudit(db, { id: "system", name: by || "자동" }, "update", "purchaseOrder", po.id,
    `${po.docNo} ${auto ? "자동 " : ""}입고 — ${poReceipt.STOCK_MODES[mode]}${loc && moves.length ? ` (${loc.name} ${moves.length}줄)` : ""}${pendingLines.length ? ` · 재고 반영 대기 ${pendingLines.length}줄` : ""}`, null, po.receipt);
}
// 예정일이 된 발주서를 자동 입고(운영에서 30분마다).
async function poReceiptTick() {
  try {
    const db = await readDb();
    const ctx = await receiptCtx(db);
    const today = kstToday();
    let done = 0;
    for (const po of db.purchaseOrders || []) {
      const plan = poReceipt.receiptPlan(po, ctx, today);
      if (!plan || !plan.autoOk || plan.expected > today) continue;
      await receivePurchaseOrder(db, po, plan, { date: plan.expected, location: plan.location?.key || "", by: "자동", auto: true, stockMode: plan.defaultMode });
      done += 1;
    }
    if (done) await writeDb(db);
  } catch (error) {
    console.error("po receipt tick failed", error.message);
  }
}

// 생산처 상세내역 줄 + 품목 연결/추천 + 단가개정 표시.
async function prodItemView(db, partner, details) {
  const preset = prodItems.PRESETS[String(partner.name || "").replace(/\s+/g, "")];
  const items = db.materials.filter((m) => m.isActive !== false && m.itemKind !== "vendorProduct"
    && (m.partnerId === partner.id || (m.altPartnerIds || []).includes(partner.id)));
  const itemIds = new Set(items.map((m) => m.id));
  const [allPrices, allLinks] = await Promise.all([erp.list("itemPrices"), erp.list("prodLineLinks")]);
  const prices = allPrices.filter((p) => itemIds.has(p.itemId));
  const links = new Map(allLinks.filter((l) => l.partnerId === partner.id).map((l) => [l.id, l]));
  // 확정한 연결에서 배운다: 같은 이름·같은 단가 → 같은 품목.
  const learned = new Map();
  for (const l of links.values()) if (l.status === "linked" && l.itemId) learned.set(`${prodItems.lineKey(l.lineName)}|${l.unitPrice}`, l.itemId);
  const lines = prodItems.flattenDetails(details).map((line) => {
    const link = links.get(line.lineId) || null;
    const suggest = link ? null : prodItems.suggestLine(line, { items, prices, learned });
    const itemId = link?.status === "linked" ? link.itemId : "";
    return { ...line, link, suggest, suspicious: prodItems.amountSuspicious(line),
      revision: itemId ? prodItems.revisionLabel(prices, itemId, line.date) : "",
      expected: itemId ? (prodItems.priceAt(prices, itemId, line.date)?.price ?? null) : null };
  });
  return {
    items: items.map((m) => ({ id: m.id, code: m.code || "", name: m.itemName, type: m.materialType || "", group: m.group || "", aliases: m.aliases || [],
      sizeTag: m.sizeTag || "", validFrom: m.validFrom || "",
      prices: prodItems.priceSteps(prices, m.id).map((p) => ({ from: p.effectiveFrom, price: p.price })) })),
    lines, hasPreset: Boolean(preset),
    presetDone: Boolean(preset) && preset.every((p) => items.some((m) => String(m.itemName).replace(/\s+/g, "") === p.name.replace(/\s+/g, "")))
  };
}

function isAliasActive(alias, onDate = "") {
  const targetDate = dateOnly(onDate) || now().slice(0, 10);
  const from = dateOnly(alias.validFrom) || "0000-01-01";
  const to = dateOnly(alias.validTo) || "9999-12-31";
  return alias.isActive !== false && from <= targetDate && targetDate <= to;
}

function getActivePriceAliases(db, brandId = "", onDate = "") {
  return (db.priceAliases || [])
    .filter((alias) => (!brandId || alias.brandId === brandId) && isAliasActive(alias, onDate))
    .sort((a, b) => (b.validFrom || "").localeCompare(a.validFrom || "") || b.updatedAt.localeCompare(a.updatedAt));
}

function rangesOverlap(fromA = "", toA = "", fromB = "", toB = "") {
  const startA = dateOnly(fromA) || "0000-01-01";
  const endA = dateOnly(toA) || "9999-12-31";
  const startB = dateOnly(fromB) || "0000-01-01";
  const endB = dateOnly(toB) || "9999-12-31";
  return startA <= endB && startB <= endA;
}

function priceAliasWithRefs(db, alias) {
  const brand = db.brands.find((item) => item.id === alias.brandId);
  const target = (db.priceEntries || []).find((item) => item.id === alias.priceEntryId);
  return {
    ...alias,
    brandName: brand?.name || "",
    targetItemCode: target?.itemCode || "",
    targetItemName: target?.itemName || ""
  };
}

function priceEntryWithBrand(db, entry) {
  const brand = db.brands.find((item) => item.id === entry.brandId);
  return {
    ...entry,
    ...normalizePriceFields(entry),
    brandName: brand?.name || "",
    latest: getLatestPriceCatalog(db, entry.brandId).some((item) => item.id === entry.id)
  };
}

// v2 판매처 가격: 값을 매길 품목. NPB 제품 + PB/NPB 사업부 브랜드의 단가표 품목.
function pricingItems(db) {
  const npbBrand = new Map((db.npb?.brands || []).map((b) => [b.id, b.name]));
  const items = (db.npb?.products || []).map((p) => ({ ref: `npb:${p.id}`, code: p.barcode || "", name: p.name,
    brandId: p.brandId, brandName: npbBrand.get(p.brandId) || "", listPrice: number(p.listPrice), source: "NPB 제품" }));
  const brandById = new Map((db.brands || []).map((b) => [b.id, b]));
  for (const e of getLatestPriceCatalog(db)) {
    const b = brandById.get(e.brandId);
    if (!b || !["pb", "npb"].includes(b.businessUnit)) continue;
    items.push({ ref: `it:${e.code || e.id}`, code: e.code || "", name: e.itemName || e.itemCode, brandId: b.id, brandName: b.name,
      listPrice: number(e.originalPrice || e.consumerPrice), source: "단가표" });
  }
  return items;
}

// 판매처에 실제로 쓴 단가: 판매처와 연결된 거래처에 낸 명세서 + 판매처를 고른 판매 주문.
async function pricingUsedPrices(db) {
  const items = pricingItems(db);
  const byName = new Map(items.map((it) => [normalizeItemKey("", it.name), it]));
  const byCode = new Map(items.filter((it) => it.code).map((it) => [it.code, it]));
  const match = (li) => byCode.get(String(li.itemCode || "").trim()) || byName.get(normalizeItemKey("", li.itemName));
  const out = [];
  const push = (channelId, li, priceMode, date, docNo) => {
    const it = match(li);
    if (!it) return;
    const gross = priceMode === "gross";
    out.push({ channelId, itemRef: it.ref, itemName: it.name, date, docNo,
      unitPrice: gross ? number(li.grossUnitPrice) : number(li.unitPrice), vatMode: gross ? "included" : "excluded" });
  };
  for (const ch of db.salesChannels || []) {
    if (!ch.partnerId) continue;
    for (const po of (db.purchaseOrders || []).filter((p) => p.docType === "statement" && p.partnerId === ch.partnerId)) {
      for (const li of po.lineItems || []) push(ch.id, li, po.priceMode, po.orderDate || String(po.createdAt || "").slice(0, 10), po.docNo);
    }
  }
  for (const o of await erp.list("salesOrders")) {
    if (!o.salesChannelId || o.status === "cancelled") continue;
    for (const li of o.lineItems || []) push(o.salesChannelId, li, o.priceMode, o.orderDate, o.code);
  }
  return out;
}


// 목록을 한 번에 변환할 때 쓴다.
//
// 항목마다 priceEntryWithBrand 를 부르면 그 안에서 단가표 전체를 다시 훑고
// 정렬한다 — 463개면 463번이고, 그 사이 이벤트 루프가 멈춰 동시에 처리 중인
// 다른 응답까지 전부 대기한다. "최신" 판정과 브랜드 조회를 한 번만 만들어 쓴다.
// 그룹 키에 brandId 가 들어 있어 전체 기준 최신 집합은 브랜드별 결과와 같다.
function priceEntriesWithBrand(db, entries) {
  const brandById = new Map((db.brands || []).map((brand) => [brand.id, brand]));
  const latestIds = new Set(getLatestPriceCatalog(db).map((item) => item.id));
  return entries.map((entry) => ({
    ...entry,
    ...normalizePriceFields(entry),
    brandName: brandById.get(entry.brandId)?.name || "",
    latest: latestIds.has(entry.id)
  }));
}

function applyImportedPriceWorkbook(db, actor, brand, rows) {
  const nextDb = structuredClone(db);
  const result = { created: 0, updated: 0, revised: 0, deleted: 0, skipped: 0 };
  const errors = [];

  for (const row of rows) {
    const action = normalizeImportedAction(row);
    if (row.brandName && row.brandName !== brand.name) {
      errors.push(`${row.rowNumber}행: 브랜드명이 선택한 브랜드와 다릅니다.`);
      continue;
    }
    // 숫자 칸에 숫자가 아닌 글자(엑셀 읽기에서 표시해 둠)
    const badNumber = ["supplyPrice", "originalPrice", "discountPrice", "salePrice"].find((k) => typeof row[k] === "string" && row[k].startsWith("__invalid__:"));
    if (badNumber) {
      const label = { supplyPrice: "공급가", originalPrice: "원판매가", discountPrice: "할인가", salePrice: "현재판매가" }[badNumber];
      errors.push(`${row.rowNumber}행: ${label} '${row[badNumber].slice(12)}'는 숫자가 아닙니다.`);
      continue;
    }
    if (action === "delete") {
      if (!row.entryId) {
        errors.push(`${row.rowNumber}행: 삭제는 entryId가 필요합니다.`);
        continue;
      }
      const linkedAlias = (nextDb.priceAliases || []).find((item) => item.priceEntryId === row.entryId && item.isActive !== false);
      if (linkedAlias) {
        errors.push(`${row.rowNumber}행: 참조 중인 품목 별칭이 있어 삭제할 수 없습니다.`);
        continue;
      }
      const index = (nextDb.priceEntries || []).findIndex((item) => item.id === row.entryId && item.brandId === brand.id);
      if (index === -1) {
        errors.push(`${row.rowNumber}행: 삭제할 단가 이력을 찾지 못했습니다.`);
        continue;
      }
      nextDb.priceEntries.splice(index, 1);
      result.deleted += 1;
      continue;
    }

    // '수정' 줄이 기존 단가 이력(entryId)을 가리키면 빈칸은 수정 없음(기존 값 유지), '-' 는 지움.
    const existingEntry = action !== "revise" && action !== "create" && row.entryId
      ? (nextDb.priceEntries || []).find((item) => item.id === row.entryId && item.brandId === brand.id) || null
      : null;
    if (existingEntry) {
      const keep = (value, current) => (value === null || value === undefined || String(value).trim() === "" ? current : String(value).trim() === "-" ? "" : value);
      const priceInput = {
        originalPrice: keep(row.originalPrice, existingEntry.originalPrice ?? existingEntry.consumerPrice),
        discountPrice: keep(row.discountPrice, existingEntry.discountPrice),
        salePrice: keep(row.salePrice, existingEntry.salePrice)
      };
      const patch = {
        itemCode: String(keep(row.itemCode, existingEntry.itemCode) || "").trim(),
        itemName: String(keep(row.itemName, existingEntry.itemName) || "").trim(),
        spec: String(keep(row.spec, existingEntry.spec) || "").trim(),
        unit: String(keep(row.unit, existingEntry.unit) || "").trim(),
        barcode: String(keep(row.barcode, existingEntry.barcode) || "").trim(),
        supplyPrice: number(keep(row.supplyPrice, existingEntry.supplyPrice)),
        ...normalizePriceFields(priceInput),
        effectiveFrom: dateOnly(row.effectiveFrom) || existingEntry.effectiveFrom || kstToday(),
        effectiveTo: String(row.effectiveTo || "").trim() === "-" ? "" : dateOnly(row.effectiveTo) || existingEntry.effectiveTo || "",
        note: String(keep(row.note, existingEntry.note) || "").trim(),
        isActive: row.isActive === null || row.isActive === undefined ? existingEntry.isActive !== false : row.isActive !== false && row.isActive !== "false"
      };
      // 사람이 고치는 칸만 비교한다(계산해 채우는 consumerPrice·currentSalePrice 는 예전 줄에 없을 수 있음).
      const before = normalizePriceFields(existingEntry);
      const was = { ...existingEntry, originalPrice: before.originalPrice, discountPrice: before.discountPrice, salePrice: before.salePrice };
      const changed = ["itemCode", "itemName", "spec", "unit", "barcode", "supplyPrice", "originalPrice", "discountPrice", "salePrice", "effectiveFrom", "effectiveTo", "note", "isActive"]
        .some((key) => (typeof patch[key] === "number"
          ? number(was[key]) !== number(patch[key])
          : String(was[key] ?? "") !== String(patch[key] ?? "")));
      if (changed) {
        Object.assign(existingEntry, patch, { updatedAt: now() });
        result.updated += 1;
      } else {
        result.skipped += 1;
      }
      continue;
    }

    const itemCode = String(row.itemCode || "").trim();
    const itemName = String(row.itemName || "").trim();
    if (!itemCode && !itemName) {
      result.skipped += 1;
      continue;
    }

    const payload = {
      brandId: brand.id,
      itemCode,
      itemName,
      spec: String(row.spec || "").trim(),
      unit: String(row.unit || "").trim(),
      barcode: String(row.barcode || "").trim(),
      supplyPrice: number(row.supplyPrice),
      ...normalizePriceFields({
        originalPrice: row.originalPrice,
        consumerPrice: row.consumerPrice,
        discountPrice: row.discountPrice,
        salePrice: row.salePrice
      }),
      effectiveFrom: dateOnly(row.effectiveFrom) || kstToday(),
      effectiveTo: dateOnly(row.effectiveTo) || "",
      note: String(row.note || "").trim(),
      isActive: row.isActive !== false && row.isActive !== "false"
    };

    if (action === "revise") {
      nextDb.priceEntries.unshift({
        id: id("price"),
        ...payload,
        createdAt: now(),
        updatedAt: now()
      });
      result.revised += 1;
      continue;
    }

    let target = null;
    if (row.entryId) {
      target = (nextDb.priceEntries || []).find((item) => item.id === row.entryId && item.brandId === brand.id) || null;
      if (!target && action === "update") {
        errors.push(`${row.rowNumber}행: 수정할 단가 이력을 찾지 못했습니다.`);
        continue;
      }
    }
    if (!target) {
      target = (nextDb.priceEntries || []).find((item) =>
        item.brandId === brand.id &&
        normalizeItemKey(item.itemCode, item.itemName) === normalizeItemKey(payload.itemCode, payload.itemName) &&
        (item.effectiveFrom || "") === payload.effectiveFrom
      ) || null;
    }

    if (target) {
      const changed = Object.entries(payload).some(([key, value]) => {
        if (typeof value === "number") return number(target[key]) !== number(value);
        return String(target[key] || "") !== String(value || "");
      });
      if (changed) {
        Object.assign(target, payload, { updatedAt: now() });
        result.updated += 1;
      } else {
        result.skipped += 1;
      }
    } else {
      nextDb.priceEntries.unshift({
        id: id("price"),
        ...payload,
        createdAt: now(),
        updatedAt: now()
      });
      result.created += 1;
    }
  }

  if (errors.length) {
    return { ok: false, errors };
  }

  addAudit(
    nextDb,
    actor,
    "bulk_import",
    "price_entry",
    brand.id,
    `${brand.name} 단가표 Excel 반영`,
    null,
    { brandId: brand.id, ...result }
  );
  return { ok: true, db: nextDb, result };
}

function calculateSettlement(input, brand = {}) {
  const lineItems = sanitizeLineItems(input.lineItems);
  const settlementType = settlementTypes.has(input.settlementType)
    ? input.settlementType
    : settlementTypes.has(brand.settlementType)
      ? brand.settlementType
      : "prepay_fee";
  const productSalesAmount = number(input.productSalesAmount, number(input.depositAmount));
  const derivedProductSalesAmount = lineItems.reduce((sum, item) => sum + number(item.totalSaleAmount), 0);
  const effectiveProductSalesAmount = derivedProductSalesAmount > 0 ? derivedProductSalesAmount : productSalesAmount;
  const derivedSupplyAmount = lineItems.reduce((sum, item) => sum + number(item.totalSupplyPrice), 0);
  const supplyAmount = lineItems.length ? derivedSupplyAmount : number(input.supplyAmount);
  // 배송비 기준금액: 브랜드 설정에 따라 제품매출 또는 공급가 합계로 임계 판정.
  const shippingBase = shippingThresholdBaseAmount(brand, {
    salesAmount: effectiveProductSalesAmount,
    supplyAmount
  });
  const baseShippingFee = number(input.baseShippingFee, calculateBaseShippingFee(brand, shippingBase));
  const extraShippingFee = number(input.extraShippingFee);
  const shippingFee = baseShippingFee + extraShippingFee;
  const promotionContext = input._promotionContext || null;
  // When line items are present, the promotion context already aggregated the
  // per-line discount (each line may carry its own rule); use it directly.
  // Otherwise fall back to the order-level discount from the brand-wide rule.
  const discountAmount = Number.isFinite(promotionContext?.discountAmount)
    ? number(promotionContext.discountAmount)
    : computeDiscountAmount(promotionContext, effectiveProductSalesAmount);
  const adjustedProductSales = Math.max(0, effectiveProductSalesAmount - discountAmount);
  const commissionRate = promotionContext ? number(promotionContext.commissionRate) : number(input.commissionRate, number(brand.commissionRate));
  const commissionAmount = Number.isFinite(promotionContext?.commissionAmount)
    ? number(promotionContext.commissionAmount)
    : Math.round(adjustedProductSales * (commissionRate / 100));
  const hasReceivable = input.hasReceivable === true || input.hasReceivable === "true" || brand.hasReceivable || settlementType === "prepay_debt";
  const receivableMargin = Math.max(0, adjustedProductSales - supplyAmount - (settlementType === "prepay_supply" && hasReceivable ? baseShippingFee : 0));

  let depositAmount = number(input.depositAmount);
  if (settlementType === "prepay_debt") {
    depositAmount = adjustedProductSales + shippingFee;
  } else if (settlementType === "prepay_supply") {
    depositAmount = hasReceivable ? adjustedProductSales + extraShippingFee : supplyAmount + shippingFee;
  } else if (settlementType === "direct_purchase") {
    depositAmount = adjustedProductSales + shippingFee;
  } else if (settlementType === "prepay_fee" || settlementType === "consignment") {
    depositAmount = adjustedProductSales - commissionAmount + shippingFee;
  }

  // 최종입금액 수동 고정. 주문매칭으로 자동 계산한 건이라도 업체의 절사·반올림
  // 방식이 우리 공식과 달라 몇십 원 어긋나는 일이 있고, 송금은 업체 청구액에
  // 맞춰야 한다. 사람이 고쳐 둔 금액은 재계산이 와도 지지 않는다. 공식값은
  // calcDepositAmount 로 함께 남겨, 화면이 차이를 보여주고 되돌릴 수 있게 한다.
  const calcDepositAmount = depositAmount;
  const depositAmountManual =
    (input.depositAmountManual === true || input.depositAmountManual === "true")
    && number(input.depositAmount) > 0;
  if (depositAmountManual) depositAmount = number(input.depositAmount);

  const isDirect = settlementType === "direct_purchase";
  return {
    settlementType,
    productSalesAmount: effectiveProductSalesAmount,
    baseShippingFee,
    extraShippingFee,
    extraShippingNote: String(input.extraShippingNote || "").trim(),
    shippingFee,
    promotionRuleId: isDirect ? "" : (promotionContext?.primaryRuleId || ""),
    promotionRuleName: isDirect ? "" : (promotionContext?.name || ""),
    appliedPromotionRules: isDirect ? [] : (promotionContext?.appliedRules || []),
    commissionRate: isDirect ? 0 : commissionRate,
    commissionAmount: isDirect ? 0 : commissionAmount,
    supplyAmount: isDirect ? 0 : supplyAmount,
    depositAmount,
    depositAmountManual,
    calcDepositAmount,
    receivableDeduction: isDirect ? 0 : (hasReceivable ? (settlementType === "prepay_supply" ? receivableMargin : Math.round(effectiveProductSalesAmount * number(brand.commissionRate) / 100) + Math.round(number(input.cancelledAmount) * (1 - number(brand.commissionRate) / 100))) : 0),
    lineItems: isDirect ? [] : lineItems
  };
}

function csvEscape(value) {
  const text = value == null ? "" : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replaceAll("\"", "\"\"")}"`;
  return text;
}

function requestRows(db, brandId = "") {
  return db.requests
    .filter((item) => !brandId || item.brandId === brandId)
    .filter((item) => item.status !== "deleted")
    .slice()
    .sort((a, b) => String(a.orderNo || "").localeCompare(String(b.orderNo || ""), "en", { numeric: true }))
    .map((item) => {
      const brand = db.brands.find((b) => b.id === item.brandId);
      return {
        brand: item.brandName || brand?.name || "",
        settlementType: item.settlementType,
        orderNo: item.orderNo,
        customerName: item.customerName,
        lineItemsSummary: sanitizeLineItems(item.lineItems).map((line) => `${line.itemName || line.itemCode}${line.optionName ? ` - 옵션 : ${line.optionName}` : ""} x${line.quantity}`).join(", "),
        depositAmount: item.depositAmount,
        expectedDepositDate: item.expectedDepositDate,
        cutoffNote: item.cutoffNote,
        sourceSheet: item.sourceSheet,
        sourceRow: item.sourceRow,
        requiredMemo: item.requiredMemo,
        productSalesAmount: item.productSalesAmount,
        shippingFee: item.shippingFee,
        baseShippingFee: item.baseShippingFee,
        extraShippingFee: item.extraShippingFee,
        extraShippingNote: item.extraShippingNote,
        promotionRuleName: item.promotionRuleName,
        appliedPromotionRulesSummary: Array.isArray(item.appliedPromotionRules)
          ? item.appliedPromotionRules.map((rule) => rule.name).filter(Boolean).join(", ")
          : "",
        commissionRate: item.commissionRate,
        commissionAmount: item.commissionAmount,
        supplyAmount: item.supplyAmount,
        receivableDeduction: item.receivableDeduction,
        businessName: item.businessName,
        businessNumber: item.businessNumber,
        depositorName: item.depositorName,
        status: item.status,
        paidAmount: item.paidAmount,
        paidAt: item.paidAt
      };
    });
}

const exportColumns = [
  ["brand", "브랜드"],
  ["settlementType", "정산유형"],
  ["orderNo", "주문번호"],
  ["customerName", "주문자명"],
  ["productSalesAmount", "제품매출"],
  ["lineItemsSummary", "품목"],
  ["shippingFee", "배송비"],
  ["promotionRuleName", "적용 프로모션"],
  ["appliedPromotionRulesSummary", "적용 프로모션 상세"],
  ["commissionRate", "수수료율"],
  ["commissionAmount", "수수료"],
  ["supplyAmount", "공급가합"],
  ["depositAmount", "업체 실 입금액"],
  ["receivableDeduction", "채권차감액"],
  ["expectedDepositDate", "입금(예정)일자"],
  ["cutoffNote", "출고마감시간"],
  ["sourceSheet", "원본 시트"],
  ["sourceRow", "행 번호"],
  ["requiredMemo", "필수 메모 및 계좌번호 확인 (필요시)"],
  ["businessName", "사업자명"],
  ["businessNumber", "사업자번호"],
  ["depositorName", "계좌예금주명"],
  ["status", "상태"],
  ["paidAmount", "실입금액"],
  ["paidAt", "입금일"]
];

function toCsv(rows) {
  return [
    exportColumns.map(([, label]) => csvEscape(label)).join(","),
    ...rows.map((row) => exportColumns.map(([key]) => csvEscape(row[key])).join(","))
  ].join("\n");
}

function toExcelHtml(rows, title) {
  const head = exportColumns.map(([, label]) => `<th>${escapeHtml(label)}</th>`).join("");
  const body = rows
    .map((row) => {
      const cells = exportColumns.map(([key]) => `<td>${escapeHtml(row[key] ?? "")}</td>`).join("");
      return `<tr>${cells}</tr>`;
    })
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(
    title
  )}</title></head><body><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></body></html>`;
}

const paymentLogColumns = [
  ["loggedAt", "처리시각"],
  ["paidAt", "입금일"],
  ["brandName", "브랜드"],
  ["orderNo", "주문번호"],
  ["customerName", "주문자명"],
  ["depositAmount", "요청입금액"],
  ["paidAmount", "실입금액"],
  ["actorName", "처리자"],
  ["mode", "처리방식"],
  ["requestId", "요청ID"],
  ["batchId", "배치ID"]
];

function paymentLogRows(db) {
  return (db.paymentLogs || []).map((item) => ({
    loggedAt: item.loggedAt,
    paidAt: item.paidAt,
    brandName: item.brandName,
    orderNo: item.orderNo,
    customerName: item.customerName,
    depositAmount: item.depositAmount,
    paidAmount: item.paidAmount,
    actorName: item.actorName,
    mode: item.mode,
    requestId: item.requestId,
    batchId: item.batchId || ""
  }));
}

function toCsvWithColumns(rows, columns) {
  return [
    columns.map(([, label]) => csvEscape(label)).join(","),
    ...rows.map((row) => columns.map(([key]) => csvEscape(row[key])).join(","))
  ].join("\n");
}

function toExcelHtmlWithColumns(rows, columns, title) {
  const head = columns.map(([, label]) => `<th>${escapeHtml(label)}</th>`).join("");
  const body = rows
    .map((row) => {
      const cells = columns.map(([key]) => `<td>${escapeHtml(row[key] ?? "")}</td>`).join("");
      return `<tr>${cells}</tr>`;
    })
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><table border="1"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></body></html>`;
}

function buildArchivePayload(db, brandId = "") {
  const brand = brandId ? db.brands.find((item) => item.id === brandId) : null;
  const rows = requestRows(db, brandId);
  return {
    archiveName: brand ? `${brand.name} 입금요청 아카이브` : "전체 입금요청 아카이브",
    brandId: brand?.id || "",
    brandName: brand?.name || "전체",
    rows,
    columns: exportColumns.map(([key, label]) => ({ key, label })),
    sentAt: now()
  };
}

async function syncArchive(db, actor, brandId = "", reason = "manual") {
  const brand = brandId ? db.brands.find((item) => item.id === brandId) : null;
  const payload = buildArchivePayload(db, brandId);
  let webhookResult = null;
  if (process.env.GOOGLE_APPS_SCRIPT_WEBHOOK_URL) {
    try {
      const response = await fetch(process.env.GOOGLE_APPS_SCRIPT_WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...payload, reason })
      });
      webhookResult = { status: response.status, body: await response.text() };
    } catch (error) {
      webhookResult = { status: 0, body: error.message };
    }
  }
  const archive = {
    id: id("archive"),
    brandId: brand?.id || "",
    brandName: brand?.name || "전체",
    rowCount: payload.rows.length,
    googleSheetUrl: brand?.googleSheetUrl || "",
    webhookEnabled: Boolean(process.env.GOOGLE_APPS_SCRIPT_WEBHOOK_URL),
    webhookResult,
    reason,
    createdAt: now()
  };
  db.archiveHistory.unshift(archive);
  db.archiveHistory = db.archiveHistory.slice(0, 200);
  addAudit(db, actor, "archive", "google_sheet", archive.id, `${archive.brandName} 아카이브 동기화`, null, archive);
  return { archive, payload };
}

// Fire-and-forget archive sync: keeps the slow Google Sheet webhook off the
// HTTP critical path. The primary mutation is already persisted by the handler
// before this runs; here we sync each affected brand then persist the archive
// records in one extra write. Errors are logged, never surfaced to the client.
function syncArchiveInBackground(db, actor, brandIds, reason) {
  const ids = (Array.isArray(brandIds) ? brandIds : [brandIds]).filter(Boolean);
  if (!ids.length) return;
  (async () => {
    try {
      for (const brandId of ids) {
        await syncArchive(db, actor, brandId, reason);
      }
      await writeDb(db);
    } catch (error) {
      console.error("background archive sync failed", error);
    }
  })();
}

function addPaymentLog(db, actor, request, { paidAt, paidAmount, mode = "single", batchId = "" }) {
  db.paymentLogs.unshift({
    id: id("paylog"),
    requestId: request.id,
    brandId: request.brandId,
    brandName: request.brandName,
    orderNo: request.orderNo,
    customerName: request.customerName,
    depositAmount: number(request.depositAmount),
    paidAmount: number(paidAmount, number(request.depositAmount)),
    paidAt: paidAt || "",
    actorId: actor?.id || "system",
    actorName: actor?.name || "System",
    mode,
    batchId,
    loggedAt: now()
  });
  db.paymentLogs = db.paymentLogs.slice(0, 5000);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;");
}

function contentDisposition(filename) {
  return `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

// --- Clobe (클로브ai) MCP integration -------------------------------------

// In-flight authorization attempts. Deliberately not persisted: a PKCE verifier
// is single-use and short-lived, and a server restart mid-login should just
// make the user click connect again rather than leave a usable secret on disk.
const clobePendingAuth = new Map();
const CLOBE_AUTH_TTL_MS = 10 * 60 * 1000;

// WooofPay only ever settles 주식회사 우프컴퍼니. The clobe account can also see
// 베럴즈/엘브이더블유/픽키파크, so the company is pinned by business number —
// stable across renames, and it keeps another company's banking out of reach.
const CLOBE_COMPANY_BIZ_NO = "3148700725";

function clobePickCompany(companies) {
  return (companies || []).find((item) => String(item.businessRegNo || "") === CLOBE_COMPANY_BIZ_NO) || null;
}

function clobeRedirectUri(req) {
  const configured = String(process.env.PUBLIC_BASE_URL || "").trim().replace(/\/$/, "");
  if (configured) return `${configured}/api/clobe/callback`;
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`;
  const proto = forwardedProto || (/^localhost|^127\.0\.0\.1/.test(String(host)) ? "http" : "https");
  return `${proto}://${host}/api/clobe/callback`;
}

function clobeIsConnected(db) {
  return Boolean(db.clobe?.refreshToken && db.clobe?.clientId);
}

// Returns a usable access token, refreshing and persisting when the stored one
// is at or near expiry. clobe has no client_credentials grant, so if the
// refresh token itself is rejected the only fix is a human re-login.
// 클로브는 갱신할 때마다 새 갱신 토큰을 내주고 이전 것을 버린다. 두 요청이
// 동시에 갱신하면 늦게 도착한 쪽이 이미 폐기된 토큰을 쓰게 되고, 그 실패가
// 저장된 토큰까지 죽은 것으로 만든다. 그래서 갱신은 한 번에 하나만 태운다.
let clobeRefreshInFlight = null;

async function clobeAccessToken(db) {
  const state = db.clobe;
  if (!clobeIsConnected(db)) throw new Error("클로브가 연결되지 않았습니다. 먼저 연결하세요.");
  const expiresAt = state.expiresAt ? new Date(state.expiresAt).getTime() : 0;
  if (state.accessToken && expiresAt - Date.now() > 60000) {
    return clobe.openSecret(state.accessToken);
  }
  if (clobeRefreshInFlight) return clobeRefreshInFlight;
  clobeRefreshInFlight = (async () => {
    let tokens;
    try {
      tokens = await clobe.refreshTokens({
        clientId: state.clientId,
        refreshToken: clobe.openSecret(state.refreshToken)
      });
    } catch (error) {
      // 화면이 이 사실을 알아야 "대조를 눌러 봐야 아는" 상태를 벗어난다.
      state.reauthRequiredAt = now();
      await writeDb(db);
      const failure = new Error(`클로브 재인증이 필요합니다: ${error.message}`);
      failure.needsReauth = true;
      throw failure;
    }
    state.accessToken = clobe.sealSecret(tokens.accessToken);
    if (tokens.refreshToken) state.refreshToken = clobe.sealSecret(tokens.refreshToken);
    state.expiresAt = tokens.expiresAt;
    state.reauthRequiredAt = "";
    await writeDb(db);
    return tokens.accessToken;
  })().finally(() => {
    clobeRefreshInFlight = null;
  });
  return clobeRefreshInFlight;
}

// 자금일보·기간 조회에 넣을 클로브 예정: 판매처(PG·마켓) 정산 예정 + 카드 결제 예정 + 담당자가 '넣기'로 고른 클로브 자금 계획.
// 실패하면 빈 목록. review 는 담당자가 아직 고르지 않은 클로브 일정.
async function clobePlan(db, company, start, end) {
  try {
    const companyId = await clobeCompanyIdFor(db, company);
    if (!companyId) return { lines: [], review: { pending: [], decided: [] } };
    const [revenue, plan, cards, choiceList] = await Promise.all([
      clobeCall(db, "get_monthly_revenue", { companyId, startDate: start, endDate: end, dateBasis: "SETTLEMENT_DATE", timeUnit: "DAILY", size: 200 }).catch(() => null),
      clobeCall(db, "get_expense_plan_items", { companyId, size: 100 }).catch(() => null),
      clobeCall(db, "get_expense_plan_card_billing_forecast", { companyId }).catch(() => null),
      erp.list("clobePlanChoices")
    ]);
    const choices = Object.fromEntries(choiceList.map((c) => [c.id, c]));
    return { lines: cashReport.clobeLines({ revenue, plan, cards, choices, start, end }), review: cashReport.clobeReview(plan, choices) };
  } catch { return { lines: [], review: { pending: [], decided: [] } }; }
}
async function clobeCall(db, tool, input) {
  const accessToken = await clobeAccessToken(db);
  return clobe.callTool(accessToken, tool, input);
}

// Pulls every bank transaction in the range, following the keyset cursor.
// Capped so a wide date range can't spin forever. Omit direction for both ways.
async function clobeFetchTransactions(db, { startDate, endDate, direction = null }) {
  if (!clobeIsConnected(db)) throw new Error("클로브가 연결되지 않았습니다. 먼저 연결하세요.");
  const companyId = db.clobe.companyId;
  if (!companyId) throw new Error("대사 대상 회사를 먼저 선택하세요.");
  const collected = [];
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const payload = await clobeCall(db, "get_labeled_transactions", {
      companyId,
      startDate,
      endDate,
      size: 100,
      ...(direction ? { direction } : {}),
      ...(cursor ? { cursor } : {})
    });
    collected.push(...(payload.content || []));
    if (!payload.hasNext || !payload.nextCursor) break;
    cursor = payload.nextCursor;
  }
  return collected;
}

// Adapts clobe transactions to the Korean-keyed row shape the settlement
// engine already expects from an uploaded bank XLSX, so computeSettlementResult
// works identically whether the data came from a file or from clobe.
// Mirrors the columns read by bankBrandMovements/bankRowMatchesBrand.
function clobeRowsToBankRows(transactions, accountIds = []) {
  const allowed = accountIds.length ? new Set(accountIds.map(Number)) : null;
  return transactions
    .filter((tx) => !allowed || allowed.has(Number(tx.accountId)))
    .map((tx) => {
      const at = String(tx.transactionAt || "");
      return {
        "거래 연도": Number(at.slice(0, 4)) || 0,
        "거래 월": Number(at.slice(5, 7)) || 0,
        "거래일시": at.replace("T", " "),
        "출금": Number(tx.outAmount || 0),
        "입금": Number(tx.inAmount || 0),
        "적요": tx.transactionDescription || "",
        "거래자명": tx.transactionName || "",
        "거래처 라벨": tx.businessEntityName || tx.customLabel || tx.category || ""
      };
    });
}

// Settlement pulls a wider range than the settlement month itself: brands that
// pay after delivery routinely cross the month boundary, and the engine
// deliberately searches the whole dataset rather than just the target month.
function clobeSettlementRange(year, month) {
  const start = new Date(Date.UTC(Number(year), Number(month) - 1, 1));
  start.setUTCMonth(start.getUTCMonth() - 1);
  const end = new Date(Date.UTC(Number(year), Number(month) + 1, 0));
  const today = new Date();
  return {
    startDate: start.toISOString().slice(0, 10),
    endDate: (end > today ? today : end).toISOString().slice(0, 10)
  };
}

// Orders come either from an uploaded export or straight from Cafe24. The API
// path deliberately does not filter by supplier: the engine needs every
// supplier in the month to offer the 공급사 매핑 list, and it narrows to the
// brand itself anyway — same shape as the "월 전체 공급사 포함" export.
// 실패한 갈래를 알려주지 않으면 어디를 손봐야 할지 알 수 없다.
function settlementSourceError(body, error) {
  if (error.status === 403) return error.message;
  if (body.useCafe24 && /카페24/.test(error.message)) return `카페24 주문 조회 실패: ${error.message}`;
  if (body.useClobe && /클로브/.test(error.message)) return `클로브 은행내역 조회 실패: ${error.message}`;
  return `데이터 준비 실패: ${error.message}`;
}

async function settlementOrderRows(db, body, actor, brand) {
  if (body.useCafe24) {
    if (!can(actor, "pipeline", "view")) {
      const error = new Error("카페24 주문 조회 권한이 없습니다.");
      error.status = 403;
      throw error;
    }
    const pad = (n) => String(n).padStart(2, "0");
    const startDate = `${body.year}-${pad(body.month)}-01`;
    const endDate = new Date(Date.UTC(Number(body.year), Number(body.month), 0)).toISOString().slice(0, 10);
    // 정산이 그 달로 묶는 기준과 같은 날짜로 조회해야 범위가 어긋나지 않는다.
    const dateType = brandSettlementDateBasis(brand) === "delivered" ? "shipend_date" : "order_date";
    const orders = await withCafe24Token(db, (token) =>
      cafe24.fetchOrders(token, { startDate, endDate, dateType, shopNos: cafe24ShopNos(db) }));
    db.cafe24.lastSyncAt = now();
    return {
      rows: cafe24OrdersToRows(orders),
      source: "cafe24",
      range: { startDate, endDate, dateType },
      orderCount: orders.length
    };
  }
  return { rows: body.cafe24Csv ? parseCafe24Csv(body.cafe24Csv) : [], source: "upload", range: null };
}

// Shared by /api/settlement/run and /api/settlement/export so the exported
// workbook is computed from exactly the same bank data as the preview.
async function settlementBankRows(db, body, actor) {
  if (body.useClobe) {
    if (!can(actor, "reconcile", "view")) {
      const error = new Error("클로브 은행내역 조회 권한이 없습니다.");
      error.status = 403;
      throw error;
    }
    const range = clobeSettlementRange(body.year, body.month);
    const transactions = await clobeFetchTransactions(db, range);
    return { rows: clobeRowsToBankRows(transactions, db.clobe?.accountIds || []), source: "clobe", range };
  }
  if (body.bankXlsx) {
    return { rows: await parseBankXlsxUpload(body.bankXlsx), source: "upload", range: null };
  }
  return { rows: [], source: "none", range: null };
}

function clobePublicState(db) {
  const state = db.clobe || {};
  return {
    connected: clobeIsConnected(db),
    companyId: state.companyId || "",
    companyName: state.companyName || "",
    accountIds: state.accountIds || [],
    windowDays: Number(state.windowDays || 7),
    connectedBy: state.connectedBy || "",
    connectedAt: state.connectedAt || "",
    lastSyncAt: state.lastSyncAt || "",
    encryptedAtRest: clobe.tokenEncryptionEnabled(),
    needsReauth: clobeIsConnected(db) && Boolean(state.reauthRequiredAt),
    reauthRequiredAt: state.reauthRequiredAt || ""
  };
}

// 카페24와 같은 이유다. 대사는 몰아서 며칠씩 안 쓰는 기간이 생기는데, 그동안
// 아무도 갱신을 부르지 않으면 갱신 토큰이 조용히 상해 있다. 주기적으로 한 번씩
// 돌려 토큰을 살려 둔다.
async function clobeKeepAlive() {
  try {
    const db = await readDb();
    if (!clobeIsConnected(db)) return;
    // 이미 재인증이 필요한 상태면 두드려 봐야 같은 거절만 돌아온다.
    if (db.clobe.reauthRequiredAt) return;
    await clobeAccessToken(db);
  } catch (error) {
    console.error(`[clobe] keep-alive failed: ${error.message}`);
  }
}

// 초안을 브랜드 규칙으로 계산한다. 화면에서 만드는 입금요청과 같은 경로를
// 쓰므로, 자동 수집분과 수기 입력분의 금액 산출이 갈리지 않는다.
// 카페24 자동 초안은 주문일 기준으로 계산한다 — 단가표(행사 단가 포함)·계약 수수료율 모두 월 정산서와 같은 날짜를 본다.
// (예전에는 '오늘' 규칙이라 수수료율이 바뀐 달에 입금요청과 정산서가 어긋났다.)
// 수동 입금요청의 규칙 기준일: 카페24 주문번호(YYYYMMDD-…)면 주문일, 아니면 입금예정일(없으면 오늘).
function requestRuleDate(orderNo, expectedDepositDate = "") {
  const text = String(orderNo || "").trim();
  if (/^\d{8}-\d+/.test(text)) return cafe24DateOnly(text.slice(0, 8));
  return dateOnly(expectedDepositDate) || "";
}

function draftAsOf(draft) {
  return cafe24DateOnly(draft?.orderedAt) || cafe24DateOnly(String(draft?.orderNo || "").slice(0, 8)) || "";
}

function priceDraft(db, draft) {
  const asOf = draftAsOf(draft);
  const brand = effectiveBrand(db.brands.find((item) => item.id === draft.brandId) || {}, asOf || kstToday());
  const catalog = applyCatalogBasisToDraft(db, brand, draft.lineItems, asOf);
  const promotionContext = buildPromotionContext(db, brand, sanitizeLineItems(catalog.lineItems), asOf);
  const calc = calculateSettlement({ lineItems: catalog.lineItems, _promotionContext: promotionContext }, brand);
  return {
    lineItems: calc.lineItems,
    quantity: (catalog.lineItems || []).reduce((sum, line) => sum + number(line.quantity), 0),
    depositAmount: calc.depositAmount,
    productSalesAmount: calc.productSalesAmount,
    baseShippingFee: calc.baseShippingFee,
    commissionRate: calc.commissionRate,
    commissionAmount: calc.commissionAmount,
    supplyAmount: calc.supplyAmount,
    promotionRuleId: calc.promotionRuleId,
    promotionRuleName: calc.promotionRuleName,
    appliedPromotionRules: calc.appliedPromotionRules,
    receivableDeduction: calc.receivableDeduction,
    settlementType: calc.settlementType,
    // 카페24가 청구한 배송비와 브랜드 규칙이 다르면 확인 단계에서 보여준다.
    shippingMismatch: Math.abs(number(calc.baseShippingFee) - number(draft.cafe24ShippingFee)) > 1,
    // 정가 기준 브랜드인데 단가표에 없는 품목이 섞이면 자동선택에서 빼고 사람이 보게 한다.
    catalogMismatch: catalog.catalogMismatch,
    catalogUnmatched: catalog.catalogUnmatched,
    catalogNote: catalog.catalogNote || ""
  };
}

function buildRequestFromDraft(db, baseBrand, draft) {
  const asOf = draftAsOf(draft);
  const brand = effectiveBrand(baseBrand, asOf || kstToday());
  const catalog = applyCatalogBasisToDraft(db, brand, draft.lineItems, asOf);
  const promotionContext = buildPromotionContext(db, brand, sanitizeLineItems(catalog.lineItems), asOf);
  const calc = calculateSettlement({ lineItems: catalog.lineItems, _promotionContext: promotionContext }, brand);
  return {
    id: id("req"),
    brandId: brand.id,
    brandName: brand.name,
    orderNo: normalizeOrderNo(draft.orderNo),
    customerName: String(draft.customerName || "").trim(),
    depositAmount: calc.depositAmount,
    productSalesAmount: calc.productSalesAmount,
    baseShippingFee: calc.baseShippingFee,
    extraShippingFee: 0,
    extraShippingNote: "",
    shippingFee: calc.shippingFee,
    promotionRuleId: calc.promotionRuleId,
    promotionRuleName: calc.promotionRuleName,
    appliedPromotionRules: calc.appliedPromotionRules,
    commissionRate: calc.commissionRate,
    commissionAmount: calc.commissionAmount,
    supplyAmount: calc.supplyAmount,
    receivableDeduction: calc.receivableDeduction,
    settlementType: calc.settlementType,
    lineItems: calc.lineItems,
    expectedDepositDate: "",
    cutoffNote: brand.cutoffNote || "",
    sourceSheet: "카페24 자동수집",
    sourceRow: 0,
    requiredMemo: brand.requiredMemo || "",
    withdrawMemo: brandWithdrawMemo(brand),
    depositMemo: "",
    businessName: brand.businessName || "",
    businessNumber: brand.businessNumber || "",
    depositorName: brand.depositorName || "",
    // 위탁(월정산)은 월 정산 후 입금하므로 위탁-입금전, 출고후입금 브랜드는
    // 송장이 찍히기 전까지 입금대기로 둔다.
    status: calc.settlementType === "consignment" ? "consignment_unpaid" : brand.payAfterShipping === true ? "await_deposit" : "pending",
    paidAmount: "",
    paidAt: "",
    notes: "",
    quantity: (draft.lineItems || []).reduce((sum, line) => sum + number(line.quantity), 0),
    priorPaidAmount: 0,
    priorPaidNote: "",
    cancelledAmount: 0,
    cancelledReason: "",
    cancelledNote: "",
    overpaidAmount: 0,
    overpaidReason: "",
    overpaidNote: "",
    creditUsedAmount: 0,
    creditUsedNote: "",
    source: "cafe24_auto",
    cafe24ShippingFee: number(draft.cafe24ShippingFee),
    createdAt: now(),
    updatedAt: now()
  };
}

// 본사 할인 따라가기 전 점검. 같은 공급사 코드의 pay 브랜드마다:
//   단가표 기준(priceBasis=catalog) → 이 우프 상품이 단가표와 '상품 매칭'돼 있어야 한다. 없으면 카페24 판매가만
//     내려가고 입금요청·정산은 원래 단가로 계산돼 할인을 우프가 전부 떠안는다.
//   공급가를 상품마다 적는 브랜드(공급가형 등) → 행사 공급가를 적어야 한다. 비우면 원래 공급가로 입금된다.
// 상품동기화 공급사 → pay 브랜드. 공급사 코드가 있으면 그것으로, 없으면(뮤니쿤트 등) 우프 상품명 앞말과 같은 이름의 브랜드.
function brandsForSource(db, supplierCode, namePrefix = "") {
  const code = String(supplierCode || "").trim().toUpperCase();
  // 거래중지(비활성)·참고시트는 빼고 본다.
  const live = (db.brands || []).filter((b) => b.isActive !== false && b.type !== "reference");
  if (code) return live.filter((b) => String(b.cafe24Supplier || "").trim().toUpperCase() === code);
  const prefix = String(namePrefix || "").trim();
  if (!prefix) return [];
  // 공급사 관리명이나 '운영 브랜드'에 그 이름이 있으면(예: 포사이어티 → 시카로)
  return live.filter((b) => b.cafe24Supplier && (b.name === prefix || b.name.startsWith(`${prefix} `) || b.name.startsWith(`${prefix}(`)
    || (b.operatedBrands || []).some((x) => x.name === prefix)));
}

async function promoGuardReason({ supplierCode, namePrefix, wooofProductNo, supply }) {
  const db = await readDb();
  const today = kstToday();
  const brands = brandsForSource(db, supplierCode, namePrefix);
  for (const brand of brands) {
    const rule = priceModel.supplyRuleFor(effectiveBrand(brand, today));
    if (rule.kind === "catalog") {
      const links = (await erp.list("productLinks")).filter((l) => l.brandId === brand.id && Number(l.productNo) === Number(wooofProductNo) && l.status === "linked");
      if (!links.length) return `${brand.name}는 단가표 기준 정산인데 이 상품이 단가표와 연결(단가표 › 상품 매칭)되어 있지 않습니다. 판매가만 내리면 입금요청·정산은 원래 단가로 계산되니, 매칭부터 하세요.`;
    } else if (rule.kind === "manual" && !(Number(supply) > 0)) {
      return `${brand.name}는 공급가 기준 정산이라 행사 공급가를 꼭 적어야 합니다(비우면 원래 공급가로 입금됩니다).`;
    }
  }
  return "";
}

// 공급사 코드 → pay 브랜드의 오늘 공급가 규칙. 같은 코드에 브랜드가 여럿이면(온라인/B2B) 수수료 규칙이 있는 첫 브랜드.
function sourcePriceRule(db, supplierCode, namePrefix = "") {
  const brands = brandsForSource(db, supplierCode, namePrefix);
  if (!brands.length) return { kind: "none" };
  const today = kstToday();
  const rules = brands.map((b) => ({ brand: b, rule: priceModel.supplyRuleFor(effectiveBrand(b, today)) }));
  const pick = rules.find((r) => r.rule.kind === "commission") || rules[0];
  return { ...pick.rule, brandId: pick.brand.id, brandName: pick.brand.name, settlementType: pick.brand.settlementType || "" };
}

// --- 공급사 상품 동기화 ----------------------------------------------------
// 판단·저장·실행은 lib/product-sync-service.mjs 에 있다. 여기서는 카페24 토큰과
// 저장소를 넘겨 주고 라우트만 잇는다.
const productSync = createProductSyncService({
  pgPool,
  dataDir: DATA_DIR,
  scriptPath: path.join(__dirname, "scripts", "product_image.py"),
  withCafe24: async (run) => {
    if (!cafe24.cafe24Configured()) throw new Error("카페24 연동 환경변수가 설정되지 않았습니다.");
    const db = await readDb();
    if (!db.cafe24 || typeof db.cafe24 !== "object") db.cafe24 = buildCafe24Namespace();
    return withCafe24Token(db, run);
  },
  api: cafe24,
  shopNos: async () => cafe24ShopNos(await readDb()),
  // 본사 할인 따라가기/되돌리기 → 단가표 기준 정산 브랜드(패디펫 등)는 단가표에도 행사 기간 가격을 넣는다.
  onPromo: (event) => syncPromoToCatalog(event),
  // 따라가면 정산이 어긋나는 경우는 카페24를 바꾸기 전에 막는다(docs/price-model.md).
  promoGuard: (event) => promoGuardReason(event),
  // 신상품 등록 때 공급가 규칙(회원가 사이트는 본사 회원가)
  supplyRuleForSource: async (src) => (src.priceMode === "member" ? { kind: "member" } : sourcePriceRule(await readDb(), src.supplierCode, src.namePrefix)),
  // 신상품을 미진열로 등록하면 우프_브랜드 방에 알린다(팀챗 알림 설정의 '신상품 미진열 등록').
  onRegistered: ({ brandName, products }) => {
    if (products.length) sendTeamAlert("product_registered", teamAlerts.productRegisteredNotice({ brandName, count: products.length, products }));
  },
  log: console
});

// 가격 점검 — 진열·판매 중 우프 상품의 소비자가·공급가를 브랜드 규칙과 대조(docs/price-model.md).
const priceAudit = createPriceAudit({
  withCafe24: async (run) => {
    if (!cafe24.cafe24Configured()) throw new Error("카페24 연동 환경변수가 설정되지 않았습니다.");
    const db = await readDb();
    if (!db.cafe24 || typeof db.cafe24 !== "object") db.cafe24 = buildCafe24Namespace();
    return withCafe24Token(db, run);
  },
  api: cafe24,
  readDb,
  listLinks: () => erp.list("productLinks"),
  catalogFor: (db, brandId) => new Map(getLatestPriceCatalog(db, brandId).map((e) => [e.code, e])),
  effectiveBrand,
  today: () => kstToday(),
  // 상품동기화로 본사 정가를 읽는 공급사 코드, 본사 할인을 따라가는 중인 우프 상품
  syncInfo: async () => {
    const state = await productSync.readState();
    const codes = [];
    const memberCodes = [];
    const follows = new Map();
    for (const src of Object.values(state.sources || {})) {
      if (src.supplierCode) codes.push(src.supplierCode);
      if (src.supplierCode && src.priceMode === "member") memberCodes.push(src.supplierCode);
      for (const [no, link] of Object.entries(src.links || {})) if (link?.promoFollow) follows.set(Number(no), link.promoFollow);
    }
    return { codes, memberCodes, follows };
  },
  log: console
});

const PROBE_TARGETS = [
  { brand: "앤블랭크", label: "메인", url: "https://andblank.com/" },
  { brand: "앤블랭크", label: "상품 상세", url: "https://andblank.com/shop_view/?idx=817" },
  { brand: "앤블랭크", label: "전체 목록", url: "https://andblank.com/all" },
  { brand: "앤블랭크", label: "사이트맵(상품 목록)", url: "https://andblank.com/sitemap.xml" },
  { brand: "앤블랭크", label: "옵션 읽기", url: "https://andblank.com/shop/load_option.cm", form: { type: "prod", prod_idx: "817" } },
  { brand: "MUNIKUND(비교용)", label: "상품 상세", url: "https://munikund.com/product/detail.html?product_no=1693" }
];
const PROBE_AGENTS = {
  browser: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  bot: "Mozilla/5.0 (compatible; WooofPay-ProductSync/1.0; +https://pay.wooof.co.kr)"
};

async function probeOnce(url, userAgent, form = null) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      method: form ? "POST" : "GET",
      body: form ? new URLSearchParams(form).toString() : undefined,
      headers: {
        "user-agent": userAgent,
        accept: "text/html,application/xhtml+xml,application/json",
        "accept-language": "ko-KR,ko;q=0.9",
        ...(form ? { "content-type": "application/x-www-form-urlencoded; charset=UTF-8", "x-requested-with": "XMLHttpRequest" } : {})
      },
      redirect: "follow",
      signal: controller.signal
    });
    const text = await response.text();
    return {
      status: response.status,
      ms: Date.now() - started,
      bytes: text.length,
      blockedPage: /<title>\s*접근 제한\s*<\/title>|Access is restricted/i.test(text),
      hasProductData: /"@type"\s*:\s*"Product"|SITE_SHOP_DETAIL\.initDetail|var product_name\s*=|option_html|\/shop_view\//.test(text),
      title: (/<title>([^<]{0,80})<\/title>/i.exec(text)?.[1] || "").trim()
    };
  } catch (error) {
    return { status: 0, ms: Date.now() - started, error: error.name === "AbortError" ? "시간 초과(15초)" : error.message };
  } finally {
    clearTimeout(timer);
  }
}

async function probeSupplierSites() {
  const results = [];
  for (const target of PROBE_TARGETS) {
    for (const [agent, ua] of Object.entries(PROBE_AGENTS)) {
      const { form, ...shown } = target;
      results.push({ ...shown, agent, ...(await probeOnce(target.url, ua, form)) });
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  const andblank = results.filter((r) => r.brand === "앤블랭크");
  const ok = andblank.filter((r) => r.status === 200 && !r.blockedPage);
  return {
    at: now(),
    server: { region: process.env.RENDER_REGION || "", service: process.env.RENDER_SERVICE_NAME || "" },
    verdict: ok.length === andblank.length
      ? "열림 — 우리 서버에서 앤블랭크 페이지를 읽을 수 있습니다."
      : ok.length
        ? "일부만 열림 — 요청 방식에 따라 막힙니다."
        : "막힘 — 우리 서버에서 앤블랭크 페이지가 차단됩니다.",
    results
  };
}

function productSyncError(res, error) {
  sendJson(res, error.status || 500, { error: error.message });
}

async function routeProductSync(req, res, url, actor, db) {
  const pathname = url.pathname;
  const method = req.method || "GET";
  const writing = method !== "GET";
  if (!requirePermission(actor, res, "productsync", writing ? "apply" : "view",
    writing ? "상품동기화 실행·반영 권한이 없습니다." : "상품동기화 권한이 없습니다.")) return;
  const actorInfo = { id: actor.id, name: actor.name || actor.email || "" };
  const audit = async (summary, entityId) => {
    try {
      addAudit(db, actor, "update", "product_sync", entityId || "", summary, null, null);
      await writeDb(db);
    } catch (error) {
      // 감사 로그 저장 충돌로 작업 자체를 막지는 않는다.
      if (error.status !== 409) console.error(`[product-sync] audit failed: ${error.message}`);
    }
  };
  try {
    if (pathname === "/api/product-sync" && method === "GET") {
      sendJson(res, 200, {
        ...(await productSync.overview()),
        cafe24: cafe24PublicState(db),
        cafe24Scope: cafe24.CAFE24_SCOPE,
        productScope: /mall\.write_product/.test(cafe24.CAFE24_SCOPE)
      });
      return;
    }
    // 접속 확인: 우리 서버에서 공급사 사이트가 열리는지(데이터센터 IP 차단 여부) 본다.
    // 주소는 아래 목록으로 고정 — 아무 주소나 대신 열어 주는 통로가 되지 않게.
    if (pathname === "/api/product-sync/probe" && method === "GET") {
      sendJson(res, 200, await probeSupplierSites());
      return;
    }
    if (pathname === "/api/product-sync/badge" && method === "GET") {
      sendJson(res, 200, await productSync.badge());
      return;
    }
    if (pathname === "/api/product-sync/wooof-search" && method === "GET") {
      sendJson(res, 200, { products: await productSync.searchWooof(url.searchParams.get("q") || "") });
      return;
    }
    if (pathname === "/api/product-sync/price-audit" && method === "GET") {
      sendJson(res, 200, priceAudit.state());
      return;
    }
    if (pathname === "/api/product-sync/price-audit/run" && method === "POST") {
      sendJson(res, 202, { job: await priceAudit.run(actorInfo.name) });
      return;
    }
    if (pathname === "/api/product-sync/price-audit/apply" && method === "POST") {
      const body = await readBody(req);
      const job = await priceAudit.apply(body.items, actorInfo.name, async (applied) => {
        const fields = (a) => Object.entries(a.after).map(([k, v]) => `${k === "supply_price" ? "공급가" : "소비자가"} ${number(a.before[k]).toLocaleString("ko-KR")}→${number(v).toLocaleString("ko-KR")}`).join(", ");
        await audit(`가격 점검 반영 ${applied.length}건: ${applied.slice(0, 20).map((a) => `${a.productNo}(${fields(a)})`).join(" / ")}${applied.length > 20 ? " …" : ""}`, "price-audit");
      });
      sendJson(res, 202, { job });
      return;
    }
    const jobMatch = pathname.match(/^\/api\/product-sync\/jobs\/([^/]+)$/);
    if (jobMatch && method === "GET") {
      const job = productSync.getJob(decodeURIComponent(jobMatch[1]));
      if (!job) {
        sendJson(res, 404, { error: "작업을 찾을 수 없습니다. 서버가 다시 시작됐을 수 있습니다." });
        return;
      }
      sendJson(res, 200, { job });
      return;
    }
    const m = pathname.match(/^\/api\/product-sync\/sources\/([^/]+)(\/.*)?$/);
    if (!m) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const sourceId = decodeURIComponent(m[1]);
    const rest = m[2] || "";
    if (rest === "" && method === "GET") {
      const detail = await productSync.sourceDetail(sourceId);
      // 이 공급사의 pay 브랜드 공급가 규칙 — [할인가 적용]의 행사 공급가 기본값에 쓴다(docs/price-model.md).
      sendJson(res, 200, detail ? { ...detail, priceRule: sourcePriceRule(await readDb(), detail.supplierCode, detail.namePrefix) } : detail);
      return;
    }
    if (rest === "/run" && method === "POST") {
      const body = await readBody(req);
      // stock = 연결된 상품 재고 확인(빠름), scan = 본사 진열 목록에서 신상품 찾기
      const mode = body.mode === "scan" ? "scan" : "stock";
      const job = productSync.startRun(sourceId, { trigger: "manual", actorName: actorInfo.name, mode });
      sendJson(res, 202, { job });
      return;
    }
    if (rest === "/apply" && method === "POST") {
      const body = await readBody(req);
      // 화면에서 본 값(fingerprint)을 같이 받는다. 서버는 쓰기 직전에 다시 비교해서
      // 이 값과 같을 때만 쓴다.
      const items = (Array.isArray(body.items) ? body.items : [])
        .map((item) => ({ key: String(item?.key || ""), fingerprint: String(item?.fingerprint ?? ""),
          // 본사 할인가 적용([할인가 적용]으로만). 행사 공급가는 비우면 그대로.
          ...(item?.promo === true ? { promo: true, supplyPrice: Math.max(0, Math.round(Number(String(item.supplyPrice ?? "").replace(/,/g, "")) || 0)) } : {}) }))
        .filter((item) => item.key);
      if (!items.length) {
        sendJson(res, 400, { error: "반영할 항목을 고르세요." });
        return;
      }
      const job = productSync.startApply(sourceId, items, actorInfo);
      await audit(`상품동기화 반영 ${items.length}건 (${sourceId})`, sourceId);
      sendJson(res, 202, { job });
      return;
    }
    if (rest === "/dismiss" && method === "POST") {
      const body = await readBody(req);
      sendJson(res, 200, await productSync.dismissIssues(sourceId, (body.keys || []).map(String), actorInfo));
      return;
    }
    if (rest === "/notices/clear" && method === "POST") {
      const body = await readBody(req);
      sendJson(res, 200, await productSync.clearNotices(sourceId, (body.ids || []).map(String)));
      return;
    }
    // 공급사 사이트 계정(회원가가 로그인해야 보이는 곳). 비밀번호는 여기서 암호화해 넘기고 다시 내보내지 않는다.
    if (rest === "/login" && method === "PUT") {
      const body = await readBody(req);
      if (body.clear) {
        await productSync.updateSettings(sourceId, { login: null }, actorInfo);
      } else {
        const uid = String(body.uid || "").trim();
        const password = String(body.password || "");
        if (!uid) { sendJson(res, 400, { error: "아이디를 적으세요." }); return; }
        await productSync.updateSettings(sourceId, { login: { uid, ...(password ? { passSealed: clobe.sealSecret(password) } : {}), error: "" } }, actorInfo);
      }
      supplierLoginCache.clear();
      await audit(`상품동기화 공급사 계정 ${body.clear ? "삭제" : "저장"} (${sourceId})`, sourceId);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (rest === "/login/test" && method === "POST") {
      const state = await productSync.readState();
      const src = state.sources?.[sourceId];
      if (!src || src.platform !== "imweb") { sendJson(res, 400, { error: "로그인 시험은 아임웹 공급사만 됩니다." }); return; }
      supplierLoginCache.clear();
      let result;
      try {
        const ok = await imwebSource.ensureLogin(src.baseUrl, { force: true });
        result = ok ? { ok: true } : { ok: false, error: "저장된 계정이 없습니다." };
      } catch (error) {
        result = { ok: false, error: error.message };
      }
      await productSync.updateSettings(sourceId, { login: { error: result.ok ? "" : result.error, checkedAt: now() } }, actorInfo);
      sendJson(res, 200, result);
      return;
    }
    if (rest === "/settings" && method === "PUT") {
      const body = await readBody(req);
      delete body.login; // 계정은 /login 으로만 바꾼다(암호화)
      const result = await productSync.updateSettings(sourceId, body, actorInfo);
      await audit(`상품동기화 설정 변경 (${sourceId})`, sourceId);
      sendJson(res, 200, result);
      return;
    }
    if (rest === "/links" && method === "POST") {
      const body = await readBody(req);
      const result = await productSync.saveLink(sourceId, body.wooofProductNo, body, actorInfo);
      await audit(`상품동기화 연결 저장: 우프 ${body.wooofProductNo} ↔ 본사 ${body.sourceNo}`, String(body.wooofProductNo));
      sendJson(res, 200, { check: result });
      return;
    }
    if (rest === "/link-suggestions" && method === "GET") {
      sendJson(res, 200, await productSync.linkSuggestions(sourceId));
      return;
    }
    // 운영하지 않음 / 운영 재개 (pay 안에서만, 카페24는 그대로)
    if (rest === "/parked" && method === "POST") {
      const body = await readBody(req);
      const result = await productSync.setParked(sourceId, body.wooofNos, body.parked !== false, actorInfo);
      await audit(`상품동기화 ${body.parked !== false ? "운영하지 않음" : "운영 재개"} ${(body.wooofNos || []).length}개 (${sourceId})`, sourceId);
      sendJson(res, 200, result);
      return;
    }
    if (rest === "/links/bulk" && method === "POST") {
      const body = await readBody(req);
      const result = await productSync.saveLinks(sourceId, body.items, actorInfo);
      await audit(`상품동기화 연결 ${result.saved}건 일괄 저장 (${sourceId})`, sourceId);
      sendJson(res, 200, result);
      return;
    }
    const linkMatch = rest.match(/^\/links\/(\d+)(\/check)?$/);
    if (linkMatch && method === "DELETE" && !linkMatch[2]) {
      const result = await productSync.removeLink(sourceId, linkMatch[1], actorInfo);
      await audit(`상품동기화 연결 해제: 우프 ${linkMatch[1]}`, linkMatch[1]);
      sendJson(res, 200, result);
      return;
    }
    if (linkMatch && linkMatch[2] && method === "GET") {
      sendJson(res, 200, { check: await productSync.checkLink(sourceId, linkMatch[1]) });
      return;
    }
    if (rest === "/candidates/register-many" && method === "POST") {
      const body = await readBody(req);
      const items = (Array.isArray(body.items) ? body.items : []).slice(0, 30)
        .map((it) => ({ sourceNo: Number(it.sourceNo), productName: String(it.productName || "").trim() }))
        .filter((it) => it.sourceNo && it.productName);
      const job = productSync.startRegisterMany(sourceId, items, actorInfo);
      await audit(`상품동기화 신규 일괄 등록 시작: 본사 ${items.map((it) => it.sourceNo).join(", ")}`, "many");
      sendJson(res, 202, { job });
      return;
    }
    const candMatch = rest.match(/^\/candidates\/(\d+)\/(ignore|register|allow)$/);
    if (candMatch && method === "POST") {
      const body = await readBody(req);
      if (candMatch[2] === "allow") {
        sendJson(res, 200, await productSync.setAllowed(sourceId, candMatch[1], body.allowed !== false, actorInfo));
        return;
      }
      if (candMatch[2] === "ignore") {
        sendJson(res, 200, await productSync.setIgnored(sourceId, candMatch[1], body.ignored !== false, actorInfo));
        return;
      }
      const job = productSync.startRegister(sourceId, candMatch[1], { productName: body.productName }, actorInfo);
      await audit(`상품동기화 신규 등록 시작: 본사 ${candMatch[1]}`, candMatch[1]);
      sendJson(res, 202, { job });
      return;
    }
    sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    productSyncError(res, error);
  }
}

// --- Cafe24 Admin API integration ---------------------------------------

const cafe24PendingAuth = new Map();

function cafe24RedirectUri(req) {
  const configured = String(process.env.PUBLIC_BASE_URL || "").trim().replace(/\/$/, "");
  if (configured) return `${configured}/api/cafe24/callback`;
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`;
  const proto = forwardedProto || (/^localhost|^127\.0\.0\.1/.test(String(host)) ? "http" : "https");
  return `${proto}://${host}/api/cafe24/callback`;
}

// 화면에서 넣은 카페24 앱 정보를 읽어 연동 모듈에 넣는다(시작할 때, 저장할 때).
async function loadCafe24Credentials() {
  const saved = (await erp.get("settings", "cafe24Credentials")) || {};
  let clientSecret = "";
  try { clientSecret = saved.clientSecret ? clobe.openSecret(saved.clientSecret) : ""; } catch { clientSecret = ""; }
  cafe24.setCafe24Credentials({ mallId: saved.mallId, clientId: saved.clientId, clientSecret });
}

function cafe24IsConnected(db) {
  return Boolean(db.cafe24?.refreshToken);
}

// 갱신 토큰이 만료됐는지. 만료 시각을 모르면(예전에 연결한 상태) 만료로 보지
// 않는다 — 실제로 갱신을 시도해 보면 카페24가 알려준다.
function cafe24RefreshTokenExpired(db) {
  const raw = String(db.cafe24?.refreshTokenExpiresAt || "").trim();
  if (!raw) return false;
  const at = new Date(raw).getTime();
  return Number.isFinite(at) && at <= Date.now();
}

// Cafe24's refresh token lives 2 weeks. Once it lapses there is no automated
// recovery — say so plainly instead of retrying.
async function cafe24AccessToken(db, { force = false } = {}) {
  const state = db.cafe24;
  if (!cafe24IsConnected(db)) throw new Error("카페24가 연결되지 않았습니다. 먼저 연결하세요.");
  const expiresAt = state.expiresAt ? new Date(state.expiresAt).getTime() : 0;
  if (!force && state.accessToken && expiresAt - Date.now() > 60000) {
    return clobe.openSecret(state.accessToken);
  }
  // 이미 지난 갱신 토큰으로 카페24를 두드려 봐야 invalid_grant 만 돌아온다.
  // 사람이 다시 연결하는 것 말고는 길이 없으니 그 사실만 그대로 전한다.
  if (cafe24RefreshTokenExpired(db)) {
    const failure = new Error(
      `카페24 갱신 토큰이 ${String(state.refreshTokenExpiresAt).slice(0, 10)} 에 만료됐습니다. 다시 연결해 주세요.`
    );
    failure.needsReauth = true;
    throw failure;
  }
  let tokens;
  try {
    tokens = await cafe24.refreshTokens({ refreshToken: clobe.openSecret(state.refreshToken) });
  } catch (error) {
    const failure = new Error(`카페24 재연결이 필요합니다 (갱신 토큰 만료 가능): ${error.message}`);
    failure.needsReauth = true;
    throw failure;
  }
  state.accessToken = clobe.sealSecret(tokens.accessToken);
  if (tokens.refreshToken) state.refreshToken = clobe.sealSecret(tokens.refreshToken);
  state.expiresAt = tokens.expiresAt;
  state.refreshTokenExpiresAt = tokens.refreshTokenExpiresAt || state.refreshTokenExpiresAt;
  await writeDb(db);
  return tokens.accessToken;
}

// 만료 시각 판정이 어긋나도 서비스가 멈추지 않도록, invalid_token 이면 한 번
// 강제로 갱신하고 다시 시도한다. 카페24가 오프셋 없는 현지시각을 주기 때문에
// 시계 해석이 틀어질 여지가 늘 있다.
// 주문매칭에서 입금요청을 만든 주문을 카페24에서 배송준비중으로 넘긴다.
// 설정(pipelineSettings.markPrepare)이 켜져 있을 때만. 실패해도 입금요청은
// 그대로 두고 결과만 알려 준다 -- 카페24 쪽은 사람이 다시 눌러도 된다.
async function prepareOnCafe24(db, actor, drafts) {
  if (!db.pipelineSettings?.markPrepare || !drafts.length) return null;
  if (!/mall\.write_order/.test(cafe24.CAFE24_SCOPE)) return { ok: 0, failed: drafts.map((d) => ({ orderNo: d.orderNo, error: "카페24 주문 쓰기 권한 없음" })), skipped: [] };
  const plan = planPrepare(drafts);
  const result = { ok: 0, failed: [], skipped: plan.skipped };
  for (const { shopNo, requests } of plan.byShop) {
    try {
      await withCafe24Token(db, (token) => cafe24.markOrdersPrepare(token, shopNo, requests));
      result.ok += requests.length;
      for (const r of requests) {
        for (const request of db.requests) {
          if (String(request.orderNo || "").trim() === r.orderId && request.sourceSheet === "카페24 자동수집" && !request.cafe24PreparedAt) request.cafe24PreparedAt = now();
        }
      }
    } catch (error) {
      for (const r of requests) result.failed.push({ orderNo: r.orderId, error: error.message });
    }
  }
  if (result.ok || result.failed.length) {
    addAudit(db, actor, "update", "cafe24", "prepare",
      `카페24 배송준비중 ${result.ok}건${result.failed.length ? ` · 실패 ${result.failed.length}건` : ""}`, null, result);
  }
  return result;
}

async function withCafe24Token(db, run) {
  const token = await cafe24AccessToken(db);
  try {
    return await run(token);
  } catch (error) {
    const looksExpired = error.status === 401 || /invalid_token|expired/i.test(String(error.message || ""));
    if (!looksExpired) throw error;
    const fresh = await cafe24AccessToken(db, { force: true });
    return run(fresh);
  }
}

function cafe24PublicState(db) {
  const state = db.cafe24 || {};
  const config = cafe24.cafe24Config();
  return {
    configured: cafe24.cafe24Configured(),
    connected: cafe24IsConnected(db),
    // 토큰이 남아 있다는 것과 그 토큰이 아직 쓸 수 있다는 것은 다른 얘기다.
    // 둘을 하나로 뭉뚱그리면 화면은 "연결됨"인데 무엇을 눌러도 실패한다.
    expired: cafe24IsConnected(db) && cafe24RefreshTokenExpired(db),
    mallId: state.mallId || config.mallId || "",
    connectedBy: state.connectedBy || "",
    connectedAt: state.connectedAt || "",
    lastSyncAt: state.lastSyncAt || "",
    refreshTokenExpiresAt: state.refreshTokenExpiresAt || ""
  };
}

// 갱신 토큰은 2주짜리인데 정산은 한 달에 한 번이다. 쓸 때만 갱신하면 다음 정산
// 때는 이미 죽어 있어서 매번 사람이 다시 연결해야 한다. 그래서 아무도 쓰지
// 않아도 주기적으로 한 번씩 갱신해 수명을 이어 둔다 — 카페24는 갱신할 때마다
// 새 갱신 토큰을 2주 뒤로 다시 끊어 준다.
const INTEGRATION_KEEPALIVE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const KEEPALIVE_START_DELAY_MS = 2 * 60 * 1000;
const CAFE24_KEEPALIVE_MARGIN_MS = 5 * 24 * 60 * 60 * 1000;

async function cafe24KeepAlive() {
  try {
    if (!cafe24.cafe24Configured()) return;
    const db = await readDb();
    if (!cafe24IsConnected(db) || cafe24RefreshTokenExpired(db)) return;
    const expiresAt = new Date(db.cafe24.refreshTokenExpiresAt || 0).getTime();
    // 만료 시각을 모르면 판단할 근거가 없으니 그냥 갱신해 둔다.
    if (Number.isFinite(expiresAt) && expiresAt - Date.now() > CAFE24_KEEPALIVE_MARGIN_MS) return;
    await cafe24AccessToken(db, { force: true });
    console.log(`[cafe24] refresh token extended to ${db.cafe24.refreshTokenExpiresAt}`);
  } catch (error) {
    // 살아 있어야 할 백그라운드 작업이다. 실패해도 서버를 세우지 않는다.
    console.error(`[cafe24] keep-alive failed: ${error.message}`);
  }
}

// 명세서·발주서·청구서·견적서 한 건을 만든다(저장은 호출한 쪽). 명세서 발행
// 화면과 v2 판매 파이프라인이 같이 쓴다.
function buildTradeDoc(db, body) {
  const partner = db.partners.find((item) => item.id === body.partnerId);
  if (!partner) return { error: "거래처를 선택하세요." };
  const issuerPartnerId = String(body.issuerPartnerId || "").trim();
  const issuer = resolveIssuerSnapshot(db, issuerPartnerId);
  if (!issuer) return { error: "발행자를 선택하세요." };
    const docType = tradeDocTypes.has(body.docType) ? body.docType : "purchase_order";
  const orderDate = dateOnly(body.orderDate) || now().slice(0, 10);
  const lineItems = sanitizePurchaseOrderLineItems(body.lineItems);
  // 금액 기준: 요청에 없으면 거래처 기본값, 그것도 없으면 공급가 기준.
  const priceMode = body.priceMode === "gross" || body.priceMode === "supply"
    ? body.priceMode
    : (partner.priceMode === "gross" ? "gross" : "supply");
  const rounding = DOC_ROUNDINGS[body.rounding] ? String(body.rounding || "") : "";
  const { subtotal, vat, total, roundingAdjust } = purchaseOrderTotals(lineItems, priceMode, rounding);
  const po = {
    id: id("po"),
    docType,
    docNo: nextPurchaseOrderDocNo(db, orderDate, docType),
    partnerId: partner.id,
    priceMode,
    orderDate,
    // 양식마다 뜻이 다른 두 번째 날짜 — 발주서는 납기일, 견적서는 유효기간,
    // 청구서는 지급기일. 거래명세서는 쓰지 않는다.
    dueDate: dateOnly(body.dueDate) || "",
    status: purchaseOrderStatuses.has(body.status) ? body.status : "ordered",
    lineItems,
    issuerPartnerId,
    issuer,
    deliveryPlace: sanitizeDeliveryPlace(body.deliveryPlace),
    subtotal,
    vat,
    total,
    rounding,
    roundingAdjust,
    note: String(body.note || "").trim(),
    createdAt: now(),
    updatedAt: now()
  };
  return { po };
}

// Several GET calls in one round trip. Each sub-path runs through routeApi with the
// caller's cookies, so permissions are checked exactly as for a direct call.
// Through the Cloudflare tunnel every round trip costs ~0.5s, so the app's start-up
// and post-save reload (15+ lists) go through here.
async function runBatch(req, res, url) {
  const paths = url.searchParams.getAll("p").slice(0, 30);
  // v = the hash the client already holds for that path; unchanged results come back as {same:true}.
  const known = url.searchParams.getAll("v");
  const results = await Promise.all(paths.map((p, i) => new Promise((done) => {
    let finished = false;
    const resolve = (v) => { if (!finished) { finished = true; done(v); } };
    if (!/^\/api\//.test(p) || p.startsWith("/api/batch")) { resolve({ status: 400, data: { error: "bad path" } }); return; }
    const subReq = { method: "GET", url: p, headers: { ...req.headers, "accept-encoding": "" } };
    let status = 200;
    const chunks = [];
    const subRes = {
      req: subReq, headersSent: false, statusCode: 200,
      setHeader() {}, getHeader() { return undefined; }, removeHeader() {},
      writeHead(s) { status = s; this.statusCode = s; this.headersSent = true; return this; },
      write(c) { if (c) chunks.push(Buffer.from(c)); return true; },
      end(c) {
        if (c) chunks.push(Buffer.from(c));
        const text = Buffer.concat(chunks).toString("utf8");
        const st = this.statusCode || status;
        const hash = crypto.createHash("sha1").update(text).digest("base64url").slice(0, 16);
        if (st < 400 && known[i] && known[i] === hash) { resolve({ status: st, hash, same: true }); return; }
        let data = text;
        try { data = JSON.parse(text); } catch {}
        resolve({ status: st, hash, data });
      }
    };
    routeApi(subReq, subRes, new URL(p, "http://batch.local"))
      .then(() => setTimeout(() => resolve({ status: 404, data: { error: "no response" } }), 50))
      .catch((error) => resolve({ status: error.status || 500, data: { error: error.message } }));
  })));
  sendJson(res, 200, { results: Object.fromEntries(paths.map((p, i) => [p, results[i]])) });
}

// --- 공급사 자동 주문(테일릿 등) ----------------------------------------------
// 주문매칭에서 [테일릿 주문 넣기] → pay 서버 안의 크롬이 공급사 사이트에 주문(무통장)한다.
// 결과는 erp supplierOrders(id = 브랜드id:카페24주문번호)에 남기고, 입금요청은 공급사 결제금액·수령인이
// 우리 계산과 맞을 때만 만든다(2026-11-25 사용자 결정: 카페24 주문 1건 = 공급사 주문 1건).
const supplierOrderJobs = new Map();
let supplierOrderBusy = false;
const supplierOrderId = (brandId, orderNo) => `${brandId}:${orderNo}`;

// 입금요청을 막을 이유(없으면 ""). 금액은 공급사 결제금액 = 주문매칭 입금액, 수령인은 이름·연락처.
function supplierOrderProblem(so, draft, src) {
  const name = src.name;
  if (!so || so.status === "dry") return `${name} 주문을 아직 넣지 않았습니다. [${name} 주문 넣기]를 먼저 하세요.`;
  if (so.status !== "placed") return `${name} 주문이 실패했습니다: ${so.error || "원인 미상"}`;
  const expected = Math.round(number(draft.depositAmount));
  if (Math.round(number(so.total)) !== expected) return `${name} 결제금액 ${Number(so.total).toLocaleString("ko-KR")}원 ≠ 주문매칭 ${expected.toLocaleString("ko-KR")}원`;
  const digitsOf = (v) => String(v || "").replace(/\D/g, "");
  const nm = (v) => String(v || "").replace(/\s+/g, "");
  if (!so.receiverSeen || nm(so.receiverSeen.name) !== nm(so.receiver?.name) || digitsOf(so.receiverSeen.phone) !== digitsOf(so.receiver?.phone)) return `${name} 주문의 수령인이 카페24 수령인과 다릅니다.`;
  return "";
}

async function autoOrderSourceFor(brand) {
  const code = String(brand?.cafe24Supplier || "").trim().toUpperCase();
  if (!code) return null;
  const state = await productSync.readState();
  return Object.values(state.sources || {}).find((x) => x.autoOrder && String(x.supplierCode || "").toUpperCase() === code) || null;
}

// 카페24 주문의 이 공급사 품목 → 공급사 상품번호·옵션·수량, 수령인.
async function planSupplierOrder(db, brand, src, orderNo) {
  const orders = await withCafe24Token(db, (token) => cafe24.fetchOrdersByIds(token, [orderNo], { shopNos: cafe24ShopNos(db) }));
  const order = orders.find((o) => String(o.order_id) === String(orderNo));
  if (!order) throw new Error(`카페24에서 주문 ${orderNo}을 찾지 못했습니다.`);
  const supplier = String(brand.cafe24Supplier || "").trim().toUpperCase();
  const live = (order.items || []).filter((it) => String(it.supplier_id || "").toUpperCase() === supplier && !/^[CR]/.test(String(it.order_status || "")));
  if (!live.length) throw new Error("이 주문에 이 공급사 상품이 없습니다(취소·반품 제외).");
  const products = await withCafe24Token(db, (token) => cafe24.fetchProductsWithVariants(token, [...new Set(live.map((it) => Number(it.product_no)))]));
  const items = [];
  for (const it of live) {
    const link = src.links?.[String(it.product_no)];
    if (!link) throw new Error(`우프 상품 ${it.product_no}(${it.product_name})이 상품동기화 연결표에 없습니다. 먼저 ${src.name} 상품과 연결하세요.`);
    const snap = src.snapshot?.[String(link.sourceNo)] || null;
    const wooof = products.find((p) => Number(p.product_no) === Number(it.product_no));
    let optionLabel = "";
    if (snap?.options?.length > 1 && wooof) {
      const { pairs } = matchSourceOptions(snap, wooof.variants || [], { valueMap: src.valueMap, linkValueMap: link.valueMap, optionMap: link.optionMap, sourceFilter: link.sourceFilter });
      const pair = pairs.find((x) => x.variant.variant_code === it.variant_code);
      if (!pair?.source) throw new Error(`우프 품목 ${it.variant_code}(${it.option_value || ""})에 맞는 ${src.name} 옵션을 찾지 못했습니다. 연결표의 옵션 연결을 확인하세요.`);
      optionLabel = pair.source.label;
    }
    items.push({ sourceNo: link.sourceNo, optionLabel, qty: Number(it.quantity) || 1, name: snap?.name || it.product_name, wooofProductNo: Number(it.product_no), orderItemCode: it.order_item_code });
  }
  const r = (order.receivers || [])[0] || {};
  const receiver = { name: String(r.name || "").trim(), phone: String(r.cellphone || r.phone || "").trim(), zip: String(r.zipcode || "").trim(),
    addr1: String(r.address1 || "").trim(), addr2: String(r.address2 || "").trim(), memo: String(r.shipping_message || "").trim() };
  return { items, receiver };
}

// --- 본사 할인 따라가기 ↔ 단가표(입금요청을 단가표로 계산하는 브랜드) ---------------------------
// 우프 판매가를 본사 할인가로 내리면, 단가표 기준 브랜드는 입금요청이 단가표 가격으로 계산되므로 단가표에도
// 오늘부터 행사가 줄을 넣는다(판매가 = 할인가 + 옵션 추가금, 공급가 = 행사 공급가 — 품목이 하나일 때만, 아니면 그대로).
// 할인이 끝나 되돌리면 그 줄을 닫는다(어제까지, 오늘 시작했으면 끈다). 단가표 ↔ 우프 품목은 '상품 매칭'(productLinks)으로 잇는다.
async function syncPromoToCatalog({ sourceId, supplierCode, wooofProductNo, productName, follow, variants, actorName }) {
  const db = await readDb();
  const code = String(supplierCode || "").toUpperCase();
  // 거래중지·참고시트(단가표 보관용)는 빼고 찾는다 — 같은 코드에 참고시트가 있어도 진짜 공급사 단가표에 넣게.
  const brand = code && brandsForSource(db, code).find((b) => b.priceBasis === "catalog");
  if (!brand) return null;
  const links = (await erp.list("productLinks")).filter((l) => l.brandId === brand.id && Number(l.productNo) === Number(wooofProductNo) && l.status === "linked");
  const today = kstToday();
  const actor = { name: actorName || "상품동기화", email: "" };
  if (!follow) {
    const open = (db.priceEntries || []).filter((e) => e.brandId === brand.id && e.isActive !== false
      && Number(e.promoFrom?.wooofProductNo) === Number(wooofProductNo) && (!e.effectiveTo || e.effectiveTo >= today));
    if (!open.length) return null;
    const y = new Date(Date.now() + 9 * 3600 * 1000 - 86400000).toISOString().slice(0, 10);
    for (const e of open) {
      const before = { effectiveTo: e.effectiveTo, isActive: e.isActive };
      if (String(e.effectiveFrom) < today) e.effectiveTo = y; else e.isActive = false;
      e.updatedAt = now();
      addAudit(db, actor, "update", "price_entry", e.id, `${e.itemName} 본사 할인 끝남 → 행사가 종료 (${productName})`, before, { effectiveTo: e.effectiveTo, isActive: e.isActive });
    }
    await writeDb(db);
    return { wooofProductNo, brandName: brand.name, closed: open.length };
  }
  if (!links.length) {
    return { wooofProductNo, brandName: brand.name, warning: `${brand.name}은 단가표로 입금요청을 계산하는데, 우프 ${wooofProductNo}(${productName})이 단가표 › 상품 매칭에 연결돼 있지 않아 단가표에 행사가를 넣지 못했습니다. 입금요청 금액을 확인하세요.` };
  }
  const catalog = new Map(getLatestPriceCatalog(db, brand.id).map((e) => [e.code, e]));
  const addOf = new Map((variants || []).map((v) => [v.variantCode, v.add]));
  const single = new Set(links.map((l) => l.entryCode)).size === 1;
  const added = [];
  for (const link of links) {
    const base = catalog.get(link.entryCode);
    if (!base) continue;
    const sale = Math.round(Number(follow.sale) + Number(addOf.get(link.variantCode) || 0));
    const original = number(base.originalPrice || base.consumerPrice) || Math.round(Number(follow.original) + Number(addOf.get(link.variantCode) || 0));
    // 같은 행사(같은 상품, 오늘 시작)면 새 줄 대신 고친다(할인가가 바뀐 경우). 이전 날 시작한 행사가는 어제까지로 닫는다.
    const prior = (db.priceEntries || []).filter((e) => e.brandId === brand.id && e.code === base.code && e.isActive !== false
      && Number(e.promoFrom?.wooofProductNo) === Number(wooofProductNo) && (!e.effectiveTo || e.effectiveTo >= today));
    const sameDay = prior.find((e) => e.effectiveFrom === today);
    for (const e of prior) if (e !== sameDay) { e.effectiveTo = new Date(Date.now() + 9 * 3600 * 1000 - 86400000).toISOString().slice(0, 10); e.updatedAt = now(); }
    const supplyPrice = single && follow.supply ? Math.round(Number(follow.supply)) : number(base.supplyPrice);
    const fields = { currentSalePrice: sale, salePrice: sale, discountPrice: Math.max(0, original - sale), originalPrice: original, consumerPrice: original, supplyPrice };
    if (sameDay) {
      Object.assign(sameDay, fields, { updatedAt: now() });
      added.push(sameDay.code);
      continue;
    }
    const entry = {
      id: id("price"), code: base.code, brandId: brand.id, itemCode: base.itemCode || "", itemName: base.itemName || "", spec: base.spec || "", unit: base.unit || "",
      barcode: base.barcode || "", note: `본사 할인 따라가기(${sourceId}) · 우프 ${wooofProductNo}`, isActive: true,
      effectiveFrom: today, effectiveTo: "", ...fields,
      promoFrom: { sourceId, wooofProductNo: Number(wooofProductNo), at: now(), supplyEstimated: !(single && follow.supply) },
      createdAt: now(), updatedAt: now()
    };
    db.priceEntries.push(entry);
    addAudit(db, actor, "create", "price_entry", entry.id, `${entry.itemName} 본사 할인 행사가 ${sale.toLocaleString("ko-KR")}원 (오늘부터, ${productName})`, null, entry);
    added.push(entry.code);
  }
  if (added.length) await writeDb(db);
  return { wooofProductNo, brandName: brand.name, added: added.length, codes: added,
    ...(single || !follow.supply ? {} : { warning: "품목이 여러 개라 행사 공급가는 단가표 각 품목에 넣지 않았습니다(기존 공급가 유지). 단가표에서 확인하세요." }) };
}

// 아임웹 공급사 로그인 계정을 읽기 모듈에 건넨다. 상품마다 묻기 때문에 1분 동안 기억한다.
const supplierLoginCache = new Map();
imwebSource.setCredentialResolver(async (origin) => {
  const hit = supplierLoginCache.get(origin);
  if (hit && Date.now() - hit.at < 60000) return hit.creds;
  let creds = null;
  try {
    const state = await productSync.readState();
    const src = Object.values(state.sources || {}).find((x) => x.platform === "imweb" && x.login?.passSealed && new URL(x.baseUrl).origin === origin);
    if (src) creds = { uid: src.login.uid, passwd: clobe.openSecret(src.login.passSealed) };
  } catch { creds = null; }
  supplierLoginCache.set(origin, { creds, at: Date.now() });
  return creds;
});

async function routeApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method || "GET";
  if (pathname === "/api/batch" && method === "GET") return runBatch(req, res, url);

  if (pathname === "/api/login" && method === "POST") {
    const body = await readBody(req);
    const db = await readDb();
    const admin = db.admins.find(
      (item) => item.email.toLowerCase() === String(body.email || "").toLowerCase() && item.isActive
    );
    if (!admin || !verifyPassword(body.password || "", admin.passwordHash)) {
      sendJson(res, 401, { error: "이메일 또는 비밀번호가 올바르지 않습니다." });
      return;
    }
    const token = crypto.randomBytes(24).toString("hex");
    sessions.set(token, { adminId: admin.id, expiresAt: Date.now() + SESSION_TTL_MS });
    addAudit(db, admin, "login", "admin", admin.id, "관리자 로그인", null, publicAdmin(admin));
    await writeDb(db);
    sendJson(res, 200, { admin: publicAdmin(admin) }, {
      "set-cookie": `wooofpay_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`
    });
    return;
  }

  if (pathname === "/api/logout" && method === "POST") {
    const token = getCookie(req, "wooofpay_session");
    sessions.delete(token);
    sendJson(res, 200, { ok: true }, {
      "set-cookie": "wooofpay_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"
    });
    return;
  }

  if (pathname.startsWith("/api/public/brand/") && method === "GET") {
    const token = decodeURIComponent(pathname.split("/").pop() || "");
    const db = await readDb();
    const brand = db.brands.find((item) => item.shareToken === token && item.isActive);
    if (!brand) {
      sendJson(res, 404, { error: "공유 링크를 찾을 수 없습니다." });
      return;
    }
    sendJson(res, 200, {
      brand: hydrateBrand(db, brand),
      requests: db.requests.filter((item) => item.brandId === brand.id && item.status !== "deleted")
    });
    return;
  }

  const actor = await getActor(req);
  if (pathname === "/api/session" && method === "GET") {
    sendJson(res, 200, { admin: actor ? publicAdmin(actor) : null });
    return;
  }
  if (pathname === "/api/health" && method === "GET") {
    sendJson(res, 200, { ok: true, storage: pgPool ? "postgres" : "json-file" });
    return;
  }
  if (!requireActor(actor, res)) return;

  // 옛(v1) 쓰기 API 의 권한 검사. 화면은 권한에 따라 버튼을 숨기지만 서버가 확인하지 않으면
  // 권한 없는 계정도 직접 호출로 고칠 수 있다. 관리자 화면 권한표와 같은 기준으로 막는다.
  if (method !== "GET") {
    const LEGACY_WRITE_RULES = [
      [/^\/api\/requests$/, "POST", "requests", "create"],
      [/^\/api\/requests\/mark-paid$/, "POST", "requests", "pay"],
      [/^\/api\/requests\/bulk-delete$/, "POST", "requests", "delete"],
      [/^\/api\/requests\/(?!mark-paid|bulk-delete|set-status|transfer-xlsx)[^/]+$/, "PUT", "requests", "edit"],
      [/^\/api\/requests\/(?!mark-paid|bulk-delete|set-status|transfer-xlsx)[^/]+$/, "DELETE", "requests", "delete"],
      [/^\/api\/brands$/, "POST", "brands", "create"],
      [/^\/api\/brands\/[^/]+$/, "PUT", "brands", "edit"],
      [/^\/api\/brands\/[^/]+$/, "DELETE", "brands", "delete"],
      [/^\/api\/price-entries$/, "POST", "prices", "create"],
      [/^\/api\/price-entries\/import$/, "POST", "prices", "create"],
      [/^\/api\/price-entries\/fill-sale$/, "POST", "prices", "edit"],
      [/^\/api\/brands\/[^/]+\/rules\/[^/]+$/, "DELETE", "brands", "edit"],
      [/^\/api\/price-entries\/[^/]+$/, "PUT", "prices", "edit"],
      [/^\/api\/price-entries\/[^/]+$/, "DELETE", "prices", "delete"],
      [/^\/api\/price-aliases(\/[^/]+)?$/, "*", "prices", "edit"],
      [/^\/api\/promotion-rules(\/[^/]+)?$/, "*", "prices", "edit"]
    ];
    const rule = LEGACY_WRITE_RULES.find(([re, m]) => re.test(pathname) && (m === "*" || m === method));
    if (rule && !requirePermission(actor, res, rule[2], rule[3])) return;
  }

  const db = await readDb();

  if (pathname === "/api/dashboard" && method === "GET") {
    sendJson(res, 200, dashboard(db));
    return;
  }

  // --- 사용가이드: 메뉴별 사용법(글·이미지·양식 파일). 읽기는 누구나, 편집은 guide 편집 권한 ----------
  // 저장된 글(erp guides)이 기본 글(lib/guide-defaults.mjs)보다 우선한다. 기본 글 이미지·양식은 guide-assets/ 폴더.
  if (pathname === "/api/guides" && method === "GET") {
    const saved = await erp.list("guides");
    const byId = new Map(saved.map((g) => [g.id, g]));
    const guides = [
      ...DEFAULT_GUIDES.map((d) => (byId.has(d.id) ? { ...byId.get(d.id), builtin: true } : { ...d, builtin: true, isDefault: true })),
      ...saved.filter((g) => !DEFAULT_GUIDES.some((d) => d.id === g.id))
    ].filter((g) => !g.deleted).sort((a, b) => (a.order ?? 50) - (b.order ?? 50) || String(a.title).localeCompare(String(b.title), "ko"));
    sendJson(res, 200, { guides, canEdit: can(actor, "guide", "edit") });
    return;
  }
  const guideAsset = pathname.match(/^\/api\/guides\/assets\/([A-Za-z0-9._-]+)$/);
  if (guideAsset && method === "GET") {
    const file = path.join(__dirname, "guide-assets", guideAsset[1]);
    let buffer;
    try { buffer = await readFile(file); } catch { sendJson(res, 404, { error: "파일이 없습니다." }); return; }
    const ext = path.extname(file).toLowerCase();
    const type = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pdf": "application/pdf" }[ext] || "application/octet-stream";
    sendBuffer(res, 200, buffer, type, ext === ".xlsx" || ext === ".pdf" ? { "content-disposition": contentDisposition(url.searchParams.get("name") || guideAsset[1]) } : { "cache-control": "private, max-age=3600" });
    return;
  }
  const guideFile = pathname.match(/^\/api\/guides\/files\/([^/]+)$/);
  if (guideFile && method === "GET") {
    const file = await erp.getFile(guideFile[1]);
    // 가이드에 올린 파일만(다른 메뉴 첨부는 그 메뉴 권한으로만 받는다)
    if (!file || file.ownerCollection !== "guides") { sendJson(res, 404, { error: "파일을 찾을 수 없습니다." }); return; }
    // 그림(png·jpg·gif·webp)만 화면에 바로 보여 준다. svg 등 스크립트가 들 수 있는 파일은 내려받기로.
    const inline = /^image\/(png|jpe?g|gif|webp)$/i.test(file.type || "");
    sendBuffer(res, 200, file.buffer, inline ? file.type : "application/octet-stream",
      { "x-content-type-options": "nosniff", ...(inline ? { "cache-control": "private, max-age=3600" } : { "content-disposition": contentDisposition(file.name || "file") }) });
    return;
  }
  if (pathname === "/api/guides/files" && method === "POST") {
    if (!requirePermission(actor, res, "guide", "edit", "사용가이드 편집 권한이 없습니다.")) return;
    const body = await readBody(req);
    const buffer = Buffer.from(String(body.fileBase64 || ""), "base64");
    if (!buffer.length) { sendJson(res, 400, { error: "파일이 비어 있습니다." }); return; }
    if (buffer.length > 15 * 1024 * 1024) { sendJson(res, 400, { error: "파일은 15MB 이하만 올릴 수 있습니다." }); return; }
    const fileId = id("gfile");
    const name = String(body.fileName || "file").slice(0, 120);
    await erp.putFile({ id: fileId, ownerCollection: "guides", ownerId: String(body.guideId || ""), name, type: String(body.type || ""), buffer });
    sendJson(res, 200, { file: { id: fileId, name, type: String(body.type || ""), url: `/api/guides/files/${fileId}` } });
    return;
  }
  const guideMatch = pathname.match(/^\/api\/guides\/([A-Za-z0-9_-]+)$/);
  if (guideMatch && (method === "PUT" || method === "DELETE")) {
    if (!requirePermission(actor, res, "guide", "edit", "사용가이드 편집 권한이 없습니다.")) return;
    const gid = guideMatch[1];
    const builtin = DEFAULT_GUIDES.find((d) => d.id === gid);
    if (method === "DELETE") {
      // 기본 글은 지우면 기본 내용으로 돌아가고, 직접 만든 글은 지운다.
      const saved = await erp.get("guides", gid);
      await erp.remove("guides", gid);
      // 그 가이드에 올렸던 파일도 지운다(글 본문·첨부에 쓰인 것)
      const usedIds = new Set(String(JSON.stringify(saved || {})).match(/gfile_[0-9a-f]+/g) || []);
      for (const fid of usedIds) await erp.removeFile(fid).catch(() => {});
      addAudit(db, actor, "delete", "guide", gid, builtin ? `사용가이드 '${builtin.title}' 기본 내용으로 되돌림` : `사용가이드 ${gid} 삭제`, null, null);
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }
    const body = await readBody(req);
    const title = String(body.title || "").trim().slice(0, 80);
    if (!title) { sendJson(res, 400, { error: "제목을 적어 주세요." }); return; }
    const attachments = (Array.isArray(body.attachments) ? body.attachments : []).slice(0, 30)
      .map((a) => ({ name: String(a?.name || "").slice(0, 120), url: String(a?.url || "") }))
      .filter((a) => a.name && /^\/api\/guides\/(files|assets)\//.test(a.url));
    const record = {
      id: gid,
      title,
      menu: String(body.menu || "").slice(0, 40),
      order: Number.isFinite(Number(body.order)) ? Number(body.order) : builtin?.order ?? 50,
      body: String(body.body || "").slice(0, 100000),
      attachments,
      updatedAt: now(),
      updatedBy: actor.name || actor.email || ""
    };
    await erp.put("guides", record);
    addAudit(db, actor, "update", "guide", gid, `사용가이드 '${title}' 저장`, null, null);
    await writeDb(db);
    sendJson(res, 200, { guide: record });
    return;
  }

  // --- 공급사 일괄 엑셀: 전체 공급사 한 파일 내려받기 / 고쳐서 한 번에 올리기 ------------------
  // 빈칸 = 수정 없음. 올리면 바뀌는 칸을 먼저 보여 주고(apply 없이), apply=true 로 다시 올리면 반영한다.
  if (pathname === "/api/brands/export" && method === "GET") {
    if (!requirePermission(actor, res, "brands", "view")) return;
    const list = db.brands.slice().sort((a, b) => (a.type === "reference") - (b.type === "reference")
      || (a.isActive === false) - (b.isActive === false) || String(a.name).localeCompare(String(b.name), "ko"));
    const buffer = await buildRowsXlsx("공급사", supplierSheet.SUPPLIER_HEADERS, supplierSheet.exportSupplierRows(list), supplierSheet.SUPPLIER_NOTES);
    sendBuffer(res, 200, buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      { "content-disposition": contentDisposition(`공급사_${kstToday()}.xlsx`) });
    return;
  }
  if (pathname === "/api/brands/import" && method === "POST") {
    if (!requirePermission(actor, res, "brands", "edit")) return;
    const body = await readBody(req);
    let rows;
    try {
      rows = await parseUploadedXlsxRows(body);
    } catch (error) {
      sendJson(res, 400, { error: error.message || "Excel 파일을 읽지 못했습니다." });
      return;
    }
    if (rows.length && !("ID" in rows[0]) && !("공급사 관리명" in rows[0])) {
      sendJson(res, 400, { error: "공급사 엑셀 양식이 아닙니다. [엑셀 내려받기]로 받은 파일을 고쳐서 올려 주세요." });
      return;
    }
    const plan = supplierSheet.planSupplierImport(rows, db.brands);
    if (body.apply !== true) {
      sendJson(res, 200, { preview: true, ...plan });
      return;
    }
    // 사본에 모두 적용해 보고, 하나라도 막히면 아무것도 저장하지 않는다(앞줄 변경 때문에 뒷줄이 막히는 경우 포함).
    const next = structuredClone(db);
    const applied = [];
    const failed = [];
    for (const change of plan.changes) {
      const brand = next.brands.find((b) => b.id === change.brandId);
      if (!brand) continue;
      try {
        applyBrandEdit(next, actor, brand, change.body, `${brand.name} 공급사 엑셀 일괄 수정: ${change.diffs.map((d) => d.header).join(", ")}`);
        applied.push({ row: change.row, name: brand.name, count: change.diffs.length });
      } catch (error) {
        failed.push({ row: change.row, name: change.name, reason: error.message });
      }
    }
    if (failed.length) {
      sendJson(res, 200, { applied: [], failed, skipped: plan.skipped, rolledBack: true });
      return;
    }
    if (applied.length) await writeDb(next);
    sendJson(res, 200, { applied, failed, skipped: plan.skipped });
    return;
  }

  // --- 카페24 공급사 목록 ↔ ERP 공급사 대조 (docs/supplier-model.md) -----------------
  // 카페24 앱에 공급사 읽기 권한이 없어, 관리자에서 내려받은 공급사 목록(CSV/엑셀)을 올려 쓴다.
  if (pathname === "/api/cafe24-suppliers" && method === "GET") {
    if (!requirePermission(actor, res, "brands", "view")) return;
    sendJson(res, 200, await cafe24SupplierView(db));
    return;
  }
  if (pathname === "/api/cafe24-suppliers/import" && method === "POST") {
    if (!requirePermission(actor, res, "brands", "edit")) return;
    const body = await readBody(req);
    const name = String(body.fileName || "");
    let list;
    if (/\.(xlsx|xlsm|xls)$/i.test(name)) {
      let sheets;
      try { sheets = await parseXlsxAllSheets(String(body.fileBase64 || ""), name); }
      catch { throw Object.assign(new Error("엑셀을 읽지 못했습니다. 카페24 공급사관리에서 내려받은 CSV를 그대로 올려 주세요."), { status: 400 }); }
      const first = Object.values(sheets)[0] || [];
      list = cafe24Suppliers.parseSupplierObjects(first);
    } else {
      list = cafe24Suppliers.parseSupplierList(cafe24Suppliers.decodeSupplierFile(Buffer.from(String(body.fileBase64 || ""), "base64")));
    }
    const prev = await erp.get("cafe24Suppliers", "latest");
    await erp.put("cafe24Suppliers", { id: "latest", at: now(), by: actor.name || actor.email || "", fileName: name.slice(0, 120), suppliers: list,
      ignored: prev?.ignored || DEFAULT_IGNORED_SUPPLIERS });
    addAudit(db, actor, "update", "cafe24_suppliers", "latest", `카페24 공급사 목록 올림 (${list.length}개, 관리 대상 ${list.filter(cafe24Suppliers.isManaged).length}개)`, null, null);
    await writeDb(db);
    sendJson(res, 200, { ...(await cafe24SupplierView(db)), droppedBizNo: list.droppedBizNo || 0 });
    return;
  }
  if (pathname === "/api/cafe24-suppliers/action" && method === "POST") {
    if (!requirePermission(actor, res, "brands", "edit")) return;
    const body = await readBody(req);
    const snap = await erp.get("cafe24Suppliers", "latest");
    const supplier = (snap?.suppliers || []).find((x) => x.code === String(body.code || "").toUpperCase()) || null;
    const brand = body.brandId ? db.brands.find((b) => b.id === body.brandId) : null;
    const before = brand ? { ...brand } : null;
    const action = String(body.action || "");
    let summary = "";
    if (action === "ignore" || action === "unignore") {
      if (!snap || !supplier) throw Object.assign(new Error("카페24 공급사 목록을 먼저 올려 주세요."), { status: 400 });
      const set = new Set(snap.ignored || []);
      if (action === "ignore") set.add(supplier.code); else set.delete(supplier.code);
      await erp.put("cafe24Suppliers", { ...snap, ignored: [...set] });
      summary = `카페24 공급사 ${supplier.code} ${supplier.name} ${action === "ignore" ? "대조 제외(내부용)" : "대조 제외 해제"}`;
      addAudit(db, actor, "update", "cafe24_suppliers", supplier.code, summary, null, null);
    } else if (action === "create") {
      if (!requirePermission(actor, res, "brands", "create")) return;
      if (!supplier) throw Object.assign(new Error("카페24 공급사를 찾지 못했습니다."), { status: 400 });
      if (db.brands.some((b) => String(b.cafe24Supplier || "").toUpperCase() === supplier.code && b.type !== "reference")) {
        throw Object.assign(new Error("이미 이 공급사코드에 연결된 ERP 공급사가 있습니다."), { status: 400 });
      }
      const draft = draftBrandFromSupplier(supplier);
      Object.assign(draft, normalizeShippingPolicy(draft, draft));
      db.brands.unshift(draft);
      summary = `카페24 공급사 ${supplier.code} ${supplier.name}로 ERP 공급사 '${draft.name}' 만듦(계좌·수수료 확인 필요)`;
      addAudit(db, actor, "create", "brand", draft.id, summary, null, draft);
      await writeDb(db);
      sendJson(res, 200, { ...(await cafe24SupplierView(db)), createdBrandId: draft.id });
      return;
    } else {
      if (!brand) throw Object.assign(new Error("ERP 공급사를 찾지 못했습니다."), { status: 404 });
      if (action === "link") {
        if (!supplier) throw Object.assign(new Error("카페24 공급사를 찾지 못했습니다."), { status: 400 });
        assertNoCodeClash(db, { ...brand, cafe24Supplier: supplier.code });
        brand.cafe24Supplier = supplier.code;
        summary = `${brand.name} ↔ 카페24 공급사 ${supplier.code} ${supplier.name} 연결`;
      } else if (action === "deactivate" || action === "activate") {
        if (action === "activate") assertNoCodeClash(db, { ...brand, isActive: true });
        brand.isActive = action === "activate";
        summary = `${brand.name} ${action === "activate" ? "거래 재개(활성)" : "거래중지(비활성)"} — 카페24 공급사 대조`;
      } else if (action === "payAfterShipping") {
        brand.payAfterShipping = body.value !== false;
        summary = `${brand.name} 출고 후 입금 ${brand.payAfterShipping ? "켬" : "끔"} — 카페24 정산주기 대조`;
      } else {
        throw Object.assign(new Error("알 수 없는 작업입니다."), { status: 400 });
      }
      brand.updatedAt = now();
      addAudit(db, actor, "update", "brand", brand.id, summary, before, brand);
    }
    if (!summary) throw Object.assign(new Error("바뀐 것이 없습니다."), { status: 400 });
    await writeDb(db);
    sendJson(res, 200, await cafe24SupplierView(db));
    return;
  }

  if (pathname === "/api/brands" && method === "GET") {
    sendJson(res, 200, { brands: db.brands.map((brand) => hydrateBrand(db, brand)) });
    return;
  }

  if (pathname === "/api/price-entries" && method === "GET") {
    const sortedEntries = (db.priceEntries || [])
      .slice()
      .sort((a, b) => (b.effectiveFrom || "").localeCompare(a.effectiveFrom || "") || b.updatedAt.localeCompare(a.updatedAt));
    sendJson(res, 200, {
      priceEntries: priceEntriesWithBrand(db, sortedEntries),
      catalog: priceEntriesWithBrand(db, getLatestPriceCatalog(db))
    });
    return;
  }

  if (pathname === "/api/price-entries/template" && method === "GET") {
    const brandId = url.searchParams.get("brandId") || "";
    // brandId 가 없으면 전체 공급사 한 파일
    const brand = brandId ? db.brands.find((item) => item.id === brandId) : null;
    if (brandId && !brand) {
      sendJson(res, 400, { error: "공급사를 찾지 못했습니다." });
      return;
    }
    const workbook = await buildPriceWorkbookTemplate(db, brand);
    sendBuffer(
      res,
      200,
      workbook,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      { "content-disposition": contentDisposition(brand ? `${brand.name}-단가업로드양식.xlsx` : `단가표_전체_${kstToday()}.xlsx`) }
    );
    return;
  }

  if (pathname === "/api/price-aliases" && method === "GET") {
    sendJson(res, 200, {
      priceAliases: (db.priceAliases || [])
        .slice()
        .sort((a, b) => (b.validFrom || "").localeCompare(a.validFrom || "") || b.updatedAt.localeCompare(a.updatedAt))
        .map((alias) => priceAliasWithRefs(db, alias))
    });
    return;
  }

  // --- 기준 상품 매칭(단가표 품목 ↔ 우프 카페24 품목) -------------------------
  // 연결은 우프 품목코드(variant_code) 하나에 단가표 코드(IT-) 하나. 이름이 아니라 번호로 저장해서
  // 상품명 앞에 "(1+1)" 이 붙거나 이름이 바뀌어도 끊기지 않는다. 바뀐 이름은 names 에 남긴다.
  if (pathname === "/api/product-links" && method === "GET") {
    if (!requirePermission(actor, res, "prices", "view")) return;
    const brandId = String(url.searchParams.get("brandId") || "");
    const brand = db.brands.find((b) => b.id === brandId);
    if (!brand) { sendJson(res, 404, { error: "브랜드를 고르세요." }); return; }
    const links = (await erp.list("productLinks")).filter((l) => l.brandId === brandId);
    const cached = productLinkCache.get(brandId) || null;
    sendJson(res, 200, {
      brand: { id: brand.id, name: brand.name, cafe24Supplier: brand.cafe24Supplier || "" },
      entries: productLinkEntries(db, brandId),
      links,
      scan: cached ? await productLinkScanView(db, brandId, cached, links) : null
    });
    return;
  }

  if (pathname === "/api/product-links/scan" && method === "POST") {
    if (!requirePermission(actor, res, "prices", "view")) return;
    const body = await readBody(req);
    const brand = db.brands.find((b) => b.id === String(body.brandId || ""));
    if (!brand) { sendJson(res, 404, { error: "브랜드를 고르세요." }); return; }
    const supplier = String(brand.cafe24Supplier || "").trim().toUpperCase();
    if (!supplier) { sendJson(res, 400, { error: "이 브랜드에 카페24 공급사 코드가 없습니다. 브랜드 정보에서 먼저 넣어 주세요." }); return; }
    const tokenBefore = db.cafe24?.expiresAt;
    let products;
    try {
      products = await withCafe24Token(db, async (token) => {
        const list = [];
        for (let offset = 0; offset < 3000; offset += 100) {
          const page = await cafe24.searchProducts(token, { supplierCode: supplier, limit: 100, offset });
          list.push(...page);
          if (page.length < 100) break;
        }
        return cafe24.fetchProductsWithVariants(token, list.map((p) => p.product_no));
      });
    } catch (error) {
      sendJson(res, 502, { error: `우프 상품을 불러오지 못했습니다: ${error.message}` });
      return;
    }
    if (db.cafe24?.expiresAt !== tokenBefore) await writeDb(db);
    const cached = { at: now(), products: products.map(compactWooofProduct) };
    productLinkCache.set(brand.id, cached);
    const links = (await erp.list("productLinks")).filter((l) => l.brandId === brand.id);
    // 연결된 품목의 이름이 바뀌었으면(예: 앞에 "(1+1)") 예전 이름을 기록으로 남긴다.
    const byVariant = new Map(cached.products.flatMap((p) => p.variants.map((v) => [v.code, { p, v }])));
    for (const link of links) {
      const hit = byVariant.get(link.variantCode);
      if (!hit) continue;
      const seen = `${hit.p.name}${hit.v.label ? ` / ${hit.v.label}` : ""}`;
      const last = `${link.productName}${link.optionLabel ? ` / ${link.optionLabel}` : ""}`;
      if (seen === last) continue;
      link.names = [...(link.names || []), { name: last, until: cached.at }].slice(-20);
      link.productName = hit.p.name;
      link.optionLabel = hit.v.label;
      await erp.put("productLinks", link);
    }
    sendJson(res, 200, { scan: await productLinkScanView(db, brand.id, cached, links), links });
    return;
  }

  if (pathname === "/api/product-links" && method === "POST") {
    if (!requirePermission(actor, res, "prices", "edit")) return;
    const body = await readBody(req);
    const brandId = String(body.brandId || "");
    const brand = db.brands.find((b) => b.id === brandId);
    if (!brand) { sendJson(res, 404, { error: "브랜드를 고르세요." }); return; }
    const codes = new Set(productLinkEntries(db, brandId).map((e) => e.code));
    const items = Array.isArray(body.items) ? body.items.slice(0, 2000) : [];
    const saved = [];
    for (const it of items) {
      const variantCode = String(it.variantCode || "").trim();
      if (!/^P[0-9A-Z]{7,}$/.test(variantCode)) continue;
      const status = it.status === "none" ? "none" : "linked";
      const entryCode = status === "linked" ? String(it.entryCode || "").trim() : "";
      if (status === "linked" && !codes.has(entryCode)) { sendJson(res, 400, { error: `단가표에 없는 코드입니다: ${entryCode || "(빈 값)"}` }); return; }
      const id = `c24-${variantCode}`;
      const prev = await erp.get("productLinks", id);
      const rec = {
        ...(prev || {}),
        id, brandId, channel: "cafe24", variantCode,
        productNo: Number(it.productNo) || prev?.productNo || 0,
        productName: String(it.productName ?? prev?.productName ?? "").slice(0, 200),
        optionLabel: String(it.optionLabel ?? prev?.optionLabel ?? "").slice(0, 200),
        status, entryCode,
        qty: Math.max(1, Math.min(99, Math.round(Number(it.qty) || 1))),
        method: it.method === "auto" ? "auto" : "manual",
        linkedBy: actor.name || actor.email || "", linkedAt: now()
      };
      await erp.put("productLinks", rec);
      saved.push(rec);
    }
    if (saved.length) {
      addAudit(db, actor, "update", "product_link", brandId, `${brand.name} 상품 매칭 ${saved.length}건 저장`, null, { count: saved.length });
      await writeDb(db);
    }
    sendJson(res, 200, { saved });
    return;
  }

  // 연결된 품목의 기준 코드(바코드, 없으면 단가표 코드)를 카페24 '자체 품목코드'에 넣는다.
  // 카페24 주문에 이 코드가 실려 와서 입금요청·정산 때 단가표를 코드로 바로 찾는다.
  // 빈 칸만 채운다 — 펫페이스처럼 이 칸을 브랜드 상품코드로 이미 쓰는 곳이 있다.
  if (pathname === "/api/product-links/write-codes" && method === "POST") {
    if (!requirePermission(actor, res, "productsync", "apply")) return;
    const body = await readBody(req);
    const brand = db.brands.find((b) => b.id === String(body.brandId || ""));
    if (!brand) { sendJson(res, 404, { error: "브랜드를 고르세요." }); return; }
    const entries = new Map(productLinkEntries(db, brand.id).map((e) => [e.code, e]));
    const links = (await erp.list("productLinks")).filter((l) => l.brandId === brand.id && l.status === "linked" && entries.has(l.entryCode));
    const plan = { write: [], same: [], taken: [], missing: [] };
    const tokenBefore = db.cafe24?.expiresAt;
    try {
      await withCafe24Token(db, async (token) => {
        const products = await cafe24.fetchProductsWithVariants(token, [...new Set(links.map((l) => l.productNo))]);
        const variants = new Map(products.flatMap((p) => (p.variants || []).map((v) => [v.variant_code, { p, v }])));
        for (const link of links) {
          const hit = variants.get(link.variantCode);
          const want = productMatch.cafe24CodeFor(entries.get(link.entryCode));
          const row = { link, want, current: String(hit?.v.custom_variant_code || "").trim() };
          if (!hit) plan.missing.push(row);
          else if (row.current === want) plan.same.push(row);
          else if (row.current) plan.taken.push(row);
          else plan.write.push(row);
        }
        if (body.dryRun) return;
        const byProduct = new Map();
        for (const row of plan.write) {
          if (!byProduct.has(row.link.productNo)) byProduct.set(row.link.productNo, []);
          byProduct.get(row.link.productNo).push(row);
        }
        for (const [productNo, rows] of byProduct) {
          await cafe24.updateVariants(token, productNo, rows.map((r) => ({ variant_code: r.link.variantCode, custom_variant_code: r.want })));
        }
      });
    } catch (error) {
      if (db.cafe24?.expiresAt !== tokenBefore) await writeDb(db);
      sendJson(res, 502, { error: `카페24에 쓰지 못했습니다: ${error.message}` });
      return;
    }
    const at = now();
    if (!body.dryRun) {
      for (const row of [...plan.write, ...plan.same]) {
        row.link.cafe24Code = row.want;
        row.link.cafe24CodeAt = at;
        await erp.put("productLinks", row.link);
      }
      if (plan.write.length) addAudit(db, actor, "update", "product_link", brand.id, `${brand.name} 카페24 자체 품목코드 ${plan.write.length}건 입력`, null, { count: plan.write.length });
    }
    if (!body.dryRun || db.cafe24?.expiresAt !== tokenBefore) await writeDb(db);
    const brief = (rows) => rows.slice(0, 50).map((r) => ({ variantCode: r.link.variantCode, productName: r.link.productName, optionLabel: r.link.optionLabel, want: r.want, current: r.current }));
    sendJson(res, 200, {
      dryRun: Boolean(body.dryRun),
      counts: { write: plan.write.length, same: plan.same.length, taken: plan.taken.length, missing: plan.missing.length },
      taken: brief(plan.taken),
      links: body.dryRun ? undefined : (await erp.list("productLinks")).filter((l) => l.brandId === brand.id)
    });
    return;
  }

  const productLinkMatch = pathname.match(/^\/api\/product-links\/(c24-[A-Z0-9]+)$/);
  if (productLinkMatch && method === "DELETE") {
    if (!requirePermission(actor, res, "prices", "edit")) return;
    await erp.remove("productLinks", productLinkMatch[1]);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/promotion-rules" && method === "GET") {
    sendJson(res, 200, {
      promotionRules: (db.promotionRules || [])
        .slice()
        .sort((a, b) => (b.validFrom || "").localeCompare(a.validFrom || "") || b.updatedAt.localeCompare(a.updatedAt))
        .map((rule) => promotionRuleWithRefs(db, rule))
    });
    return;
  }

  // 입금요청 창에서 수기로 적은 품목이 단가표에 없을 때 화면이 부른다. 정가
  // 기준 브랜드가 아니면 애초에 단가표 정확도가 정산에 안 걸리므로 조용히 빈
  // 결과를 준다 — 담당자가 매번 확인 창을 봐야 할 이유가 없는 브랜드다.
  if (pathname === "/api/price-entries/match-check" && method === "POST") {
    const body = await readBody(req);
    const brand = db.brands.find((item) => item.id === body.brandId);
    if (!brand || brand.priceBasis !== "catalog") {
      sendJson(res, 200, { checked: false, unmatched: [] });
      return;
    }
    const canon = buildCanonPriceMatcher(db, brand);
    const seen = new Set();
    const unmatched = [];
    for (const raw of sanitizeLineItems(body.lineItems)) {
      const itemName = String(raw.itemName || "").trim();
      if (!itemName) continue;
      const dedupeKey = `${itemName}::${raw.itemCode || ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      if (canon.hasCatalog && canon.match(itemName, raw.itemCode, raw.customVariantCode)) continue;
      unmatched.push({
        itemName,
        itemCode: raw.itemCode || "",
        unitSalePrice: number(raw.unitSalePrice),
        suggestions: suggestPriceCatalogMatches(db, brand, itemName)
      });
    }
    sendJson(res, 200, { checked: true, unmatched });
    return;
  }

  if (pathname === "/api/price-entries" && method === "POST") {
    const body = await readBody(req);
    const brand = db.brands.find((item) => item.id === body.brandId);
    if (!brand) {
      sendJson(res, 400, { error: "브랜드를 먼저 선택하세요." });
      return;
    }
    const entry = {
      id: id("price"),
      brandId: brand.id,
      itemCode: String(body.itemCode || "").trim(),
      itemName: String(body.itemName || "").trim(),
      spec: String(body.spec || "").trim(),
      unit: String(body.unit || "").trim(),
      barcode: String(body.barcode || "").trim(),
      supplyPrice: number(body.supplyPrice),
      ...normalizePriceFields(body),
      effectiveFrom: dateOnly(body.effectiveFrom) || kstToday(),
      effectiveTo: dateOnly(body.effectiveTo) || "",
      note: String(body.note || "").trim(),
      isActive: body.isActive !== false && body.isActive !== "false",
      createdAt: now(),
      updatedAt: now()
    };
    if (!entry.itemCode && !entry.itemName) {
      sendJson(res, 400, { error: "품목코드 또는 품목명은 필요합니다." });
      return;
    }
    db.priceEntries.unshift(entry);
    addAudit(db, actor, "create", "price_entry", entry.id, `${brand.name} 단가 개정 등록`, null, entry);
    await writeDb(db);
    sendJson(res, 201, { priceEntry: priceEntryWithBrand(db, entry) });
    return;
  }

  if (pathname === "/api/price-entries/import" && method === "POST") {
    const body = await readBody(req);
    let rows;
    try {
      rows = await parsePriceWorkbookUpload(body);
    } catch (error) {
      sendJson(res, 400, { error: error.message || "Excel 파일을 읽지 못했습니다." });
      return;
    }
    // 공급사를 고르면 그 공급사만, 안 고르면 '브랜드명' 칸으로 나눠 전체를 한 번에.
    const groups = new Map();
    const errors = [];
    if (body.brandId) {
      const brand = db.brands.find((item) => item.id === body.brandId);
      if (!brand) {
        sendJson(res, 400, { error: "공급사를 먼저 선택하세요." });
        return;
      }
      groups.set(brand.id, { brand, rows });
    } else {
      for (const row of rows) {
        const name = String(row.brandName || "").trim();
        const matches = db.brands.filter((b) => b.name === name);
        if (!name) { errors.push(`${row.rowNumber}행: 브랜드명이 비어 있습니다.`); continue; }
        if (matches.length !== 1) { errors.push(`${row.rowNumber}행: 브랜드명 '${name}'${matches.length ? "이 여러 공급사와 겹칩니다" : "에 맞는 공급사가 없습니다"}.`); continue; }
        if (!groups.has(matches[0].id)) groups.set(matches[0].id, { brand: matches[0], rows: [] });
        groups.get(matches[0].id).rows.push(row);
      }
    }
    // 모든 공급사를 한 번에 확인해, 하나라도 틀리면 아무것도 반영하지 않는다.
    let nextDb = db;
    const perBrand = [];
    for (const { brand, rows: list } of groups.values()) {
      const applied = applyImportedPriceWorkbook(nextDb, actor, brand, list);
      if (!applied.ok) { errors.push(...applied.errors.map((e) => `${brand.name} ${e}`)); continue; }
      nextDb = applied.db;
      const r = applied.result;
      if (r.created || r.updated || r.revised || r.deleted) perBrand.push({ brandName: brand.name, ...r });
    }
    if (errors.length) {
      sendJson(res, 400, { error: "업로드 파일에 반영할 수 없는 행이 있습니다.", details: errors.slice(0, 50) });
      return;
    }
    const total = perBrand.reduce((t, r) => ({ created: t.created + r.created, updated: t.updated + r.updated, revised: t.revised + r.revised, deleted: t.deleted + r.deleted }), { created: 0, updated: 0, revised: 0, deleted: 0 });
    if (body.dryRun === true) {
      sendJson(res, 200, { preview: true, result: total, perBrand });
      return;
    }
    if (perBrand.length) await writeDb(nextDb);
    sendJson(res, 200, { result: total, perBrand });
    return;
  }

  // 현재 판매가가 0원으로 저장된 줄 채우기(예전 빈칸 = 0원 저장 버그). 0원 줄은 정산 단가표 매칭에서 빠진다.
  //   채우는 값 = 원판매가 − 할인금액(할인금액이 없으면 원판매가). dryRun 이면 개수만.
  if (pathname === "/api/price-entries/fill-sale" && method === "POST") {
    const body = await readBody(req);
    const targets = (db.priceEntries || []).filter((e) => e.isActive !== false
      && (!body.brandId || e.brandId === body.brandId)
      && !(number(e.salePrice) > 0) && number(e.originalPrice || e.consumerPrice) > 0);
    const byBrand = {};
    for (const e of targets) {
      const name = db.brands.find((b) => b.id === e.brandId)?.name || e.brandId;
      byBrand[name] = (byBrand[name] || 0) + 1;
    }
    if (body.dryRun !== false) {
      // 미리보기: 몇 줄만 보여 주고, 할인금액이 원판매가의 절반 이상이면(예전에 '할인가'를 할인금액 칸에 적은 줄일 수 있음) 따로 센다.
      const sample = targets.slice(0, 5).map((e) => ({ itemName: e.itemName, originalPrice: number(e.originalPrice || e.consumerPrice), discountPrice: number(e.discountPrice),
        fill: normalizePriceFields({ ...e, salePrice: "" }).currentSalePrice }));
      const bigDiscount = targets.filter((e) => number(e.discountPrice) >= number(e.originalPrice || e.consumerPrice) / 2).length;
      sendJson(res, 200, { count: targets.length, byBrand, sample, bigDiscount });
      return;
    }
    const at = now();
    for (const e of targets) {
      const fixed = normalizePriceFields({ ...e, salePrice: "", currentSalePrice: "" });
      e.salePrice = fixed.currentSalePrice;
      e.currentSalePrice = fixed.currentSalePrice;
      e.updatedAt = at;
    }
    addAudit(db, actor, "update", "price_entry", "", `단가표 현재 판매가 0원 줄 ${targets.length}개 채움 (${Object.entries(byBrand).map(([k, v]) => `${k} ${v}`).join(", ")})`, null, null);
    await writeDb(db);
    sendJson(res, 200, { count: targets.length, byBrand });
    return;
  }

  const priceEntryMatch = pathname.match(/^\/api\/price-entries\/([^/]+)$/);
  if (priceEntryMatch && method === "PUT") {
    const body = await readBody(req);
    const entry = (db.priceEntries || []).find((item) => item.id === priceEntryMatch[1]);
    if (!entry) {
      sendJson(res, 404, { error: "단가 이력을 찾을 수 없습니다." });
      return;
    }
    const before = { ...entry };
    for (const key of ["itemCode", "itemName", "spec", "unit", "barcode", "note"]) {
      if (key in body) entry[key] = String(body[key] || "").trim();
    }
    for (const key of ["supplyPrice", "consumerPrice", "originalPrice", "discountPrice", "salePrice"]) {
      // 현재 판매가를 비우면 빈칸 그대로 넘겨 normalizePriceFields 가 원판매가−할인금액으로 채운다(0원 저장 방지).
      if (key in body) entry[key] = key === "salePrice" && String(body[key] ?? "").trim() === "" ? "" : number(body[key]);
    }
    if ("salePrice" in body && entry.salePrice === "") entry.currentSalePrice = "";
    Object.assign(entry, normalizePriceFields(entry));
    if ("effectiveFrom" in body) entry.effectiveFrom = dateOnly(body.effectiveFrom) || entry.effectiveFrom;
    if ("effectiveTo" in body) entry.effectiveTo = dateOnly(body.effectiveTo) || "";
    if ("isActive" in body) entry.isActive = body.isActive !== false && body.isActive !== "false";
    entry.updatedAt = now();
    addAudit(db, actor, "update", "price_entry", entry.id, `${entry.itemName || entry.itemCode} 단가 이력 수정`, before, entry);
    await writeDb(db);
    sendJson(res, 200, { priceEntry: priceEntryWithBrand(db, entry) });
    return;
  }

  if (priceEntryMatch && method === "DELETE") {
    const linkedAlias = (db.priceAliases || []).find((item) => item.priceEntryId === priceEntryMatch[1] && item.isActive !== false);
    if (linkedAlias) {
      sendJson(res, 400, { error: "이 단가를 참조 중인 별칭이 있어 먼저 별칭을 정리해야 합니다." });
      return;
    }
    const index = (db.priceEntries || []).findIndex((item) => item.id === priceEntryMatch[1]);
    if (index === -1) {
      sendJson(res, 404, { error: "단가 이력을 찾을 수 없습니다." });
      return;
    }
    const [before] = db.priceEntries.splice(index, 1);
    addAudit(db, actor, "delete", "price_entry", before.id, `${before.itemName || before.itemCode} 단가 이력 삭제`, before, null);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/price-aliases" && method === "POST") {
    const body = await readBody(req);
    const brand = db.brands.find((item) => item.id === body.brandId);
    if (!brand) {
      sendJson(res, 400, { error: "브랜드를 먼저 선택하세요." });
      return;
    }
    const target = (db.priceEntries || []).find((item) => item.id === body.priceEntryId && item.brandId === brand.id);
    if (!target) {
      sendJson(res, 400, { error: "연결할 단가 대상을 찾을 수 없습니다." });
      return;
    }
    const aliasText = String(body.aliasText || "").trim();
    const aliasKey = normalizeSearchText(aliasText);
    const validFrom = dateOnly(body.validFrom) || now().slice(0, 10);
    const validTo = dateOnly(body.validTo);
    if (!aliasText) {
      sendJson(res, 400, { error: "별칭 문구를 입력하세요." });
      return;
    }
    if (validTo && validTo < validFrom) {
      sendJson(res, 400, { error: "종료일은 시작일보다 빠를 수 없습니다." });
      return;
    }
    const hasOverlap = (db.priceAliases || []).some((item) =>
      item.brandId === brand.id &&
      item.isActive !== false &&
      normalizeSearchText(item.aliasText) === aliasKey &&
      rangesOverlap(item.validFrom, item.validTo, validFrom, validTo)
    );
    if (hasOverlap) {
      sendJson(res, 409, { error: "같은 브랜드에서 동일 별칭의 기간이 겹칩니다." });
      return;
    }
    const alias = {
      id: id("alias"),
      brandId: brand.id,
      aliasText,
      aliasKey,
      priceEntryId: target.id,
      validFrom,
      validTo,
      note: String(body.note || "").trim(),
      isActive: body.isActive !== false && body.isActive !== "false",
      createdAt: now(),
      updatedAt: now()
    };
    db.priceAliases.unshift(alias);
    addAudit(db, actor, "create", "price_alias", alias.id, `${brand.name} 품목 별칭 등록`, null, priceAliasWithRefs(db, alias));
    await writeDb(db);
    sendJson(res, 201, { priceAlias: priceAliasWithRefs(db, alias) });
    return;
  }

  const priceAliasMatch = pathname.match(/^\/api\/price-aliases\/([^/]+)$/);
  if (priceAliasMatch && method === "PUT") {
    const body = await readBody(req);
    const alias = (db.priceAliases || []).find((item) => item.id === priceAliasMatch[1]);
    if (!alias) {
      sendJson(res, 404, { error: "별칭 이력을 찾을 수 없습니다." });
      return;
    }
    const before = { ...alias };
    const nextBrandId = body.brandId || alias.brandId;
    const brand = db.brands.find((item) => item.id === nextBrandId);
    if (!brand) {
      sendJson(res, 400, { error: "브랜드를 먼저 선택하세요." });
      return;
    }
    const nextTargetId = body.priceEntryId || alias.priceEntryId;
    const target = (db.priceEntries || []).find((item) => item.id === nextTargetId && item.brandId === brand.id);
    if (!target) {
      sendJson(res, 400, { error: "연결할 단가 대상을 찾을 수 없습니다." });
      return;
    }
    const aliasText = "aliasText" in body ? String(body.aliasText || "").trim() : alias.aliasText;
    const aliasKey = normalizeSearchText(aliasText);
    const validFrom = "validFrom" in body ? (dateOnly(body.validFrom) || alias.validFrom || now().slice(0, 10)) : alias.validFrom;
    const validTo = "validTo" in body ? dateOnly(body.validTo) : alias.validTo;
    if (!aliasText) {
      sendJson(res, 400, { error: "별칭 문구를 입력하세요." });
      return;
    }
    if (validTo && validTo < validFrom) {
      sendJson(res, 400, { error: "종료일은 시작일보다 빠를 수 없습니다." });
      return;
    }
    const hasOverlap = (db.priceAliases || []).some((item) =>
      item.id !== alias.id &&
      item.brandId === brand.id &&
      item.isActive !== false &&
      normalizeSearchText(item.aliasText) === aliasKey &&
      rangesOverlap(item.validFrom, item.validTo, validFrom, validTo)
    );
    if (hasOverlap) {
      sendJson(res, 409, { error: "같은 브랜드에서 동일 별칭의 기간이 겹칩니다." });
      return;
    }
    alias.brandId = brand.id;
    alias.priceEntryId = target.id;
    alias.aliasText = aliasText;
    alias.aliasKey = aliasKey;
    alias.validFrom = validFrom;
    alias.validTo = validTo;
    if ("note" in body) alias.note = String(body.note || "").trim();
    if ("isActive" in body) alias.isActive = body.isActive !== false && body.isActive !== "false";
    alias.updatedAt = now();
    addAudit(db, actor, "update", "price_alias", alias.id, `${brand.name} 품목 별칭 수정`, before, priceAliasWithRefs(db, alias));
    await writeDb(db);
    sendJson(res, 200, { priceAlias: priceAliasWithRefs(db, alias) });
    return;
  }

  if (priceAliasMatch && method === "DELETE") {
    const index = (db.priceAliases || []).findIndex((item) => item.id === priceAliasMatch[1]);
    if (index === -1) {
      sendJson(res, 404, { error: "별칭 이력을 찾을 수 없습니다." });
      return;
    }
    const [before] = db.priceAliases.splice(index, 1);
    addAudit(db, actor, "delete", "price_alias", before.id, `${before.aliasText} 품목 별칭 삭제`, priceAliasWithRefs(db, before), null);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/promotion-rules" && method === "POST") {
    const body = await readBody(req);
    const brand = db.brands.find((item) => item.id === body.brandId);
    if (!brand) {
      sendJson(res, 400, { error: "브랜드를 먼저 선택하세요." });
      return;
    }
    const name = String(body.name || "").trim();
    const validFrom = dateOnly(body.validFrom) || now().slice(0, 10);
    const validTo = dateOnly(body.validTo);
    const isActive = body.isActive !== false && body.isActive !== "false";
    const scopeType = body.scopeType === "items" ? "items" : "all";
    const targetItems = sanitizePromotionTargets(body.targetItems);
    if (!name) {
      sendJson(res, 400, { error: "프로모션명은 필수입니다." });
      return;
    }
    if (scopeType === "items" && !targetItems.length) {
      sendJson(res, 400, { error: "품목 지정 프로모션은 대상 품목이 필요합니다." });
      return;
    }
    if (validTo && validTo < validFrom) {
      sendJson(res, 400, { error: "종료일은 시작일보다 빠를 수 없습니다." });
      return;
    }
    // Discount rules are pick-only (never auto-apply), so they never conflict.
    // Only baseline (no-discount) rules with the same scope/target are guarded.
    const newHasDiscount = number(body.discountValue) > 0;
    const hasOverlap = isActive && !newHasDiscount && (db.promotionRules || []).some((rule) => {
      if (rule.brandId !== brand.id || rule.isActive === false) return false;
      if (number(rule.discountValue) > 0) return false;
      if (!rangesOverlap(rule.validFrom, rule.validTo, validFrom, validTo)) return false;
      const ruleScope = rule.scopeType || "all";
      if (scopeType === "all") return ruleScope === "all";
      if (ruleScope !== "items") return false;
      const existingTargets = sanitizePromotionTargets(rule.targetItems);
      return targetItems.some((target) => existingTargets.some((item) => item.key === target.key));
    });
    if (hasOverlap) {
      sendJson(res, 409, { error: "같은 브랜드에서 활성 프로모션 기간이 겹칩니다." });
      return;
    }
    const rule = {
      id: id("promo"),
      brandId: brand.id,
      name,
      scopeType,
      targetItems,
      commissionRate: body.commissionRate === "" || body.commissionRate == null ? null : number(body.commissionRate),
      discountKind: String(body.discountKind || "").trim(),
      discountValueType: String(body.discountValueType || "").trim(),
      discountValue: Math.max(0, number(body.discountValue)),
      discountDetails: String(body.discountDetails || "").trim(),
      validFrom,
      validTo,
      note: String(body.note || "").trim(),
      isActive,
      createdAt: now(),
      updatedAt: now()
    };
    db.promotionRules.unshift(rule);
    addAudit(db, actor, "create", "promotion_rule", rule.id, `${brand.name} 프로모션 수수료 규칙 등록`, null, promotionRuleWithRefs(db, rule));
    await writeDb(db);
    sendJson(res, 201, { promotionRule: promotionRuleWithRefs(db, rule) });
    return;
  }

  const promotionRuleMatch = pathname.match(/^\/api\/promotion-rules\/([^/]+)$/);
  if (promotionRuleMatch && method === "PUT") {
    const body = await readBody(req);
    const rule = (db.promotionRules || []).find((item) => item.id === promotionRuleMatch[1]);
    if (!rule) {
      sendJson(res, 404, { error: "프로모션 규칙을 찾을 수 없습니다." });
      return;
    }
    const before = { ...rule };
    const name = "name" in body ? String(body.name || "").trim() : rule.name;
    const validFrom = "validFrom" in body ? (dateOnly(body.validFrom) || rule.validFrom || now().slice(0, 10)) : rule.validFrom;
    const validTo = "validTo" in body ? dateOnly(body.validTo) : rule.validTo;
    const isActive = "isActive" in body ? body.isActive !== false && body.isActive !== "false" : rule.isActive !== false;
    const scopeType = "scopeType" in body ? (body.scopeType === "items" ? "items" : "all") : (rule.scopeType || "all");
    const targetItems = "targetItems" in body ? sanitizePromotionTargets(body.targetItems) : sanitizePromotionTargets(rule.targetItems);
    if (!name) {
      sendJson(res, 400, { error: "프로모션명은 필수입니다." });
      return;
    }
    if (scopeType === "items" && !targetItems.length) {
      sendJson(res, 400, { error: "품목 지정 프로모션은 대상 품목이 필요합니다." });
      return;
    }
    if (validTo && validTo < validFrom) {
      sendJson(res, 400, { error: "종료일은 시작일보다 빠를 수 없습니다." });
      return;
    }
    const newHasDiscount = number("discountValue" in body ? body.discountValue : rule.discountValue) > 0;
    const hasOverlap = isActive && !newHasDiscount && (db.promotionRules || []).some((item) => {
      if (item.id === rule.id || item.brandId !== rule.brandId || item.isActive === false) return false;
      if (number(item.discountValue) > 0) return false;
      if (!rangesOverlap(item.validFrom, item.validTo, validFrom, validTo)) return false;
      const itemScope = item.scopeType || "all";
      if (scopeType === "all") return itemScope === "all";
      if (itemScope !== "items") return false;
      const existingTargets = sanitizePromotionTargets(item.targetItems);
      return targetItems.some((target) => existingTargets.some((existing) => existing.key === target.key));
    });
    if (hasOverlap) {
      sendJson(res, 409, { error: "같은 브랜드에서 활성 프로모션 기간이 겹칩니다." });
      return;
    }
    rule.name = name;
    rule.scopeType = scopeType;
    rule.targetItems = targetItems;
    if ("commissionRate" in body) {
      rule.commissionRate = body.commissionRate === "" || body.commissionRate == null ? null : number(body.commissionRate);
    }
    if ("discountKind" in body) rule.discountKind = String(body.discountKind || "").trim();
    if ("discountValueType" in body) rule.discountValueType = String(body.discountValueType || "").trim();
    if ("discountValue" in body) rule.discountValue = Math.max(0, number(body.discountValue));
    if ("discountDetails" in body) rule.discountDetails = String(body.discountDetails || "").trim();
    if ("note" in body) rule.note = String(body.note || "").trim();
    rule.validFrom = validFrom;
    rule.validTo = validTo;
    rule.isActive = isActive;
    rule.updatedAt = now();
    addAudit(db, actor, "update", "promotion_rule", rule.id, `${promotionRuleWithRefs(db, rule).brandName} 프로모션 수수료 규칙 수정`, before, promotionRuleWithRefs(db, rule));
    await writeDb(db);
    sendJson(res, 200, { promotionRule: promotionRuleWithRefs(db, rule) });
    return;
  }

  if (promotionRuleMatch && method === "DELETE") {
    const index = (db.promotionRules || []).findIndex((item) => item.id === promotionRuleMatch[1]);
    if (index === -1) {
      sendJson(res, 404, { error: "프로모션 규칙을 찾을 수 없습니다." });
      return;
    }
    const [before] = db.promotionRules.splice(index, 1);
    addAudit(db, actor, "delete", "promotion_rule", before.id, `${before.name} 프로모션 수수료 규칙 삭제`, promotionRuleWithRefs(db, before), null);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/brands" && method === "POST") {
    const body = await readBody(req);
    const brand = {
      id: id("brand"),
      sheetId: "",
      name: String(body.name || "").trim(),
      rawSheetName: String(body.name || "").trim(),
      type: body.type || "brand",
      settlementType: settlementTypes.has(body.settlementType) ? body.settlementType : "prepay_fee",
      commissionRate: number(body.commissionRate),
      hasReceivable: body.hasReceivable === true || body.hasReceivable === "true",
      receivableTotal: number(body.receivableTotal),
      consignmentDueDay: body.consignmentDueDay || "",
      isActive: body.isActive !== false,
      starred: Boolean(body.starred),
      businessName: body.businessName || "",
      businessNumber: body.businessNumber || "",
      representativeName: body.representativeName || "",
      bankName: body.bankName || "",
      bankAccount: body.bankAccount || "",
      accountHolder: body.accountHolder || body.depositorName || "",
      depositorName: body.depositorName || "",
      cutoffNote: body.cutoffNote || "",
      cutoffType: body.cutoffType || inferCutoffType(body.cutoffNote || ""),
      cutoffHour: body.cutoffHour || inferCutoffHour(body.cutoffNote || ""),
      requiredMemo: body.requiredMemo || "",
      googleSheetUrl: body.googleSheetUrl || "",
      cafe24Supplier: cleanSupplierCode(body.cafe24Supplier),
      cafe24ShopNo: cleanShopNo(body.cafe24ShopNo),
      operatedBrands: cleanOperatedBrands(body.operatedBrands),
      autoCreateRequests: body.autoCreateRequests === true || body.autoCreateRequests === "true",
      bankLabel: String(body.bankLabel || "").trim(),
      transferAccountId: String(body.transferAccountId || "").trim(),
      withdrawMemo: String(body.withdrawMemo || "").trim(),
      // v2: 같은 회사의 거래처(우프코드)와 손익을 나눌 사업부.
      partnerCode: String(body.partnerCode || "").trim(),
      businessUnit: BUSINESS_UNITS[body.businessUnit] ? body.businessUnit : "",
      priceBasis: body.priceBasis === "catalog" ? "catalog" : "cafe24",
      shareToken: crypto.randomBytes(12).toString("hex"),
      createdAt: now(),
      updatedAt: now()
    };
    Object.assign(brand, normalizeShippingPolicy(body, brand));
    applyTransferAccount(db, brand);
    if (!brand.name) {
      sendJson(res, 400, { error: "공급사 관리명은 필수입니다." });
      return;
    }
    assertNoCodeClash(db, brand);
    db.brands.unshift(brand);
    addAudit(db, actor, "create", "brand", brand.id, `${brand.name} 브랜드 생성`, null, brand);
    await writeDb(db);
    sendJson(res, 201, { brand: hydrateBrand(db, brand) });
    return;
  }

  // --- v2 입점 브랜드 정보 정리(설문 응답 엑셀 올리기) + 마지막 거래일 ------------------
  if (pathname === "/api/brands/activity" && method === "GET") {
    if (!requirePermission(actor, res, "brands", "view")) return;
    const plan = brandInfo.planBrandInfo({ brands: db.brands, sheets: {}, requests: db.requests, today: kstToday() });
    sendJson(res, 200, { lastRequest: plan.lastRequest, dormant: plan.dormant.map((d) => d.brandId) });
    return;
  }
  if (pathname === "/api/brands/info-upload" && method === "POST") {
    if (actor.role !== "owner") { sendJson(res, 403, { error: "브랜드 정보 올리기는 오너만 할 수 있습니다." }); return; }
    const body = await readBody(req);
    let sheets;
    try { sheets = await parseXlsxAllSheets(String(body.fileBase64 || "").split(",").pop(), body.fileName); } catch (error) { sendJson(res, 400, { error: "엑셀을 읽지 못했습니다." }); return; }
    const plan = brandInfo.planBrandInfo({ brands: db.brands.filter((b) => (b.type || "brand") === "brand"), sheets, requests: db.requests, today: kstToday() });
    if (!plan.responses) { sendJson(res, 400, { error: "설문 응답(브랜드명 칸)을 찾지 못했습니다. '우프 파트너 브랜드사 정보' 응답 시트를 엑셀로 받아 올려 주세요." }); return; }
    let filled = 0;
    for (const a of plan.auto) {
      const brand = db.brands.find((b) => b.id === a.brandId);
      if (!brand) continue;
      const before = JSON.parse(JSON.stringify({ profile: brand.profile || {}, businessName: brand.businessName, bankAccount: brand.bankAccount }));
      brandInfo.applyPaths(brand, a.set);
      if (a.set["top.bankAccount"]) brand.bankAccount = normalizeAccountNumber(brand.bankAccount);
      brand.profileUpdatedAt = a.time;
      brand.updatedAt = now();
      addAudit(db, actor, "update", "brand", brand.id, `${brand.name} 빈 정보 ${Object.keys(a.set).length}칸 채움(브랜드 설문)`, before, null);
      filled += 1;
    }
    const qs = brandInfo.brandInfoQuestions(plan);
    const existingQ = new Map((await erp.list("setupQuestions")).map((x) => [x.id, x]));
    const stamp = now();
    for (const qn of qs) {
      if (existingQ.get(qn.id)?.status === "answered") continue;
      await erp.put("setupQuestions", { ...qn, status: "open", createdAt: existingQ.get(qn.id)?.createdAt || stamp, updatedAt: stamp });
    }
    await writeDb(db);
    sendJson(res, 200, { responses: plan.responses, filled, conflicts: plan.conflicts.length, newBrands: plan.newBrands.length, dormant: plan.dormant.length, questions: qs.length });
    return;
  }

  // ---- 출고 알림 API ----
  if (pathname === "/api/ship-notify/settings" && method === "GET") {
    const cfg = await shipNotifySettings();
    sendJson(res, 200, { senderNo: cfg.senderNo || 0, templates: shipNotify.templatesOf(cfg), modes: shipNotify.SHIP_MODES,
      mailUser: cfg.mailUser || "", mailPassSet: Boolean(cfg.mailPass), testPhone: cfg.testPhone || "", testEmail: cfg.testEmail || "",
      mailConfigured: mailer.mailConfigured(), mailFrom: mailer.mailFrom(), smsScope: /mall\.write_notification/.test(cafe24.CAFE24_SCOPE), isOwner: actor.role === "owner" });
    return;
  }
  if (pathname === "/api/ship-notify/settings" && method === "PUT") {
    if (actor.role !== "owner") { sendJson(res, 403, { error: "대표만 바꿀 수 있습니다." }); return; }
    const body = await readBody(req);
    const cfg = await shipNotifySettings();
    const clean = (list, kind) => (Array.isArray(list) ? list : []).slice(0, 10).map((t, i) => kind === "sms"
      ? { id: String(t.id || `sms${i + 1}`), name: String(t.name || `문자 ${i + 1}`).slice(0, 40), text: String(t.text || "").slice(0, 1000) }
      : { id: String(t.id || `mail${i + 1}`), name: String(t.name || `메일 ${i + 1}`).slice(0, 40), subject: String(t.subject || "").slice(0, 200), body: String(t.body || "").slice(0, 5000) })
      .filter((t) => (kind === "sms" ? t.text : t.subject && t.body));
    const next = { ...cfg };
    if ("senderNo" in body) next.senderNo = Number(body.senderNo) || 0;
    if ("mailUser" in body) next.mailUser = String(body.mailUser || "").trim().slice(0, 120);
    // 앱 비밀번호는 바꿀 때만 온다. 암호화해 저장하고 화면에는 다시 보내지 않는다.
    if (body.mailPassword) next.mailPass = clobe.sealSecret(String(body.mailPassword).replace(/\s+/g, ""));
    if (body.clearMailPassword) next.mailPass = "";
    if ("testPhone" in body) next.testPhone = String(body.testPhone || "").replace(/[^\d]/g, "").slice(0, 12);
    if ("testEmail" in body) next.testEmail = String(body.testEmail || "").trim().slice(0, 120);
    if (body.templates) next.templates = { sms: clean(body.templates.sms, "sms"), mail: clean(body.templates.mail, "mail") };
    await erp.put("settings", next);
    addAudit(db, actor, "update", "settings", "shipNotify", "출고 알림 설정 변경", null, { senderNo: next.senderNo });
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }
  // 팀챗 알림 설정(대표만 바꿈). 슬랙 봇 토큰은 암호화해 저장하고 돌려주지 않는다.
  if (pathname === "/api/team-alerts/settings" && method === "GET") {
    const cfg = await teamAlertSettings();
    const events = Object.fromEntries(Object.keys(teamAlerts.EVENTS).map((k) => [k, teamAlerts.eventConfig(cfg, k)]));
    sendJson(res, 200, { enabled: cfg.enabled, events, botTokenSet: Boolean(cfg.botToken), channel: cfg.channel || "#notice", isOwner: actor.role === "owner" });
    return;
  }
  if (pathname === "/api/team-alerts/settings" && method === "PUT") {
    if (actor.role !== "owner") { sendJson(res, 403, { error: "대표만 바꿀 수 있습니다." }); return; }
    const body = await readBody(req);
    const cfg = await teamAlertSettings();
    const next = { id: "teamAlerts", enabled: cfg.enabled, events: cfg.events, botToken: cfg.botToken, channel: cfg.channel || "#notice" };
    if ("channel" in body) next.channel = String(body.channel || "").trim().slice(0, 80) || "#notice";
    if (body.botToken) {
      const t = String(body.botToken).trim();
      if (!teamAlerts.isSlackBotToken(t)) { sendJson(res, 400, { error: "슬랙 봇 토큰이 올바르지 않습니다(xoxb-...)." }); return; }
      next.botToken = clobe.sealSecret(t);
    }
    if (body.clearBotToken === true) delete next.botToken;
    if ("enabled" in body) next.enabled = body.enabled === true;
    if (body.events && typeof body.events === "object") {
      next.events = {};
      for (const [k, v] of Object.entries(body.events)) {
        if (!teamAlerts.EVENTS[k]) continue;
        next.events[k] = { mode: ["auto", "manual", "off"].includes(v?.mode) ? v.mode : teamAlerts.EVENTS[k].mode };
      }
    }
    await erp.put("settings", next);
    addAudit(db, actor, "update", "settings", "teamAlerts", `팀챗 알림 설정 변경 (${next.enabled ? "켬" : "끔"})`, null, { events: next.events });
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }
  // 시험: 저장된 봇 토큰으로 시험 글 하나.
  if (pathname === "/api/team-alerts/test" && method === "POST") {
    if (actor.role !== "owner") { sendJson(res, 403, { error: "대표만 시험할 수 있습니다." }); return; }
    const cfg = await teamAlertSettings();
    try {
      const r = await postTeam(cfg, { title: "시험 알림", text: "pay에서 보낸 시험 알림입니다." }, { event: "test" });
      sendJson(res, 200, { ok: true, ...r });
    } catch (error) { sendJson(res, 400, { error: error.message }); }
    return;
  }
  // 나중에 골라서 팀챗 전송: 입금요청·지급요청.
  if (pathname === "/api/team-alerts/send" && method === "POST") {
    const body = await readBody(req);
    const ids = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
    try {
      let notice;
      if (body.event === "request") {
        if (!can(actor, "requests", "view")) { sendJson(res, 403, { error: "입금요청 권한이 필요합니다." }); return; }
        const list = db.requests.filter((r) => ids.has(r.id) && r.status !== "deleted");
        if (!list.length) { sendJson(res, 400, { error: "보낼 입금요청을 고르세요." }); return; }
        notice = requestBatchNotice(list, "선택 전송", actor.name || "");
        const r = await sendTeamManual("request", notice);
        for (const x of list) x.teamSentAt = now();
        await markNoticesShared(["request_new", "request_batch"], ids, actor.name || "");
        await writeDb(db);
        sendJson(res, 200, { ok: true, count: list.length, ...r });
      } else if (body.event === "payment") {
        if (!can(actor, "payments", "view")) { sendJson(res, 403, { error: "지급요청 권한이 필요합니다." }); return; }
        const list = (await erp.list("payments")).filter((p) => ids.has(p.id));
        if (!list.length) { sendJson(res, 400, { error: "보낼 지급요청을 고르세요." }); return; }
        const r = await sendTeamManual("payment", paymentBatchNotice(list, actor.name || ""));
        for (const p of list) await erp.put("payments", { ...p, teamSentAt: now() });
        await markNoticesShared(["payment_new"], ids, actor.name || "");
        sendJson(res, 200, { ok: true, count: list.length, ...r });
      } else {
        sendJson(res, 400, { error: "알 수 없는 알림 종류입니다." });
      }
    } catch (error) { sendJson(res, 400, { error: error.message }); }
    return;
  }

  // 시험 발송(대표만): 설정이 맞는지 내 번호·내 메일로 확인한다.
  if (pathname === "/api/ship-notify/test" && method === "POST") {
    if (actor.role !== "owner") { sendJson(res, 403, { error: "대표만 시험 발송할 수 있습니다." }); return; }
    const body = await readBody(req);
    const cfg = await shipNotifySettings();
    try {
      if (body.channel === "sms") {
        const to = String(body.to || cfg.testPhone || "").replace(/\D/g, "");
        if (!shipNotify.isMobile(to)) throw new Error("시험 문자를 받을 휴대폰 번호를 넣으세요.");
        if (!cfg.senderNo) throw new Error("발신번호를 먼저 고르고 저장하세요.");
        await withCafe24Token(db, (token) => cafe24.sendSms(token, { shopNo: 1, senderNo: cfg.senderNo, content: "[우프] pay 문자 발송 시험입니다.", recipients: [to], type: "SMS" }));
        await writeDb(db);
        sendJson(res, 200, { ok: true, to });
      } else {
        const to = String(body.to || cfg.testEmail || cfg.mailUser || "").trim();
        await mailer.sendMail({ to, subject: "[우프] pay 메일 발송 시험", text: "WOOOF ERP(pay)에서 보낸 시험 메일입니다. 이 메일이 보이면 메일 설정이 정상입니다." });
        sendJson(res, 200, { ok: true, to });
      }
    } catch (error) {
      sendJson(res, 400, { error: /scope|권한/.test(error.message) ? "카페24 연결에 문자 권한이 없습니다. 주문매칭 › 카페24 연동에서 '다시 연결하기'를 눌러 주세요." : error.message });
    }
    return;
  }
  if (pathname === "/api/ship-notify/senders" && method === "GET") {
    try {
      const senders = await withCafe24Token(db, (token) => cafe24.fetchSmsSenders(token));
      let balance = null;
      try { balance = await withCafe24Token(db, (token) => cafe24.fetchSmsBalance(token)); } catch {}
      sendJson(res, 200, { senders, balance });
    } catch (error) {
      sendJson(res, 502, { error: /scope|권한/.test(error.message) ? "카페24 연결에 문자 권한이 없습니다. 주문매칭 › 카페24 연동에서 '다시 연결하기'를 눌러 주세요." : error.message });
    }
    return;
  }
  if ((pathname === "/api/ship-notify/preview" || pathname === "/api/ship-notify/send") && method === "POST") {
    if (!can(actor, "requests", "edit")) { sendJson(res, 403, { error: "입금요청 수정 권한이 있어야 보낼 수 있습니다." }); return; }
    const body = await readBody(req);
    const ids = new Set(Array.isArray(body.requestIds) ? body.requestIds : []);
    const picked = db.requests.filter((r) => ids.has(r.id) && r.status !== "deleted");
    const channels = ["sms", "mail"].filter((c) => body[c]);
    if (!picked.length || !channels.length) { sendJson(res, 400, { error: "보낼 요청과 방법(문자·메일)을 고르세요." }); return; }
    const items = [];
    for (const r of picked) {
      const brand = db.brands.find((b) => b.id === r.brandId);
      if (brand) for (const channel of channels) items.push({ request: r, brand, channel });
    }
    if (pathname.endsWith("/preview")) {
      const cfg = await shipNotifySettings();
      const tpls = shipNotify.templatesOf(cfg);
      const byBrand = new Map();
      for (const it of items) { const k = it.brand.id; if (!byBrand.has(k)) byBrand.set(k, { brand: it.brand, requests: new Set() }); byBrand.get(k).requests.add(it.request); }
      const out = [...byBrand.values()].map(({ brand, requests }) => {
        const list = [...requests];
        const vars = shipNotify.templateVars(brand, list);
        const row = { brandName: brand.name, count: list.length };
        if (body.sms) {
          const t = tpls.sms.find((x) => x.id === body.sms) || tpls.sms[0];
          const text = shipNotify.fillTemplate(t.text, vars);
          row.sms = { ...shipNotify.resolveShipPhone(brand, db.partners), text, bytes: shipNotify.smsBytes(text) };
        }
        if (body.mail) {
          const t = tpls.mail.find((x) => x.id === body.mail) || tpls.mail[0];
          row.mail = { ...shipNotify.resolveShipEmail(brand, db.partners), subject: shipNotify.fillTemplate(t.subject, vars), body: shipNotify.fillTemplate(t.body, vars) };
        }
        return row;
      });
      sendJson(res, 200, { previews: out, mailConfigured: mailer.mailConfigured() });
      return;
    }
    const results = await sendShipGroups(db, items, { by: actor.name || "", templates: { sms: body.sms, mail: body.mail } });
    await saveShipResults(results, actor.name || "");
    sendJson(res, 200, { results });
    return;
  }

  const brandMatch = pathname.match(/^\/api\/brands\/([^/]+)$/);
  if (brandMatch && method === "PUT") {
    const body = await readBody(req);
    const brand = db.brands.find((item) => item.id === brandMatch[1]);
    if (!brand) {
      sendJson(res, 404, { error: "브랜드를 찾을 수 없습니다." });
      return;
    }
    applyBrandEdit(db, actor, brand, body);
    await writeDb(db);
    sendJson(res, 200, { brand: hydrateBrand(db, brand) });
    return;
  }

  // 잘못 등록한 계약 규칙 버전 삭제. 마지막 한 개는 남긴다 — 규칙이 하나도
  // 없으면 과거 정산의 기준이 사라진다.
  const brandRuleMatch = pathname.match(/^\/api\/brands\/([^/]+)\/rules\/([^/]+)$/);
  if (brandRuleMatch && method === "DELETE") {
    const brand = db.brands.find((item) => item.id === brandRuleMatch[1]);
    if (!brand) {
      sendJson(res, 404, { error: "브랜드를 찾을 수 없습니다." });
      return;
    }
    const history = Array.isArray(brand.ruleHistory) ? brand.ruleHistory : [];
    if (history.length <= 1) {
      sendJson(res, 400, { error: "규칙 버전은 최소 1개가 있어야 합니다." });
      return;
    }
    const index = history.findIndex((item) => item.id === brandRuleMatch[2]);
    if (index === -1) {
      sendJson(res, 404, { error: "규칙 버전을 찾을 수 없습니다." });
      return;
    }
    const before = { ...brand };
    const [removed] = history.splice(index, 1);
    syncBrandCurrentRules(brand);
    brand.updatedAt = now();
    addAudit(db, actor, "delete", "brand_rule", brand.id, `${brand.name} 계약규칙 ${removed.validFrom} 삭제`, removed, null);
    await writeDb(db);
    sendJson(res, 200, { brand: hydrateBrand(db, brand) });
    return;
  }

  if (brandMatch && method === "DELETE") {
    const index = db.brands.findIndex((item) => item.id === brandMatch[1]);
    if (index === -1) {
      sendJson(res, 404, { error: "브랜드를 찾을 수 없습니다." });
      return;
    }
    // 입금요청이 있는 공급사를 지우면 지난 입금요청·정산의 공급사가 비어 버린다 — 거래중지(비활성)로 돌리게 한다.
    const used = db.requests.filter((item) => item.brandId === db.brands[index].id && item.status !== "deleted").length;
    if (used) {
      sendJson(res, 409, { error: `입금요청 ${used}건이 연결돼 있어 지울 수 없습니다. 수정 화면에서 '거래중지(비활성)'로 돌리세요.` });
      return;
    }
    const [before] = db.brands.splice(index, 1);
    const isLockedReq = await lockedRequestFilter();
    for (const request of db.requests.filter((item) => item.brandId === before.id && !isLockedReq(item))) {
      request.brandId = "";
      request.updatedAt = now();
    }
    addAudit(db, actor, "delete", "brand", before.id, `${before.name} 브랜드 삭제`, before, null);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/requests" && method === "GET") {
    sendJson(res, 200, { requests: db.requests.filter((item) => item.status !== "deleted") });
    return;
  }

  // 삭제된 입금요청 되돌리기(이카운트 '삭제 취소'). 삭제는 상태만 'deleted' 로 바꾸므로 지운 그대로 남아 있다.
  if (pathname === "/api/requests/deleted" && method === "GET") {
    if (!requirePermission(actor, res, "requests", "view")) return;
    const list = db.requests.filter((r) => r.status === "deleted").sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))).slice(0, 300);
    sendJson(res, 200, { requests: list });
    return;
  }
  const restoreMatch = pathname.match(/^\/api\/requests\/([^/]+)\/restore$/);
  if (restoreMatch && method === "POST") {
    if (!requirePermission(actor, res, "requests", "delete")) return;
    const request = db.requests.find((r) => r.id === decodeURIComponent(restoreMatch[1]) && r.status === "deleted");
    if (!request) { sendJson(res, 404, { error: "삭제된 입금요청을 찾을 수 없습니다." }); return; }
    if (!(await guardOpenMonth(res, monthly.requestMonth(request)))) return;
    const before = { ...request };
    request.status = request.statusBeforeDelete && request.statusBeforeDelete !== "deleted" ? request.statusBeforeDelete : (request.paidAt ? "paid" : "pending");
    delete request.statusBeforeDelete;
    request.updatedAt = now();
    addAudit(db, actor, "update", "request", request.id, `${request.orderNo} 입금요청 되돌리기(삭제 취소)`, before, request);
    await writeDb(db);
    sendJson(res, 200, { request });
    if (request.brandId) syncArchiveInBackground(db, actor, [request.brandId], "request_restored");
    return;
  }

  if (pathname === "/api/requests" && method === "POST") {
    const body = await readBody(req);
    if (!(await guardOpenMonth(res, monthly.requestMonth({ orderNo: normalizeOrderNo(body.orderNo), createdAt: now() })))) return;
    const brand = db.brands.find((item) => item.id === body.brandId);
    // 카페24 주문번호면 주문일 기준 규칙(자동 초안·월 정산서와 같게), 아니면 입금예정일 기준.
    const ruleDate = requestRuleDate(body.orderNo, body.expectedDepositDate);
    const ruleBrand = brand ? effectiveBrand(brand, ruleDate || kstToday()) : brand;
    const promotionContext = brand ? buildPromotionContext(db, ruleBrand, sanitizeLineItems(body.lineItems), ruleDate, body.promotionRuleId) : null;
    const calc = calculateSettlement({ ...body, _promotionContext: promotionContext }, ruleBrand);
    const request = {
      id: id("req"),
      brandId: body.brandId || "",
      brandName: body.brandName || brand?.name || "",
      orderNo: normalizeOrderNo(body.orderNo),
      customerName: body.customerName || "",
      depositAmount: calc.depositAmount,
      depositAmountManual: calc.depositAmountManual,
      calcDepositAmount: calc.calcDepositAmount,
      productSalesAmount: calc.productSalesAmount,
      baseShippingFee: calc.baseShippingFee,
      extraShippingFee: calc.extraShippingFee,
      extraShippingNote: calc.extraShippingNote,
      shippingFee: calc.shippingFee,
      promotionRuleId: calc.promotionRuleId,
      promotionRuleName: calc.promotionRuleName,
      appliedPromotionRules: calc.appliedPromotionRules,
      commissionRate: calc.commissionRate,
      commissionAmount: calc.commissionAmount,
      supplyAmount: calc.supplyAmount,
      receivableDeduction: calc.receivableDeduction,
      settlementType: calc.settlementType,
      lineItems: calc.lineItems,
      expectedDepositDate: body.expectedDepositDate || "",
      cutoffNote: body.cutoffNote || brand?.cutoffNote || "",
      sourceSheet: body.sourceSheet || brand?.rawSheetName || brand?.name || "",
      sourceRow: Number(body.sourceRow || 0),
      requiredMemo: body.requiredMemo || brand?.requiredMemo || "",
      // 은행 이체등록 양식에 들어갈 표시 내용. 출금통장표시는 브랜드 기본값,
      // 입금통장표시는 비워 두는 것이 기본이다. 둘 다 건별로 고칠 수 있다.
      withdrawMemo: "withdrawMemo" in body ? String(body.withdrawMemo || "").trim() : brandWithdrawMemo(brand),
      depositMemo: String(body.depositMemo || "").trim(),
      businessName: body.businessName || brand?.businessName || "",
      businessNumber: body.businessNumber || brand?.businessNumber || "",
      depositorName: body.depositorName || brand?.depositorName || "",
      status: body.status || (calc.settlementType === "consignment" ? "consignment_unpaid" : "pending"),
      paidAmount: body.paidAmount || "",
      paidAt: body.paidAt || "",
      notes: String(body.notes || "").trim(),
      quantity: Math.max(0, Number(body.quantity || 0)),
      priorPaidAmount: Math.max(0, number(body.priorPaidAmount)),
      priorPaidNote: String(body.priorPaidNote || "").trim(),
      cancelledAmount: Math.max(0, number(body.cancelledAmount)),
      cancelledReason: String(body.cancelledReason || "").trim(),
      cancelledNote: String(body.cancelledNote || "").trim(),
      overpaidAmount: Math.max(0, number(body.overpaidAmount)),
      overpaidReason: String(body.overpaidReason || "").trim(),
      overpaidNote: String(body.overpaidNote || "").trim(),
      creditUsedAmount: Math.max(0, number(body.creditUsedAmount)),
      creditUsedNote: String(body.creditUsedNote || "").trim(),
      createdAt: now(),
      updatedAt: now()
    };
    if (!request.orderNo || !request.customerName) {
      sendJson(res, 400, { error: "주문번호와 주문자명은 필수입니다." });
      return;
    }
    // Idempotency guard: drop accidental double-submits of the same request.
    const duplicate = db.requests.find(
      (existing) =>
        existing.orderNo === request.orderNo &&
        existing.brandId === request.brandId &&
        existing.customerName === request.customerName &&
        Date.now() - new Date(existing.createdAt).getTime() < 60000
    );
    if (duplicate) {
      sendJson(res, 200, { request: duplicate, deduped: true });
      return;
    }
    db.requests.unshift(request);
    addAudit(db, actor, "create", "request", request.id, `${request.orderNo} 입금요청 생성`, null, request);
    await writeDb(db);
    sendJson(res, 201, { request });
    pushNotice("request_new", { ...request, by: actor.name || "" }, { type: "request", id: request.id }, { teamSend: body.teamSend === true });
    syncArchiveInBackground(db, actor, request.brandId, "request_created");
    return;
  }

  if (pathname === "/api/requests/mark-paid" && method === "POST") {
    const body = await readBody(req);
    const ids = Array.isArray(body.requestIds) ? body.requestIds : [];
    if (!ids.length) {
      sendJson(res, 400, { error: "입금완료 처리할 요청을 선택하세요." });
      return;
    }
    const paidAt = String(body.paidAt || "").trim() || now();
    const batchId = ids.length > 1 ? id("paybatch") : "";
    const touchedBrands = new Set();
    const updated = [];
    const skipped = [];
    const isLockedReq = await lockedRequestFilter();
    const lockedIds = [];
    for (const request of db.requests.filter((item) => ids.includes(item.id) && item.status !== "deleted")) {
      if (isLockedReq(request)) { lockedIds.push(request.id); continue; }
      if (request.status === "paid" && request.paidAt) {
        skipped.push(request);
        continue;
      }
      const before = { ...request };
      request.status = "paid";
      request.paidAt = paidAt;
      request.paidAmount = number(body.paidAmount, number(request.depositAmount));
      request.updatedAt = now();
      addPaymentLog(db, actor, request, { paidAt: request.paidAt, paidAmount: request.paidAmount, mode: ids.length > 1 ? "bulk" : "single", batchId });
      addAudit(db, actor, "update", "request_payment", request.id, `${request.orderNo} 입금완료 처리`, before, request);
      if (request.brandId) touchedBrands.add(request.brandId);
      updated.push(request);
    }
    if (!updated.length && !skipped.length) {
      if (lockedIds.length) { sendJson(res, 423, { error: lockedSkipMessage(lockedIds.length), locked: true }); return; }
      sendJson(res, 404, { error: "처리할 입금요청을 찾지 못했습니다." });
      return;
    }
    if (updated.length) await writeDb(db);
    sendJson(res, 200, { updatedRequests: updated, skippedRequestIds: skipped.map((item) => item.id), batchId, lockedRequestIds: lockedIds, ...(lockedIds.length ? { warning: lockedSkipMessage(lockedIds.length) } : {}) });
    if (updated.length) pushNotice("request_paid", { items: updated, by: actor.name || "" }, { type: "request", id: updated[0].id });
    if (updated.length) syncArchiveInBackground(db, actor, [...touchedBrands], "request_paid");
    return;
  }

  if (pathname === "/api/requests/bulk-delete" && method === "POST") {
    const body = await readBody(req);
    const ids = Array.isArray(body.requestIds) ? body.requestIds : [];
    if (!ids.length) {
      sendJson(res, 400, { error: "삭제할 입금요청을 선택하세요." });
      return;
    }
    const touchedBrands = new Set();
    const updated = [];
    const isLockedReq = await lockedRequestFilter();
    const lockedIds = [];
    for (const request of db.requests.filter((item) => ids.includes(item.id) && item.status !== "deleted")) {
      if (isLockedReq(request)) { lockedIds.push(request.id); continue; }
      const before = { ...request };
      request.statusBeforeDelete = request.status;
      request.status = "deleted";
      request.updatedAt = now();
      addAudit(db, actor, "delete", "request", request.id, `${request.orderNo} 입금요청 삭제`, before, request);
      if (request.brandId) touchedBrands.add(request.brandId);
      updated.push(request);
    }
    if (!updated.length) {
      if (lockedIds.length) { sendJson(res, 423, { error: lockedSkipMessage(lockedIds.length), locked: true }); return; }
      sendJson(res, 404, { error: "삭제할 입금요청을 찾지 못했습니다." });
      return;
    }
    await writeDb(db);
    sendJson(res, 200, { deletedRequests: updated, lockedRequestIds: lockedIds, ...(lockedIds.length ? { warning: lockedSkipMessage(lockedIds.length) } : {}) });
    syncArchiveInBackground(db, actor, [...touchedBrands], "request_deleted");
    return;
  }

  // Fast status change (single or bulk) — no settlement recalculation, so it is
  // far quicker than the full PUT edit path. Archive sync runs in background.
  if (pathname === "/api/requests/set-status" && method === "POST") {
    const body = await readBody(req);
    const ids = Array.isArray(body.requestIds) ? body.requestIds : [];
    const status = String(body.status || "").trim();
    // 입금완료로 바꾸거나 입금완료를 되돌리는 것은 입금완료 권한이 있어야 한다.
    const touchesPaid = status === "paid" || db.requests.some((r) => ids.includes(r.id) && r.status === "paid");
    if (!requirePermission(actor, res, "requests", touchesPaid ? "pay" : "edit")) return;
    const allowed = new Set(["pending", "await_deposit", "paid", "hold", "error", "consignment_unpaid"]);
    if (!ids.length) { sendJson(res, 400, { error: "상태를 변경할 요청을 선택하세요." }); return; }
    if (!allowed.has(status)) { sendJson(res, 400, { error: "허용되지 않은 상태입니다." }); return; }
    const paidAt = String(body.paidAt || "").trim() || now();
    const batchId = ids.length > 1 ? id("statusbatch") : "";
    const touchedBrands = new Set();
    const updated = [];
    const isLockedReq = await lockedRequestFilter();
    const lockedIds = [];
    for (const request of db.requests.filter((item) => ids.includes(item.id) && item.status !== "deleted")) {
      if (request.status === status) continue;
      if (isLockedReq(request)) { lockedIds.push(request.id); continue; }
      const before = { ...request };
      if (status === "paid") {
        request.status = "paid";
        request.paidAt = request.paidAt || paidAt;
        request.paidAmount = number(request.paidAmount, number(request.depositAmount));
        addPaymentLog(db, actor, request, { paidAt: request.paidAt, paidAmount: request.paidAmount, mode: ids.length > 1 ? "bulk" : "single", batchId });
      } else {
        request.status = status;
      }
      request.updatedAt = now();
      addAudit(db, actor, "update", "request_status", request.id, `${request.orderNo} 상태 변경 → ${status}`, before, request);
      if (request.brandId) touchedBrands.add(request.brandId);
      updated.push(request);
    }
    if (!updated.length) {
      if (lockedIds.length) { sendJson(res, 423, { error: lockedSkipMessage(lockedIds.length), locked: true }); return; }
      sendJson(res, 200, { updatedRequests: [] });
      return;
    }
    await writeDb(db);
    sendJson(res, 200, { updatedRequests: updated, lockedRequestIds: lockedIds, ...(lockedIds.length ? { warning: lockedSkipMessage(lockedIds.length) } : {}) });
    if (status === "paid") pushNotice("request_paid", { items: updated, by: actor.name || "" }, { type: "request", id: updated[0].id });
    syncArchiveInBackground(db, actor, [...touchedBrands], "status_changed");
    return;
  }

  const requestMatch = pathname.match(/^\/api\/requests\/([^/]+)$/);
  if (requestMatch && method === "PUT") {
    const body = await readBody(req);
    const request = db.requests.find((item) => item.id === requestMatch[1]);
    if (!request) {
      sendJson(res, 404, { error: "입금요청을 찾을 수 없습니다." });
      return;
    }
    if (!(await guardOpenMonth(res, monthly.requestMonth(request)))) return;
    // 주문번호를 바꿔 마감한 달로 옮기는 것도 막는다.
    if ("orderNo" in body && !(await guardOpenMonth(res, monthly.requestMonth({ orderNo: normalizeOrderNo(body.orderNo), createdAt: request.createdAt })))) return;
    // 상태는 정해진 값만. 삭제는 DELETE 로(삭제 권한), 입금완료로/에서 바꾸거나 입금액을 고치는 것은 입금완료 권한.
    if ("status" in body) {
      const allowedStatus = new Set(["pending", "await_deposit", "paid", "hold", "error", "consignment_unpaid"]);
      if (!allowedStatus.has(String(body.status))) { sendJson(res, 400, { error: "허용되지 않은 상태입니다." }); return; }
    }
    const paidFlip = "status" in body && (body.status === "paid") !== (request.status === "paid");
    const paidAmountChange = "paidAmount" in body && request.status === "paid" && number(body.paidAmount) !== number(request.paidAmount);
    if ((paidFlip || paidAmountChange) && !requirePermission(actor, res, "requests", "pay")) return;
    const before = { ...request };
    for (const key of [
      "brandId",
      "brandName",
      "orderNo",
      "customerName",
      "productSalesAmount",
      "baseShippingFee",
      "extraShippingFee",
      "extraShippingNote",
      "shippingFee",
      "promotionRuleId",
      "promotionRuleName",
      "appliedPromotionRules",
      "commissionRate",
      "commissionAmount",
      "supplyAmount",
      "depositAmount",
      "receivableDeduction",
      "settlementType",
      "expectedDepositDate",
      "cutoffNote",
      "sourceSheet",
      "sourceRow",
      "requiredMemo",
      "withdrawMemo",
      "depositMemo",
      "businessName",
      "businessNumber",
      "depositorName",
      "status",
      "paidAmount",
      "paidAt",
      "notes",
      "quantity",
      "cancelledAmount",
      "cancelledReason",
      "cancelledNote",
      "overpaidAmount",
      "overpaidReason",
      "overpaidNote",
      "creditUsedAmount",
      "creditUsedNote",
      "priorPaidAmount",
      "priorPaidNote"
    ]) {
      if (key in body) {
        if (key === "sourceRow") {
          request[key] = Number(body[key] || 0);
        } else if (key === "quantity") {
          request[key] = Math.max(0, Number(body[key] || 0));
        } else if (key === "overpaidAmount" || key === "creditUsedAmount" || key === "cancelledAmount" || key === "priorPaidAmount") {
          request[key] = Math.max(0, number(body[key]));
        } else if (key === "orderNo") {
          request[key] = normalizeOrderNo(body[key]);
        } else {
          request[key] = body[key];
        }
      }
    }
    for (const key of ["withdrawMemo", "depositMemo"]) {
      if (key in body) request[key] = String(body[key] ?? "").trim().slice(0, 50);
    }
    const brand = db.brands.find((item) => item.id === request.brandId);
    const ruleDate = requestRuleDate(body.orderNo || request.orderNo, body.expectedDepositDate || request.expectedDepositDate);
    const ruleBrand = brand ? effectiveBrand(brand, ruleDate || kstToday()) : brand;
    const promotionContext = brand ? buildPromotionContext(
      db, ruleBrand,
      sanitizeLineItems(body.lineItems || request.lineItems),
      ruleDate,
      "promotionRuleId" in body ? body.promotionRuleId : request.promotionRuleId
    ) : null;
    const calc = calculateSettlement({ ...request, ...body, _promotionContext: promotionContext }, ruleBrand);
    Object.assign(request, calc);
    if (request.settlementType === "consignment" && request.status === "pending") {
      request.status = "consignment_unpaid";
    }
    request.updatedAt = now();
    addAudit(db, actor, "update", "request", request.id, `${request.orderNo} 입금요청 수정`, before, request);
    const brandIds = new Set([before.brandId, request.brandId].filter(Boolean));
    await writeDb(db);
    sendJson(res, 200, { request });
    syncArchiveInBackground(db, actor, [...brandIds], "request_updated");
    return;
  }

  if (requestMatch && method === "DELETE") {
    const request = db.requests.find((item) => item.id === requestMatch[1]);
    if (!request) {
      sendJson(res, 404, { error: "입금요청을 찾을 수 없습니다." });
      return;
    }
    if (!(await guardOpenMonth(res, monthly.requestMonth(request)))) return;
    const before = { ...request };
    request.statusBeforeDelete = request.status;
    request.status = "deleted";
    request.updatedAt = now();
    addAudit(db, actor, "delete", "request", request.id, `${request.orderNo} 입금요청 삭제`, before, request);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    syncArchiveInBackground(db, actor, before.brandId, "request_deleted");
    return;
  }

  // 등록된 메뉴와 액션. 새 메뉴는 MENU_REGISTRY 에 넣기만 하면 권한 화면에
  // 자동으로 나타난다.
  // 좌측 메뉴 즐겨찾기(★) — 관리자마다 따로. 값은 'tab' 또는 'tab:하위화면'.
  if (pathname === "/api/me/nav-favorites" && method === "PUT") {
    const body = await readBody(req);
    const list = Array.isArray(body.favorites) ? body.favorites : [];
    const clean = [...new Set(list.map(String).filter((x) => /^[a-zA-Z]+(:[a-zA-Z0-9_-]+)?$/.test(x)))].slice(0, 30);
    const me = db.admins.find((a) => a.id === actor.id);
    if (!me) { sendJson(res, 404, { error: "계정을 찾을 수 없습니다." }); return; }
    me.navFavorites = clean;
    await writeDb(db);
    sendJson(res, 200, { favorites: clean });
    return;
  }
  if (pathname === "/api/menus" && method === "GET") {
    sendJson(res, 200, { menus: MENU_REGISTRY, actionLabels: ACTION_LABELS });
    return;
  }

  if (pathname === "/api/admins" && method === "GET") {
    sendJson(res, 200, { admins: db.admins.map(publicAdmin) });
    return;
  }

  if (pathname === "/api/admins" && method === "POST") {
    if (!requirePermission(actor, res, "admins", "create")) return;
    const body = await readBody(req);
    const email = String(body.email || "").trim().toLowerCase();
    if (!email || !body.password) {
      sendJson(res, 400, { error: "이메일과 비밀번호는 필수입니다." });
      return;
    }
    if (db.admins.some((item) => item.email.toLowerCase() === email)) {
      sendJson(res, 409, { error: "이미 존재하는 이메일입니다." });
      return;
    }
    const admin = {
      id: id("admin"),
      name: body.name || email,
      email,
      role: body.role || "operator",
      isActive: body.isActive !== false,
      permissions: sanitizePermissions(body.permissions || defaultPermissions(body.role || "operator")),
      passwordHash: hashPassword(body.password),
      createdAt: now(),
      updatedAt: now()
    };
    db.admins.push(admin);
    addAudit(db, actor, "create", "admin", admin.id, `${admin.email} 관리자 생성`, null, publicAdmin(admin));
    await writeDb(db);
    sendJson(res, 201, { admin: publicAdmin(admin) });
    return;
  }

  const adminMatch = pathname.match(/^\/api\/admins\/([^/]+)$/);
  if (adminMatch && method === "PUT") {
    if (!requirePermission(actor, res, "admins", "edit")) return;
    const body = await readBody(req);
    const admin = db.admins.find((item) => item.id === adminMatch[1]);
    if (!admin) {
      sendJson(res, 404, { error: "관리자를 찾을 수 없습니다." });
      return;
    }
    const before = publicAdmin(admin);
    // owner 는 자기 계정의 권한이나 등급을 스스로 낮출 수 없다. 마지막 owner 가
    // 실수로 자신을 강등하면 아무도 권한을 되돌릴 수 없게 된다.
    const demotingSelf = admin.id === actor.id && admin.role === "owner"
      && "role" in body && body.role !== "owner";
    if (demotingSelf) {
      sendJson(res, 400, { error: "본인의 오너 권한은 해제할 수 없습니다. 다른 오너 계정으로 변경하세요." });
      return;
    }
    const losingOwner = ("role" in body && body.role !== "owner") || body.isActive === false;
    if (admin.role === "owner" && losingOwner && isLastActiveOwner(db, admin.id)) {
      sendJson(res, 400, { error: "마지막 오너 계정입니다. 다른 오너를 먼저 지정하세요." });
      return;
    }
    for (const key of ["name", "role", "isActive"]) {
      if (key in body) admin[key] = body[key];
    }
    if ("permissions" in body) {
      admin.permissions = sanitizePermissions(body.permissions);
    } else if ("role" in body && !admin.permissions) {
      admin.permissions = sanitizePermissions(defaultPermissions(admin.role));
    }
    if (body.password) admin.passwordHash = hashPassword(body.password);
    admin.updatedAt = now();
    addAudit(db, actor, "update", "admin", admin.id, `${admin.email} 관리자 수정`, before, publicAdmin(admin));
    await writeDb(db);
    sendJson(res, 200, { admin: publicAdmin(admin) });
    return;
  }

  if (adminMatch && method === "DELETE") {
    if (!requirePermission(actor, res, "admins", "delete")) return;
    const index = db.admins.findIndex((item) => item.id === adminMatch[1]);
    if (index === -1) {
      sendJson(res, 404, { error: "관리자를 찾을 수 없습니다." });
      return;
    }
    if (db.admins[index].id === actor.id) {
      sendJson(res, 400, { error: "본인 계정은 삭제할 수 없습니다." });
      return;
    }
    if (isLastActiveOwner(db, db.admins[index].id)) {
      sendJson(res, 400, { error: "마지막 오너 계정은 삭제할 수 없습니다." });
      return;
    }
    const [before] = db.admins.splice(index, 1);
    addAudit(db, actor, "delete", "admin", before.id, `${before.email} 관리자 삭제`, publicAdmin(before), null);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  // 감사로그는 전체가 2MB가 넘는다. 화면을 열 때마다 통째로 보내면 다른 응답까지
  // 같이 느려지므로 기본은 최근 것만 준다.
  if (pathname === "/api/audits" && method === "GET") {
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") || 200)));
    const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
    sendJson(res, 200, {
      auditLogs: db.auditLogs.slice(offset, offset + limit),
      total: db.auditLogs.length,
      offset,
      limit
    });
    return;
  }

  const paymentLogMatch = pathname.match(/^\/api\/export\/payment-log\.(csv|xls)$/);
  if (paymentLogMatch && method === "GET") {
    const rows = paymentLogRows(db);
    const ext = paymentLogMatch[1];
    const title = "입금완료_로그";
    if (ext === "csv") {
      sendText(res, 200, toCsvWithColumns(rows, paymentLogColumns), "text/csv; charset=utf-8", {
        "content-disposition": contentDisposition(`${title}.csv`)
      });
    } else {
      sendText(res, 200, toExcelHtmlWithColumns(rows, paymentLogColumns, title), "application/vnd.ms-excel; charset=utf-8", {
        "content-disposition": contentDisposition(`${title}.xls`)
      });
    }
    return;
  }

  const csvMatch = pathname.match(/^\/api\/export\/(?:(brand)\/([^/.]+)\.)?(csv|xls)$/);
  if (csvMatch && method === "GET") {
    const brandId = csvMatch[1] ? csvMatch[2] : "";
    const brand = brandId ? db.brands.find((item) => item.id === brandId) : null;
    const rows = requestRows(db, brandId);
    const ext = csvMatch[3];
    const title = brand ? `${brand.name}_입금요청` : "전체_입금요청";
    if (ext === "csv") {
      sendText(res, 200, toCsv(rows), "text/csv; charset=utf-8", {
        "content-disposition": contentDisposition(`${title}.csv`)
      });
    } else {
      sendText(res, 200, toExcelHtml(rows, title), "application/vnd.ms-excel; charset=utf-8", {
        "content-disposition": contentDisposition(`${title}.xls`)
      });
    }
    return;
  }

  if (pathname === "/api/archives/google-sync" && method === "POST") {
    const body = await readBody(req);
    const { archive, payload } = await syncArchive(db, actor, body.brandId || "", "manual");
    await writeDb(db);
    sendJson(res, 200, { archive, payload });
    return;
  }

  if (pathname === "/api/archives" && method === "GET") {
    sendJson(res, 200, { archiveHistory: db.archiveHistory });
    return;
  }

  if (pathname === "/api/payment-logs" && method === "GET") {
    sendJson(res, 200, { paymentLogs: db.paymentLogs });
    return;
  }

  // 정산 대상 사전 스캔 — 브랜드를 하나씩 돌려 보지 않고 목록에서 유무를 본다.
  if (pathname === "/api/settlement/scan" && method === "POST") {
    const body = await readBody(req);
    if (!body.year || !body.month) { sendJson(res, 400, { error: "정산 연/월을 선택하세요." }); return; }
    const pad = (n) => String(n).padStart(2, "0");
    const startDate = `${body.year}-${pad(body.month)}-01`;
    const endDate = new Date(Date.UTC(Number(body.year), Number(body.month), 0)).toISOString().slice(0, 10);
    const byDateType = new Map();
    let source = "upload";
    const ranges = [];
    try {
      if (body.useCafe24) {
        if (!can(actor, "pipeline", "view")) { sendJson(res, 403, { error: "카페24 주문 조회 권한이 없습니다." }); return; }
        // 기준일이 갈리는 브랜드가 섞여 있으면 조회도 두 번 해야 한다. 실제로
        // 쓰이는 기준일만 받아 필요 없는 호출은 하지 않는다.
        const needed = new Set(
          (db.brands || [])
            .filter((b) => b.isActive !== false && b.type !== "reference" && String(b.cafe24Supplier || "").trim())
            .map((b) => (brandSettlementDateBasis(b) === "delivered" ? "shipend_date" : "order_date"))
        );
        for (const dateType of needed) {
          const orders = await withCafe24Token(db, (token) =>
            cafe24.fetchOrders(token, { startDate, endDate, dateType, shopNos: cafe24ShopNos(db) }));
          byDateType.set(dateType, cafe24OrdersToRows(orders));
          ranges.push({ startDate, endDate, dateType, orderCount: orders.length });
        }
        db.cafe24.lastSyncAt = now();
        await writeDb(db);
        source = "cafe24";
      } else {
        const rows = body.cafe24Csv ? parseCafe24Csv(body.cafe24Csv) : [];
        if (!rows.length) { sendJson(res, 400, { error: "카페24 주문내역(CSV)을 업로드하세요." }); return; }
        // 업로드 파일은 한 달 전체가 들어 있으므로 두 기준일이 같은 원본을 본다.
        byDateType.set("order_date", rows);
        byDateType.set("shipend_date", rows);
      }
    } catch (error) {
      sendJson(res, error.status || (error.needsReauth ? 401 : 400), { error: settlementSourceError(body, error) });
      return;
    }
    const rowsForBasis = (basis) => byDateType.get(basis === "delivered" ? "shipend_date" : "order_date") || [];
    sendJson(res, 200, {
      year: Number(body.year),
      month: Number(body.month),
      source,
      ranges,
      targets: scanSettlementTargets(db, body.year, body.month, rowsForBasis)
    });
    return;
  }

  if (pathname === "/api/settlement/run" && method === "POST") {
    const body = await readBody(req);
    const brand = db.brands.find((item) => item.id === body.brandId);
    if (!brand) { sendJson(res, 400, { error: "브랜드를 선택하세요." }); return; }
    if (!body.year || !body.month) { sendJson(res, 400, { error: "정산 연/월을 선택하세요." }); return; }
    let orders = { rows: [], source: "upload", range: null };
    let bank = { rows: [], source: "none", range: null };
    try {
      orders = await settlementOrderRows(db, body, actor, brand);
      bank = await settlementBankRows(db, body, actor);
      if (orders.source === "cafe24" || bank.source === "clobe") await writeDb(db);
    } catch (error) {
      sendJson(res, error.status || (error.needsReauth ? 401 : 400), { error: settlementSourceError(body, error) });
      return;
    }
    if (!orders.rows.length) {
      sendJson(res, 400, {
        error: body.useCafe24
          ? "카페24에서 해당 기간 주문을 찾지 못했습니다. 기간과 기준일 설정을 확인하세요."
          : "카페24 주문내역(CSV)을 업로드하세요."
      });
      return;
    }
    const result = computeSettlementResult(db, brand, body.year, body.month, orders.rows, bank.rows);
    sendJson(res, 200, {
      brand: { id: brand.id, name: brand.name, settlementType: brand.settlementType, cafe24Supplier: brand.cafe24Supplier || "" },
      ...result,
      orderSource: { source: orders.source, rowCount: orders.rows.length, orderCount: orders.orderCount || 0, range: orders.range },
      bankSource: { source: bank.source, rowCount: bank.rows.length, range: bank.range },
      lines: result.needsMapping ? [] : result.lines
    });
    return;
  }

  if (pathname === "/api/settlement/export" && method === "POST") {
    const body = await readBody(req);
    const brand = db.brands.find((item) => item.id === body.brandId);
    if (!brand) { sendJson(res, 400, { error: "브랜드를 선택하세요." }); return; }
    let orders = { rows: [], source: "upload", range: null };
    let bank = { rows: [], source: "none", range: null };
    try {
      orders = await settlementOrderRows(db, body, actor, brand);
      bank = await settlementBankRows(db, body, actor);
      if (orders.source === "cafe24" || bank.source === "clobe") await writeDb(db);
    } catch (error) {
      sendJson(res, error.status || (error.needsReauth ? 401 : 400), { error: settlementSourceError(body, error) });
      return;
    }
    const result = computeSettlementResult(db, brand, body.year, body.month, orders.rows, bank.rows);
    if (result.needsMapping) { sendJson(res, 409, { error: "먼저 카페24 공급사 매핑을 저장하세요." }); return; }
    if (result.errors.length && !body.force) {
      sendJson(res, 409, { error: "정산 오류가 있어 출력할 수 없습니다.", errors: result.errors });
      return;
    }
    const spec = settlementSpecFromResult(brand, body.year, body.month, result);
    try {
      const buffer = await generateSettlementXlsx(spec);
      const ym = `${body.year}${String(body.month).padStart(2, "0")}`;
      sendBuffer(res, 200, buffer,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        { "content-disposition": contentDisposition(`(우프) ${spec.supplierName}_${ym}.xlsx`) });
    } catch (error) {
      sendJson(res, 500, { error: `정산서 생성 실패: ${error.message}` });
    }
    return;
  }

  // --- 공급사 자동 주문 -------------------------------------------------------
  if (pathname === "/api/supplier-orders/place" && method === "POST") {
    if (!requirePermission(actor, res, "pipeline", "apply")) return;
    const body = await readBody(req);
    const brand = db.brands.find((b) => b.id === String(body.brandId || ""));
    const orderNo = normalizeOrderNo(body.orderNo);
    if (!brand || !orderNo) { sendJson(res, 400, { error: "브랜드와 주문번호가 필요합니다." }); return; }
    const src = await autoOrderSourceFor(brand);
    if (!src) { sendJson(res, 400, { error: "이 브랜드는 자동 주문을 쓰지 않습니다." }); return; }
    if (!src.login?.passSealed) { sendJson(res, 400, { error: `${src.name} 사이트 계정이 없습니다. 상품동기화 › ${src.name} › 설정에서 넣어 주세요.` }); return; }
    const recId = supplierOrderId(brand.id, orderNo);
    const prev = await erp.get("supplierOrders", recId);
    const dryRun = body.dryRun === true;
    if (!dryRun && prev?.status === "placed") { sendJson(res, 409, { error: `이미 ${src.name}에 주문했습니다(주문번호 ${prev.supplierOrderNo}). 다시 넣으면 중복 주문이 됩니다.` }); return; }
    if (supplierOrderBusy) { sendJson(res, 409, { error: "다른 공급사 주문을 넣는 중입니다. 잠시 뒤 다시 하세요." }); return; }
    let plan;
    try { plan = await planSupplierOrder(db, brand, src, orderNo); } catch (error) { sendJson(res, 400, { error: error.message }); return; }
    const expectedTotal = Math.round(number(body.expectedTotal));
    const jobId = id("sojob");
    const job = { id: jobId, status: "running", message: "시작", startedAt: now(), result: null };
    supplierOrderJobs.set(jobId, job);
    supplierOrderBusy = true;
    const by = actor.name || actor.email || "";
    (async () => {
      const shotDir = path.join(os.tmpdir(), `supplier-order-${jobId}`);
      try {
        await mkdir(shotDir, { recursive: true });
        const result = await supplierOrder.placeImwebOrder({
          baseUrl: src.baseUrl, uid: src.login.uid, passwd: clobe.openSecret(src.login.passSealed),
          items: plan.items, receiver: plan.receiver, expectedTotal: body.allowAmountDiff ? 0 : expectedTotal, dryRun,
          screenshotDir: shotDir, log: (m) => { job.message = m; }
        });
        const rec = {
          id: recId, brandId: brand.id, brandName: brand.name, sourceId: src.id, sourceName: src.name, orderNo,
          status: result.ok ? (dryRun ? "dry" : "placed") : "failed", dryRun,
          supplierOrderNo: result.supplierOrderNo || "", total: result.total || 0, shippingFee: result.shippingFee || 0,
          expectedTotal, amountMatch: Boolean(expectedTotal) && result.total === expectedTotal,
          receiver: plan.receiver, receiverSeen: result.receiverSeen || null, items: plan.items,
          bankInfo: result.bankInfo || "", error: result.error || "", stopped: result.stopped || "",
          depositDue: result.ok && !dryRun ? new Date(Date.now() + 72 * 3600 * 1000).toISOString() : "",
          at: now(), by, history: [...(prev?.history || []), ...(prev ? [{ status: prev.status, at: prev.at, error: prev.error || "" }] : [])].slice(-10)
        };
        // 연습·실패 기록이 진짜 주문 기록을 덮지 않게
        if (!(prev?.status === "placed" && rec.status !== "placed")) await erp.put("supplierOrders", rec);
        job.result = rec;
        if (result.ok) await rm(shotDir, { recursive: true, force: true }).catch(() => {});
        else { job.screenshots = (result.screenshots || []).map((f) => path.basename(f)); job.shotDir = shotDir; }
        if (!dryRun && result.ok) {
          const db2 = await readDb();
          addAudit(db2, actor, "create", "supplier_order", recId, `${src.name} 자동 주문 ${rec.supplierOrderNo} (${orderNo}, ${Number(rec.total).toLocaleString("ko-KR")}원)`, null, rec);
          await writeDb(db2);
        }
      } catch (error) {
        job.result = { status: "failed", error: error.message };
      } finally {
        job.status = "done";
        supplierOrderBusy = false;
        setTimeout(() => { supplierOrderJobs.delete(jobId); rm(shotDir, { recursive: true, force: true }).catch(() => {}); }, 30 * 60 * 1000).unref?.();
      }
    })();
    sendJson(res, 202, { job: { id: jobId, status: "running" }, plan: { items: plan.items, receiverName: plan.receiver.name } });
    return;
  }
  const soJob = pathname.match(/^\/api\/supplier-orders\/jobs\/([^/]+)$/);
  if (soJob && method === "GET") {
    if (!requirePermission(actor, res, "pipeline", "view")) return;
    const job = supplierOrderJobs.get(soJob[1]);
    if (!job) { sendJson(res, 404, { error: "작업을 찾을 수 없습니다(30분 지나면 지워집니다)." }); return; }
    const { shotDir, ...pub } = job;
    sendJson(res, 200, { job: pub });
    return;
  }
  // 실패한 자동 주문의 화면 캡처(원인 확인용, 30분 보관)
  const soShot = pathname.match(/^\/api\/supplier-orders\/jobs\/([^/]+)\/shots\/([\w.-]+\.png)$/);
  if (soShot && method === "GET") {
    if (!requirePermission(actor, res, "pipeline", "view")) return;
    const job = supplierOrderJobs.get(soShot[1]);
    if (!job?.shotDir || !(job.screenshots || []).includes(soShot[2])) { sendJson(res, 404, { error: "없음" }); return; }
    sendBuffer(res, 200, await readFile(path.join(job.shotDir, soShot[2])), "image/png");
    return;
  }

  // --- 반자동 파이프라인 ---------------------------------------------------
  // 각 단계는 버튼 하나에 대응하고, 수집·확인은 미리보기만 하고 아무것도 쓰지
  // 않는다. 실제 생성/전환은 사람이 확인한 뒤 apply 로만 일어난다.
  if (pathname.startsWith("/api/pipeline/")) {
    // 미리보기는 접근 권한, 실제 생성·전환은 실행 권한을 따로 본다.
    const action = /\/apply$/.test(pathname) ? "apply" : "view";
    if (!requirePermission(actor, res, "pipeline", action)) return;
  }

  // ① 수집 (미리보기) — 결제된 카페24 주문에서 만들어질 입금요청을 보여준다.
  if (pathname === "/api/pipeline/collect" && method === "POST") {
    const body = await readBody(req);
    try {
      const endDate = dateOnly(body.endDate) || now().slice(0, 10);
      const startDate = dateOnly(body.startDate) ||
        new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
      const orders = await withCafe24Token(db, (token) =>
        cafe24.fetchOrders(token, { startDate, endDate, dateType: "order_date", shopNos: cafe24ShopNos(db) }));
      const result = buildRequestDrafts({
        orders,
        brands: db.brands,
        existingRequests: db.requests
      });
      // 미리보기 단계에서 금액까지 계산해 보여준다. 확인 단계가 곧 검산이다.
      const priced = result.drafts.map((draft) => ({
        ...draft,
        ...priceDraft(db, draft)
      }));
      // 월정산 거래처(위탁 등)는 건건이 눈으로 볼 필요가 없다 -- 확인 목록에
      // 올리지 않고 바로 입금요청으로 넣는다. 나중에 정산내역과 대조할 때만
      // 주문을 보면 되기 때문이다. 공급사코드는 그대로 두므로 정산 집계와
      // 정산내역 다운로드는 영향받지 않는다.
      const drafts = [];
      const autoCreated = [];
      const autoDrafts = [];
      for (const draft of priced) {
        const brand = db.brands.find((item) => item.id === draft.brandId);
        if (!brand?.autoCreateRequests) {
          drafts.push(draft);
          continue;
        }
        const request = buildRequestFromDraft(db, brand, draft);
        db.requests.unshift(request);
        addAudit(db, actor, "create", "request", request.id,
          `${request.orderNo} 입금요청 자동등록 (${brand.name} · 월정산)`, null, request);
        autoCreated.push({
          orderNo: request.orderNo,
          brandName: brand.name,
          customerName: draft.customerName || "",
          depositAmount: request.depositAmount
        });
        autoDrafts.push(draft);
      }
      const prepared = await prepareOnCafe24(db, actor, autoDrafts);
      if (autoCreated.length) pushNotice("request_batch", { items: autoCreated, source: "주문 수집 자동등록", by: actor.name || "" }, { type: "request", id: "" });
      db.cafe24.lastSyncAt = now();
      await writeDb(db);
      // 자동 주문 공급사(테일릿 등) 건: 공급사 주문 기록을 붙인다.
      const soRecords = new Map((await erp.list("supplierOrders")).map((r) => [r.id, r]));
      for (const draft of drafts) {
        const brand = db.brands.find((item) => item.id === draft.brandId);
        const src = await autoOrderSourceFor(brand).catch(() => null);
        if (!src) continue;
        draft.autoOrder = { sourceId: src.id, sourceName: src.name, hasLogin: Boolean(src.login?.passSealed) };
        draft.supplierOrder = soRecords.get(supplierOrderId(draft.brandId, normalizeOrderNo(draft.orderNo))) || null;
      }
      sendJson(res, 200, {
        range: { startDate, endDate },
        orderCount: orders.length,
        drafts,
        autoCreated,
        prepared,
        skipped: result.skipped,
        unmappedSuppliers: result.unmappedSuppliers
      });
    } catch (error) {
      sendJson(res, error.needsReauth ? 401 : 502, { error: error.message });
    }
    return;
  }

  // ① 수집 (적용) — 확인한 초안만 실제 입금요청으로 만든다.
  if (pathname === "/api/pipeline/collect/apply" && method === "POST") {
    const body = await readBody(req);
    const drafts = Array.isArray(body.drafts) ? body.drafts : [];
    if (!drafts.length) {
      sendJson(res, 400, { error: "생성할 요청을 선택하세요." });
      return;
    }
    const created = [];
    const createdDrafts = [];
    const skipped = [];
    const blocked = [];
    for (const draft of drafts) {
      const brand = db.brands.find((item) => item.id === draft.brandId);
      const orderNo = normalizeOrderNo(draft.orderNo);
      if (!brand || !orderNo) continue;
      // 미리보기와 적용 사이에 누군가 만들었을 수 있다.
      const exists = db.requests.some(
        (item) => item.status !== "deleted" && String(item.orderNo || "").trim() === orderNo && item.brandId === brand.id
      );
      if (exists) {
        skipped.push(orderNo);
        continue;
      }
      // 자동 주문 공급사: 공급사 주문이 들어갔고 결제금액·수령인이 맞아야 만든다.
      const src = await autoOrderSourceFor(brand).catch(() => null);
      let so = null;
      if (src) {
        so = await erp.get("supplierOrders", supplierOrderId(brand.id, orderNo));
        const problem = supplierOrderProblem(so, draft, src);
        if (problem) { blocked.push({ orderNo, reason: problem }); continue; }
      }
      const request = buildRequestFromDraft(db, brand, draft);
      if (so) {
        request.supplierOrder = { sourceName: so.sourceName, orderNo: so.supplierOrderNo, total: so.total, depositDue: so.depositDue, bankInfo: so.bankInfo || "" };
        const due = so.depositDue ? new Date(new Date(so.depositDue).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ") : "";
        request.notes = [request.notes, `${so.sourceName} 주문 ${so.supplierOrderNo} · ${Number(so.total).toLocaleString("ko-KR")}원${due ? ` · 입금기한 ${due}` : ""}`].filter(Boolean).join("\n");
      }
      db.requests.unshift(request);
      addAudit(db, actor, "create", "request", request.id,
        `${request.orderNo} 입금요청 자동수집 (${brand.name})`, null, request);
      created.push(request);
      createdDrafts.push(draft);
    }
    const prepared = await prepareOnCafe24(db, actor, createdDrafts);
    if (created.length || prepared) await writeDb(db);
    sendJson(res, 200, { created, createdCount: created.length, skipped, blocked, prepared });
    if (created.length) pushNotice("request_batch", { items: created.map((r) => ({ brandName: r.brandName, orderNo: r.orderNo, customerName: r.customerName, depositAmount: r.depositAmount, expectedDepositDate: r.expectedDepositDate })), source: "주문매칭", by: actor.name || "" }, { type: "request", id: created[0].id }, { teamSend: body.teamSend === true });
    return;
  }

  // 월단위입금 — 이 브랜드를 위탁(월 정산 후 입금)으로 바꾸고, 앞으로 이 브랜드
  // 주문은 확인 목록 없이 바로 등록되게 한다(autoCreateRequests). 지금 목록에
  // 있는 그 브랜드 주문도 위탁-입금전으로 바로 만든다.
  if (pathname === "/api/pipeline/monthly/apply" && method === "POST") {
    const body = await readBody(req);
    const brand = db.brands.find((item) => item.id === body.brandId);
    if (!brand) { sendJson(res, 404, { error: "브랜드를 찾을 수 없습니다." }); return; }
    if (!can(actor, "brands", "edit") && actor.role !== "owner") { sendJson(res, 403, { error: "브랜드 수정 권한이 있어야 월단위입금으로 바꿀 수 있습니다." }); return; }
    const before = { settlementType: brand.settlementType, autoCreateRequests: brand.autoCreateRequests === true };
    brand.settlementType = "consignment";
    brand.autoCreateRequests = true;
    brand.updatedAt = now();
    addAudit(db, actor, "update", "brand", brand.id, `${brand.name} 월단위입금(위탁·자동등록)으로 변경`, before,
      { settlementType: brand.settlementType, autoCreateRequests: true });
    const created = [];
    const createdDrafts = [];
    for (const draft of (Array.isArray(body.drafts) ? body.drafts : []).filter((d) => d.brandId === brand.id)) {
      const orderNo = normalizeOrderNo(draft.orderNo);
      if (!orderNo) continue;
      const exists = db.requests.some((item) => item.status !== "deleted" && String(item.orderNo || "").trim() === orderNo && item.brandId === brand.id);
      if (exists) continue;
      const request = buildRequestFromDraft(db, brand, draft);
      db.requests.unshift(request);
      addAudit(db, actor, "create", "request", request.id, `${request.orderNo} 입금요청 자동수집 (${brand.name} · 월단위입금)`, null, request);
      created.push(request);
      createdDrafts.push(draft);
    }
    const prepared = await prepareOnCafe24(db, actor, createdDrafts);
    await writeDb(db);
    sendJson(res, 200, { brandName: brand.name, createdCount: created.length, prepared });
    if (created.length) pushNotice("request_batch", { items: created.map((r) => ({ brandName: r.brandName, orderNo: r.orderNo, customerName: r.customerName, depositAmount: r.depositAmount, expectedDepositDate: r.expectedDepositDate })), source: "월단위입금", by: actor.name || "" }, { type: "request", id: created[0].id });
    return;
  }

  // 주문매칭 설정: 입금요청을 만들 때 카페24 주문을 배송준비중으로 넘길지. 대표만 바꾼다.
  if (pathname === "/api/pipeline/settings" && method === "GET") {
    sendJson(res, 200, { markPrepare: db.pipelineSettings?.markPrepare === true, writeScope: /mall\.write_order/.test(cafe24.CAFE24_SCOPE), isOwner: actor.role === "owner" });
    return;
  }
  if (pathname === "/api/pipeline/settings" && method === "PUT") {
    if (actor.role !== "owner") { sendJson(res, 403, { error: "대표만 바꿀 수 있습니다." }); return; }
    const body = await readBody(req);
    const before = { ...(db.pipelineSettings || {}) };
    db.pipelineSettings = { ...(db.pipelineSettings || {}), markPrepare: body.markPrepare === true };
    addAudit(db, actor, "update", "settings", "pipeline", `주문매칭: 카페24 배송준비중 자동 넘김 ${db.pipelineSettings.markPrepare ? "켬" : "끔"}`, before, db.pipelineSettings);
    await writeDb(db);
    sendJson(res, 200, db.pipelineSettings);
    return;
  }

  // ⑤ 출고 감지 — 출고후입금 브랜드의 입금대기 건 중 송장이 찍힌 것을 찾는다.
  if (pathname === "/api/pipeline/shipped" && method === "POST") {
    const body = await readBody(req);
    try {
      const endDate = dateOnly(body.endDate) || now().slice(0, 10);
      const startDate = dateOnly(body.startDate) ||
        new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
      const orders = await withCafe24Token(db, (token) =>
        cafe24.fetchOrders(token, { startDate, endDate, dateType: "order_date", shopNos: cafe24ShopNos(db) }));
      const found = findShippedAwaiting({ orders, requests: db.requests, brands: db.brands });
      sendJson(res, 200, {
        range: { startDate, endDate },
        items: found.map(({ request, brand, trackingNo }) => ({
          requestId: request.id,
          orderNo: request.orderNo,
          brandName: brand?.name || request.brandName,
          amount: finalDepositAmount(request),
          trackingNo
        }))
      });
    } catch (error) {
      sendJson(res, error.needsReauth ? 401 : 502, { error: error.message });
    }
    return;
  }

  // ⑤ 출고 감지 (적용) — 입금대기 → 입금요청.
  if (pathname === "/api/pipeline/shipped/apply" && method === "POST") {
    const body = await readBody(req);
    const ids = Array.isArray(body.requestIds) ? body.requestIds : [];
    const updated = [];
    for (const request of db.requests.filter((item) => ids.includes(item.id) && item.status === "await_deposit")) {
      const before = { ...request };
      request.status = "pending";
      request.updatedAt = now();
      addAudit(db, actor, "update", "request", request.id,
        `${request.orderNo} 출고 확인 — 입금대기에서 입금요청으로`, before, request);
      updated.push(request);
    }
    if (updated.length) await writeDb(db);
    sendJson(res, 200, { updated, updatedCount: updated.length });
    return;
  }

  if (pathname === "/api/product-sync" || pathname.startsWith("/api/product-sync/")) {
    await routeProductSync(req, res, url, actor, db);
    return;
  }

  // --- Cafe24 Admin API endpoints -----------------------------------------
  // Order data and a delegated credential — owner/manager only, same as clobe.
  // 카페24 앱 정보(Mall ID·Client ID·Client Secret)를 화면에서 넣는다(대표만). 비밀값은 봉인해 두고 돌려주지 않는다.
  if (pathname === "/api/cafe24-settings") {
    if (actor.role !== "owner") { sendJson(res, 403, { error: "대표만 카페24 연동 설정을 바꿀 수 있습니다." }); return; }
    if (!db.cafe24 || typeof db.cafe24 !== "object") db.cafe24 = buildCafe24Namespace();
    const saved = (await erp.get("settings", "cafe24Credentials")) || {};
    const view = () => ({
      mallId: saved.mallId || "", clientId: saved.clientId || "", hasSecret: Boolean(saved.clientSecret),
      source: cafe24.cafe24CredentialSource(), envConfigured: Boolean(process.env.CAFE24_MALL_ID && process.env.CAFE24_CLIENT_ID && process.env.CAFE24_CLIENT_SECRET),
      envMallId: String(process.env.CAFE24_MALL_ID || "").trim(),
      redirectUri: cafe24RedirectUri(req), scope: cafe24.CAFE24_SCOPE,
      updatedBy: saved.updatedBy || "", updatedAt: saved.updatedAt || "", status: cafe24PublicState(db)
    });
    if (method === "GET") { sendJson(res, 200, view()); return; }
    if (method === "PUT") {
      const body = await readBody(req);
      const mallId = String(body.mallId || "").trim().toLowerCase();
      const clientId = String(body.clientId || "").trim();
      const secretIn = String(body.clientSecret || "").trim();
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(mallId)) { sendJson(res, 400, { error: "Mall ID(쇼핑몰 아이디)를 확인하세요. 영문 소문자·숫자예요." }); return; }
      if (!/^[A-Za-z0-9_-]{8,100}$/.test(clientId)) { sendJson(res, 400, { error: "Client ID를 확인하세요." }); return; }
      if (!secretIn && !saved.clientSecret) { sendJson(res, 400, { error: "Client Secret을 넣으세요." }); return; }
      if (secretIn && !/^[A-Za-z0-9_-]{8,200}$/.test(secretIn)) { sendJson(res, 400, { error: "Client Secret 형식을 확인하세요." }); return; }
      const before = cafe24.cafe24Config();
      const next = { id: "cafe24Credentials", mallId, clientId, clientSecret: secretIn ? clobe.sealSecret(secretIn) : saved.clientSecret,
        updatedBy: actor.name || actor.email || "", updatedAt: now() };
      await erp.put("settings", next);
      await loadCafe24Credentials();
      // 다른 앱·쇼핑몰이나 새 비밀값이면 예전 토큰은 쓸 수 없다 — 지우고 다시 연결하게 한다.
      const after = cafe24.cafe24Config();
      const changed = before.mallId !== after.mallId || before.clientId !== after.clientId || Boolean(secretIn);
      if (changed && cafe24IsConnected(db)) db.cafe24 = buildCafe24Namespace();
      addAudit(db, actor, "update", "cafe24", "credentials", `카페24 앱 정보 저장 (${mallId}${secretIn ? ", 새 Client Secret" : ""})${changed ? " — 다시 연결 필요" : ""}`, null, null);
      await writeDb(db);
      Object.assign(saved, next);
      sendJson(res, 200, view());
      return;
    }
    if (method === "DELETE") {
      await erp.remove("settings", "cafe24Credentials").catch(() => {});
      cafe24.setCafe24Credentials({});
      addAudit(db, actor, "delete", "cafe24", "credentials", "카페24 앱 정보 삭제 — 서버 설정값으로 돌아감", null, null);
      await writeDb(db);
      for (const k of Object.keys(saved)) delete saved[k];
      sendJson(res, 200, view());
      return;
    }
    sendJson(res, 405, { error: "지원하지 않는 요청입니다." });
    return;
  }

  if (pathname.startsWith("/api/cafe24/")) {
    // 연결(상태·연결·콜백)은 상품동기화 실행 권한으로도 할 수 있다 — 같은 토큰을
    // 두 메뉴가 같이 쓴다. 해제와 주문 조회는 주문매칭 권한만.
    const connectOnly = ["/api/cafe24/status", "/api/cafe24/connect", "/api/cafe24/callback"].includes(pathname);
    const allowed = can(actor, "pipeline", "view") || (connectOnly && can(actor, "productsync", "apply"));
    if (!allowed) {
      sendJson(res, 403, { error: "카페24 연동 권한이 없습니다." });
      return;
    }
    if (!db.cafe24 || typeof db.cafe24 !== "object") db.cafe24 = buildCafe24Namespace();
  }

  if (pathname === "/api/cafe24/status" && method === "GET") {
    sendJson(res, 200, cafe24PublicState(db));
    return;
  }

  if (pathname === "/api/cafe24/connect" && method === "POST") {
    if (!cafe24.cafe24Configured()) {
      sendJson(res, 400, { error: "카페24 앱 정보가 없습니다. 관리/설정 › 연동 설정에서 Mall ID·Client ID·Client Secret을 먼저 저장하세요." });
      return;
    }
    try {
      const redirectUri = cafe24RedirectUri(req);
      const state = cafe24.createState();
      const connectBody = await readBody(req).catch(() => ({}));
      // 연결을 시작한 화면으로 돌아가게 한다(주문매칭 / 상품동기화).
      const returnTab = ["productsync", "integrations"].includes(connectBody?.returnTo) ? connectBody.returnTo : "";
      cafe24PendingAuth.set(state, { redirectUri, actorId: actor.id, createdAt: Date.now(), returnTab });
      for (const [key, value] of cafe24PendingAuth) {
        if (Date.now() - value.createdAt > CLOBE_AUTH_TTL_MS) cafe24PendingAuth.delete(key);
      }
      sendJson(res, 200, { authorizeUrl: cafe24.buildAuthorizeUrl({ redirectUri, state }) });
    } catch (error) {
      sendJson(res, 502, { error: `카페24 연결 준비 실패: ${error.message}` });
    }
    return;
  }

  if (pathname === "/api/cafe24/callback" && method === "GET") {
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    const pending = cafe24PendingAuth.get(state);
    cafe24PendingAuth.delete(state);
    const fail = (reason) => {
      res.writeHead(302, { location: `/?cafe24=error&reason=${encodeURIComponent(reason)}${pending?.returnTab ? `&tab=${pending.returnTab}` : ""}` });
      res.end();
    };
    if (url.searchParams.get("error")) return void fail(url.searchParams.get("error"));
    if (!code || !pending) return void fail("인증 요청이 만료되었습니다. 다시 시도하세요.");
    // Cafe24 authorization codes expire after one minute.
    if (Date.now() - pending.createdAt > CLOBE_AUTH_TTL_MS) return void fail("인증 요청이 만료되었습니다.");
    if (pending.actorId !== actor.id) return void fail("인증을 시작한 계정과 다릅니다.");
    try {
      const tokens = await cafe24.exchangeCode({ code, redirectUri: pending.redirectUri });
      db.cafe24.accessToken = clobe.sealSecret(tokens.accessToken);
      db.cafe24.refreshToken = clobe.sealSecret(tokens.refreshToken);
      db.cafe24.expiresAt = tokens.expiresAt;
      db.cafe24.refreshTokenExpiresAt = tokens.refreshTokenExpiresAt || "";
      db.cafe24.mallId = tokens.mallId || "";
      db.cafe24.connectedBy = actor.name || actor.email || "";
      db.cafe24.connectedAt = now();
      addAudit(db, actor, "update", "cafe24", "connection", `카페24 연동 연결 (${db.cafe24.mallId})`, null, cafe24PublicState(db));
      await writeDb(db);
      res.writeHead(302, { location: `/?cafe24=connected${pending.returnTab ? `&tab=${pending.returnTab}` : ""}` });
      res.end();
    } catch (error) {
      fail(error.message);
    }
    return;
  }

  if (pathname === "/api/cafe24/disconnect" && method === "POST") {
    addAudit(db, actor, "delete", "cafe24", "connection", "카페24 연동 해제", cafe24PublicState(db), null);
    db.cafe24 = buildCafe24Namespace();
    await writeDb(db);
    sendJson(res, 200, cafe24PublicState(db));
    return;
  }

  // Returns one raw order exactly as Cafe24 sends it. The settlement engine
  // consumes Korean-keyed spreadsheet columns, so the API→column adapter has
  // to be written against real field names rather than guessed from docs.
  if (pathname === "/api/cafe24/sample" && method === "GET") {
    try {
      const startDate = url.searchParams.get("startDate") || "";
      const endDate = url.searchParams.get("endDate") || "";
      const payload = await withCafe24Token(db, (token) => cafe24.apiGet(token, "/api/v2/admin/orders", {
        start_date: startDate,
        end_date: endDate,
        date_type: url.searchParams.get("dateType") || "order_date",
        supplier_id: url.searchParams.get("supplierId") || "",
        embed: "items",
        limit: Number(url.searchParams.get("limit") || 2)
      }));
      db.cafe24.lastSyncAt = now();
      await writeDb(db);
      sendJson(res, 200, payload);
    } catch (error) {
      sendJson(res, error.needsReauth ? 401 : 502, { error: error.message });
    }
    return;
  }

  // Diffs the adapted API rows against an uploaded CSV for the same period.
  // The adapter was written from one sample response, so before it replaces the
  // upload it has to be shown to reproduce the export field by field — a value
  // mapped at the wrong granularity would otherwise shift settlements silently.
  if (pathname === "/api/cafe24/compare" && method === "POST") {
    const body = await readBody(req);
    try {
      const csvRows = body.cafe24Csv ? parseCafe24Csv(body.cafe24Csv) : [];
      if (!csvRows.length) {
        sendJson(res, 400, { error: "비교할 카페24 CSV를 올려주세요." });
        return;
      }
      const orders = await withCafe24Token(db, (token) => cafe24.fetchOrders(token, {
        startDate: body.startDate,
        endDate: body.endDate,
        dateType: body.dateType || "order_date",
        supplierId: body.supplierId || "",
        shopNos: cafe24ShopNos(db)
      }));
      const apiRows = cafe24OrdersToRows(orders);
      db.cafe24.lastSyncAt = now();
      await writeDb(db);
      sendJson(res, 200, {
        orderCount: orders.length,
        apiRowCount: apiRows.length,
        csvRowCount: csvRows.length,
        ...compareRows(csvRows, apiRows)
      });
    } catch (error) {
      sendJson(res, error.needsReauth ? 401 : 502, { error: error.message });
    }
    return;
  }

  // --- Clobe (클로브ai) 입금대사 endpoints ---------------------------------
  // Banking data and a long-lived delegated credential — owner/manager only.
  if (pathname.startsWith("/api/clobe/")) {
    if (!requirePermission(actor, res, "reconcile", "view", "클로브 연동 권한이 없습니다.")) return;
    if (!db.clobe || typeof db.clobe !== "object") db.clobe = buildClobeNamespace();
  }

  if (pathname === "/api/clobe/status" && method === "GET") {
    sendJson(res, 200, clobePublicState(db));
    return;
  }

  if (pathname === "/api/clobe/connect" && method === "POST") {
    try {
      const redirectUri = clobeRedirectUri(req);
      // The client_id is bound to its redirect URI at registration, so a moved
      // deployment needs a fresh registration rather than a reused one.
      if (!db.clobe.clientId || db.clobe.redirectUri !== redirectUri) {
        const registration = await clobe.registerClient(redirectUri);
        db.clobe.clientId = registration.clientId;
        db.clobe.redirectUri = redirectUri;
        await writeDb(db);
      }
      const { verifier, challenge } = clobe.createPkcePair();
      const state = crypto.randomBytes(24).toString("hex");
      clobePendingAuth.set(state, { verifier, redirectUri, actorId: actor.id, createdAt: Date.now() });
      for (const [key, value] of clobePendingAuth) {
        if (Date.now() - value.createdAt > CLOBE_AUTH_TTL_MS) clobePendingAuth.delete(key);
      }
      const authorizeUrl = await clobe.buildAuthorizeUrl({
        clientId: db.clobe.clientId,
        redirectUri,
        challenge,
        state
      });
      sendJson(res, 200, { authorizeUrl });
    } catch (error) {
      sendJson(res, 502, { error: `클로브 연결 준비 실패: ${error.message}` });
    }
    return;
  }

  if (pathname === "/api/clobe/callback" && method === "GET") {
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    const pending = clobePendingAuth.get(state);
    clobePendingAuth.delete(state);
    const fail = (reason) => {
      res.writeHead(302, { location: `/?clobe=error&reason=${encodeURIComponent(reason)}` });
      res.end();
    };
    if (url.searchParams.get("error")) return void fail(url.searchParams.get("error"));
    if (!code || !pending) return void fail("인증 요청이 만료되었습니다. 다시 시도하세요.");
    if (Date.now() - pending.createdAt > CLOBE_AUTH_TTL_MS) return void fail("인증 요청이 만료되었습니다.");
    if (pending.actorId !== actor.id) return void fail("인증을 시작한 계정과 다릅니다.");
    try {
      const tokens = await clobe.exchangeCode({
        clientId: db.clobe.clientId,
        redirectUri: pending.redirectUri,
        code,
        verifier: pending.verifier
      });
      db.clobe.accessToken = clobe.sealSecret(tokens.accessToken);
      db.clobe.refreshToken = clobe.sealSecret(tokens.refreshToken);
      db.clobe.expiresAt = tokens.expiresAt;
      db.clobe.reauthRequiredAt = "";
      db.clobe.connectedBy = actor.name || actor.email || "";
      db.clobe.connectedAt = now();

      // 우프컴퍼니 is the only company WooofPay settles, so bind it right away
      // rather than making the operator pick from the other three.
      const context = await clobe.callTool(tokens.accessToken, "get_my_context", {});
      const company = clobePickCompany(context.companies);
      if (!company) {
        return void fail("이 클로브 계정에서 주식회사 우프컴퍼니를 찾지 못했습니다.");
      }
      db.clobe.companyId = company.companyId;
      db.clobe.companyName = company.companyName;
      addAudit(db, actor, "update", "clobe", "connection", `클로브 연동 연결 (${company.companyName})`, null, { companyId: company.companyId });
      await writeDb(db);
      res.writeHead(302, { location: "/?clobe=connected" });
      res.end();
    } catch (error) {
      fail(error.message);
    }
    return;
  }

  if (pathname === "/api/clobe/disconnect" && method === "POST") {
    addAudit(db, actor, "delete", "clobe", "connection", "클로브 연동 해제", clobePublicState(db), null);
    db.clobe = buildClobeNamespace();
    await writeDb(db);
    sendJson(res, 200, clobePublicState(db));
    return;
  }

  // Re-binds 우프컴퍼니 if a connection predates the pinning, and reports the
  // company back. Other companies on the clobe account are never exposed.
  if (pathname === "/api/clobe/companies" && method === "GET") {
    try {
      const context = await clobeCall(db, "get_my_context", {});
      const company = clobePickCompany(context.companies);
      if (!company) {
        sendJson(res, 404, { error: "이 클로브 계정에서 주식회사 우프컴퍼니를 찾지 못했습니다." });
        return;
      }
      if (db.clobe.companyId !== company.companyId) {
        db.clobe.companyId = company.companyId;
        db.clobe.companyName = company.companyName;
        await writeDb(db);
      }
      sendJson(res, 200, { companies: [company] });
    } catch (error) {
      sendJson(res, error.needsReauth ? 401 : 502, { error: error.message });
    }
    return;
  }

  // 클로브 데이터가 언제까지 수집된 것인지. 재수집은 클로브에서만 가능해서
  // (MCP 에 트리거 도구가 없다) 여기서는 상태만 보여주고 링크로 안내한다.
  if (pathname === "/api/clobe/scraping" && method === "GET") {
    try {
      const payload = await clobeCall(db, "get_scraping_status", { companyId: db.clobe.companyId });
      sendJson(res, 200, payload);
    } catch (error) {
      sendJson(res, error.needsReauth ? 401 : 502, { error: error.message });
    }
    return;
  }

  if (pathname === "/api/clobe/accounts" && method === "GET") {
    try {
      const [accounts, scraping] = await Promise.all([
        clobeCall(db, "get_bank_accounts", { companyId: db.clobe.companyId }),
        clobeCall(db, "get_scraping_status", { companyId: db.clobe.companyId }).catch(() => null)
      ]);
      sendJson(res, 200, { accounts: accounts.accounts || [], scraping });
    } catch (error) {
      sendJson(res, error.needsReauth ? 401 : 502, { error: error.message });
    }
    return;
  }

  if (pathname === "/api/clobe/settings" && method === "POST") {
    const body = await readBody(req);
    // companyId is deliberately not settable — it is pinned to 우프컴퍼니.
    if (body.accountIds !== undefined) {
      db.clobe.accountIds = (Array.isArray(body.accountIds) ? body.accountIds : []).map(Number).filter(Boolean);
    }
    if (body.windowDays !== undefined) {
      db.clobe.windowDays = Math.min(60, Math.max(0, Number(body.windowDays) || 0));
    }
    await writeDb(db);
    sendJson(res, 200, clobePublicState(db));
    return;
  }

  if (pathname === "/api/clobe/reconcile" && method === "POST") {
    const body = await readBody(req);
    const startDate = String(body.startDate || "").trim();
    const endDate = String(body.endDate || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      sendJson(res, 400, { error: "조회 시작일과 종료일을 yyyy-MM-dd 형식으로 지정하세요." });
      return;
    }
    try {
      // 양방향을 모두 가져온다. 요청마다 기대 방향이 다르므로 매칭 단계에서 가른다.
      const transactions = await clobeFetchTransactions(db, { startDate, endDate });
      const unpaid = db.requests
        .filter((item) => item.status !== "paid" && item.status !== "deleted")
        .map((item) => ({
          id: item.id,
          orderNo: item.orderNo,
          brandId: item.brandId,
          brandName: item.brandName,
          customerName: item.customerName,
          depositorName: item.depositorName,
          status: item.status,
          expectedAmount: finalDepositAmount(item),
          expectedDepositDate: item.expectedDepositDate,
          createdAt: item.createdAt,
          // 입금요청은 종류를 불문하고 우프가 브랜드에 지급하는 건이라 통장에서는
          // 출금이다. 위탁도 마찬가지 — 수수료를 공제하고 익월 말에 지급한다.
          // 실제 거래로 확인: 올데이올가닉·라이펫 등 위탁 브랜드 거래 7건이 모두 출금.
          direction: "OUT"
        }));
      const result = reconcile({
        requests: unpaid,
        transactions,
        options: { windowDays: Number(db.clobe.windowDays || 7), accountIds: db.clobe.accountIds }
      });
      db.clobe.lastSyncAt = now();
      await writeDb(db);
      sendJson(res, 200, { ...result, range: { startDate, endDate } });
    } catch (error) {
      sendJson(res, error.needsReauth ? 401 : 502, { error: error.message });
    }
    return;
  }

  if (pathname === "/api/clobe/tax-invoices" && method === "GET") {
    try {
      const payload = await clobeCall(db, "get_tax_invoices", {
        companyId: db.clobe.companyId,
        startDate: url.searchParams.get("startDate") || "",
        endDate: url.searchParams.get("endDate") || "",
        ...(url.searchParams.get("type") ? { type: url.searchParams.get("type") } : {}),
        ...(url.searchParams.get("q") ? { searchParam: url.searchParams.get("q") } : {}),
        size: 100
      });
      sendJson(res, 200, payload);
    } catch (error) {
      sendJson(res, error.needsReauth ? 401 : 502, { error: error.message });
    }
    return;
  }

  // --- NPB (도톤 운영대행) settlement endpoints (plan §F) -------------------
  // 메뉴 권한을 서버에서도 막는다. 화면에서 탭을 숨기는 것만으로는 API 를 직접
  // 부르는 것을 막지 못한다.
  if (pathname.startsWith("/api/npb/")) {
    const writing = method !== "GET";
    if (!requirePermission(actor, res, "npb", writing ? "edit" : "view",
      writing ? "npb정산을 수정할 권한이 없습니다." : "npb정산을 볼 권한이 없습니다.")) {
      return;
    }
  }

  // 채널별 샘플 양식. 매달 판매처 파일을 손으로 가공해 올리다 보니 열 이름이
  // 조금씩 달라져 파싱이 깨진다 — 파서가 찾는 열 그대로의 빈 양식을 내려
  // 준다. 어느 열이 꼭 있어야 하는지는 '작성방법' 시트에 적는다.
  if (pathname === "/api/npb/sample-form" && method === "GET") {
    const code = String(url.searchParams.get("channel") || "").trim();
    const channel = (db.npb?.channels || []).find((item) => item.code === code);
    let forms;
    try {
      forms = await npbChannelForms();
    } catch (err) {
      sendJson(res, 500, { error: `양식 목록을 읽지 못했습니다: ${err.message}` });
      return;
    }
    const key = npbSampleFormKey(code, forms);
    const form = key ? forms[key] : null;
    if (!form) {
      sendJson(res, 400, {
        error: "이 채널은 정해진 양식이 없습니다. 판매처가 주는 파일을 그대로 올리면 "
          + "표를 찾아 읽습니다 (열이 틀리면 화면에서 지정할 수 있습니다)."
      });
      return;
    }
    const name = channel?.name || code;
    const notes = [
      `${name} 업로드 양식 — ${form.label}`,
      "",
      "· 1행의 머리글은 고치지 마세요. 그 이름으로 열을 찾습니다.",
      `· 반드시 있어야 하는 열: ${form.required.join(", ")}`,
      `· 읽는 열 전체: ${form.headers.join(", ")}`,
      "· 열 순서는 달라도 되고, 쓰지 않는 열이 더 붙어 있어도 됩니다.",
      "· 2행부터는 예시입니다. 지우고 쓰세요.",
      ""
    ];
    if (form.note) notes.push(form.note);
    if (channel?.dateBasis) {
      notes.push("", `· 집계 기준: ${channel.dateBasis} — 이 기준일이 정산 월을 벗어난 줄은 빠집니다.`);
    }
    if (channel?.uploadMemo) notes.push("", `· 메모: ${channel.uploadMemo}`);
    const workbook = await buildRowsXlsx(form.sheet, form.headers, form.rows, notes);
    sendBuffer(res, 200, workbook,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      { "content-disposition": contentDisposition(`샘플양식_${name}.xlsx`) });
    return;
  }

  // 실비 청구서 목록·입금확인·출력.
  if (pathname === "/api/npb/invoices" && method === "GET") {
    const brand = String(url.searchParams.get("brand") || "").trim();
    const list = (db.npb.invoices || [])
      .filter((item) => !brand || npbSameBrand(item.brand, brand))
      .sort((a, b) => String(b.periodMonth).localeCompare(String(a.periodMonth))
        || String(a.type).localeCompare(String(b.type)));
    sendJson(res, 200, { invoices: list });
    return;
  }

  if (pathname.startsWith("/api/npb/invoices/")) {
    const segments = pathname.split("/");
    const invoiceId = decodeURIComponent(segments[4] || "");
    const invoice = (db.npb.invoices || []).find((item) => item.id === invoiceId);
    if (!invoice) { sendJson(res, 404, { error: "청구서를 찾을 수 없습니다." }); return; }
    const action = segments[5] || "";

    if (!action && method === "PUT") {
      const body = await readBody(req);
      if (body.paidAt !== undefined) invoice.paidAt = String(body.paidAt || "");
      if (body.paidAmount !== undefined) invoice.paidAmount = number(body.paidAmount);
      if (body.note !== undefined) invoice.note = String(body.note || "");
      if (body.dueDate !== undefined) invoice.dueDate = String(body.dueDate || "");
      await writeDb(db);
      sendJson(res, 200, { invoice });
      return;
    }

    if (!action && method === "DELETE") {
      db.npb.invoices = (db.npb.invoices || []).filter((item) => item.id !== invoiceId);
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (action === "xlsx" && method === "GET") {
      try {
        const source = invoice.type === "ad"
          ? await fetchAdCostWorkbook(invoice.sheetUrl)
          : null;
        const buffer = await generateNpbInvoiceXlsx(invoice, source);
        // 파일명도 양식을 따른다.
        const label = invoice.type === "logistics"
          ? "운임_물류 실비 사용내역서"
          : "광고홍보 실비 사용내역서";
        const name = `${invoice.brandName}_${invoice.periodMonth}_${label}.xlsx`;
        sendBuffer(res, 200, buffer,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          { "content-disposition": contentDisposition(name) });
      } catch (error) {
        sendJson(res, 500, { error: `청구서 생성 실패: ${error.message}` });
      }
      return;
    }

    sendJson(res, 404, { error: "API를 찾을 수 없습니다." });
    return;
  }

  // 상품명 별칭. 한 번 지정하면 그 이름은 다음부터 자동으로 인식된다.
  if (pathname === "/api/npb/aliases" && method === "POST") {
    const body = await readBody(req);
    const items = Array.isArray(body.aliases) ? body.aliases : [];
    if (!items.length) { sendJson(res, 400, { error: "저장할 매칭이 없습니다." }); return; }
    if (!Array.isArray(db.npb.productAliases)) db.npb.productAliases = [];
    let saved = 0;
    for (const item of items) {
      const sourceName = String(item.sourceName || "").trim();
      // 이 브랜드 상품이 아닌 이름(한 스토어에서 여러 브랜드를 파는 경우)은
      // 무시로 기억한다. 매달 같은 이름을 다시 확인하지 않아도 되게.
      const ignore = item.ignore === true || String(item.productId || "") === "__ignore";
      // 재고매칭: 이 판매처 상품 한 건이 기본 SKU 를 몇 개 빼는가.
      // 조합형(치킨2+고구마1)을 위해 여럿을 받는다.
      const targets = ignore ? [] : (Array.isArray(item.targets) && item.targets.length
        ? item.targets
        : [{ productId: item.productId, multiplier: npbTierMultiplier(item.tier) }])
        .filter((t) => t && String(t.productId || "").trim())
        .map((t) => ({
          productId: String(t.productId).trim(),
          multiplier: Math.max(1, number(t.multiplier, 1))
        }));
      if (!sourceName || (!targets.length && !ignore)) continue;
      const brandId = String(item.brandId || "doteon");
      // 규칙은 판매처별로 기억한다. 같은 이름이라도 판매처가 다르면 다른
      // 상품일 수 있다.
      const channel = String(item.channel || "").trim();
      const sourceCode = String(item.sourceCode || "").trim();
      const key = npbNormalizeName(sourceName);
      const existing = db.npb.productAliases.find(
        (a) => a.brandId === brandId
          && String(a.channel || "") === channel
          && (sourceCode
            ? String(a.sourceCode || "") === sourceCode
            : npbNormalizeName(a.sourceName) === key)
      );
      const describe = (t) => {
        const product = (db.npb.products || []).find((p) => p.id === t.productId);
        return `${product?.name || t.productId}${t.multiplier > 1 ? ` × ${t.multiplier}` : ""}`;
      };
      const label = ignore ? "(이 브랜드 상품 아님)" : targets.map(describe).join(" + ");
      const record = {
        channel,
        sourceCode,
        targets,
        label,
        ignore,
        // 예전 필드도 남긴다 — 한 상품만 가리킬 때는 그대로 읽힌다.
        productId: targets[0]?.productId || "",
        tier: targets.length === 1 && targets[0].multiplier > 1 ? `${targets[0].multiplier}개` : ""
      };
      if (existing) {
        Object.assign(existing, record, { updatedAt: now() });
      } else {
        db.npb.productAliases.push({
          id: id("npbalias"), brandId, sourceName, ...record, createdAt: now()
        });
      }
      saved += 1;
    }
    addAudit(db, actor, "update", "npb_alias", "aliases", `상품명 매칭 ${saved}건 저장`, null, null);
    await writeDb(db);
    sendJson(res, 200, { saved, aliases: db.npb.productAliases });
    return;
  }

  if (pathname === "/api/npb/config" && method === "GET") {
    const brand = npbGetBrand(db, url.searchParams.get("brand") || "doteon");
    if (!brand) { sendJson(res, 404, { error: "브랜드를 찾을 수 없습니다." }); return; }
    // 브랜드가 여럿이므로 그 브랜드 것만 내려준다 — 안 그러면 픽키 워크시트에
    // 도톤 채널이 함께 뜬다. brandId 가 없는 예전 항목은 도톤 것으로 본다.
    const ofBrand = (item) => npbSameBrand(item.brandId, brand.id);
    sendJson(res, 200, {
      brand: brand.id,
      brands: (db.npb.brands || []).map((b) => ({
        id: b.id, name: b.name, businessName: b.businessName || "", productLine: b.productLine || "",
        profitSplitEnabled: b.profitSplitEnabled !== false,
        settlementLayout: b.settlementLayout || ""
      })),
      profitSplitEnabled: brand.profitSplitEnabled !== false,
      channels: (db.npb.channels || []).filter(ofBrand),
      costConfig: brand.costConfig || {},
      products: (db.npb.products || []).filter(ofBrand),
      channelLineConfigs: (db.npb.channelLineConfigs || []).filter(
        (lc) => (db.npb.channels || []).some((c) => c.code === lc.channelCode && ofBrand(c))
      ),
      productAliases: (db.npb.productAliases || []).filter((a) => npbSameBrand(a.brandId, brand.id)),
      defaultProfitSplit: db.npb.defaultProfitSplit || []
    });
    return;
  }

  if (pathname === "/api/npb/config" && method === "PUT") {
    const body = await readBody(req);
    const brand = npbGetBrand(db, body.brand || "doteon");
    if (!brand) { sendJson(res, 404, { error: "브랜드를 찾을 수 없습니다." }); return; }
    if (Array.isArray(body.channels)) {
      // 이 브랜드 채널만 교체한다. 전체를 덮어쓰면 다른 브랜드 채널이 사라진다.
      const others = (db.npb.channels || []).filter(
        (c) => !npbSameBrand(c.brandId, brand.id)
      );
      db.npb.channels = [...others, ...body.channels.map((c) => ({ ...c, brandId: brand.id }))];
    }
    if (body.costConfig && typeof body.costConfig === "object") {
      brand.costConfig = { ...brand.costConfig, ...body.costConfig };
    }
    if (Array.isArray(body.products)) {
      // 이 브랜드 상품만 교체한다.
      const others = (db.npb.products || []).filter(
        (p) => String(p.brandId || "doteon") !== brand.id
      );
      db.npb.products = [...others, ...body.products.map((p) => ({ ...p, brandId: brand.id }))];
    }
    const parties = body.parties || body.defaultProfitSplit;
    if (Array.isArray(parties)) db.npb.defaultProfitSplit = parties;
    await writeDb(db);
    sendJson(res, 200, {
      brand: brand.id,
      channels: db.npb.channels,
      costConfig: brand.costConfig,
      defaultProfitSplit: db.npb.defaultProfitSplit
    });
    return;
  }

  if (pathname === "/api/npb/settlements" && method === "GET") {
    const brandCode = String(url.searchParams.get("brand") || "").trim().toLowerCase();
    const list = (db.npb.settlements || [])
      .filter((item) => !brandCode || String(item.brand).toLowerCase() === brandCode)
      .map((item) => ({
        key: item.key,
        brand: item.brand,
        period: item.period,
        status: item.status,
        issuedAt: item.issuedAt || "",
        rollup: item.rollup
          ? {
              qtyTotal: item.rollup.qtyTotal,
              realSaleTotal: item.rollup.realSaleTotal,
              revenueTotal: item.rollup.revenueTotal,
              profit: item.rollup.profit
            }
          : null
      }));
    sendJson(res, 200, { settlements: list });
    return;
  }

  if (pathname === "/api/npb/settlements" && method === "POST") {
    const body = await readBody(req);
    const brand = npbGetBrand(db, body.brand || "doteon");
    if (!brand) { sendJson(res, 404, { error: "브랜드를 찾을 수 없습니다." }); return; }
    const raw = String(body.periodMonth || "").trim();
    const match = raw.match(/^(\d{4})[-/]?(\d{1,2})$/);
    if (!match) { sendJson(res, 400, { error: "정산 월(YYYY-MM)을 입력하세요." }); return; }
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month < 1 || month > 12) { sendJson(res, 400, { error: "정산 월이 올바르지 않습니다." }); return; }
    const brandLabel = String(body.brand || brand.id).toUpperCase();
    const key = `${brandLabel}_${year}${String(month).padStart(2, "0")}`;
    if (npbFindSettlement(db, key)) {
      sendJson(res, 409, { error: "이미 존재하는 정산 월입니다.", key });
      return;
    }
    const settlement = {
      key,
      brand: brandLabel,
      period: { year, month },
      periodMonth: npbPeriodMonth({ period: { year, month } }),
      status: "draft",
      uploads: {},
      lines: [],
      // 채널별 그 달의 행사 할인율. 행사를 반반 부담하는 채널만 본다.
      promoRates: {},
      // 그 달에 판매가 없던 채널 -- 파일을 빠뜨린 것과 구분하기 위한 표시.
      noSales: {},
      logistics: {},
      inventory: [],
      rollup: null,
      profitSplit: [],
      parties: (db.npb.defaultProfitSplit || []).map((party) => ({ ...party })),
      carryOver: 0,
      createdAt: now(),
      updatedAt: now()
    };
    db.npb.settlements.push(settlement);
    await writeDb(db);
    sendJson(res, 201, { settlement });
    return;
  }

  if (pathname.startsWith("/api/npb/settlements/")) {
    const segments = pathname.split("/");
    const key = decodeURIComponent(segments[4] || "");
    const action = segments[5] || "";
    const settlement = npbFindSettlement(db, key);
    if (!settlement) { sendJson(res, 404, { error: "정산을 찾을 수 없습니다." }); return; }

    if (!action && method === "GET") {
      sendJson(res, 200, { settlement });
      return;
    }

    // 거래관리에 발행해 둔 거래명세서를 파일 업로드 없이 바로 끌어온다.
    // 테일릿처럼 wooofpay 에서 명세서를 발행하는 채널은 그 문서가 이미
    // 정산 원자료다 — 엑셀로 내려받아 다시 올리게 할 이유가 없다.
    if (action === "trade-docs" && method === "GET") {
      const periodMonth = npbPeriodMonth(settlement);
      const brandChannels = (db.npb.channels || []).filter(
        (c) => npbSameBrand(c.brandId, settlement.brand)
      );
      // 이미 가져온 문서 표시 — 같은 문서를 두 번 넣는 사고를 화면에서 막는다.
      const importedBy = new Map();
      for (const [code, up] of Object.entries(settlement.uploads || {})) {
        if (up?.source !== "tradeDocs") continue;
        for (const docId of up.docIds || []) importedBy.set(docId, code);
      }
      const docs = (db.purchaseOrders || [])
        .filter((po) => po.docType === "statement")
        .filter((po) => String(po.orderDate || "").startsWith(periodMonth))
        .sort((a, b) => (a.orderDate || "").localeCompare(b.orderDate || "")
          || (a.docNo || "").localeCompare(b.docNo || ""))
        .map((po) => {
          const partner = (db.partners || []).find((item) => item.id === po.partnerId);
          const partnerName = partner?.name || partner?.businessName || "";
          return {
            id: po.id,
            docNo: po.docNo,
            orderDate: po.orderDate,
            partnerName,
            channelGuess: npbGuessChannelForPartner(brandChannels, partnerName),
            importedTo: importedBy.get(po.id) || "",
            qtyTotal: (po.lineItems || []).reduce((sum, item) => sum + number(item.quantity), 0),
            subtotal: number(po.subtotal),
            total: number(po.total),
            items: (po.lineItems || []).map((item) =>
              `${item.itemName}${number(item.quantity) ? ` ×${number(item.quantity)}` : ""}`)
          };
        });
      sendJson(res, 200, {
        periodMonth,
        docs,
        channels: brandChannels.map((c) => ({ code: c.code, name: c.name }))
      });
      return;
    }

    if (action === "trade-docs" && method === "POST") {
      const body = await readBody(req);
      const channelCode = String(body.channel || "").trim();
      const brandChannels = (db.npb.channels || []).filter(
        (c) => npbSameBrand(c.brandId, settlement.brand)
      );
      const uploadChannel = npbFindChannel(brandChannels, channelCode);
      if (!uploadChannel) {
        sendJson(res, 400, { error: `${channelCode || "(없음)"} 는 이 브랜드의 채널이 아닙니다.` });
        return;
      }
      const docIds = Array.isArray(body.docIds) ? body.docIds.map(String) : [];
      if (!docIds.length) { sendJson(res, 400, { error: "가져올 거래명세서를 선택하세요." }); return; }
      const docs = docIds
        .map((docId) => (db.purchaseOrders || []).find((po) => po.id === docId))
        .filter((po) => po && po.docType === "statement")
        .map((po) => {
          const partner = (db.partners || []).find((item) => item.id === po.partnerId);
          return { ...po, partnerName: partner?.name || partner?.businessName || "" };
        });
      if (!docs.length) { sendJson(res, 404, { error: "거래명세서를 찾을 수 없습니다." }); return; }
      const built = npbLinesFromTradeDocs(docs);
      const warnings = [];
      if (docs.length < docIds.length) {
        warnings.push(`선택한 ${docIds.length}건 중 ${docIds.length - docs.length}건은 거래명세서가 아니거나 찾을 수 없어 뺐습니다.`);
      }
      if (!built.lines.length) {
        sendJson(res, 400, { error: "선택한 거래명세서에 수량이 있는 품목이 없습니다." });
        return;
      }
      // 명세서의 공급가(부가세 미포함)에 10% 를 더한 납품액이 그대로 정산액이
      // 된다 (settleFromMoney). 매출은 소비자정가(없으면 상품표 정가) 기준.
      const prepared = npbPrepareChannelLines(
        db, settlement, channelCode, brandChannels, built.lines,
        { settleFromMoney: true }
      );
      settlement.uploads[channelCode] = {
        kind: "channel",
        channel: channelCode,
        source: "tradeDocs",
        docIds: docs.map((doc) => doc.id),
        fileName: `거래관리 명세서 ${docs.length}건 (${docs.map((doc) => doc.docNo).join(", ")})`,
        rawRows: built.rawRows,
        lines: prepared.parsedLines,
        warnings,
        layout: null,
        layoutAlternatives: [],
        columnMap: null,
        uploadedAt: now(),
        // 업로드와 같은 규칙 — 가져오기는 언제나 초안까지만이고, 채널별
        // [반영] 을 눌러야 워크시트에 들어간다.
        confirmed: false
      };
      delete settlement.uploads[channelCode].pendingRemove;
      if (settlement.noSales) delete settlement.noSales[channelCode];
      const computed = npbRecompute(db, settlement);
      await writeDb(db);
      sendJson(res, 200, {
        kind: "channel",
        channel: channelCode,
        rows: prepared.parsedLines,
        warnings,
        unresolved: prepared.unresolved,
        entryMode: uploadChannel.entryMode || "review",
        rollup: computed.rollup
      });
      return;
    }

    if (action === "upload" && method === "POST") {
      const body = await readBody(req);
      // 입출고 원장(물류) 업로드는 없앴다 — 파싱 검수가 제대로 돌지 않았고,
      // 입출고는 실비/청구의 입출고 내역(stk_inoutList) 업로드로 일원화했다.
      if (body.kind === "logistics") {
        sendJson(res, 400, { error: "입출고 원장 업로드는 없어졌습니다. 실비/청구의 입출고 내역 파일 업로드를 사용하세요." });
        return;
      }
      const kind = "channel";
      if (!body.fileBase64) { sendJson(res, 400, { error: "업로드할 파일이 없습니다." }); return; }
      // Files can't be read by openpyxl in two cases; give actionable messages
      // instead of a cryptic parse failure:
      //  1) OLE2 (magic D0CF11E0) WITH an EncryptedPackage stream = a
      //     password-encrypted .xlsx (the WMS export protects it). Needs the
      //     password removed, not a format conversion.
      //  2) OLE2 without that stream = an old binary .xls.
      const fileBuf = Buffer.from(String(body.fileBase64 || ""), "base64");
      const isOle = fileBuf.length >= 4 && fileBuf.readUInt32BE(0) === 0xd0cf11e0;
      if (isOle) {
        const encMarker = Buffer.from("EncryptedPackage", "utf16le");
        if (fileBuf.includes(encMarker)) {
          sendJson(res, 400, {
            error:
              "이 파일은 비밀번호로 암호화되어 있습니다. Excel에서 파일을 연 뒤 " +
              "'검토 → 통합 문서 보호 → 암호 제거'(또는 '다른 이름으로 저장 → 도구/옵션에서 암호 삭제')로 " +
              "암호를 없앤 .xlsx로 저장해 올려주세요."
          });
          return;
        }
        sendJson(res, 400, {
          error:
            "이 파일은 구형 .xls(바이너리) 형식입니다. 확장자만 .xlsx로 바꾸면 안 되고, " +
            "Excel에서 '파일 → 다른 이름으로 저장 → Excel 통합 문서(.xlsx)'로 실제 변환해서 올려주세요."
        });
        return;
      }
      if (/\.xls$/i.test(body.fileName || "")) {
        sendJson(res, 400, {
          error: "구형 .xls 파일은 읽을 수 없습니다. Excel에서 '다른 이름으로 저장 → .xlsx'로 변환한 뒤 올려주세요."
        });
        return;
      }
      try {
        if (kind === "channel") {
          // 채널을 명시하지 않으면 파일명으로 찾는다. 한 곳에 몰아서 올리고
          // 파일명이 채널을 결정하게 하는 것이 실제 업무 흐름에 맞다.
          // 채널은 이 정산의 브랜드 안에서만 찾는다. 브랜드를 안 가리면
          // "쿠팡" 파일이 도톤 채널에 붙어 도톤 파서로 넘어가고, 필바이츠는
          // 도톤 상품이 아니라 전 행이 미식별로 떨어진다.
          const brandChannels = (db.npb.channels || []).filter(
            (c) => npbSameBrand(c.brandId, settlement.brand)
          );
          const matches = body.channel ? [] : npbMatchChannels(brandChannels, body.fileName);
          const requested = body.channel
            ? brandChannels.find((c) => String(c.code) === String(body.channel))
            : null;
          if (body.channel && !requested) {
            sendJson(res, 400, {
              error: `${body.channel} 는 이 브랜드의 채널이 아닙니다.`
            });
            return;
          }
          const channelCode = requested?.code || matches[0]?.code || "";
          if (!channelCode) {
            sendJson(res, 400, {
              error: `파일명으로 채널을 알 수 없습니다: ${body.fileName || "(이름 없음)"}. ` +
                `채널 설정에서 그 채널의 '파일명 키워드'를 등록하거나, 아래에서 채널을 직접 고르세요.`,
              needsChannel: true,
              fileName: body.fileName || ""
            });
            return;
          }
          const uploadChannel = npbFindChannel(brandChannels, channelCode);
          // 기간으로 자르지 않는다. 어느 기준(배송완료일·구매확정일…)으로 뽑을지는
          // 내려받는 쪽에서 이미 정해서 오므로, 올라온 파일을 그대로 다 쓴다.
          // dateBasis 는 정산서에 표기만 한다.
          const parsed = await runNpbParse(body.fileBase64, body.fileName, channelCode, body.block);
          // 이 채널에서 사람이 고쳐 둔 열 매핑을 먼저 씌운다. 없으면 채널이
          // 들고 있는 기본 매핑을 쓴다 (쿠팡의 '총단가' 처럼 이름만으로는
          // 무슨 금액인지 알 수 없는 열).
          const mapKey = npbColumnMapKey(settlement.brand, channelCode);
          const columnMap = db.npb.columnMaps?.[mapKey] || uploadChannel?.columnMap || null;
          const mappedAll = npbApplyColumnMap(parsed.lines || [], columnMap);
          // 이 채널에서 빼기로 한 품목(다른 채널과 겹치는 건)을 걸러낸다.
          const excluded = [];
          const mappedLines = mappedAll.filter((line) => {
            const name = npbNormalizeName(line.raw?.sourceName || line.label || "");
            const hit = (uploadChannel?.excludeKeywords || []).some(
              (k) => k && name.includes(npbNormalizeName(k))
            );
            if (hit) excluded.push(line.raw?.sourceName || line.label || "");
            return !hit;
          });
          // 판매처 상품명을 상품표·별칭으로 맞추고 채널 규칙을 먹인다. 파서가
          // 준 줄은 money 만 들고 있어서, 그대로 검수표에 뿌리면 기준가·수량·
          // 금액이 전부 0 으로 보인다 (네이버 결제정산 파일은 수량·정가 열이
          // 아예 없다). 서버가 정산에 쓰는 값과 같은 값을 보여줘야 고칠 수 있다.
          // wooofpay 거래명세서 양식(parsed.meta.tradeDoc)이면 파일의 정산액을
          // 확정값으로 싣는다 — 명세서마다 납품단가가 달라 수수료율 계산이
          // 진실이 아니다.
          const prepared = npbPrepareChannelLines(
            db, settlement, channelCode, brandChannels, mappedLines,
            { settleFromMoney: parsed.meta?.tradeDoc === true }
          );
          const parsedLines = prepared.parsedLines;
          // 올린 표를 그대로 보관한다. 정산서 뒤에 DB) 시트로 나가야 숫자가
          // 어느 자료에서 나왔는지 대조할 수 있다. 실패해도 업로드는 계속한다 —
          // 원본 보관이 안 된다고 정산을 막을 이유는 없다.
          let rawRows = [];
          try {
            rawRows = await parseBankXlsxUpload(body.fileBase64, body.fileName);
          } catch {
            rawRows = [];
          }
          settlement.uploads[channelCode] = {
            kind,
            channel: channelCode,
            fileName: body.fileName || "",
            rawRows,
            lines: parsedLines,
            warnings: npbUploadWarnings(parsed, uploadChannel, excluded),
            // 열을 다시 고를 수 있도록 파서가 본 표 구조를 남긴다.
            layout: parsed.meta?.chosenBlock || null,
            layoutAlternatives: parsed.meta?.blocks || [],
            columnMap,
            uploadedAt: now()
          };
          // 업로드는 언제나 초안까지만이다. 올리자마자 워크시트가 바뀌면,
          // 워크시트에서 손으로 고쳐 둔 값이 파일 기준으로 되돌아간다.
          // 채널별 [반영] 을 눌러야 그 채널만 들어간다.
          settlement.uploads[channelCode].confirmed = false;
          delete settlement.uploads[channelCode].pendingRemove;
          // 내역 없다고 표시해 둔 채널에 파일이 올라오면 그 표시는 더 이상
          // 맞지 않는다.
          if (settlement.noSales) delete settlement.noSales[channelCode];
          const computed = npbRecompute(db, settlement);
          await writeDb(db);
          sendJson(res, 200, {
            kind,
            channel: channelCode,
            // 파일명이 여러 채널에 걸렸으면 무엇을 골랐고 무엇이 밀렸는지 알린다.
            alternatives: matches.slice(1).map((m) => ({ code: m.code, name: m.name })),
            rows: parsedLines,
            warnings: npbUploadWarnings(parsed, uploadChannel, excluded),
            unresolved: prepared.unresolved,
            layout: parsed.meta?.chosenBlock || null,
            layoutAlternatives: parsed.meta?.blocks || [],
            columnMap,
            entryMode: uploadChannel?.entryMode || "review",
            rollup: computed.rollup
          });
        }
      } catch (error) {
        sendJson(res, 400, { error: `파일 파싱 실패: ${error.message}` });
      }
      return;
    }

    // 올린 파일을 뺀다. 워크시트에서 실제로 빠지는 건 [반영] 을 눌렀을 때다.
    if (action === "upload" && method === "DELETE") {
      const channelCode = decodeURIComponent(url.searchParams.get("channel") || "").trim();
      const upload = settlement.uploads?.[channelCode];
      if (!upload) { sendJson(res, 404, { error: "그 채널에 올린 파일이 없습니다." }); return; }
      upload.pendingRemove = true;
      upload.confirmed = false;
      await writeDb(db);
      sendJson(res, 200, { channel: channelCode, upload });
      return;
    }

    // 올린 파일을 이번 달 정산에서 빼되 지우지는 않는다. 잘못 올렸거나 다음
    // 달 것이 섞여 온 경우, 지워 버리면 근거가 사라지고 다시 올려야 한다.
    // 그 채널 줄은 워크시트에서 걷어내고 파일은 남긴다.
    if (action === "upload-disable" && method === "POST") {
      const body = await readBody(req);
      const codes = Array.isArray(body.channels) ? body.channels.map(String) : [];
      const disabled = body.disabled !== false;
      const touched = [];
      for (const code of codes) {
        const upload = settlement.uploads?.[code];
        if (!upload) continue;
        upload.disabled = disabled;
        if (disabled) {
          settlement.lines = (settlement.lines || []).filter((line) => line.channel !== code);
          upload.confirmed = false;
        }
        touched.push(code);
      }
      if (touched.length) {
        const computed = npbRecompute(db, settlement);
        await writeDb(db);
        sendJson(res, 200, { channels: touched, disabled, rollup: computed.rollup });
        return;
      }
      sendJson(res, 200, { channels: [], disabled });
      return;
    }

    // 여러 채널의 파일을 한 번에 뺀다. 한 달 치를 다시 올릴 때 하나씩 ✕ 를
    // 누르게 하면 실수로 남겨 두기 쉽다.
    if (action === "upload-bulk-delete" && method === "POST") {
      const body = await readBody(req);
      const codes = Array.isArray(body.channels) ? body.channels.map(String) : [];
      const removed = [];
      for (const code of codes) {
        if (!settlement.uploads?.[code]) continue;
        delete settlement.uploads[code];
        settlement.lines = (settlement.lines || []).filter((line) => line.channel !== code);
        removed.push(code);
      }
      if (removed.length) {
        const computed = npbRecompute(db, settlement);
        await writeDb(db);
        sendJson(res, 200, { channels: removed, rollup: computed.rollup });
        return;
      }
      sendJson(res, 200, { channels: [] });
      return;
    }

    // 그 달에 판매가 없던 채널 표시. 빈 채널이 "미업로드"로만 보이면 파일을
    // 빠뜨린 것인지 팔린 게 없는 것인지 구분이 안 되어, 마감 때마다 다시
    // 확인하게 된다. 판매 데이터와 무관한 표시일 뿐이라 집계는 건드리지 않는다.
    if (action === "no-sales" && (method === "POST" || method === "DELETE")) {
      const channelCode = decodeURIComponent(
        url.searchParams.get("channel") || (method === "POST" ? (await readBody(req)).channel : "") || ""
      ).trim();
      if (!channelCode) { sendJson(res, 400, { error: "채널을 지정해 주세요." }); return; }
      settlement.noSales = settlement.noSales && typeof settlement.noSales === "object"
        ? settlement.noSales
        : {};
      if (method === "DELETE") {
        delete settlement.noSales[channelCode];
      } else {
        if (settlement.uploads?.[channelCode]) {
          sendJson(res, 400, { error: "이미 파일이 올라와 있습니다. 파일을 먼저 빼주세요." });
          return;
        }
        settlement.noSales[channelCode] = { markedAt: now(), markedBy: actor?.name || "" };
      }
      await writeDb(db);
      sendJson(res, 200, { channel: channelCode, noSales: settlement.noSales });
      return;
    }

    // 검수한 행을 워크시트에 반영한다. 업로드는 초안이고 여기서 확정된다.
    if (action === "confirm" && method === "POST") {
      const body = await readBody(req);
      const channelCode = String(body.channel || "").trim();
      if (!channelCode) { sendJson(res, 400, { error: "채널을 지정해 주세요." }); return; }
      const upload = settlement.uploads?.[channelCode];
      // 파일을 뺀 채널이면 그 채널 줄을 워크시트에서 걷어낸다.
      if (upload?.pendingRemove) {
        settlement.lines = (settlement.lines || []).filter((line) => line.channel !== channelCode);
        delete settlement.uploads[channelCode];
        const removed = npbRecompute(db, settlement);
        await writeDb(db);
        sendJson(res, 200, { channel: channelCode, removed: true, rows: [], rollup: removed.rollup });
        return;
      }
      // 검수표를 거치지 않는 방식은 올려 둔 초안을 그대로 쓴다.
      const draftRows = Array.isArray(body.rows) ? body.rows : (upload?.lines || []);
      // 빈 초안으로 반영하면 그 채널에 이미 있던 줄이 통째로 지워진다. 파일이
      // 한 줄도 안 읽혔을 때(상품 매칭 전) 실수로 누르는 경우가 그렇다.
      const hadLines = (settlement.lines || []).some((line) => line.channel === channelCode);
      if (!draftRows.length && hadLines) {
        sendJson(res, 400, {
          error: "이 파일에서 읽힌 품목이 없습니다. 상품 매칭을 먼저 지정해 주세요. "
            + "(워크시트에 이미 있는 내역을 지우려면 파일 옆 ✕ 로 빼신 뒤 [반영] 하세요.)"
        });
        return;
      }
      body.rows = draftRows;
      const rows = body.rows
        .filter((row) => row && !row.dropped)
        .map((row) => {
          const manual = new Set(Array.isArray(row.manualFields) ? row.manualFields : []);
          const line = { ...row, channel: channelCode, qty: number(row.qty), qtyEa: number(row.qty) };
          // 검수표의 '기준가' 는 그 판매처에서 실제로 팔린 단가다. 정가(상품표)와
          // 달라질 수 있고, 적어 넣으면 매출은 이 값으로 계산한다.
          if (row.unitPrice !== undefined && row.unitPrice !== "") {
            line.salePrice = number(row.unitPrice);
            line.unitPrice = number(row.unitPrice);
          }
          // 프로모션 할인이 붙은 행은 실제로 팔린 단가가 기준가보다 낮다.
          // 워크시트는 매출을 '기준가 x 수량' 으로 구하므로, 할인가를 여기에
          // 싣지 않으면 할인이 반영되지 않은 매출이 정산서로 간다.
          // unitPrice 는 할인 전 값 그대로 둔다 -- 다음 달에 기억해 채울 값은
          // 한 달짜리 행사가가 아니라 평소 단가여야 한다.
          if (row.salePrice !== undefined && row.salePrice !== "") {
            line.salePrice = number(row.salePrice);
          }
          line.manualFields = [...manual];
          return line;
        });
      settlement.lines = (settlement.lines || [])
        .filter((line) => line.channel !== channelCode)
        .concat(rows);
      // 확정한 기준가를 규칙에 남긴다. 다음 달 같은 코드가 올라오면 이 값이
      // 기본으로 채워지고, 파일이 다른 값을 말하면 화면에서 알려준다.
      // 한 이름이 여러 상품으로 갈리는 조합형은 단가를 하나로 못 정하므로 뺀다.
      const bySource = new Map();
      for (const row of rows) {
        const key = `${String(row.raw?.code || "").toLowerCase()}::${npbNormalizeName(row.sourceName)}`;
        bySource.set(key, bySource.has(key) ? null : row);
      }
      for (const alias of db.npb.productAliases || []) {
        if (String(alias.channel || "") !== channelCode) continue;
        const key = `${String(alias.sourceCode || "").toLowerCase()}::${npbNormalizeName(alias.sourceName)}`;
        const row = bySource.get(key);
        if (!row || row.unitPrice == null) continue;
        const price = number(row.unitPrice);
        if (price > 0 && number(alias.unitPrice) !== price) {
          alias.unitPrice = price;
          alias.unitPriceAt = now();
        }
      }
      if (settlement.uploads?.[channelCode]) {
        settlement.uploads[channelCode].lines = rows;
        settlement.uploads[channelCode].confirmed = true;
        settlement.uploads[channelCode].confirmedAt = now();
      }
      const computed = npbRecompute(db, settlement);
      await writeDb(db);
      sendJson(res, 200, {
        channel: channelCode,
        rows: settlement.lines.filter((line) => line.channel === channelCode),
        rollup: computed.rollup,
        settlement
      });
      return;
    }

    // 품목 내역 없이 채널 합계만 적는다. 우프를 거치지 않고 그쪽 사업자로 직접
    // 계산서가 나가는 거래처(스마트스토어)는 한 줄씩 맞출 실익이 없다 —
    // 정산서에도 "직접발행 (정산서 전달)" 한 줄로 나간다.
    if (action === "summary" && method === "PUT") {
      const body = await readBody(req);
      const channelCode = String(body.channel || "").trim();
      if (!channelCode) { sendJson(res, 400, { error: "채널을 지정해 주세요." }); return; }
      const listTotal = number(body.listTotal);
      const shippingTotal = number(body.shippingTotal);
      const discountTotal = number(body.discountTotal);
      // 최종결제를 직접 적지 않으면 정가 - 할인 + 배송비로 채운다.
      const saleTotal = body.saleTotal !== undefined && body.saleTotal !== ""
        ? number(body.saleTotal)
        : listTotal - discountTotal + shippingTotal;
      const hasSettle = body.settleTotal !== undefined && body.settleTotal !== "";
      const feeTotal = hasSettle ? saleTotal - number(body.settleTotal) : number(body.feeTotal);
      const line = {
        channel: channelCode,
        summary: true,
        productKey: "",
        label: String(body.label || "합계"),
        note: String(body.note || ""),
        qty: 0,
        qtyEa: 0,
        eaPerUnit: 1,
        listPrice: 0,
        feeRate: 0,
        listAmount: listTotal,
        shippingAmount: shippingTotal,
        discountAmount: discountTotal,
        saleAmount: saleTotal,
        feeAmount: feeTotal,
        // 합계 줄은 전부 사람이 적은 값이다. 파일 금액으로 덮어쓰면 안 된다.
        manualFields: ["listAmount", "saleAmount", "feeAmount"]
      };
      const empty = !listTotal && !saleTotal && !feeTotal && !shippingTotal;
      settlement.lines = (settlement.lines || [])
        .filter((item) => item.channel !== channelCode)
        .concat(empty ? [] : [line]);
      const computed = npbRecompute(db, settlement);
      await writeDb(db);
      sendJson(res, 200, { channel: channelCode, line: empty ? null : line, rollup: computed.rollup });
      return;
    }

    // 열 매핑을 고친다. 파일을 다시 올릴 필요 없이 이미 읽어 둔 숫자 열에서
    // 되짚어 계산하고, 매핑은 채널에 남아 다음 달부터 자동 적용된다.
    // 그 달의 행사 할인율. 채널이 아니라 정산에 붙는다 — 행사는 달마다 달라서
    // 채널에 두면 지난달 정산을 다시 열 때 이번 달 할인율로 계산된다.
    if (action === "promo" && method === "PUT") {
      const body = await readBody(req);
      const channelCode = String(body.channel || "").trim();
      if (!channelCode) { sendJson(res, 400, { error: "채널을 지정해 주세요." }); return; }
      // 20 처럼 퍼센트로 적어도 받는다. 1 을 넘으면 퍼센트로 본다.
      let rate = number(body.rate);
      if (rate > 1) rate /= 100;
      if (!(rate >= 0) || rate >= 1) {
        sendJson(res, 400, { error: "할인율은 0 이상 100% 미만이어야 합니다." });
        return;
      }
      if (!settlement.promoRates || typeof settlement.promoRates !== "object") {
        settlement.promoRates = {};
      }
      if (rate > 0) settlement.promoRates[channelCode] = rate;
      else delete settlement.promoRates[channelCode];
      const computed = npbRecompute(db, settlement);
      await writeDb(db);
      sendJson(res, 200, {
        channel: channelCode, rate, promoRates: settlement.promoRates,
        rollup: computed.rollup, settlement
      });
      return;
    }

    if (action === "remap" && method === "PUT") {
      const body = await readBody(req);
      const channelCode = String(body.channel || "").trim();
      if (!channelCode) { sendJson(res, 400, { error: "채널을 지정해 주세요." }); return; }
      const map = npbSanitizeColumnMap(body.map);
      const mapKey = npbColumnMapKey(settlement.brand, channelCode);
      if (!db.npb.columnMaps || typeof db.npb.columnMaps !== "object") db.npb.columnMaps = {};
      db.npb.columnMaps[mapKey] = map;
      const remapped = npbApplyColumnMap(
        (settlement.lines || []).filter((line) => line.channel === channelCode),
        map
      );
      settlement.lines = (settlement.lines || [])
        .filter((line) => line.channel !== channelCode)
        .concat(remapped);
      if (settlement.uploads?.[channelCode]) {
        settlement.uploads[channelCode].lines = remapped;
        settlement.uploads[channelCode].columnMap = map;
      }
      const computed = npbRecompute(db, settlement);
      await writeDb(db);
      sendJson(res, 200, { channel: channelCode, map, rows: remapped, rollup: computed.rollup });
      return;
    }

    // 출고내역 파일을 유형별로 올려 건수를 센다. 자동으로 센 값을 그대로 쓰되
    // 화면에서 고칠 수 있다 — 5월 자료는 송장 152건인데 정산서에는 155건으로
    // 적혀 있었다. 자동값을 강제하면 과거와 어긋난다.
    // 셀메이트 재고조회 파일로 기초재고를 채운다. 조회기준일은 파일에 적힌
    // 시각이 아니라 화면에서 사람이 정한다 — 파일을 언제 뽑았는지와 어느 시점
    // 재고로 볼지는 다르다.
    if (action === "stock-file" && method === "POST") {
      const body = await readBody(req);
      if (!body.fileBase64) { sendJson(res, 400, { error: "업로드할 파일이 없습니다." }); return; }
      const buffer = Buffer.from(String(body.fileBase64).split(",").pop() || "", "base64");
      // 셀메이트는 UTF-8 로도 EUC-KR 로도 내보낸다. 깨지면 한 번 더 시도한다.
      let text = new TextDecoder("utf-8").decode(buffer);
      if (text.includes("�")) text = new TextDecoder("euc-kr").decode(buffer);
      const { items, warnings } = npbParseStockCsv(text);
      if (!items.length) {
        sendJson(res, 400, { error: warnings[0] || "재고 행을 읽지 못했습니다.", warnings });
        return;
      }
      const brandProducts = (db.npb.products || []).filter(
        (p) => npbSameBrand(p.brandId, settlement.brand) && p.active !== false
      );
      const byBarcode = new Map(
        brandProducts.filter((p) => p.barcode).map((p) => [String(p.barcode).replace(/\D/g, ""), p])
      );
      const stored = new Map(
        (settlement.inventory || []).map((r) => [String(r.productKey || r.productId || ""), r])
      );
      const matched = [];
      const unmatched = [];
      for (const item of items) {
        const product = byBarcode.get(item.barcode);
        if (!product) { unmatched.push(item); continue; }
        const row = stored.get(product.id) || { productKey: product.id, name: product.name };
        row.opening = item.stock;
        stored.set(product.id, row);
        matched.push({ productKey: product.id, name: product.name, opening: item.stock });
      }
      settlement.inventory = brandProducts
        .map((p) => stored.get(p.id))
        .filter(Boolean);
      settlement.stockFile = {
        fileName: String(body.fileName || ""),
        asOf: String(body.asOf || "").slice(0, 10),
        rowCount: items.length,
        matched: matched.length,
        uploadedAt: now()
      };
      const computed = npbRecompute(db, settlement);
      await writeDb(db);
      sendJson(res, 200, {
        matched, unmatched, warnings,
        stockFile: settlement.stockFile,
        inventory: settlement.inventory,
        rollup: computed.rollup,
        settlement
      });
      return;
    }

    // 셀메이트 입출고내역(stk_inoutList) 또는 출고상세(ord_ordList)로 당월
    // 입고·출고 수량을 채운다. 파일은 CSV 와 엑셀(.xls/.xlsx) 둘 다 받는다 —
    // 셀메이트에서 내려받으면 .xls 로 오는데 CSV 만 받아서 올릴 수가 없었다.
    // 가격 칸(원가·판매단가 등)은 쓰지 않는다 — 수량만 상품에 매칭한다.
    if (action === "inout-file" && method === "POST") {
      const body = await readBody(req);
      if (!body.fileBase64) { sendJson(res, 400, { error: "업로드할 파일이 없습니다." }); return; }
      const base64 = String(body.fileBase64).split(",").pop() || "";
      const buffer = Buffer.from(base64, "base64");
      let objects;
      if (npbIsSpreadsheetUpload(body.fileName, buffer)) {
        // 확장자가 틀려도(.csv 로 이름만 바뀐 엑셀) 내용 서명대로 읽는다.
        const head = buffer.subarray(0, 4).toString("hex");
        const ext = head === "d0cf11e0" ? ".xls" : head === "504b0304" ? ".xlsx" : path.extname(String(body.fileName || ""));
        try {
          objects = await parseBankXlsxUpload(base64, `upload${ext}`);
        } catch (error) {
          console.error("[npb] inout-file spreadsheet parse failed:", error.message);
          sendJson(res, 400, { error: "엑셀 파일을 읽지 못했습니다. 셀메이트에서 받은 원본 파일인지 확인하세요." });
          return;
        }
      } else {
        let text = new TextDecoder("utf-8").decode(buffer);
        if (text.includes("�")) text = new TextDecoder("euc-kr").decode(buffer);
        const csvRows = parseCsv(text).filter((r) => r.some((c) => String(c || "").trim()));
        const header = (csvRows[0] || []).map((c) => String(c || "").trim());
        objects = csvRows.slice(1).map((r) => {
          const obj = {};
          header.forEach((name, i) => { if (name) obj[name] = r[i]; });
          return obj;
        });
      }
      objects = (objects || []).filter((row) => row && Object.values(row).some((v) => String(v ?? "").trim()));
      if (!objects.length) { sendJson(res, 400, { error: "입출고 행을 읽지 못했습니다." }); return; }
      // 파일에 다른 달 날짜가 섞이면 그 달 수량까지 더해진다. 정산월 행만 쓰고
      // 몇 건을 걸렀는지 알려준다.
      const month = String(settlement.periodMonth || "");
      // 출고상세에서 출고일시가 비면 아직 안 나간 주문이다 — 재고에서 빼지 않는다.
      const isOrderDetail = (row) => row["재고매칭(1)주문수량"] !== undefined;
      const unshipped = objects.filter((row) => isOrderDetail(row) && !npbLogisticsRowMonth(row)).length;
      const inMonth = objects.filter((row) => {
        const day = npbLogisticsRowMonth(row);
        if (!day) return !isOrderDetail(row);
        return !month || day === month;
      });
      const skipped = objects.length - inMonth.length - unshipped;
      const brandProducts = (db.npb.products || []).filter(
        (p) => npbSameBrand(p.brandId, settlement.brand) && p.active !== false
      );
      const derived = npbInventoryFromLogistics(inMonth, brandProducts);
      const priorRows = new Map((settlement.inventory || []).map((r) => [r.productKey, r]));
      // 기초재고 파일을 아직 안 올린 달은 전월 기말을 기초로 이월한다.
      const carried = npbPriorClosing(db, settlement);
      settlement.inventory = brandProducts.map((p) => {
        const kept = priorRows.get(p.id) || {};
        const t = derived.totals.get(p.id) || { inbound: 0, outbound: 0 };
        const open = kept.opening != null ? number(kept.opening) : number(carried.get(p.id));
        const nonSale = number(kept.nonSale);
        return {
          productKey: p.id,
          name: p.name,
          opening: open,
          inbound: t.inbound,
          outbound: t.outbound,
          sold: npbSoldPieces(settlement, p.id),
          nonSale,
          closing: open + t.inbound - t.outbound
        };
      });
      settlement.inoutFile = {
        fileName: String(body.fileName || ""),
        rowCount: inMonth.length,
        matched: derived.totals.size,
        uploadedAt: now(),
        // 정산서의 DB)입출고목록 시트에 이 행들을 그대로 싣는다. 집계만 남기면
        // 받는 쪽이 입고·출고 수량의 근거를 따라갈 수 없다.
        rows: inMonth.slice(0, 5000)
      };
      const warnings = [];
      if (skipped) warnings.push(`정산월(${month}) 밖 날짜 ${skipped}행은 제외했습니다.`);
      if (unshipped) warnings.push(`출고일시가 없는(미출고) 주문 ${unshipped}행은 제외했습니다.`);
      if (derived.unmatched.length) {
        warnings.push(`상품을 알 수 없는 항목 ${derived.unmatched.length}건: ${derived.unmatched.slice(0, 3).join(", ")}`);
      }
      const computed = npbRecompute(db, settlement);
      await writeDb(db);
      sendJson(res, 200, {
        warnings,
        inoutFile: settlement.inoutFile,
        inventory: settlement.inventory,
        rollup: computed.rollup,
        settlement
      });
      return;
    }

    // 조회기준일만 고칠 때. 파일을 다시 올릴 필요는 없다.
    if (action === "stock-asof" && method === "PUT") {
      const body = await readBody(req);
      const asOf = String(body.asOf || "").slice(0, 10);
      if (!settlement.stockFile || typeof settlement.stockFile !== "object") {
        settlement.stockFile = { fileName: "", rowCount: 0, matched: 0 };
      }
      settlement.stockFile.asOf = asOf;
      await writeDb(db);
      sendJson(res, 200, { stockFile: settlement.stockFile });
      return;
    }

    if (action === "shipping-file" && method === "POST") {
      const body = await readBody(req);
      const shipType = String(body.shipType || "").trim();
      if (!shipType) { sendJson(res, 400, { error: "출고 유형을 지정해 주세요." }); return; }
      if (!body.fileBase64) { sendJson(res, 400, { error: "업로드할 파일이 없습니다." }); return; }
      try {
        const rows = await parseBankXlsxUpload(body.fileBase64, body.fileName);
        const counted = npbCountShipments(rows);
        if (!settlement.shipFiles || typeof settlement.shipFiles !== "object") settlement.shipFiles = {};
        settlement.shipFiles[shipType] = {
          shipType,
          fileName: body.fileName || "",
          rowCount: counted.rowCount,
          autoCount: counted.count,
          basis: counted.basis,
          basisLabel: counted.basisLabel,
          // 청구서 뒷장에 올린 파일을 그대로 싣는다. 건수만 남기면 무엇을 세서
          // 그 숫자가 나왔는지 확인할 방법이 없다.
          rows: Array.isArray(rows) ? rows : [],
          uploadedAt: now()
        };
        const counts = { ...(settlement.logistics?.counts || {}) };
        const setCount = (key, count) => {
          const prev = counts[key];
          const entry = prev && typeof prev === "object" ? { ...prev } : { count: number(prev) };
          entry.count = count;
          counts[key] = entry;
        };
        setCount(shipType, counted.count);
        // 이 파일에서 함께 세는 항목(박스단위·합포비)이 있는 기준이면 송장
        // 단위로 다시 센다. 일반 택배 건수도 박스단위 송장을 뺀 값이 된다.
        const bases = npbBases(db, settlement);
        const derived = (bases.costConfig.shipTypes || []).filter((t) => t.source === shipType);
        const warnings = [];
        if (derived.length) {
          const parcel = npbCountParcels(rows, bases.products, bases.costConfig.boxUnits,
            String(settlement.periodMonth || ""));
          setCount(shipType, parcel.parcels);
          for (const t of derived) {
            if (t.key.endsWith("_box")) setCount(t.key, parcel.boxes);
            if (t.key.endsWith("_bundle")) setCount(t.key, parcel.extraUnits);
          }
          settlement.shipFiles[shipType].parcelCount = parcel;
          if (parcel.skippedOtherMonth) {
            warnings.push(`정산월(${settlement.periodMonth}) 밖 출고 ${parcel.skippedOtherMonth}행은 제외했습니다.`);
          }
          if (parcel.skippedUnshipped) {
            warnings.push(`송장번호·출고일시가 없는(미출고) ${parcel.skippedUnshipped}행은 제외했습니다.`);
          }
          if (parcel.unmatched.length) {
            warnings.push(`상품을 알 수 없어 합포 수량에서 빠진 항목 ${parcel.unmatched.length}건: ${parcel.unmatched.slice(0, 3).join(", ")}`);
          }
        }
        const computed = npbRecompute(db, settlement, { logistics: { counts } });
        await writeDb(db);
        sendJson(res, 200, {
          shipType,
          warnings,
          file: settlement.shipFiles[shipType],
          logistics: computed.logistics,
          rollup: computed.rollup
        });
      } catch (error) {
        sendJson(res, 400, { error: `파일 파싱 실패: ${error.message}` });
      }
      return;
    }

    // 실비 청구서를 만든다. 정산과 분리해 따로 발행하고 입금을 확인한다.
    if (action === "invoice" && method === "POST") {
      const body = await readBody(req);
      const type = String(body.type || "").trim();
      if (!NPB_INVOICE_TYPES[type]) { sendJson(res, 400, { error: "청구 유형이 올바르지 않습니다." }); return; }
      let invoice;
      try {
        invoice = npbBuildInvoice(db, settlement, type);
      } catch (error) {
        sendJson(res, 400, { error: error.message });
        return;
      }
      if (!invoice.items.length) {
        sendJson(res, 400, {
          error: type === "logistics"
            ? "출고 실비가 0원입니다. 출고내역을 먼저 올려 주세요."
            : "광고비가 없습니다. 광고비 시트를 먼저 불러오세요."
        });
        return;
      }
      if (!Array.isArray(db.npb.invoices)) db.npb.invoices = [];
      // 같은 정산 월의 같은 유형은 다시 만들면 갈아끼운다 — 청구서가 중복
      // 발행되는 것보다 최신 하나만 남는 편이 안전하다. 입금 표시는 이어받는다.
      const priorIndex = db.npb.invoices.findIndex(
        (item) => item.settlementKey === settlement.key && item.type === type
      );
      if (priorIndex >= 0) {
        const prior = db.npb.invoices[priorIndex];
        invoice.id = prior.id;
        invoice.paidAt = prior.paidAt || "";
        invoice.paidAmount = number(prior.paidAmount);
        invoice.note = prior.note || "";
        db.npb.invoices[priorIndex] = invoice;
      } else {
        db.npb.invoices.push(invoice);
        pushEvidence([{ cat: "청구서", partner: invoice.businessName || invoice.brandName || "", amount: Number(invoice.total || 0), memo: invoice.title || "" }], actor.name || "", { type: "npbInvoice", id: invoice.id });
      }
      await writeDb(db);
      sendJson(res, 200, { invoice });
      return;
    }

    // 파일이 없는 채널(자료가 이미지·구두로 오는 곳)을 손으로 채운다.
    if (action === "manual-lines" && method === "PUT") {
      const body = await readBody(req);
      const channelCode = String(body.channel || "").trim();
      if (!channelCode) { sendJson(res, 400, { error: "채널을 지정해 주세요." }); return; }
      if (!Array.isArray(body.lines)) { sendJson(res, 400, { error: "lines 배열이 필요합니다." }); return; }
      const lines = body.lines
        .filter((line) => line && (line.productKey || line.label))
        .map((line) => ({
          channel: channelCode,
          productKey: String(line.productKey || ""),
          label: String(line.label || ""),
          tier: String(line.tier || ""),
          qty: number(line.qty),
          qtyEa: number(line.qty),
          manualEntry: true,
          money: {
            list: line.listAmount != null ? number(line.listAmount) : undefined,
            sale: line.saleAmount != null ? number(line.saleAmount) : undefined,
            discount: line.discountAmount != null ? number(line.discountAmount) : undefined,
            shipping: line.shippingAmount != null ? number(line.shippingAmount) : undefined,
            fee: line.feeAmount != null ? number(line.feeAmount) : undefined,
            settle: line.settleAmount != null ? number(line.settleAmount) : undefined
          }
        }));
      settlement.lines = (settlement.lines || [])
        .filter((line) => line.channel !== channelCode)
        .concat(lines);
      settlement.uploads[channelCode] = {
        kind: "manual",
        channel: channelCode,
        fileName: "(수기 입력)",
        lines,
        warnings: [],
        uploadedAt: now()
      };
      const computed = npbRecompute(db, settlement);
      await writeDb(db);
      sendJson(res, 200, { channel: channelCode, rows: lines, rollup: computed.rollup });
      return;
    }

    if (action === "lines" && method === "PUT") {
      const body = await readBody(req);
      if (!Array.isArray(body.lines)) { sendJson(res, 400, { error: "lines 배열이 필요합니다." }); return; }
      settlement.lines = body.lines;
      settlement.updatedAt = now();
      await writeDb(db);
      sendJson(res, 200, { settlement });
      return;
    }

    // 광고비 조회. 시트를 읽어 그 달 집행분만 추린다.
    if (action === "adcost" && method === "GET") {
      const brand = npbGetBrand(db, settlement.brand);
      const sheetUrl = brand?.costConfig?.adCostSheetUrl || "";
      const csvUrl = npbAdCostCsvUrl(sheetUrl);
      if (!csvUrl) {
        sendJson(res, 200, { items: [], total: 0, sheetUrl, note: "광고비 시트가 설정되지 않았습니다." });
        return;
      }
      try {
        const response = await fetch(csvUrl, { redirect: "follow" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        // 로그인 페이지가 오면 시트가 비공개다.
        if (/<html/i.test(text.slice(0, 200))) {
          throw new Error("시트를 읽을 수 없습니다. '링크가 있는 모든 사용자'로 공유해 주세요.");
        }
        const parsed = npbParseAdCost(text, settlement.periodMonth);
        settlement.adCost = { ...parsed, sheetUrl, fetchedAt: now() };
        await writeDb(db);
        sendJson(res, 200, { ...parsed, sheetUrl });
      } catch (error) {
        sendJson(res, 502, { error: `광고비 시트 조회 실패: ${error.message}`, sheetUrl });
      }
      return;
    }

    if (action === "compute" && method === "POST") {
      const body = await readBody(req);
      const result = npbRecompute(db, settlement, body);
      await writeDb(db);
      sendJson(res, 200, result);
      return;
    }

    // 재고 저장·확정. 기말은 저장하지 않는다 — 기초+입고−출고 로 언제든 나오고,
    // 따로 담아 두면 셋과 어긋난 값이 남는다.
    if (action === "inventory" && method === "PUT") {
      const body = await readBody(req);
      if (!Array.isArray(body.inventory)) {
        sendJson(res, 400, { error: "inventory 배열이 필요합니다." });
        return;
      }
      settlement.inventory = body.inventory
        .filter((row) => row && (row.productKey || row.productId))
        .map((row) => ({
          productKey: String(row.productKey || row.productId),
          name: String(row.name || ""),
          opening: number(row.opening),
          inbound: number(row.inbound),
          outbound: number(row.outbound)
        }));
      if (body.confirm) settlement.inventoryConfirmedAt = now();
      settlement.updatedAt = now();
      await writeDb(db);
      sendJson(res, 200, {
        inventory: settlement.inventory,
        inventoryConfirmedAt: settlement.inventoryConfirmedAt || "",
        settlement
      });
      return;
    }

    // 실비 건수 저장 = 확정. 화면의 "건수 저장" 이 여기로 온다.
    if (action === "logistics" && method === "PUT") {
      const body = await readBody(req);
      const counts = body.counts && typeof body.counts === "object" ? body.counts : {};
      const computed = npbRecompute(db, settlement, { logistics: { counts } });
      if (body.confirm) settlement.logisticsConfirmedAt = now();
      settlement.updatedAt = now();
      await writeDb(db);
      sendJson(res, 200, {
        logistics: settlement.logistics,
        logisticsConfirmedAt: settlement.logisticsConfirmedAt || "",
        rollup: computed.rollup,
        settlement
      });
      return;
    }

    if (action === "profit-split" && method === "PUT") {
      const body = await readBody(req);
      const parties = body.parties || body.profitSplit;
      if (!Array.isArray(parties)) { sendJson(res, 400, { error: "parties 배열이 필요합니다." }); return; }
      settlement.parties = parties;
      if (settlement.rollup) {
        settlement.profitSplit = npbComputeProfitSplit(settlement.rollup.profit, parties);
      }
      settlement.updatedAt = now();
      await writeDb(db);
      sendJson(res, 200, { parties: settlement.parties, profitSplit: settlement.profitSplit });
      return;
    }

    if (action === "finalize" && method === "POST") {
      // 확정 시점의 기준(실비 단가·채널 수수료·상품표 정가)을 떠 둔다. 이후
      // 설정을 바꿔도 이 달의 금액은 달라지지 않는다 — 이미 보낸 정산서와
      // 화면이 갈리는 것이 가장 나쁜 결과다.
      //
      // 순서가 중요하다: 기준을 먼저 박고 그 기준으로 한 번 다시 계산해야,
      // 저장된 숫자가 스냅샷으로 계산한 결과와 정확히 같아진다.
      settlement.bases = npbSnapshotBases(db, settlement);
      settlement.status = "final";
      settlement.issuedAt = now();
      const finalized = npbRecompute(db, settlement);
      settlement.updatedAt = now();
      await writeDb(db);
      sendJson(res, 200, { settlement, rollup: finalized.rollup });
      return;
    }

    // 확정을 풀면 다시 지금의 기준으로 계산된다. 떠 둔 기준은 지워야 한다 —
    // 남겨 두면 설정을 고쳐도 반영이 안 되는 이유를 알 수 없다.
    if (action === "reopen" && method === "POST") {
      settlement.status = "draft";
      delete settlement.bases;
      delete settlement.issuedAt;
      const reopened = npbRecompute(db, settlement);
      settlement.updatedAt = now();
      await writeDb(db);
      sendJson(res, 200, { settlement, rollup: reopened.rollup });
      return;
    }

    if (action === "xlsx" && method === "GET") {
      try {
        const xlsxBrand = npbGetBrand(db, settlement.brand);
        // 브랜드마다 정산서 양식이 다르다. 도톤 생성기는 정답지와 맞춰 둔
        // 코드라 그대로 두고, 픽키 계열은 자기 양식으로 낸다.
        const picky = xlsxBrand?.settlementLayout === "picky";
        const buffer = picky
          ? await generatePickyXlsx(npbBuildPickySpec(db, settlement))
          : await generateNpbXlsx(npbBuildXlsxSpec(db, settlement));
        const fileName = picky
          ? `종합_(${xlsxBrand?.businessName || ""})우프_${settlement.periodMonth} ${xlsxBrand?.productLine || xlsxBrand?.name || ""} 세부판매내역.xlsx`
          : `(도톤) ${settlement.key}.xlsx`;
        sendBuffer(res, 200, buffer,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          { "content-disposition": contentDisposition(fileName) });
      } catch (error) {
        sendJson(res, 500, { error: `정산서 생성 실패: ${error.message}` });
      }
      return;
    }

    sendJson(res, 404, { error: "API를 찾을 수 없습니다." });
    return;
  }

  if (pathname === "/api/partners" && method === "GET") {
    const category = url.searchParams.get("category") || "";
    const rows = (db.partners || [])
      .filter((item) => !category || item.category === category)
      .slice()
      .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ko"));
    sendJson(res, 200, { partners: rows });
    return;
  }

  if (pathname === "/api/partners" && method === "POST") {
    const body = await readBody(req);
    const name = String(body.name || "").trim();
    if (!name) {
      sendJson(res, 400, { error: "거래처명은 필수입니다." });
      return;
    }
    const partner = {
      id: id("partner"),
      category: partnerCategories.has(body.category) ? body.category : "production",
      name,
      businessName: String(body.businessName || "").trim(),
      businessNumber: String(body.businessNumber || "").trim(),
      representativeName: String(body.representativeName || "").trim(),
      address: String(body.address || "").trim(),
      invoiceEmail: String(body.invoiceEmail || "").trim(),
      bankName: String(body.bankName || "").trim(),
      bankAccount: String(body.bankAccount || "").trim(),
      depositorName: String(body.depositorName || "").trim(),
      orderMethod: String(body.orderMethod || "").trim(),
      invoiceTiming: String(body.invoiceTiming || "").trim(),
      // 발주서 단가를 공급가(부가세 별도) 기준으로 쓸지, 부가세 포함가
      // 기준으로 쓸지의 이 거래처 기본값 — 문서 작성 시 자동 선택되고
      // 문서별로 바꿀 수 있다.
      priceMode: body.priceMode === "gross" ? "gross" : "supply",
      paymentTiming: PAYMENT_TIMINGS[body.paymentTiming] ? body.paymentTiming : "",
      contactName: String(body.contactName || "").trim(),
      contactPhone: String(body.contactPhone || "").trim(),
      contactEmail: String(body.contactEmail || "").trim(),
      note: String(body.note || "").trim(),
      attachments: Array.isArray(body.attachments)
        ? body.attachments.map((item) => String(item || "").trim()).filter(Boolean)
        : [],
      isActive: body.isActive !== false && body.isActive !== "false",
      createdAt: now(),
      updatedAt: now()
    };
    applyPartnerExtras(partner, body);
    db.partners.unshift(partner);
    addAudit(db, actor, "create", "partner", partner.id, `${partner.name} 거래처 생성`, null, partner);
    await writeDb(db);
    sendJson(res, 201, { partner });
    return;
  }

  // --- v2 거래처(사업자) 허브: 한 사업자와 이어진 모든 것 ----------------------------
  // 사업자와 브랜드는 다른 칸이다(사업구조 지침). 브랜드는 사업자번호가 같거나 사람이 이어 둔 것(brand.entityPartnerId).
  const hubMatch = pathname.match(/^\/api\/partners\/([^/]+)\/hub$/);
  if (hubMatch && method === "GET") {
    if (!can(actor, "procurement", "view") && !can(actor, "sales", "view") && !can(actor, "stock", "view")) { sendJson(res, 403, { error: "거래처를 볼 권한이 없습니다." }); return; }
    const partner = db.partners.find((x) => x.id === decodeURIComponent(hubMatch[1]));
    if (!partner) { sendJson(res, 404, { error: "거래처를 찾을 수 없습니다." }); return; }
    const dig = (v) => String(v || "").replace(/\D/g, "");
    const biz = dig(partner.businessNumber);
    const nameKey = (v) => String(v || "").replace(/주식회사|㈜|\(주\)|\s/g, "").toLowerCase();
    const brands = db.brands.filter((b) => b.entityPartnerId === partner.id || (biz && dig(b.businessNumber) === biz))
      .map((b) => ({ id: b.id, code: b.code || "", name: b.name, settlementType: b.settlementType, linked: b.entityPartnerId === partner.id ? "manual" : "bizno",
        receivableRemaining: brandSummary(db, b.id).receivableRemaining, hasReceivable: !!b.hasReceivable }));
    const docs = (db.purchaseOrders || []).filter((po) => po.partnerId === partner.id)
      .map((po) => ({ id: po.id, docNo: po.docNo, docType: po.docType, date: po.orderDate || String(po.createdAt || "").slice(0, 10), total: po.total, title: (po.lineItems || [])[0]?.itemName || "" }))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const [salesOrders, pays, bills, prodPays, prodAdjs, plan] = await Promise.all([erp.list("salesOrders").catch(() => []), erp.list("payments").catch(() => []),
      erp.list("prodBills"), erp.list("prodPayments"), erp.list("prodAdjustments"), erp.get("rehabPlan", "current")]);
    const so = salesOrders.filter((o) => o.partnerId === partner.id).map((o) => ({ id: o.id, code: o.code, date: o.orderDate, title: o.title, total: o.total, stage: sales.deriveStage(o), remaining: sales.remaining(o) }))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const pk = nameKey(partner.name);
    const pr = pays.filter((x) => x.sourcePartnerId === partner.id || (pk && nameKey(x.payeeName) === pk))
      .map((x) => ({ id: x.id, code: x.code, title: x.title, amount: x.amount, status: x.status, dueDate: x.dueDate || "" }));
    const mine = (l) => l.filter((x) => x.partnerId === partner.id);
    const prodBills = mine(bills);
    const prodSummary = prodBills.length ? production.partnerSummary({ bills: prodBills, payments: mine(prodPays), adjustments: mine(prodAdjs) }, kstToday()) : null;
    const channels = (db.salesChannels || []).filter((c) => c.partnerId === partner.id).map((c) => ({ id: c.id, code: c.code || "", name: c.name }));
    const materials = (db.materials || []).filter((m) => m.partnerId === partner.id).map((m) => ({ id: m.id, code: m.code || "", name: m.itemName }));
    const creditor = plan ? legacy.matchCreditor({ name: partner.name, businessName: partner.businessName, depositorName: partner.depositorName }, plan.creditors || []) : null;
    // 거래처 잔액 한눈에(이카운트 '거래처별 채권·채무 잔액'): 받을 돈 = 판매 미수, 줄 돈 = 생산비 미지급 + 처리 전 지급요청.
    const openPay = pr.filter((x) => ["requested", "confirmed", "awaiting_approval", "on_hold"].includes(x.status));
    const balance = {
      receivable: so.filter((o) => o.stage !== "cancelled").reduce((s, o) => s + Number(o.remaining || 0), 0),
      receivableOverdue: salesOrders.filter((o) => o.partnerId === partner.id && o.dueDate && o.dueDate < kstToday() && sales.remaining(o) > 0 && sales.deriveStage(o) !== "cancelled").reduce((s, o) => s + sales.remaining(o), 0),
      productionUnpaid: prodSummary ? Number(prodSummary.balance || 0) : 0,
      openPayments: openPay.reduce((s, x) => s + Number(x.amount || 0), 0), openPaymentCount: openPay.length,
      brandClaims: brands.reduce((s, b) => s + (b.hasReceivable ? Number(b.receivableRemaining || 0) : 0), 0)
    };
    const nameSet = new Set([partner.name, partner.businessName, ...(partner.aliases || [])].map(notionArchive.normName).filter(Boolean));
    const notionRows = (await erp.list("notionPayments")).filter((r) => nameSet.has(notionArchive.normName(r.vendorName)));
    const notionSummary = { count: notionRows.length, total: notionRows.reduce((s2, r) => s2 + Number(r.amount || 0), 0),
      first: notionRows.map((r) => r.createdAt).sort()[0] || "", last: notionRows.map((r) => r.createdAt).sort().pop() || "" };
    sendJson(res, 200, { partner, brands, docs, salesOrders: so, payments: pr, production: prodSummary, channels, materials, balance, notion: notionSummary, roleLabels: PARTNER_ROLES,
      mergeTargets: db.partners.filter((x) => x.id !== partner.id).map((x) => ({ id: x.id, name: x.name, code: x.code || "", isActive: x.isActive !== false })),
      rehab: creditor ? { creditor: creditor.creditor, cat: creditor.cat, total: creditor.total, cash: creditor.cash } : null,
      linkableBrands: db.brands.filter((b) => (b.type || "brand") === "brand" && !brands.some((x) => x.id === b.id)).map((b) => ({ id: b.id, name: b.name, code: b.code || "" })) });
    return;
  }
  const hubLink = pathname.match(/^\/api\/partners\/([^/]+)\/brands$/);
  if (hubLink && method === "POST") {
    if (!can(actor, "procurement", "edit") && actor.role !== "owner") { sendJson(res, 403, { error: "연결할 권한이 없습니다." }); return; }
    const body = await readBody(req);
    const partner = db.partners.find((x) => x.id === decodeURIComponent(hubLink[1]));
    const brand = db.brands.find((b) => b.id === body.brandId);
    if (!partner || !brand) { sendJson(res, 404, { error: "거래처나 브랜드가 없습니다." }); return; }
    const before = { entityPartnerId: brand.entityPartnerId || "" };
    brand.entityPartnerId = body.unlink ? "" : partner.id;
    brand.updatedAt = now();
    addAudit(db, actor, "update", "brand", brand.id, `${brand.name} ${body.unlink ? "사업자 연결 해제" : `사업자 '${partner.name}'에 연결`}`, before, { entityPartnerId: brand.entityPartnerId });
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  // 거래처 분류·발주방식·증빙구분 목록. 추가는 거래처 수정 권한자.
  if (pathname === "/api/partner-options" && method === "GET") { sendJson(res, 200, await partnerOptions()); return; }
  if (pathname === "/api/partner-options" && method === "POST") {
    if (!can(actor, "procurement", "edit")) { sendJson(res, 403, { error: "목록을 바꿀 권한이 없습니다." }); return; }
    const body = await readBody(req);
    const value = String(body.value || "").trim().slice(0, 40);
    if (!value) { sendJson(res, 400, { error: "추가할 이름을 적으세요." }); return; }
    const saved = (await erp.get("settings", "partnerOptions")) || { id: "partnerOptions", sub: {} };
    if (body.list === "sub") {
      if (!PARTNER_ROLES[body.role]) { sendJson(res, 400, { error: "1차 분류를 고르세요." }); return; }
      saved.sub = saved.sub || {};
      saved.sub[body.role] = [...new Set([...(saved.sub[body.role] || []), value])];
    } else if (["orderMethods", "evidenceTypes"].includes(body.list)) {
      saved[body.list] = [...new Set([...(saved[body.list] || []), value])];
    } else { sendJson(res, 400, { error: "없는 목록입니다." }); return; }
    await erp.put("settings", { ...saved, id: "partnerOptions" });
    sendJson(res, 200, await partnerOptions());
    return;
  }

  // 거래처 합치기: from → into. 모든 연결(브랜드·발주서·원부자재·판매처·입금계좌·생산비·판매주문·지급요청)을 옮기고
  // from 의 이름·사업자번호는 into 의 별칭·이력으로 남긴 뒤 from 을 지운다.
  const mergeMatch = pathname.match(/^\/api\/partners\/([^/]+)\/merge$/);
  if (mergeMatch && method === "POST") {
    if (!can(actor, "procurement", "edit")) { sendJson(res, 403, { error: "거래처를 합칠 권한이 없습니다." }); return; }
    const body = await readBody(req);
    const from = db.partners.find((x) => x.id === decodeURIComponent(mergeMatch[1]));
    const into = db.partners.find((x) => x.id === String(body.intoId || ""));
    if (!from || !into || from.id === into.id) { sendJson(res, 400, { error: "합칠 두 거래처를 고르세요." }); return; }
    const moved = {};
    const bump = (k, n = 1) => { moved[k] = (moved[k] || 0) + n; };
    for (const b of db.brands) if (b.entityPartnerId === from.id) { b.entityPartnerId = into.id; bump("브랜드"); }
    for (const po of db.purchaseOrders || []) {
      if (po.partnerId === from.id) { po.partnerId = into.id; bump("명세서·발주서"); }
      if (po.issuerPartnerId === from.id) { po.issuerPartnerId = into.id; bump("발행자"); }
    }
    for (const m of db.materials || []) if (m.partnerId === from.id) { m.partnerId = into.id; bump("원부자재"); }
    for (const c of db.salesChannels || []) if (c.partnerId === from.id) { c.partnerId = into.id; bump("판매처"); }
    for (const a of db.transferAccounts || []) if (a.partnerId === from.id) { a.partnerId = into.id; bump("입금계좌"); }
    for (const [col, key] of [["prodBills", "partnerId"], ["prodPayments", "partnerId"], ["prodAdjustments", "partnerId"], ["prodDetails", "partnerId"], ["prodRates", "partnerId"], ["salesOrders", "partnerId"], ["payments", "sourcePartnerId"]]) {
      for (const r of await erp.list(col).catch(() => [])) {
        if (r[key] !== from.id) continue;
        await erp.put(col, { ...r, [key]: into.id, ...(r.partnerName ? { partnerName: into.name } : {}) });
        bump(col);
      }
    }
    into.aliases = [...new Set([...(into.aliases || []), from.name, from.businessName, ...(from.aliases || [])].filter((x) => x && x !== into.name))];
    into.history = [...(into.history || []), { at: now(), by: actor.name || "", merged: { name: from.name, businessNumber: from.businessNumber || "", id: from.id } }].slice(-50);
    into.roles = [...new Set([...(into.roles || []), ...(from.roles || [])])];
    into.subRoles = [...new Set([...(into.subRoles || []), ...(from.subRoles || [])])];
    for (const k of ["businessNumber", "bankName", "bankAccount", "depositorName", "invoiceEmail", "contactName", "contactPhone", "contactEmail", "address", "representativeName"]) if (!into[k] && from[k]) into[k] = from[k];
    db.partners = db.partners.filter((x) => x.id !== from.id);
    into.updatedAt = now();
    addAudit(db, actor, "update", "partner", into.id, `거래처 합치기: ${from.name} → ${into.name} (${Object.entries(moved).map(([k, n]) => `${k} ${n}`).join(", ") || "옮길 기록 없음"})`, from, into);
    await writeDb(db);
    sendJson(res, 200, { partner: into, moved });
    return;
  }

  // 노션 아카이브: 결제업무·세금계산서 요청 검색, 가져오기(대표).
  if (pathname === "/api/archive/notion" && method === "GET") {
    if (!(actor.role === "owner" || can(actor, "payments", "view") || can(actor, "procurement", "view"))) { sendJson(res, 403, { error: "볼 권한이 없습니다." }); return; }
    const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
    const partnerId = url.searchParams.get("partnerId") || "";
    const year = url.searchParams.get("year") || "";
    const kind = url.searchParams.get("kind") || "payments";
    const partner = partnerId ? db.partners.find((x) => x.id === partnerId) : null;
    const names = partner ? new Set([partner.name, partner.businessName, ...(partner.aliases || [])].map(notionArchive.normName).filter(Boolean)) : null;
    const list = await erp.list(kind === "invoices" ? "notionInvoices" : "notionPayments");
    const hit = list.filter((r) => {
      if (year && !String(r.createdAt || r.issuedAt || "").startsWith(year)) return false;
      if (names && !names.has(notionArchive.normName(r.vendorName || r.partnerName))) return false;
      if (q && !`${r.title} ${r.vendorName || r.partnerName} ${r.holder || ""} ${r.category || ""} ${r.midCategory || ""} ${r.subCategory || ""} ${r.orderNo || ""} ${r.amount}`.toLowerCase().includes(q)) return false;
      return true;
    }).sort((a, b) => String(b.createdAt || b.issuedAt).localeCompare(String(a.createdAt || a.issuedAt)));
    const total = hit.reduce((s2, r) => s2 + Number(r.amount || 0), 0);
    sendJson(res, 200, { kind, count: hit.length, total, rows: hit.slice(0, 300), years: [...new Set(list.map((r) => String(r.createdAt || r.issuedAt || "").slice(0, 4)).filter(Boolean))].sort().reverse(), imported: list.length });
    return;
  }
  if (pathname === "/api/archive/notion/import" && method === "POST") {
    if (actor.role !== "owner") { sendJson(res, 403, { error: "대표만 가져올 수 있습니다." }); return; }
    const body = await readBody(req);
    const f = body.files || {};
    const payments = f.payments ? notionArchive.archivePayments(notionArchive.parseCsv(f.payments)) : [];
    const invoices = f.invoices ? notionArchive.archiveInvoices(notionArchive.parseCsv(f.invoices)) : [];
    const vendors = f.vendors ? notionArchive.parseCsv(f.vendors) : [];
    const salesPartners = f.salesPartners ? notionArchive.parseCsv(f.salesPartners) : [];
    const candidates = notionArchive.vendorCandidates({ vendors, salesPartners, payments });
    const plan = notionArchive.planPartnerMerge(db.partners, candidates);
    const summary = { payments: payments.length, invoices: invoices.length, partnersNew: plan.creates.length, partnersNewActive: plan.creates.filter((c) => c.active).length, partnersUpdated: plan.updates.length };
    if (body.dryRun) { sendJson(res, 200, { dryRun: true, summary, preview: { creates: plan.creates.slice(0, 30).map((c) => ({ name: c.name, roles: c.roles, active: c.active, last: c.notion.last })), updates: plan.updates.slice(0, 30).map((u) => u.name) } }); return; }
    for (const r of payments) await erp.put("notionPayments", r);
    for (const r of invoices) await erp.put("notionInvoices", r);
    for (const u of plan.updates) {
      const p = db.partners.find((x) => x.id === u.id);
      if (p) Object.assign(p, u.patch, { updatedAt: now() });
    }
    for (const c of plan.creates) {
      const roles = c.roles;
      db.partners.push({
        id: id("partner"), category: roles.includes("sales") ? "sales" : roles.includes("purchase") || roles.includes("brand") ? "purchase" : "production",
        roles, name: c.name, businessName: "", businessNumber: c.businessNumber || "", representativeName: "", address: "",
        invoiceEmail: c.invoiceEmail || "", bankName: c.bankName || "", bankAccount: c.bankAccount || "", depositorName: c.depositorName || "",
        orderMethod: c.orderMethod || "", invoiceTiming: c.invoiceTiming || "", priceMode: "supply",
        contactName: c.contactName || "", contactPhone: "", contactEmail: c.contactEmail || "", note: c.note || "",
        attachments: [], notionAttachments: c.attachments || [], notionCategory: c.notionCategory, notion: c.notion,
        hasNotionLogin: c.hasLogin || false, payoutAccountType: c.payoutAccountType || "fixed", aliases: [],
        isActive: c.active, source: "노션", createdAt: now(), updatedAt: now()
      });
      normalizePartnerRoles(db.partners[db.partners.length - 1]);
    }
    addAudit(db, actor, "create", "archive", "notion", `노션 가져오기: 결제 ${summary.payments}건, 계산서 ${summary.invoices}건, 거래처 새로 ${summary.partnersNew}곳(활성 ${summary.partnersNewActive}) · 보완 ${summary.partnersUpdated}곳`, null, null);
    await writeDb(db);
    sendJson(res, 200, { summary });
    return;
  }

  const partnerMatch = pathname.match(/^\/api\/partners\/([^/]+)$/);
  if (partnerMatch && method === "PUT") {
    const body = await readBody(req);
    const partner = db.partners.find((item) => item.id === partnerMatch[1]);
    if (!partner) {
      sendJson(res, 404, { error: "거래처를 찾을 수 없습니다." });
      return;
    }
    const before = { ...partner };
    for (const key of [
      "category", "name", "businessName", "businessNumber", "representativeName",
      "address", "invoiceEmail", "bankName", "bankAccount", "depositorName",
      "orderMethod", "invoiceTiming", "contactName", "contactPhone", "contactEmail", "note"
    ]) {
      if (key in body) partner[key] = String(body[key] || "").trim();
    }
    if (!partnerCategories.has(partner.category)) partner.category = "production";
    if ("priceMode" in body) partner.priceMode = body.priceMode === "gross" ? "gross" : "supply";
    if ("paymentTiming" in body) partner.paymentTiming = PAYMENT_TIMINGS[body.paymentTiming] ? body.paymentTiming : "";
    if ("attachments" in body) {
      partner.attachments = Array.isArray(body.attachments)
        ? body.attachments.map((item) => String(item || "").trim()).filter(Boolean)
        : [];
    }
    if ("isActive" in body) partner.isActive = body.isActive !== false && body.isActive !== "false";
    // 상호를 바꾸면 예전 이름은 별칭으로 남긴다(옛 기록·노션 결제를 계속 찾을 수 있게).
    if (before.name && before.name !== partner.name) partner.aliases = [...new Set([...(partner.aliases || []), before.name])];
    applyPartnerExtras(partner, body);
    partner.updatedAt = now();
    addAudit(db, actor, "update", "partner", partner.id, `${partner.name} 거래처 수정`, before, partner);
    await writeDb(db);
    sendJson(res, 200, { partner });
    return;
  }

  if (partnerMatch && method === "DELETE") {
    const index = db.partners.findIndex((item) => item.id === partnerMatch[1]);
    if (index === -1) {
      sendJson(res, 404, { error: "거래처를 찾을 수 없습니다." });
      return;
    }
    // 납품 거래처(partnerId)뿐 아니라 발행자(issuerPartnerId)로도 참조될 수
    // 있다 — 후자를 안 보면 발행 법인 삭제가 조용히 통과해 과거 발주서의
    // 발행자 스냅샷과 실제 거래처 상태가 어긋난다.
    const inUse = (db.purchaseOrders || []).some(
      (po) => po.partnerId === partnerMatch[1] || po.issuerPartnerId === partnerMatch[1]
    );
    if (inUse) {
      sendJson(res, 400, { error: "발주서에 사용 중인 거래처는 삭제할 수 없습니다. 먼저 사용 안 함으로 전환하세요." });
      return;
    }
    const [before] = db.partners.splice(index, 1);
    addAudit(db, actor, "delete", "partner", before.id, `${before.name} 거래처 삭제`, before, null);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  const PARTNER_EXPORT_HEADERS = [
    "ID", "우프코드", "분류", "거래처명", "상호명", "사업자등록번호", "대표자명", "주소",
    "세금계산서 발행 메일", "은행", "계좌번호", "예금주명", "발주방식", "증빙구분",
    "담당자명", "담당자 연락처", "담당자 이메일", "메모", "사용상태"
  ];

  if (pathname === "/api/partners/export" && method === "GET") {
    // mode=blank 이면 머리글만 있는 빈 양식을 준다 -- 새로 대량 등록할 때
    // 기존 데이터가 딸려오면 오히려 지우는 품이 든다.
    const blank = url.searchParams.get("mode") === "blank";
    const rows = blank ? [] : (db.partners || []).map((p) => [
      p.id, p.code || "", PARTNER_CATEGORY_LABELS[p.category] || p.category, p.name, p.businessName,
      p.businessNumber, p.representativeName, p.address, p.invoiceEmail, p.bankName,
      p.bankAccount, p.depositorName, p.orderMethod, p.invoiceTiming, p.contactName,
      p.contactPhone, p.contactEmail, p.note, p.isActive !== false ? "Y" : "N"
    ]);
    const buffer = await buildRowsXlsx("거래처", PARTNER_EXPORT_HEADERS, rows);
    sendBuffer(res, 200, buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      { "content-disposition": contentDisposition(blank ? "거래처_양식.xlsx" : "거래처.xlsx") });
    return;
  }

  if (pathname === "/api/partners/import" && method === "POST") {
    const body = await readBody(req);
    let rows;
    try {
      rows = await parseUploadedXlsxRows(body);
    } catch (error) {
      sendJson(res, 400, { error: error.message || "Excel 파일을 읽지 못했습니다." });
      return;
    }
    let created = 0;
    let updated = 0;
    const skipped = [];
    rows.forEach((row, index) => {
      const rowNo = index + 2; // 헤더가 1행이므로 데이터는 2행부터
      const rowId = String(row["ID"] || "").trim();
      const name = String(row["거래처명"] || "").trim();
      if (!name) {
        skipped.push({ row: rowNo, reason: "거래처명이 비어 있습니다." });
        return;
      }
      const categoryLabel = String(row["분류"] || "").trim();
      const category = PARTNER_CATEGORY_LABEL_TO_KEY[categoryLabel]
        || (partnerCategories.has(categoryLabel) ? categoryLabel : "production");
      const fields = {
        category,
        name,
        businessName: String(row["상호명"] || "").trim(),
        businessNumber: String(row["사업자등록번호"] || "").trim(),
        representativeName: String(row["대표자명"] || "").trim(),
        address: String(row["주소"] || "").trim(),
        invoiceEmail: String(row["세금계산서 발행 메일"] || "").trim(),
        bankName: String(row["은행"] || "").trim(),
        bankAccount: String(row["계좌번호"] || "").trim(),
        depositorName: String(row["예금주명"] || "").trim(),
        orderMethod: String(row["발주방식"] || "").trim(),
        invoiceTiming: String(row["증빙구분"] || "").trim(),
        contactName: String(row["담당자명"] || "").trim(),
        contactPhone: String(row["담당자 연락처"] || "").trim(),
        contactEmail: String(row["담당자 이메일"] || "").trim(),
        note: String(row["메모"] || "").trim(),
        isActive: String(row["사용상태"] || "").trim().toUpperCase() !== "N"
      };
      if (rowId) {
        const existing = db.partners.find((item) => item.id === rowId);
        if (!existing) {
          skipped.push({ row: rowNo, reason: `ID(${rowId})가 일치하는 거래처를 찾을 수 없습니다.` });
          return;
        }
        const before = { ...existing };
        Object.assign(existing, fields, { updatedAt: now() });
        addAudit(db, actor, "update", "partner", existing.id, `${existing.name} 거래처 엑셀 일괄 수정`, before, existing);
        updated += 1;
      } else {
        const partner = {
          id: id("partner"), ...fields, attachments: [], createdAt: now(), updatedAt: now()
        };
        db.partners.unshift(partner);
        addAudit(db, actor, "create", "partner", partner.id, `${partner.name} 거래처 엑셀 일괄 등록`, null, partner);
        created += 1;
      }
    });
    if (created || updated) await writeDb(db);
    sendJson(res, 200, { result: { created, updated, skipped } });
    return;
  }

  if (pathname === "/api/materials" && method === "GET") {
    const partnerId = url.searchParams.get("partnerId") || "";
    const rows = (db.materials || [])
      .filter((item) => !partnerId || item.partnerId === partnerId)
      .slice()
      .sort((a, b) => String(a.itemName || "").localeCompare(String(b.itemName || ""), "ko"));
    sendJson(res, 200, { materials: rows });
    return;
  }

  // 셀메이트 재고 엑셀 올리기: SKU 맞추기(없으면 새 품목) + 그날 재고 스냅샷.
  if (pathname === "/api/sellmate/import" && method === "POST") {
    if (!can(actor, "procurement", "edit") && !can(actor, "stock", "edit")) { sendJson(res, 403, { error: "올릴 권한이 없습니다." }); return; }
    const body = await readBody(req);
    const rows = sellmate.parseSellmateRows(String(body.text || ""));
    if (!rows.length) { sendJson(res, 400, { error: "셀메이트 재고 파일을 읽지 못했습니다(바코드번호 칸이 필요합니다)." }); return; }
    const plan = sellmate.planSellmateImport(db.materials || [], rows);
    const totals = sellmate.snapshotTotals(rows);
    const kinds = {};
    for (const c of plan.creates) { const k = c.needsReview ? "확인 필요" : c.businessUnit === "npb" ? "제품(NPB)" : "제품(PB)"; kinds[k] = (kinds[k] || 0) + 1; }
    const summary = { rows: rows.length, creates: plan.creates.length, updates: plan.updates.length, kinds, totals };
    if (body.dryRun) { sendJson(res, 200, { dryRun: true, summary }); return; }
    const takenAt = now();
    await erp.put("stockSnapshots", { id: `snap:${takenAt}`, takenAt, fileName: String(body.fileName || "").slice(0, 120), by: actor.name || "", totals,
      rows: rows.map((r) => ({ c: r.sellmateCode, n: r.name, o: r.owner, s: r.stock, a: r.available, cost: r.cost, loc: r.location, in: r.lastInbound })) });
    for (const u of plan.updates) {
      const m = db.materials.find((x) => x.id === u.id);
      if (m) Object.assign(m, u.patch, { stockAt: takenAt, updatedAt: now() });
    }
    for (const c of plan.creates) {
      const item = { id: id("material"), partnerId: "", itemName: c.itemName, itemCode: "", category: "", orderUnit: "", basePrice: 0, consumerPrice: 0,
        leadTimeDays: 0, note: "", isActive: true, createdAt: now(), updatedAt: now(), stockAt: takenAt, ...c };
      db.materials.push(item);
    }
    addAudit(db, actor, "create", "stock", "sellmate", `셀메이트 재고 올리기: ${rows.length}줄 · 새 품목 ${plan.creates.length} · 갱신 ${plan.updates.length} · 재고 ${totals.units}개`, null, null);
    await writeDb(db);
    sendJson(res, 200, { summary });
    return;
  }
  if (pathname === "/api/sellmate/snapshots" && method === "GET") {
    const list = (await erp.list("stockSnapshots")).sort((a, b) => String(b.takenAt).localeCompare(String(a.takenAt)))
      .map(({ rows, ...x }) => x).slice(0, 60);
    sendJson(res, 200, { snapshots: list, owners: sellmate.OWNER_LABELS });
    return;
  }

  // 품목 단가 이력: 품목 × 거래처 × 적용 시작일. 과거 단가는 고치지 않고 새 줄을 더한다.
  const priceHist = pathname.match(/^\/api\/materials\/([^/]+)\/prices$/);
  if (priceHist && method === "GET") {
    const list = (await erp.list("itemPrices")).filter((x) => x.itemId === decodeURIComponent(priceHist[1]))
      .sort((a, b) => String(b.effectiveFrom).localeCompare(String(a.effectiveFrom)) || String(b.createdAt).localeCompare(String(a.createdAt)));
    sendJson(res, 200, { prices: list });
    return;
  }
  if (priceHist && method === "POST") {
    if (!can(actor, "procurement", "edit")) { sendJson(res, 403, { error: "단가를 바꿀 권한이 없습니다." }); return; }
    const material = db.materials.find((x) => x.id === decodeURIComponent(priceHist[1]));
    if (!material) { sendJson(res, 404, { error: "품목을 찾을 수 없습니다." }); return; }
    const body = await readBody(req);
    const price = Math.round(number(String(body.price ?? "").replace(/,/g, "")));
    const effectiveFrom = dateOnly(body.effectiveFrom) || kstToday();
    if (!(price >= 0) || String(body.price ?? "") === "") { sendJson(res, 400, { error: "단가를 적으세요." }); return; }
    const partnerId = String(body.partnerId || material.partnerId || "");
    const rec = { id: id("ip"), itemId: material.id, partnerId, partnerName: db.partners.find((x) => x.id === partnerId)?.name || "",
      price, vatMode: body.vatMode === "included" ? "included" : "excluded", unit: String(body.unit || material.orderUnit || "").slice(0, 20),
      effectiveFrom, reason: String(body.reason || "").slice(0, 200), by: actor.name || "", createdAt: now() };
    await erp.put("itemPrices", rec);
    // 오늘 이후 적용이 아니면 기본 단가도 맞춘다(새 문서의 기본값). 이미 만든 문서는 그때 단가를 그대로 갖고 있다.
    if (effectiveFrom <= kstToday() && (!partnerId || partnerId === material.partnerId)) {
      const before = { basePrice: material.basePrice };
      material.basePrice = price;
      material.updatedAt = now();
      addAudit(db, actor, "update", "material", material.id, `${material.itemName} 단가 ${before.basePrice ?? "-"} → ${price} (${effectiveFrom}부터${rec.reason ? `, ${rec.reason}` : ""})`, before, { basePrice: price });
      await writeDb(db);
    }
    sendJson(res, 201, { price: rec, material });
    return;
  }

  if (pathname === "/api/materials" && method === "POST") {
    const body = await readBody(req);
    const itemName = String(body.itemName || "").trim();
    if (!itemName) {
      sendJson(res, 400, { error: "품목명은 필수입니다." });
      return;
    }
    const material = {
      id: id("material"),
      partnerId: String(body.partnerId || "").trim(),
      itemName,
      itemCode: String(body.itemCode || "").trim(),
      category: String(body.category || "").trim(),
      orderUnit: String(body.orderUnit || "").trim(),
      // prices are kept at whole won, as on trade documents and tax invoices
      basePrice: Math.round(number(body.basePrice)),
      consumerPrice: Math.round(number(body.consumerPrice)),
      leadTimeDays: number(body.leadTimeDays),
      note: String(body.note || "").trim(),
      isActive: body.isActive !== false,
      createdAt: now(),
      updatedAt: now()
    };
    applyItemExtras(material, body);
    db.materials.unshift(material);
    addAudit(db, actor, "create", "material", material.id, `${material.itemName} 원부자재 생성`, null, material);
    await writeDb(db);
    sendJson(res, 201, { material });
    return;
  }

  const materialMatch = pathname.match(/^\/api\/materials\/([^/]+)$/);
  if (materialMatch && method === "PUT") {
    const body = await readBody(req);
    const material = db.materials.find((item) => item.id === materialMatch[1]);
    if (!material) {
      sendJson(res, 404, { error: "원부자재를 찾을 수 없습니다." });
      return;
    }
    const before = { ...material };
    for (const key of ["partnerId", "itemName", "itemCode", "category", "orderUnit", "note"]) {
      if (key in body) material[key] = String(body[key] || "").trim();
    }
    if ("basePrice" in body) material.basePrice = Math.round(number(body.basePrice));
    if ("consumerPrice" in body) material.consumerPrice = Math.round(number(body.consumerPrice));
    if ("leadTimeDays" in body) material.leadTimeDays = number(body.leadTimeDays);
    if ("isActive" in body) material.isActive = body.isActive !== false && body.isActive !== "false";
    applyItemExtras(material, body);
    material.updatedAt = now();
    addAudit(db, actor, "update", "material", material.id, `${material.itemName} 품목 수정`, before, material);
    await writeDb(db);
    sendJson(res, 200, { material });
    return;
  }

  if (materialMatch && method === "DELETE") {
    const index = db.materials.findIndex((item) => item.id === materialMatch[1]);
    if (index === -1) {
      sendJson(res, 404, { error: "원부자재를 찾을 수 없습니다." });
      return;
    }
    const [before] = db.materials.splice(index, 1);
    addAudit(db, actor, "delete", "material", before.id, `${before.itemName} 원부자재 삭제`, before, null);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  const MATERIAL_EXPORT_HEADERS = [
    "ID", "우프코드", "거래처명", "품목명", "코드(바코드)", "카테고리", "발주단위", "기본공급가", "리드타임(일)", "메모", "사용상태"
  ];

  if (pathname === "/api/materials/export" && method === "GET") {
    const blank = url.searchParams.get("mode") === "blank";
    const partnerName = (partnerId) => (db.partners || []).find((p) => p.id === partnerId)?.name || "";
    const rows = blank ? [] : (db.materials || []).map((m) => [
      m.id, m.code || "", partnerName(m.partnerId), m.itemName, m.itemCode || "", m.category, m.orderUnit,
      m.basePrice || "", m.leadTimeDays || "", m.note, m.isActive !== false ? "Y" : "N"
    ]);
    const buffer = await buildRowsXlsx("원부자재", MATERIAL_EXPORT_HEADERS, rows);
    sendBuffer(res, 200, buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      { "content-disposition": contentDisposition(blank ? "원부자재_양식.xlsx" : "원부자재.xlsx") });
    return;
  }

  if (pathname === "/api/materials/import" && method === "POST") {
    const body = await readBody(req);
    let rows;
    try {
      rows = await parseUploadedXlsxRows(body);
    } catch (error) {
      sendJson(res, 400, { error: error.message || "Excel 파일을 읽지 못했습니다." });
      return;
    }
    let created = 0;
    let updated = 0;
    const skipped = [];
    rows.forEach((row, index) => {
      const rowNo = index + 2;
      const rowId = String(row["ID"] || "").trim();
      const itemName = String(row["품목명"] || "").trim();
      if (!itemName) {
        skipped.push({ row: rowNo, reason: "품목명이 비어 있습니다." });
        return;
      }
      const partnerName = String(row["거래처명"] || "").trim();
      let partnerId = "";
      if (partnerName) {
        const matched = db.partners.find((p) => p.name === partnerName);
        if (!matched) {
          skipped.push({ row: rowNo, reason: `거래처명(${partnerName})과 일치하는 거래처를 찾을 수 없습니다.` });
          return;
        }
        partnerId = matched.id;
      }
      const fields = {
        partnerId,
        itemName,
        itemCode: String(row["코드(바코드)"] || "").trim(),
        category: String(row["카테고리"] || "").trim(),
        orderUnit: String(row["발주단위"] || "").trim(),
        // "기본단가"는 이 열의 예전 이름이다 — 그때 받아둔 양식 파일을
        // 올려도 금액이 0으로 날아가지 않도록 둘 다 받는다.
        basePrice: number(row["기본공급가"] ?? row["기본단가"]),
        leadTimeDays: number(row["리드타임(일)"]),
        note: String(row["메모"] || "").trim(),
        isActive: String(row["사용상태"] || "").trim().toUpperCase() !== "N"
      };
      if (rowId) {
        const existing = db.materials.find((item) => item.id === rowId);
        if (!existing) {
          skipped.push({ row: rowNo, reason: `ID(${rowId})가 일치하는 원부자재를 찾을 수 없습니다.` });
          return;
        }
        const before = { ...existing };
        Object.assign(existing, fields, { updatedAt: now() });
        addAudit(db, actor, "update", "material", existing.id, `${existing.itemName} 원부자재 엑셀 일괄 수정`, before, existing);
        updated += 1;
      } else {
        const material = { id: id("material"), ...fields, createdAt: now(), updatedAt: now() };
        db.materials.unshift(material);
        addAudit(db, actor, "create", "material", material.id, `${material.itemName} 원부자재 엑셀 일괄 등록`, null, material);
        created += 1;
      }
    });
    if (created || updated) await writeDb(db);
    sendJson(res, 200, { result: { created, updated, skipped } });
    return;
  }

  // 입고예정 목록(대시보드 '입고예정'): 아직 입고 안 된 발주서 + 최근 2주 입고(되돌리기용).
  // --- 목록 일괄변경(공급사·거래처·납품지·품목) ------------------------------------
  // 고른 줄들의 한 항목을 한 번에 바꾼다. 항목마다 허용 값을 검사하고, 한 번만 저장·이력.
  // 계약 이력이 걸린 항목(정산유형·수수료 등)이나 코드가 바뀌는 항목(자재 종류)은 넣지 않는다.
  const bulkMatch = pathname.match(/^\/api\/bulk\/(brands|partners|deliveryPlaces|materials)$/);
  if (bulkMatch && method === "POST") {
    const coll = bulkMatch[1];
    const perm = coll === "brands" ? ["brands", "edit"] : ["procurement", "edit"];
    if (!requirePermission(actor, res, perm[0], perm[1])) return;
    const body = await readBody(req);
    const bool = (v) => (v === true || v === "true" ? true : v === false || v === "false" ? false : undefined);
    const oneOf = (map) => (v) => (v === "" || map[v] ? String(v || "") : undefined);
    const text = (n) => (v) => String(v ?? "").trim().slice(0, n);
    const partnerIds = new Set(db.partners.map((x) => x.id));
    const FIELDS = {
      brands: { evidenceType: oneOf(EVIDENCE_TYPES), isActive: bool, payAfterShipping: bool,
        businessUnit: oneOf({ wooof: 1, pb: 1, npb: 1, service: 1 }) },
      partners: { category: (v) => (partnerCategories.has(v) ? v : undefined), paymentTiming: oneOf(PAYMENT_TIMINGS),
        priceMode: (v) => (v === "gross" || v === "supply" ? v : undefined), orderMethod: text(60), invoiceTiming: text(60), isActive: bool },
      deliveryPlaces: { stockLocation: (v) => (v === "" || stockLocationsOf(db).some((l) => l.key === v) ? String(v || "") : undefined) },
      materials: { partnerId: (v) => (v === "" || partnerIds.has(v) ? String(v || "") : undefined), isActive: bool, orderUnit: text(20),
        group: text(200), leadTimeDays: (v) => (String(v).trim() === "" ? 0 : Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : undefined) }
    };
    const field = String(body.field || "");
    const check = FIELDS[coll][field];
    if (!check) { sendJson(res, 400, { error: "일괄로 바꿀 수 없는 항목입니다." }); return; }
    const value = check(body.value);
    if (value === undefined) { sendJson(res, 400, { error: "바꿀 값이 올바르지 않습니다." }); return; }
    const ids = new Set((Array.isArray(body.ids) ? body.ids : []).map(String));
    const list = (db[coll] || []).filter((x) => ids.has(x.id));
    if (!list.length) { sendJson(res, 400, { error: "고른 항목이 없습니다." }); return; }
    let changed = 0;
    for (const rec of list) {
      if (rec[field] === value) continue;
      rec[field] = value;
      rec.updatedAt = now();
      changed += 1;
    }
    const label = { brands: "공급사", partners: "거래처", deliveryPlaces: "납품지", materials: "품목" }[coll];
    if (changed) {
      addAudit(db, actor, "update", coll, "bulk", `${label} ${changed}건 일괄변경: ${field} = ${value === "" ? "(빈칸)" : value}`, null, { ids: list.map((x) => x.id), field, value });
      await writeDb(db);
    }
    sendJson(res, 200, { changed, total: list.length });
    return;
  }

  if (pathname === "/api/purchase-orders/receipts" && method === "GET") {
    const ctx = await receiptCtx(db);
    const today = kstToday();
    const pending = (db.purchaseOrders || []).map((po) => poReceipt.receiptPlan(po, ctx, today)).filter(Boolean)
      .sort((a, b) => a.expected.localeCompare(b.expected));
    const since = poReceipt.addDays(today, -14);
    const recent = (db.purchaseOrders || []).filter((po) => po.receipt && String(po.receipt.date || "") >= since)
      .map((po) => ({ poId: po.id, docNo: po.docNo, partnerName: db.partners.find((p) => p.id === po.partnerId)?.name || "", ...po.receipt,
        names: (po.receipt.lines || []).map((l) => `${db.materials.find((m) => m.id === l.materialId)?.itemName || ""} ${l.qty}`) }))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    // 입고는 했지만 재고 반영이 남은 것(확인만 / 셀메이트 반영 필요).
    const stockPending = (db.purchaseOrders || []).filter((po) => po.receipt?.pendingLines?.length)
      .map((po) => ({ poId: po.id, docNo: po.docNo, partnerName: db.partners.find((p) => p.id === po.partnerId)?.name || "", date: po.receipt.date,
        pendingMode: po.receipt.pendingMode, lines: po.receipt.pendingLines, location: po.receipt.location || "",
        canStock: po.receipt.pendingLines.some((l) => l.kind !== "product") }))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    sendJson(res, 200, { pending, recent, stockPending, locations: ctx.locations, modes: poReceipt.STOCK_MODES, today });
    return;
  }
  const poReceiveMatch = pathname.match(/^\/api\/purchase-orders\/([^/]+)\/(receive|receive-undo|receipt-plan|receipt-stock)$/);
  if (poReceiveMatch && method === "POST") {
    if (!can(actor, "procurement", "edit") && !can(actor, "stock", "edit")) { sendJson(res, 403, { error: "입고를 처리할 권한이 없습니다." }); return; }
    const po = db.purchaseOrders.find((x) => x.id === poReceiveMatch[1]);
    if (!po) { sendJson(res, 404, { error: "발주서를 찾을 수 없습니다." }); return; }
    const body = await readBody(req);
    const by = actor.name || actor.email || "";
    if (poReceiveMatch[2] === "receipt-plan") {
      if ("expectedDate" in body) po.expectedDate = dateOnly(body.expectedDate) || "";
      if ("autoReceive" in body) po.autoReceive = body.autoReceive !== false;
      po.updatedAt = now();
      addAudit(db, actor, "update", "purchaseOrder", po.id, `${po.docNo} 입고 예정 변경${po.expectedDate ? ` ${po.expectedDate}` : ""}${po.autoReceive === false ? " · 자동 입고 끔" : ""}`, null, null);
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }
    // 재고 반영 대기 마무리: stock(생산 재고에 넣기) · external_done(셀메이트 등 반영 완료) · none(반영 안 함)
    if (poReceiveMatch[2] === "receipt-stock") {
      const r = po.receipt;
      if (!r?.pendingLines?.length) { sendJson(res, 400, { error: "재고 반영 대기인 줄이 없습니다." }); return; }
      const action = ["stock", "external_done", "none"].includes(body.action) ? body.action : "";
      if (!action) { sendJson(res, 400, { error: "처리 방법을 고르세요." }); return; }
      let left = [];
      if (action === "stock") {
        const location = String(body.location || r.location || "");
        if (!stockLocationsOf(db).some((l) => l.key === location)) { sendJson(res, 400, { error: "넣을 보관처를 고르세요." }); return; }
        const mats = r.pendingLines.filter((l) => l.kind !== "product");
        left = r.pendingLines.filter((l) => l.kind === "product"); // 완제품은 생산 재고에 넣지 않는다 — 셀메이트 몫으로 남김
        const moves = poReceipt.receiptMoves(po, { lines: mats, partnerName: "" }, { date: kstToday(), location, by });
        for (const m of moves) { const rec = { ...m, id: id("mv"), createdAt: now() }; await erp.put("stockMoves", rec); r.moveIds = [...(r.moveIds || []), rec.id]; }
        r.location = location;
        r.locationName = stockLocationsOf(db).find((l) => l.key === location)?.name || "";
      }
      r.stockHistory = [...(r.stockHistory || []), { at: now(), by, action, lines: r.pendingLines.length - left.length }].slice(-20);
      r.pendingLines = left;
      r.pendingMode = left.length ? "external" : "";
      po.updatedAt = now();
      addAudit(db, actor, "update", "purchaseOrder", po.id, `${po.docNo} 재고 반영 — ${{ stock: "생산 재고에 넣음", external_done: "셀메이트 등 반영 완료", none: "반영 안 함" }[action]}`, null, null);
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (poReceiveMatch[2] === "receive-undo") {
      if (!po.receipt) { sendJson(res, 400, { error: "입고 기록이 없습니다." }); return; }
      for (const mid of po.receipt.moveIds || []) {
        const m = await erp.get("stockMoves", mid);
        if (m && !m.voided) await erp.put("stockMoves", { ...m, voided: true, voidedAt: now(), voidedBy: by });
      }
      addAudit(db, actor, "update", "purchaseOrder", po.id, `${po.docNo} 입고 되돌림`, po.receipt, null);
      po.receiptUndone = [...(po.receiptUndone || []), { ...po.receipt, undoneAt: now(), undoneBy: by }].slice(-10);
      delete po.receipt;
      po.status = "ordered";
      po.autoReceive = false; // 되돌린 건은 다시 자동으로 넣지 않는다 — 사람이 [입고 확인]으로
      po.updatedAt = now();
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }
    const ctx = await receiptCtx(db);
    const plan = poReceipt.receiptPlan(po, ctx, kstToday());
    if (!plan) { sendJson(res, 400, { error: "입고할 자재 줄이 없거나 이미 입고됐습니다." }); return; }
    const stockMode = poReceipt.STOCK_MODES[body.stockMode] ? body.stockMode : plan.defaultMode;
    const location = String(body.location || plan.location?.key || "");
    if (stockMode === "stock" && !ctx.locations.some((l) => l.key === location)) { sendJson(res, 400, { error: "입고 위치(보관처)를 고르세요." }); return; }
    if (stockMode === "stock" && !plan.lines.length) { sendJson(res, 400, { error: "완제품은 생산 재고에 넣지 않습니다. 셀메이트 반영으로 고르세요." }); return; }
    const qtys = {};
    for (const [mid, q] of Object.entries(body.qtys || {})) qtys[mid] = Math.max(0, Number(String(q).replace(/,/g, "")) || 0);
    try {
      await receivePurchaseOrder(db, po, plan, { date: dateOnly(body.date) || kstToday(), location, qtys, by, auto: false, stockMode });
    } catch (error) { sendJson(res, 400, { error: error.message }); return; }
    await writeDb(db);
    sendJson(res, 200, { ok: true, receipt: po.receipt });
    return;
  }

  if (pathname === "/api/purchase-orders" && method === "GET") {
    const partnerId = url.searchParams.get("partnerId") || "";
    const rows = (db.purchaseOrders || [])
      .filter((item) => !partnerId || item.partnerId === partnerId)
      .slice()
      .sort((a, b) => (b.orderDate || "").localeCompare(a.orderDate || "") || (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    const pays = await erp.list("payments").catch(() => []);
    const linked = new Set(pays.filter((p) => p.poId).map((p) => p.poId));
    const rctx = { ...(await receiptCtx(db)), payments: pays };
    const today = kstToday();
    // 판매 주문으로 만든 명세서는 계산서 요청이 주문 쪽에 있다 — 목록에서 같이 보이게 붙인다.
    const orderByStatement = new Map((await erp.list("salesOrders").catch(() => [])).filter((o) => o.statementId && !o.cancelledAt).map((o) => [o.statementId, o]));
    sendJson(res, 200, { purchaseOrders: rows.map((po) => {
      const out = linked.has(po.id) || po.confirmedAt ? { ...po, pay: poPaySummary(po, pays) } : { ...po };
      const so = orderByStatement.get(po.id);
      if (so) Object.assign(out, { salesOrderId: so.id, salesOrderCode: so.code, ...(so.invoice ? { invoice: so.invoice } : {}) });
      const plan = poReceipt.receiptPlan(po, rctx, today);
      if (plan) out.receiptPlan = { expected: plan.expected, basis: plan.basis, location: plan.location?.name || "", blockers: plan.blockers, autoOk: plan.autoOk };
      return out;
    }) });
    return;
  }

  // 발주서 확정: 견적서·거래명세서를 받아 수량·단가가 바뀐 대로 고친다. 처음 발주 금액은 ordered 에 남기고,
  // 바뀐 이유는 revisions 에 쌓는다. 이어진 지급요청이 아직 지급 전이면 금액을 맞추고, 이미 지급했으면
  // 차액(diff)을 돌려줘 담당자가 추가 지급요청 / 다음 발주에서 상계 / 환불 받기 중에 고르게 한다.
  const poConfirm = pathname.match(/^\/api\/purchase-orders\/([^/]+)\/(confirm|diff)$/);
  if (poConfirm && method === "POST") {
    const po = db.purchaseOrders.find((item) => item.id === poConfirm[1]);
    if (!po) { sendJson(res, 404, { error: "발주서를 찾을 수 없습니다." }); return; }
    const body = await readBody(req);
    const by = actor.name || actor.email || "";
    const pays = await erp.list("payments");
    if (poConfirm[2] === "diff") {
      const action = ["offset", "refund", "ignore"].includes(body.action) ? body.action : "";
      const amount = Math.round(number(body.amount));
      if (!action || !amount) { sendJson(res, 400, { error: "처리 방법과 금액이 필요합니다." }); return; }
      po.diffSettled = Number(po.diffSettled || 0) + amount;
      po.diffNotes = [...(po.diffNotes || []), { at: now(), by, action, amount, memo: String(body.memo || "").slice(0, 200) }];
      po.updatedAt = now();
      addAudit(db, actor, "update", "purchaseOrder", po.id, `${po.docNo} 차액 ${money(amount)} ${{ offset: "다음 발주에서 상계", refund: "환불 받기", ignore: "처리 안 함" }[action]}`, null, po.diffNotes.at(-1));
      await writeDb(db);
      sendJson(res, 200, { purchaseOrder: { ...po, pay: poPaySummary(po, pays) } });
      return;
    }
    const lineItems = sanitizePurchaseOrderLineItems(body.lineItems);
    if (!lineItems.length) { sendJson(res, 400, { error: "품목을 한 줄 이상 남겨 주세요." }); return; }
    const reasonType = String(body.reasonType || "").slice(0, 20);
    const reason = String(body.reason || "").trim().slice(0, 300);
    const before = { total: po.total, subtotal: po.subtotal, vat: po.vat, lineItems: po.lineItems };
    if (!po.ordered) po.ordered = { ...before, at: po.createdAt };
    // 금액이 다시 바뀌면 예전 차액 처리(상계·환불)는 기록으로만 두고 차액을 새로 계산한다.
    if (po.diffSettled) { po.diffNotes = [...(po.diffNotes || []), { at: now(), by, action: "reset", amount: -po.diffSettled, memo: "확정 금액이 바뀌어 차액을 다시 계산" }]; po.diffSettled = 0; }
    po.lineItems = lineItems;
    Object.assign(po, purchaseOrderTotals(po.lineItems, po.priceMode, po.rounding));
    po.confirmedAt = now();
    po.confirmedBy = by;
    po.revisions = [...(po.revisions || []), { at: now(), by, reasonType, reason, beforeTotal: before.total, afterTotal: po.total,
      changes: lineItems.map((l) => { const b = (before.lineItems || []).find((x) => x.id === l.id); return b && (b.quantity !== l.quantity || b.unitPrice !== l.unitPrice) ? { itemName: l.itemName, quantity: [b.quantity, l.quantity], unitPrice: [b.unitPrice, l.unitPrice] } : null; }).filter(Boolean) }].slice(-30);
    // 단가 개정: 고른 품목만 단가 이력에 새 줄(과거 단가는 그대로).
    const revised = [];
    for (const r of Array.isArray(body.priceRevisions) ? body.priceRevisions : []) {
      const material = db.materials.find((m) => m.id === r.materialId);
      const price = Math.round(number(r.unitPrice));
      if (!material || !(price > 0)) continue;
      await erp.put("itemPrices", { id: id("ip"), itemId: material.id, partnerId: po.partnerId, partnerName: db.partners.find((x) => x.id === po.partnerId)?.name || "",
        price, vatMode: "excluded", unit: material.orderUnit || "", effectiveFrom: kstToday(), reason: `${po.docNo} 확정${reasonType ? ` (${reasonType})` : ""}`, by, createdAt: now() });
      material.basePrice = price;
      material.updatedAt = now();
      revised.push(material.itemName);
    }
    // 이어진 지급요청 맞추기: 지급 전인 것 중 가장 최근 것에 차액을 더한다.
    const linked = pays.filter((p) => p.poId === po.id && p.status !== "cancelled");
    const diff = Number(po.total || 0) - linked.reduce((s, p) => s + Number(p.amount || 0), 0) - Number(po.diffSettled || 0);
    let adjusted = null;
    const open = linked.filter((p) => p.status !== "paid").sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    if (diff && open && Number(open.amount) + diff > 0) {
      const from = open.amount;
      open.amount = Number(open.amount) + diff;
      if (open.status === "confirmed" || open.status === "awaiting_approval") {
        const settings = { ...PAYMENT_SETTING_DEFAULTS, ...((await erp.get("settings", "payments")) || {}) };
        open.status = payments.statusAfterConfirm(open.amount, settings.approvalThreshold);
      }
      open.history = [...(open.history || []), { at: now(), by, action: "amount", from: String(from), to: String(open.amount), note: `발주서 ${po.docNo} 확정 금액 반영${reasonType ? ` (${reasonType})` : ""}` }].slice(-50);
      open.updatedAt = now();
      await erp.put("payments", open);
      adjusted = { code: open.code, from, to: open.amount };
    }
    po.updatedAt = now();
    addAudit(db, actor, "update", "purchaseOrder", po.id, `${po.docNo} 확정 ${money(before.total)} → ${money(po.total)}${reasonType ? ` (${reasonType})` : ""}${revised.length ? ` · 단가개정 ${revised.join(", ")}` : ""}`, before, { total: po.total });
    await writeDb(db);
    const fresh = await erp.list("payments");
    sendJson(res, 200, { purchaseOrder: { ...po, pay: poPaySummary(po, fresh) }, adjusted, revised });
    return;
  }

  if (pathname === "/api/purchase-orders" && method === "POST") {
    const body = await readBody(req);
    const built = buildTradeDoc(db, body);
    if (built.error) {
      sendJson(res, 400, { error: built.error });
      return;
    }
    const po = built.po;
    db.purchaseOrders.unshift(po);
    addAudit(db, actor, "create", "purchaseOrder", po.id, `${po.docNo} ${TRADE_DOC_LABELS[po.docType] || "발주서"} 생성`, null, po);
    await writeDb(db);
    sendJson(res, 201, { purchaseOrder: po });
    { const ev = tradeDocEvidence(db, po); if (ev) pushEvidence([ev], actor.name || "", { type: "purchaseOrder", id: po.id }); }
    return;
  }

  // 고른 문서를 목록 한 장으로(엑셀·PDF), 합계 줄 포함(2026-12-10 사용자).
  const listMatch = pathname.match(/^\/api\/purchase-orders\/list\.(xlsx|pdf)$/);
  if (listMatch && method === "GET") {
    const ids = String(url.searchParams.get("ids") || "").split(",").filter(Boolean);
    const docs = ids.map((x) => db.purchaseOrders.find((p) => p.id === x)).filter(Boolean);
    if (!docs.length) { sendJson(res, 400, { error: "문서를 고르세요." }); return; }
    const pName = (pid) => db.partners.find((p) => p.id === pid)?.name || "";
    const headers = ["문서번호", "양식", "거래처", "일자", "품목", "공급가", "부가세", "합계", "메모"];
    const rows = docs.map((d) => {
      const first = (d.lineItems || [])[0];
      return [d.docNo, TRADE_DOC_LABELS[d.docType || "purchase_order"] || "", pName(d.partnerId), d.orderDate || "",
        first ? `${first.itemName || ""}${d.lineItems.length > 1 ? ` 외 ${d.lineItems.length - 1}건` : ""}` : "",
        Number(d.subtotal || 0), Number(d.vat || 0), Number(d.total || 0), d.note || ""];
    });
    const sum = (i) => rows.reduce((t, r) => t + Number(r[i] || 0), 0);
    rows.push(["합계", `${docs.length}건`, "", "", "", sum(5), sum(6), sum(7), ""]);
    const stamp = kstToday().replace(/-/g, "");
    const xlsx = await buildRowsXlsx("문서 목록", headers, rows, null, { totalRow: true, landscape: true, moneyCols: [6, 7, 8] });
    if (listMatch[1] === "xlsx") {
      sendBuffer(res, 200, xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", { "content-disposition": contentDisposition(`문서목록_${stamp}.xlsx`) });
      return;
    }
    const workDir = path.join(os.tmpdir(), `wooofpay-list-${crypto.randomBytes(8).toString("hex")}`);
    await mkdir(workDir, { recursive: true });
    try {
      const xlsxPath = path.join(workDir, "list.xlsx");
      await writeFile(xlsxPath, xlsx);
      const pdfPath = await runSerialized(() => convertToPdf(xlsxPath, workDir));
      sendBuffer(res, 200, await readFile(pdfPath), "application/pdf", { "content-disposition": contentDisposition(`문서목록_${stamp}.pdf`) });
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    return;
  }

  // 고른 문서를 팀챗(alert 방)으로 공유.
  if (pathname === "/api/purchase-orders/team-send" && method === "POST") {
    const body = await readBody(req);
    const docs = (Array.isArray(body.ids) ? body.ids : []).map((x) => db.purchaseOrders.find((p) => p.id === x)).filter(Boolean);
    if (!docs.length) { sendJson(res, 400, { error: "문서를 고르세요." }); return; }
    const pName = (pid) => db.partners.find((p) => p.id === pid)?.name || "";
    const total = docs.reduce((t, d) => t + Number(d.total || 0), 0);
    const notice = {
      title: `문서 ${docs.length}건 ${total.toLocaleString("ko-KR")}원`,
      text: `[명세서·발주서] ${docs.length}건 · 합계 ${total.toLocaleString("ko-KR")}원 · 공유 ${actor.name || ""}\n${docs.map((d) => `- ${d.docNo} ${TRADE_DOC_LABELS[d.docType || "purchase_order"] || ""} · ${pName(d.partnerId)} · ${Number(d.total || 0).toLocaleString("ko-KR")}원 · ${d.orderDate || ""}`).join("\n")}`
    };
    try {
      await sendTeamManual("tradeDoc", notice);
    } catch (error) { sendJson(res, 400, { error: error.message }); return; }
    sendJson(res, 200, { ok: true, count: docs.length });
    return;
  }

  const poMatch = pathname.match(/^\/api\/purchase-orders\/([^/]+)$/);
  if (poMatch && method === "PUT") {
    const body = await readBody(req);
    const po = db.purchaseOrders.find((item) => item.id === poMatch[1]);
    if (!po) {
      sendJson(res, 404, { error: "발주서를 찾을 수 없습니다." });
      return;
    }
    const before = { ...po };
    if ("partnerId" in body) {
      const partner = db.partners.find((item) => item.id === body.partnerId);
      if (!partner) {
        sendJson(res, 400, { error: "거래처를 찾을 수 없습니다." });
        return;
      }
      po.partnerId = partner.id;
    }
    if ("orderDate" in body) po.orderDate = dateOnly(body.orderDate) || po.orderDate;
    if ("dueDate" in body) po.dueDate = dateOnly(body.dueDate) || "";
    // 양식을 바꾸면 문서번호 앞자리도 그 양식 것으로 다시 딴다 -- PO-...로
    // 시작하는 견적서가 남아 있으면 목록에서 양식을 구분할 수 없다.
    if ("docType" in body && tradeDocTypes.has(body.docType) && body.docType !== po.docType) {
      po.docType = body.docType;
      po.docNo = nextPurchaseOrderDocNo(db, po.orderDate, po.docType);
    }
    if ("status" in body && purchaseOrderStatuses.has(body.status)) po.status = body.status;
    if ("issuerPartnerId" in body) {
      const issuer = resolveIssuerSnapshot(db, String(body.issuerPartnerId || "").trim());
      if (!issuer) {
        sendJson(res, 400, { error: "발행자를 찾을 수 없습니다." });
        return;
      }
      po.issuerPartnerId = String(body.issuerPartnerId).trim();
      po.issuer = issuer;
    }
    if ("deliveryPlace" in body) po.deliveryPlace = sanitizeDeliveryPlace(body.deliveryPlace);
    if ("note" in body) po.note = String(body.note || "").trim();
    if ("priceMode" in body && (body.priceMode === "gross" || body.priceMode === "supply")) {
      po.priceMode = body.priceMode;
    }
    if ("lineItems" in body) po.lineItems = sanitizePurchaseOrderLineItems(body.lineItems);
    if ("rounding" in body) po.rounding = DOC_ROUNDINGS[body.rounding] ? String(body.rounding || "") : "";
    // 품목이 바뀌었든 금액 기준·끝전 처리만 바뀌었든 합계는 다시 구한다.
    if ("lineItems" in body || "priceMode" in body || "rounding" in body) {
      const totals = purchaseOrderTotals(po.lineItems, po.priceMode, po.rounding);
      po.subtotal = totals.subtotal;
      po.vat = totals.vat;
      po.total = totals.total;
      po.roundingAdjust = totals.roundingAdjust;
    }
    po.updatedAt = now();
    addAudit(db, actor, "update", "purchaseOrder", po.id, `${po.docNo} ${TRADE_DOC_LABELS[po.docType] || "발주서"} 수정`, before, po);
    await writeDb(db);
    sendJson(res, 200, { purchaseOrder: po });
    return;
  }

  if (poMatch && method === "DELETE") {
    const index = db.purchaseOrders.findIndex((item) => item.id === poMatch[1]);
    if (index === -1) {
      sendJson(res, 404, { error: "발주서를 찾을 수 없습니다." });
      return;
    }
    const [before] = db.purchaseOrders.splice(index, 1);
    addAudit(db, actor, "delete", "purchaseOrder", before.id, `${before.docNo} ${TRADE_DOC_LABELS[before.docType] || "발주서"} 삭제`, before, null);
    await writeDb(db);
    await unlinkSalesStatement(before, actor);
    sendJson(res, 200, { ok: true });
    return;
  }

  const poFileMatch = pathname.match(/^\/api\/purchase-orders\/([^/]+)\/(excel|pdf)$/);
  if (poFileMatch && method === "GET") {
    const po = db.purchaseOrders.find((item) => item.id === poFileMatch[1]);
    if (!po) {
      sendJson(res, 404, { error: "발주서를 찾을 수 없습니다." });
      return;
    }
    const format = poFileMatch[2];
    const spec = tradeDocSpecFromPurchaseOrder(db, po);
    const label = TRADE_DOC_LABELS[po.docType] || "발주서";
    try {
      if (format === "pdf") {
        const buffer = await generatePurchaseOrderPdf(spec);
        sendBuffer(res, 200, buffer, "application/pdf",
          { "content-disposition": contentDisposition(`${label}_${po.docNo}.pdf`) });
      } else {
        const buffer = await generatePurchaseOrderXlsx(spec);
        sendBuffer(res, 200, buffer,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          { "content-disposition": contentDisposition(`${label}_${po.docNo}.xlsx`) });
      }
    } catch (error) {
      sendJson(res, 500, { error: `${label} ${format === "pdf" ? "PDF " : ""}생성 실패: ${error.message}` });
    }
    return;
  }

  // --- v2 확인 필요(질문함) + 옛 관리대장 이관 + 채권원장 -----------------------
  if (pathname.startsWith("/api/setup/") || pathname === "/api/receivables" || pathname.startsWith("/api/receivables/")) {
    const isOwner = actor.role === "owner";
    const canAnswer = isOwner || can(actor, "cash", "edit");
    const who = actor.name || actor.email || "";
    const recomputeLegacy = async () => {
      const legacy = await erp.list("legacyOrders");
      const sums = {};
      for (const o of legacy) sums[o.brandId] = (sums[o.brandId] || 0) + Number(o.receivableDeduction || 0);
      for (const b of db.brands) b.legacyReceivableDeducted = Math.round(sums[b.id] || 0);
    };

    // 이관 실행(오너). 같은 주문은 같은 id 로 덮어써서 여러 번 돌려도 안전하다.
    if (pathname === "/api/setup/migration/run" && method === "POST") {
      if (!isOwner) { sendJson(res, 403, { error: "이관은 오너만 실행할 수 있습니다." }); return; }
      const body = await readBody(req);
      const plan = legacy.planMigration({
        brands: db.brands.filter((b) => b.type === "brand"), requests: db.requests,
        tabs: body.tabs || {}, creditors: Array.isArray(body.creditors) ? body.creditors : []
      });
      const stamp = now();
      for (const o of plan.legacyOrders) await erp.put("legacyOrders", { ...o, importedAt: stamp });
      for (const d of plan.autoDeletes) {
        const r = db.requests.find((x) => x.id === d.requestId);
        if (!r || r.status === "deleted") continue;
        const before = { ...r };
        r.status = "deleted";
        r.deletedReason = `중복 정리(같은 주문번호·금액, ${d.keepId} 남김)`;
        r.updatedAt = stamp;
        addAudit(db, actor, "delete", "request", r.id, `${r.brandName} ${r.orderNo} 중복 정리`, before, r);
      }
      const existing = new Map((await erp.list("setupQuestions")).map((x) => [x.id, x]));
      let added = 0;
      for (const qn of plan.questions) {
        if (existing.get(qn.id)?.status === "answered") continue; // 답한 질문은 다시 열지 않는다
        await erp.put("setupQuestions", { ...qn, createdAt: existing.get(qn.id)?.createdAt || stamp, updatedAt: stamp });
        added += existing.has(qn.id) ? 0 : 1;
      }
      await recomputeLegacy();
      addAudit(db, actor, "update", "migration", "legacy-ledger",
        `옛 관리대장 이관: 주문 ${plan.legacyOrders.length}건, 중복정리 ${plan.autoDeletes.length}건, 확인필요 ${plan.questions.length}건`, null, null);
      await writeDb(db);
      sendJson(res, 200, { imported: plan.legacyOrders.length, autoDeleted: plan.autoDeletes.length, questions: plan.questions.length, newQuestions: added, perBrand: plan.perBrand });
      return;
    }

    // 제안 질문 올리기(오너). 자료는 저장소 밖에 두고 배포 때 올린다.
    if (pathname === "/api/setup/proposals" && method === "POST") {
      if (!isOwner) { sendJson(res, 403, { error: "제안은 오너만 올릴 수 있습니다." }); return; }
      const body = await readBody(req);
      let list;
      try { list = (Array.isArray(body.proposals) ? body.proposals : []).map(proposals.normalizeProposal); } catch (error) { sendJson(res, 400, { error: error.message }); return; }
      const existingQ = new Map((await erp.list("setupQuestions")).map((x) => [x.id, x]));
      const stamp = now();
      let added = 0;
      for (const qn of list) {
        if (existingQ.get(qn.id)?.status === "answered") continue;
        await erp.put("setupQuestions", { ...qn, status: "open", createdAt: existingQ.get(qn.id)?.createdAt || stamp, updatedAt: stamp });
        added += existingQ.has(qn.id) ? 0 : 1;
      }
      sendJson(res, 200, { proposals: list.length, newQuestions: added });
      return;
    }

    if (pathname === "/api/setup/questions" && method === "GET") {
      if (!canAnswer) { sendJson(res, 403, { error: "확인 필요 항목을 볼 권한이 없습니다." }); return; }
      const list = (await erp.list("setupQuestions")).map(({ payload, ...q }) => ({ ...q, hasPayload: Boolean(payload) }));
      sendJson(res, 200, { questions: list, brands: db.brands.filter((b) => b.type === "brand").map((b) => ({ id: b.id, name: b.name, code: b.code })) });
      return;
    }

    const ans = pathname.match(/^\/api\/setup\/questions\/([^/]+)\/answer$/);
    if (ans && method === "POST") {
      if (!canAnswer) { sendJson(res, 403, { error: "답할 권한이 없습니다." }); return; }
      const body = await readBody(req);
      const qn = await erp.get("setupQuestions", decodeURIComponent(ans[1]));
      if (!qn) { sendJson(res, 404, { error: "질문을 찾을 수 없습니다." }); return; }
      const choice = (qn.choices || []).find((c) => c.key === body.choice);
      if (!choice) { sendJson(res, 400, { error: "답을 고르세요." }); return; }
      const amountInput = Math.round(number(String(body.value ?? "").replace(/,/g, "")));
      let applied = "";
      if (qn.kind === "claim-base") {
        const brand = db.brands.find((b) => b.id === qn.subjectId);
        if (!brand) { sendJson(res, 404, { error: "브랜드가 없습니다." }); return; }
        const next = choice.key === "plan" ? choice.value : choice.key === "input" ? amountInput : null;
        if (choice.key === "input" && !(next > 0)) { sendJson(res, 400, { error: "금액을 입력하세요." }); return; }
        if (next != null) {
          const before = { receivableTotal: brand.receivableTotal };
          brand.receivableTotal = next;
          brand.updatedAt = now();
          addAudit(db, actor, "update", "brand", brand.id, `${brand.name} 채권총액 ${number(before.receivableTotal).toLocaleString()} → ${next.toLocaleString()} (확인 필요 답변)`, before, { receivableTotal: next });
          applied = `채권총액 ${next.toLocaleString()}원`;
        } else applied = "유지";
      } else if (qn.kind === "request-deduction") {
        const r = db.requests.find((x) => x.id === qn.subjectId);
        if (r && choice.key === "use-sheet") {
          const before = { receivableDeduction: r.receivableDeduction };
          r.receivableDeduction = choice.value;
          r.updatedAt = now();
          addAudit(db, actor, "update", "request", r.id, `${r.brandName} ${r.orderNo} 채권차감 ${choice.value.toLocaleString()}원 (확인 필요 답변)`, before, { receivableDeduction: choice.value });
          applied = `차감 ${choice.value.toLocaleString()}원`;
        } else applied = "유지";
      } else if (qn.kind === "tab-brand") {
        if (choice.key === "pick-brand") {
          const brand = db.brands.find((b) => b.id === body.brandId);
          if (!brand) { sendJson(res, 400, { error: "브랜드를 고르세요." }); return; }
          const plan = legacy.planMigration({ brands: [{ ...brand, rawSheetName: qn.payload.tab }], requests: db.requests, tabs: { [qn.payload.tab]: { rows: qn.payload.rows } } });
          for (const o of plan.legacyOrders) await erp.put("legacyOrders", { ...o, importedAt: now() });
          applied = `${brand.name}에 ${plan.legacyOrders.length}건 이관`;
        } else applied = "옮기지 않음";
      } else if (qn.kind === "amount-mismatch") {
        if (choice.key === "import-too") {
          const brand = db.brands.find((b) => b.id === qn.payload.brandId);
          const row = qn.payload.row;
          const ded = brand?.hasReceivable ? Math.round(number(row.margin)) : 0;
          await erp.put("legacyOrders", { id: `lg_${brand.id}_${String(row.orderNo).slice(0, 16)}_q`, brandId: brand.id, brandName: brand.name, tab: qn.payload.tab,
            orderNo: row.orderNo, customer: row.customer, month: row.month, date: row.date, goodsAmount: Math.round(number(row.goods)), shippingFee: Math.round(number(row.ship)),
            depositAmount: Math.round(number(row.paid)), margin: Math.round(number(row.margin)), receivableDeduction: ded, source: "2026_선매입 브랜드 관리대장", importedAt: now() });
          applied = "시트 건도 이관";
        } else applied = "wooofpay 건만 남김";
      } else if (qn.kind === "channel-rule") {
        const ch = (db.salesChannels || []).find((c) => c.id === qn.subjectId);
        if (!ch) { sendJson(res, 404, { error: "판매처가 없습니다." }); return; }
        const rate = number(String(body.value ?? choice.value ?? "").replace(/,/g, ""));
        if (["discount", "supply_rate"].includes(choice.key) && !(rate > 0 && rate <= 100)) { sendJson(res, 400, { error: "0~100 사이 %를 입력하세요." }); return; }
        const before = { pricingMode: ch.pricingMode, rate: ch.rate };
        ch.pricingMode = choice.key;
        ch.rate = ["discount", "supply_rate"].includes(choice.key) ? rate : 0;
        ch.updatedAt = now();
        addAudit(db, actor, "update", "salesChannel", ch.id, `${ch.name} 가격 방식: ${choice.label}${ch.rate ? ` ${ch.rate}%` : ""} (확인 필요 답변)`, before, { pricingMode: ch.pricingMode, rate: ch.rate });
        applied = `${pricing.PRICING_MODES[choice.key]}${ch.rate ? ` ${ch.rate}%` : ""}`;
      } else if (qn.kind === "channel-price") {
        const ch = (db.salesChannels || []).find((c) => c.id === qn.subjectId);
        const item = pricingItems(db).find((it) => it.ref === qn.payload?.itemRef);
        if (!ch || !item) { sendJson(res, 404, { error: "판매처나 품목이 없습니다." }); return; }
        const price = choice.key === "fixed-used" ? choice.value : choice.key === "input" ? amountInput : 0;
        if (choice.key === "input" && !(price > 0)) { sendJson(res, 400, { error: "금액을 입력하세요." }); return; }
        if (price > 0) {
          const x = { id: `q:${ch.id}:${item.ref}`, channelId: ch.id, itemRef: item.ref, itemName: item.name, mode: "fixed", price,
            vatMode: qn.payload?.vatMode || ch.vatMode, from: "", to: "", source: "확인 필요 답변", createdBy: who, createdAt: now(), active: true };
          await erp.put("channelPrices", x);
          addAudit(db, actor, "create", "channelPrice", x.id, `${ch.name} · ${item.name} ${price.toLocaleString()}원 고정 (확인 필요 답변)`, null, x);
          applied = `${price.toLocaleString()}원 고정`;
        } else applied = choice.label;
      } else if (qn.kind === "prod-balance") {
        const partner = db.partners.find((x) => x.id === qn.subjectId);
        if (!partner) { sendJson(res, 404, { error: "거래처가 없습니다." }); return; }
        const target = choice.key === "sheet" ? choice.value : choice.key === "input" ? amountInput : null;
        if (choice.key === "input" && !(String(body.value ?? "").trim())) { sendJson(res, 400, { error: "잔금을 입력하세요." }); return; }
        if (target != null) {
          const [bills, pays, adjs] = await Promise.all(["prodBills", "prodPayments", "prodAdjustments"].map((c) => erp.list(c)));
          const mine = (l) => l.filter((x) => x.partnerId === partner.id && x.id !== `pa:q:${partner.id}`);
          const current = production.partnerLedger({ bills: mine(bills), payments: mine(pays), adjustments: mine(adjs) }).balance;
          const diff = target - current;
          if (diff) {
            await erp.put("prodAdjustments", { id: `pa:q:${partner.id}`, partnerId: partner.id, partnerName: partner.name, date: kstToday(), amount: diff,
              memo: `잔금 맞춤(확인 필요 답변): ${current.toLocaleString()} → ${target.toLocaleString()}`, createdBy: who, createdAt: now() });
          }
          applied = `잔금 ${target.toLocaleString()}원${diff ? `(조정 ${diff > 0 ? "+" : ""}${diff.toLocaleString()})` : ""}`;
        } else applied = "맞음";
      } else if (qn.kind === "prod-rate-change" || qn.kind === "prod-rate-new") {
        const partner = db.partners.find((x) => x.id === qn.subjectId);
        const price = ["new-rate", "register"].includes(choice.key) ? choice.value : choice.key === "input" ? amountInput : 0;
        if (choice.key === "input" && !(price > 0)) { sendJson(res, 400, { error: "단가를 입력하세요." }); return; }
        if (partner && price > 0) {
          const rec = { id: `prr:q:${qn.id}`, partnerId: partner.id, partnerName: partner.name, item: qn.payload?.item || "", option: "",
            unitPrice: price, from: qn.kind === "prod-rate-change" ? qn.payload?.from || "" : "", source: "확인 필요 답변", createdBy: who, createdAt: now() };
          await erp.put("prodRates", rec);
          addAudit(db, actor, "create", "prodRates", rec.id, `${partner.name} ${rec.item} 공임 ${price.toLocaleString()}원 등록`, null, rec);
          applied = `${rec.item} ${price.toLocaleString()}원${rec.from ? ` (${rec.from}부터)` : ""} 등록`;
        } else applied = choice.label;
      } else if (qn.kind === "loan-maturity") {
        const loan = await erp.get("loans", qn.subjectId);
        if (!loan) { sendJson(res, 404, { error: "대출이 없습니다." }); return; }
        if (choice.key === "extended") {
          const d = dateOnly(body.value);
          if (!d) { sendJson(res, 400, { error: "새 만기일을 입력하세요." }); return; }
          await erp.put("loans", { ...loan, maturity: d, editedAt: now(), editedBy: who });
          applied = `만기 ${d}로 연장`;
        } else {
          await erp.put("loans", { ...loan, closed: true, editedAt: now(), editedBy: who });
          applied = "종료(다 갚음)";
        }
        addAudit(db, actor, "update", "loan", loan.id, `${loan.name} ${applied} (확인 필요 답변)`, { maturity: loan.maturity }, null);
      } else if (qn.kind === "proposal") {
        // 선택지에 담긴 할 일을 그대로 실행한다(올릴 때 이미 검사했지만 한 번 더 거른다).
        const actions = (choice.actions || []).map(proposals.sanitizeAction);
        const tag = { source: `확인 필요: ${qn.title}`.slice(0, 200), createdBy: who, createdAt: now() };
        for (const [i, a] of actions.entries()) {
          if (a.type === "cashSchedule") {
            const { type, ...data } = a;
            await erp.put("cashSchedules", { id: `cash:${qn.id}:${i}`, ...data, active: true, ...tag, updatedAt: now() });
          } else if (a.type === "payment") {
            const { type, ...data } = a;
            const rec = { id: `pay:${qn.id}:${i}`.slice(0, 120), status: "requested", files: [], requestedBy: { id: actor.id, name: who }, ...data,
              createdAt: now(), updatedAt: now(), history: [{ at: now(), by: who, action: "create", from: "", to: "requested", note: "확인 필요 답변으로 만듦" }] };
            if (!(await erp.get("payments", rec.id))) {
              rec.code = nextPaymentCode(await erp.list("payments"), rec.createdAt);
              await erp.put("payments", rec);
            }
          } else if (a.type === "prodPayment") {
            const partner = db.partners.find((x) => String(x.name || "").replace(/\s+/g, "") === a.partnerName.replace(/\s+/g, ""));
            if (!partner) { sendJson(res, 400, { error: `거래처 '${a.partnerName}'가 없습니다. 생산비 시트를 먼저 가져오세요.` }); return; }
            await erp.put("prodPayments", { id: `pp:${qn.id}:${i}`, partnerId: partner.id, partnerName: partner.name, date: a.date, amount: a.amount, memo: a.memo, ...tag });
          }
        }
        applied = actions.length ? proposals.describeActions(actions) : choice.label;
        addAudit(db, actor, "update", "proposal", qn.id, `${qn.title}: ${applied}`.slice(0, 300), null, null);
      } else if (qn.kind === "monthly-brand") {
        if (choice.key === "pick-brand") {
          const brand = db.brands.find((b) => b.id === body.brandId);
          if (!brand) { sendJson(res, 400, { error: "브랜드를 고르세요." }); return; }
          const months = {};
          for (const { ym, row } of qn.payload?.rows || []) (months[ym] ||= []).push({ ...row, brand: brand.name });
          const plan = monthly.planMonthlyImport({ months }, { brands: [brand], requests: db.requests });
          const closingNow = await closingState();
          for (const r of plan.records.filter((x) => !closing.isLocked(closingNow, x.month))) {
            const prev = await erp.get("monthlyBoard", r.id);
            await erp.put("monthlyBoard", prev?.editedAt ? { ...prev, sheet: r.sheet } : { ...r, importedAt: now() });
          }
          applied = `${brand.name}에 ${plan.records.length}개월 연결`;
        } else applied = "연결 안 함";
      } else if (qn.kind === "monthly-gap") {
        if (choice.key === "review") {
          const months = new Set(qn.payload?.months || []);
          let n = 0;
          for (const r of db.requests) {
            if (r.brandId !== qn.subjectId || r.status === "deleted" || !months.has(monthly.requestMonth(r))) continue;
            r.needsReview = true;
            r.reviewNote = "월정산 시트 매출과 다름(프로모션·할인 확인)";
            n += 1;
          }
          applied = `입금요청 ${n}건 확인 필요로 표시`;
        } else applied = choice.label;
      } else if (qn.kind === "brand-info") {
        const brand = db.brands.find((b) => b.id === qn.subjectId);
        if (!brand) { sendJson(res, 404, { error: "브랜드가 없습니다." }); return; }
        if (choice.key === "keep") applied = "지금 값 유지";
        else {
          const set = { ...(qn.payload?.set || {}) };
          if (choice.key === "sheet-no-bank") for (const k of Object.keys(set)) if (/bank|accountHolder/.test(k)) delete set[k];
          const before = JSON.parse(JSON.stringify({ profile: brand.profile || {}, businessName: brand.businessName, bankName: brand.bankName, bankAccount: brand.bankAccount, accountHolder: brand.accountHolder }));
          brandInfo.applyPaths(brand, set);
          if (set["top.bankAccount"]) brand.bankAccount = normalizeAccountNumber(brand.bankAccount);
          brand.updatedAt = now();
          addAudit(db, actor, "update", "brand", brand.id, `${brand.name} 정보 ${Object.keys(set).length}칸 설문 값으로 변경 (확인 필요 답변)`, before, set);
          applied = `${Object.keys(set).length}칸 변경`;
        }
      } else if (qn.kind === "sync-conflict") {
        // pay(운영)와 v2 에서 같은 칸을 다르게 고친 경우(하루 한 번 운영 → v2 합치기). v2 값이 이미 들어 있다.
        if (choice.key === "prod") {
          const p = qn.payload || {};
          if (!Array.isArray(p.path) || !p.path.length) { sendJson(res, 400, { error: "바꿀 위치 정보가 없습니다." }); return; }
          setAtPath(db, p.path, p.prodMissing ? undefined : p.prod);
          addAudit(db, actor, "update", "sync", qn.subjectId, `확인 필요: ${qn.subjectId} → pay 값으로`, null, null);
        }
        applied = choice.label;
      } else if (qn.kind === "brand-new") {
        applied = choice.label;
      } else if (qn.kind === "prod-total") {
        applied = choice.label;
      } else if (qn.kind === "zero-deduction") {
        // 그 입금요청들의 채권차감액만 다시 계산한다(입금액은 그대로 — 이미 송금한 건이 있다).
        const brand = db.brands.find((b) => b.id === qn.subjectId);
        const rate = number(String(body.value ?? "").replace(/,/g, ""));
        if (choice.key === "rate" && !(rate > 0 && rate <= 100)) { sendJson(res, 400, { error: "0~100 사이 %를 입력하세요." }); return; }
        const ids = new Set(qn.payload?.requestIds || []);
        const targets = db.requests.filter((r) => ids.has(r.id) && r.status !== "deleted");
        const { changes, skipped } = legacy.recomputeZeroDeductions(targets, { mode: choice.key, rate });
        for (const c of changes) {
          const r = db.requests.find((x) => x.id === c.id);
          r.receivableDeduction = c.after;
          r.updatedAt = now();
          addAudit(db, actor, "update", "request", r.id, `${r.brandName} ${r.orderNo} 채권차감 ${c.before.toLocaleString()} → ${c.after.toLocaleString()} (확인 필요 답변: ${choice.label})`, { receivableDeduction: c.before }, { receivableDeduction: c.after });
        }
        // 채권 브랜드(prepay_debt)는 수수료율이 차감에만 쓰이므로, 앞으로 올라올 건도 같은 율로 차감되게 브랜드에 저장한다.
        if (brand && choice.key === "rate" && brand.settlementType === "prepay_debt" && number(brand.commissionRate) !== rate) {
          const before = { commissionRate: brand.commissionRate };
          brand.commissionRate = rate;
          brand.updatedAt = now();
          addAudit(db, actor, "update", "brand", brand.id, `${brand.name} 수수료율 ${number(before.commissionRate)}% → ${rate}% (확인 필요 답변)`, before, { commissionRate: rate });
        }
        const total = changes.reduce((sum, c) => sum + c.after - c.before, 0);
        applied = choice.key === "none" ? "0원 유지"
          : `${changes.length}건 다시 계산(차감 +${total.toLocaleString()}원)${skipped.length ? `, ${skipped.length}건은 공급가가 없어 그대로` : ""}`;
      }
      qn.status = "answered";
      qn.answer = { choice: choice.key, label: choice.label, value: body.value ?? null, brandId: body.brandId || null, applied };
      qn.answeredBy = who;
      qn.answeredAt = now();
      await erp.put("setupQuestions", qn);
      await recomputeLegacy();
      await writeDb(db);
      sendJson(res, 200, { question: { ...qn, payload: undefined }, applied });
      return;
    }

    // 채권원장: 채권 브랜드별 채권총액 − (이관 주문 + 입금요청 차감 + 조정) = 잔액
    if (pathname === "/api/receivables" && method === "GET") {
      if (!requirePermission(actor, res, "brands", "view")) return;
      const [legacyOrders, adjustments, rp] = await Promise.all([erp.list("legacyOrders"), erp.list("receivableAdjustments"), rehabPaidByBrand(db)]);
      const rows = db.brands.filter((b) => b.hasReceivable).map((b) => {
        const m = rp.map[b.id];
        const l = legacy.receivableLedger(b, { legacyOrders, requests: db.requests, adjustments, rehabPaid: m?.paid || [], plan: m?.creditor || null });
        return { brandId: b.id, code: b.code || "", name: b.name, base: l.base, deducted: l.deducted, balance: l.balance,
          commission: l.commission, rehabCash: l.rehabCash, creditor: m?.creditor?.creditor || "", split: l.split,
          claimKind: b.claimKind || (m ? "rehab" : ""), claimNote: b.claimNote || "",
          legacyCount: legacyOrders.filter((o) => o.brandId === b.id).length };
      }).sort((a, b) => b.balance - a.balance);
      sendJson(res, 200, { brands: rows });
      return;
    }
    const recOne = pathname.match(/^\/api\/receivables\/([^/]+)$/);
    if (recOne && method === "GET") {
      if (!requirePermission(actor, res, "brands", "view")) return;
      const brand = db.brands.find((b) => b.id === recOne[1]);
      if (!brand) { sendJson(res, 404, { error: "브랜드를 찾을 수 없습니다." }); return; }
      const [legacyOrders, adjustments, rp] = await Promise.all([erp.list("legacyOrders"), erp.list("receivableAdjustments"), rehabPaidByBrand(db)]);
      const m = rp.map[brand.id];
      sendJson(res, 200, { brand: { id: brand.id, name: brand.name, code: brand.code }, creditor: m?.creditor?.creditor || "",
        ledger: legacy.receivableLedger(brand, { legacyOrders, requests: db.requests, adjustments, rehabPaid: m?.paid || [], plan: m?.creditor || null }),
        legacyOrders: legacyOrders.filter((o) => o.brandId === brand.id).sort((a, b) => String(b.date).localeCompare(String(a.date))) });
      return;
    }

    sendJson(res, 404, { error: "지원하지 않는 요청입니다." });
    return;
  }

  // --- v2 생산·원부자재 재고 ----------------------------------------------------
  if (pathname === "/api/stock" || pathname.startsWith("/api/stock/")) {
    if (!requirePermission(actor, res, "stock", "view")) return;
    const who = actor.name || actor.email || "";
    const locations = stockLocationsOf(db);
    const qtyOf = (v) => Math.round(number(String(v ?? "").replace(/,/g, "")) * 1000) / 1000;
    const loadAll = async () => {
      const [moves, runs, products, settingsList] = await Promise.all([
        erp.list("stockMoves"), erp.list("stockRuns"), erp.list("stockProducts"), erp.list("stockSettings")
      ]);
      return { moves, runs, products, settings: Object.fromEntries(settingsList.map((s) => [s.id, s])) };
    };

    if (pathname === "/api/stock" && method === "GET") {
      const all = await loadAll();
      const status = inventory.stockStatus({ materials: db.materials || [], ...all });
      const producible = all.products.map((p) => ({
        productId: p.id,
        byLocation: locations.map((l) => ({ location: l.key, ...inventory.producible(p, all.moves, l.key) }))
          .filter((x) => x.quantity > 0)
      }));
      sendJson(res, 200, {
        status, producible, locations, moveTypes: inventory.MOVE_TYPES,
        moves: all.moves.slice().sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 300),
        runs: all.runs, products: all.products, settings: all.settings
      });
      return;
    }

    if (!requirePermission(actor, res, "stock", "edit")) return;

    // 입출고 기록. 이동은 보낸 곳/받은 곳 두 줄, 실사는 센 수량과의 차이로 저장한다.
    if (pathname === "/api/stock/moves" && method === "POST") {
      const body = await readBody(req);
      const material = (db.materials || []).find((m) => m.id === body.materialId);
      if (!material) { sendJson(res, 400, { error: "원부자재를 고르세요." }); return; }
      const location = String(body.location || "").trim();
      if (!locations.some((l) => l.key === location)) { sendJson(res, 400, { error: "보관처를 고르세요." }); return; }
      const type = String(body.type || "");
      const date = dateOnly(body.date) || kstToday();
      const memo = String(body.memo || "").trim().slice(0, 300);
      const base = { materialId: material.id, date, memo, createdAt: now(), createdBy: who };
      const rows = [];
      if (type === "move") {
        const to = String(body.toLocation || "").trim();
        if (!locations.some((l) => l.key === to) || to === location) { sendJson(res, 400, { error: "받는 보관처를 고르세요." }); return; }
        const qty = qtyOf(body.qty);
        if (qty <= 0) { sendJson(res, 400, { error: "수량을 입력하세요." }); return; }
        const pair = id("mvpair");
        rows.push({ ...base, id: id("mv"), type: "move_out", location, qty, pairId: pair });
        rows.push({ ...base, id: id("mv"), type: "move_in", location: to, qty, pairId: pair });
      } else if (type === "adjust") {
        const counted = qtyOf(body.counted);
        const current = inventory.stockByLocation(await erp.list("stockMoves"))[`${material.id}|${location}`] || 0;
        const diff = Math.round((counted - current) * 1000) / 1000;
        if (!diff) { sendJson(res, 400, { error: "센 수량이 지금 재고와 같습니다." }); return; }
        rows.push({ ...base, id: id("mv"), type: "adjust", location, qty: diff, memo: memo || `실사 ${counted} (기존 ${current})` });
      } else if (["in", "out"].includes(type)) {
        const qty = qtyOf(body.qty);
        if (qty <= 0) { sendJson(res, 400, { error: "수량을 입력하세요." }); return; }
        rows.push({ ...base, id: id("mv"), type, location, qty, unitPrice: Math.max(0, number(body.unitPrice)) || undefined });
      } else {
        sendJson(res, 400, { error: "구분을 고르세요." });
        return;
      }
      for (const r of rows) await erp.put("stockMoves", r);
      sendJson(res, 201, { moves: rows });
      return;
    }

    const voidMatch = pathname.match(/^\/api\/stock\/moves\/([^/]+)\/void$/);
    if (voidMatch && method === "POST") {
      const all = await erp.list("stockMoves");
      const target = all.find((m) => m.id === voidMatch[1]);
      if (!target) { sendJson(res, 404, { error: "기록을 찾을 수 없습니다." }); return; }
      if (target.refType === "production") { sendJson(res, 400, { error: "생산투입은 생산 기록을 취소하세요." }); return; }
      // 이동은 짝까지 함께 무른다.
      for (const m of all.filter((x) => x.id === target.id || (target.pairId && x.pairId === target.pairId))) {
        await erp.put("stockMoves", { ...m, voided: true, voidedAt: now(), voidedBy: who });
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    const settingMatch = pathname.match(/^\/api\/stock\/settings\/([^/]+)$/);
    if (settingMatch && method === "PUT") {
      const body = await readBody(req);
      if (!(db.materials || []).some((m) => m.id === settingMatch[1])) { sendJson(res, 404, { error: "원부자재를 찾을 수 없습니다." }); return; }
      const prior = (await erp.get("stockSettings", settingMatch[1])) || { id: settingMatch[1] };
      const next = { ...prior, updatedAt: now() };
      for (const key of ["safetyStock", "orderMultiple", "leadTimeDays"]) if (key in body) next[key] = Math.max(0, qtyOf(body[key]));
      if ("unit" in body) next.unit = String(body.unit || "").trim().slice(0, 20);
      if ("tracked" in body) next.tracked = body.tracked !== false && body.tracked !== "false";
      await erp.put("stockSettings", next);
      sendJson(res, 200, { setting: next });
      return;
    }

    const productMatch = pathname.match(/^\/api\/stock\/products(?:\/([^/]+))?$/);
    if (productMatch && (method === "POST" || method === "PUT")) {
      const body = await readBody(req);
      const prior = productMatch[1] ? await erp.get("stockProducts", productMatch[1]) : null;
      if (productMatch[1] && !prior) { sendJson(res, 404, { error: "제품을 찾을 수 없습니다." }); return; }
      // 줄 방식: unit = 완제품 1개당 수량(재고에서 빠짐), lot = 생산(발주) 1회당 금액(염색비·금형비처럼 건당 비용, 재고 영향 없음).
      // 숫자로 못 읽는 줄은 예전처럼 조용히 버리지 않고 몇 번째 줄인지 알려 준다.
      const lines = [];
      const problems = [];
      (Array.isArray(body.lines) ? body.lines : []).forEach((l, i) => {
        const materialId = String(l.materialId || "");
        const basis = l.basis === "lot" ? "lot" : "unit";
        const raw = String(basis === "lot" ? (l.perLot ?? "") : (l.perUnit ?? "")).trim();
        if (!materialId && !raw) return; // 빈 줄
        const n = i + 1;
        if (!materialId || !(db.materials || []).some((m) => m.id === materialId)) { problems.push(`${n}번째 줄: 원부자재를 목록에서 고르세요.`); return; }
        const value = Math.max(0, qtyOf(raw));
        if (!/^[\d,]*\.?\d+$/.test(raw.replace(/,/g, "")) || value <= 0) {
          problems.push(`${n}번째 줄: ${basis === "lot" ? "1회당 금액(원)" : "1개당 수량"}을 숫자로만 적으세요${raw ? ` (지금: "${raw.slice(0, 20)}")` : ""}.`);
          return;
        }
        lines.push(basis === "lot"
          ? { materialId, basis, perLot: Math.round(value), memo: String(l.memo || "").trim().slice(0, 100) }
          : { materialId, basis, perUnit: value, lossRate: Math.min(100, Math.max(0, qtyOf(l.lossRate))) });
      });
      if (problems.length) { sendJson(res, 400, { error: problems.join(" ") }); return; }
      const rec = {
        ...(prior || { id: id("bom"), createdAt: now() }),
        name: String(body.name || prior?.name || "").trim().slice(0, 200),
        unit: String(body.unit || prior?.unit || "개").trim().slice(0, 20),
        lines,
        memo: String(body.memo ?? prior?.memo ?? "").trim().slice(0, 500),
        updatedAt: now()
      };
      if (!rec.name) { sendJson(res, 400, { error: "제품명을 입력하세요." }); return; }
      if (!rec.lines.length) { sendJson(res, 400, { error: "원부자재를 한 줄 이상 넣으세요." }); return; }
      await erp.put("stockProducts", rec);
      sendJson(res, prior ? 200 : 201, { product: rec });
      return;
    }
    if (productMatch && productMatch[1] && method === "DELETE") {
      if ((await erp.list("stockRuns")).some((r) => r.productId === productMatch[1] && r.status !== "cancelled")) {
        sendJson(res, 400, { error: "생산 기록이 있는 제품은 지울 수 없습니다." });
        return;
      }
      await erp.remove("stockProducts", productMatch[1]);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 생산 기록. 완료하면 BOM 대로 그 공장 재고에서 생산투입을 만든다.
    if (pathname === "/api/stock/runs" && method === "POST") {
      const body = await readBody(req);
      const product = await erp.get("stockProducts", String(body.productId || ""));
      if (!product) { sendJson(res, 400, { error: "제품을 고르세요." }); return; }
      const location = String(body.location || "").trim();
      if (!locations.some((l) => l.key === location)) { sendJson(res, 400, { error: "생산처를 고르세요." }); return; }
      const quantity = Math.round(qtyOf(body.quantity));
      if (quantity <= 0) { sendJson(res, 400, { error: "생산 수량을 입력하세요." }); return; }
      const run = {
        id: id("run"), productId: product.id, productName: product.name, location, quantity,
        date: dateOnly(body.date) || kstToday(), status: body.status === "done" ? "done" : "planned",
        memo: String(body.memo || "").trim().slice(0, 300), createdAt: now(), createdBy: who
      };
      await erp.put("stockRuns", run);
      if (run.status === "done") {
        for (const m of inventory.consumptionMoves(run, product)) await erp.put("stockMoves", { ...m, id: id("mv"), createdAt: now(), createdBy: who });
      }
      sendJson(res, 201, { run });
      return;
    }

    const runAction = pathname.match(/^\/api\/stock\/runs\/([^/]+)\/(complete|cancel)$/);
    if (runAction && method === "POST") {
      const body = await readBody(req);
      const run = await erp.get("stockRuns", runAction[1]);
      if (!run) { sendJson(res, 404, { error: "생산 기록을 찾을 수 없습니다." }); return; }
      if (runAction[2] === "complete") {
        if (run.status !== "planned") { sendJson(res, 400, { error: "예정 상태만 완료할 수 있습니다." }); return; }
        const product = await erp.get("stockProducts", run.productId);
        if (!product) { sendJson(res, 400, { error: "제품 구성이 지워졌습니다." }); return; }
        // 실제 생산 수량이 예정과 다르면 바꿔서 완료한다.
        if (body.quantity) run.quantity = Math.max(1, Math.round(qtyOf(body.quantity)));
        run.date = dateOnly(body.date) || kstToday();
        run.status = "done";
        run.completedAt = now();
        for (const m of inventory.consumptionMoves(run, product)) await erp.put("stockMoves", { ...m, id: id("mv"), createdAt: now(), createdBy: who });
      } else {
        if (run.status === "done") {
          for (const m of (await erp.list("stockMoves")).filter((x) => x.refType === "production" && x.refId === run.id)) {
            await erp.put("stockMoves", { ...m, voided: true, voidedAt: now(), voidedBy: who });
          }
        }
        run.status = "cancelled";
        run.cancelledAt = now();
      }
      run.updatedAt = now();
      await erp.put("stockRuns", run);
      sendJson(res, 200, { run });
      return;
    }

    sendJson(res, 404, { error: "지원하지 않는 요청입니다." });
    return;
  }

  // --- v2 판매 파이프라인 -------------------------------------------------------
  // 주문접수 → 명세서 → 업체전달 → 청구·계산서 → 입금확인. 판매주문은 erp
  // 저장소에, 명세서는 기존 '명세서 발행'(purchaseOrders) 기록으로 만든다.
  // --- v2 경영 KPI·손익: kpi.html 저장소 + v2 참고값 -------------------------------
  if (pathname === "/api/kpi/state" || pathname === "/api/kpi/v2-summary") {
    if (!requirePermission(actor, res, "kpi", "view")) return;
    if (pathname === "/api/kpi/state" && method === "GET") {
      const rec = await erp.get("settings", "kpiState");
      sendJson(res, 200, { state: rec?.state || null, rev: rec?.rev || 0, updatedAt: rec?.updatedAt || "", updatedBy: rec?.updatedBy || "" });
      return;
    }
    if (pathname === "/api/kpi/state" && method === "PUT") {
      if (!requirePermission(actor, res, "kpi", "edit")) return;
      const body = await readBody(req);
      if (!body.state || typeof body.state !== "object" || !body.state.months) { sendJson(res, 400, { error: "KPI 값이 비었습니다." }); return; }
      const prev = await erp.get("settings", "kpiState");
      if (prev && Number(body.rev || 0) !== Number(prev.rev || 0)) { sendJson(res, 409, { error: "다른 곳에서 먼저 고쳤습니다.", rev: prev.rev }); return; }
      const rev = Number(prev?.rev || 0) + 1;
      await erp.put("settings", { id: "kpiState", state: body.state, rev, updatedAt: now(), updatedBy: actor.name || actor.email || "" });
      // 하루 한 벌씩 되돌릴 수 있게 남긴다.
      await erp.put("kpiHistory", { id: kstToday(), state: body.state, rev, savedAt: now() });
      sendJson(res, 200, { rev });
      return;
    }
    if (pathname === "/api/kpi/v2-summary" && method === "GET") {
      const ym = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") || "") ? url.searchParams.get("month") : kstToday().slice(0, 7);
      const [records, salesOrders, bills, loans, loanPays, schedules] = await Promise.all(
        ["monthlyBoard", "salesOrders", "prodBills", "loans", "loanPayments", "cashSchedules"].map((c) => erp.list(c).catch(() => [])));
      const board = monthly.boardRows({ brands: db.brands.filter((b) => (b.type || "brand") === "brand"), requests: db.requests, records, ym });
      const sum = (list, f) => list.reduce((s, x) => s + Math.round(Number(f(x) || 0)), 0);
      const inMonth = (d) => String(d || "").slice(0, 7) === ym;
      const so = salesOrders.filter((o) => o.status !== "cancelled" && inMonth(o.orderDate));
      const pb = bills.filter((b) => !b.voided && inMonth(b.date));
      const activeLoans = loans.filter((l) => !l.closed && !l.rehabCreditor);
      const interest = sum(activeLoans, (l) => loansLib.expectedPayment(l, loansLib.loanBalance(l, loanPays), `${ym}-15`).interest);
      const fixed = schedules.filter((s) => s.active !== false && s.direction !== "in" && s.repeat === "monthly");
      const byCat = {};
      for (const s of fixed) byCat[s.category || "기타"] = (byCat[s.category || "기타"] || 0) + Math.round(Number(s.amount || 0));
      sendJson(res, 200, { month: ym,
        wooof: { brands: board.length, sales: sum(board, (r) => r.sales), shipping: sum(board, (r) => r.shipping), recovered: sum(board, (r) => r.recovered), margin: sum(board, (r) => r.margin) },
        sales: { orders: so.length, total: sum(so, (o) => o.total), supply: sum(so, (o) => o.subtotal) },
        production: { bills: pb.length, total: sum(pb, (b) => b.amount), byPartner: Object.entries(pb.reduce((m, b) => ((m[b.partnerName] = (m[b.partnerName] || 0) + Math.round(b.amount)), m), {})) },
        loans: { interest, count: activeLoans.length },
        fixedCosts: { total: Object.values(byCat).reduce((a, b) => a + b, 0), byCategory: byCat } });
      return;
    }
  }

  // --- v2 입점사 월정산 보드 ----------------------------------------------------
  // 대시보드 '오늘 할 일': 여러 메뉴에 흩어진 대기 건을 권한에 맞게 모은다(이카운트의 미결 현황).
  // --- 고객CS 문자 ----------------------------------------------------------------
  if (pathname === "/api/cs" || pathname.startsWith("/api/cs/")) {
    if (!requirePermission(actor, res, "cs", "view")) return;
    const who = actor.name || actor.email || "";
    const cfg = { id: "cs", templates: null, csPhone: "", ...((await erp.get("settings", "cs")) || {}) };
    const ship = (await erp.get("settings", "shipNotify")) || {};
    if (pathname === "/api/cs" && method === "GET") {
      const messages = (await erp.list("csMessages")).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 200);
      sendJson(res, 200, { templates: csMsg.templatesOf(cfg.templates), vars: csMsg.CS_VARS, csPhone: cfg.csPhone || "", senderNo: ship.senderNo || 0,
        messages, canSend: can(actor, "cs", "send") });
      return;
    }
    if (pathname === "/api/cs/order" && method === "GET") {
      const orderNo = String(url.searchParams.get("orderNo") || "").trim();
      if (!/^\d{8}-\d{7}$/.test(orderNo)) { sendJson(res, 400, { error: "주문번호를 확인하세요(예: 20261204-0000123)." }); return; }
      // pay 에 입금요청으로 들어온 주문이면 그 품목을 쓴다(브랜드별로 나뉘어 있으면 합친다).
      const reqs = db.requests.filter((r) => String(r.orderNo || "").trim() === orderNo && r.status !== "deleted");
      if (reqs.length) {
        const parts = reqs.map(csMsg.orderFromRequest);
        sendJson(res, 200, { order: { ...parts[0], brandName: [...new Set(parts.map((p) => p.brandName))].join(", "),
          items: parts.flatMap((p) => p.items.map((it) => ({ ...it, brandName: p.brandName }))), paid: parts.every((p) => p.paid) } });
        return;
      }
      try {
        const o = await withCafe24Token(db, (token) => cafe24.fetchOrderItemsOnly(token, orderNo, { shopNos: cafe24ShopNos(db) }));
        if (!o) { sendJson(res, 404, { error: "카페24에서 이 주문을 찾지 못했습니다." }); return; }
        const bySupplier = (sid) => db.brands.find((b) => String(b.cafe24Supplier || "").toUpperCase() === String(sid || "").toUpperCase())?.name || "";
        sendJson(res, 200, { order: csMsg.orderFromCafe24(o, bySupplier) });
      } catch (error) {
        sendJson(res, 502, { error: `카페24 주문을 불러오지 못했습니다: ${error.message}` });
      }
      return;
    }
    if (pathname === "/api/cs/templates" && method === "PUT") {
      if (!requirePermission(actor, res, "cs", "send")) return;
      const body = await readBody(req);
      const templates = (Array.isArray(body.templates) ? body.templates : []).slice(0, 30)
        .map((t, i) => ({ id: String(t.id || `t${i}`).slice(0, 40), name: String(t.name || "").trim().slice(0, 40), text: String(t.text || "").slice(0, 1500) }))
        .filter((t) => t.name && t.text);
      await erp.put("settings", { ...cfg, templates: templates.length ? templates : null, csPhone: String(body.csPhone ?? cfg.csPhone ?? "").trim().slice(0, 40) });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/api/cs/send" && method === "POST") {
      if (!requirePermission(actor, res, "cs", "send")) return;
      const body = await readBody(req);
      const phone = csMsg.digitsOnly(body.phone);
      const content = String(body.content || "").trim();
      if (!csMsg.isMobile(phone)) { sendJson(res, 400, { error: "휴대폰 번호를 확인하세요(010으로 시작하는 10~11자리)." }); return; }
      if (!content) { sendJson(res, 400, { error: "보낼 내용을 적으세요." }); return; }
      const left = csMsg.unfilled(content);
      if (left.length) { sendJson(res, 400, { error: `채우지 않은 칸이 있습니다: ${left.map((x) => `{${x}}`).join(", ")}` }); return; }
      if (!ship.senderNo) { sendJson(res, 400, { error: "발신번호가 없습니다. 관리/설정 › 알림 설정에서 문자 발신번호를 고르세요." }); return; }
      const type = csMsg.smsType(content);
      const rec = { id: id("csm"), at: now(), by: who, orderNo: String(body.orderNo || "").slice(0, 30), brandName: String(body.brandName || "").slice(0, 100),
        templateId: String(body.templateId || "").slice(0, 40), templateName: String(body.templateName || "").slice(0, 40), items: (body.items || []).slice(0, 20).map((x) => String(x).slice(0, 120)),
        phoneMasked: csMsg.maskPhone(phone), content, type, bytes: csMsg.smsBytes(content), ok: false, error: "" };
      try {
        await withCafe24Token(db, (token) => cafe24.sendSms(token, { shopNo: 1, senderNo: ship.senderNo, content, recipients: [phone], type, title: type === "LMS" ? "[우프] 주문 안내" : "" }));
        rec.ok = true;
      } catch (error) {
        rec.error = String(error.message || error).slice(0, 300);
      }
      await erp.put("csMessages", rec); // 받는 번호는 가린 것만 남긴다
      addAudit(db, actor, "create", "csMessage", rec.id, `고객CS 문자 ${rec.ok ? "발송" : "실패"} ${rec.orderNo} ${rec.phoneMasked}`, null, null);
      await writeDb(db);
      if (!rec.ok) { sendJson(res, 502, { error: `문자를 보내지 못했습니다: ${rec.error}`, message: rec }); return; }
      sendJson(res, 200, { message: rec });
      return;
    }
    sendJson(res, 404, { error: "지원하지 않는 요청입니다." });
    return;
  }

  // 계산서 발행 요청 — 판매 주문·명세서를 모아서(2026-12-10 사용자).
  if (pathname === "/api/invoice-requests" || pathname.startsWith("/api/invoice-requests/")) {
    const owner = actor.role === "owner";
    const canView = owner || can(actor, "sales", "view") || can(actor, "procurement", "view");
    const canRequest = owner || can(actor, "sales", "edit") || can(actor, "procurement", "edit");
    const canIssue = owner || can(actor, "sales", "invoice");
    if (!canView) { sendJson(res, 403, { error: "계산서 요청을 볼 권한이 없습니다." }); return; }
    const who = actor.name || actor.email || "";
    const orders = await erp.list("salesOrders");
    const docs = (db.purchaseOrders || []).filter((p) => ["statement", "invoice"].includes(p.docType));
    // key → 실제로 계산서를 걸 대상(주문에 딸린 명세서는 주문).
    const resolve = (key) => {
      const [src, rid] = String(key || "").split(":");
      if (src === "sales") { const o = orders.find((x) => x.id === rid && !sales.isConsign(x)); return o ? { kind: "sales", rec: o } : null; }
      const d = docs.find((x) => x.id === rid);
      if (!d) return null;
      const o = orders.find((x) => x.statementId === d.id && !x.cancelledAt);
      return o ? { kind: "sales", rec: o } : { kind: "doc", rec: d };
    };
    const assignees = db.admins.filter((a) => a.isActive !== false && (a.role === "owner" || can(a, "sales", "invoice"))).map((a) => ({ id: a.id, name: a.name || a.email }));
    // 기본 담당자: 마지막으로 고른 사람 → (대표 말고) 발행 권한자가 한 명뿐이면 그 사람.
    const staff = db.admins.filter((a) => a.isActive !== false && a.role !== "owner" && can(a, "sales", "invoice"));
    const defaultAssignee = async () => (await erp.get("settings", "salesInvoice"))?.assigneeId || (staff.length === 1 ? staff[0].id : "");

    if (pathname === "/api/invoice-requests" && method === "GET") {
      sendJson(res, 200, { rows: invoiceReq.invoiceRows({ orders, docs, partners: db.partners }), assignees,
        assigneeId: await defaultAssignee(), types: sales.INVOICE_TYPES, canIssue, canRequest });
      return;
    }
    if (pathname === "/api/invoice-requests" && method === "POST") {
      if (!canRequest) { sendJson(res, 403, { error: "계산서 요청 권한이 없습니다." }); return; }
      const body = await readBody(req);
      const keys = [...new Set(Array.isArray(body.targets) ? body.targets : [])];
      const targets = [...new Map(keys.map(resolve).filter(Boolean).map((t) => [`${t.kind}:${t.rec.id}`, t])).values()];
      if (!targets.length) { sendJson(res, 400, { error: "계산서를 요청할 주문·명세서를 고르세요." }); return; }
      const assignee = db.admins.find((a) => a.id === body.assigneeId && a.isActive !== false);
      const done = [];
      const skipped = [];
      for (const t of targets) {
        // 이미 발행한 계산서는 다시 요청으로 되돌리지 않는다(고치려면 수정세금계산서).
        if (t.rec.invoice?.status === "issued") { skipped.push(t.rec.code || t.rec.docNo); continue; }
        const partner = db.partners.find((p) => p.id === t.rec.partnerId);
        // 이메일은 한 건일 때만 화면 값, 여러 건이면 거래처마다 등록된 발행 이메일. 입금기한을 비우면 주문·문서의 기한.
        const fields = { ...body, email: targets.length === 1 && body.email ? body.email : partner?.invoiceEmail || "", dueDate: body.dueDate || t.rec.dueDate || "" };
        t.rec.invoice = invoiceReq.requestInvoice(t.rec.invoice, fields, { partner, assignee, who, now: now(), today: kstToday() });
        t.rec.updatedAt = now();
        if (t.kind === "sales") {
          t.rec.history = [...(t.rec.history || []), { at: now(), by: who, action: "청구·계산서 요청", note: `${t.rec.invoice.type} · 발행일 ${t.rec.invoice.issueDate}` }].slice(-50);
          await erp.put("salesOrders", t.rec);
        }
        done.push(t);
      }
      if (done.some((t) => t.kind === "doc")) await writeDb(db);
      if (assignee) await erp.put("settings", { ...((await erp.get("settings", "salesInvoice")) || {}), id: "salesInvoice", assigneeId: assignee.id });
      const rows = invoiceReq.invoiceRows({ orders: done.filter((t) => t.kind === "sales").map((t) => t.rec), docs: done.filter((t) => t.kind === "doc").map((t) => t.rec), partners: db.partners })
        .filter(invoiceReq.isWaiting);
      if (rows.length) pushNotice("invoice_request", invoiceReq.invoiceNoticeText(rows, { assignee: assignee ? (assignee.name || assignee.email) : "", by: who }),
        { type: "invoiceRequest", id: done[0].rec.id }, { teamSend: body.teamSend === true });
      sendJson(res, 200, { ok: true, count: done.length, skipped });
      return;
    }
    const act = pathname.match(/^\/api\/invoice-requests\/(issue|cancel)$/);
    if (act && method === "POST") {
      if (act[1] === "issue" ? !canIssue : !canRequest) { sendJson(res, 403, { error: "권한이 없습니다." }); return; }
      const body = await readBody(req);
      const targets = (Array.isArray(body.targets) ? body.targets : []).map(resolve).filter((t) => t?.rec.invoice?.requestedAt);
      let changed = 0;
      for (const t of targets) {
        if (act[1] === "issue") {
          if (t.rec.invoice.status === "issued") continue;
          t.rec.invoice = invoiceReq.issueInvoice(t.rec.invoice, { date: dateOnly(body.date), who, today: kstToday() });
          if (t.rec.invoice.type !== "미발행") {
            const cat = { 세금계산서: "매출세금", 영수증: "영수증" }[t.rec.invoice.type] || "기타";
            const partner = db.partners.find((p) => p.id === t.rec.partnerId);
            pushEvidence([{ cat, partner: partner?.name || "", amount: Number(t.rec.total || 0),
              memo: [t.rec.invoice.type === "계산서" ? "계산서(면세)" : "", t.rec.invoice.content || t.rec.title || "", t.rec.code || t.rec.docNo].filter(Boolean).join(" · ") }],
            who, { type: t.kind === "sales" ? "salesOrder" : "purchaseOrder", id: t.rec.id });
          }
        } else {
          if (t.rec.invoice.status === "issued") continue; // 발행한 건은 요청 취소가 아니라 수정세금계산서로
          delete t.rec.invoice;
        }
        t.rec.updatedAt = now();
        if (t.kind === "sales") {
          t.rec.history = [...(t.rec.history || []), { at: now(), by: who, action: act[1] === "issue" ? "계산서 발행 완료" : "계산서 요청 취소", note: t.rec.invoice?.issuedAt || "" }].slice(-50);
          await erp.put("salesOrders", t.rec);
        }
        changed += 1;
      }
      if (targets.some((t) => t.kind === "doc")) await writeDb(db);
      sendJson(res, 200, { ok: true, count: changed });
      return;
    }
    sendJson(res, 404, { error: "지원하지 않는 요청입니다." });
    return;
  }

  if (pathname === "/api/todo" && method === "GET") {
    const owner = actor.role === "owner";
    const items = [];
    const push = (key, label, list, amountOf, go, tone = "") => {
      if (!list.length) return;
      items.push({ key, label, count: list.length, amount: amountOf ? list.reduce((s, x) => s + Number(amountOf(x) || 0), 0) : null, go, tone });
    };
    if (can(actor, "requests", "view")) {
      push("requests", "입금 대기 입금요청", db.requests.filter((r) => ["pending", "await_deposit"].includes(r.status)), (r) => r.depositAmount, { tab: "requests" });
    }
    const pays = can(actor, "payments", "view") || owner ? await erp.list("payments") : [];
    if (owner || can(actor, "payments", "approve")) push("approve", "대표 허가 필요 지급요청", pays.filter((p) => p.status === "awaiting_approval"), (p) => p.amount, { tab: "payments" }, "warn");
    if (owner || can(actor, "payments", "confirm")) push("confirm", "확인 대기 지급요청", pays.filter((p) => p.status === "requested"), (p) => p.amount, { tab: "payments" });
    if (owner || can(actor, "payments", "pay")) {
      const today = kstToday();
      push("pay", "지급할 지급요청", pays.filter((p) => p.status === "confirmed"), (p) => p.amount, { tab: "payments" });
      push("payLate", "기한 지난 지급요청", pays.filter((p) => ["requested", "confirmed", "awaiting_approval"].includes(p.status) && p.dueDate && p.dueDate < today), (p) => p.amount, { tab: "payments" }, "danger");
    }
    if (owner || can(actor, "procurement", "view") || can(actor, "stock", "view")) {
      const ctx = await receiptCtx(db);
      const today = kstToday();
      const soon = poReceipt.addDays(today, 7);
      const plans = (db.purchaseOrders || []).map((po) => poReceipt.receiptPlan(po, ctx, today)).filter((p) => p && (p.expected <= soon || p.blockers.length));
      push("receipts", "입고예정 발주", plans, null, { tab: "dashboard", modal: "receipts" }, plans.some((p) => p.overdue) ? "warn" : "");
      push("stockPending", "재고 반영 대기(입고 후)", (db.purchaseOrders || []).filter((po) => po.receipt?.pendingLines?.length), null, { tab: "dashboard", modal: "receipts" });
    }
    if (owner || can(actor, "sales", "view")) {
      const so = await erp.list("salesOrders").catch(() => []);
      if (owner || can(actor, "sales", "invoice")) {
        const waiting = invoiceReq.invoiceRows({ orders: so.filter((o) => !o.onHold), docs: (db.purchaseOrders || []).filter((p) => ["statement", "invoice"].includes(p.docType)), partners: db.partners })
          .filter(invoiceReq.isWaiting);
        push("invoiceWait", "계산서 발행 대기", waiting, (r) => r.total, { tab: "trade", sub: "sales", filter: "invoices" }, "warn");
      }
      push("salesLate", "입금기한 지난 판매 미수", so.filter((o) => o.dueDate && o.dueDate < kstToday() && sales.remaining(o) > 0 && !["cancelled", "on_hold"].includes(sales.deriveStage(o))), (o) => sales.remaining(o), { tab: "trade", sub: "sales" }, "danger");
    }
    if (owner || can(actor, "cash", "edit")) {
      push("questions", "답할 확인 필요", (await erp.list("setupQuestions")).filter((q) => q.status === "open"), null, { tab: "setup" });
    }
    if (owner || can(actor, "payments", "view") || can(actor, "requests", "view") || can(actor, "cash", "view")) {
      push("notices", "안 보낸 메신저 알림", (await erp.list("notices")).filter((n) => !(n.shares || []).length), null, { tab: "messenger" });
    }
    if (owner || can(actor, "settlement", "view")) {
      const prev = closing.prevMonth(kstToday().slice(0, 7));
      const c = await closingState();
      if (!closing.isLocked(c, prev)) items.push({ key: "closing", label: `지난달(${prev}) 마감 전`, count: null, amount: null, go: { tab: "closing" }, tone: "" });
    }
    sendJson(res, 200, { items, today: kstToday() });
    return;
  }

  // 카페24 자동 입금확인: 통장 내역이 들어 있으므로 주문매칭(클로브) 권한자만 본다.
  if (pathname === "/api/deposit-confirm" || pathname.startsWith("/api/deposit-confirm/")) {
    if (!can(actor, "reconcile", "view")) { sendJson(res, 403, { error: "입금 대사(클로브) 권한이 없습니다." }); return; }
    const who = actor.name || actor.email || "";
    if (pathname === "/api/deposit-confirm" && method === "GET") {
      const cfg = await depositConfirmSettings();
      const history = (await erp.list("depositConfirms")).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 100);
      sendJson(res, 200, { settings: { mode: cfg.mode, windowDays: cfg.windowDays, lookbackDays: cfg.lookbackDays, accountIds: cfg.accountIds || [] },
        lastRun: cfg.lastRun || null, history, writeScope: /mall\.write_order/.test(cafe24.CAFE24_SCOPE), isOwner: actor.role === "owner", canApply: can(actor, "reconcile", "apply") });
      return;
    }
    if (pathname === "/api/deposit-confirm/run" && method === "POST") {
      const body = await readBody(req);
      const apply = Boolean(body.apply);
      if (apply && !can(actor, "reconcile", "apply")) { sendJson(res, 403, { error: "입금확인 처리 권한이 없습니다." }); return; }
      sendJson(res, 200, { lastRun: await runDepositConfirm({ apply, by: who }) });
      return;
    }
    if (pathname === "/api/deposit-confirm/confirm" && method === "POST") {
      if (!can(actor, "reconcile", "apply")) { sendJson(res, 403, { error: "입금확인 처리 권한이 없습니다." }); return; }
      const body = await readBody(req);
      const orderId = String(body.orderId || "");
      const cfg = await depositConfirmSettings();
      const item = (cfg.lastRun?.check || []).find((x) => x.orderId === orderId) || (cfg.lastRun?.sure || []).find((x) => x.orderId === orderId);
      if (!item) { sendJson(res, 404, { error: "확인할 주문을 찾을 수 없습니다. 먼저 [지금 확인]을 누르세요." }); return; }
      const tx = (item.txs || [item.tx]).find((t) => t && String(t.txId) === String(body.txId || "")) || null;
      if (await erp.get("depositConfirms", `dc:${orderId}`)) { sendJson(res, 400, { error: "이미 입금확인한 주문입니다." }); return; }
      if (tx && (await erp.list("depositConfirms")).some((x) => x.txId === tx.txId)) { sendJson(res, 400, { error: "그 입금은 이미 다른 주문에 썼습니다." }); return; }
      const res2 = await withCafe24Token(db, (token) => cafe24.markOrdersPaid(token, item.shopNo, [orderId]));
      if (!res2.some((x) => String(x.order_id) === orderId && String(x.status) === "paid")) { sendJson(res, 502, { error: "카페24가 입금확인을 받아들이지 않았습니다." }); return; }
      const rec = { id: `dc:${orderId}`, orderId, shopNo: item.shopNo, amount: item.amount, depositor: item.depositor, txId: tx?.txId || "", txAt: tx?.at || "", txName: tx?.name || "", at: now(), by: who, manual: true };
      await erp.put("depositConfirms", rec);
      cfg.lastRun.check = (cfg.lastRun.check || []).filter((x) => x.orderId !== orderId);
      await erp.put("settings", cfg);
      pushNotice("deposit_confirm", { items: [rec], by: who }, { type: "cafe24", id: orderId });
      sendJson(res, 200, { confirmed: rec });
      return;
    }
    if (pathname === "/api/deposit-confirm/settings" && method === "PUT") {
      if (actor.role !== "owner") { sendJson(res, 403, { error: "대표만 바꿀 수 있습니다." }); return; }
      const body = await readBody(req);
      const cur = await depositConfirmSettings();
      const next = { ...cur,
        mode: ["off", "preview", "auto"].includes(body.mode) ? body.mode : cur.mode,
        windowDays: Math.min(30, Math.max(1, Number(body.windowDays || cur.windowDays))),
        accountIds: Array.isArray(body.accountIds) ? body.accountIds.map(Number).filter(Number.isFinite) : cur.accountIds,
        updatedBy: who, updatedAt: now() };
      if (next.mode === "auto" && !/mall\.write_order/.test(cafe24.CAFE24_SCOPE)) { sendJson(res, 400, { error: "카페24 주문 쓰기 권한(mall.write_order)이 없어 자동 입금확인을 켤 수 없습니다." }); return; }
      await erp.put("settings", next);
      addAudit(db, actor, "update", "settings", "depositConfirm", `카페24 자동 입금확인: ${next.mode}`, { mode: cur.mode }, { mode: next.mode });
      await writeDb(db);
      sendJson(res, 200, { settings: next });
      return;
    }
    sendJson(res, 404, { error: "없는 기능입니다." });
    return;
  }

  // 메신저 공유함: 알림 목록·복사/보내기 기록·채널톡 설정(설정은 대표만).
  if (pathname === "/api/notices" || pathname.startsWith("/api/notices/") || pathname.startsWith("/api/messenger/")) {
    const canSee = actor.role === "owner" || can(actor, "payments", "view") || can(actor, "requests", "view") || can(actor, "cash", "view");
    if (!canSee) { sendJson(res, 403, { error: "공유함을 볼 권한이 없습니다." }); return; }
    const who = actor.name || actor.email || "";
    // 알림 종류마다 그 메뉴를 볼 수 있는 사람에게만.
    const kindVisible = (kind) => actor.role === "owner"
      || (kind.startsWith("request_") ? can(actor, "requests", "view")
        : kind.startsWith("payment_") ? can(actor, "payments", "view")
          : kind === "closing" ? can(actor, "settlement", "view")
            : kind === "deposit_confirm" ? (can(actor, "pipeline", "view") || can(actor, "reconcile", "view") || can(actor, "requests", "view"))
            : kind === "daily" ? can(actor, "cash", "view") : true);
    if (pathname === "/api/notices" && method === "GET") {
      const list = (await erp.list("notices")).filter((n) => kindVisible(n.kind)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 300);
      const cfg = await messengerSettings();
      sendJson(res, 200, { notices: list, kinds: notify.NOTICE_KINDS, settings: actor.role === "owner" ? cfg : { mode: cfg.mode },
        channelReady: actor.role === "owner" && notify.channelConfigured() && cfg.mode !== "off", keysPresent: notify.channelConfigured(), isOwner: actor.role === "owner" });
      return;
    }
    if (pathname === "/api/notices" && method === "POST") {
      const body = await readBody(req);
      // 증빙 발행 완료: 칸(분류·거래처·금액·내용)으로 받아 정해진 문구로 만든다.
      if (body.kind === "evidence") {
        const items = (Array.isArray(body.items) ? body.items : []).slice(0, 50)
          .map((x) => ({ cat: notify.EVIDENCE_KINDS.includes(x.cat) ? x.cat : "기타", partner: String(x.partner || "").trim().slice(0, 60), amount: x.amount, memo: String(x.memo || "").trim().slice(0, 120) }))
          .filter((x) => x.partner || Number(String(x.amount || 0).replace(/,/g, "")));
        if (!items.length) { sendJson(res, 400, { error: "증빙 한 줄 이상을 적어 주세요." }); return; }
        const n = notify.noticeFor("evidence", { items });
        const rec = { id: id("ntc"), kind: "evidence", title: n.title, text: n.text, items: n.items, refType: "", refId: "", createdAt: now(), createdBy: who, shares: [] };
        await erp.put("notices", rec);
        sendJson(res, 201, { notice: rec });
        return;
      }
      const text = String(body.text || "").trim().slice(0, 4000);
      if (!text) { sendJson(res, 400, { error: "보낼 내용을 적어 주세요." }); return; }
      const kind = body.kind === "daily" ? "daily" : "manual";
      const rec = { id: id("ntc"), kind, title: String(body.title || text.split("\n")[0]).slice(0, 120), text, refType: "", refId: "", createdAt: now(), createdBy: who, shares: [] };
      await erp.put("notices", rec);
      sendJson(res, 201, { notice: rec });
      return;
    }
    const share = pathname.match(/^\/api\/notices\/([^/]+)\/share$/);
    if (share && method === "POST") {
      const body = await readBody(req);
      const rec = await erp.get("notices", decodeURIComponent(share[1]));
      if (!rec || !kindVisible(rec.kind)) { sendJson(res, 404, { error: "알림을 찾을 수 없습니다." }); return; }
      if (body.via === "channel" && actor.role !== "owner") { sendJson(res, 403, { error: "채널톡 보내기는 대표만 할 수 있습니다." }); return; }
      let entry = { at: now(), by: who, via: "복사" };
      if (body.via === "channel") {
        const r = await notify.sendToChannel(await messengerSettings(), rec.text);
        if (!r.ok) { sendJson(res, 400, { error: r.error }); return; }
        entry = { at: now(), by: who, via: `채널톡(${r.target === "test" ? "시험" : "팀챗"})` };
      }
      rec.shares = [...(rec.shares || []), entry].slice(-20);
      await erp.put("notices", rec);
      sendJson(res, 200, { notice: rec });
      return;
    }
    if (pathname === "/api/messenger/settings" && method === "PUT") {
      if (actor.role !== "owner") { sendJson(res, 403, { error: "대표만 바꿀 수 있습니다." }); return; }
      const body = await readBody(req);
      const cur = await messengerSettings();
      const next = { ...cur, id: "messenger",
        mode: ["off", "test", "live"].includes(body.mode) ? body.mode : cur.mode,
        groupId: String(body.groupId ?? cur.groupId).replace(/\D/g, ""),
        botName: String(body.botName ?? cur.botName).slice(0, 30),
        testManagerId: String(body.testManagerId ?? cur.testManagerId).replace(/\D/g, ""),
        autoKinds: Array.isArray(body.autoKinds) ? body.autoKinds.filter((k) => notify.NOTICE_KINDS[k]) : cur.autoKinds,
        updatedBy: who, updatedAt: now() };
      await erp.put("settings", next);
      sendJson(res, 200, { settings: next });
      return;
    }
    sendJson(res, 404, { error: "없는 기능입니다." });
    return;
  }

  if (pathname === "/api/closing" || pathname.startsWith("/api/closing/")) {
    if (!requirePermission(actor, res, "settlement", "view")) return;
    const who = actor.name || actor.email || "";
    if (pathname === "/api/closing" && method === "GET") {
      sendJson(res, 200, { closing: await closingState(), canClose: actor.role === "owner" });
      return;
    }
    if (pathname === "/api/closing/check" && method === "GET") {
      const month = closing.isYm(url.searchParams.get("month")) ? url.searchParams.get("month") : closing.prevMonth(kstToday().slice(0, 7));
      const result = await computeClosingCheck(db, month);
      sendJson(res, 200, { ...result, closing: await closingState(), canClose: actor.role === "owner" });
      return;
    }
    if (actor.role !== "owner") { sendJson(res, 403, { error: "마감·해제는 대표만 할 수 있습니다." }); return; }
    const body = await readBody(req);
    const c = await closingState();
    if (pathname === "/api/closing/lock" && method === "POST") {
      const month = String(body.month || "");
      if (!closing.isYm(month)) { sendJson(res, 400, { error: "마감할 달을 고르세요." }); return; }
      if (c.lockedThrough && month <= c.lockedThrough) { sendJson(res, 400, { error: `${c.lockedThrough} 까지 이미 마감되어 있습니다.` }); return; }
      if (month > kstToday().slice(0, 7)) { sendJson(res, 400, { error: "아직 오지 않은 달은 마감할 수 없습니다." }); return; }
      const check = await computeClosingCheck(db, month);
      if (check.open && !String(body.note || "").trim()) { sendJson(res, 400, { error: `끝나지 않은 일이 ${check.open}건 있습니다. 마감하려면 이유를 적어 주세요.`, open: check.open }); return; }
      body.open = check.open;
      c.history = [{ action: "lock", month, by: who, at: now(), note: String(body.note || "").slice(0, 300), open: Number(body.open || 0) }, ...(c.history || [])].slice(0, 100);
      c.lockedThrough = month;
      await erp.put("settings", c);
      addAudit(db, actor, "update", "closing", month, `${month} 월 마감${body.note ? ` (${String(body.note).slice(0, 80)})` : ""}`, null, null);
      await writeDb(db);
      sendJson(res, 200, { closing: c });
      pushNotice("closing", { month, note: String(body.note || "").slice(0, 80), by: who }, { type: "closing", id: month });
      return;
    }
    if (pathname === "/api/closing/unlock" && method === "POST") {
      const month = String(body.month || c.lockedThrough || "");
      const reason = String(body.reason || "").trim();
      if (!closing.isLocked(c, month)) { sendJson(res, 400, { error: "마감된 달이 아닙니다." }); return; }
      if (!reason) { sendJson(res, 400, { error: "마감을 푸는 이유를 적어 주세요." }); return; }
      c.lockedThrough = closing.prevMonth(month) < "2000-01" ? "" : closing.prevMonth(month);
      c.history = [{ action: "unlock", month, by: who, at: now(), note: reason.slice(0, 300) }, ...(c.history || [])].slice(0, 100);
      await erp.put("settings", c);
      addAudit(db, actor, "update", "closing", month, `${month} 마감 해제: ${reason.slice(0, 80)}`, null, null);
      await writeDb(db);
      sendJson(res, 200, { closing: c });
      return;
    }
    sendJson(res, 404, { error: "없는 기능입니다." });
    return;
  }

  if (pathname === "/api/monthly" || pathname.startsWith("/api/monthly/")) {
    if (!requirePermission(actor, res, "settlement", "view")) return;
    const canEdit = actor.role === "owner" || can(actor, "settlement", "edit");
    const who = actor.name || actor.email || "";
    const brandList = db.brands.filter((b) => (b.type || "brand") === "brand");

    if (pathname === "/api/monthly" && method === "GET") {
      const records = await erp.list("monthlyBoard");
      const months = [...new Set([...records.map((r) => r.month), ...db.requests.filter((r) => r.status !== "deleted").map(monthly.requestMonth)])]
        .filter((m) => /^\d{4}-\d{2}$/.test(m)).sort().reverse();
      const ym = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") || "") ? url.searchParams.get("month") : kstToday().slice(0, 7);
      const rows = monthly.boardRows({ brands: brandList, requests: db.requests, records, ym });
      const sum = (f) => rows.reduce((s, r) => s + Number(r[f] || 0), 0);
      sendJson(res, 200, { month: ym, months, rows, canEdit,
        totals: { sales: sum("sales"), shipping: sum("shipping"), recovered: sum("recovered"), margin: sum("margin"),
          checked: rows.filter((r) => r.checked).length, sent: rows.filter((r) => r.sent).length, diffs: rows.filter((r) => r.diffs.length).length },
        brands: brandList.map((b) => ({ id: b.id, name: b.name, code: b.code || "" })) });
      return;
    }

    if (!canEdit) { sendJson(res, 403, { error: "월정산을 고칠 권한이 없습니다." }); return; }

    const rowMatch = pathname.match(/^\/api\/monthly\/(\d{4}-\d{2})\/([^/]+)$/);
    if (rowMatch && method === "PUT") {
      const [, ym, brandId] = rowMatch;
      if (!(await guardOpenMonth(res, ym))) return;
      const brand = brandList.find((b) => b.id === decodeURIComponent(brandId));
      if (!brand) { sendJson(res, 404, { error: "브랜드를 찾을 수 없습니다." }); return; }
      const body = await readBody(req);
      const rid = `${ym}:${brand.id}`;
      const rec = (await erp.get("monthlyBoard", rid)) || { id: rid, month: ym, brandId: brand.id, brandName: brand.name, createdAt: now() };
      for (const k of ["checked", "invoiceRequested", "sent"]) if (k in body) rec[k] = body[k] === true || body[k] === "true";
      for (const k of ["memo", "fixRequest"]) if (k in body) rec[k] = String(body[k] ?? "").slice(0, 500);
      if (body.manual && typeof body.manual === "object") {
        rec.manual = Object.fromEntries(["sales", "shipping", "recovered", "margin"].map((f) => [f, Math.round(number(String(body.manual[f] ?? "").replace(/,/g, "")))]));
      }
      rec.updatedBy = who;
      rec.updatedAt = now();
      rec.editedAt = now();
      await erp.put("monthlyBoard", rec);
      sendJson(res, 200, { record: rec });
      return;
    }

    if (pathname === "/api/monthly/import-sheet" && method === "POST") {
      if (actor.role !== "owner") { sendJson(res, 403, { error: "가져오기는 오너만 할 수 있습니다." }); return; }
      let extract;
      try { extract = await extractSheetWith(MONTHLY_SHEET_ID, MONTHLY_EXTRACT_SCRIPT, "월정산 시트"); } catch (error) { sendJson(res, 502, { error: error.message }); return; }
      const plan = monthly.planMonthlyImport(extract, { brands: brandList, requests: db.requests });
      const stamp = now();
      let saved = 0;
      const closingNow = await closingState();
      for (const r of plan.records.filter((x) => !closing.isLocked(closingNow, x.month))) {
        const prev = await erp.get("monthlyBoard", r.id);
        if (prev?.editedAt) { await erp.put("monthlyBoard", { ...prev, sheet: r.sheet }); continue; } // 손댄 줄은 시트 값만 갱신
        await erp.put("monthlyBoard", { ...r, importedAt: stamp });
        saved += 1;
      }
      const qs = monthly.monthlyQuestions(plan);
      const existingQ = new Map((await erp.list("setupQuestions")).map((x) => [x.id, x]));
      for (const qn of qs) {
        if (existingQ.get(qn.id)?.status === "answered") continue;
        await erp.put("setupQuestions", { ...qn, createdAt: existingQ.get(qn.id)?.createdAt || stamp, updatedAt: stamp });
      }
      addAudit(db, actor, "update", "monthly", "import", `월정산 시트 가져오기: ${Object.keys(extract.months || {}).length}개월, ${plan.records.length}줄, 질문 ${qs.length}건`, null, null);
      await writeDb(db);
      sendJson(res, 200, { months: Object.keys(extract.months || {}).length, records: plan.records.length, saved, unmatched: plan.unmatched.length, questions: qs.length });
      return;
    }

    sendJson(res, 404, { error: "없는 경로입니다." });
    return;
  }

  // --- v2 현금흐름표 (구글시트와 같은 모양: 행=IN/OUT 항목, 열=날짜) -------------------
  if (pathname === "/api/cashflow" || pathname.startsWith("/api/cashflow/")) {
    if (!requirePermission(actor, res, "cash", "view")) return;
    const canEdit = actor.role === "owner" || can(actor, "cash", "edit");
    const who = actor.name || actor.email || "";
    const today = kstToday();
    const monthOf = (v) => (/^\d{4}-\d{2}$/.test(v || "") ? v : today.slice(0, 7));
    const companies = (key) => (key === "wooof" || key === "betters" ? [key] : ["wooof", "betters"]);

    // 그달 v2 예정: 일일 자금보고와 같은 계산을 그달 전체로 돌린다(회사별).
    const planLines = async (month, companyKey) => {
      const days = cashFlow.monthDays(month);
      const start = days[0].date;
      const span = days.length - 1;
      const [schedules, pays, loans, loanPays, plan, rehabPays, so] = await Promise.all([
        erp.list("cashSchedules"), erp.list("payments").catch(() => []), erp.list("loans"), erp.list("loanPayments"),
        erp.get("rehabPlan", "current"), erp.list("rehabPayments"), erp.list("salesOrders").catch(() => [])]);
      const out = [];
      for (const co of companies(companyKey)) {
        const end = payments.addDays(start, span);
        const report = cashReport.buildCashReport({
          today: start, days: span, company: co, openingBalance: null,
          schedules: [...schedules, ...loansLib.loanScheduleLines(loans.filter((l) => l.company === co), loanPays, start, end),
            ...(co === "wooof" ? rehab.rehabScheduleLines(plan, rehabPays, start, end) : [])],
          payments: pays.filter((p) => (p.company || "wooof") === co),
          requests: co === "wooof" ? db.requests : [],
          receivables: co === "wooof" ? sales.receivables(so, start) : []
        });
        for (const d of report.days) for (const it of d.items) {
          if (!it.amount) continue;
          out.push({ date: d.date, side: it.direction === "in" ? "in" : "out", amount: it.amount, company: co,
            text: `${it.title || ""} ${it.category || ""}`, title: it.title, source: it.source });
        }
      }
      return out;
    };

    if (pathname === "/api/cashflow" && method === "GET") {
      const month = monthOf(url.searchParams.get("month"));
      // 기본은 두 사업자 합쳐 보기, 필터로 우프컴퍼니 / Betters(개인사업자)만.
      const companyKey = ["wooof", "betters"].includes(url.searchParams.get("company")) ? url.searchParams.get("company") : "";
      const [rows, allCells, actualDoc, plan] = await Promise.all([
        erp.list("cashRows"), erp.list("cashCells"), erp.get("cashActual", month), planLines(month, companyKey)]);
      const cells = allCells.filter((c) => String(c.date).startsWith(month));
      const actual = (actualDoc?.lines || []).filter((l) => !companyKey || l.company === companyKey);
      const grid = cashFlow.buildGrid({ rows, month, cells, actual, plan, today, company: companyKey, actualSynced: Boolean(actualDoc) });
      // 이번 달이면 오늘 시작 잔액(클로브)부터 앞날 잔액을 이어 본다.
      let opening = null;
      let balanceError = "";
      if (month === today.slice(0, 7)) {
        try {
          let sum = 0;
          let any = false;
          for (const co of companies(companyKey)) {
            const company = CASH_COMPANIES.find((c) => c.key === co);
            const companyId = company ? await clobeCompanyIdFor(db, company) : "";
            if (!companyId) continue;
            const acc = await clobeCall(db, "get_bank_accounts", { companyId });
            for (const a of acc.accounts || []) if ((a.currencyCode || "KRW") === "KRW") { sum += Number(a.krwBalance || 0); any = true; }
          }
          opening = any ? sum : null;
          if (!any) balanceError = "클로브가 연결되지 않아 잔액을 이어 볼 수 없습니다.";
        } catch (error) { balanceError = error.message || "클로브 잔액을 불러오지 못했습니다."; }
      }
      sendJson(res, 200, { month, company: companyKey, today, ...grid, balances: cashFlow.balances(grid.days, grid.totals, opening, today),
        opening, balanceError, actualSyncedAt: actualDoc?.syncedAt || "", hasRows: rows.length > 0, canEdit, isOwner: actor.role === "owner", revenueTypes: cashFlow.REVENUE_TYPES });
      return;
    }

    if (!canEdit) { sendJson(res, 403, { error: "현금흐름표를 고칠 권한이 없습니다." }); return; }

    if (pathname === "/api/cashflow/cell" && method === "PUT") {
      const body = await readBody(req);
      const date = dateOnly(body.date);
      const row = await erp.get("cashRows", String(body.rowId || ""));
      if (!date || !row) { sendJson(res, 400, { error: "날짜와 행을 고르세요." }); return; }
      if (!(await guardOpenMonth(res, closing.ym(date)))) return;
      const id = `${date}|${row.id}|manual`;
      const raw = String(body.amount ?? "").replace(/,/g, "").trim();
      if (raw === "") {
        await erp.remove("cashCells", id);
        sendJson(res, 200, { removed: true });
        return;
      }
      const rec = { id, date, rowId: row.id, amount: Math.round(number(raw)), memo: String(body.memo || "").slice(0, 300), source: "manual", by: who, at: now() };
      await erp.put("cashCells", rec);
      sendJson(res, 200, { cell: rec });
      return;
    }

    if (pathname === "/api/cashflow/rows" && method === "POST") {
      const body = await readBody(req);
      const label = String(body.label || "").trim().slice(0, 60);
      const side = body.side === "in" ? "in" : "out";
      if (!label) { sendJson(res, 400, { error: "행 이름을 입력하세요." }); return; }
      const rows = await erp.list("cashRows");
      const rec = { id: id("cfr"), side, label, order: Math.max(0, ...rows.filter((r) => r.side === side).map((r) => Number(r.order || 0))) + 1,
        match: [], company: "", active: true, createdBy: who, createdAt: now() };
      await erp.put("cashRows", rec);
      sendJson(res, 201, { row: rec });
      return;
    }
    const rowEdit = pathname.match(/^\/api\/cashflow\/rows\/([^/]+)$/);
    if (rowEdit && method === "PUT") {
      const rec = await erp.get("cashRows", decodeURIComponent(rowEdit[1]));
      if (!rec) { sendJson(res, 404, { error: "행이 없습니다." }); return; }
      const body = await readBody(req);
      if ("label" in body) rec.label = String(body.label || "").trim().slice(0, 60) || rec.label;
      if ("order" in body) rec.order = number(body.order);
      if ("active" in body) rec.active = body.active !== false && body.active !== "false";
      if ("company" in body) rec.company = ["wooof", "betters"].includes(body.company) ? body.company : "";
      if ("revenueType" in body) rec.revenueType = cashFlow.REVENUE_TYPES[body.revenueType] ? body.revenueType : "";
      if ("match" in body) rec.match = String(Array.isArray(body.match) ? body.match.join(",") : body.match || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20);
      rec.updatedBy = who;
      rec.updatedAt = now();
      await erp.put("cashRows", rec);
      sendJson(res, 200, { row: rec });
      return;
    }

    // 클로브 실제 입출금을 그달(어제까지) 가져와 둔다. 계좌 간 이체는 뺀다.
    if (pathname === "/api/cashflow/sync-clobe" && method === "POST") {
      const body = await readBody(req);
      const month = monthOf(body.month);
      const days = cashFlow.monthDays(month);
      const startDate = days[0].date;
      const endDate = days.at(-1).date < today ? days.at(-1).date : payments.addDays(today, -1);
      if (endDate < startDate) { sendJson(res, 400, { error: "아직 지난 날이 없는 달입니다." }); return; }
      const lines = [];
      const errors = [];
      for (const co of ["wooof", "betters"]) {
        const company = CASH_COMPANIES.find((c) => c.key === co);
        try {
          const companyId = company ? await clobeCompanyIdFor(db, company) : "";
          if (!companyId) { errors.push(`${company?.name || co}: 클로브 연결 없음`); continue; }
          let cursor = null;
          for (let page = 0; page < 40; page += 1) {
            const p = await clobeCall(db, "get_labeled_transactions", { companyId, startDate, endDate, size: 100, ...(cursor ? { cursor } : {}) });
            for (const tx of p.content || []) {
              if (/계좌간/.test(String(tx.category || ""))) continue;
              const side = Number(tx.inAmount || 0) > 0 ? "in" : "out";
              const amount = Math.round(Number(side === "in" ? tx.inAmount : tx.outAmount) || 0);
              if (!amount) continue;
              lines.push({ date: String(tx.transactionAt || "").slice(0, 10), side, amount, company: co, txId: String(tx.transactionId),
                title: tx.transactionName || tx.transactionDescription || tx.businessEntityName || "",
                text: [tx.transactionName, tx.transactionDescription, tx.businessEntityName, tx.customLabel, tx.category].filter(Boolean).join(" ") });
            }
            if (!p.hasNext || !p.nextCursor) break;
            cursor = p.nextCursor;
          }
        } catch (error) { errors.push(`${company?.name || co}: ${error.message}`); }
      }
      await erp.put("cashActual", { id: month, lines, syncedAt: now(), syncedBy: who, errors });
      sendJson(res, 200, { lines: lines.length, errors });
      return;
    }

    // 옛 구글시트(2026_현금흐름표) 가져오기: 행 이름, 1~11월 칸 값, 왼쪽 고정비 목록 → 자금 일정.
    if (pathname === "/api/cashflow/import-sheet" && method === "POST") {
      if (actor.role !== "owner") { sendJson(res, 403, { error: "가져오기는 오너만 할 수 있습니다." }); return; }
      let ex;
      try { ex = await extractSheetWith(CASHFLOW_SHEET_ID, CASHFLOW_EXTRACT_SCRIPT, "현금흐름표"); } catch (error) { sendJson(res, 502, { error: error.message }); return; }
      const stamp = now();
      const rowId = (side, label) => `cfr:${side}:${label}`;
      // 클로브 거래처 이름이 시트 행 이름과 다른데 확실한 것만 미리 이어 둔다(나머지는 '기타' 칸에서 사람이 보낸다).
      const SAFE_MATCH = { "스마트스토어": ["네이버파이낸셜"], "페이코": ["엔에이치엔페이코"], "마켓컬리": ["컬리", "더즌"], "29cm": ["무신사"],
        "쿠팡": ["쿠팡페이"], "딱펫": ["제이엔씨"], "현대M몰": ["현대홈쇼핑"] };
      for (const r of ex.rows || []) {
        const prev = await erp.get("cashRows", rowId(r.side, r.label));
        const match = prev?.match?.length ? prev.match : (r.side === "in" ? SAFE_MATCH[r.label] || [] : []);
        const revenueType = prev?.revenueType ?? (r.side === "in" ? (/외주/.test(r.label) ? "service_fee" : /^기타/.test(r.label) ? "" : "product_sales") : "");
        await erp.put("cashRows", { ...(prev || { company: "", active: true }), match, revenueType, id: rowId(r.side, r.label), side: r.side, label: prev?.label || r.label,
          order: prev?.order ?? r.order, source: "현금흐름표 시트", importedAt: stamp });
      }
      // 사업구조 지침(2026-11-15)에 따라 시트에 없던 행을 더한다. 이미 있으면(고쳤으면) 그대로.
      const EXTRA_ROWS = [
        { side: "in", label: "픽키파크 운영대행비·실비", order: 90, company: "wooof", revenueType: "agency_fee", match: ["박상민", "픽키파크"] },
        { side: "in", label: "MIH ITIT 운영 용역", order: 91, company: "betters", revenueType: "service_fee", match: ["엠아이", "MIH"] },
        { side: "out", label: "비스타디아 측 재발행(ITIT)", order: 90, company: "betters", revenueType: "pass_through", match: ["공간사용료", "비스타디아"] }
      ];
      for (const r of EXTRA_ROWS) {
        const rid = rowId(r.side, r.label);
        if (await erp.get("cashRows", rid)) continue;
        await erp.put("cashRows", { id: rid, ...r, active: true, source: "사업구조 지침", importedAt: stamp });
      }
      for (const c of ex.cells || []) {
        const rid = rowId(c.side, c.label);
        await erp.put("cashCells", { id: `${c.date}|${rid}|sheet`, date: c.date, rowId: rid, amount: c.amount, source: "sheet", importedAt: stamp });
      }
      let fixed = 0;
      for (const [i, f] of (ex.fixed || []).entries()) {
        const day = cashFlow.scheduleDay(f.schedule);
        if (!f.item || !day) continue;
        const loanLike = /이자비용/.test(f.category);
        const sid = `cf:${f.no || `x${i}`}:${f.category}:${f.item}`;
        const prev = await erp.get("cashSchedules", sid);
        if (prev?.editedAt) continue;
        await erp.put("cashSchedules", { id: sid, title: `${f.category} ${f.item}`.trim(), category: f.category, kind: f.kind, method: f.method,
          direction: "out", repeat: "monthly", dayOfMonth: day, amount: f.amount, variable: f.variable,
          company: /베럴즈/.test(`${f.item} ${f.category}`) ? "betters" : "wooof",
          // 이자는 대출금 원장이 실제 이율로 잡는다 → 두 번 잡히지 않게 꺼 둔다.
          active: !loanLike && f.amount > 0,
          memo: loanLike ? "대출금 원장에서 이율로 자동 계산 — 이 줄은 꺼 둠" : f.variable ? "변동 금액(현금흐름표 값은 예상치)" : "",
          sheetNo: f.no, source: "현금흐름표 시트", createdBy: who, createdAt: prev?.createdAt || stamp, updatedAt: stamp });
        fixed += 1;
      }
      // 시트 고정비 목록에 이미 있는 항목의 등록 제안은 닫는다.
      for (const qid of ["proposal:ap:vreview", "proposal:ap:wage-advance"]) {
        const qn = await erp.get("setupQuestions", qid);
        if (qn && qn.status !== "answered") await erp.put("setupQuestions", { ...qn, status: "answered", answeredBy: who, answeredAt: stamp,
          answer: { choice: "sheet", label: "현금흐름표 고정비 목록", applied: "현금흐름표 고정비 목록으로 들어옴" } });
      }
      addAudit(db, actor, "update", "cashflow", "import", `현금흐름표 시트 가져오기: 행 ${(ex.rows || []).length}, 칸 ${(ex.cells || []).length}, 고정비 ${fixed}`, null, null);
      await writeDb(db);
      sendJson(res, 200, { rows: (ex.rows || []).length, cells: (ex.cells || []).length, fixed });
      return;
    }

    sendJson(res, 404, { error: "없는 경로입니다." });
    return;
  }

  // --- v2 회생계획 변제 ------------------------------------------------------------
  if (pathname === "/api/rehab" || pathname.startsWith("/api/rehab/")) {
    if (!requirePermission(actor, res, "cash", "view")) return;
    const canEdit = actor.role === "owner" || can(actor, "cash", "edit");
    const who = actor.name || actor.email || "";
    const today = kstToday();
    if (pathname === "/api/rehab" && method === "GET") {
      const [plan, pays] = await Promise.all([erp.get("rehabPlan", "current"), erp.list("rehabPayments")]);
      const years = plan ? rehab.yearSummary(plan, pays, today) : [];
      const year = /^\d{4}$/.test(url.searchParams.get("year") || "") ? url.searchParams.get("year") : (years.find((y) => y.due > 0)?.year || today.slice(0, 4));
      sendJson(res, 200, { hasPlan: Boolean(plan), importedAt: plan?.importedAt || "", totals: plan?.totals || null, years, year,
        creditors: plan ? rehab.creditorsForYear(plan, year) : [], payments: pays.filter((p) => !p.voided).sort((a, b) => String(b.date).localeCompare(String(a.date))),
        byCategory: plan ? Object.entries(plan.creditors.reduce((m, c) => { const k = c.cat || "기타"; m[k] ||= { count: 0, total: 0, cash: 0 }; m[k].count += 1; m[k].total += c.total; m[k].cash += c.cash; return m; }, {})) : [],
        canEdit });
      return;
    }
    if (!canEdit) { sendJson(res, 403, { error: "회생변제를 고칠 권한이 없습니다." }); return; }
    if (pathname === "/api/rehab/import-sheet" && method === "POST") {
      if (actor.role !== "owner") { sendJson(res, 403, { error: "가져오기는 오너만 할 수 있습니다." }); return; }
      let extract;
      try { extract = await extractSheetWith(REHAB_SHEET_ID, REHAB_EXTRACT_SCRIPT, "회생채권 변제계획표"); } catch (error) { sendJson(res, 502, { error: error.message }); return; }
      const creditors = extract.creditors || [];
      const sum = creditors.reduce((s, c) => s + Number(c.total || 0), 0);
      if (!extract.totals || Math.abs(sum - Number(extract.totals.total || 0)) > 1) {
        sendJson(res, 400, { error: `계획표 합계가 맞지 않습니다(채권자 합 ${sum.toLocaleString()} / 총 합계 ${Number(extract.totals?.total || 0).toLocaleString()}). 시트 모양이 바뀌었는지 확인하세요.` });
        return;
      }
      await erp.put("rehabPlan", { id: "current", creditors, totals: extract.totals, importedAt: now(), importedBy: who });
      addAudit(db, actor, "update", "rehabPlan", "current", `회생 변제계획표 가져오기: 채권자 ${creditors.length}곳, 채권총액 ${sum.toLocaleString()}원`, null, null);
      await recomputeRehabPaid(db);
      await writeDb(db);
      sendJson(res, 200, { creditors: creditors.length, total: sum, years: extract.totals.years });
      return;
    }
    if (pathname === "/api/rehab/payments" && method === "POST") {
      const body = await readBody(req);
      const rec = { id: id("rp"), year: String(body.year || "").slice(0, 4), date: dateOnly(body.date) || today,
        amount: Math.max(0, Math.round(number(String(body.amount ?? "").replace(/,/g, "")))), memo: String(body.memo || "").slice(0, 300), createdBy: who, createdAt: now() };
      if (!/^\d{4}$/.test(rec.year) || !rec.amount) { sendJson(res, 400, { error: "연도와 금액을 입력하세요." }); return; }
      await erp.put("rehabPayments", rec);
      addAudit(db, actor, "create", "rehabPayment", rec.id, `회생채권 ${rec.year}년 변제 ${rec.amount.toLocaleString()}원 기록`, null, rec);
      await recomputeRehabPaid(db);
      await writeDb(db);
      sendJson(res, 201, { payment: rec });
      return;
    }
    const pv = pathname.match(/^\/api\/rehab\/payments\/([^/]+)\/void$/);
    if (pv && method === "POST") {
      const rec = await erp.get("rehabPayments", decodeURIComponent(pv[1]));
      if (!rec) { sendJson(res, 404, { error: "기록이 없습니다." }); return; }
      await erp.put("rehabPayments", { ...rec, voided: true, voidedBy: who, voidedAt: now() });
      addAudit(db, actor, "delete", "rehabPayment", rec.id, `회생채권 ${rec.year}년 변제 기록 취소`, rec, null);
      await recomputeRehabPaid(db);
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { error: "없는 경로입니다." });
    return;
  }

  // --- v2 대출금 원장 ------------------------------------------------------------
  if (pathname === "/api/loans" || pathname.startsWith("/api/loans/")) {
    if (!requirePermission(actor, res, "cash", "view")) return;
    const canEdit = actor.role === "owner" || can(actor, "cash", "edit");
    const who = actor.name || actor.email || "";
    const today = kstToday();
    const decorate = (l, pays) => {
      const balance = loansLib.loanBalance(l, pays);
      const next = loansLib.loanScheduleLines([l], pays, today, payments.addDays(today, 45))[0];
      return { ...l, currentBalance: balance, status: loansLib.loanStatus(l, balance, today), expected: loansLib.expectedPayment(l, balance, today),
        nextDate: next?.date || "", nextAmount: next?.amount || 0, paymentCount: pays.filter((p) => p.loanId === l.id && !p.voided).length };
    };

    if (pathname === "/api/loans" && method === "GET") {
      const [loans, pays, plan] = await Promise.all([erp.list("loans"), erp.list("loanPayments"), erp.get("rehabPlan", "current")]);
      const rows = loans.map((l) => {
        const d = decorate(l, pays);
        const c = l.rehabCreditor ? rehab.creditorPlan(plan, l.rehabCreditor) : null;
        // 회생채권: 계획표의 채권총액·현금변제액·연도별 금액을 붙인다(같은 채권자 대출이 여러 건이면 같은 값).
        if (c) d.rehabPlan = { creditor: c.creditor, cat: c.cat, total: c.total, cash: c.cash, years: c.years, prepaid: c.prepaid, remaining2026: c.remaining2026 };
        return d;
      }).sort((a, b) => String(a.company).localeCompare(String(b.company)) || b.currentBalance - a.currentBalance);
      const totals = {};
      const rehabTotals = {};
      for (const r of rows) {
        if (r.status === "rehab") rehabTotals[r.company] = (rehabTotals[r.company] || 0) + r.currentBalance;
        else if (r.status !== "closed") totals[r.company] = (totals[r.company] || 0) + r.currentBalance;
      }
      sendJson(res, 200, { loans: rows, totals, rehabTotals, companies: loansLib.LOAN_COMPANIES, canEdit, lastSync: (await erp.get("settings", "loanSync")) || null });
      return;
    }

    const one = pathname.match(/^\/api\/loans\/item\/([^/]+)$/);
    if (one && method === "GET") {
      const loan = await erp.get("loans", decodeURIComponent(one[1]));
      if (!loan) { sendJson(res, 404, { error: "대출을 찾을 수 없습니다." }); return; }
      const pays = await erp.list("loanPayments");
      sendJson(res, 200, { loan: decorate(loan, pays), payments: pays.filter((p) => p.loanId === loan.id).sort((a, b) => String(b.date).localeCompare(String(a.date))) });
      return;
    }

    if (!canEdit) { sendJson(res, 403, { error: "대출금을 고칠 권한이 없습니다." }); return; }

    if (pathname === "/api/loans/import-sheet" && method === "POST") {
      if (actor.role !== "owner") { sendJson(res, 403, { error: "가져오기는 오너만 할 수 있습니다." }); return; }
      let extract;
      try { extract = await extractSheetWith(LOAN_SHEET_ID, LOAN_EXTRACT_SCRIPT, "대출금 관리대장"); } catch (error) { sendJson(res, 502, { error: error.message }); return; }
      const plan = loansLib.planLoanImport(extract, { today });
      const stamp = now();
      let saved = 0;
      for (const l of plan.loans) {
        const prev = await erp.get("loans", l.id);
        if (prev?.editedAt) continue; // 화면에서 고친 대출은 덮어쓰지 않는다
        await erp.put("loans", { ...l, importedAt: stamp });
        saved += 1;
      }
      // 시트에서 사라진(또는 예전 id 방식으로 들어온) 대출 정리. 상환 기록이 있으면 같은 회사·계좌·원금의
      // 새 대출로 옮긴 뒤 지우고, 옮길 곳이 없으면 남긴다.
      const keep = new Set(plan.loans.map((l) => l.id));
      const digitsOf = (v) => String(v || "").replace(/\D/g, "");
      const allPays = await erp.list("loanPayments");
      let removed = 0;
      let moved = 0;
      for (const l of await erp.list("loans")) {
        if (keep.has(l.id) || l.source !== "대출금 관리대장") continue;
        const pays = allPays.filter((p) => p.loanId === l.id);
        if (pays.length) {
          const target = plan.loans.find((n) => n.company === l.company && digitsOf(n.account) === digitsOf(l.account) && Number(n.principal) === Number(l.principal));
          if (!target) continue;
          for (const p of pays) { await erp.put("loanPayments", { ...p, loanId: target.id }); moved += 1; }
        }
        await erp.remove("loans", l.id);
        await erp.remove("setupQuestions", `loan-maturity:${l.id}`).catch(() => {});
        removed += 1;
      }
      const existingQ = new Map((await erp.list("setupQuestions")).map((x) => [x.id, x]));
      for (const qn of plan.questions) {
        if (existingQ.get(qn.id)?.status === "answered") continue;
        await erp.put("setupQuestions", { ...qn, createdAt: existingQ.get(qn.id)?.createdAt || stamp, updatedAt: stamp });
      }
      addAudit(db, actor, "update", "loans", "import", `대출금 관리대장 가져오기: 대출 ${plan.loans.length}건, 질문 ${plan.questions.length}건`, null, null);
      await writeDb(db);
      sendJson(res, 200, { loans: plan.loans.length, saved, removed, movedPayments: moved, questions: plan.questions.length });
      return;
    }

    // 클로브 출금 거래에서 상환을 찾아 기록한다. 출금계좌가 클로브에 없으면 그 대출은 '미연결'.
    if (pathname === "/api/loans/sync" && method === "POST") {
      const [loans, pays] = await Promise.all([erp.list("loans"), erp.list("loanPayments")]);
      const active = loans.filter((l) => !l.closed);
      const result = { matched: 0, unconnected: [], errors: [] };
      for (const companyKey of Object.keys(loansLib.LOAN_COMPANIES)) {
        const mine = active.filter((l) => l.company === companyKey);
        if (!mine.length) continue;
        const company = CASH_COMPANIES.find((c) => c.key === companyKey);
        try {
          const companyId = company ? await clobeCompanyIdFor(db, company) : "";
          if (!companyId) { result.unconnected.push(...mine.map((l) => l.id)); continue; }
          const acc = await clobeCall(db, "get_bank_accounts", { companyId });
          const byDigits = new Map((acc.accounts || []).map((a) => [String(a.displayAccountNumber || a.accountNumber || "").replace(/\D/g, ""), a.bankAccountId]));
          const txs = [];
          for (const [digitsKey, accountId] of byDigits) {
            const loansHere = mine.filter((l) => String(l.account || "").replace(/\D/g, "") === digitsKey);
            if (!loansHere.length) continue;
            const startDate = loansHere.map((l) => l.asOf || today).sort()[0];
            let cursor = null;
            for (let page = 0; page < 10; page += 1) {
              const p = await clobeCall(db, "get_labeled_transactions", { companyId, accountId, direction: "OUT", startDate, endDate: today, size: 100, ...(cursor ? { cursor } : {}) });
              txs.push(...(p.content || []));
              if (!p.hasNext || !p.nextCursor) break;
              cursor = p.nextCursor;
            }
          }
          for (const l of mine) if (!byDigits.has(String(l.account || "").replace(/\D/g, ""))) result.unconnected.push(l.id);
          const found = loansLib.matchLoanPayments(mine, txs, pays);
          for (const f of found) {
            await erp.put("loanPayments", { ...f, company: companyKey, createdAt: now() });
            pays.push(f);
          }
          result.matched += found.length;
        } catch (error) {
          result.errors.push(`${loansLib.LOAN_COMPANIES[companyKey]}: ${error.message}`);
        }
      }
      await erp.put("settings", { id: "loanSync", at: now(), by: who, ...result });
      sendJson(res, 200, result);
      return;
    }

    const payAdd = pathname.match(/^\/api\/loans\/item\/([^/]+)\/payments$/);
    if (payAdd && method === "POST") {
      const loan = await erp.get("loans", decodeURIComponent(payAdd[1]));
      if (!loan) { sendJson(res, 404, { error: "대출을 찾을 수 없습니다." }); return; }
      const body = await readBody(req);
      const n = (v) => Math.max(0, Math.round(number(String(v ?? "").replace(/,/g, ""))));
      const rec = { id: id("lp"), loanId: loan.id, company: loan.company, date: dateOnly(body.date) || today, principal: n(body.principal), interest: n(body.interest),
        memo: String(body.memo || "").slice(0, 200), source: "직접 입력", createdBy: who, createdAt: now() };
      rec.amount = rec.principal + rec.interest;
      if (!rec.amount) { sendJson(res, 400, { error: "원금 또는 이자를 입력하세요." }); return; }
      await erp.put("loanPayments", rec);
      addAudit(db, actor, "create", "loanPayment", rec.id, `${loan.name} 상환 원금 ${rec.principal.toLocaleString()} 이자 ${rec.interest.toLocaleString()}`, null, rec);
      await writeDb(db);
      sendJson(res, 201, { payment: rec });
      return;
    }

    const payVoid = pathname.match(/^\/api\/loans\/payments\/([^/]+)\/void$/);
    if (payVoid && method === "POST") {
      const rec = await erp.get("loanPayments", decodeURIComponent(payVoid[1]));
      if (!rec) { sendJson(res, 404, { error: "기록을 찾을 수 없습니다." }); return; }
      await erp.put("loanPayments", { ...rec, voided: true, voidedBy: who, voidedAt: now() });
      addAudit(db, actor, "delete", "loanPayment", rec.id, "대출 상환 기록 취소", rec, null);
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }

    const edit = pathname.match(/^\/api\/loans\/item\/([^/]+)$/);
    if ((edit && method === "PUT") || (pathname === "/api/loans/item" && method === "POST")) {
      const body = await readBody(req);
      const base = edit ? await erp.get("loans", decodeURIComponent(edit[1])) : { id: id("loan"), createdAt: now(), source: "직접 입력" };
      if (!base) { sendJson(res, 404, { error: "대출을 찾을 수 없습니다." }); return; }
      const next = { ...base };
      for (const k of ["company", "category", "name", "bank", "account", "payDay", "term", "memo", "rehabCreditor", "rehabNote"]) if (k in body) next[k] = String(body[k] ?? "").trim().slice(0, 200);
      for (const k of ["principal", "principalPayment", "monthlyPayment", "balance"]) if (k in body) next[k] = Math.max(0, Math.round(number(String(body[k] ?? "").replace(/,/g, ""))));
      if ("rate" in body) next.rate = number(body.rate);
      for (const k of ["startDate", "repayStart", "maturity", "asOf"]) if (k in body) next[k] = dateOnly(body[k]) || "";
      if ("closed" in body) next.closed = body.closed === true || body.closed === "true";
      if ("autoRenew" in body) next.autoRenew = body.autoRenew === true || body.autoRenew === "true";
      if (!loansLib.LOAN_COMPANIES[next.company]) next.company = "wooof";
      if (!next.name) { sendJson(res, 400, { error: "대출명을 입력하세요." }); return; }
      if ("balance" in body && !("asOf" in body)) next.asOf = today; // 잔액을 고치면 오늘 기준으로 본다
      next.editedAt = now();
      next.editedBy = who;
      await erp.put("loans", next);
      // 회생채권으로 돌렸거나, 다 갚았거나, 만기를 앞으로 옮겼으면 만기 질문은 더 묻지 않는다.
      const settled = next.rehabCreditor ? `회생채권(${next.rehabCreditor})으로 전환` : next.closed ? "종료(다 갚음)"
        : next.maturity && next.maturity >= kstToday() ? `만기 ${next.maturity}로 연장` : "";
      if (settled) {
        const qn = await erp.get("setupQuestions", `loan-maturity:${next.id}`);
        if (qn && qn.status !== "answered") {
          await erp.put("setupQuestions", { ...qn, status: "answered", answeredBy: who, answeredAt: now(),
            answer: { choice: "edit", label: "대출 정보 수정", applied: settled } });
        }
      }
      addAudit(db, actor, edit ? "update" : "create", "loan", next.id, `대출 ${next.name} ${edit ? "수정" : "등록"}`, edit ? base : null, next);
      await writeDb(db);
      sendJson(res, edit ? 200 : 201, { loan: next });
      return;
    }

    sendJson(res, 404, { error: "없는 경로입니다." });
    return;
  }

  // --- v2 생산비: 생산처 청구·지급 원장, 미지급, 공임 대조 -------------------------
  // 생산처 원장에 아직 없는 pay 기록(2026-12-16 사용자: 세림통상 청구서가 원장에 안 보임).
  // 원장은 생산비 시트에서 가져온 청구·지급 위주라, 명세서·발주서 메뉴의 발주서·청구서와 청구(지급요청)는
  // 들어가지 않았다. 시트를 아직 써서 자동으로 넣지 않고, 후보를 보여 주고 골라서 넣는다.
  // 시트에 금액(±10원)·날짜(±10일)가 비슷한 기록이 있으면 '시트에 있음'으로 표시한다(두 번 들어가지 않게).
  const prodLinkCandidates = (partner, all, pays, ignored) => {
    const nameKey = (v) => String(v || "").replace(/주식회사|㈜|\(주\)|\s/g, "").toLowerCase();
    const pk = nameKey(partner.name);
    const dayDiff = (a, b) => Math.abs((Date.parse(`${String(a).slice(0, 10)}T00:00:00Z`) - Date.parse(`${String(b).slice(0, 10)}T00:00:00Z`)) / 86400000);
    const near = (rows, amount, date) => rows.find((r) => !r.voided && r.partnerId === partner.id && Math.abs(Math.round(number(r.amount)) - Math.round(amount)) <= 10 && r.date && date && dayDiff(r.date, date) <= 10);
    const linkedPo = new Set(all.bills.filter((b) => !b.voided && b.refType === "purchaseOrder").map((b) => b.refId));
    const linkedPay = new Set(all.pays.filter((x) => !x.voided && x.id.startsWith("pp:pay:")).map((x) => x.id.slice(7)));
    const bills = (db.purchaseOrders || [])
      .filter((po) => po.partnerId === partner.id && ["purchase_order", "invoice"].includes(po.docType || "purchase_order") && po.status !== "cancelled"
        && (po.confirmedAt || po.receipt || po.status === "received") && !linkedPo.has(po.id) && !ignored.has(`po:${po.id}`))
      .map((po) => {
        const date = po.receipt?.date || po.orderDate || String(po.createdAt || "").slice(0, 10);
        const first = (po.lineItems || [])[0];
        const dup = near(all.bills, number(po.total), date);
        return { key: `po:${po.id}`, id: po.id, docNo: po.docNo, docType: po.docType || "purchase_order", date, amount: Math.round(number(po.total)),
          memo: `${po.docNo} ${first?.itemName || ""}${(po.lineItems || []).length > 1 ? ` 외 ${po.lineItems.length - 1}건` : ""}`.trim(),
          inSheet: dup ? { date: dup.date, amount: dup.amount, memo: dup.memo || "" } : null };
      });
    const payments = pays
      .filter((x) => x.status === "paid" && x.sourceType !== "production" && (x.sourcePartnerId === partner.id || (!x.sourcePartnerId && pk && nameKey(x.payeeName) === pk))
        && !linkedPay.has(x.id) && !ignored.has(`pay:${x.id}`))
      .map((x) => {
        const dup = near(all.pays, number(x.amount), x.paidAt);
        // 발주서 없이 바로 만든 지급요청은 청구 기록도 따로 없다 — 넣을 때 같은 금액의 청구도 같이 넣는다.
        return { key: `pay:${x.id}`, id: x.id, code: x.code, date: x.paidAt, amount: Math.round(number(x.amount)), memo: `지급요청 ${x.code} ${x.title || ""}`.trim(),
          withBill: !x.poId, inSheet: dup ? { date: dup.date, amount: dup.amount, memo: dup.memo || "" } : null };
      });
    return { bills: bills.sort((a, b) => String(b.date).localeCompare(String(a.date))), payments: payments.sort((a, b) => String(b.date).localeCompare(String(a.date))) };
  };
  const prodIgnored = async () => new Set(((await erp.get("settings", "prodLinkIgnored")) || {}).keys || []);

  if (pathname === "/api/production" || pathname.startsWith("/api/production/")) {
    // 생산비는 경영관리 › 자금 아래로 옮겼다: 자금 권한으로 보고 고친다(예전 생산·재고 권한도 그대로 인정).
    if (!(can(actor, "cash", "view") || can(actor, "stock", "view"))) { sendJson(res, 403, { error: "자금 메뉴 권한이 있어야 생산비를 볼 수 있습니다." }); return; }
    const canEdit = actor.role === "owner" || can(actor, "cash", "edit") || can(actor, "stock", "edit");
    const who = actor.name || actor.email || "";
    const today = kstToday();
    const load = async () => {
      const [bills, pays, adjs, details, rates] = await Promise.all(["prodBills", "prodPayments", "prodAdjustments", "prodDetails", "prodRates"].map((c) => erp.list(c)));
      return { bills, pays, adjs, details, rates };
    };
    const ofPartner = (all, pid) => ({
      bills: all.bills.filter((x) => x.partnerId === pid), payments: all.pays.filter((x) => x.partnerId === pid),
      adjustments: all.adjs.filter((x) => x.partnerId === pid)
    });

    if (pathname === "/api/production" && method === "GET") {
      const all = await load();
      const ids = new Set([...all.bills, ...all.pays].map((x) => x.partnerId));
      // 거래처(사업자) 중 생산 태그가 붙은 곳 + 생산비 기록이 있는 곳.
      const isProduction = (p) => p.category === "production" || (Array.isArray(p.roles) && p.roles.includes("production"));
      const pays = await erp.list("payments").catch(() => []);
      const ignored = await prodIgnored();
      const partners = db.partners.filter((p) => ids.has(p.id) || (isProduction(p) && p.isActive !== false)).map((p) => {
        const s = production.partnerSummary(ofPartner(all, p.id), today);
        const c = prodLinkCandidates(p, all, pays, ignored);
        const pending = [...c.bills, ...c.payments].filter((x) => !x.inSheet).length;
        return { id: p.id, code: p.code || "", name: p.name, company: p.productionCompany || "wooof", ...s, pending };
      }).sort((a, b) => b.balance - a.balance || b.pending - a.pending);
      const wooof = partners.filter((p) => p.company !== "betters_personal");
      sendJson(res, 200, { partners, total: wooof.reduce((s, p) => s + p.balance, 0), over60: wooof.reduce((s, p) => s + p.over60, 0), canEdit,
        canRequestPay: can(actor, "payments", "create") });
      return;
    }

    const one = pathname.match(/^\/api\/production\/partners\/([^/]+)$/);
    if (one && method === "GET") {
      const partner = db.partners.find((p) => p.id === one[1]);
      if (!partner) { sendJson(res, 404, { error: "거래처를 찾을 수 없습니다." }); return; }
      const all = await load();
      const mine = ofPartner(all, partner.id);
      const details = all.details.filter((d) => d.partnerId === partner.id).sort((a, b) => String(b.date).localeCompare(String(a.date)));
      const rates = all.rates.filter((r) => r.partnerId === partner.id && !r.voided);
      const checks = production.rateChecks({ details, rates, bills: mine.bills, since: `${today.slice(0, 4)}-01-01` });
      const ledger = production.partnerLedger(mine);
      const itemMatch = await prodItemView(db, partner, details);
      const candidates = prodLinkCandidates(partner, all, await erp.list("payments").catch(() => []), await prodIgnored());
      sendJson(res, 200, {
        ...itemMatch,
        candidates,
        partner: { id: partner.id, code: partner.code || "", name: partner.name, bankName: partner.bankName || "", bankAccount: partner.bankAccount || "",
          accountHolder: partner.accountHolder || "", company: partner.productionCompany || "wooof" },
        summary: production.partnerSummary(mine, today), open: production.openBills(mine, today),
        entries: ledger.entries.slice().reverse().slice(0, 300), details: details.slice(0, 300), rates, checks
      });
      return;
    }

    if (!canEdit) { sendJson(res, 403, { error: "생산비를 고칠 권한이 없습니다." }); return; }

    // 원장에 없는 pay 기록을 골라서 넣거나(add), 원장에 안 넣을 것으로 표시(ignore)한다.
    const linkMatch = pathname.match(/^\/api\/production\/partners\/([^/]+)\/link$/);
    if (linkMatch && method === "POST") {
      const partner = db.partners.find((p) => p.id === linkMatch[1]);
      if (!partner) { sendJson(res, 404, { error: "거래처를 찾을 수 없습니다." }); return; }
      const body = await readBody(req);
      const all = await load();
      const ignored = await prodIgnored();
      const c = prodLinkCandidates(partner, all, await erp.list("payments").catch(() => []), ignored);
      const byKey = new Map([...c.bills, ...c.payments].map((x) => [x.key, x]));
      const keys = (Array.isArray(body.keys) ? body.keys : []).filter((k) => byKey.has(k));
      if (!keys.length) { sendJson(res, 400, { error: "넣을 기록을 고르세요." }); return; }
      if (body.action === "ignore") {
        await erp.put("settings", { id: "prodLinkIgnored", keys: [...new Set([...ignored, ...keys])] });
        addAudit(db, actor, "update", "production", partner.id, `${partner.name} 원장에 안 넣음 ${keys.length}건`, null, null);
        await writeDb(db);
        sendJson(res, 200, { ok: true, count: keys.length });
        return;
      }
      let n = 0;
      for (const k of keys) {
        const x = byKey.get(k);
        const base = { partnerId: partner.id, partnerName: partner.name, date: x.date, amount: x.amount, memo: x.memo, createdBy: who, createdAt: now() };
        if (k.startsWith("po:")) await erp.put("prodBills", { ...base, id: `pb:po:${x.id}`, source: x.docType === "invoice" ? "청구서" : "발주서", refType: "purchaseOrder", refId: x.id });
        else {
          if (x.withBill) await erp.put("prodBills", { ...base, id: `pb:pay:${x.id}`, source: "지급요청(청구)", refType: "payment", refId: x.id });
          await erp.put("prodPayments", { ...base, id: `pp:pay:${x.id}`, source: "지급요청", refType: "payment", refId: x.id });
        }
        n += 1;
      }
      addAudit(db, actor, "create", "production", partner.id, `${partner.name} 원장에 pay 기록 ${n}건 넣음`, null, { keys });
      await writeDb(db);
      sendJson(res, 200, { ok: true, count: n });
      return;
    }

    // 상세내역 줄 ↔ 품목 코드 연결 저장. status: linked(품목 하나) · unsized(사이즈 미기재, 후보 여럿) · skip(연결 안 함)
    if (pathname === "/api/production/line-links" && method === "POST") {
      const body = await readBody(req);
      const partner = db.partners.find((p) => p.id === String(body.partnerId || ""));
      if (!partner) { sendJson(res, 404, { error: "거래처를 찾을 수 없습니다." }); return; }
      const itemIds = new Set(db.materials.map((m) => m.id));
      const saved = [];
      for (const it of (Array.isArray(body.items) ? body.items : []).slice(0, 1000)) {
        const lineId = String(it.lineId || "").slice(0, 160);
        if (!lineId.includes("#")) continue;
        if (it.status === "clear") { await erp.remove("prodLineLinks", lineId); continue; }
        const status = ["linked", "unsized", "skip"].includes(it.status) ? it.status : "linked";
        const rec = { id: lineId, partnerId: partner.id, status, lineName: String(it.lineName || "").slice(0, 120), unitPrice: Math.round(number(it.unitPrice)),
          itemId: status === "linked" && itemIds.has(it.itemId) ? it.itemId : "",
          itemIds: status === "unsized" ? (it.itemIds || []).filter((x) => itemIds.has(x)).slice(0, 6) : [],
          by: who, at: now() };
        if (status === "linked" && !rec.itemId) { sendJson(res, 400, { error: "연결할 품목을 고르세요." }); return; }
        await erp.put("prodLineLinks", rec);
        saved.push(rec);
      }
      sendJson(res, 200, { saved, ...(await prodItemView(db, partner, (await erp.list("prodDetails")).filter((d) => d.partnerId === partner.id))) });
      return;
    }

    // 생산처 기본 품목 만들기(세림 후보표). 이미 있는 이름은 그대로 쓰고, 빠진 단가 이력·팩스 표기만 더한다.
    if (pathname === "/api/production/preset-items" && method === "POST") {
      const body = await readBody(req);
      const partner = db.partners.find((p) => p.id === String(body.partnerId || ""));
      const preset = partner && prodItems.PRESETS[String(partner.name || "").replace(/\s+/g, "")];
      if (!preset) { sendJson(res, 400, { error: "이 생산처에는 준비된 품목 후보가 없습니다." }); return; }
      const key = (s) => String(s || "").replace(/\s+/g, "");
      const prices = await erp.list("itemPrices");
      let created = 0, priced = 0;
      for (const p of preset) {
        let item = db.materials.find((m) => m.partnerId === partner.id && key(m.itemName) === key(p.name));
        if (!item) {
          item = { id: id("material"), partnerId: partner.id, itemName: p.name, itemCode: "", category: "", orderUnit: "", basePrice: 0, consumerPrice: 0,
            leadTimeDays: 0, note: "", isActive: true, createdAt: now(), updatedAt: now() };
          applyItemExtras(item, { itemKind: "material", materialType: p.type });
          db.materials.push(item);
          created += 1;
        }
        applyItemExtras(item, { aliases: [...new Set([...(item.aliases || []), ...p.aliases])], ...(p.sizeTag ? { sizeTag: p.sizeTag } : {}),
          ...(p.validFrom ? { validFrom: p.validFrom } : {}), ...(p.group && !item.group ? { group: p.group } : {}) });
        for (const [from, price] of p.prices) {
          if (prices.some((x) => x.itemId === item.id && x.effectiveFrom === from)) continue;
          const rec = { id: id("ip"), itemId: item.id, partnerId: partner.id, partnerName: partner.name, price, vatMode: "excluded", unit: "",
            effectiveFrom: from, reason: "생산비 상세내역에서 확인한 단가", by: who, createdAt: now() };
          await erp.put("itemPrices", rec);
          prices.push(rec);
          priced += 1;
        }
        const last = p.prices[p.prices.length - 1];
        if (last && !item.basePrice) item.basePrice = last[1];
        item.updatedAt = now();
      }
      addAudit(db, actor, "create", "material", partner.id, `${partner.name} 기본 품목 ${created}개 · 단가 이력 ${priced}건 만들기`, null, { created, priced });
      await writeDb(db);
      sendJson(res, 200, { created, priced, ...(await prodItemView(db, partner, (await erp.list("prodDetails")).filter((d) => d.partnerId === partner.id))) });
      return;
    }

    // 시트 추출본 넣기(오너). 거래처가 없으면 생산처로 만든다.
    if ((pathname === "/api/production/import" || pathname === "/api/production/import-sheet") && method === "POST") {
      if (actor.role !== "owner") { sendJson(res, 403, { error: "가져오기는 오너만 할 수 있습니다." }); return; }
      let body;
      try {
        body = pathname.endsWith("-sheet") ? await extractProductionSheet() : await readBody(req);
      } catch (error) {
        sendJson(res, 502, { error: error.message || "시트를 읽지 못했습니다." });
        return;
      }
      const partnerIdByName = {};
      let createdPartners = 0;
      for (const p of body.partners || []) {
        const key = String(p.name || "").replace(/\s+/g, "");
        let partner = db.partners.find((x) => String(x.name || "").replace(/\s+/g, "") === key);
        if (!partner) {
          partner = { id: id("partner"), name: p.name, category: "production", isActive: true, createdAt: now(), updatedAt: now() };
          db.partners.push(partner);
          createdPartners += 1;
          addAudit(db, actor, "create", "partner", partner.id, `생산처 ${p.name} 등록 (생산비 시트 가져오기)`, null, partner);
        }
        if (p.company && !partner.productionCompany) partner.productionCompany = p.company;
        partnerIdByName[p.name] = partner.id;
      }
      const plan = production.planProductionImport(body, { partnerIdByName, today, since: `${today.slice(0, 4)}-01-01` });
      const stamp = now();
      const keepEdited = async (col, rec) => {
        const prev = await erp.get(col, rec.id);
        if (prev?.editedAt || prev?.voided) return; // 손댄 기록은 덮어쓰지 않는다
        await erp.put(col, { ...rec, importedAt: stamp });
      };
      for (const r of plan.bills) await keepEdited("prodBills", r);
      for (const r of plan.payments) await keepEdited("prodPayments", r);
      for (const r of plan.details) await keepEdited("prodDetails", r);
      for (const r of plan.rates) await keepEdited("prodRates", r);
      const existingQ = new Map((await erp.list("setupQuestions")).map((x) => [x.id, x]));
      let added = 0;
      for (const qn of plan.questions) {
        if (existingQ.get(qn.id)?.status === "answered") continue;
        await erp.put("setupQuestions", { ...qn, createdAt: existingQ.get(qn.id)?.createdAt || stamp, updatedAt: stamp });
        added += existingQ.has(qn.id) ? 0 : 1;
      }
      addAudit(db, actor, "update", "production", "import", `생산비 시트 가져오기: 청구 ${plan.bills.length}, 지급 ${plan.payments.length}, 질문 ${plan.questions.length}`, null, null);
      await writeDb(db);
      sendJson(res, 200, { createdPartners, summary: plan.summary, bills: plan.bills.length, payments: plan.payments.length,
        details: plan.details.length, rates: plan.rates.length, questions: plan.questions.length, newQuestions: added });
      return;
    }

    // 청구·지급·조정 직접 입력
    const add = pathname.match(/^\/api\/production\/partners\/([^/]+)\/(bills|payments|adjustments|rates)$/);
    if (add && method === "POST") {
      const partner = db.partners.find((p) => p.id === add[1]);
      if (!partner) { sendJson(res, 404, { error: "거래처를 찾을 수 없습니다." }); return; }
      const body = await readBody(req);
      const col = { bills: "prodBills", payments: "prodPayments", adjustments: "prodAdjustments", rates: "prodRates" }[add[2]];
      const amount = Math.round(number(String(body.amount ?? body.unitPrice ?? "").replace(/,/g, "")));
      const rec = { id: id(col === "prodRates" ? "prr" : "prd"), partnerId: partner.id, partnerName: partner.name, createdBy: who, createdAt: now(), source: "직접 입력" };
      if (col === "prodRates") {
        Object.assign(rec, { item: String(body.item || "").trim(), option: String(body.option || "").trim(), unitPrice: amount, from: dateOnly(body.from) || "" });
        if (!rec.item || !(amount > 0)) { sendJson(res, 400, { error: "품목과 단가를 입력하세요." }); return; }
      } else {
        Object.assign(rec, { date: dateOnly(body.date) || today, amount, memo: String(body.memo || "").slice(0, 300) });
        if (!amount || (col !== "prodAdjustments" && amount < 0)) { sendJson(res, 400, { error: "금액을 입력하세요." }); return; }
        if (col === "prodBills" && Array.isArray(body.lines)) rec.lines = body.lines.slice(0, 50);
      }
      await erp.put(col, rec);
      addAudit(db, actor, "create", col, rec.id, `${partner.name} 생산비 ${add[2]} ${amount.toLocaleString()}`, null, rec);
      await writeDb(db);
      sendJson(res, 201, { record: rec });
      return;
    }

    const voidMatch = pathname.match(/^\/api\/production\/(prodBills|prodPayments|prodAdjustments|prodRates)\/([^/]+)\/void$/);
    if (voidMatch && method === "POST") {
      const rec = await erp.get(voidMatch[1], decodeURIComponent(voidMatch[2]));
      if (!rec) { sendJson(res, 404, { error: "기록을 찾을 수 없습니다." }); return; }
      await erp.put(voidMatch[1], { ...rec, voided: true, voidedBy: who, voidedAt: now(), editedAt: now() });
      addAudit(db, actor, "delete", voidMatch[1], rec.id, `${rec.partnerName} 생산비 기록 취소`, rec, null);
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 미지급에서 지급요청 만들기. 지급요청이 '지급완료'가 되면 생산비 지급으로 자동 기록된다.
    const payReq = pathname.match(/^\/api\/production\/partners\/([^/]+)\/pay-request$/);
    if (payReq && method === "POST") {
      if (!requirePermission(actor, res, "payments", "create")) return;
      const partner = db.partners.find((p) => p.id === payReq[1]);
      if (!partner) { sendJson(res, 404, { error: "거래처를 찾을 수 없습니다." }); return; }
      const body = await readBody(req);
      const amount = Math.round(number(String(body.amount ?? "").replace(/,/g, "")));
      if (!(amount > 0)) { sendJson(res, 400, { error: "금액을 입력하세요." }); return; }
      const rec = {
        id: id("pay"), status: "requested", files: [], requestedBy: { id: actor.id, name: who }, createdAt: now(),
        title: String(body.title || `${partner.name} 생산비`).slice(0, 200), payeeName: partner.name, partnerCode: partner.code || "",
        category: "생산비", amount, dueDate: dateOnly(body.dueDate) || "", memo: String(body.memo || "").slice(0, 2000),
        bankName: payments.normalizeBankName(partner.bankName || ""), accountNumber: normalizeAccountNumber(partner.bankAccount || ""),
        holder: partner.accountHolder || "", sourceType: "production", sourcePartnerId: partner.id
      };
      rec.code = nextPaymentCode(await erp.list("payments"), rec.createdAt);
      rec.updatedAt = now();
      rec.history = [{ at: now(), by: who, action: "create", from: "", to: "requested", note: "생산비 미지급에서 만듦" }];
      await erp.put("payments", rec);
      sendJson(res, 201, { payment: rec });
      return;
    }

    sendJson(res, 404, { error: "없는 경로입니다." });
    return;
  }

  // --- v2 판매처별 가격 체계 (docs/v2 §9) --------------------------------------
  if (pathname === "/api/pricing" || pathname.startsWith("/api/pricing/")) {
    if (!requirePermission(actor, res, "sales", "view")) return;
    const canEdit = actor.role === "owner" || can(actor, "sales", "edit");
    const who = actor.name || actor.email || "";
    const items = pricingItems(db);
    const channels = () => (db.salesChannels || []).map(pricing.normalizeChannel);
    const findChannel = (cid) => (db.salesChannels || []).find((c) => c.id === cid);
    const shapeChannel = (body, base = {}) => {
      const next = { ...base };
      for (const key of ["name", "type", "pricingMode", "vatMode", "roundMethod", "partnerId", "memo", "sellmateBoxMode", "shipBasis", "defaultDealType"]) {
        if (key in body) next[key] = String(body[key] ?? "").trim().slice(0, 200);
      }
      for (const key of ["rate", "feeRate", "roundUnit", "shipFee", "shipFreeOver"]) if (key in body) next[key] = number(String(body[key] ?? "").replace(/,/g, ""));
      if ("npbChannelCodes" in body) next.npbChannelCodes = (Array.isArray(body.npbChannelCodes) ? body.npbChannelCodes : String(body.npbChannelCodes || "").split(","))
        .map((x) => String(x).trim()).filter(Boolean);
      if ("active" in body) next.active = body.active !== false && body.active !== "false";
      const n = pricing.normalizeChannel(next);
      return { ...base, ...n, id: base.id, code: base.code };
    };

    if (pathname === "/api/pricing" && method === "GET") {
      const exceptions = await erp.list("channelPrices");
      sendJson(res, 200, {
        channels: channels().map((c) => ({ ...c, partnerName: db.partners.find((p) => p.id === c.partnerId)?.name || "",
          exceptionCount: exceptions.filter((x) => x.channelId === c.id && x.active !== false).length,
          missing: items.filter((it) => pricing.resolvePrice({ channel: c, item: it, exceptions, date: kstToday() }).status === "missing").length })),
        items, types: pricing.CHANNEL_TYPES, modes: pricing.PRICING_MODES, roundMethods: pricing.ROUND_METHODS, roundUnits: pricing.ROUND_UNITS,
        npbChannels: (db.npb?.channels || []).map((c) => ({ code: c.code, name: c.name, brandId: c.brandId })),
        canEdit
      });
      return;
    }

    // 가격 찾기(주문 입력용): channelId + itemRef 또는 itemName
    if (pathname === "/api/pricing/lookup" && method === "GET") {
      const ch = findChannel(url.searchParams.get("channelId"));
      const ref = url.searchParams.get("itemRef") || "";
      const name = normalizeItemKey("", url.searchParams.get("itemName") || "");
      const item = items.find((it) => it.ref === ref) || items.find((it) => name && normalizeItemKey("", it.name) === name);
      if (!ch || !item) { sendJson(res, 200, { found: false }); return; }
      const r = pricing.resolvePrice({ channel: ch, item, exceptions: await erp.list("channelPrices"), date: url.searchParams.get("date") || kstToday() });
      sendJson(res, 200, { found: r.status === "ok", item, ...r });
      return;
    }

    const sheetMatch = pathname.match(/^\/api\/pricing\/channels\/([^/]+)\/sheet$/);
    if (sheetMatch && method === "GET") {
      const ch = findChannel(sheetMatch[1]);
      if (!ch) { sendJson(res, 404, { error: "판매처를 찾을 수 없습니다." }); return; }
      const exceptions = (await erp.list("channelPrices")).filter((x) => x.channelId === ch.id);
      const date = dateOnly(url.searchParams.get("date")) || kstToday();
      sendJson(res, 200, { channel: pricing.normalizeChannel(ch), date, rows: pricing.priceSheet({ channel: ch, items, exceptions, date }),
        exceptions: exceptions.sort((a, b) => String(b.from || "").localeCompare(String(a.from || ""))) });
      return;
    }

    if (!canEdit) { sendJson(res, 403, { error: "판매처 가격을 고칠 권한이 없습니다." }); return; }

    if (pathname === "/api/pricing/channels" && method === "POST") {
      const body = await readBody(req);
      const ch = shapeChannel(body, { id: id("ch"), createdAt: now() });
      if (!ch.name) { sendJson(res, 400, { error: "판매처 이름을 입력하세요." }); return; }
      ch.updatedAt = now();
      db.salesChannels.push(ch);
      addAudit(db, actor, "create", "salesChannel", ch.id, `판매처 ${ch.name} 등록`, null, ch);
      await writeDb(db);
      sendJson(res, 201, { channel: db.salesChannels.find((c) => c.id === ch.id) });
      return;
    }

    const chMatch = pathname.match(/^\/api\/pricing\/channels\/([^/]+)$/);
    if (chMatch && method === "PUT") {
      const index = (db.salesChannels || []).findIndex((c) => c.id === chMatch[1]);
      if (index === -1) { sendJson(res, 404, { error: "판매처를 찾을 수 없습니다." }); return; }
      const before = db.salesChannels[index];
      const ch = shapeChannel(await readBody(req), before);
      if (!ch.name) { sendJson(res, 400, { error: "판매처 이름을 입력하세요." }); return; }
      ch.updatedAt = now();
      db.salesChannels[index] = ch;
      addAudit(db, actor, "update", "salesChannel", ch.id, `판매처 ${ch.name} 가격 규칙 수정`, before, ch);
      await writeDb(db);
      sendJson(res, 200, { channel: ch });
      return;
    }

    if (pathname === "/api/pricing/exceptions" && method === "POST") {
      const body = await readBody(req);
      const ch = findChannel(body.channelId);
      const item = items.find((it) => it.ref === body.itemRef);
      if (!ch || !item) { sendJson(res, 400, { error: "판매처와 품목을 고르세요." }); return; }
      const mode = pricing.PRICING_MODES[body.mode] ? body.mode : "";
      const x = {
        id: id("chp"), channelId: ch.id, itemRef: item.ref, itemName: item.name, mode,
        price: mode === "fixed" ? Math.round(number(String(body.price ?? "").replace(/,/g, ""))) : 0,
        rate: ["discount", "supply_rate"].includes(mode) ? number(body.rate) : 0,
        vatMode: body.vatMode === "excluded" ? "excluded" : body.vatMode === "included" ? "included" : "",
        from: dateOnly(body.from) || "", to: dateOnly(body.to) || "", note: String(body.note || "").slice(0, 200),
        source: "직접 입력", createdBy: who, createdAt: now(), active: true
      };
      if (body.feeRate !== undefined && body.feeRate !== "") x.feeRate = number(body.feeRate);
      // 박스 단가: 입수 + 박스 가격(판매처 금액 기준). 셀메이트 박스코드·이름은 선택.
      const boxQty = Math.round(number(String(body.boxQty ?? "").replace(/,/g, "")));
      const boxPrice = Math.round(number(String(body.boxPrice ?? "").replace(/,/g, "")));
      if (boxQty > 0 || boxPrice > 0) {
        if (!(boxQty > 1 && boxPrice > 0)) { sendJson(res, 400, { error: "박스 입수(2 이상)와 박스 가격을 함께 입력하세요." }); return; }
        Object.assign(x, { boxQty, boxPrice, boxCode: String(body.boxCode || "").trim().slice(0, 60), boxName: String(body.boxName || "").trim().slice(0, 200) });
      }
      if (mode === "fixed" && !(x.price > 0)) { sendJson(res, 400, { error: "고정가를 입력하세요." }); return; }
      if (!mode && x.feeRate === undefined && !x.boxQty) { sendJson(res, 400, { error: "가격, 수수료율 또는 박스 단가를 입력하세요." }); return; }
      if (x.from && x.to && x.from > x.to) { sendJson(res, 400, { error: "기간이 거꾸로입니다." }); return; }
      await erp.put("channelPrices", x);
      addAudit(db, actor, "create", "channelPrice", x.id, `${ch.name} · ${item.name} 가격 예외`, null, x);
      await writeDb(db);
      sendJson(res, 201, { exception: x });
      return;
    }

    const exMatch = pathname.match(/^\/api\/pricing\/exceptions\/([^/]+)$/);
    if (exMatch && method === "DELETE") {
      const x = await erp.get("channelPrices", decodeURIComponent(exMatch[1]));
      if (!x) { sendJson(res, 404, { error: "예외를 찾을 수 없습니다." }); return; }
      // 지우지 않고 끈다(가격 이력).
      await erp.put("channelPrices", { ...x, active: false, endedBy: who, endedAt: now() });
      addAudit(db, actor, "delete", "channelPrice", x.id, `${x.itemName} 가격 예외 해제`, x, null);
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 최초 세팅: NPB 채널 → 판매처, NPB 공급가·수수료 → 예외, 모르는 칸 → 확인 필요 질문
    if (pathname === "/api/pricing/seed" && method === "POST") {
      const npbChannels = db.npb?.channels || [];
      const seed = pricing.seedChannelsFromNpb(npbChannels, db.salesChannels);
      const stamp = now();
      for (const c of seed.created) db.salesChannels.push({ ...c, id: id("ch"), createdAt: stamp, updatedAt: stamp });
      assignCodes(db);
      const existingX = new Map((await erp.list("channelPrices")).map((x) => [x.id, x]));
      let seededX = 0;
      for (const x of pricing.seedExceptionsFromNpb(npbChannels, db.salesChannels, db.npb?.products || [])) {
        if (existingX.has(x.id)) continue; // 손댄 예외는 덮어쓰지 않는다
        await erp.put("channelPrices", { ...x, active: true, createdAt: stamp, createdBy: "씨앗" });
        seededX += 1;
      }
      const hintsById = Object.fromEntries(db.salesChannels.map((c) => [c.id, seed.hints[c.seedKey] || {}]));
      const qs = pricing.pricingQuestions({ channels: db.salesChannels, items, exceptions: await erp.list("channelPrices"),
        used: await pricingUsedPrices(db), hints: hintsById });
      const existingQ = new Map((await erp.list("setupQuestions")).map((x) => [x.id, x]));
      let added = 0;
      for (const qn of qs) {
        if (existingQ.get(qn.id)?.status === "answered") continue;
        await erp.put("setupQuestions", { ...qn, createdAt: existingQ.get(qn.id)?.createdAt || stamp, updatedAt: stamp });
        added += existingQ.has(qn.id) ? 0 : 1;
      }
      addAudit(db, actor, "update", "pricing", "seed", `판매처 가격 최초 세팅: 판매처 ${seed.created.length}곳, 예외 ${seededX}건, 질문 ${qs.length}건`, null, null);
      await writeDb(db);
      sendJson(res, 200, { channels: seed.created.length, exceptions: seededX, questions: qs.length, newQuestions: added });
      return;
    }

    sendJson(res, 404, { error: "없는 경로입니다." });
    return;
  }

  if (pathname === "/api/sales" || pathname.startsWith("/api/sales/")) {
    if (!requirePermission(actor, res, "sales", "view")) return;
    const who = { id: actor.id, name: actor.name || actor.email || "" };
    const log = (o, action, note = "") => {
      o.history = [...(o.history || []), { at: now(), by: who.name, action, note }].slice(-50);
    };
    const decorate = (o) => ({ ...o, stage: sales.deriveStage(o), next: sales.nextAction(o), paid: sales.paidTotal(o), remaining: sales.remaining(o) });
    const shapeOrder = (body, base) => {
      const o = { ...base };
      if ("partnerId" in body) {
        const partner = db.partners.find((p) => p.id === body.partnerId);
        o.partnerId = partner?.id || "";
        o.partnerName = partner?.name || "";
        o.partnerCode = partner?.code || "";
        // 금액 기준: 요청 → 거래처 기본값 → 이 거래처에 낸 지난 명세서 → 부가세 별도.
        const lastDoc = db.purchaseOrders.find((p) => p.partnerId === partner?.id && p.docType === "statement");
        const mode = body.priceMode || partner?.priceMode || lastDoc?.priceMode;
        o.priceMode = mode === "gross" ? "gross" : "supply";
      }
      if ("salesChannelId" in body) {
        const ch = (db.salesChannels || []).find((c) => c.id === body.salesChannelId);
        o.salesChannelId = ch?.id || "";
        if (ch) o.channel = ch.name;
      }
      for (const key of ["title", "channel", "memo", "businessUnit", "issuerPartnerId", "deliveryMessage"]) {
        if (key === "channel" && o.salesChannelId && "salesChannelId" in body) continue;
        if (key in body) o[key] = String(body[key] ?? "").trim().slice(0, key === "memo" ? 2000 : 200);
      }
      if ("orderDate" in body) o.orderDate = dateOnly(body.orderDate) || kstToday();
      if ("dueDate" in body) o.dueDate = dateOnly(body.dueDate) || "";
      if ("deliveryPlace" in body) o.deliveryPlace = sanitizeDeliveryPlace(body.deliveryPlace);
      if ("lineItems" in body) o.lineItems = sanitizePurchaseOrderLineItems(body.lineItems);
      if ("rounding" in body) o.rounding = DOC_ROUNDINGS[body.rounding] ? String(body.rounding || "") : "";
      if (o.businessUnit && !BUSINESS_UNITS[o.businessUnit]) o.businessUnit = "";
      if ("dealType" in body) o.dealType = body.dealType === "consign" ? "consign" : "sale";
      const totals = purchaseOrderTotals(o.lineItems || [], o.priceMode || "supply", o.rounding);
      Object.assign(o, totals);
      // 위탁 출고는 판매가 아니라 금액을 잡지 않는다. 입고서에 적을 소비자가 합계만 따로 둔다.
      if (o.dealType === "consign") {
        o.consignTotal = (o.lineItems || []).reduce((t, l) => t + number(l.quantity) * number(l.consumerPrice), 0);
        o.consignQty = (o.lineItems || []).reduce((t, l) => t + number(l.quantity), 0);
        Object.assign(o, { subtotal: 0, vat: 0, total: 0 });
      }
      return o;
    };
    // 주문 품목의 상품코드: 바코드 → 판매처 가격 품목 코드(NPB 바코드·단가표) → 우리 품목코드.
    const lineCodeOf = (() => {
      const matById = new Map((db.materials || []).map((m) => [m.id, m]));
      const itemsByName = new Map(pricingItems(db).filter((it) => it.code).map((it) => [normalizeItemKey("", it.name), it.code]));
      return (l) => {
        const m = matById.get(l.materialId);
        return String(m?.barcode || "").trim() || itemsByName.get(normalizeItemKey("", l.baseItemName || l.itemName)) || String(l.itemCode || m?.code || "").trim();
      };
    })();

    if (pathname === "/api/sales" && method === "GET") {
      const list = (await erp.list("salesOrders")).map(decorate);
      // 계산서 발행 담당자 후보: 판매 '계산서 발행' 권한이 있는 사람.
      const invoiceAssignees = db.admins.filter((a) => a.isActive !== false && (a.role === "owner" || can(a, "sales", "invoice")))
        .map((a) => ({ id: a.id, name: a.name || a.email }));
      sendJson(res, 200, {
        orders: list,
        invoiceAssignees,
        invoiceAssigneeId: (await erp.get("settings", "salesInvoice"))?.assigneeId || "",
        stages: sales.SALES_STAGES,
        dealTypes: sales.DEAL_TYPES,
        stageLabels: sales.SALES_STAGE_LABELS,
        invoiceTypes: sales.INVOICE_TYPES,
        invoiceStatuses: sales.INVOICE_STATUSES,
        sendMethods: sales.SEND_METHODS,
        receivables: sales.receivables(list, kstToday())
      });
      return;
    }

    // 셀메이트 발주등록 파일. ids=주문id,주문id — 같은 파일에 여러 주문을 담을 수 있다.
    if (pathname === "/api/sales/sellmate.xlsx" && method === "GET") {
      const ids = String(url.searchParams.get("ids") || "").split(",").map((x) => x.trim()).filter(Boolean);
      const all = await erp.list("salesOrders");
      const picked = ids.map((x) => all.find((o) => o.id === x)).filter(Boolean);
      if (!picked.length) { sendJson(res, 400, { error: "주문을 고르세요." }); return; }
      const codeOf = lineCodeOf;
      const supplierOf = (o) => db.partners.find((p) => p.id === o.partnerId)?.name || o.partnerName || "";
      const boxModeOf = (o) => pricing.normalizeChannel((db.salesChannels || []).find((c) => c.id === o.salesChannelId) || {}).sellmateBoxMode;
      const { rows, skipped } = sellmateOrder.buildSellmateOrderRows(picked, { supplierOf, codeOf, boxModeOf });
      if (!rows.length) { sendJson(res, 400, { error: `내보낼 품목이 없습니다. ${skipped.join(" / ")}` }); return; }
      const buffer = await buildRowsXlsx("주문서 양식", sellmateOrder.SELLMATE_ORDER_HEADERS, rows);
      const suppliers = [...new Set(picked.map(supplierOf).filter(Boolean))];
      sendBuffer(res, 200, buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", {
        "content-disposition": contentDisposition(sellmateOrder.sellmateFileName(suppliers.length === 1 ? suppliers[0] : "여러곳"))
      });
      return;
    }

    if (pathname === "/api/sales" && method === "POST") {
      if (!requirePermission(actor, res, "sales", "create")) return;
      const body = await readBody(req);
      const o = shapeOrder(body, { id: id("so"), createdAt: now(), createdBy: who, receipts: [], orderDate: kstToday() });
      if (!o.partnerId) { sendJson(res, 400, { error: "거래처를 선택하세요." }); return; }
      if (!(o.lineItems || []).length) { sendJson(res, 400, { error: "품목을 한 줄 이상 입력하세요." }); return; }
      const all = await erp.list("salesOrders");
      const kst = new Date(Date.now() + 9 * 3600 * 1000).toISOString();
      const prefix = `SO-${kst.slice(2, 4)}${kst.slice(5, 7)}-`;
      const max = all.reduce((m, x) => (String(x.code || "").startsWith(prefix) ? Math.max(m, Number(String(x.code).slice(prefix.length)) || 0) : m), 0);
      o.code = `${prefix}${String(max + 1).padStart(3, "0")}`;
      o.title ||= (o.lineItems[0]?.itemName || "") + (o.lineItems.length > 1 ? ` 외 ${o.lineItems.length - 1}건` : "");
      o.updatedAt = now();
      log(o, "주문접수");
      await erp.put("salesOrders", o);
      sendJson(res, 201, { order: decorate(o) });
      return;
    }

    // 주문을 취소·삭제할 때 그 주문으로 만든 명세서도 지울지 사람이 고른다(2026-12-10 사용자).
    const dropStatement = (o) => {
      if (!o.statementId) return "";
      const index = db.purchaseOrders.findIndex((p) => p.id === o.statementId);
      if (index === -1) return "";
      const [before] = db.purchaseOrders.splice(index, 1);
      addAudit(db, actor, "delete", "purchaseOrder", before.id, `${before.docNo} 거래명세서 삭제 (판매 ${o.code} 취소·삭제)`, before, null);
      return before.docNo;
    };
    const wantsDrop = (v) => v === true || v === "1" || v === "true";

    // 위탁 출고 입고서(수량 확인용, 할인가 없음). 엑셀 또는 PDF.
    const noteMatch = pathname.match(/^\/api\/sales\/([^/]+)\/consign-note\.(xlsx|pdf)$/);
    if (noteMatch && method === "GET") {
      const o = await erp.get("salesOrders", noteMatch[1]);
      if (!o) { sendJson(res, 404, { error: "주문을 찾을 수 없습니다." }); return; }
      const partner = db.partners.find((p) => p.id === o.partnerId) || {};
      const issuer = db.partners.find((p) => p.id === o.issuerPartnerId && p.category === "issuer") || db.partners.find((p) => p.category === "issuer") || {};
      const spec = {
        title: "위탁 입고서", docNo: o.code, date: o.shippedAt || o.orderDate || kstToday(),
        issuer: { name: issuer.businessName || issuer.name || "", businessNumber: issuer.businessNumber || "", phone: issuer.phone || issuer.contactPhone || "", address: issuer.address || "" },
        receiver: { name: partner.businessName || partner.name || o.partnerName || "", businessNumber: partner.businessNumber || "" },
        delivery: o.deliveryPlace || {},
        showPrices: url.searchParams.get("prices") !== "0",
        lines: (o.lineItems || []).filter((l) => !l.isShipping && number(l.quantity) > 0).map((l) => ({
          name: l.itemName, code: lineCodeOf(l), qty: number(l.quantity), consumerPrice: number(l.consumerPrice) })),
        memo: o.memo || "",
        note: "위탁 재고 입고분입니다. 판매 대금은 월 판매 정산서 기준으로 정산합니다."
      };
      const workDir = path.join(os.tmpdir(), `wooofpay-consign-${crypto.randomBytes(8).toString("hex")}`);
      await mkdir(workDir, { recursive: true });
      try {
        const inputPath = path.join(workDir, "spec.json");
        const xlsxPath = path.join(workDir, "note.xlsx");
        await writeFile(inputPath, JSON.stringify(spec), "utf8");
        await execFileAsync("python3", [path.join(__dirname, "scripts", "consign_note_xlsx.py"), "--input", inputPath, "--output", xlsxPath], { cwd: __dirname, maxBuffer: 20 * 1024 * 1024 });
        const name = `위탁입고서_${partner.name || o.partnerName || ""}_${o.code}`;
        if (noteMatch[2] === "xlsx") {
          sendBuffer(res, 200, await readFile(xlsxPath), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", { "content-disposition": contentDisposition(`${name}.xlsx`) });
        } else {
          const pdfPath = await runSerialized(() => convertToPdf(xlsxPath, workDir));
          sendBuffer(res, 200, await readFile(pdfPath), "application/pdf", { "content-disposition": contentDisposition(`${name}.pdf`) });
        }
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
      return;
    }

    const stepMatch = pathname.match(/^\/api\/sales\/([^/]+)\/(statement|send|invoice|issue|receive|hold|cancel|reopen|ship|unship)$/);
    if (stepMatch && method === "POST") {
      const [, orderId, step] = stepMatch;
      const need = { statement: "edit", send: "edit", invoice: "edit", issue: "invoice", receive: "receive", hold: "edit", cancel: "edit", reopen: "edit", ship: "edit", unship: "edit" }[step];
      if (!requirePermission(actor, res, "sales", need)) return;
      const body = await readBody(req);
      const o = await erp.get("salesOrders", orderId);
      if (!o) { sendJson(res, 404, { error: "주문을 찾을 수 없습니다." }); return; }
      if (sales.isConsign(o) && ["statement", "send", "invoice", "issue", "receive"].includes(step)) {
        sendJson(res, 400, { error: "위탁 출고 주문은 명세서·계산서·입금 단계가 없습니다. 입고서와 셀메이트 파일을 쓰고 [출고 완료]로 끝내세요." });
        return;
      }
      if (["ship", "unship"].includes(step) && !sales.isConsign(o)) { sendJson(res, 400, { error: "위탁 출고 주문에만 쓰는 단계입니다." }); return; }

      if (step === "ship") {
        o.shippedAt = dateOnly(body.date) || kstToday();
        log(o, "위탁 출고 완료", o.shippedAt);
      } else if (step === "unship") {
        delete o.shippedAt;
        log(o, "위탁 출고 완료 취소");
      } else if (step === "statement") {
        if (o.statementId && db.purchaseOrders.some((p) => p.id === o.statementId)) {
          sendJson(res, 400, { error: "이미 명세서가 있습니다. 명세서 발행 화면에서 고치세요." });
          return;
        }
        // 발행자: 요청 값 → 주문에 적힌 값 → 마지막으로 쓴 발행자 → 첫 발행자 거래처.
        const lastIssuer = db.purchaseOrders.find((p) => p.issuerPartnerId)?.issuerPartnerId;
        const issuerPartnerId = String(body.issuerPartnerId || o.issuerPartnerId || lastIssuer
          || db.partners.find((p) => p.category === "issuer")?.id || "");
        const built = buildTradeDoc(db, {
          docType: "statement", partnerId: o.partnerId, issuerPartnerId, orderDate: o.orderDate,
          priceMode: o.priceMode, rounding: o.rounding || "", lineItems: o.lineItems, deliveryPlace: o.deliveryPlace,
          note: [o.code, o.memo].filter(Boolean).join(" · ")
        });
        if (built.error) { sendJson(res, 400, { error: built.error }); return; }
        db.purchaseOrders.unshift(built.po);
        addAudit(db, actor, "create", "purchaseOrder", built.po.id, `${built.po.docNo} 거래명세서 생성 (판매 ${o.code})`, null, built.po);
        await writeDb(db);
        { const ev = tradeDocEvidence(db, built.po); if (ev) pushEvidence([ev], who.name || "", { type: "purchaseOrder", id: built.po.id }); }
        o.statementId = built.po.id;
        o.statementNo = built.po.docNo;
        o.issuerPartnerId = issuerPartnerId;
        // 명세서 금액이 원본이다(부가세 반올림 포함).
        Object.assign(o, { subtotal: built.po.subtotal, vat: built.po.vat, total: built.po.total });
        log(o, "명세서", built.po.docNo);
      } else if (step === "send") {
        o.sentAt = dateOnly(body.date) || kstToday();
        o.sentMethod = String(body.method || "").trim().slice(0, 50);
        log(o, "업체전달", o.sentMethod);
      } else if (step === "invoice") {
        const partner = db.partners.find((p) => p.id === o.partnerId);
        const assignee = db.admins.find((a) => a.id === body.assigneeId && a.isActive !== false);
        o.invoice = invoiceReq.requestInvoice(o.invoice, body, { partner, assignee, who: who.name, now: now(), today: kstToday() });
        if (assignee) await erp.put("settings", { ...((await erp.get("settings", "salesInvoice")) || {}), id: "salesInvoice", assigneeId: assignee.id });
        log(o, "청구·계산서 요청", [o.invoice.type, `발행일 ${o.invoice.issueDate}`, assignee ? `담당 ${o.invoice.assigneeName}` : ""].filter(Boolean).join(" · "));
        if (o.invoice.status === "requested") {
          const rows = invoiceReq.invoiceRows({ orders: [o], partners: db.partners });
          pushNotice("invoice_request", invoiceReq.invoiceNoticeText(rows, { assignee: o.invoice.assigneeName || "", by: who.name }),
            { type: "salesOrder", id: o.id }, { teamSend: body.teamSend === true });
        }
      } else if (step === "issue") {
        if (!o.invoice?.requestedAt) { sendJson(res, 400, { error: "계산서 요청이 먼저 필요합니다." }); return; }
        o.invoice = invoiceReq.issueInvoice(o.invoice, { date: dateOnly(body.date), who: who.name, today: kstToday() });
        log(o, "계산서 발행 완료", o.invoice.issuedAt);
        if (o.invoice.type !== "미발행") {
          const cat = { 세금계산서: "매출세금", 영수증: "영수증" }[o.invoice.type] || "기타";
          const partner = db.partners.find((p) => p.id === o.partnerId);
          pushEvidence([{ cat, partner: partner?.name || o.partnerName || "", amount: Number(o.total || 0),
            memo: [o.invoice.type === "계산서" ? "계산서(면세)" : "", o.invoice.content || o.title || "", o.code].filter(Boolean).join(" · ") }], who.name || "", { type: "salesOrder", id: o.id });
        }
      } else if (step === "receive") {
        const amount = Math.round(number(String(body.amount ?? sales.remaining(o)).replace(/,/g, "")));
        if (!amount) { sendJson(res, 400, { error: "입금액을 입력하세요." }); return; }
        o.receipts = [...(o.receipts || []), { date: dateOnly(body.date) || kstToday(), amount, memo: String(body.memo || "").slice(0, 200), by: who.name }];
        log(o, "입금확인", `${amount.toLocaleString()}원`);
      } else if (step === "hold") {
        o.onHold = true;
        log(o, "보류", String(body.note || ""));
      } else if (step === "cancel") {
        o.cancelledAt = now();
        const dropped = wantsDrop(body.deleteStatement) ? dropStatement(o) : "";
        if (dropped) {
          await writeDb(db);
          delete o.statementId;
          delete o.statementNo;
        }
        log(o, "취소", [String(body.note || ""), dropped ? `명세서 ${dropped} 삭제` : ""].filter(Boolean).join(" · "));
      } else if (step === "reopen") {
        delete o.onHold;
        delete o.cancelledAt;
        log(o, "다시 진행");
      }
      o.updatedAt = now();
      await erp.put("salesOrders", o);
      sendJson(res, 200, { order: decorate(o) });
      return;
    }

    const one = pathname.match(/^\/api\/sales\/([^/]+)$/);
    if (one && method === "PUT") {
      if (!requirePermission(actor, res, "sales", "edit")) return;
      const body = await readBody(req);
      const o = await erp.get("salesOrders", one[1]);
      if (!o) { sendJson(res, 404, { error: "주문을 찾을 수 없습니다." }); return; }
      // 명세서를 만든 뒤에는 품목·거래처를 여기서 바꾸지 않는다(명세서와 어긋난다).
      if (o.statementId && ("lineItems" in body || "partnerId" in body)) {
        sendJson(res, 400, { error: "명세서를 만든 주문의 품목·거래처는 명세서 발행 화면에서 고치세요." });
        return;
      }
      const next = shapeOrder(body, o);
      if (o.statementId) Object.assign(next, { subtotal: o.subtotal, vat: o.vat, total: o.total });
      next.updatedAt = now();
      await erp.put("salesOrders", next);
      sendJson(res, 200, { order: decorate(next) });
      return;
    }

    if (one && method === "DELETE") {
      if (!requirePermission(actor, res, "sales", "edit")) return;
      const o = await erp.get("salesOrders", one[1]);
      if (!o) { sendJson(res, 404, { error: "주문을 찾을 수 없습니다." }); return; }
      // 입금 기록이 있으면 돈 흐름이 끊기므로 지우지 않고 취소만 한다.
      if ((o.receipts || []).length) {
        sendJson(res, 400, { error: "입금 기록이 있는 주문은 지우지 말고 '취소'하세요." });
        return;
      }
      const hasStatement = o.statementId && db.purchaseOrders.some((p) => p.id === o.statementId);
      const choice = url.searchParams.get("deleteStatement");
      if (hasStatement && choice === null) {
        sendJson(res, 400, { error: "명세서를 같이 지울지 골라 주세요.", needStatementChoice: true, statementNo: o.statementNo });
        return;
      }
      const dropped = hasStatement && wantsDrop(choice) ? dropStatement(o) : "";
      addAudit(db, actor, "delete", "salesOrder", o.id, `판매 ${o.code} 삭제${dropped ? ` (명세서 ${dropped} 같이 삭제)` : hasStatement ? ` (명세서 ${o.statementNo} 남김)` : ""}`, o, null);
      await writeDb(db);
      await erp.remove("salesOrders", o.id);
      sendJson(res, 200, { ok: true, statementDeleted: dropped });
      return;
    }

    sendJson(res, 404, { error: "지원하지 않는 요청입니다." });
    return;
  }

  // --- v2 자금: 자금 일정 + 일일 자금보고 ---------------------------------------
  if (pathname === "/api/cash" || pathname.startsWith("/api/cash/")) {
    if (!requirePermission(actor, res, "cash", "view")) return;

    // 기간 조회(일·주·월·직접): 지난 날은 클로브 실제 입출금, 오늘부터는 v2 예정. 잔액은 지금 클로브 잔액에서 거꾸로/앞으로 이어 간다.
    if (pathname === "/api/cash/period" && method === "GET") {
      const companyKey = CASH_COMPANIES.some((c) => c.key === url.searchParams.get("company")) ? url.searchParams.get("company") : "wooof";
      const company = CASH_COMPANIES.find((c) => c.key === companyKey);
      const today = kstToday();
      let from = dateOnly(url.searchParams.get("from")) || today;
      let to = dateOnly(url.searchParams.get("to")) || from;
      if (to < from) [from, to] = [to, from];
      const span = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
      if (span > 92) to = payments.addDays(from, 92);
      const dates = [];
      for (let d = from; d <= to; d = payments.addDays(d, 1)) dates.push(d);
      const byDay = Object.fromEntries(dates.map((d) => [d, { date: d, past: d < today, cashIn: 0, cashOut: 0, items: [] }]));
      // 예정(오늘부터)
      if (to >= today) {
        const start = from > today ? from : today;
        const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000);
        const [schedules, pays, loans, loanPays, plan, rehabPays, so] = await Promise.all([
          erp.list("cashSchedules"), erp.list("payments").catch(() => []), erp.list("loans"), erp.list("loanPayments"),
          erp.get("rehabPlan", "current"), erp.list("rehabPayments"), erp.list("salesOrders").catch(() => [])]);
        const extra = (await clobePlan(db, company, start, to)).lines;
        const report = cashReport.buildCashReport({
          today: start, days, company: companyKey, openingBalance: null, extra,
          schedules: [...schedules, ...loansLib.loanScheduleLines(loans.filter((l) => l.company === companyKey), loanPays, start, to),
            ...(companyKey === "wooof" ? rehab.rehabScheduleLines(plan, rehabPays, start, to) : [])],
          payments: pays.filter((x) => (x.company || "wooof") === companyKey),
          requests: companyKey === "wooof" ? db.requests : [],
          receivables: companyKey === "wooof" ? sales.receivables(so, start) : []
        });
        for (const d of report.days) {
          const day = byDay[d.date];
          if (!day) continue;
          for (const it of d.items) {
            day.items.push({ ...it, kind: "plan" });
            if (it.direction === "in") day.cashIn += Number(it.amount || 0); else day.cashOut += Number(it.amount || 0);
          }
        }
      }
      // 실제(지난 날) + 잔액
      let current = null;
      let clobeError = "";
      let txs = [];
      try {
        const companyId = await clobeCompanyIdFor(db, company);
        if (!companyId) throw new Error("클로브에 이 사업자가 연결돼 있지 않습니다.");
        const acc = await clobeCall(db, "get_bank_accounts", { companyId });
        current = (acc.accounts || []).filter((a) => (a.currencyCode || "KRW") === "KRW").reduce((sum, a) => sum + Number(a.krwBalance || 0), 0);
        if (from < today) {
          let cursor = null;
          for (let page = 0; page < 40; page += 1) {
            const p = await clobeCall(db, "get_labeled_transactions", { companyId, startDate: from, endDate: today, size: 100, ...(cursor ? { cursor } : {}) });
            txs.push(...(p.content || []));
            if (!p.hasNext || !p.nextCursor) break;
            cursor = p.nextCursor;
          }
        }
      } catch (error) { clobeError = error.message || "클로브를 불러오지 못했습니다."; }
      const netOn = {};
      for (const t of txs) {
        const date = String(t.transactionAt || "").slice(0, 10);
        const inA = Number(t.inAmount || 0);
        const outA = Number(t.outAmount || 0);
        netOn[date] = (netOn[date] || 0) + inA - outA;
        const day = byDay[date];
        if (!day || !day.past || /계좌간/.test(String(t.category || ""))) continue; // 내 계좌끼리 옮긴 돈은 들어오고 나간 돈으로 치지 않는다
        const direction = inA > 0 ? "in" : "out";
        const amount = inA > 0 ? inA : outA;
        if (!amount) continue;
        day.items.push({ kind: "actual", direction, amount, title: t.transactionName || t.transactionDescription || t.businessEntityName || "", category: t.customLabel || t.category || "",
          memo: t.transactionDescription && t.transactionDescription !== t.transactionName ? t.transactionDescription : "" });
        if (direction === "in") day.cashIn += amount; else day.cashOut += amount;
      }
      // 잔액: 지난 날 = 지금 잔액 − 그날 다음부터 지금까지의 순입출금, 오늘부터 = 지금 잔액에서 예정을 더해 간다.
      let opening = null;
      if (current != null) {
        const after = (d) => Object.entries(netOn).filter(([date]) => date > d).reduce((sum, [, v]) => sum + v, 0);
        let running = current;
        for (const d of dates) {
          const day = byDay[d];
          if (day.past) day.balance = Math.round(current - after(d));
          else { running += day.cashIn - day.cashOut; day.balance = Math.round(running); }
        }
        opening = Math.round(dates[0] < today ? current - after(payments.addDays(dates[0], -1)) : current);
      }
      const list = dates.map((d) => byDay[d]);
      const sum = (f) => list.reduce((a, x) => a + x[f], 0);
      sendJson(res, 200, { company, from, to: dates.at(-1), today, days: list, totals: { cashIn: sum("cashIn"), cashOut: sum("cashOut") },
        opening, closing: list.at(-1)?.balance ?? null, current, clobeError, shortfallDate: list.find((x) => !x.past && x.balance != null && x.balance < 0)?.date || "" });
      return;
    }

    // 계좌 보기 설정 저장
    const accPref = pathname.match(/^\/api\/cash\/accounts\/(wooof|betters)\/([^/]+)$/);
    if (accPref && method === "PUT") {
      if (!requirePermission(actor, res, "cash", "edit")) return;
      const body = await readBody(req);
      const key = `${accPref[1]}:${decodeURIComponent(accPref[2])}`;
      const rec = { ...((await erp.get("accountPrefs", key)) || { id: key }) };
      if ("favorite" in body) rec.favorite = body.favorite === true || body.favorite === "true";
      if ("hidden" in body) rec.hidden = body.hidden === true || body.hidden === "true";
      if ("alias" in body) rec.alias = String(body.alias || "").trim().slice(0, 40);
      rec.updatedBy = actor.name || actor.email || "";
      rec.updatedAt = now();
      await erp.put("accountPrefs", rec);
      sendJson(res, 200, { pref: rec });
      return;
    }
    // 계좌 상세: 최근 거래(클로브)
    const accTx = pathname.match(/^\/api\/cash\/accounts\/(wooof|betters)\/([^/]+)\/transactions$/);
    if (accTx && method === "GET") {
      const company = CASH_COMPANIES.find((c) => c.key === accTx[1]);
      try {
        const companyId = await clobeCompanyIdFor(db, company);
        if (!companyId) { sendJson(res, 200, { transactions: [], error: "클로브가 연결되지 않았습니다." }); return; }
        const days = Math.min(90, Math.max(1, Math.round(number(url.searchParams.get("days")) || 30)));
        const startDate = payments.addDays(kstToday(), -days);
        const out = [];
        let cursor = null;
        for (let page = 0; page < 5; page += 1) {
          const p = await clobeCall(db, "get_labeled_transactions", { companyId, accountId: Number(decodeURIComponent(accTx[2])), startDate, endDate: kstToday(), size: 100, ...(cursor ? { cursor } : {}) });
          for (const t of p.content || []) out.push({ at: String(t.transactionAt || "").replace("T", " ").slice(0, 16), name: t.transactionName || "", desc: t.transactionDescription || "",
            inAmount: Number(t.inAmount || 0), outAmount: Number(t.outAmount || 0), balance: Number(t.afterBalance || 0), category: t.customLabel || t.category || "", memo: t.memo || "" });
          if (!p.hasNext || !p.nextCursor) break;
          cursor = p.nextCursor;
        }
        sendJson(res, 200, { transactions: out, days });
      } catch (error) { sendJson(res, 200, { transactions: [], error: error.message || "거래를 불러오지 못했습니다." }); }
      return;
    }

    if (pathname === "/api/cash/schedules" && method === "GET") {
      sendJson(res, 200, { schedules: await erp.list("cashSchedules"), repeats: cashReport.SCHEDULE_REPEATS, categories: cashReport.SCHEDULE_CATEGORIES, companies: CASH_COMPANIES });
      return;
    }

    const schedMatch = pathname.match(/^\/api\/cash\/schedules(?:\/([^/]+))?$/);
    if (schedMatch && (method === "POST" || method === "PUT")) {
      if (!requirePermission(actor, res, "cash", "edit")) return;
      const body = await readBody(req);
      const prior = schedMatch[1] ? await erp.get("cashSchedules", schedMatch[1]) : null;
      if (schedMatch[1] && !prior) { sendJson(res, 404, { error: "일정을 찾을 수 없습니다." }); return; }
      const rec = { ...(prior || { id: id("cash"), createdAt: now(), createdBy: actor.name || actor.email || "" }) };
      for (const key of ["title", "category", "method", "memo", "company"]) {
        if (key in body) rec[key] = String(body[key] ?? "").trim().slice(0, 200);
      }
      if ("direction" in body) rec.direction = body.direction === "in" ? "in" : "out";
      if ("repeat" in body) rec.repeat = cashReport.SCHEDULE_REPEATS[body.repeat] ? body.repeat : "once";
      if ("amount" in body) rec.amount = Math.max(0, Math.round(number(String(body.amount).replace(/,/g, ""))));
      if ("dayOfMonth" in body) rec.dayOfMonth = Math.min(31, Math.max(1, Math.round(number(body.dayOfMonth)) || 1));
      if ("weekday" in body) rec.weekday = Math.min(6, Math.max(0, Math.round(number(body.weekday))));
      for (const key of ["date", "startDate", "endDate"]) if (key in body) rec[key] = dateOnly(body[key]) || "";
      if ("active" in body) rec.active = body.active !== false && body.active !== "false";
      if (!rec.title) { sendJson(res, 400, { error: "항목명을 입력하세요." }); return; }
      if (!rec.amount) { sendJson(res, 400, { error: "금액을 입력하세요." }); return; }
      if ((rec.repeat || "once") === "once" && !rec.date) { sendJson(res, 400, { error: "1회 일정은 날짜가 필요합니다." }); return; }
      rec.direction ||= "out";
      rec.company ||= "wooof";
      rec.updatedAt = now();
      if (prior) rec.editedAt = now(); // 시트를 다시 가져와도 고친 일정은 덮어쓰지 않는다
      await erp.put("cashSchedules", rec);
      sendJson(res, prior ? 200 : 201, { schedule: rec });
      return;
    }

    if (schedMatch && schedMatch[1] && method === "DELETE") {
      if (!requirePermission(actor, res, "cash", "edit")) return;
      await erp.remove("cashSchedules", schedMatch[1]);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 클로브 자금 계획 일정을 자금일보에 넣을지/뺄지(담당자가 고른다).
    if (pathname === "/api/cash/clobe-choice" && method === "POST") {
      if (!requirePermission(actor, res, "cash", "edit")) return;
      const body = await readBody(req);
      const cid = String(body.id || "").trim().slice(0, 80);
      if (!cid) { sendJson(res, 400, { error: "일정을 고르세요." }); return; }
      if (!body.decision) { await erp.remove("clobePlanChoices", cid); sendJson(res, 200, { ok: true }); return; }
      if (!["include", "exclude"].includes(body.decision)) { sendJson(res, 400, { error: "넣기 또는 빼기만 고를 수 있습니다." }); return; }
      const rec = { id: cid, decision: body.decision, reason: String(body.reason || "").trim().slice(0, 200), title: String(body.title || "").slice(0, 120), by: actor.name || actor.email || "", at: now() };
      await erp.put("clobePlanChoices", rec);
      sendJson(res, 200, { choice: rec });
      return;
    }

    // 출금 리포트(퇴근 보고). ?company=wooof|betters&date=YYYY-MM-DD
    if (pathname === "/api/cash/payout" && method === "GET") {
      const companyKey = CASH_COMPANIES.some((c) => c.key === url.searchParams.get("company")) ? url.searchParams.get("company") : "wooof";
      const company = CASH_COMPANIES.find((c) => c.key === companyKey);
      const today = kstToday();
      const date = dateOnly(url.searchParams.get("date")) || today;
      const rep = cashReport.buildPayoutReport({
        date,
        payments: (await erp.list("payments").catch(() => [])).filter((p) => (p.company || "wooof") === companyKey),
        // 선매입 입금요청은 우프 통장에서 나간다.
        requests: companyKey === "wooof" ? db.requests : []
      });
      sendJson(res, 200, { company, report: rep, text: cashReport.payoutReportText(rep, { companyShort: company.match, today }) });
      return;
    }

    // 일일 자금보고. ?company=wooof|betters&days=7
    if (pathname === "/api/cash/report" && method === "GET") {
      const companyKey = CASH_COMPANIES.some((c) => c.key === url.searchParams.get("company")) ? url.searchParams.get("company") : "wooof";
      const company = CASH_COMPANIES.find((c) => c.key === companyKey);
      const days = Math.min(31, Math.max(1, Math.round(number(url.searchParams.get("days")) || 7)));
      const today = kstToday();
      // 클로브: 계좌 잔액(지금) + 어제 입출금 요약. 실패해도 일정 표는 보여 준다.
      let accounts = [];
      let fund = null;
      let clobeError = "";
      let clobeExtra = [];
      let clobeReviewList = { pending: [], decided: [] };
      try {
        const companyId = await clobeCompanyIdFor(db, company);
        if (companyId) {
          const [acc, rep, extra] = await Promise.all([
            clobeCall(db, "get_bank_accounts", { companyId }),
            clobeCall(db, "get_daily_fund_report", { companyId }).catch(() => null),
            // 판매처(쿠팡·스마트스토어·29CM·PG)별 정산 예정 + 카드 결제 + 고른 클로브 일정
            clobePlan(db, company, today, payments.addDays(today, days))
          ]);
          clobeExtra = extra.lines;
          clobeReviewList = extra.review;
          // 계좌별 보기 설정(즐겨찾기·숨김·별칭) — 클로브처럼 자주 쓰는 계좌만 앞에, 안 쓰는 계좌는 접어 둔다.
          const prefs = new Map((await erp.list("accountPrefs")).map((x) => [x.id, x]));
          accounts = (acc.accounts || [])
            .filter((a) => (a.currencyCode || "KRW") === "KRW")
            .map((a) => {
              const pref = prefs.get(`${companyKey}:${a.bankAccountId}`) || {};
              return { id: a.bankAccountId, name: pref.alias || a.aliasName || a.accountName || a.displayAccountNumber, bank: a.bankName || "",
                number: a.displayAccountNumber, balance: Number(a.krwBalance || 0), favorite: !!pref.favorite, hidden: !!pref.hidden, clobeName: a.aliasName || a.accountName || "" };
            })
            .sort((x, y) => Number(y.favorite) - Number(x.favorite) || Number(x.hidden) - Number(y.hidden) || y.balance - x.balance);
          fund = rep && rep.baseDate ? {
            baseDate: rep.baseDate, transactionDate: rep.transactionDate, cashIn: rep.cashIn, cashOut: rep.cashOut,
            cashBalance: rep.cashBalance, summaryText: rep.summaryText, templateType: rep.templateType,
            cashInLabels: rep.cashInLabels || [], cashOutLabels: rep.cashOutLabels || []
          } : null;
        } else {
          clobeError = "클로브에 이 회사가 연결돼 있지 않습니다.";
        }
      } catch (error) {
        clobeError = error.message || "클로브 잔액을 불러오지 못했습니다.";
      }
      const opening = accounts.length ? accounts.reduce((s, a) => s + a.balance, 0) : null;
      const report = cashReport.buildCashReport({
        today, days, company: companyKey, openingBalance: opening, extra: clobeExtra,
        schedules: [...await erp.list("cashSchedules"),
          ...loansLib.loanScheduleLines((await erp.list("loans")).filter((l) => l.company === companyKey), await erp.list("loanPayments"), today, payments.addDays(today, days)),
          // 회생채권 연말 변제는 우프컴퍼니가 낸다.
          ...(companyKey === "wooof" ? rehab.rehabScheduleLines(await erp.get("rehabPlan", "current"), await erp.list("rehabPayments"), today, payments.addDays(today, days)) : [])],
        // 지급요청은 회사가 적혀 있으면 그 회사, 없으면 우프 통장에서 나간다.
        payments: (await erp.list("payments").catch(() => [])).filter((p) => (p.company || "wooof") === companyKey),
        // 선매입 입금요청은 우프 통장에서 나간다.
        requests: companyKey === "wooof" ? db.requests : [],
        receivables: companyKey === "wooof" ? sales.receivables(await erp.list("salesOrders").catch(() => []), today) : []
      });
      sendJson(res, 200, {
        company, report, accounts, fund, clobeError,
        // 보고 문구에는 즐겨찾는 계좌만(없으면 숨기지 않은 계좌). 현 잔액 합계는 모든 계좌.
        clobeReview: clobeReviewList,
        text: cashReport.reportText(report, { companyName: company.name, fund, pendingReview: clobeReviewList.pending.length, accounts: accounts.some((a) => a.favorite) ? accounts.filter((a) => a.favorite) : accounts.filter((a) => !a.hidden) })
      });
      return;
    }

    sendJson(res, 404, { error: "지원하지 않는 요청입니다." });
    return;
  }

  // --- v2 지급요청 ------------------------------------------------------------
  // 채널톡 한 줄 요청과 노션 결제요청 DB 를 대신한다. 레코드는 erp 저장소에
  // 한 건씩 저장한다(app_state 와 별도).
  if (pathname === "/api/payments" || pathname.startsWith("/api/payments/")) {
    if (!requirePermission(actor, res, "payments", "view")) return;
    const settings = { ...PAYMENT_SETTING_DEFAULTS, ...((await erp.get("settings", "payments")) || {}) };
    const findAccount = (num) => (db.transferAccounts || []).find((a) => a.accountNumber === normalizeAccountNumber(num));
    const shape = (body, base = {}) => {
      const out = { ...base };
      for (const key of ["title", "payeeName", "partnerCode", "holder", "category", "businessUnit",
        "withdrawAccount", "invoice", "orderNo", "memo", "withdrawMemo", "depositMemo"]) {
        if (key in body) out[key] = String(body[key] ?? "").trim().slice(0, key === "memo" ? 2000 : 200);
      }
      if ("bankName" in body) out.bankName = payments.normalizeBankName(body.bankName);
      if ("accountNumber" in body) out.accountNumber = normalizeAccountNumber(body.accountNumber);
      if ("amount" in body) out.amount = Math.max(0, Math.round(number(String(body.amount).replace(/,/g, ""))));
      for (const key of ["dueDate", "plannedDate"]) {
        if (key in body) out[key] = dateOnly(body[key]) || "";
      }
      if (out.businessUnit && !BUSINESS_UNITS[out.businessUnit]) out.businessUnit = "";
      return out;
    };
    const who = { id: actor.id, name: actor.name || actor.email || "" };
    const log = (rec, action, from, to, note = "") => {
      rec.history = [...(rec.history || []), { at: now(), by: who.name, action, from, to, note }].slice(-50);
    };

    if (pathname === "/api/payments" && method === "GET") {
      const list = await erp.list("payments");
      sendJson(res, 200, {
        payments: list,
        settings,
        statuses: payments.PAYMENT_STATUSES,
        categories: payments.PAYMENT_CATEGORIES,
        upcoming: payments.upcomingPayments(list, kstToday(), 7)
      });
      return;
    }

    // 채널톡 한 줄을 칸으로 나눠 미리 보여 준다. 저장은 하지 않는다.
    if (pathname === "/api/payments/parse" && method === "POST") {
      const body = await readBody(req);
      const parsed = payments.parseQuickPaymentText(body.text);
      const account = parsed.accountNumber ? findAccount(parsed.accountNumber) : null;
      if (account) {
        parsed.bankName = parsed.bankName || account.bankName;
        parsed.holder = parsed.holder || account.holder;
        parsed.payeeName = account.alias || account.holder;
      }
      sendJson(res, 200, { parsed, matchedAccount: account || null });
      return;
    }

    if (pathname === "/api/payments/settings" && method === "PUT") {
      if (!requirePermission(actor, res, "payments", "approve", "설정은 허가 권한이 있어야 바꿀 수 있습니다.")) return;
      const body = await readBody(req);
      const next = { ...settings, id: "payments" };
      if ("approvalThreshold" in body) next.approvalThreshold = Math.max(0, Math.round(number(body.approvalThreshold)));
      if (Array.isArray(body.withdrawAccounts)) {
        next.withdrawAccounts = body.withdrawAccounts.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 50);
      }
      await erp.put("settings", next);
      sendJson(res, 200, { settings: next });
      return;
    }

    if (pathname === "/api/payments/transfer-xlsx" && method === "POST") {
      if (!requirePermission(actor, res, "payments", "pay")) return;
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const all = await erp.list("payments");
      const picked = ids.map((pid) => all.find((p) => p.id === pid)).filter(Boolean);
      if (!picked.length) { sendJson(res, 400, { error: "선택한 지급요청이 없습니다." }); return; }
      const bad = picked.filter((p) => !p.bankName || !p.accountNumber || !p.amount);
      if (bad.length) {
        sendJson(res, 400, { error: `은행·계좌·금액이 빠진 요청이 있습니다: ${bad.slice(0, 3).map((p) => p.code || p.title).join(", ")}` });
        return;
      }
      const rows = picked.map((p) => ({
        bank: p.bankName,
        account: p.accountNumber,
        amount: p.amount,
        // 출금통장표시: 건별 값 → 받는 곳 이름 → 내용 앞부분
        withdrawMemo: p.withdrawMemo || p.payeeName || p.holder || String(p.title || "").slice(0, 10),
        depositMemo: p.depositMemo || ""
      }));
      try {
        const file = await buildHanaTransferXlsx(rows);
        const stamp = now().slice(0, 10).replace(/-/g, "");
        sendBuffer(res, 200, file, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          { "content-disposition": contentDisposition(`하나은행_이체등록_지급요청_${stamp}.xlsx`) });
      } catch (error) {
        console.error("[payments] transfer-xlsx failed:", error.message);
        sendJson(res, 500, { error: "이체 양식을 만들지 못했습니다." });
      }
      return;
    }

    const fileGet = pathname.match(/^\/api\/payments\/files\/([^/]+)$/);
    if (fileGet && method === "GET") {
      const file = await erp.getFile(fileGet[1]);
      if (!file) { sendJson(res, 404, { error: "파일을 찾을 수 없습니다." }); return; }
      sendBuffer(res, 200, file.buffer, file.type || "application/octet-stream",
        { "content-disposition": contentDisposition(file.name || "file") });
      return;
    }

    if (pathname === "/api/payments" && method === "POST") {
      if (!requirePermission(actor, res, "payments", "create")) return;
      const body = await readBody(req);
      const rec = shape(body, { id: id("pay"), status: "requested", files: [], requestedBy: who, createdAt: now() });
      if (!rec.title) { sendJson(res, 400, { error: "내용을 입력하세요." }); return; }
      if (!rec.amount) { sendJson(res, 400, { error: "금액을 입력하세요." }); return; }
      // 같은 계좌·같은 금액 요청이 최근 14일 안에 있으면 한 번 더 묻는다(중복 지급 방지).
      if (!body.allowDuplicate && rec.accountNumber) {
        const since = new Date(Date.now() - 14 * 86400000).toISOString();
        const dup = (await erp.list("payments")).find((p) => p.status !== "cancelled" && p.amount === rec.amount
          && normalizeAccountNumber(p.accountNumber) === normalizeAccountNumber(rec.accountNumber) && String(p.createdAt) >= since);
        if (dup) {
          sendJson(res, 409, { duplicate: { id: dup.id, code: dup.code, title: dup.title, status: dup.status, createdAt: dup.createdAt },
            error: `최근 14일 안에 같은 계좌·같은 금액 요청이 있습니다: ${dup.code || ""} ${dup.title} (${payments.PAYMENT_STATUSES[dup.status] || dup.status})` });
          return;
        }
      }
      const account = rec.accountNumber ? findAccount(rec.accountNumber) : null;
      if (account) {
        rec.bankName ||= account.bankName;
        rec.holder ||= account.holder;
        rec.payeeName ||= account.alias || account.holder;
      }
      rec.code = nextPaymentCode(await erp.list("payments"), rec.createdAt);
      rec.updatedAt = now();
      log(rec, "create", "", "requested");
      await erp.put("payments", rec);
      sendJson(res, 201, { payment: rec });
      pushNotice("payment_new", { ...rec, by: who.name }, { type: "payment", id: rec.id }, { teamSend: body.teamSend === true });
      return;
    }

    // 발주서에서 지급요청 만들기. 금액 = 발주서 금액 − 이미 만든 지급요청(차액분이면 body.amount).
    if (pathname === "/api/payments/from-po" && method === "POST") {
      if (!requirePermission(actor, res, "payments", "create")) return;
      const body = await readBody(req);
      const po = db.purchaseOrders.find((x) => x.id === String(body.poId || ""));
      if (!po) { sendJson(res, 404, { error: "발주서를 찾을 수 없습니다." }); return; }
      const partner = db.partners.find((x) => x.id === po.partnerId);
      const all = await erp.list("payments");
      const sum = poPaySummary(po, all);
      const amount = body.extra ? Math.round(number(body.amount)) : sum.diff;
      if (!(amount > 0)) { sendJson(res, 400, { error: "이미 발주서 금액만큼 지급요청이 있습니다." }); return; }
      const lines = po.lineItems || [];
      const isMaterial = lines.some((l) => { const m = db.materials.find((x) => x.id === l.materialId); return m && (m.itemKind || "material") === "material"; });
      const rec = {
        id: id("pay"), status: "requested", files: [], requestedBy: who, createdAt: now(),
        title: `${partner?.name || ""} ${po.docNo} — ${lines[0]?.itemName || ""}${lines.length > 1 ? ` 외 ${lines.length - 1}건` : ""}${body.extra ? " (차액)" : ""}`.trim(),
        amount, payeeName: partner?.name || "", partnerCode: partner?.code || "", category: isMaterial ? "생산" : "매입",
        bankName: payments.normalizeBankName(partner?.bankName || ""), accountNumber: normalizeAccountNumber(partner?.bankAccount || ""), holder: partner?.depositorName || "",
        dueDate: dateOnly(body.dueDate) || poPaymentDueDate(partner, po),
        memo: lines.map((l) => `${l.itemName} ${l.quantity}${l.unit || ""} × ${money(l.unitPrice)}(VAT별도)`).join("\n").slice(0, 2000),
        poId: po.id, poDocNo: po.docNo, sourcePartnerId: po.partnerId || ""
      };
      rec.code = nextPaymentCode(all, rec.createdAt);
      rec.updatedAt = now();
      log(rec, "create", "", "requested", `발주서 ${po.docNo}에서 만듦`);
      await erp.put("payments", rec);
      sendJson(res, 201, { payment: rec, purchaseOrder: { ...po, pay: poPaySummary(po, [...all, rec]) } });
      pushNotice("payment_new", { ...rec, by: who.name }, { type: "payment", id: rec.id }, { teamSend: body.teamSend === true });
      return;
    }

    const actionMatch = pathname.match(/^\/api\/payments\/([^/]+)\/action$/);
    if (actionMatch && method === "POST") {
      const body = await readBody(req);
      const rec = await erp.get("payments", actionMatch[1]);
      if (!rec) { sendJson(res, 404, { error: "지급요청을 찾을 수 없습니다." }); return; }
      const def = payments.PAYMENT_ACTIONS[body.action];
      if (!def) { sendJson(res, 400, { error: "알 수 없는 처리입니다." }); return; }
      if (!requirePermission(actor, res, "payments", def.permission)) return;
      if (!def.from.includes(rec.status)) {
        sendJson(res, 400, { error: `지금 상태(${payments.PAYMENT_STATUSES[rec.status]})에서는 할 수 없습니다.` });
        return;
      }
      if (rec.status === "paid" && !(await guardOpenMonth(res, closing.ym(rec.paidAt || rec.updatedAt || rec.createdAt)))) return;
      if (body.action === "pay" && !(await guardOpenMonth(res, closing.ym(dateOnly(body.paidAt) || kstToday())))) return;
      const from = rec.status;
      let to = def.to;
      if (body.action === "confirm") {
        to = payments.statusAfterConfirm(rec.amount, settings.approvalThreshold);
        rec.confirmedBy = who;
        rec.confirmedAt = now();
      }
      if (body.action === "approve") { rec.approvedBy = who; rec.approvedAt = now(); }
      if (body.action === "pay") {
        rec.paidAt = dateOnly(body.paidAt) || kstToday();
        rec.paidBy = who;
        if (body.withdrawAccount) rec.withdrawAccount = String(body.withdrawAccount).trim();
      }
      if (body.action === "reopen") { delete rec.paidAt; delete rec.paidBy; }
      // 생산비에서 만든 지급요청: 지급완료 → 생산비 지급 기록, 되돌리면 그 기록 취소.
      if (rec.sourceType === "production" && rec.sourcePartnerId) {
        const pid = `pp:pay:${rec.id}`;
        if (to === "paid") {
          await erp.put("prodPayments", { id: pid, partnerId: rec.sourcePartnerId, partnerName: rec.payeeName, date: rec.paidAt,
            amount: rec.amount, memo: `지급요청 ${rec.code}`, source: "지급요청", createdAt: now() });
        } else if (from === "paid") {
          const prev = await erp.get("prodPayments", pid);
          if (prev) await erp.put("prodPayments", { ...prev, voided: true, voidedAt: now(), voidedBy: who.name });
        }
      }
      rec.status = to;
      rec.updatedAt = now();
      log(rec, body.action, from, to, String(body.note || "").slice(0, 300));
      await erp.put("payments", rec);
      sendJson(res, 200, { payment: rec });
      const kind = to === "awaiting_approval" ? "payment_approval" : to === "paid" ? "payment_paid" : to === "confirmed" ? "payment_confirm" : "";
      if (kind) pushNotice(kind, { ...rec, by: who.name }, { type: "payment", id: rec.id });
      return;
    }

    const fileAdd = pathname.match(/^\/api\/payments\/([^/]+)\/files$/);
    if (fileAdd && method === "POST") {
      if (!requirePermission(actor, res, "payments", "create")) return;
      const body = await readBody(req);
      const rec = await erp.get("payments", fileAdd[1]);
      if (!rec) { sendJson(res, 404, { error: "지급요청을 찾을 수 없습니다." }); return; }
      const buffer = Buffer.from(String(body.fileBase64 || "").split(",").pop() || "", "base64");
      if (!buffer.length) { sendJson(res, 400, { error: "파일이 비어 있습니다." }); return; }
      if (buffer.length > 10 * 1024 * 1024) { sendJson(res, 400, { error: "파일은 10MB 까지 올릴 수 있습니다." }); return; }
      const fileId = id("file");
      const name = String(body.fileName || "첨부").slice(0, 200);
      await erp.putFile({ id: fileId, ownerCollection: "payments", ownerId: rec.id, name, type: String(body.type || ""), buffer });
      rec.files = [...(rec.files || []), { id: fileId, name, size: buffer.length, type: String(body.type || ""), at: now(), by: who.name }];
      rec.updatedAt = now();
      await erp.put("payments", rec);
      sendJson(res, 200, { payment: rec });
      return;
    }

    const fileDel = pathname.match(/^\/api\/payments\/([^/]+)\/files\/([^/]+)$/);
    if (fileDel && method === "DELETE") {
      if (!requirePermission(actor, res, "payments", "edit")) return;
      const rec = await erp.get("payments", fileDel[1]);
      if (!rec) { sendJson(res, 404, { error: "지급요청을 찾을 수 없습니다." }); return; }
      if (!(rec.files || []).some((f) => f.id === fileDel[2])) { sendJson(res, 404, { error: "파일을 찾을 수 없습니다." }); return; }
      rec.files = (rec.files || []).filter((f) => f.id !== fileDel[2]);
      await erp.removeFile(fileDel[2]);
      rec.updatedAt = now();
      await erp.put("payments", rec);
      sendJson(res, 200, { payment: rec });
      return;
    }

    const one = pathname.match(/^\/api\/payments\/([^/]+)$/);
    if (one && method === "PUT") {
      if (!requirePermission(actor, res, "payments", "edit")) return;
      const body = await readBody(req);
      const rec = await erp.get("payments", one[1]);
      if (!rec) { sendJson(res, 404, { error: "지급요청을 찾을 수 없습니다." }); return; }
      // 처리완료된 건의 금액·계좌는 처리 권한자만 고친다(지급 기록이 흔들리지 않게).
      if (rec.status === "paid" && ("amount" in body || "accountNumber" in body || "bankName" in body)
        && !can(actor, "payments", "pay")) {
        sendJson(res, 403, { error: "처리완료된 요청의 금액·계좌는 처리 권한자만 고칠 수 있습니다." });
        return;
      }
      if (rec.status === "paid" && !(await guardOpenMonth(res, closing.ym(rec.paidAt || rec.updatedAt || rec.createdAt)))) return;
      const next = shape(body, rec);
      next.updatedAt = now();
      if (rec.amount !== next.amount || rec.accountNumber !== next.accountNumber || rec.bankName !== next.bankName || rec.holder !== next.holder) {
        // 확인·허가 뒤 금액이나 계좌가 바뀌면 확인을 다시 받는다(확인한 내용과 실제 지급이 어긋나지 않게).
        if (["confirmed", "awaiting_approval"].includes(rec.status)) {
          next.status = "requested";
          delete next.confirmedBy; delete next.confirmedAt; delete next.approvedBy; delete next.approvedAt;
        }
        log(next, "edit", rec.status, next.status,
          `금액 ${rec.amount}→${next.amount}, 계좌 ${rec.accountNumber || "-"}→${next.accountNumber || "-"}${next.status !== rec.status ? " · 다시 확인 필요" : ""}`);
      }
      await erp.put("payments", next);
      sendJson(res, 200, { payment: next });
      return;
    }

    if (one && method === "DELETE") {
      if (!requirePermission(actor, res, "payments", "delete")) return;
      const rec = await erp.get("payments", one[1]);
      if (!rec) { sendJson(res, 404, { error: "지급요청을 찾을 수 없습니다." }); return; }
      if (rec.status === "paid" && !(await guardOpenMonth(res, closing.ym(rec.paidAt || rec.updatedAt || rec.createdAt)))) return;
      for (const f of rec.files || []) await erp.removeFile(f.id);
      await erp.remove("payments", rec.id);
      addAudit(db, actor, "delete", "payment", rec.id,
        `지급요청 ${rec.code} 삭제 (${rec.title}, ${number(rec.amount).toLocaleString()}원)`, rec, null);
      await writeDb(db);
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: "지원하지 않는 요청입니다." });
    return;
  }

  // --- 자주 쓰는 입금계좌 (거래관리 > 계좌관리) -------------------------------
  if (pathname === "/api/transfer-accounts" && method === "GET") {
    sendJson(res, 200, { transferAccounts: db.transferAccounts || [] });
    return;
  }

  // 하나은행에서 내려받은 목록으로 통째로 바꾼다. 계좌가 바뀌면 은행에서 목록을
  // 다시 받아 올리는 흐름이라, 부분 병합보다 교체가 맞다. 같은 계좌번호는 id 를
  // 이어받아 브랜드 연결이 끊기지 않게 한다.
  if (pathname === "/api/transfer-accounts/import" && method === "POST") {
    if (!requirePermission(actor, res, "procurement", "edit")) return;
    const body = await readBody(req);
    if (!body.fileBase64) { sendJson(res, 400, { error: "업로드할 파일이 없습니다." }); return; }
    let parsed;
    try {
      parsed = await parseHanaAccountsUpload(String(body.fileBase64).split(",").pop(), body.fileName);
    } catch (error) {
      console.error("[transfer-accounts] import failed:", error.message);
      sendJson(res, 400, { error: "계좌 목록 파일을 읽지 못했습니다. 하나은행 '자주쓰는입금계좌' 엑셀인지 확인하세요." });
      return;
    }
    if (!parsed.length) { sendJson(res, 400, { error: "계좌를 한 건도 찾지 못했습니다." }); return; }
    const before = db.transferAccounts || [];
    const byNumber = new Map(before.map((a) => [a.accountNumber, a]));
    const seen = new Set();
    const next = [];
    for (const row of parsed) {
      const accountNumber = normalizeAccountNumber(row.accountNumber);
      if (!accountNumber || seen.has(accountNumber)) continue;
      seen.add(accountNumber);
      const prior = byNumber.get(accountNumber);
      next.push({
        ...(prior?.code ? { code: prior.code } : {}),
        ...(prior?.partnerId ? { partnerId: prior.partnerId } : {}),
        id: prior?.id || id("acct"),
        bankName: String(row.bankName || "").trim(),
        accountNumber,
        alias: String(row.alias || "").trim(),
        holder: String(row.holder || "").trim(),
        registeredAt: String(row.registeredAt || "").trim(),
        createdAt: prior?.createdAt || now(),
        updatedAt: now()
      });
    }
    // 거래처에서 온 계좌는 하나은행 목록에 없어도 지우지 않는다.
    for (const a of before) if (a.source === "partner" && !seen.has(a.accountNumber)) { next.push(a); seen.add(a.accountNumber); }
    const added = next.filter((a) => !byNumber.has(a.accountNumber)).length;
    const removed = before.filter((a) => !seen.has(a.accountNumber)).length;
    db.transferAccounts = next;
    // 연결된 브랜드도 새 목록 값에 맞춘다. 목록에서 빠진 계좌는 연결만 푼다
    // (브랜드에 적힌 은행·계좌번호는 그대로 남는다).
    for (const brand of db.brands) {
      if (!brand.transferAccountId) continue;
      if (next.some((a) => a.id === brand.transferAccountId)) applyTransferAccount(db, brand);
      else brand.transferAccountId = "";
    }
    addAudit(db, actor, "update", "transferAccount", "import",
      `입금계좌 목록 업로드 (${next.length}건, 추가 ${added} · 빠짐 ${removed})`, { count: before.length }, { count: next.length });
    await writeDb(db);
    sendJson(res, 200, { transferAccounts: next, added, removed, total: next.length });
    return;
  }

  if (pathname === "/api/transfer-accounts" && method === "POST") {
    if (!requirePermission(actor, res, "procurement", "create")) return;
    const body = await readBody(req);
    const accountNumber = normalizeAccountNumber(body.accountNumber);
    const bankName = String(body.bankName || "").trim();
    if (!bankName || !accountNumber) { sendJson(res, 400, { error: "은행과 계좌번호는 필수입니다." }); return; }
    if ((db.transferAccounts || []).some((a) => a.accountNumber === accountNumber)) {
      sendJson(res, 409, { error: "이미 등록된 계좌번호입니다." });
      return;
    }
    const account = {
      id: id("acct"),
      bankName,
      accountNumber,
      alias: String(body.alias || "").trim(),
      holder: String(body.holder || "").trim(),
      registeredAt: String(body.registeredAt || "").trim() || now().slice(0, 10),
      createdAt: now(),
      updatedAt: now()
    };
    if (!Array.isArray(db.transferAccounts)) db.transferAccounts = [];
    db.transferAccounts.push(account);
    addAudit(db, actor, "create", "transferAccount", account.id, `${account.alias || account.bankName} 입금계좌 등록`, null, account);
    await writeDb(db);
    sendJson(res, 201, { transferAccount: account });
    return;
  }

  const transferAccountMatch = pathname.match(/^\/api\/transfer-accounts\/([^/]+)$/);
  if (transferAccountMatch && method === "PUT") {
    if (!requirePermission(actor, res, "procurement", "edit")) return;
    const body = await readBody(req);
    const account = (db.transferAccounts || []).find((a) => a.id === transferAccountMatch[1]);
    if (!account) { sendJson(res, 404, { error: "계좌를 찾을 수 없습니다." }); return; }
    const before = { ...account };
    if ("accountNumber" in body) {
      const accountNumber = normalizeAccountNumber(body.accountNumber);
      if (!accountNumber) { sendJson(res, 400, { error: "계좌번호는 필수입니다." }); return; }
      if ((db.transferAccounts || []).some((a) => a.id !== account.id && a.accountNumber === accountNumber)) {
        sendJson(res, 409, { error: "이미 등록된 계좌번호입니다." });
        return;
      }
      account.accountNumber = accountNumber;
    }
    for (const key of ["bankName", "alias", "holder", "registeredAt"]) {
      if (key in body) account[key] = String(body[key] || "").trim();
    }
    // 양방향 연결: 계좌 쪽에서 브랜드를 고르면 그 브랜드의 transferAccountId 를 바꾼다(연결은 한 칸에만 둔다).
    if (Array.isArray(body.brandIds)) {
      const want = new Set(body.brandIds.map(String));
      for (const brand of db.brands) {
        if (want.has(brand.id) && brand.transferAccountId !== account.id) {
          const prev = { transferAccountId: brand.transferAccountId || "" };
          brand.transferAccountId = account.id;
          addAudit(db, actor, "update", "brand", brand.id, `${brand.name} 입금계좌를 ${account.alias || account.accountNumber}(으)로 연결 (계좌 목록에서)`, prev, { transferAccountId: account.id });
        } else if (!want.has(brand.id) && brand.transferAccountId === account.id) {
          brand.transferAccountId = "";
          addAudit(db, actor, "update", "brand", brand.id, `${brand.name} 입금계좌 연결 해제 (계좌 목록에서)`, { transferAccountId: account.id }, { transferAccountId: "" });
        }
      }
    }
    // 거래처(사업자) 연결 — 같은 회사 코드로 묶는다.
    if ("partnerId" in body) {
      const partner = db.partners.find((x) => x.id === body.partnerId);
      account.partnerId = partner?.id || "";
    }
    account.updatedAt = now();
    if (account.partnerId) {
      const partner = db.partners.find((x) => x.id === account.partnerId);
      if (partner) { partner.bankName = account.bankName; partner.bankAccount = account.accountNumber; if (account.holder) partner.depositorName = account.holder; partner.updatedAt = now(); }
    }
    // 이 계좌를 쓰는 브랜드의 이체 정보도 같이 맞춘다.
    for (const brand of db.brands) {
      if (brand.transferAccountId !== account.id) continue;
      brand.bankName = account.bankName;
      brand.bankAccount = account.accountNumber;
      if (account.holder) brand.depositorName = account.holder;
      brand.updatedAt = now();
    }
    addAudit(db, actor, "update", "transferAccount", account.id, `${account.alias || account.bankName} 입금계좌 수정`, before, account);
    await writeDb(db);
    sendJson(res, 200, { transferAccount: account });
    return;
  }

  if (transferAccountMatch && method === "DELETE") {
    if (!requirePermission(actor, res, "procurement", "delete")) return;
    const list = db.transferAccounts || [];
    const index = list.findIndex((a) => a.id === transferAccountMatch[1]);
    if (index === -1) { sendJson(res, 404, { error: "계좌를 찾을 수 없습니다." }); return; }
    const [removed] = list.splice(index, 1);
    for (const brand of db.brands) {
      if (brand.transferAccountId === removed.id) brand.transferAccountId = "";
    }
    addAudit(db, actor, "delete", "transferAccount", removed.id, `${removed.alias || removed.bankName} 입금계좌 삭제`, removed, null);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  // 선택한 입금요청을 하나은행 이체등록 양식으로 내려받는다.
  // 택배 발주양식(예: 펫페이스 발주서): 고른 입금요청의 주문을 카페24에서 다시 읽어
  // 받는 분·관리용 상품명·수량을 브랜드 양식대로 엑셀로 만든다.
  if (pathname === "/api/requests/ship-form" && method === "POST") {
    if (!requirePermission(actor, res, "requests", "view")) return;
    const body = await readBody(req);
    const ids = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
    const picked = db.requests.filter((r) => ids.has(r.id) && r.status !== "deleted");
    const brandIds = [...new Set(picked.map((r) => r.brandId))];
    const brands = brandIds.map((bid) => db.brands.find((b) => b.id === bid)).filter(Boolean);
    const withForm = brands.filter((b) => shipForm.shipFormOf(b)?.enabled);
    if (!picked.length || !withForm.length) { sendJson(res, 400, { error: "택배 발주양식을 쓰는 브랜드(예: 펫페이스)의 입금요청을 고르세요." }); return; }
    if (withForm.length > 1 || brands.length > 1) { sendJson(res, 400, { error: `한 번에 한 브랜드만 내려받을 수 있습니다. 지금 고른 브랜드: ${brands.map((b) => b.name).join(", ")}` }); return; }
    const brand = withForm[0];
    const form = shipForm.shipFormOf(brand);
    try {
      const orderIds = [...new Set(picked.map((r) => String(r.orderNo || "").trim()).filter(Boolean))];
      const orders = await withCafe24Token(db, (token) => cafe24.fetchOrdersByIds(token, orderIds, { shopNos: cafe24ShopNos(db) }));
      const { rows, missing } = shipForm.buildShipFormRows(orders, { supplierId: brand.cafe24Supplier, form });
      if (!rows.length) { sendJson(res, 400, { error: "카페24에서 이 브랜드 품목을 찾지 못했습니다(취소됐거나 주문번호가 다를 수 있습니다)." }); return; }
      const file = await buildRowsXlsx("변환결과시트", shipForm.SHIP_FORM_HEADERS, rows);
      const stamp = now();
      for (const r of picked) r.shipFormAt = stamp;
      addAudit(db, actor, "export", "request", "ship-form", `${brand.name} 택배 발주양식 ${orderIds.length}건(${rows.length}행) 다운로드${missing.length ? ` · 관리용 상품명 없음 ${missing.length}` : ""}`, null, { ids: picked.map((r) => r.id) });
      await writeDb(db);
      sendBuffer(res, 200, file, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        { "content-disposition": contentDisposition(shipForm.shipFormFileName(form)) });
    } catch (error) {
      sendJson(res, 502, { error: error.message });
    }
    return;
  }

  if (pathname === "/api/requests/transfer-xlsx" && method === "POST") {
    if (!requirePermission(actor, res, "requests", "pay", "입금완료 처리 권한이 있어야 이체 양식을 받을 수 있습니다.")) return;
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    const picked = ids
      .map((rid) => db.requests.find((item) => item.id === rid && item.status !== "deleted"))
      .filter(Boolean);
    if (!picked.length) { sendJson(res, 400, { error: "선택한 입금요청이 없습니다." }); return; }
    const rows = picked.map((request) => transferRowForRequest(db, request));
    const missing = rows.filter((row) => !row.bank || !row.account);
    if (missing.length) {
      const names = [...new Set(missing.map((row) => row.brandName || "(브랜드 없음)"))];
      sendJson(res, 400, {
        error: `입금계좌가 없는 브랜드가 있습니다: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` 외 ${names.length - 5}곳` : ""}. 브랜드 설정에서 계좌를 지정하세요.`,
        missing: missing.map((row) => row.requestId)
      });
      return;
    }
    const zero = rows.filter((row) => !row.amount);
    if (zero.length) {
      sendJson(res, 400, { error: `입금액이 0원인 요청이 ${zero.length}건 있습니다: ${zero.slice(0, 3).map((r) => r.orderNo || r.brandName).join(", ")}` });
      return;
    }
    try {
      const file = await buildHanaTransferXlsx(rows);
      addAudit(db, actor, "export", "request", "transfer-xlsx",
        `하나은행 이체양식 ${rows.length}건 다운로드 (합계 ${rows.reduce((s, r) => s + r.amount, 0).toLocaleString()}원)`, null, { ids: rows.map((r) => r.requestId) });
      await writeDb(db);
      const stamp = now().slice(0, 10).replace(/-/g, "");
      sendBuffer(res, 200, file, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        { "content-disposition": contentDisposition(`하나은행_이체등록_${stamp}.xlsx`) });
    } catch (error) {
      console.error("[transfer-xlsx] build failed:", error.message);
      sendJson(res, 500, { error: "이체 양식을 만들지 못했습니다." });
    }
    return;
  }

  if (pathname === "/api/delivery-places" && method === "GET") {
    const rows = (db.deliveryPlaces || [])
      .slice()
      .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ko"));
    sendJson(res, 200, { deliveryPlaces: rows });
    return;
  }

  if (pathname === "/api/delivery-places" && method === "POST") {
    const body = await readBody(req);
    const name = String(body.name || "").trim();
    if (!name) {
      sendJson(res, 400, { error: "납품장소명은 필수입니다." });
      return;
    }
    const existing = (db.deliveryPlaces || []).find((item) => item.name === name);
    if (existing) {
      sendJson(res, 200, { deliveryPlace: existing });
      return;
    }
    const deliveryPlace = {
      id: id("delivery"),
      name,
      zipcode: String(body.zipcode || "").trim().slice(0, 10),
      address: String(body.address || "").trim(),
      contactName: String(body.contactName || "").trim(),
      contactPhone: String(body.contactPhone || "").trim(),
      note: String(body.note || "").trim(),
      stockLocation: stockLocationsOf(db).some((l) => l.key === body.stockLocation) ? body.stockLocation : "",
      createdAt: now(),
      updatedAt: now()
    };
    if (!Array.isArray(db.deliveryPlaces)) db.deliveryPlaces = [];
    db.deliveryPlaces.push(deliveryPlace);
    addAudit(db, actor, "create", "deliveryPlace", deliveryPlace.id, `${deliveryPlace.name} 납품장소 등록`, null, deliveryPlace);
    await writeDb(db);
    sendJson(res, 201, { deliveryPlace });
    return;
  }

  const deliveryPlaceMatch = pathname.match(/^\/api\/delivery-places\/([^/]+)$/);
  if (deliveryPlaceMatch && method === "PUT") {
    const body = await readBody(req);
    const list = Array.isArray(db.deliveryPlaces) ? db.deliveryPlaces : [];
    const deliveryPlace = list.find((item) => item.id === deliveryPlaceMatch[1]);
    if (!deliveryPlace) {
      sendJson(res, 404, { error: "납품장소를 찾을 수 없습니다." });
      return;
    }
    const before = { ...deliveryPlace };
    if ("name" in body) {
      const name = String(body.name || "").trim();
      if (!name) {
        sendJson(res, 400, { error: "납품장소명은 필수입니다." });
        return;
      }
      deliveryPlace.name = name;
    }
    for (const key of ["zipcode", "address", "contactName", "contactPhone", "note"]) {
      if (key in body) deliveryPlace[key] = String(body[key] || "").trim().slice(0, key === "zipcode" ? 10 : 2000);
    }
    if ("stockLocation" in body) deliveryPlace.stockLocation = stockLocationsOf(db).some((l) => l.key === body.stockLocation) ? body.stockLocation : "";
    deliveryPlace.updatedAt = now();
    addAudit(db, actor, "update", "deliveryPlace", deliveryPlace.id, `${deliveryPlace.name} 납품장소 수정`, before, deliveryPlace);
    await writeDb(db);
    sendJson(res, 200, { deliveryPlace });
    return;
  }

  if (deliveryPlaceMatch && method === "DELETE") {
    const list = Array.isArray(db.deliveryPlaces) ? db.deliveryPlaces : [];
    const index = list.findIndex((item) => item.id === deliveryPlaceMatch[1]);
    if (index === -1) {
      sendJson(res, 404, { error: "납품장소를 찾을 수 없습니다." });
      return;
    }
    // deliveryPlaces는 참조가 아니라 발주서 저장 시점의 스냅샷(값 복사)으로만
    // 쓰이므로, 목록에서 지워도 이미 만들어진 발주서 내용은 바뀌지 않는다 —
    // partners/issuer 삭제와 달리 사용 중 여부를 막을 이유가 없다.
    const [before] = list.splice(index, 1);
    addAudit(db, actor, "delete", "deliveryPlace", before.id, `${before.name} 납품장소 삭제`, before, null);
    await writeDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  const DELIVERY_PLACE_EXPORT_HEADERS = ["ID", "우프코드", "납품지명", "우편번호", "주소", "담당자명", "전화번호", "메모"];

  if (pathname === "/api/delivery-places/export" && method === "GET") {
    const blank = url.searchParams.get("mode") === "blank";
    const rows = blank ? [] : (db.deliveryPlaces || []).map((d) => [d.id, d.code || "", d.name, d.zipcode || "", d.address, d.contactName, d.contactPhone, d.note]);
    const buffer = await buildRowsXlsx("납품지", DELIVERY_PLACE_EXPORT_HEADERS, rows);
    sendBuffer(res, 200, buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      { "content-disposition": contentDisposition(blank ? "납품지_양식.xlsx" : "납품지.xlsx") });
    return;
  }

  if (pathname === "/api/delivery-places/import" && method === "POST") {
    const body = await readBody(req);
    let rows;
    try {
      rows = await parseUploadedXlsxRows(body);
    } catch (error) {
      sendJson(res, 400, { error: error.message || "Excel 파일을 읽지 못했습니다." });
      return;
    }
    if (!Array.isArray(db.deliveryPlaces)) db.deliveryPlaces = [];
    let created = 0;
    let updated = 0;
    const skipped = [];
    rows.forEach((row, index) => {
      const rowNo = index + 2;
      const rowId = String(row["ID"] || "").trim();
      const name = String(row["납품지명"] || "").trim();
      if (!name) {
        skipped.push({ row: rowNo, reason: "납품지명이 비어 있습니다." });
        return;
      }
      const fields = {
        name,
        address: String(row["주소"] || "").trim(),
        contactName: String(row["담당자명"] || "").trim(),
        contactPhone: String(row["전화번호"] || "").trim(),
        note: String(row["메모"] || "").trim(),
        // 예전 양식(우편번호 열 없음)으로 올리면 기존 우편번호를 지우지 않는다.
        ...("우편번호" in row ? { zipcode: String(row["우편번호"] ?? "").trim().slice(0, 10) } : {})
      };
      // /api/delivery-places POST와 같은 규칙: ID가 없으면 이름으로 기존
      // 항목을 먼저 찾는다 -- 그래야 발주서 화면의 "이 납품장소 저장"
      // 체크박스로 이미 만들어진 항목을 이 업로드가 중복 생성하지 않는다.
      const existing = rowId
        ? db.deliveryPlaces.find((item) => item.id === rowId)
        : db.deliveryPlaces.find((item) => item.name === name);
      if (rowId && !existing) {
        skipped.push({ row: rowNo, reason: `ID(${rowId})가 일치하는 납품지를 찾을 수 없습니다.` });
        return;
      }
      if (existing) {
        const before = { ...existing };
        Object.assign(existing, fields, { updatedAt: now() });
        addAudit(db, actor, "update", "deliveryPlace", existing.id, `${existing.name} 납품지 엑셀 일괄 수정`, before, existing);
        updated += 1;
      } else {
        const deliveryPlace = { id: id("delivery"), ...fields, createdAt: now(), updatedAt: now() };
        db.deliveryPlaces.push(deliveryPlace);
        addAudit(db, actor, "create", "deliveryPlace", deliveryPlace.id, `${deliveryPlace.name} 납품지 엑셀 일괄 등록`, null, deliveryPlace);
        created += 1;
      }
    });
    if (created || updated) await writeDb(db);
    sendJson(res, 200, { result: { created, updated, skipped } });
    return;
  }

  sendJson(res, 404, { error: "API를 찾을 수 없습니다." });
}

async function computeAssetVersion() {
  const targets = ["app.js", "styles.css"];
  const stats = await Promise.all(
    targets.map((name) => stat(path.join(PUBLIC_DIR, name)).catch(() => null))
  );
  const latest = stats.reduce((acc, s) => (s && s.mtimeMs > acc ? s.mtimeMs : acc), 0);
  return Math.floor(latest).toString(36);
}

async function serveStatic(req, res, pathname) {
  const staticPath = pathname === "/" || pathname.startsWith("/share/") ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, staticPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendText(res, 403, "Forbidden");
    return;
  }
  try {
    const ext = path.extname(filePath);
    const type =
      ext === ".html"
        ? "text/html; charset=utf-8"
        : ext === ".css"
          ? "text/css; charset=utf-8"
          : ext === ".js"
            ? "text/javascript; charset=utf-8"
            : "application/octet-stream";
    let content;
    let cacheControl;
    if (ext === ".html") {
      const raw = await readFile(filePath, "utf8");
      const version = await computeAssetVersion();
      content = raw
        .replaceAll("/styles.css", `/styles.css?v=${version}`)
        .replaceAll("/app.js", `/app.js?v=${version}`);
      cacheControl = "no-cache";
    } else {
      content = await readFile(filePath);
      cacheControl = "public, max-age=31536000, immutable";
    }
    endMaybeGzip(res, 200, { "content-type": type, "cache-control": cacheControl }, content);
  } catch {
    res.writeHead(302, { location: "/" });
    res.end();
  }
}

// 경영 KPI 계산기(kpi/kpi.html)를 로그인·권한 확인 뒤 보여 준다. 저장된 값을 페이지에 심어
// 보내고(window.KPI_SERVER), 페이지는 고칠 때마다 /api/kpi/state 로 저장한다.
async function serveKpi(req, res, url) {
  const actor = await getActor(req);
  if (!actor) { res.writeHead(302, { location: "/" }); res.end(); return; }
  if (!can(actor, "kpi", "view")) { res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }); res.end("KPI·손익 권한이 없습니다."); return; }
  if (url.pathname === "/kpi") { res.writeHead(302, { location: "/kpi/" }); res.end(); return; }
  if (url.pathname === "/kpi/kpi-autofill.js") {
    const js = await readFile(path.join(__dirname, "kpi", "kpi-autofill.js")).catch(() => Buffer.from("/* no autofill */"));
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(js);
    return;
  }
  if (url.pathname !== "/kpi/") { res.writeHead(404); res.end(); return; }
  const rec = await erp.get("settings", "kpiState");
  const boot = JSON.stringify({ state: rec?.state || null, rev: rec?.rev || 0, canEdit: can(actor, "kpi", "edit") }).replace(/</g, "\\u003c");
  const html = (await readFile(path.join(__dirname, "kpi", "kpi.html"), "utf8")).replace(/<head>/i, `<head>\n<script>window.KPI_SERVER=${boot};</script>`);
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "SAMEORIGIN" });
  res.end(html);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      await routeApi(req, res, url);
    } else if (url.pathname === "/kpi" || url.pathname.startsWith("/kpi/")) {
      await serveKpi(req, res, url);
    } else {
      await serveStatic(req, res, url.pathname);
    }
  } catch (error) {
    // 동시 저장 충돌은 서버 오류가 아니라 다시 시도하면 되는 상황이다.
    if (error.status === 409) {
      sendJson(res, 409, { error: error.message });
      return;
    }
    // 입력 검사에서 던진 오류(400대)는 그 문구 그대로 돌려준다.
    if (error.status >= 400 && error.status < 500) {
      // 검사에서 막힌 요청이 캐시의 db 를 건드렸을 수 있으니 다음 요청은 저장본을 다시 읽게 한다.
      cachedDb = null;
      sendJson(res, error.status, { error: error.message });
      return;
    }
    console.error(error);
    sendJson(res, 500, { error: "서버 오류가 발생했습니다.", detail: error.message });
  }
});

// Only bootstrap the DB and bind the port when run directly (node server.js).
// Importing this module (e.g. scripts/npb_calc_verify.mjs) must have no side
// effects — pure functions are re-used without starting the server.
const isMainModule = Boolean(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
// 테일릿(대리점) 판매처 가격 1회 세팅(2026-12-10 사용자 확인):
// 픽키 공급률 48%(45g 3,264원·180g 12,912원), 박스 45g 100개 285,600원·180g 32개 395,868원,
// 도톤 고정가 9,460원. 이미 화면에서 정한 규칙·같은 id 예외는 덮지 않는다.
async function seedTailitPricing() {
  const flagId = "pricingSeedTailit20261210";
  if (await erp.get("settings", flagId)) return;
  const db = await readDb();
  const ch = (db.salesChannels || []).find((c) => (c.npbChannelCodes || []).includes("picky_tailit"));
  if (!ch) return;
  const stamp = now();
  if (!ch.pricingMode) Object.assign(ch, { pricingMode: "supply_rate", rate: 48, vatMode: "included", updatedAt: stamp });
  if (!ch.partnerId) ch.partnerId = db.partners.find((p) => p.name === "테일릿")?.id || "";
  const refs = new Set(pricingItems(db).map((it) => it.ref));
  const names = new Map(pricingItems(db).map((it) => [it.ref, it.name]));
  const rows = [
    { key: "pb45_chicken", boxQty: 100, boxPrice: 285600 }, { key: "pb45_vegan", boxQty: 100, boxPrice: 285600 },
    { key: "pb180_chicken", boxQty: 32, boxPrice: 395868 }, { key: "pb180_vegan", boxQty: 32, boxPrice: 395868 },
    { key: "fc", mode: "fixed", price: 9460 }, { key: "os", mode: "fixed", price: 9460 }
  ];
  let made = 0;
  for (const r of rows) {
    const itemRef = `npb:${r.key}`;
    if (!refs.has(itemRef)) continue;
    const xid = `chp_seed_tailit_${r.key}`;
    if (await erp.get("channelPrices", xid)) continue;
    await erp.put("channelPrices", { id: xid, channelId: ch.id, itemRef, itemName: names.get(itemRef) || "", mode: r.mode || "",
      price: r.price || 0, rate: 0, vatMode: "", from: "", to: "", note: r.boxQty ? "박스 단가" : "도톤 테일릿 공급가",
      ...(r.boxQty ? { boxQty: r.boxQty, boxPrice: r.boxPrice, boxCode: "", boxName: "" } : {}),
      source: "사용자 확인 2026-12-10", createdBy: "세팅", createdAt: stamp, active: true });
    made += 1;
  }
  addAudit(db, { id: "system", name: "세팅", role: "owner" }, "update", "pricing", ch.id, `테일릿 판매처 가격 세팅(공급률 48%, 예외 ${made}건)`, null, null);
  await writeDb(db);
  await erp.put("settings", { id: flagId, doneAt: stamp, exceptions: made });
}

// 테일릿 배송비 조건 1회 세팅(2026-12-10 사용자): 최종결제액 10만원 미만이면 4,000원.
async function seedTailitShipping() {
  const flagId = "shipSeedTailit20261210";
  if (await erp.get("settings", flagId)) return;
  const db = await readDb();
  const ch = (db.salesChannels || []).find((c) => (c.npbChannelCodes || []).includes("picky_tailit"));
  if (!ch) return;
  if (!ch.shipFee && !ch.shipFreeOver) {
    Object.assign(ch, { shipFee: 4000, shipFreeOver: 100000, shipBasis: "total", updatedAt: now() });
    addAudit(db, { id: "system", name: "세팅", role: "owner" }, "update", "salesChannel", ch.id, "테일릿 배송비 조건 세팅(10만원 미만 4,000원)", null, null);
    await writeDb(db);
  }
  await erp.put("settings", { id: flagId, doneAt: now() });
}

// 위탁 출고 기본 판매처 1회 세팅(2026-12-13 사용자): 스파크펫·몽슈슈·몰리스. 테일릿은 매입·위탁이 섞여 주문마다 고른다.
async function seedConsignChannels() {
  const flagId = "consignSeed20261213";
  if (await erp.get("settings", flagId)) return;
  const db = await readDb();
  const codes = ["picky_sparkpet", "spark", "picky_mongshu", "mongshu", "emart"];
  let n = 0;
  for (const c of db.salesChannels || []) {
    if (c.defaultDealType || !(c.npbChannelCodes || []).some((x) => codes.includes(x))) continue;
    c.defaultDealType = "consign";
    c.updatedAt = now();
    n += 1;
  }
  if (n) { addAudit(db, { id: "system", name: "세팅", role: "owner" }, "update", "salesChannel", "", `위탁 출고 기본 판매처 ${n}곳 세팅`, null, null); await writeDb(db); }
  await erp.put("settings", { id: flagId, doneAt: now(), count: n });
}

if (isMainModule) {
  await ensureDb();
  try { await loadCafe24Credentials(); } catch (error) { console.error("[cafe24] 저장된 앱 정보를 읽지 못했습니다:", error.message); }
  try { await seedConsignChannels(); } catch (error) { console.error("[seed] 위탁 판매처 세팅 실패:", error.message); }
  try { await seedTailitShipping(); } catch (error) { console.error("[seed] 테일릿 배송비 세팅 실패:", error.message); }
  try { await seedTailitPricing(); } catch (error) { console.error("[seed] 테일릿 판매처 가격 세팅 실패:", error.message); }
  server.listen(PORT, HOST, () => {
    console.log(`WooofPay running at http://${HOST}:${PORT}`);
  });
  // 기동 직후는 롤링 배포로 구·신 인스턴스가 겹쳐 있는 구간이다. 이때 토큰을
  // 갱신하면 저장이 낙관적 잠금에 밀릴 수 있는데, 두 서비스 모두 갱신 시점에
  // 이전 토큰을 폐기하므로 저장에 실패하면 방금 받은 토큰째로 잃는다. 겹침이
  // 끝난 뒤에 시작한다.
  const startKeepAlive = (run) => {
    setTimeout(() => {
      run();
      setInterval(run, INTEGRATION_KEEPALIVE_INTERVAL_MS).unref();
    }, KEEPALIVE_START_DELAY_MS).unref();
  };
  startKeepAlive(cafe24KeepAlive);
  startKeepAlive(clobeKeepAlive);
  // 공급사 상품 동기화 — 매일 09시(한국시간) 이후 첫 확인 때 한 번씩 돈다.
  // 로컬 개발 서버에서는 기본으로 끈다(PRODUCT_SYNC_SCHEDULE=on 으로 켤 수 있다).
  const syncSchedule = String(process.env.PRODUCT_SYNC_SCHEDULE || (process.env.NODE_ENV === "production" ? "on" : "off")).toLowerCase();
  if (syncSchedule === "on") productSync.startSchedule();
  // 카페24 자동 입금확인: 10분마다(설정이 off 면 아무것도 안 함). 운영에서만(테스트 사이트는 카페24 미연결).
  // 발주서 자동 입고: 30분마다 예정일이 된 건을 납품지 재고에 넣는다(운영. 시험은 PO_RECEIPT_TICK=on 으로 이것만).
  if (syncSchedule === "on" || process.env.PO_RECEIPT_TICK === "on") {
    const first = process.env.PO_RECEIPT_TICK === "on" ? 5000 : KEEPALIVE_START_DELAY_MS + 120000;
    setTimeout(() => { poReceiptTick(); setInterval(poReceiptTick, 30 * 60 * 1000).unref(); }, first).unref();
  }
  if (syncSchedule === "on") {
    setTimeout(() => { depositConfirmTick(); setInterval(depositConfirmTick, 10 * 60 * 1000).unref(); }, KEEPALIVE_START_DELAY_MS + 60000).unref();
    setTimeout(() => { shipNotifyTick(); setInterval(shipNotifyTick, 2 * 60 * 1000).unref(); }, KEEPALIVE_START_DELAY_MS + 90000).unref();

  }
}
