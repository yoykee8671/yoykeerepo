// 가격 점검 (docs/price-model.md §3-5): 진열·판매 중인 우프 상품 전부를 브랜드 규칙과 맞춰 본다.
//   - 읽기: 카페24 상품 목록(가격 칸) + 혜택 적용가 + pay 브랜드 규칙 + 단가표(상품 매칭)
//   - 쓰기: 직원이 고른 상품의 공급가·소비자가만. 판매가는 건드리지 않는다(판매가는 상품동기화가 맡는다).
//     카페24 '판매가 자동 계산' 설정은 지금 권한으로 읽을 수 없어서, 쓴 뒤 다시 읽어 판매가가 그대로인지
//     확인하고, 바뀌었으면 즉시 되돌리고 나머지를 멈춘다.
import { auditProduct, supplyRuleFor, money } from "./price-model.mjs";

// 공급사 코드 → 브랜드 규칙. 같은 코드에 브랜드가 여럿이면(온라인/B2B) 수수료 규칙이 있는 쪽을 쓴다.
export function brandRuleIndex(brands, effectiveBrand, today) {
  const byCode = new Map();
  for (const brand of brands || []) {
    if (brand.status === "deleted" || brand.isActive === false || brand.type === "reference") continue;
    const code = String(brand.cafe24Supplier || "").trim().toUpperCase();
    if (!code) continue;
    const eff = effectiveBrand ? effectiveBrand(brand, today) : brand;
    const rule = supplyRuleFor(eff);
    const prev = byCode.get(code);
    const all = [...(prev?.all || []), eff];
    if (!prev || (prev.rule.kind !== "commission" && rule.kind === "commission")) {
      byCode.set(code, { brand, rule, names: [...(prev?.names || []), brand.name], all });
    } else {
      prev.names.push(brand.name);
      prev.all = all;
    }
  }
  for (const hit of byCode.values()) hit.supplyHold = supplyHoldReason(hit.all);
  return byCode;
}

// 카페24 공급가를 일괄로 바꾸면 입금액이 달라지는 브랜드는 공급가 맞추기를 보류한다(가격 점검은 표시만).
//   - 배송비 기준이 '공급가'인 브랜드: 공급가가 내려가면 무료배송 기준 아래로 떨어져 배송비가 붙는다.
//   - 공급가형(prepay_supply): 입금액 = 공급가 합계.
//   - 한 공급사 코드에 정산 방식이 다른 브랜드가 둘 이상(온라인/B2B): 카페24 공급가는 상품당 하나뿐이다.
export function supplyHoldReason(brands) {
  const list = brands || [];
  const bySupply = list.find((b) => b.shippingThresholdBase === "supply");
  if (bySupply) return `${bySupply.name}: 배송비 무료 기준이 공급가라 공급가를 바꾸면 입금 배송비가 달라질 수 있음`;
  const supplyType = list.find((b) => b.settlementType === "prepay_supply");
  if (supplyType) return `${supplyType.name}: 공급가형이라 공급가 합계가 곧 입금액`;
  const kinds = new Set(list.map((b) => `${b.settlementType || ""}:${Number(b.commissionRate || 0)}`));
  if (kinds.size > 1) return `같은 공급사 코드에 정산 조건이 다른 브랜드가 ${list.length}개(${list.map((b) => b.name).join(", ")})`;
  return "";
}

// 단가표 기대값: 상품 매칭(productLinks)으로 이어진 단가표 줄에서. 옵션마다 값이 다르면 상품 단위로는 판단하지 않는다.
export function catalogExpectation(links, entriesByCode) {
  const values = [];
  for (const link of links) {
    const entry = entriesByCode.get(link.entryCode);
    if (!entry) continue;
    const qty = Math.max(1, Number(link.qty) || 1);
    values.push({
      retail: money(entry.originalPrice || entry.consumerPrice) * qty,
      price: money(entry.currentSalePrice || entry.salePrice) * qty,
      supply: money(entry.supplyPrice) * qty
    });
  }
  if (!values.length) return null;
  const same = values.every((v) => v.retail === values[0].retail && v.price === values[0].price && v.supply === values[0].supply);
  return same ? values[0] : { multi: true };
}

// syncedCodes: 상품동기화로 본사 정가를 읽는 공급사 코드 — 이 브랜드들의 소비자가는 상품동기화가 본사 정가로 맞춘다
//   (기준 하나: 본사 정가 → 카페24 소비자가). 가격 점검은 단가표와 다를 때 '단가표를 고칠 일'로만 알린다.
// follows: 우프 상품번호 → 본사 할인 따라가기 기록(혜택과 겹치는지 본다).
// memberCodes: 회원가 사이트(테일릿 등) 공급사 코드 — 공급가 = 본사 회원가를 상품동기화가 맞추므로 수수료 규칙으로 덮지 않는다.
export function buildAudit({ products, discounts, brands, effectiveBrand, today, links = [], catalogFor, syncedCodes = [], memberCodes = [], follows = new Map() }) {
  const synced = new Set((syncedCodes || []).map((c) => String(c || "").trim().toUpperCase()).filter(Boolean));
  const members = new Set((memberCodes || []).map((c) => String(c || "").trim().toUpperCase()).filter(Boolean));
  const rules = brandRuleIndex(brands, effectiveBrand, today);
  const benefitBy = new Map((discounts || []).map((d) => [Number(d.productNo), d]));
  const linksByProduct = new Map();
  for (const link of links) {
    if (link.status !== "linked" || !link.entryCode) continue;
    const key = Number(link.productNo);
    if (!linksByProduct.has(key)) linksByProduct.set(key, []);
    linksByProduct.get(key).push(link);
  }
  const groups = new Map();
  for (const product of products || []) {
    const code = String(product.supplier_code || "").trim().toUpperCase();
    const hit = rules.get(code) || null;
    const rule = hit && members.has(code) ? { kind: "member" } : hit?.rule || { kind: "none" };
    let catalog = null;
    if (rule.kind === "catalog") {
      const mine = linksByProduct.get(Number(product.product_no)) || [];
      catalog = mine.length ? catalogExpectation(mine, catalogFor(hit.brand.id)) : null;
    }
    const d = benefitBy.get(Number(product.product_no));
    const shown = d ? Math.min(...[d.pcDiscountPrice, d.mobileDiscountPrice].map(Number).filter((n) => n > 0), Infinity) : 0;
    const result = auditProduct({ product, rule, catalog: catalog?.multi ? null : catalog, benefitPrice: Number.isFinite(shown) ? shown : 0 });
    if (catalog?.multi) result.flags.push({ field: "supply", code: "catalog_multi", text: "옵션마다 단가표 값이 달라 상품 단위로 판단하지 않음" });
    if (synced.has(code) && result.fix.retail_price !== undefined) {
      delete result.fix.retail_price;
      const f = result.flags.find((x) => x.code === "retail_catalog");
      if (f) f.text += " — 소비자가는 상품동기화가 본사 정가로 맞추니, 다르면 단가표 정가를 확인";
    }
    if (hit?.supplyHold && result.fix.supply_price !== undefined) {
      delete result.fix.supply_price;
      result.hold = hit.supplyHold;
    }
    const follow = follows.get(Number(product.product_no));
    if (follow) {
      result.follow = { sale: follow.sale, original: follow.original, at: follow.at };
      // 따라가는 동안 판매가·공급가는 상품동기화가 관리한다(끝나면 원래 값으로 되돌림) — 여기서 따로 고치지 않는다.
      if (result.fix.supply_price !== undefined) {
        delete result.fix.supply_price;
        result.hold = "본사 할인 따라가는 중 — 상품동기화가 관리";
      }
      if (result.benefit) result.flags.push({ field: "price", code: "double_discount", text: `본사 할인을 판매가로 따라가는 중인데 카페24 혜택도 걸려 있음(이중 할인, 표시가 ${result.benefit.toLocaleString("ko-KR")}원)` });
    }
    const key = code || "(없음)";
    if (!groups.has(key)) {
      groups.set(key, {
        supplierCode: key,
        brandId: hit?.brand?.id || "",
        brandName: hit ? hit.names.join(" / ") : "",
        settlementType: hit?.brand?.settlementType || "",
        supplyHold: hit?.supplyHold || "",
        synced: synced.has(code),
        rule,
        total: 0,
        flagged: 0,
        fixable: 0,
        benefit: 0,
        rows: []
      });
    }
    const g = groups.get(key);
    g.total++;
    if (result.benefit) g.benefit++;
    if (result.flags.length) g.flagged++;
    if (Object.keys(result.fix).length) g.fixable++;
    if (result.flags.length || result.benefit) {
      g.rows.push({
        productNo: Number(product.product_no),
        name: product.product_name || "",
        taxType: product.tax_type || "",
        ...result
      });
    }
  }
  const list = [...groups.values()].sort((a, b) => b.flagged - a.flagged || b.total - a.total);
  for (const g of list) g.rows.sort((a, b) => b.flags.length - a.flags.length || a.productNo - b.productNo);
  return {
    total: list.reduce((s, g) => s + g.total, 0),
    flagged: list.reduce((s, g) => s + g.flagged, 0),
    benefit: list.reduce((s, g) => s + g.benefit, 0),
    groups: list
  };
}

// 직원이 고른 수정이 지금도 유효한지: 다시 계산한 fix 값과 같을 때만 쓴다.
export function confirmFix(wanted, recomputed) {
  const out = {};
  for (const field of ["supply_price", "retail_price"]) {
    if (wanted[field] === undefined) continue;
    if (recomputed.fix[field] !== undefined && money(recomputed.fix[field]) === money(wanted[field])) out[field] = money(wanted[field]);
  }
  return out;
}

export function createPriceAudit({ withCafe24, api, readDb, listLinks, catalogFor, effectiveBrand, today, syncInfo = async () => ({ codes: [], follows: new Map() }), log = console }) {
  let last = null;
  let job = null;

  function publicJob() {
    return job ? { ...job } : null;
  }

  async function run(actorName) {
    if (job?.status === "running") {
      if (job.kind === "run") return publicJob();
      throw Object.assign(new Error("반영이 진행 중입니다. 끝난 뒤 다시 점검하세요."), { status: 409 });
    }
    job = { id: `pa_${Date.now()}`, kind: "run", status: "running", message: "카페24 상품 읽는 중", startedAt: new Date().toISOString(), by: actorName };
    (async () => {
      try {
        const products = await withCafe24((token) => api.listLiveProducts(token, { onPage: (n) => { job.message = `카페24 상품 ${n}개 읽음`; } }));
        job.message = `혜택 적용가 확인 중 (${products.length}개)`;
        const discounts = await withCafe24((token) => api.fetchDiscountPrices(token, products.map((p) => p.product_no)));
        const db = await readDb();
        const links = await listLinks();
        const info = await syncInfo();
        const audit = buildAudit({ products, discounts, brands: db.brands, effectiveBrand, today: today(), links, catalogFor: (brandId) => catalogFor(db, brandId), syncedCodes: info.codes, memberCodes: info.memberCodes || [], follows: info.follows });
        last = { at: new Date().toISOString(), by: actorName, ...audit };
        job = { ...job, status: "done", message: `${audit.total}개 점검 · 확인 필요 ${audit.flagged}개`, finishedAt: new Date().toISOString() };
      } catch (error) {
        log.error?.(`[price-audit] ${error.message}`);
        job = { ...job, status: "failed", message: error.message, finishedAt: new Date().toISOString() };
      }
    })();
    return publicJob();
  }

  // items: [{ productNo, fix: { supply_price?, retail_price? } }]
  async function apply(items, actorName, onAudit) {
    if (job?.status === "running") throw Object.assign(new Error("다른 점검·반영이 진행 중입니다. 끝난 뒤 다시 누르세요."), { status: 409 });
    const picked = (items || []).filter((i) => Number(i.productNo) > 0 && i.fix && typeof i.fix === "object").slice(0, 500);
    if (!picked.length) throw Object.assign(new Error("반영할 상품을 고르세요."), { status: 400 });
    job = { id: `pa_${Date.now()}`, kind: "apply", status: "running", message: "다시 읽는 중", startedAt: new Date().toISOString(), by: actorName, progress: { done: 0, total: picked.length } };
    (async () => {
      const applied = [];
      const skipped = [];
      const failed = [];
      let stopped = "";
      // 감사 기록은 20개마다 남긴다 — 도중에 서버가 다시 시작돼도 이미 쓴 카페24 변경은 기록에 있다.
      let logged = 0;
      const flushAudit = async () => {
        if (applied.length <= logged) return;
        const batch = applied.slice(logged);
        logged = applied.length;
        try { await onAudit?.(batch); } catch (error) { log.error?.(`[price-audit] audit log ${error.message}`); }
      };
      try {
        const db = await readDb();
        const links = await listLinks();
        const nos = picked.map((i) => Number(i.productNo));
        const fresh = new Map((await withCafe24((token) => api.fetchProductsWithVariants(token, nos))).map((p) => [Number(p.product_no), p]));
        const info = await syncInfo();
        const check = buildAudit({ products: [...fresh.values()], discounts: [], brands: db.brands, effectiveBrand, today: today(), links, catalogFor: (brandId) => catalogFor(db, brandId), syncedCodes: info.codes, memberCodes: info.memberCodes || [], follows: info.follows });
        const rowBy = new Map();
        for (const g of check.groups) for (const r of g.rows) rowBy.set(r.productNo, r);
        for (const item of picked) {
          const no = Number(item.productNo);
          job.progress = { done: applied.length + skipped.length + failed.length, total: picked.length };
          job.message = `우프 ${no} 반영 중`;
          const before = fresh.get(no);
          const row = rowBy.get(no);
          const patch = row ? confirmFix(item.fix, row) : {};
          if (!before || !Object.keys(patch).length) {
            skipped.push({ productNo: no, reason: !before ? "우프 상품을 읽지 못함" : "그사이 값이 바뀌었거나 이미 맞음" });
            continue;
          }
          try {
            await withCafe24((token) => api.updateProduct(token, no, patch));
            const after = await withCafe24((token) => api.fetchProduct(token, no));
            if (money(after?.price) !== money(before.price)) {
              // 카페24가 공급가로 판매가를 다시 계산한 경우 — 즉시 되돌리고 멈춘다.
              await withCafe24((token) => api.updateProduct(token, no, { price: money(before.price), supply_price: money(before.supply_price), retail_price: money(before.retail_price) }));
              failed.push({ productNo: no, error: `판매가가 ${money(before.price)} → ${money(after?.price)}로 바뀌어 되돌렸습니다(카페24 판매가 자동 계산 설정 확인 필요).` });
              stopped = "판매가가 같이 바뀌어 반영을 멈췄습니다.";
              break;
            }
            applied.push({ productNo: no, name: row.name, before: { supply_price: money(before.supply_price), retail_price: money(before.retail_price) }, after: patch });
            if (applied.length - logged >= 20) await flushAudit();
          } catch (error) {
            failed.push({ productNo: no, error: error.message });
          }
        }
        await flushAudit();
        if (applied.length) {
          // 점검 결과에서 반영한 상품의 값을 바로 고쳐 둔다(다시 점검하지 않아도 목록이 맞게).
          if (last) {
            const done = new Map(applied.map((a) => [a.productNo, a.after]));
            for (const g of last.groups) {
              g.rows = g.rows.map((r) => {
                const patch = done.get(r.productNo);
                if (!patch) return r;
                const fixedFields = new Set(Object.keys(patch).map((k) => (k === "supply_price" ? "supply" : "retail")));
                const flags = r.flags.filter((f) => !fixedFields.has(f.field));
                const fix = { ...r.fix };
                for (const k of Object.keys(patch)) delete fix[k];
                return { ...r, supply: patch.supply_price ?? r.supply, retail: patch.retail_price ?? r.retail, flags, fix, appliedAt: new Date().toISOString() };
              });
              g.flagged = g.rows.filter((r) => r.flags.length).length;
              g.fixable = g.rows.filter((r) => Object.keys(r.fix || {}).length).length;
            }
            last.flagged = last.groups.reduce((sum, g) => sum + g.flagged, 0);
          }
        }
        job = { ...job, status: "done", result: { applied, skipped, failed, stopped }, message: `반영 ${applied.length} · 건너뜀 ${skipped.length} · 실패 ${failed.length}${stopped ? ` · ${stopped}` : ""}`, finishedAt: new Date().toISOString() };
      } catch (error) {
        log.error?.(`[price-audit] apply ${error.message}`);
        await flushAudit();
        job = { ...job, status: "failed", message: error.message, result: { applied, skipped, failed }, finishedAt: new Date().toISOString() };
      }
    })();
    return publicJob();
  }

  return {
    state: () => ({ job: publicJob(), result: last }),
    run,
    apply
  };
}
