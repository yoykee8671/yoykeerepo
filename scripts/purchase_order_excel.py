#!/usr/bin/env python3
"""Generate a trade document xlsx (발주서/거래명세서/청구서/견적서) from a JSON spec.

Spec JSON, exactly as built by the `GET /api/purchase-orders/:id/excel`
route in server.js:
{
  "docType": "purchase_order",  # | statement | invoice | quote
  "docNo": "PO-20260928-001",
  "orderDate": "2026-09-28",
  "dueDate": "2026-10-05",   # 양식별로 납기일 / 유효기간 / 지급기일
  "issuer": {"businessName","businessNumber","representativeName","address","invoiceEmail","bankInfo"},
  "partner": {"name","businessName","businessNumber","representativeName","address",
              "contactName","contactEmail","invoiceEmail"},  # {} if the partner record
                                                              # was deleted
  "lineItems": [{"itemCode","itemName","spec","consumerPrice","quantity",
                 "unitPrice","grossUnitPrice","totalPrice"}, ...],
  "priceMode": "supply",  # | "gross" -- 단가 칸에 공급가(부가세 별도)를 쓸지
                          # 부가세 포함가를 쓸지. 생략하면 supply(현행과 동일).
  "deliveryPlace": {"name","address","contactName","contactPhone","note"},  # all optional
  "subtotal": 0, "vat": 0, "total": 0,   # not used for display -- trade_doc_common
                                          # recomputes these as live Excel formulas from
                                          # lineItems, which is always equal to these
                                          # server-computed values (same formula) but
                                          # verifiable/editable in the workbook itself
  "note": "..."
}
"""

import argparse
import json

from openpyxl import Workbook

from trade_doc_common import DOC_CONFIGS, render
from xlsx_trim import save_trimmed


def _prepare_spec(spec):
    """Derive the flat fields trade_doc_common.DOC_CONFIGS references
    (dotted paths only reach real dict keys, never computed values) from
    the richer objects server.js actually sends."""
    partner = spec.setdefault("partner", {})
    # 거래처의 공식 상호가 없으면(등록 시 생략 가능) 화면에서 쓰던 내부
    # 표시명(name)으로 대체한다 -- 발주서에 수신처가 빈칸으로 나가면 안 된다.
    partner["displayName"] = partner.get("businessName") or partner.get("name") or ""
    partner["contactLine"] = " ".join(
        x for x in [partner.get("contactName"), partner.get("contactEmail")] if x
    )
    # deliveryPlace stays structured -- trade_doc_common renders it as its
    # own bordered block (one labeled row per field), not a joined line.
    return spec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    args = ap.parse_args()

    with open(args.input, encoding="utf-8") as f:
        spec = json.load(f)
    _prepare_spec(spec)

    doc_type = spec.get("docType") or "purchase_order"
    if doc_type not in DOC_CONFIGS:
        doc_type = "purchase_order"

    wb = Workbook()
    ws = wb.active
    # 시트 이름은 양식 제목에서 자간용 공백을 뺀 것 (발  주  서 -> 발주서)
    ws.title = DOC_CONFIGS[doc_type]["title"].replace(" ", "")
    render(ws, doc_type, spec)
    save_trimmed(wb, args.output)
    print(json.dumps({"ok": True, "lineCount": len(spec.get("lineItems", []))}))


if __name__ == "__main__":
    main()
