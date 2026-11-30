// 우프 가격 기준 (docs/price-model.md) — 카페24 소비자가·판매가·공급가가 ERP 규칙과 맞는지 판단하는 순수 함수.
//
//   소비자가(retail_price) = 정가
//   판매가(price)          = 상시판매가 (본사 할인을 따라가는 동안만 할인가)
//   혜택                    = 우프 자체 기간할인 (읽기만)
//   공급가(supply_price)   = 단가표 공급가 / 판매가×(1−계약 수수료율) / 회원가
//
// 카페24 공급가 칸은 '참고용'이지만 주문서마다 그 시점 값이 찍혀 입금요청 초안의 공급가(unitSupplyPrice)로
// 들어온다. 그래서 수수료 브랜드도 공급가를 규칙대로 채워 두면 주문 단위 마진·정산 대조가 같은 숫자로 맞는다.

const COMMISSION_TYPES = new Set(["prepay_fee", "prepay_debt", "consignment"]);

export function money(value) {
  const n = Math.round(Number(String(value ?? "").replace(/,/g, "")));
  return Number.isFinite(n) ? n : 0;
}

// 브랜드(그날 유효한 계약 규칙이 반영된 사본)를 받아 공급가를 어디서 정하는지 돌려준다.
//   { kind: "commission", rate }  판매가 × (1 − rate/100)
//   { kind: "catalog" }           단가표 공급가 (상품 매칭으로 찾는다)
//   { kind: "member" }            본사 회원가 (상품동기화가 맞춘다 — 테일릿)
//   { kind: "manual" }            공급가형(prepay_supply) — 입금액 = 공급가 합계라 상품마다 정확히 적어야 함
//   { kind: "open" }              수수료율 0 인 선입금 등 — 카페24 공급가가 입금액에 영향 없음(점검·차단 안 함)
//   { kind: "none" }              pay 브랜드가 없음
export function supplyRuleFor(brand) {
  if (!brand) return { kind: "none" };
  const type = brand.settlementType || "prepay_fee";
  if (brand.priceBasis === "catalog") return { kind: "catalog" };
  if (type === "direct_purchase") return { kind: "member" };
  const rate = Number(brand.commissionRate || 0);
  if (COMMISSION_TYPES.has(type) && rate > 0 && rate < 100) return { kind: "commission", rate };
  if (type === "prepay_supply") return { kind: "manual" };
  return { kind: "open" };
}

export function commissionSupply(price, rate) {
  return Math.round(money(price) * (1 - Number(rate) / 100));
}

// 카페24 공급가를 한 번에 맞출 수 있는지 판단할 때의 허용 오차(원). 수수료 계산 반올림 차이만 넘긴다.
const SUPPLY_TOLERANCE = 10;

// 상품 하나 점검. product = 카페24 상품(price/retail_price/supply_price 문자열 그대로),
// rule = supplyRuleFor(), catalog = 단가표 기대값 { retail, price, supply } (상품 매칭이 있을 때만),
// benefitPrice = 혜택이 반영된 표시가(없으면 0).
export function auditProduct({ product, rule, catalog = null, benefitPrice = 0 }) {
  const price = money(product.price);
  const retail = money(product.retail_price);
  const supply = money(product.supply_price);
  const flags = [];
  const fix = {};
  const expected = {};

  // 소비자가
  if (catalog?.retail) {
    expected.retail = catalog.retail;
    if (retail !== catalog.retail) {
      flags.push({ field: "retail", code: "retail_catalog", text: `소비자가가 단가표 정가(${catalog.retail.toLocaleString("ko-KR")}원)와 다름` });
      fix.retail_price = catalog.retail;
    }
  } else if (!retail) {
    flags.push({ field: "retail", code: "retail_empty", text: "소비자가 비어 있음" });
  } else if (retail < price) {
    flags.push({ field: "retail", code: "retail_below", text: "소비자가가 판매가보다 낮음" });
  }

  // 판매가 (단가표 브랜드만 기대값이 있다 — 나머지는 상품동기화의 기준 판매가가 맡는다)
  if (catalog?.price) {
    expected.price = catalog.price;
    if (price !== catalog.price) flags.push({ field: "price", code: "price_catalog", text: `판매가가 단가표 현재 판매가(${catalog.price.toLocaleString("ko-KR")}원)와 다름` });
  }

  // 공급가
  if (rule.kind === "commission") {
    const want = commissionSupply(price, rule.rate);
    expected.supply = want;
    if (Math.abs(supply - want) > SUPPLY_TOLERANCE) {
      const unset = !supply || supply === price;
      flags.push({
        field: "supply",
        code: unset ? "supply_unset" : "supply_differs",
        text: unset ? `공급가 미입력(=판매가) — 수수료 ${rule.rate}% 기준 ${want.toLocaleString("ko-KR")}원`
          : `공급가가 수수료 ${rule.rate}% 기준(${want.toLocaleString("ko-KR")}원)과 다름 — 개별 공급가인지 확인`
      });
      fix.supply_price = want;
    }
  } else if (rule.kind === "catalog") {
    if (catalog?.supply) {
      expected.supply = catalog.supply;
      if (Math.abs(supply - catalog.supply) > SUPPLY_TOLERANCE) {
        flags.push({ field: "supply", code: "supply_catalog", text: `공급가가 단가표 공급가(${catalog.supply.toLocaleString("ko-KR")}원)와 다름` });
        fix.supply_price = catalog.supply;
      }
    } else if (!catalog) {
      flags.push({ field: "supply", code: "catalog_unlinked", text: "단가표 상품 매칭 없음" });
    }
  } else if (rule.kind === "manual" && (!supply || supply === price)) {
    flags.push({ field: "supply", code: "supply_manual_unset", text: "공급가 미입력(=판매가) — 이 브랜드는 상품마다 공급가를 직접 적어야 함" });
  } else if (rule.kind === "none") {
    flags.push({ field: "brand", code: "brand_missing", text: "이 공급사 코드에 연결된 pay 브랜드 없음" });
  }

  const benefit = money(benefitPrice);
  const onBenefit = benefit > 0 && benefit < price;
  return { price, retail, supply, benefit: onBenefit ? benefit : 0, expected, flags, fix };
}
