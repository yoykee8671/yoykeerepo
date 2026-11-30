// 공급사 상품 동기화 — 저장, 실행(수집·비교), 반영, 신규 등록, 스케줄.
//
// 저장 위치: app_state 테이블의 별도 행(id = "product_sync"). 메인 상태(입금요청·
// 정산 등)와 한 행에 넣으면 170개 상품 스냅샷이 매 화면 로딩·저장마다 같이
// 오가고, 하루 두 번 도는 백그라운드 저장이 사람의 저장과 낙관적 잠금에서
// 부딪힌다. 행을 나눠서 둘 다 피한다. 로컬(JSON 파일)에서는 data/product-sync.json.
//
// 오래 걸리는 일(수집 1~2분, 신규 등록은 이미지 수십 장 업로드)은 HTTP 요청
// 안에서 끝내지 않는다 — 앞단(Cloudflare)이 100초에 끊는다. 작업(job)으로
// 돌리고 화면은 진행 상황을 물어본다.

import crypto from "node:crypto";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as cafe24Source from "./brand-source-cafe24.mjs";
import * as imwebSource from "./brand-source-imweb.mjs";
import {
  PRODUCT_SYNC_ROW_ID,
  HISTORY_LIMIT,
  buildSyncState,
  migrateSyncState,
  compactSource,
  computeIssues,
  composeVariantSource,
  hasVariantSources,
  linkSourceNos,
  sourceNotices,
  dueRunSlot,
  publicSourceState,
  newProductCandidates,
  issueIsDismissed,
  matchOptions,
  applyParking,
  isParked,
  wooofStateOf,
  wooofVariantLabel,
  suggestLinks,
  cleanSourceName,
  wooofSellable
} from "./product-sync.mjs";
import { registerProduct } from "./product-register.mjs";
import { SEED_LINKS, SEED_VALUE_MAPS, SEED_WOOOF_NAMES } from "./product-sync-seed.mjs";

const execFileAsync = promisify(execFile);
const RUN_STALE_MS = 30 * 60 * 1000;
const SCHEDULE_CHECK_MS = 10 * 60 * 1000;
const SCHEDULE_START_DELAY_MS = 3 * 60 * 1000;
const NOTICE_LIMIT = 200;
const JOB_KEEP_MS = 6 * 60 * 60 * 1000;

const SETTINGS_KEYS = [
  "enabled",
  "name",
  "namePrefix",
  "categoryNos",
  "recentDays",
  "restockQuantity",
  "thumbnailMultiply",
  "templateProductNo",
  "valueMap",
  "login"
];

function nowIso() {
  return new Date().toISOString();
}

function id(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

// 공급사 사이트가 어떤 쇼핑몰 솔루션으로 만들어졌는지에 따라 읽는 방법만 다르다.
// 비교·반영·등록은 모두 같은 코드를 쓴다.
const SOURCE_ADAPTERS = { cafe24: cafe24Source, imweb: imwebSource };
function adapterFor(settings) {
  return SOURCE_ADAPTERS[settings?.platform || "cafe24"] || cafe24Source;
}

export function createProductSyncService({ pgPool, dataDir, scriptPath, withCafe24, api, shopNos, onRegistered, onPromo, promoGuard, supplyRuleForSource, log = console }) {
  const filePath = path.join(dataDir, "product-sync.json");
  const jobs = new Map();
  let scheduleTimer = null;

  // --- 저장 ---------------------------------------------------------------

  async function readRaw() {
    if (pgPool) {
      const result = await pgPool.query("select state from app_state where id = $1", [PRODUCT_SYNC_ROW_ID]);
      return result.rowCount ? result.rows[0].state : null;
    }
    try {
      return JSON.parse(await readFile(filePath, "utf8"));
    } catch {
      return null;
    }
  }

  async function writeRaw(state) {
    const prevRev = Number(state.__rev || 0);
    const next = { ...state, __rev: prevRev + 1 };
    if (pgPool) {
      const result = await pgPool.query(
        `
          insert into app_state (id, state, updated_at)
          values ($1, $2::jsonb, now())
          on conflict (id)
          do update set state = excluded.state, updated_at = now()
          where coalesce((app_state.state->>'__rev')::bigint, 0) = $3
        `,
        [PRODUCT_SYNC_ROW_ID, JSON.stringify(next), prevRev]
      );
      if (!result.rowCount) {
        const error = new Error("상품 동기화 데이터가 다른 곳에서 먼저 저장되었습니다. 다시 시도하세요.");
        error.status = 409;
        throw error;
      }
    } else {
      // 로컬(JSON 파일): Postgres 와 같은 버전 확인을 하고, 임시 파일에 쓴 뒤 바꿔
      // 끼운다. 그냥 덮어쓰면 다른 작업이 반쯤 쓰인 파일을 읽는다.
      await mkdir(dataDir, { recursive: true });
      const current = await readRaw();
      if (current && Number(current.__rev || 0) !== prevRev) {
        const error = new Error("상품 동기화 데이터가 다른 곳에서 먼저 저장되었습니다. 다시 시도하세요.");
        error.status = 409;
        throw error;
      }
      const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next)}\n`);
      await rename(tmp, filePath);
    }
    state.__rev = next.__rev;
    return state;
  }

  function seedLinks(state) {
    // 기존 우프 상품 ↔ 본사 상품 초기 연결표. 한 번만 넣는다 — 사람이 지운
    // 연결이 배포 때마다 되살아나면 안 된다.
    let changed = false;
    for (const [sourceId, links] of Object.entries(SEED_LINKS)) {
      const src = state.sources[sourceId];
      if (!src || src.seededAt) continue;
      for (const link of links) {
        if (src.links[link.wooofProductNo]) continue;
        src.links[link.wooofProductNo] = {
          sourceNo: link.sourceNo,
          sourceFilter: link.sourceFilter || "",
          wooofName: SEED_WOOOF_NAMES[link.wooofProductNo] || "",
          valueMap: link.valueMap || {},
          optionMap: link.optionMap || {},
          note: link.note || "",
          linkedAt: nowIso(),
          linkedBy: "초기 연결표"
        };
      }
      if (SEED_VALUE_MAPS[sourceId]) src.valueMap = { ...SEED_VALUE_MAPS[sourceId], ...(src.valueMap || {}) };
      src.seededAt = nowIso();
      changed = true;
    }
    return changed;
  }

  async function readState() {
    const raw = await readRaw();
    const { state, changed } = migrateSyncState(raw || buildSyncState());
    const seeded = seedLinks(state);
    if (!raw || changed || seeded) {
      try {
        await writeRaw(state);
      } catch (error) {
        if (error.status !== 409) throw error;
        return migrateSyncState(await readRaw()).state;
      }
    }
    return state;
  }

  // 읽고-고치고-쓰기. 다른 인스턴스·작업과 부딪히면 최신을 다시 읽어 다시 한다.
  async function mutate(fn) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const state = await readState();
      const result = await fn(state);
      try {
        await writeRaw(state);
        return result;
      } catch (error) {
        if (error.status !== 409) throw error;
        await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
      }
    }
    throw new Error("상품 동기화 데이터 저장이 계속 충돌합니다. 잠시 후 다시 시도하세요.");
  }

  function requireSource(state, sourceId) {
    const src = state.sources[sourceId];
    if (!src) {
      const error = new Error(`알 수 없는 공급사입니다: ${sourceId}`);
      error.status = 404;
      throw error;
    }
    return src;
  }

  function addHistory(state, entry) {
    state.history.unshift({ id: id("psh"), at: nowIso(), ...entry });
    state.history = state.history.slice(0, HISTORY_LIMIT);
  }

  // --- 작업(job) -------------------------------------------------------------

  function startJob(kind, meta, work) {
    const job = {
      id: id("job"),
      kind,
      ...meta,
      status: "running",
      progress: null,
      message: "",
      startedAt: nowIso(),
      finishedAt: "",
      result: null,
      error: ""
    };
    jobs.set(job.id, job);
    for (const [key, value] of jobs) {
      if (value.finishedAt && Date.now() - new Date(value.finishedAt).getTime() > JOB_KEEP_MS) jobs.delete(key);
    }
    const update = (patch) => Object.assign(job, patch);
    Promise.resolve()
      .then(() => work(update))
      .then((result) => update({ status: "done", result, finishedAt: nowIso() }))
      .catch((error) => {
        log.error(`[product-sync] ${kind} failed: ${error.stack || error.message}`);
        update({ status: "failed", error: error.message, finishedAt: nowIso() });
      });
    return job;
  }

  function getJob(jobId) {
    return jobs.get(jobId) || null;
  }

  function listJobs() {
    return [...jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 20);
  }

  // --- 파이썬 이미지 처리 ------------------------------------------------------

  async function runPython(args) {
    try {
      const { stdout } = await execFileAsync("python3", [scriptPath, ...args], { maxBuffer: 16 * 1024 * 1024 });
      const result = JSON.parse(String(stdout).trim().split("\n").pop());
      if (!result.ok) throw new Error(result.error || "이미지 처리 실패");
      return result;
    } catch (error) {
      const detail = String(error.stdout || "").trim() || String(error.stderr || "").trim() || error.message;
      throw new Error(`이미지 처리 실패: ${detail}`);
    }
  }

  // --- 실행: 수집 → 비교 -------------------------------------------------------

  function fullSourceFromSnapshot(snap) {
    if (!snap) return null;
    return { ...snap, options: snap.options || [] };
  }

  async function fetchWooofProducts(wooofNos) {
    if (!wooofNos.length) return { products: new Map(), error: "" };
    try {
      const list = await withCafe24((token) => api.fetchProductsWithVariants(token, wooofNos));
      return { products: new Map(list.map((p) => [Number(p.product_no), p])), error: "" };
    } catch (error) {
      return { products: new Map(), error: error.message };
    }
  }

  // 연결이 비교할 본사 상품: 보통은 연결의 본사 상품 하나, '옵션별 본사 상품'이 있으면 그 상품들로 만든 가상 상품.
  function sourceForLink(link, wooof, snapshotOf) {
    if (!hasVariantSources(link)) return snapshotOf(Number(link.sourceNo));
    return composeVariantSource(link, snapshotOf, wooof?.variants || []) || snapshotOf(Number(link.sourceNo));
  }

  // checkedWooofNos: 이번에 우프에서 실제로 읽어 온 상품번호. 실행 도중 새로 붙은
  // 연결은 읽지 않았으므로 "우프 상품 없음"으로 판단하지 않고 기존 결과를 둔다.
  function rebuildIssues(src, wooofProducts, checkedWooofNos) {
    const issues = [];
    const seenKeys = new Set();
    // 같은 항목(같은 key·값)이 계속 남아 있으면 처음 감지한 시각을 유지한다 — 메뉴의
    // 빨간 점이 "새로 생긴 것"에만 켜지도록.
    const previous = new Map((src.issues || []).map((issue) => [issue.key, issue]));
    const firstDetected = (issue) => {
      const before = previous.get(issue.key);
      return before && before.fingerprint === issue.fingerprint && before.detectedAt ? before.detectedAt : nowIso();
    };
    for (const [wooofNo, stored] of Object.entries(src.links || {})) {
      if (isParked(src, wooofNo)) continue; // 운영하지 않음 — 비교하지 않는다
      if (!checkedWooofNos.has(Number(wooofNo))) {
        issues.push(...(src.issues || []).filter((issue) => String(issue.wooofProductNo) === String(wooofNo)));
        continue;
      }
      const link = { ...stored, wooofProductNo: Number(wooofNo) };
      const wooof = wooofProducts.get(Number(wooofNo)) || null;
      if (wooof?.product_name) stored.wooofName = wooof.product_name;
      for (const issue of computeIssues({
        sourceId: src.id,
        sourceNo: link.sourceNo,
        source: sourceForLink(link, wooof, (no) => fullSourceFromSnapshot(src.snapshot[String(no)])),
        wooof,
        link,
        settings: src
      })) {
        seenKeys.add(issue.key);
        if (!issueIsDismissed(src, issue)) issues.push({ ...issue, wooofState: wooof ? wooofStateOf(wooof) : "", detectedAt: firstDetected(issue) });
      }
    }
    // 무시해 둔 항목이 이번에 사라졌으면 무시 기록도 지운다 — 다음에 같은 품절이
    // 또 생기면 다시 보여야 한다.
    for (const key of Object.keys(src.dismissed || {})) {
      const wooofNo = Number(String(key).split(":")[1]);
      if (checkedWooofNos.has(wooofNo) && !seenKeys.has(key)) delete src.dismissed[key];
    }
    return sortIssues(issues);
  }

  // 두 가지 실행.
  //   stock(재고 확인, 하루 2회): 우프와 연결된 본사 상품의 상세만 읽어 우프와 비교한다.
  //     본사 전체(170개)를 매번 읽을 필요가 없다 — 연결된 것만 보면 된다.
  //   scan(신상품 찾기, 하루 1회): 본사 진열 목록만 훑어 상품번호를 모으고, 처음 보는
  //     번호만 상세를 읽는다. 첫 실행 때만 전체를 읽는다.

  function saveFetched(src, fetched, at, { listedFor, withNotices }) {
    const notices = [];
    const touched = new Set();
    for (const product of fetched.products) {
      const key = String(product.sourceNo);
      touched.add(key);
      const previous = src.snapshot[key];
      product.listed = listedFor(key, previous);
      const current = compactSource(product, previous, at);
      if (withNotices && previous && !previous.missing) {
        notices.push(...sourceNotices({ sourceId: src.id, sourceNo: key, previous, current, nowIso: at }));
      }
      src.snapshot[key] = current;
    }
    for (const no of fetched.missing) {
      const key = String(no);
      touched.add(key);
      src.snapshot[key] = { ...(src.snapshot[key] || {}), missing: true, listed: false, lastSeenAt: src.snapshot[key]?.lastSeenAt || "" };
    }
    // 이번에 못 읽은 상품(시간 초과 등)은 판단하지 않는다 — 지난 상태로 품절·재입고를
    // 제안하지도, 삭제로 보지도 않는다.
    for (const { sourceNo } of fetched.failed) {
      const key = String(sourceNo);
      touched.add(key);
      src.snapshot[key] = { ...(src.snapshot[key] || {}), unreadable: true };
    }
    src.notices = [...notices, ...(src.notices || [])].slice(0, NOTICE_LIMIT);
    return { notices, touched };
  }

  async function runStockBody(settings, { trigger, actorName, started, update }) {
    // 로그인해야 회원가·구매 가능 여부가 보이는 사이트(테일릿)는 계정이 없으면 읽지 않는다.
    // 비회원 화면은 옵션이 '구매 불가'로 보여 전부 품절로 잘못 잡힌다(2026-11-26 실제로 148/149 품절 오판).
    if (settings.needsLogin && !settings.login?.passSealed) {
      await mutate((state) => {
        const src = requireSource(state, settings.id);
        src.issues = [];
      });
      throw new Error(`${settings.name} 사이트 계정이 없어서 확인하지 않았습니다. 설정·기록 › 사이트 계정에 넣고 다시 확인하세요.`);
    }
    // 우프 상품 상태를 먼저 읽어 '운영하지 않음'(진열X·판매X)을 가르고, 운영 중인 것만 본사에서 읽는다.
    update({ message: "우프 상품 상태 확인 중" });
    const wooofNos = Object.keys(settings.links || {}).map(Number).filter(Boolean);
    const wooof = await fetchWooofProducts(wooofNos);
    let parking = { parked: [], resumed: [] };
    if (!wooof.error) {
      parking = await mutate((state) => {
        const src = requireSource(state, settings.id);
        const changes = applyParking(src, wooof.products, nowIso());
        if (changes.parked.length) addHistory(state, { sourceId: src.id, type: "parked", by: "자동", summary: `우프 진열·판매 안 함 ${changes.parked.length}개 → 운영하지 않음 (${changes.parked.slice(0, 5).map((c) => c.name).join(", ")}${changes.parked.length > 5 ? " 외" : ""})` });
        if (changes.resumed.length) addHistory(state, { sourceId: src.id, type: "resumed", by: "자동", summary: `우프에서 다시 진열 ${changes.resumed.length}개 → 운영 재개 (${changes.resumed.slice(0, 5).map((c) => c.name).join(", ")})` });
        settings.parked = src.parked;
        return changes;
      });
    }
    const activeLinks = Object.entries(settings.links || {}).filter(([no]) => !isParked(settings, no)).map(([, link]) => link);
    // 옵션별 본사 상품을 지정한 연결은 그 본사 상품들도 읽는다.
    const linkedSourceNos = [...new Set(activeLinks.flatMap((link) => linkSourceNos(link)))];
    update({ message: `본사 연결 상품 ${linkedSourceNos.length}개 읽는 중` });
    // light: 아임웹은 상세 페이지(약 500KB) 없이 옵션만 읽는다. 카페24 수집기는 무시한다.
    const fetched = await adapterFor(settings).fetchProducts(settings.baseUrl, linkedSourceNos, {
      light: true,
      previous: settings.snapshot || {},
      onProgress: (done, total, note) => update({ progress: { done, total }, message: note || `본사 연결 상품 읽는 중 ${done}/${total}` })
    });
    if (linkedSourceNos.length && !fetched.products.length && !fetched.missing.length) {
      throw new Error("본사에서 상품을 하나도 읽지 못했습니다. 사이트 구조가 바뀌었거나 접속이 막혔을 수 있습니다.");
    }
    update({ progress: null, message: "비교 중" });

    return mutate((state) => {
      const src = requireSource(state, settings.id);
      const at = nowIso();
      // 재고 확인은 진열 목록을 보지 않으므로 진열 여부는 마지막 신상품 찾기 결과를 따른다.
      const { notices } = saveFetched(src, fetched, at, {
        listedFor: (key, previous) => (previous ? previous.listed !== false : true),
        withNotices: true
      });
      if (!wooof.error) src.issues = rebuildIssues(src, wooof.products, new Set(wooofNos));
      src.lastRun = {
        at,
        mode: "stock",
        trigger,
        by: actorName,
        durationMs: Date.now() - started,
        checkedSourceCount: linkedSourceNos.length,
        collectedCount: fetched.products.length,
        missing: fetched.missing,
        failed: fetched.failed.slice(0, 10),
        failedCount: fetched.failed.length,
        wooofChecked: wooof.products.size,
        wooofError: wooof.error,
        issueCount: (src.issues || []).length,
        noticeCount: notices.length,
        blocked: fetched.blocked || "",
        remaining: fetched.remaining || 0
      };
      addHistory(state, {
        sourceId: src.id,
        type: "run",
        by: actorName || (trigger === "schedule" ? "자동 실행" : ""),
        summary: `재고 확인 · 본사 ${fetched.products.length}개 · 우프 ${wooof.products.size}개 · 확인필요 ${(src.issues || []).length}건${Object.keys(src.parked || {}).length ? ` · 운영하지 않음 ${Object.keys(src.parked).length}개` : ""}${parking.parked.length ? ` (새로 ${parking.parked.length})` : ""}${parking.resumed.length ? ` · 재개 ${parking.resumed.length}` : ""}${wooof.error ? ` · 우프 조회 실패: ${wooof.error}` : ""}${fetched.blocked ? ` · 본사가 막아서 ${fetched.remaining}개 못 읽음` : ""}`
      });
      return src.lastRun;
    }).then(async (lastRun) => {
      if (wooof.error) return lastRun;
      update({ message: "옵션명 안내 문구 맞추는 중" });
      const auto = await autoApplyOptionTexts(settings.id, actorName).catch((error) => {
        log.error(`[product-sync] auto option text failed: ${error.message}`);
        return { applied: 0, failed: 0 };
      });
      // 본사 할인 자동 따라가기를 켠 상품: 할인 시작·변경·종료를 바로 반영한다(혜택 할인이 걸린 상품은 반영 단계에서 건너뜀).
      let autoPromo = 0;
      try {
        const fresh = await readState();
        const s2 = requireSource(fresh, settings.id);
        const items = (s2.issues || [])
          .filter((issue) => ["promo", "promo_revert"].includes(issue.action?.kind) && s2.links[String(issue.wooofProductNo)]?.autoPromo)
          .map((issue) => ({ key: issue.key, fingerprint: issue.fingerprint, promo: true, auto: true }));
        if (items.length) {
          startApply(settings.id, items, { name: "자동(본사 할인 따라가기)" });
          autoPromo = items.length;
        }
      } catch (error) {
        log.error(`[product-sync] auto promo failed: ${error.message}`);
      }
      return { ...lastRun, autoOptionTexts: auto, autoPromo, issueCount: lastRun.issueCount - auto.applied };
    });
  }

  async function runScanBody(settings, { trigger, actorName, started, update }) {
    update({ message: "본사 진열 목록 읽는 중" });
    const listed = await adapterFor(settings).listBrand({ baseUrl: settings.baseUrl, categoryNos: settings.categoryNos || [] });
    if (!listed.length) {
      throw new Error("본사 진열 목록에서 상품을 찾지 못했습니다. 사이트 구조가 바뀌었거나 접속이 막혔을 수 있습니다.");
    }
    const known = settings.snapshot || {};
    // 일부만 파는 아임웹 공급사(테일릿 등): 우프에 없는 상품은 이름·정가만 가볍게 읽는다(수백 개라 자세히 읽으면 오래 걸리고 막힌다).
    const namesOnly = settings.partialCatalog && typeof adapterFor(settings).fetchNames === "function";
    const toFetch = listed.filter((no) => {
      const snap = known[String(no)];
      if (namesOnly) return !snap || snap.missing || !snap.name;
      return !snap || snap.missing || snap.unreadable || !snap.registeredAt;
    });
    update({ message: toFetch.length ? `새 상품 ${toFetch.length}개 읽는 중` : "새 상품 없음" });
    const onProgress = (done, total, note) => update({ progress: { done, total }, message: note || `새 상품 읽는 중 ${done}/${total}` });
    const fetched = namesOnly
      ? await adapterFor(settings).fetchNames(settings.baseUrl, toFetch, { onProgress })
      : await adapterFor(settings).fetchProducts(settings.baseUrl, toFetch, { previous: known, onProgress });

    return mutate((state) => {
      const src = requireSource(state, settings.id);
      const at = nowIso();
      const listedSet = new Set(listed.map(String));
      const newCount = fetched.products.filter((p) => !src.snapshot[String(p.sourceNo)]).length;
      saveFetched(src, fetched, at, { listedFor: () => true, withNotices: false });
      for (const [key, snap] of Object.entries(src.snapshot)) {
        if (listedSet.has(key)) {
          snap.listed = true;
        } else if (snap.listed !== false) {
          snap.listed = false;
        }
      }
      src.lastScan = {
        at,
        trigger,
        by: actorName,
        durationMs: Date.now() - started,
        listedCount: listed.length,
        fetchedCount: fetched.products.length,
        newCount,
        missing: fetched.missing,
        failed: fetched.failed.slice(0, 10),
        failedCount: fetched.failed.length,
        blocked: fetched.blocked || "",
        remaining: fetched.remaining || 0
      };
      addHistory(state, {
        sourceId: src.id,
        type: "scan",
        by: actorName || (trigger === "schedule" ? "자동 실행" : ""),
        summary: `신상품 찾기 · 본사 진열 ${listed.length}개 · 새로 읽음 ${fetched.products.length}개${newCount ? ` (처음 본 상품 ${newCount}개)` : ""}${fetched.failed.length ? ` · 읽기 실패 ${fetched.failed.length}개` : ""}${fetched.blocked ? ` · 본사가 막아서 ${fetched.remaining}개 남음(다음 실행 때 이어서)` : ""}`
      });
      return src.lastScan;
    });
  }

  const RUN_KINDS = {
    stock: { jobKind: "run", lockKey: "running", attemptKey: "lastAttemptAt", body: runStockBody },
    scan: { jobKind: "scan", lockKey: "scanning", attemptKey: "lastScanAttemptAt", body: runScanBody }
  };

  function startRun(sourceId, { trigger = "manual", actorName = "", mode = "stock" } = {}) {
    const kind = RUN_KINDS[mode] || RUN_KINDS.stock;
    const existing = [...jobs.values()].find((job) => job.kind === kind.jobKind && job.sourceId === sourceId && job.status === "running");
    if (existing) return existing;
    return startJob(kind.jobKind, { sourceId }, async (update) => {
      const jobId = id("run");
      const settings = await mutate((state) => {
        const src = requireSource(state, sourceId);
        const running = src[kind.lockKey];
        if (running && Date.now() - new Date(running.startedAt).getTime() < RUN_STALE_MS) {
          const error = new Error("다른 곳에서 이미 실행 중입니다. 잠시 후 결과를 확인하세요.");
          error.status = 409;
          throw error;
        }
        src[kind.lockKey] = { jobId, startedAt: nowIso(), trigger };
        // 실패해도 남는 시도 기록. 자동 실행이 실패하면 10분마다 다시 긁지 않도록
        // 스케줄이 이것을 보고 한 시간 쉰다.
        src[kind.attemptKey] = nowIso();
        return structuredClone(src);
      });
      try {
        return await kind.body(settings, { trigger, actorName, started: Date.now(), update });
      } finally {
        await mutate((state) => {
          const src = state.sources[sourceId];
          if (src?.[kind.lockKey]?.jobId === jobId) src[kind.lockKey] = null;
        }).catch((error) => log.error(`[product-sync] clear lock failed: ${error.message}`));
      }
    });
  }

  // --- 반영 ------------------------------------------------------------------

  // 고른 issue 를 반영한다. 화면의 결과는 몇 시간 전 것일 수 있으므로(09시 확인을
  // 16시에 반영) 쓰기 직전에 본사와 우프를 다시 읽어 다시 비교하고, 화면에서 본
  // 값(fingerprint)과 지금도 같은 항목만 쓴다. 그새 바뀐 것은 건너뛰고 알려 준다.
  function startApply(sourceId, items, actor) {
    return startJob("apply", { sourceId }, async (update) => {
      const state = await readState();
      const src = requireSource(state, sourceId);
      const wanted = new Map(items.map((item) => [item.key, item.fingerprint]));
      // 본사 할인 따라가기(promo)는 [할인가 적용]으로 고른 것만(item.promo). 일괄 반영에 섞지 않는다.
      const promoPick = new Map(items.filter((item) => item.promo).map((item) => [item.key, item]));
      const picked = (src.issues || []).filter((issue) => wanted.has(issue.key) && issue.action
        && (issue.action.kind !== "promo" || promoPick.has(issue.key)));
      if (!picked.length) throw new Error("반영할 항목이 없습니다 (이미 반영됐거나 자동 반영 대상이 아닙니다).");

      // 1) 다시 읽기
      update({ message: "본사·우프 최신 상태 다시 확인 중" });
      const wooofNos = [...new Set(picked.map((issue) => Number(issue.wooofProductNo)))];
      const freshWooof = new Map(
        (await withCafe24((token) => api.fetchProductsWithVariants(token, wooofNos))).map((p) => [Number(p.product_no), p])
      );
      // 카페24 혜택(프로모션) 할인이 걸린 상품: 판매가를 내리면 혜택이 한 번 더 붙는다 → 할인가 적용을 건너뛴다.
      const benefitPrice = new Map();
      if (picked.some((issue) => issue.action.kind === "promo")) {
        try {
          const rows = await withCafe24((token) => api.fetchDiscountPrices(token, wooofNos));
          for (const r of rows) benefitPrice.set(Number(r.productNo), r);
        } catch (error) {
          for (const no of wooofNos) benefitPrice.set(no, { error: error.message });
        }
      }
      const freshSource = new Map();
      const pickedSourceNos = new Set(picked.flatMap((issue) => {
        const stored = src.links[String(issue.wooofProductNo)];
        return stored ? linkSourceNos(stored) : [Number(issue.sourceNo)];
      }));
      for (const sourceNo of pickedSourceNos) {
        try {
          const product = await adapterFor(src).fetchProduct(src.baseUrl, sourceNo, { previous: src.snapshot[String(sourceNo)] });
          freshSource.set(sourceNo, compactSource({ ...product, listed: src.snapshot[String(sourceNo)]?.listed !== false }, src.snapshot[String(sourceNo)], nowIso()));
        } catch (error) {
          if (error.status === 404) freshSource.set(sourceNo, { ...(src.snapshot[String(sourceNo)] || {}), missing: true });
          // 그 밖의 실패는 판단하지 않는다 → 그 상품의 항목은 건너뛴다.
        }
      }

      // 2) 다시 비교해서 지금도 같은 것만
      const confirmed = [];
      const skipped = [];
      for (const wooofNo of wooofNos) {
        const stored = src.links[String(wooofNo)];
        const mine = picked.filter((issue) => Number(issue.wooofProductNo) === wooofNo);
        // 옵션별 본사 상품: 지정한 본사 상품을 모두 다시 읽었을 때만 판단한다.
        const sourceNow = !stored ? null
          : hasVariantSources(stored)
            ? (linkSourceNos(stored).every((no) => freshSource.has(no)) ? sourceForLink(stored, freshWooof.get(wooofNo), (no) => freshSource.get(no)) : null)
            : freshSource.get(Number(stored.sourceNo));
        if (!stored || !sourceNow) {
          skipped.push(...mine.map((issue) => ({ ...issue, reason: !stored ? "연결이 해제됨" : "본사를 다시 읽지 못함" })));
          continue;
        }
        const now = computeIssues({
          sourceId,
          sourceNo: stored.sourceNo,
          source: sourceNow,
          wooof: freshWooof.get(wooofNo) || null,
          link: { ...stored, wooofProductNo: wooofNo },
          settings: src
        });
        const byKey = new Map(now.map((issue) => [issue.key, issue]));
        for (const issue of mine) {
          const current = byKey.get(issue.key);
          if (current?.action && current.fingerprint === issue.fingerprint && current.fingerprint === wanted.get(issue.key)) {
            confirmed.push(current);
          } else {
            skipped.push({ ...issue, reason: current ? "그사이 값이 바뀜" : "이미 본사와 같음" });
          }
        }
      }

      // 3) 상품별로 묶어 쓰기. 판매가와 품목은 따로 성공·실패를 기록한다.
      const byProduct = new Map();
      for (const issue of confirmed) {
        const entry = byProduct.get(issue.wooofProductNo) || { variants: new Map(), product: {}, productIssues: [], variantIssues: [], renames: [], renameIssues: [] };
        if (issue.action.kind === "variants") {
          entry.variantIssues.push(issue);
          for (const patch of issue.action.patches) {
            entry.variants.set(patch.variant_code, { ...(entry.variants.get(patch.variant_code) || {}), ...patch });
          }
        } else if (issue.action.kind === "product") {
          entry.productIssues.push(issue);
          Object.assign(entry.product, issue.action.patch);
        } else if (issue.action.kind === "option_texts") {
          entry.renameIssues.push(issue);
          entry.renames.push(...issue.action.renames);
        } else if (issue.action.kind === "promo" || issue.action.kind === "promo_revert") {
          entry.promoIssue = issue;
        }
        byProduct.set(issue.wooofProductNo, entry);
      }

      const applied = [];
      const failed = [];
      const promoDone = []; // { productNo, follow | null }
      let done = 0;
      for (const [productNo, entry] of byProduct) {
        update({ progress: { done, total: byProduct.size }, message: `우프 상품 ${productNo} 반영 중` });
        if (entry.promoIssue) {
          const issue = entry.promoIssue;
          const wooofNow = freshWooof.get(Number(productNo)) || {};
          if (issue.action.kind === "promo") {
            const b = benefitPrice.get(Number(productNo));
            const shown = Number(b?.pcDiscountPrice || 0);
            const pick = promoPick.get(issue.key) || {};
            const supply = Math.round(Number(String(pick.supplyPrice ?? "").replace(/,/g, "")) || 0);
            // 정산이 어긋나는 따라가기는 막는다(server.js promoGuard): 단가표 브랜드인데 상품 매칭이 없거나,
            // 공급가를 상품마다 적는 브랜드인데 행사 공급가가 없으면 — 카페24 판매가만 내려가고 정산은 원래 단가로 남는다.
            let guard = "";
            try { guard = promoGuard ? String(await promoGuard({ sourceId, supplierCode: src.supplierCode || "", namePrefix: src.namePrefix || "", wooofProductNo: Number(productNo), supply, auto: Boolean(pick.auto) }) || "") : ""; }
            catch (error) { guard = `정산 기준을 확인하지 못함: ${error.message}`; }
            if (guard) {
              skipped.push({ ...issue, reason: guard });
            } else if (!b || b.error) {
              skipped.push({ ...issue, reason: `카페24 혜택 할인 여부를 확인하지 못함${b?.error ? `: ${b.error}` : ""}` });
            } else if (shown && shown < Number(wooofNow.price)) {
              skipped.push({ ...issue, reason: `카페24 혜택 할인이 걸린 상품(표시가 ${shown.toLocaleString("ko-KR")}원)이라 판매가를 바꾸지 않음 — 이중 할인 방지` });
            } else {
              const patch = { ...issue.action.patch, ...(supply > 0 ? { supply_price: supply } : {}) };
              const prevFollow = src.links[String(productNo)]?.promoFollow;
              // 처음 따라갈 때의 우프 값을 기억한다(할인가가 바뀌어 다시 맞출 때도 처음 값을 유지).
              const before = prevFollow?.before || { price: Math.round(Number(wooofNow.price || 0)), retail_price: Math.round(Number(wooofNow.retail_price || 0)), supply_price: Math.round(Number(wooofNow.supply_price || 0)) };
              try {
                await withCafe24((token) => api.updateProduct(token, productNo, patch));
                applied.push(issue);
                promoDone.push({ productNo, issue, follow: { before, sale: patch.price, original: patch.retail_price, supply: supply || null, at: nowIso(), by: actor?.name || "", auto: Boolean(pick.auto) },
                  variants: (wooofNow.variants || []).map((v) => ({ variantCode: v.variant_code, add: Math.round(Number(v.additional_amount || 0)) })) });
              } catch (error) {
                failed.push({ ...issue, error: error.message });
              }
            }
          } else {
            try {
              await withCafe24((token) => api.updateProduct(token, productNo, issue.action.patch));
              applied.push(issue);
              promoDone.push({ productNo, issue, follow: null, variants: [] });
            } catch (error) {
              failed.push({ ...issue, error: error.message });
            }
          }
        }
        if (Object.keys(entry.product).length) {
          try {
            await withCafe24((token) => api.updateProduct(token, productNo, entry.product));
            applied.push(...entry.productIssues);
          } catch (error) {
            failed.push(...entry.productIssues.map((issue) => ({ ...issue, error: error.message })));
          }
        }
        if (entry.variants.size) {
          try {
            const patches = [...entry.variants.values()];
            for (let i = 0; i < patches.length; i += 100) {
              await withCafe24((token) => api.updateVariants(token, productNo, patches.slice(i, i + 100)));
            }
            applied.push(...entry.variantIssues);
          } catch (error) {
            failed.push(...entry.variantIssues.map((issue) => ({ ...issue, error: error.message })));
          }
        }
        if (entry.renames.length) {
          try {
            await renameOptionTexts(productNo, entry.renames);
            applied.push(...entry.renameIssues);
          } catch (error) {
            failed.push(...entry.renameIssues.map((issue) => ({ ...issue, error: error.message })));
          }
        }
        done += 1;
      }

      await mutate((fresh) => {
        const s = requireSource(fresh, sourceId);
        const resolved = new Set([
          ...applied.map((issue) => issue.key),
          ...skipped.filter((issue) => issue.reason === "이미 본사와 같음").map((issue) => issue.key)
        ]);
        s.issues = (s.issues || []).filter((issue) => !resolved.has(issue.key));
        for (const { productNo, follow } of promoDone) {
          const link = s.links[String(productNo)];
          if (!link) continue;
          if (follow) link.promoFollow = follow;
          else delete link.promoFollow;
        }
        for (const [no, snap] of freshSource) {
          if (!snap.missing) s.snapshot[String(no)] = snap;
        }
        for (const issue of applied) {
          addHistory(fresh, {
            sourceId,
            type: "apply",
            by: actor?.name || "",
            sourceNo: issue.sourceNo,
            wooofProductNo: issue.wooofProductNo,
            summary: `${issue.productName}${issue.optionLabel ? ` [${issue.optionLabel}]` : ""} · ${issueTypeLabel(issue.type)} ${issue.from ?? ""} → ${issue.to ?? ""}`
          });
        }
        for (const issue of failed) {
          addHistory(fresh, {
            sourceId,
            type: "apply_failed",
            by: actor?.name || "",
            sourceNo: issue.sourceNo,
            wooofProductNo: issue.wooofProductNo,
            summary: `${issue.productName}${issue.optionLabel ? ` [${issue.optionLabel}]` : ""} · 반영 실패: ${issue.error}`
          });
        }
        // 자동 따라가기가 건너뛴 이유(정산 기준 미비, 혜택 할인 등)는 확인 필요 줄에 남겨 직원이 보게 한다.
        const autoSkips = new Map(skipped.filter((i) => promoPick.get(i.key)?.auto && i.reason).map((i) => [i.key, i.reason]));
        if (autoSkips.size) {
          s.issues = (s.issues || []).map((issue) => (autoSkips.has(issue.key) ? { ...issue, autoError: `자동 따라가기 안 함: ${autoSkips.get(issue.key)}` } : issue));
        }
      });
      // 단가표 기준 정산 브랜드는 단가표에도 행사 기간 가격을 넣고/닫는다(server.js onPromo).
      const promoNotes = [];
      if (onPromo && promoDone.length) {
        for (const d of promoDone) {
          try {
            const note = await onPromo({ sourceId, supplierCode: src.supplierCode || "", wooofProductNo: Number(d.productNo), productName: d.issue?.productName || "",
              follow: d.follow, variants: d.variants, actorName: actor?.name || "" });
            if (note) promoNotes.push(note);
          } catch (error) {
            promoNotes.push({ wooofProductNo: Number(d.productNo), warning: `단가표 반영 실패: ${error.message}` });
          }
        }
      }
      return {
        promoNotes,
        applied: applied.length,
        failed: failed.map((issue) => ({ key: issue.key, productName: issue.productName, optionLabel: issue.optionLabel, error: issue.error })),
        skipped: skipped.map((issue) => ({ key: issue.key, productName: issue.productName, optionLabel: issue.optionLabel, reason: issue.reason }))
      };
    });
  }

  // 옵션값 이름 바꾸기: 지금 옵션 구조를 읽어 바꿀 값만 고치고, 바꾸기 전 구조와
  // 함께 보낸다(카페24가 그 둘로 어느 값을 바꿀지 안다).
  async function renameOptionTexts(productNo, renames) {
    const current = await withCafe24((token) => api.fetchOptions(token, productNo));
    const options = current?.options || [];
    if (!options.length) throw new Error("우프 상품 옵션을 읽지 못했습니다.");
    let changed = 0;
    const same = (a, b) => String(a ?? "").replace(/\s+/g, " ").trim() === String(b ?? "").replace(/\s+/g, " ").trim();
    const originalOptions = options.map((o) => ({
      option_name: o.option_name,
      option_value: (o.option_value || []).map((v) => ({ option_text: v.option_text }))
    }));
    // 바꾸는 글자 말고는 지금 값(표시 방식·버튼 이미지·컬러칩)을 그대로 다시 보낸다.
    // 빠뜨리면 카페24가 기본값(셀렉트박스, 이미지 없음)으로 덮어쓴다.
    const next = options.map((o) => ({
      option_name: o.option_name,
      ...(o.option_display_type ? { option_display_type: o.option_display_type } : {}),
      option_value: (o.option_value || []).map((v) => {
        const hit = renames.find((r) => (!r.name || same(r.name, o.option_name)) && same(r.from, v.option_text));
        if (hit) changed += 1;
        const keep = {};
        for (const key of ["option_image_file", "option_link_image", "option_color"]) if (v[key]) keep[key] = v[key];
        return { ...keep, option_text: hit ? hit.to : v.option_text };
      })
    }));
    if (!changed) throw new Error("바꿀 옵션값을 우프 상품에서 찾지 못했습니다.");
    await withCafe24((token) => api.updateOptionTexts(token, productNo, {
      originalOptions,
      options: next,
      optionListType: current.option_list_type,
      optionPresetCode: current.option_preset_code
    }));
    return changed;
  }

  // 옵션명 안내 문구(입고 일정 등)만 바뀐 것은 사람이 누를 필요 없이 바로 본사에 맞춘다.
  // 뜻이 다른 이름(번역명 등)은 computeIssues 가 option_text 로 만들지 않으므로 여기 오지 않는다.
  // 실패하면 확인 필요 목록에 그대로 남고 이유를 적어 둔다.
  async function autoApplyOptionTexts(sourceId, actorName) {
    const state = await readState();
    const src = state.sources[sourceId];
    if (!src || src.autoOptionText === false) return { applied: 0, failed: 0 };
    const byProduct = new Map();
    for (const issue of src.issues || []) {
      if (issue.type !== "option_text" || issue.action?.kind !== "option_texts") continue;
      const list = byProduct.get(issue.wooofProductNo) || [];
      list.push(issue);
      byProduct.set(issue.wooofProductNo, list);
    }
    if (!byProduct.size) return { applied: 0, failed: 0 };
    const applied = [];
    const failed = [];
    for (const [productNo, issues] of byProduct) {
      try {
        await renameOptionTexts(productNo, issues.flatMap((issue) => issue.action.renames));
        applied.push(...issues);
      } catch (error) {
        failed.push(...issues.map((issue) => ({ ...issue, error: error.message })));
      }
    }
    await mutate((fresh) => {
      const s = requireSource(fresh, sourceId);
      const done = new Set(applied.map((issue) => issue.key));
      const errors = new Map(failed.map((issue) => [issue.key, issue.error]));
      s.issues = (s.issues || [])
        .filter((issue) => !done.has(issue.key))
        .map((issue) => (errors.has(issue.key) ? { ...issue, autoError: errors.get(issue.key) } : issue));
      for (const issue of applied) {
        addHistory(fresh, {
          sourceId,
          type: "auto_apply",
          by: actorName || "자동 반영",
          sourceNo: issue.sourceNo,
          wooofProductNo: issue.wooofProductNo,
          summary: `${issue.productName} · 옵션명 자동 변경 ${issue.from} → ${issue.to}`
        });
      }
      for (const issue of failed) {
        addHistory(fresh, {
          sourceId,
          type: "apply_failed",
          by: actorName || "자동 반영",
          sourceNo: issue.sourceNo,
          wooofProductNo: issue.wooofProductNo,
          summary: `${issue.productName} [${issue.from}] · 옵션명 자동 변경 실패: ${issue.error}`
        });
      }
      if (s.lastRun) s.lastRun.issueCount = s.issues.length;
    });
    return { applied: applied.length, failed: failed.length };
  }

  async function dismissIssues(sourceId, issueKeys, actor) {
    return mutate((state) => {
      const src = requireSource(state, sourceId);
      const wanted = new Set(issueKeys);
      const dismissed = (src.issues || []).filter((issue) => wanted.has(issue.key));
      for (const issue of dismissed) src.dismissed[issue.key] = issue.fingerprint;
      src.issues = (src.issues || []).filter((issue) => !wanted.has(issue.key));
      for (const issue of dismissed) {
        addHistory(state, {
          sourceId,
          type: "dismiss",
          by: actor?.name || "",
          sourceNo: issue.sourceNo,
          wooofProductNo: issue.wooofProductNo,
          summary: `${issue.productName}${issue.optionLabel ? ` [${issue.optionLabel}]` : ""} · ${issueTypeLabel(issue.type)} 무시`
        });
      }
      return { dismissed: dismissed.length };
    });
  }

  async function clearNotices(sourceId, noticeIds) {
    return mutate((state) => {
      const src = requireSource(state, sourceId);
      const wanted = new Set(noticeIds);
      const before = (src.notices || []).length;
      src.notices = noticeIds?.length ? (src.notices || []).filter((n) => !wanted.has(n.id)) : [];
      return { cleared: before - src.notices.length };
    });
  }

  // --- 연결 ------------------------------------------------------------------

  // 연결 직후 그 상품만 바로 비교해서 돌려준다 — 옵션이 제대로 짝지어졌는지
  // 그 자리에서 보이게.
  async function checkLink(src, wooofNo) {
    const stored = src.links[wooofNo];
    if (!stored) return null;
    const link = { ...stored, wooofProductNo: Number(wooofNo) };
    let wooof = null;
    let wooofError = "";
    try {
      wooof = await withCafe24((token) => api.fetchProduct(token, Number(wooofNo)));
    } catch (error) {
      wooofError = error.message;
    }
    let snap = src.snapshot[String(link.sourceNo)];
    let freshSnap = null;
    if (!snap || snap.missing) {
      try {
        const fresh = await adapterFor(src).fetchProduct(src.baseUrl, Number(link.sourceNo), { previous: snap });
        freshSnap = compactSource({ ...fresh, listed: snap?.listed !== false }, snap, nowIso());
        snap = freshSnap;
      } catch {
        // 본사에서 못 읽으면 저장된 상태로 판단한다.
      }
    }
    if (wooofError) return { wooofError, snap, freshSnap };
    // 옵션별 본사 상품: 지정한 본사 상품을 읽어(저장본이 없으면 새로) 가상 상품으로 비교한다.
    const freshSnaps = {};
    if (hasVariantSources(link)) {
      for (const no of linkSourceNos(link)) {
        if (no === Number(link.sourceNo)) continue;
        let other = src.snapshot[String(no)];
        if (!other || other.missing) {
          try {
            const fresh = await adapterFor(src).fetchProduct(src.baseUrl, no, { previous: other });
            other = compactSource({ ...fresh, listed: other?.listed !== false }, other, nowIso());
            freshSnaps[no] = other;
          } catch {
            // 못 읽으면 저장된 상태로(없으면 비교하지 않음)
          }
        }
      }
    }
    const snapshotOf = (no) => (no === Number(link.sourceNo) ? snap : freshSnaps[no] || src.snapshot[String(no)]);
    const compareSource = sourceForLink(link, wooof, snapshotOf);
    const matching = matchOptions(compareSource, wooof?.variants || [], compareSource?.composed ? {} : {
      valueMap: src.valueMap,
      linkValueMap: link.valueMap,
      optionMap: link.optionMap,
      sourceFilter: link.sourceFilter
    });
    const issues = computeIssues({ sourceId: src.id, sourceNo: link.sourceNo, source: compareSource, wooof, link, settings: src })
      .filter((issue) => !issueIsDismissed(src, issue))
      .map((issue) => ({ ...issue, detectedAt: nowIso() }));
    return {
      snap,
      freshSnap,
      freshSnaps,
      wooof: wooof && {
        product_no: wooof.product_no,
        product_name: wooof.product_name,
        price: wooof.price,
        display: wooof.display,
        selling: wooof.selling,
        variants: (wooof.variants || []).map((v) => ({ variant_code: v.variant_code, label: wooofVariantLabel(v), sellable: wooofSellable(v) }))
      },
      pairs: matching.pairs.map((p) => ({ source: p.source?.label ?? "(단일상품)", wooof: wooofVariantLabel(p.variant) })),
      unmatchedSource: matching.unmatchedSource.map((o) => o.label),
      unmatchedWooof: matching.unmatchedWooof.map(wooofVariantLabel),
      issues
    };
  }

  function cleanVariantSources(value) {
    const out = {};
    for (const [label, no] of Object.entries(value && typeof value === "object" ? value : {})) {
      const key = String(label || "").replace(/\s+/g, " ").trim().slice(0, 100);
      const n = Number(String(no ?? "").replace(/[^0-9]/g, ""));
      if (key && Number.isInteger(n) && n > 0) out[key] = n;
    }
    return Object.keys(out).length ? out : null;
  }

  function cleanBasePrice(value) {
    const n = Math.round(Number(String(value ?? "").replace(/[^0-9.]/g, "")));
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  async function saveLink(sourceId, wooofProductNo, { sourceNo, sourceFilter, valueMap, optionMap, note, autoPromo, basePrice, variantSources }, actor) {
    const wooofKey = String(Number(wooofProductNo));
    const srcNo = Number(sourceNo);
    if (!Number(wooofKey) || !srcNo) throw Object.assign(new Error("본사 상품번호와 우프 상품번호를 확인하세요."), { status: 400 });
    const src = await mutate((state) => {
      const s = requireSource(state, sourceId);
      const previous = s.links[wooofKey];
      const sameSource = previous && Number(previous.sourceNo) === srcNo;
      s.links[wooofKey] = {
        // 같은 본사 상품이면 따라간 할인 기록(promoFollow)은 그대로 둔다 — 지우면 할인이 끝나도 되돌릴 수 없다.
        ...(sameSource && previous.promoFollow ? { promoFollow: previous.promoFollow } : {}),
        // 본사 할인 자동 따라가기(단가표 기준 공급사). 공급가는 바꾸지 않는다.
        autoPromo: autoPromo === undefined ? Boolean(previous?.autoPromo) : autoPromo === true || autoPromo === "true" || autoPromo === "on",
        // 기준 판매가(상시판매가). 비우면 본사 정가 — docs/price-model.md
        ...(cleanBasePrice(basePrice === undefined ? previous?.basePrice : basePrice) ? { basePrice: cleanBasePrice(basePrice === undefined ? previous?.basePrice : basePrice) } : {}),
        sourceNo: srcNo,
        sourceFilter: String(sourceFilter ?? previous?.sourceFilter ?? "").trim(),
        wooofName: previous?.wooofName || "",
        valueMap: cleanMap(valueMap ?? previous?.valueMap),
        optionMap: cleanMap(optionMap ?? previous?.optionMap),
        // 옵션별 본사 상품(우프 옵션값 → 본사 상품번호). 비우면 연결의 본사 상품 하나로 비교.
        ...(cleanVariantSources(variantSources ?? previous?.variantSources) ? { variantSources: cleanVariantSources(variantSources ?? previous?.variantSources) } : {}),
        note: String(note ?? previous?.note ?? ""),
        linkedAt: previous?.linkedAt || nowIso(),
        linkedBy: previous?.linkedBy || actor?.name || ""
      };
      delete s.ignored[String(srcNo)];
      addHistory(state, {
        sourceId,
        type: previous ? "link_update" : "link",
        by: actor?.name || "",
        sourceNo: srcNo,
        wooofProductNo: Number(wooofKey),
        summary: previous ? `연결 수정 (본사 ${srcNo})${(previous.basePrice || 0) !== (s.links[wooofKey].basePrice || 0) ? ` · 기준 판매가 ${s.links[wooofKey].basePrice ? `${s.links[wooofKey].basePrice.toLocaleString("ko-KR")}원` : "해제(본사 정가)"}` : ""}` : `연결 추가 (본사 ${srcNo})`
      });
      return structuredClone(s);
    });
    const check = await checkLink(src, wooofKey);
    if (check && !check.wooofError) {
      // 방금 비교한 결과를 이 상품 몫만 바꿔 끼운다.
      await mutate((state) => {
        const s = requireSource(state, sourceId);
        s.issues = sortIssues([
          ...(s.issues || []).filter((issue) => String(issue.wooofProductNo) !== wooofKey),
          ...check.issues
        ]);
        if (check.freshSnap) s.snapshot[String(srcNo)] = check.freshSnap;
        for (const [no, fresh] of Object.entries(check.freshSnaps || {})) s.snapshot[String(no)] = fresh;
        if (check.wooof?.product_name && s.links[wooofKey]) s.links[wooofKey].wooofName = check.wooof.product_name;
      });
      if (check.issues.some((issue) => issue.type === "option_text")) {
        const auto = await autoApplyOptionTexts(sourceId, actor?.name || "");
        if (auto.applied) {
          const again = await checkLink(src, wooofKey);
          if (again && !again.wooofError) return { ...again, autoOptionTexts: auto };
        }
      }
    }
    return check;
  }

  // 우프에 이미 있는 이 브랜드 상품(이름이 namePrefix 로 시작)을 본사 상품과 이름으로 짝지어 본다.
  // 다른 브랜드에 이미 연결된 우프 상품은 빼서 브랜드끼리 섞이지 않게 한다.
  async function linkSuggestions(sourceId) {
    const state = await readState();
    const src = requireSource(state, sourceId);
    const prefix = String(src.namePrefix || "").trim();
    const supplierCode = String(src.supplierCode || "").trim();
    if (!prefix && !supplierCode) throw Object.assign(new Error("설정에서 우프 상품명 앞말(브랜드명)을 먼저 정해 주세요."), { status: 400 });
    const linkedAnywhere = new Set();
    for (const other of Object.values(state.sources)) for (const no of Object.keys(other.links || {})) linkedAnywhere.add(String(no));
    const wooof = [];
    await withCafe24(async (token) => {
      for (let offset = 0; offset < 2000; offset += 100) {
        // 공급사 코드가 있으면(패디펫처럼 상품명이 여러 브랜드명으로 시작) 공급사로 찾는다.
        const page = await api.searchProducts(token, supplierCode ? { supplierCode, limit: 100, offset } : { productName: prefix, limit: 100, offset });
        wooof.push(...page);
        if (page.length < 100) break;
      }
    });
    const mine = wooof.filter((p) => supplierCode || String(p.product_name || "").trim().startsWith(prefix));
    // 진열·판매를 접은 상품은 '운영하지 않음'으로 보내고 추천에서 뺀다.
    const parkedNow = await mutate((fresh) => {
      const s2 = requireSource(fresh, sourceId);
      const changes = applyParking(s2, new Map(mine.map((p) => [Number(p.product_no), p])), nowIso());
      if (changes.parked.length) addHistory(fresh, { sourceId, type: "parked", by: "자동", summary: `우프 진열·판매 안 함 ${changes.parked.length}개 → 운영하지 않음 (${changes.parked.slice(0, 5).map((c) => c.name).join(", ")}${changes.parked.length > 5 ? " 외" : ""})` });
      if (changes.resumed.length) addHistory(fresh, { sourceId, type: "resumed", by: "자동", summary: `우프에서 다시 진열 ${changes.resumed.length}개 → 운영 재개` });
      return { ...s2.parked };
    });
    const candidates = mine
      .filter((p) => !linkedAnywhere.has(String(Number(p.product_no))))
      .filter((p) => !parkedNow[String(Number(p.product_no))]);
    const sourceProducts = Object.entries(src.snapshot || {}).map(([no, snap]) => ({ ...snap, sourceNo: Number(no) }));
    const { suggestions, unmatched } = suggestLinks({ wooofProducts: candidates, sourceProducts, namePrefix: prefix });
    return {
      sourceCount: sourceProducts.filter((p) => !p.missing).length,
      wooofCount: candidates.length,
      alreadyLinked: mine.filter((p) => linkedAnywhere.has(String(Number(p.product_no)))).length,
      parkedCount: Object.keys(parkedNow).length,
      suggestions: suggestions
        .map((s) => ({
          wooofProductNo: Number(s.wooof.product_no),
          wooofName: s.wooof.product_name,
          wooofImage: s.wooof.list_image || s.wooof.tiny_image || "",
          wooofDisplay: s.wooof.display,
          wooofSelling: s.wooof.selling,
          sourceNo: s.source.sourceNo,
          sourceName: s.source.name,
          sourceThumb: s.source.thumbnail || "",
          sourceUrl: s.source.url || "",
          sourceFilter: s.sourceFilter,
          confidence: s.confidence,
          score: s.score
        }))
        .sort((a, b) => b.score - a.score || b.wooofProductNo - a.wooofProductNo),
      unmatched: unmatched.map((w) => ({ wooofProductNo: Number(w.product_no), wooofName: w.product_name, wooofDisplay: w.display }))
    };
  }

  // 추천 목록에서 고른 것을 한 번에 연결한다. 비교는 이어서 도는 재고 확인이 한다.
  async function saveLinks(sourceId, items, actor) {
    const clean = (Array.isArray(items) ? items : [])
      .map((item) => ({
        wooofKey: String(Number(item.wooofProductNo)),
        sourceNo: Number(item.sourceNo),
        sourceFilter: String(item.sourceFilter || "").trim(),
        wooofName: String(item.wooofName || "")
      }))
      .filter((item) => Number(item.wooofKey) && item.sourceNo);
    if (!clean.length) throw Object.assign(new Error("연결할 상품을 골라 주세요."), { status: 400 });
    const saved = await mutate((state) => {
      const s = requireSource(state, sourceId);
      const taken = new Set();
      for (const [id, other] of Object.entries(state.sources)) {
        if (id !== sourceId) for (const no of Object.keys(other.links || {})) taken.add(no);
      }
      let count = 0;
      for (const item of clean) {
        if (taken.has(item.wooofKey) || s.links[item.wooofKey]) continue;
        s.links[item.wooofKey] = {
          sourceNo: item.sourceNo,
          sourceFilter: item.sourceFilter,
          wooofName: item.wooofName,
          valueMap: {},
          optionMap: {},
          note: "",
          linkedAt: nowIso(),
          linkedBy: actor?.name || ""
        };
        delete s.ignored[String(item.sourceNo)];
        count += 1;
      }
      addHistory(state, {
        sourceId,
        type: "link",
        by: actor?.name || "",
        summary: `연결 ${count}건 한꺼번에 추가`
      });
      return count;
    });
    const job = saved ? startRun(sourceId, { trigger: "links", actorName: actor?.name || "", mode: "stock" }) : null;
    return { saved, job };
  }

  async function removeLink(sourceId, wooofProductNo, actor) {
    return mutate((state) => {
      const src = requireSource(state, sourceId);
      const key = String(Number(wooofProductNo));
      const link = src.links[key];
      if (!link) return { removed: false };
      delete src.links[key];
      src.issues = (src.issues || []).filter((issue) => String(issue.wooofProductNo) !== key);
      addHistory(state, {
        sourceId,
        type: "unlink",
        by: actor?.name || "",
        sourceNo: link.sourceNo,
        wooofProductNo: Number(key),
        summary: `연결 해제 (본사 ${link.sourceNo})`
      });
      return { removed: true };
    });
  }

  async function setIgnored(sourceId, sourceNo, ignored, actor) {
    return mutate((state) => {
      const src = requireSource(state, sourceId);
      const no = String(Number(sourceNo));
      if (ignored) src.ignored[no] = { at: nowIso(), by: actor?.name || "" };
      else delete src.ignored[no];
      return { ignored: Boolean(ignored) };
    });
  }

  // 일부만 파는 브랜드(partialCatalog): '우프 미판매' 상품의 판매를 시작하면 등록 후보로 올린다.
  // 사람이 고른 우프 상품을 운영하지 않음으로 / 운영 재개로.
  async function setParked(sourceId, wooofNos, parked, actor) {
    const nos = [...new Set((Array.isArray(wooofNos) ? wooofNos : [wooofNos]).map(Number).filter(Boolean))].slice(0, 1000);
    return mutate((state) => {
      const src = requireSource(state, sourceId);
      if (!src.parked) src.parked = {};
      if (!src.unparked) src.unparked = {};
      const at = nowIso();
      for (const no of nos) {
        const key = String(no);
        if (parked) {
          src.parked[key] = { at, by: actor?.name || "", auto: false, name: src.links?.[key]?.wooofName || src.parked[key]?.name || "", state: src.parked[key]?.state || "" };
          delete src.unparked[key];
        } else {
          const prev = src.parked[key];
          delete src.parked[key];
          src.unparked[key] = { at, by: actor?.name || "", state: prev?.state || "" };
        }
      }
      // 운영하지 않음으로 보낸 상품의 확인 필요 항목은 바로 뺀다(재개한 것은 다음 재고 확인 때 다시 비교).
      if (parked) src.issues = (src.issues || []).filter((issue) => !nos.includes(Number(issue.wooofProductNo)));
      addHistory(state, { sourceId, type: parked ? "parked" : "resumed", by: actor?.name || "", summary: `${nos.length}개 ${parked ? "운영하지 않음으로" : "운영 재개"}` });
      return { parked: Object.entries(src.parked).map(([no, v]) => ({ wooofProductNo: Number(no), ...v })) };
    });
  }

  async function setAllowed(sourceId, sourceNo, allowed, actor) {
    return mutate((state) => {
      const src = requireSource(state, sourceId);
      const no = String(Number(sourceNo));
      src.allowed ||= {};
      if (allowed) { src.allowed[no] = { at: nowIso(), by: actor?.name || "" }; delete src.ignored[no]; }
      else delete src.allowed[no];
      return { allowed: Boolean(allowed) };
    });
  }

  async function updateSettings(sourceId, patch, actor) {
    return mutate((state) => {
      const src = requireSource(state, sourceId);
      for (const key of SETTINGS_KEYS) {
        if (!(key in (patch || {}))) continue;
        const value = patch[key];
        if (key === "categoryNos") src.categoryNos = (Array.isArray(value) ? value : String(value).split(/[,\s]+/)).map(Number).filter((n) => n > 0);
        else if (key === "recentDays" || key === "restockQuantity") src[key] = Math.max(1, Math.round(Number(value) || 0)) || src[key];
        else if (key === "templateProductNo") src.templateProductNo = Number(value) || null;
        else if (key === "valueMap") src.valueMap = cleanMap(value);
        else if (key === "enabled") src.enabled = Boolean(value);
        else if (key === "login") {
          // 서버가 비밀번호를 암호화해서 넘긴다(passSealed). null 이면 계정 지우기.
          if (!value) delete src.login;
          else src.login = { ...(src.login || {}), uid: String(value.uid || src.login?.uid || "").trim().slice(0, 120),
            ...(value.passSealed ? { passSealed: String(value.passSealed) } : {}), ...("error" in value ? { error: String(value.error || "") } : {}),
            ...(value.checkedAt ? { checkedAt: String(value.checkedAt) } : {}) };
        }
        else if (key === "thumbnailMultiply") src.thumbnailMultiply = /^#?[0-9a-f]{6}$/i.test(String(value)) ? String(value).replace("#", "").toUpperCase() : src.thumbnailMultiply;
        else src[key] = String(value ?? "").trim();
      }
      if (Array.isArray(patch?.runHoursKst)) {
        const hours = patch.runHoursKst.map(Number).filter((h) => Number.isInteger(h) && h >= 0 && h <= 23);
        if (hours.length) state.runHoursKst = [...new Set(hours)].sort((a, b) => a - b);
      }
      addHistory(state, { sourceId, type: "settings", by: actor?.name || "", summary: "설정 변경" });
      return publicSourceState(src);
    });
  }

  // --- 신규 등록 --------------------------------------------------------------

  // 분류: 브랜드와 우프의 분류 체계가 달라서 기준 상품 하나의 분류를 통째로 복사하면
  // 엉뚱한 분류(예: 모자 상품의 "여름 > 모자")가 따라온다. 기존 연결 상품 여러 개에
  // 공통으로 들어 있는 분류(브랜드관 등)만 넣고, 상품 종류별 분류는 사람이 정한다.
  async function commonCategories(src) {
    const nos = Object.keys(src.links || {}).map(Number).filter(Boolean).sort((a, b) => b - a).slice(0, 8);
    let common = null;
    let checked = 0;
    for (const no of nos) {
      try {
        const product = await withCafe24((token) => api.fetchProduct(token, no));
        const set = new Set((product?.category || []).map((c) => Number(c.category_no)).filter(Boolean));
        common = common ? new Set([...common].filter((c) => set.has(c))) : set;
        checked += 1;
      } catch {
        // 못 읽은 상품은 건너뛴다.
      }
      if (checked >= 2 && common && !common.size) break;
    }
    return checked >= 2 ? [...(common || [])] : [];
  }

  async function templateFor(src) {
    const candidates = [];
    if (src.templateProductNo) candidates.push(Number(src.templateProductNo));
    const linked = Object.keys(src.links || {}).map(Number).filter(Boolean).sort((a, b) => b - a);
    candidates.push(...linked.slice(0, 5));
    for (const no of [...new Set(candidates)]) {
      try {
        const product = await withCafe24((token) => api.fetchProduct(token, no));
        if (product && Number(product.supply_price) > 0 && Number(product.price) > 0) return product;
      } catch (error) {
        if (/권한|scope|연결/.test(error.message)) throw error;
      }
    }
    throw new Error("공급사·카테고리·공급가 비율을 가져올 기준 상품을 찾지 못했습니다. 설정에서 기준 상품번호를 넣어 주세요.");
  }

  function startRegister(sourceId, sourceNo, { productName } = {}, actor) {
    return startJob("register", { sourceId, sourceNo: Number(sourceNo) }, async (update) => {
      const result = await registerOne(update, sourceId, sourceNo, productName, actor);
      notifyRegistered(sourceId, [{ productNo: result.productNo, name: productName }]);
      return result;
    });
  }

  // 여러 상품을 한 번에: 이미지 작업이 무거워 한 개씩 차례로 등록한다. 하나가
  // 실패해도 나머지는 계속하고, 끝나면 성공·실패를 모아 돌려준다.
  function startRegisterMany(sourceId, items, actor) {
    const list = (Array.isArray(items) ? items : []).filter((it) => Number(it?.sourceNo));
    if (!list.length) throw new Error("등록할 상품을 고르세요.");
    return startJob("register", { sourceId, count: list.length }, async (update) => {
      const done = [];
      const failed = [];
      for (const [i, it] of list.entries()) {
        const head = `(${i + 1}/${list.length}) 본사 ${it.sourceNo}`;
        update({ progress: { done: i, total: list.length }, message: head });
        try {
          const result = await registerOne((patch) => update({ ...patch, message: `${head} · ${patch.message || ""}` }), sourceId, it.sourceNo, it.productName, actor);
          done.push({ sourceNo: Number(it.sourceNo), productName: it.productName, ...result });
        } catch (error) {
          failed.push({ sourceNo: Number(it.sourceNo), productName: it.productName, error: error.message });
        }
      }
      update({ progress: { done: list.length, total: list.length } });
      notifyRegistered(sourceId, done.map((d) => ({ productNo: d.productNo, name: d.productName })));
      return { many: true, done, failed };
    });
  }

  // 등록 결과를 바깥(팀챗 알림)에 알린다. 브랜드 이름은 공급처 설정의 이름을 쓴다.
  async function notifyRegistered(sourceId, products) {
    if (!onRegistered || !products.length) return;
    try {
      const state = await readState();
      const src = state.sources?.[sourceId] || {};
      onRegistered({ sourceId, brandName: src.name || src.brandName || src.namePrefix || sourceId, products });
    } catch (error) {
      log.error?.(`[product-sync] notify failed: ${error.message}`);
    }
  }

  async function registerOne(update, sourceId, sourceNo, productName, actor) {
    {
      const state = await readState();
      const src = requireSource(state, sourceId);
      const no = String(Number(sourceNo));
      // 두 번 누르거나 두 사람이 동시에 눌러 같은 상품이 두 번 등록되지 않게, 이미지
      // 작업(1~2분)을 시작하기 전에 "등록 중" 표시를 먼저 저장한다.
      const registerId = id("reg");
      await mutate((fresh0) => {
        const s0 = requireSource(fresh0, sourceId);
        const existing = Object.entries(s0.links).find(([, link]) => String(link.sourceNo) === no);
        if (existing) throw new Error(`이미 우프 상품 ${existing[0]}에 연결된 상품입니다.`);
        s0.registering = s0.registering || {};
        const pending = s0.registering[no];
        if (pending && Date.now() - new Date(pending.at).getTime() < 15 * 60 * 1000) {
          throw new Error("이 상품은 지금 등록 중입니다. 잠시 후 확인하세요.");
        }
        s0.registering[no] = { id: registerId, at: nowIso(), by: actor?.name || "" };
      });
      try {
      update({ message: "본사 상품 다시 읽는 중" });
      const fresh = await adapterFor(src).fetchProduct(src.baseUrl, Number(no), { previous: src.snapshot[no] });
      update({ message: "기준 상품 확인 중" });
      const baseTemplate = await templateFor(src);
      const categories = await commonCategories(src);
      const template = { ...baseTemplate, category: categories.map((categoryNo) => ({ category_no: categoryNo })) };
      const name = String(productName || "").trim() || `${src.namePrefix ? `${src.namePrefix} ` : ""}${cleanSourceName(fresh.name, src.namePrefix)}`;
      // 새 상품 공급가도 브랜드 정산 규칙으로(수수료 브랜드 = 판매가×(1−수수료율)). 규칙이 없으면 기준 상품 비율.
      let supplyRule = null;
      try { supplyRule = supplyRuleForSource ? await supplyRuleForSource(src) : null; } catch { supplyRule = null; }
      const result = await registerProduct(
        { source: fresh, template, settings: { ...src, supplyRule }, productName: name },
        {
          cafe24: withCafe24,
          api,
          shopNos,
          fetchBinary: adapterFor(src).fetchBinary,
          runPython,
          log: (message) => update({ message })
        }
      );
      await mutate((fresh2) => {
        const s = requireSource(fresh2, sourceId);
        if (s.registering?.[no]?.id === registerId) delete s.registering[no];
        s.links[String(result.productNo)] = {
          sourceNo: Number(no),
          sourceFilter: "",
          wooofName: name,
          valueMap: {},
          optionMap: {},
          note: "자동 등록",
          registered: true,
          linkedAt: nowIso(),
          linkedBy: actor?.name || ""
        };
        s.snapshot[no] = compactSource({ ...fresh, listed: s.snapshot[no]?.listed !== false }, s.snapshot[no], nowIso());
        addHistory(fresh2, {
          sourceId,
          type: "register",
          by: actor?.name || "",
          sourceNo: Number(no),
          wooofProductNo: result.productNo,
          summary: `신규 등록 (미진열): ${name}${result.warnings.length ? ` · 경고 ${result.warnings.length}건` : ""}`
        });
      });
      return result;
      } finally {
        await mutate((fresh3) => {
          const s3 = fresh3.sources[sourceId];
          if (s3?.registering?.[no]?.id === registerId) delete s3.registering[no];
        }).catch(() => {});
      }
    }
  }

  // --- 조회 ------------------------------------------------------------------

  // 메뉴 옆 빨간 점용 요약. 반영할 항목·본사 변경 알림·신상품 후보 중 가장 최근에
  // 새로 생긴 시각을 준다(화면은 마지막으로 본 시각과 비교한다).
  async function badge() {
    const state = await readState();
    let actionCount = 0;
    let noticeCount = 0;
    let candidateCount = 0;
    let latestChangeAt = "";
    const later = (at) => {
      if (at && at > latestChangeAt) latestChangeAt = at;
    };
    for (const src of Object.values(state.sources)) {
      for (const issue of src.issues || []) {
        if (!issue.action || issue.type === "source_promo") continue;
        actionCount += 1;
        later(issue.detectedAt);
      }
      for (const notice of src.notices || []) {
        noticeCount += 1;
        later(notice.at);
      }
      for (const candidate of newProductCandidates(src)) {
        candidateCount += 1;
        later(candidate.firstSeenAt);
      }
    }
    return { actionCount, noticeCount, candidateCount, latestChangeAt };
  }

  async function overview() {
    const state = await readState();
    return {
      runHoursKst: state.runHoursKst,
      sources: Object.values(state.sources).map((src) => publicSourceState(src)),
      history: state.history.slice(0, 100),
      jobs: listJobs()
    };
  }

  async function sourceDetail(sourceId) {
    const state = await readState();
    const src = requireSource(state, sourceId);
    const links = Object.entries(src.links || {}).map(([wooofNo, link]) => {
      const snap = src.snapshot[String(link.sourceNo)];
      return {
        wooofProductNo: Number(wooofNo),
        ...link,
        sourceName: snap?.name || "",
        sourceUrl: snap?.url || (src.platform === "imweb"
          ? `${src.baseUrl}/shop_view/?idx=${link.sourceNo}`
          : `${src.baseUrl}/product/detail.html?product_no=${link.sourceNo}`),
        sourcePrice: snap?.price || 0,
        sourceSoldOut: Boolean(snap?.soldOut),
        sourceMissing: Boolean(snap?.missing),
        sourceListed: snap?.listed !== false,
        thumbnail: snap?.thumbnail || "",
        issueCount: (src.issues || []).filter((issue) => String(issue.wooofProductNo) === String(wooofNo)).length
      };
    }).sort((a, b) => b.wooofProductNo - a.wooofProductNo);
    const linkedSourceNos = new Set(Object.values(src.links || {}).flatMap((link) => linkSourceNos(link).map(String)));
    const unlinked = Object.entries(src.snapshot || {})
      .filter(([no, snap]) => !linkedSourceNos.has(String(no)) && !snap.missing)
      .map(([no, snap]) => ({
        sourceNo: Number(no),
        name: snap.name,
        price: snap.price,
        soldOut: snap.soldOut,
        listed: snap.listed !== false,
        registeredAt: snap.registeredAt,
        firstSeenAt: snap.firstSeenAt || "",
        thumbnail: snap.thumbnail,
        url: snap.url,
        salePrice: snap.salePrice,
        optionNames: snap.optionNames || [],
        options: (snap.options || []).map((o) => ({ label: o.label, selling: o.selling })),
        ignored: Boolean(src.ignored?.[no]),
        allowed: Boolean(src.allowed?.[no])
      }))
      .sort((a, b) => b.sourceNo - a.sourceNo);
    return { ...publicSourceState(src), links, unlinked, history: state.history.filter((h) => h.sourceId === sourceId).slice(0, 100) };
  }

  async function searchWooof(query) {
    const text = String(query || "").trim();
    if (/^\d+$/.test(text)) {
      const product = await withCafe24((token) => api.fetchProduct(token, Number(text)));
      return product ? [summarizeWooof(product)] : [];
    }
    const list = await withCafe24((token) => api.searchProducts(token, { productName: text, limit: 30 }));
    return list.map(summarizeWooof);
  }

  // --- 스케줄 ------------------------------------------------------------------

  async function scheduleTick() {
    try {
      const state = await readState();
      for (const src of Object.values(state.sources)) {
        if (!src.enabled) continue;
        const recentlyTried = (at) => at && Date.now() - new Date(at).getTime() < 60 * 60 * 1000;
        // 재고 확인: 설정한 시각마다(기본 매일 09시).
        const stockDue = dueRunSlot(src.lastRun?.at, state.runHoursKst);
        // 방금 시도했다가 실패했으면 한 시간은 쉰다.
        if (stockDue && !recentlyTried(src.lastAttemptAt)) {
          log.log(`[product-sync] scheduled stock check for ${src.id} (slot ${stockDue})`);
          startRun(src.id, { trigger: "schedule", mode: "stock" });
        }
        // 신상품 찾기: 하루 한 번, 첫 실행 시각에.
        const scanDue = dueRunSlot(src.lastScan?.at, [Math.min(...state.runHoursKst.map(Number))]);
        if (scanDue && !recentlyTried(src.lastScanAttemptAt)) {
          log.log(`[product-sync] scheduled new-product scan for ${src.id} (slot ${scanDue})`);
          startRun(src.id, { trigger: "schedule", mode: "scan" });
        }
      }
    } catch (error) {
      log.error(`[product-sync] schedule check failed: ${error.message}`);
    }
  }

  function startSchedule() {
    if (scheduleTimer) return;
    scheduleTimer = setTimeout(() => {
      scheduleTick();
      scheduleTimer = setInterval(scheduleTick, SCHEDULE_CHECK_MS);
      scheduleTimer.unref?.();
    }, SCHEDULE_START_DELAY_MS);
    scheduleTimer.unref?.();
  }

  return {
    readState,
    overview,
    badge,
    sourceDetail,
    startRun,
    startApply,
    startRegister,
    startRegisterMany,
    dismissIssues,
    clearNotices,
    saveLink,
    saveLinks,
    linkSuggestions,
    removeLink,
    setIgnored,
    setAllowed,
    setParked,
    updateSettings,
    searchWooof,
    checkLink: async (sourceId, wooofProductNo) => {
      const state = await readState();
      return checkLink(requireSource(state, sourceId), String(Number(wooofProductNo)));
    },
    getJob,
    listJobs,
    startSchedule,
    scheduleTick,
    // 시험용
    _runStockBody: runStockBody,
    _runScanBody: runScanBody
  };
}

// 잘못 팔릴 수 있는 것(품절·삭제)이 먼저, 그다음 가격, 재입고, 확인만 할 것.
// 같은 종류 안에서는 상품끼리 모으고 옵션은 본사 순서(S, M, L…)대로.
const ISSUE_RANK = { soldout: 0, source_removed: 0, price: 1, option_price: 1, restock: 2, option_text: 2 };
export function sortIssues(issues) {
  const rank = (issue) => ISSUE_RANK[issue.type] ?? (issue.severity === "warn" ? 3 : 4);
  return issues.sort((a, b) =>
    rank(a) - rank(b) ||
    b.wooofProductNo - a.wooofProductNo ||
    (a.order ?? 999) - (b.order ?? 999) ||
    String(a.optionLabel || "").localeCompare(String(b.optionLabel || "")));
}

function summarizeWooof(product) {
  return {
    product_no: Number(product.product_no),
    product_name: product.product_name,
    price: Number(product.price) || 0,
    display: product.display,
    selling: product.selling,
    supplier_code: product.supplier_code || "",
    custom_product_code: product.custom_product_code || "",
    list_image: product.list_image || product.tiny_image || ""
  };
}

function cleanMap(value) {
  const out = {};
  if (!value || typeof value !== "object") return out;
  for (const [from, to] of Object.entries(value)) {
    const k = String(from || "").trim();
    const v = String(to || "").trim();
    if (k && v) out[k] = v;
  }
  return out;
}

export function issueTypeLabel(type) {
  return {
    soldout: "품절",
    restock: "재입고",
    price: "판매가",
    option_price: "옵션 추가금",
    option_unmatched: "본사 옵션 짝 없음",
    variant_unmatched: "우프 옵션 짝 없음",
    source_removed: "본사 삭제",
    source_unlisted: "본사 진열 중단",
    wooof_missing: "우프 상품 없음",
    source_unreadable: "본사 읽기 실패",
    filter_empty: "옵션 필터 확인",
    option_text: "옵션명"
  }[type] || type;
}
