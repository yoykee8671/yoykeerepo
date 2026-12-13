"""내려받는 엑셀의 '내용이 끝난 뒤' 남는 빈 서식을 지운다.

은행 양식(hnb_multitrns.xlsx)에는 G열부터 마지막 열(XFD, 16384)까지 통째로 서식이
걸려 있어서, 은행 업로드가 그 빈 열을 다 읽느라 아주 느렸다(2026-11-30 사용자 확인 —
빈 셀을 지우면 바로 올라감). ERP에서 만드는 모든 엑셀은 저장 직전에 이걸 거친다.

- 내용 범위 = 값이 있거나, 테두리·채우기가 보이거나, 병합된 칸의 맨 끝까지.
- 그 범위 밖의 칸, 행 높이·서식, 열 너비·서식(16384열까지 걸친 것 포함)을 지운다.
- 범위 안의 빈 칸(중간의 빈 행·열)은 건드리지 않는다.
"""
import os

from openpyxl.cell.cell import MergedCell
from openpyxl.utils import column_index_from_string

SIDES = ("left", "right", "top", "bottom")


def _visible(cell):
    if cell.value is not None and cell.value != "":
        return True
    border = cell.border
    if border is not None and any(getattr(getattr(border, side), "style", None) for side in SIDES):
        return True
    fill = cell.fill
    return fill is not None and fill.fill_type not in (None, "none")


def trim_sheet(ws):
    if not hasattr(ws, "_cells"):  # 차트 시트 등
        return
    max_row = max_col = 0
    for cell in ws._cells.values():
        if isinstance(cell, MergedCell) or not _visible(cell):
            continue
        max_row = max(max_row, cell.row)
        max_col = max(max_col, cell.column)
    for rng in ws.merged_cells.ranges:
        max_row = max(max_row, rng.max_row)
        max_col = max(max_col, rng.max_col)
    if not max_row:
        return
    for key in [k for k in ws._cells if k[0] > max_row or k[1] > max_col]:
        del ws._cells[key]
    for r in [r for r in ws.row_dimensions if r > max_row]:
        del ws.row_dimensions[r]
    for key, dim in list(ws.column_dimensions.items()):
        lo = dim.min or column_index_from_string(key)
        hi = dim.max or lo
        if lo > max_col:
            del ws.column_dimensions[key]
        elif hi > max_col:
            dim.max = max_col


def put_raw(ws, row, column, value):
    """올린 원본(판매처 파일 등)의 값을 그대로 적는다. '=' 로 시작하는 글자
    (예: '=======이하여백=======')는 계산식이 아니라 글자로 둔다 — 계산식으로 저장하면
    엑셀이 '읽을 수 없는 내용'이라며 복구를 묻는다(2026-12-13 픽키 10월 정산서)."""
    cell = ws.cell(row=row, column=column, value=value)
    if isinstance(value, str) and value.startswith("="):
        cell.data_type = "s"
    return cell


def save_trimmed(wb, path):
    # XLSX_TRIM=off: 비교 시험용(자르기 전 파일).
    if os.environ.get("XLSX_TRIM") == "off":
        wb.save(path)
        return
    for ws in wb.worksheets:
        trim_sheet(ws)
    wb.save(path)
