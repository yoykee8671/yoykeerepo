#!/usr/bin/env python3
"""위탁 입고서: 위탁 거래처로 재고를 보낼 때 수량 확인용으로 주는 한 장(2026-12-13 사용자).

거래명세서와 비슷하지만 판매가 아니라 재고 이동이라 할인가·공급가·부가세는 적지 않는다.
소비자가(정가)는 참고로 적고, ?prices=0 이면 그것도 뺀다.

Spec JSON:
{ "title", "docNo", "date", "issuer": {name, businessNumber, phone, address},
  "receiver": {name, businessNumber}, "delivery": {name, address, contactName, contactPhone, zipcode},
  "showPrices": true, "lines": [{name, code, qty, consumerPrice}], "memo", "note" }
"""

import argparse
import json

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from xlsx_trim import save_trimmed

THIN = Side(style="thin", color="999999")
BOX = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
HEAD = PatternFill("solid", fgColor="E8E8E8")
B = Font(bold=True)
MONEY = "#,##0"


def cell(ws, ref, value, *, bold=False, fill=None, fmt=None, align=None, border=True):
    c = ws[ref]
    c.value = value
    if bold:
        c.font = B
    if fill:
        c.fill = fill
    if fmt:
        c.number_format = fmt
    c.alignment = Alignment(horizontal=align or "left", vertical="center", wrap_text=True)
    if border:
        c.border = BOX
    return c


def build(ws, spec):
    show = spec.get("showPrices", True)
    cols = ["No", "품목", "상품코드", "수량"] + (["소비자가", "소비자가 합계"] if show else [])
    widths = [6, 46, 18, 10, 13, 15][: len(cols)]
    for i, w in enumerate(widths):
        ws.column_dimensions["ABCDEF"[i]].width = w
    last = "ABCDEF"[len(cols) - 1]

    ws.merge_cells(f"A1:{last}1")
    c = cell(ws, "A1", spec.get("title") or "위탁 입고서", bold=True, align="center", border=False)
    c.font = Font(bold=True, size=18)
    ws.row_dimensions[1].height = 34
    ws.merge_cells(f"A2:{last}2")
    cell(ws, "A2", f"문서번호 {spec.get('docNo') or ''}   ·   일자 {spec.get('date') or ''}", align="center", border=False)

    iss, rcv, dlv = spec.get("issuer") or {}, spec.get("receiver") or {}, spec.get("delivery") or {}
    rows = [
        ("보내는 곳", f"{iss.get('name') or ''}{' (' + iss['businessNumber'] + ')' if iss.get('businessNumber') else ''}"),
        ("받는 곳", f"{rcv.get('name') or ''}{' (' + rcv['businessNumber'] + ')' if rcv.get('businessNumber') else ''}"),
        ("입고처", " ".join(x for x in [dlv.get("name"), f"({dlv['zipcode']})" if dlv.get("zipcode") else "", dlv.get("address")] if x)),
        ("담당·연락처", " · ".join(x for x in [dlv.get("contactName"), dlv.get("contactPhone")] if x)),
    ]
    r = 4
    for label, value in rows:
        cell(ws, f"A{r}", label, bold=True, fill=HEAD)
        ws.merge_cells(f"B{r}:{last}{r}")
        cell(ws, f"B{r}", value)
        for col in "CDEF"[: len(cols) - 2]:
            ws[f"{col}{r}"].border = BOX
        r += 1

    r += 1
    head = r
    for i, label in enumerate(cols):
        cell(ws, f"{'ABCDEF'[i]}{r}", label, bold=True, fill=HEAD, align="center")
    lines = spec.get("lines") or []
    for n, line in enumerate(lines, start=1):
        r += 1
        cell(ws, f"A{r}", n, align="center")
        cell(ws, f"B{r}", line.get("name") or "")
        cell(ws, f"C{r}", line.get("code") or "", align="center")
        cell(ws, f"D{r}", line.get("qty") or 0, fmt=MONEY, align="right")
        if show:
            cell(ws, f"E{r}", line.get("consumerPrice") or 0, fmt=MONEY, align="right")
            cell(ws, f"F{r}", f"=D{r}*E{r}", fmt=MONEY, align="right")
    r += 1
    first, end = head + 1, r - 1
    cell(ws, f"A{r}", "", fill=HEAD)
    cell(ws, f"B{r}", "합계", bold=True, fill=HEAD, align="center")
    cell(ws, f"C{r}", "", fill=HEAD)
    cell(ws, f"D{r}", f"=SUM(D{first}:D{end})" if lines else 0, bold=True, fill=HEAD, fmt=MONEY, align="right")
    if show:
        cell(ws, f"E{r}", "", fill=HEAD)
        cell(ws, f"F{r}", f"=SUM(F{first}:F{end})" if lines else 0, bold=True, fill=HEAD, fmt=MONEY, align="right")

    r += 2
    for text in [spec.get("note"), f"메모: {spec['memo']}" if spec.get("memo") else "", "※ 위 수량대로 입고되었음을 확인합니다.   확인자:                 (서명)"]:
        if not text:
            continue
        ws.merge_cells(f"A{r}:{last}{r}")
        cell(ws, f"A{r}", text, border=False)
        ws.row_dimensions[r].height = 22
        r += 1

    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.sheet_properties.pageSetUpPr.fitToPage = True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    args = ap.parse_args()
    with open(args.input, encoding="utf-8") as f:
        spec = json.load(f)
    wb = Workbook()
    ws = wb.active
    ws.title = "위탁 입고서"
    build(ws, spec)
    save_trimmed(wb, args.output)
    print(json.dumps({"ok": True}))


if __name__ == "__main__":
    main()
