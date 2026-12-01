"""Shared design system for wooofpay trade documents (발주서/견적서/거래명세서).

Architecture, per doc-style-ref.png and docs/erp reference material:

  compute_layout(item_count, info_rows, notes_rows)  -- the ONE place that
                                   maps every dynamic section to a row
                                   number. Nothing else in this module (or
                                   the three CLI scripts) hardcodes a row
                                   offset.
  apply_template(ws, ...)      -- "template" phase: draws every static
                                   piece of chrome (borders, fills, column
                                   widths, section labels, table header,
                                   footer labels) but writes NO transaction
                                   data.
  write_values(ws, ...)        -- "data" phase: writes the actual values
                                   and formulas into the cells the template
                                   phase laid out, then widens/heightens
                                   whatever cells the actual content needs
                                   more room than the static defaults give.

A doc-type's shape (which info-block fields it shows, its title, its
closing verb) is declared once in DOC_CONFIGS and read by both phases, so
발주서/견적서/거래명세서 share one code path and one look.

No logo: real content is free-text and unpredictable in length (item
names, specs, notes, delivery-place lines, addresses), so every section
that holds free text sizes itself to what was actually written rather
than assuming a fixed line count -- a cramped fixed box just moves the
"where did the text get clipped" problem from column width to row height.
"""

import math
import re

from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter


def _round_half_up(value):
    """Excel의 ROUND(), JS의 Math.round()와 같은 반올림(0.5는 올림).
    파이썬 내장 round()는 은행가 반올림(0.5를 짝수로)이라 454.5 -> 454처럼
    서버(JS)·엑셀 수식과 1원이 어긋난다 — 금액 계산은 전부 이걸 쓴다."""
    return int(math.floor(value + 0.5))

# ---------------------------------------------------------------------------
# Style constants (colors, fonts, borders) -- shared by all three documents.
# ---------------------------------------------------------------------------

FONT_NAME = "맑은 고딕"

CHARCOAL = "4D4D4D"        # table header / notes label bar background
CHARCOAL_TEXT = "FFFFFF"
LABEL_GRAY = "808080"      # info-block field labels
BORDER_GRAY = "BFBFBF"     # thin hairline borders throughout
AMOUNT_TINT = "DCE6F1"     # light-blue band over the amount column
TOTAL_TINT = "DCE6F1"      # grand-total row / amount-in-words bar

_THIN = Side(style="thin", color=BORDER_GRAY)
# 납품장소 블록 전용 -- 그 블록만 "굵은 선 전체 테두리"로 둘러서 눈에 띄게
# 한다(참고 실물 발주서에서 형광 하이라이트가 하던 역할).
_MEDIUM = Side(style="medium", color="1A1A1A")
BORDER_THIN_BOTTOM = Border(bottom=_THIN)
BORDER_THIN_RIGHT = Border(right=_THIN)
BORDER_BOX = Border(top=_THIN, bottom=_THIN, left=_THIN, right=_THIN)
BORDER_TOP_BOTTOM = Border(top=_THIN, bottom=_THIN)

FONT_ISSUER_NAME = Font(name=FONT_NAME, size=15, bold=True)
FONT_TITLE = Font(name=FONT_NAME, size=24, bold=True)
FONT_DOC_NO = Font(name=FONT_NAME, size=8, color=LABEL_GRAY)
FONT_SECTION_LABEL = Font(name=FONT_NAME, size=9, bold=True)
FONT_FIELD_LABEL = Font(name=FONT_NAME, size=9, color=LABEL_GRAY)
FONT_FIELD_VALUE = Font(name=FONT_NAME, size=9)
FONT_FIELD_VALUE_BOLD = Font(name=FONT_NAME, size=9, bold=True)
FONT_TABLE_HEADER = Font(name=FONT_NAME, size=9, bold=True, color=CHARCOAL_TEXT)
FONT_TABLE_CELL = Font(name=FONT_NAME, size=9)
FONT_NOTES_LABEL = Font(name=FONT_NAME, size=9, bold=True, color=CHARCOAL_TEXT)
FONT_NOTES_BODY = Font(name=FONT_NAME, size=9)
FONT_TOTAL_LABEL = Font(name=FONT_NAME, size=9)
FONT_TOTAL_VALUE = Font(name=FONT_NAME, size=9)
FONT_GRAND_TOTAL_LABEL = Font(name=FONT_NAME, size=10, bold=True)
FONT_GRAND_TOTAL_VALUE = Font(name=FONT_NAME, size=10, bold=True)
FONT_WORDS_BAR = Font(name=FONT_NAME, size=9, bold=True)
FONT_CLOSING = Font(name=FONT_NAME, size=10)

FILL_CHARCOAL = PatternFill("solid", fgColor=CHARCOAL)
FILL_AMOUNT_TINT = PatternFill("solid", fgColor=AMOUNT_TINT)
FILL_TOTAL_TINT = PatternFill("solid", fgColor=TOTAL_TINT)

CENTER = Alignment(horizontal="center", vertical="center", wrap_text=True)
LEFT = Alignment(horizontal="left", vertical="center")
LEFT_WRAP = Alignment(horizontal="left", vertical="center", wrap_text=True)
RIGHT = Alignment(horizontal="right", vertical="center")
LEFT_TOP = Alignment(horizontal="left", vertical="top", wrap_text=True)

# 양수;음수;0 — 차감 줄(음수)도 -1,000 처럼 보이게(예전엔 음수 칸이 비어 빈칸으로 나왔다).
MONEY_FMT = "#,##0;-#,##0;\"-\""
QTY_FMT = "#,##0;-#,##0;\"-\""

# 8-column item table shared by every document:
# 순번·상품코드·품목명·규격·소비자정가·수량·단가·공급가합계.
# "단가"는 개당 금액, "공급가합계"는 그 줄의 합(단가 x 수량)이다. 단가가
# 부가세 별도(공급가)인지 포함인지는 문서의 priceMode가 정한다 -- 생산처는
# 보통 공급가 기준(supply), 제품가에 부가세가 포함된 업체는 포함 기준(gross).
TABLE_HEADERS = ["순번", "상품코드", "품목명", "규격", "소비자정가", "수량", "단가", "공급가합계"]
# Column A doubles as the item-table's 순번 column AND the left info-block's
# field-label column ("사업자번호"/"유효기간"/"거래일자" are 5 Hangul glyphs
# wide); column E doubles as the item-table's 소비자정가 column AND the right
# info-block's field-label column -- both must be sized for the label use.
COLUMN_WIDTHS = [10, 12, 26, 9, 11, 8, 11, 14]
DEFAULT_ITEM_ROWS = 10

# ---------------------------------------------------------------------------
# Per-document configuration. This is the only place doc-type differences
# (title, closing verb, which info-block fields to show) are declared.
# Field keys are dotted paths into the `spec` dict the CLI script builds;
# a script may add derived keys to `spec` (e.g. a combined contact line)
# before calling render() -- see purchase_order_excel.py.
# ---------------------------------------------------------------------------

# 네 양식 모두 같은 레코드(수신처 / 품목 / 금액)를 쓴다 -- 다른 것은 제목,
# 두 번째 날짜의 뜻, 마감 문구, 납품장소 표시 여부뿐이라 공통 부분은 한 번만
# 적고 양식별 차이만 아래 표에 둔다.
_RECIPIENT_FIELDS = [
    ("수신", "partner.displayName"),
    ("사업자번호", "partner.businessNumber"),
    ("대표자", "partner.representativeName"),
    ("주소", "partner.address"),
    ("담당자", "partner.contactLine"),
    # 담당자 개인 이메일(contactLine)과는 별개로, 거래처의 세금계산서 발행
    # 메일(invoiceEmail)을 보여준다.
    ("이메일", "partner.invoiceEmail"),
]

_ISSUER_FIELDS = [
    ("사업자번호", "issuer.businessNumber"),
    ("상호", "issuer.businessName"),
    ("대표자", "issuer.representativeName"),
    ("주소", "issuer.address"),
    # 거래처 쪽 이메일(왼쪽 블록)과는 별개 -- 이쪽은 우리 발행자가 세금계산서를
    # 받을 때 쓰는 주소.
    ("이메일", "issuer.invoiceEmail"),
    ("계좌", "issuer.bankInfo"),
]


def _doc_config(title, right_label, date_label, due_label, closing, show_delivery):
    """양식 하나의 설정. date_label은 orderDate에, due_label은 dueDate에 붙는
    이름 -- 같은 칸이 발주서에서는 납기일, 견적서에서는 유효기간이 된다."""
    left = list(_RECIPIENT_FIELDS) + [(date_label, "orderDate")]
    if due_label:
        left.append((due_label, "dueDate"))
    return {
        "title": title,
        "left_label": "수신 To",
        "right_label": right_label,
        "left_fields": left,
        "right_fields": list(_ISSUER_FIELDS),
        "closing": closing,
        "show_delivery": show_delivery,
    }


# 납품장소 스냅샷을 "라벨 + 값" 줄 목록으로 편다 -- Notes에 한 줄로 합쳐
# 넣는 대신, 정보 블록과 품목 테이블 사이의 전용 블록(굵은 테두리)에 필드별로
# 보여준다. 값이 있는 필드만 줄이 된다. 이 필드가 구조화되기 전에 저장된
# 옛 발주서의 문자열 형태는 '납품장소' 한 줄로 그대로 통과시킨다.
DELIVERY_FIELD_LABELS = [
    ("납품장소명", "name"),
    ("주소", "address"),
    ("담당자명", "contactName"),
    ("전화번호", "contactPhone"),
    ("배송메모", "note"),
]


def delivery_fields(delivery):
    if isinstance(delivery, str):
        return [("납품장소", delivery)] if delivery.strip() else []
    if not isinstance(delivery, dict):
        return []
    return [(label, str(delivery[key]).strip())
            for label, key in DELIVERY_FIELD_LABELS
            if delivery.get(key) and str(delivery[key]).strip()]


DOC_CONFIGS = {
    # 우리가 생산처에 주문을 넣는 문서 -- 이때만 상대가 "발주처"가 아니라
    # 우리가 발주하는 쪽이라 오른쪽 블록 이름이 다르다.
    "purchase_order": _doc_config(
        "발  주  서", "발주처 Provider", "발주일", "납기일",
        "위와 같이 발주합니다.", show_delivery=True),
    "quote": _doc_config(
        "견  적  서", "공급자 Provider", "견적일", "유효기간",
        "위와 같이 견적합니다.", show_delivery=False),
    "statement": _doc_config(
        "거래명세서", "공급자 Provider", "거래일자", None,
        "위와 같이 거래명세서를 발행합니다.", show_delivery=True),
    "invoice": _doc_config(
        "청  구  서", "공급자 Provider", "청구일", "지급기일",
        "위와 같이 청구합니다.", show_delivery=False),
}

# ---------------------------------------------------------------------------
# Korean amount-in-words ("일금 ○○○원 정"). Pure function, no Excel formula.
# ---------------------------------------------------------------------------

_DIGITS = ["", "일", "이", "삼", "사", "오", "육", "칠", "팔", "구"]
_SMALL_UNITS = ["", "십", "백", "천"]
_BIG_UNITS = ["", "만", "억", "조", "경"]


def _four_digit_chunk(n):
    """Render 0-9999 using standard Korean numeral reading (일십/일백/일천
    are contracted to 십/백/천, matching normal Korean usage)."""
    if n == 0:
        return ""
    out = []
    digits = [int(d) for d in f"{n:04d}"]  # [천의자리, 백의자리, 십의자리, 일의자리]
    for i, d in enumerate(digits):
        unit = _SMALL_UNITS[3 - i]
        if d == 0:
            continue
        if d == 1 and unit:
            out.append(unit)
        else:
            out.append(_DIGITS[d] + unit)
    return "".join(out)


def korean_won_words(amount):
    """Convert a non-negative integer won amount to Korean numeral words,
    e.g. 1600500 -> '백육십만오백'. Returns '영' for 0."""
    n = int(round(amount))
    if n == 0:
        return "영"
    if n < 0:
        raise ValueError("korean_won_words expects a non-negative amount")
    groups = []
    remaining = n
    while remaining > 0:
        groups.append(remaining % 10000)
        remaining //= 10000
    parts = []
    for i in range(len(groups) - 1, -1, -1):
        chunk = groups[i]
        if chunk == 0:
            continue
        parts.append(_four_digit_chunk(chunk) + _BIG_UNITS[i])
    return "".join(parts)


def amount_in_words_line(amount):
    # 차감 문서(합계가 음수)는 "마이너스"를 붙인다.
    if amount < 0:
        return f"(일금 마이너스 {korean_won_words(-amount)}원 정)"
    return f"(일금 {korean_won_words(amount)}원 정)"


# 끝전 처리(서버 applyDocRounding 과 같은 규칙): 절사는 0 쪽으로, 반올림은 0.5 를 바깥쪽으로.
ROUNDING_LABELS = {"floor10": "1의 자리 절사", "round10": "1의 자리 반올림", "floor100": "10의 자리 절사",
                   "round100": "10의 자리 반올림", "floor1000": "100의 자리 절사", "round1000": "100의 자리 반올림"}


def _rounding_parts(rounding):
    m = re.match(r"^(floor|round)(10|100|1000)$", str(rounding or ""))
    return (m.group(1), int(m.group(2))) if m else (None, 0)


def apply_doc_rounding(total, rounding):
    mode, unit = _rounding_parts(rounding)
    if not mode:
        return total
    sign = -1 if total < 0 else 1
    q = abs(total) / unit
    return sign * (int(q) if mode == "floor" else int(math.floor(q + 0.5))) * unit


def _rounding_formula(expr, rounding):
    """엑셀 수식: ROUNDDOWN 은 0 쪽으로 버리고, ROUND 는 0.5 를 바깥쪽으로 — 위 규칙과 같다."""
    mode, unit = _rounding_parts(rounding)
    if not mode:
        return f"={expr}"
    digits = -len(str(unit)) + 1
    return f"={'ROUNDDOWN' if mode == 'floor' else 'ROUND'}({expr},{digits})"


# ---------------------------------------------------------------------------
# Text-fit helpers: every free-text section (info-block values, item name /
# spec, notes) sizes its row height to what the actual content needs,
# instead of assuming a fixed number of lines. Undershooting clips text in
# the printed/PDF output; overshooting only costs a little whitespace -- so
# these deliberately round up.
# ---------------------------------------------------------------------------

def _chars_per_line(width_units):
    """Rough glyph capacity of one wrapped line in a column whose Excel
    width is `width_units`. wooofpay trade documents are Hangul-heavy, and
    a full-width Hangul glyph takes roughly 1.8x the horizontal space a
    width-unit is calibrated against (a Latin/digit character) -- so this
    assumes the pessimistic (all-Hangul) case rather than a mixed-content
    average, which is what keeps this a safe *minimum* line count."""
    return max(1, int(max(width_units - 1, 1) / 1.8))


def _wrapped_line_count(text, width_units):
    """How many lines `text` needs when wrapped in a column of the given
    width, respecting any literal newlines already in the text (e.g. a
    multi-bullet note)."""
    text = str(text or "")
    if not text:
        return 0
    capacity = _chars_per_line(width_units)
    total = 0
    for segment in text.split("\n"):
        total += max(1, -(-len(segment) // capacity))  # ceil division
    return total


def _row_height_for_lines(lines, line_pt=15, min_pt=15):
    return max(min_pt, lines * line_pt)


def _numeric_width_for(max_value, base_width, padding=2):
    """A number column stays at its stylistic default width until the
    actual data would overflow it (Excel renders an overflowing numeric
    cell as `###...`, unlike text which just clips silently) -- then it
    grows just enough to fit the widest formatted value."""
    try:
        magnitude = abs(int(round(float(max_value))))
    except (TypeError, ValueError):
        magnitude = 0
    digits = len(f"{magnitude:,}") if magnitude else 1
    return max(base_width, digits + padding)


def _notes_lines(cfg, spec):
    """Build the Notes-box text as a list of logical lines. 납품장소 is NOT
    part of Notes anymore -- it gets its own bordered block between the
    info blocks and the item table (see delivery_fields)."""
    return [str(spec["note"])] if spec.get("note") else []


# ---------------------------------------------------------------------------
# Layout: the single source of truth for row numbers.
# ---------------------------------------------------------------------------

class Layout:
    def __init__(self, item_count):
        self.item_count = max(item_count, DEFAULT_ITEM_ROWS)

        # doc_no (row 1, F:G) and title (rows 2-5, D:G) must never share a
        # row in columns D-G, or their merges overlap and openpyxl raises.
        # issuer_name spans the same row range as both (rows 1-5) but stays
        # in columns A-C, so there is no column overlap either.
        self.doc_no_row = 1
        self.issuer_name_row_start = 1
        self.issuer_name_row_end = 5
        self.title_row_start = 2
        self.title_row_end = 5

        self.section_label_row = 7
        self.info_row_start = 8
        # info block height = tallest of the two field lists, computed by
        # the caller (needs DOC_CONFIGS) and passed in via `info_rows`.
        self.info_rows = 0  # set by compute_layout()
        self.info_row_end = 0

        # 납품장소 블록(발주서/거래명세서만, 값이 있을 때만) -- 정보 블록과
        # 품목 테이블 사이. 0이면 블록 없음.
        self.delivery_rows = 0
        self.delivery_row_start = 0
        self.delivery_row_end = 0

        self.table_header_row = 0
        self.table_first_data_row = 0
        self.table_last_data_row = 0

        self.footer_row_start = 0  # Notes box / totals block start
        self.notes_label_row = 0
        self.notes_body_row_start = 0
        self.notes_body_row_end = 0
        self.total_supply_row = 0
        self.total_vat_row = 0
        self.total_grand_row = 0
        self.words_bar_row = 0
        self.closing_row = 0
        self.last_row = 0


def compute_layout(item_count, info_rows, notes_rows=3, delivery_rows=0):
    """The single place that maps every section of a trade document to a
    row number. `info_rows` is max(len(left_fields), len(right_fields));
    `notes_rows` is how many grid rows the Notes box body needs to hold
    its actual (already wrapped) text without clipping it; `delivery_rows`
    is how many 납품장소 fields actually have values -- all computed by
    the caller before this runs, since they depend on the content, not
    just the document type."""
    layout = Layout(item_count)
    layout.info_rows = max(info_rows, 1)
    layout.info_row_end = layout.info_row_start + layout.info_rows - 1

    if delivery_rows:
        layout.delivery_rows = delivery_rows
        layout.delivery_row_start = layout.info_row_end + 2
        layout.delivery_row_end = layout.delivery_row_start + delivery_rows - 1
        layout.table_header_row = layout.delivery_row_end + 2
    else:
        layout.table_header_row = layout.info_row_end + 2
    layout.table_first_data_row = layout.table_header_row + 1
    layout.table_last_data_row = layout.table_first_data_row + layout.item_count - 1

    footer_body_rows = max(3, notes_rows)
    layout.footer_row_start = layout.table_last_data_row + 1
    layout.notes_label_row = layout.footer_row_start
    layout.notes_body_row_start = layout.notes_label_row + 1
    layout.notes_body_row_end = layout.notes_body_row_start + footer_body_rows - 1

    layout.total_supply_row = layout.footer_row_start
    layout.total_vat_row = layout.total_supply_row + 1
    layout.total_grand_row = layout.total_vat_row + 1

    layout.words_bar_row = max(layout.notes_body_row_end, layout.total_grand_row) + 1
    layout.closing_row = layout.words_bar_row + 1
    layout.last_row = layout.closing_row
    return layout


# ---------------------------------------------------------------------------
# Template phase: static chrome only, no transaction data.
# ---------------------------------------------------------------------------

def _merge(ws, r1, c1, r2, c2):
    ws.merge_cells(start_row=r1, start_column=c1, end_row=r2, end_column=c2)


def apply_template(ws, doc_type, layout, issuer, delivery=()):
    cfg = DOC_CONFIGS[doc_type]
    ws.sheet_view.showGridLines = False
    ws.page_setup.orientation = "portrait"
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.page_margins.left = 0.4
    ws.page_margins.right = 0.4
    ws.page_margins.top = 0.5
    ws.page_margins.bottom = 0.5
    ws.print_area = f"A1:H{layout.last_row}"

    for idx, width in enumerate(COLUMN_WIDTHS, start=1):
        ws.column_dimensions[get_column_letter(idx)].width = width

    # --- issuer name (top-left, where a logo would sit) ------------------
    # No logo: it would need re-uploading per issuing entity and most
    # small vendors don't have print-ready art on hand. The issuing
    # company's name carries the same "who sent this" role in plain text.
    _merge(ws, layout.issuer_name_row_start, 1, layout.issuer_name_row_end, 3)
    issuer_name_cell = ws.cell(row=layout.issuer_name_row_start, column=1,
                                value=issuer.get("businessName", ""))
    issuer_name_cell.font = FONT_ISSUER_NAME
    issuer_name_cell.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)

    # --- doc number + title (top-right) -------------------------------
    _merge(ws, layout.doc_no_row, 7, layout.doc_no_row, 8)
    doc_no_cell = ws.cell(row=layout.doc_no_row, column=7)
    doc_no_cell.font = FONT_DOC_NO
    doc_no_cell.alignment = RIGHT

    _merge(ws, layout.title_row_start, 4, layout.title_row_end, 8)
    title_cell = ws.cell(row=layout.title_row_start, column=4, value=cfg["title"])
    title_cell.font = FONT_TITLE
    title_cell.alignment = Alignment(horizontal="right", vertical="center")

    # --- info block section labels + divider ---------------------------
    left_label_cell = ws.cell(row=layout.section_label_row, column=1, value=cfg["left_label"])
    left_label_cell.font = FONT_SECTION_LABEL
    left_label_cell.border = BORDER_THIN_BOTTOM
    _merge(ws, layout.section_label_row, 1, layout.section_label_row, 2)
    ws.cell(row=layout.section_label_row, column=2).border = BORDER_THIN_BOTTOM

    right_label_cell = ws.cell(row=layout.section_label_row, column=5, value=cfg["right_label"])
    right_label_cell.font = FONT_SECTION_LABEL
    right_label_cell.border = BORDER_THIN_BOTTOM
    _merge(ws, layout.section_label_row, 5, layout.section_label_row, 6)
    ws.cell(row=layout.section_label_row, column=6).border = BORDER_THIN_BOTTOM

    for offset, (label, _key) in enumerate(cfg["left_fields"]):
        r = layout.info_row_start + offset
        lc = ws.cell(row=r, column=1, value=label)
        lc.font = FONT_FIELD_LABEL
        lc.alignment = LEFT
        # merge B:C for the value -- 상품코드 column alone is too narrow for
        # a business name/address.
        _merge(ws, r, 2, r, 3)
        ws.cell(row=r, column=2).alignment = LEFT_WRAP
        ws.cell(row=r, column=4).border = BORDER_THIN_RIGHT  # vertical divider

    for offset, (label, _key) in enumerate(cfg["right_fields"]):
        r = layout.info_row_start + offset
        lc = ws.cell(row=r, column=5, value=label)
        lc.font = FONT_FIELD_LABEL
        lc.alignment = LEFT
        # merge F:H for the value, same reason as the left block.
        _merge(ws, r, 6, r, 8)
        ws.cell(row=r, column=6).alignment = LEFT_WRAP

    # divider continues down through any rows left blank on the shorter side.
    # Row heights are set per-row in write_values() once the actual field
    # values (and how many lines they need) are known.
    for r in range(layout.info_row_start, layout.info_row_end + 1):
        ws.cell(row=r, column=4).border = BORDER_THIN_RIGHT

    # --- delivery-place block (발주서/거래명세서) -------------------------
    # 필드별 한 줄씩(납품장소명/주소/담당자명/전화번호/배송메모), 블록 전체를
    # 굵은 선으로 두른다 -- 참고 실물 발주서의 하이라이트 자리를 테두리가
    # 대신한다.
    if layout.delivery_rows:
        for offset, (label, _value) in enumerate(delivery):
            r = layout.delivery_row_start + offset
            lc = ws.cell(row=r, column=1, value=label)
            lc.font = FONT_FIELD_LABEL
            lc.alignment = LEFT
            _merge(ws, r, 2, r, 8)
            ws.cell(row=r, column=2).alignment = LEFT_WRAP
        first, last = layout.delivery_row_start, layout.delivery_row_end
        for r in range(first, last + 1):
            for ci in range(1, 9):
                ws.cell(row=r, column=ci).border = Border(
                    top=_MEDIUM if r == first else None,
                    bottom=_MEDIUM if r == last else None,
                    left=_MEDIUM if ci == 1 else None,
                    right=_MEDIUM if ci == 8 else None,
                )

    # --- item table header ----------------------------------------------
    for ci, header in enumerate(TABLE_HEADERS, start=1):
        c = ws.cell(row=layout.table_header_row, column=ci, value=header)
        c.font = FONT_TABLE_HEADER
        c.fill = FILL_CHARCOAL
        c.alignment = CENTER

    for r in range(layout.table_first_data_row, layout.table_last_data_row + 1):
        for ci in range(1, 9):
            cell = ws.cell(row=r, column=ci)
            cell.font = FONT_TABLE_CELL
            cell.border = BORDER_THIN_BOTTOM
            if ci in (5, 7, 8):   # 소비자정가·단가·공급가합계
                cell.alignment = RIGHT
            elif ci in (1, 6):    # 순번·수량
                cell.alignment = CENTER
            else:  # 2 상품코드, 3 품목명, 4 규격 -- free text, must wrap or it clips
                cell.alignment = LEFT_WRAP
        ws.cell(row=r, column=8).fill = FILL_AMOUNT_TINT
        ws.cell(row=r, column=8).number_format = MONEY_FMT
        ws.cell(row=r, column=7).number_format = MONEY_FMT
        ws.cell(row=r, column=5).number_format = MONEY_FMT
        ws.cell(row=r, column=6).number_format = QTY_FMT

    # --- notes box (bottom-left) -----------------------------------------
    _merge(ws, layout.notes_label_row, 1, layout.notes_label_row, 4)
    notes_label = ws.cell(row=layout.notes_label_row, column=1, value="Notes")
    notes_label.font = FONT_NOTES_LABEL
    notes_label.fill = FILL_CHARCOAL
    notes_label.alignment = Alignment(horizontal="left", vertical="center", indent=1)
    for ci in (2, 3, 4):
        ws.cell(row=layout.notes_label_row, column=ci).fill = FILL_CHARCOAL

    _merge(ws, layout.notes_body_row_start, 1, layout.notes_body_row_end, 4)
    notes_body = ws.cell(row=layout.notes_body_row_start, column=1)
    notes_body.font = FONT_NOTES_BODY
    notes_body.alignment = LEFT_TOP
    notes_body.border = BORDER_BOX

    # --- totals block (bottom-right) -------------------------------------
    for label_row, label_text, value_font, label_font, fill in (
        (layout.total_supply_row, "총 공급가액", FONT_TOTAL_VALUE, FONT_TOTAL_LABEL, None),
        (layout.total_vat_row, "총 부가세", FONT_TOTAL_VALUE, FONT_TOTAL_LABEL, None),
        (layout.total_grand_row, "총 합계금액", FONT_GRAND_TOTAL_VALUE, FONT_GRAND_TOTAL_LABEL, FILL_TOTAL_TINT),
    ):
        _merge(ws, label_row, 5, label_row, 6)
        lc = ws.cell(row=label_row, column=5, value=label_text)
        lc.font = label_font
        lc.alignment = CENTER
        lc.border = BORDER_BOX
        _merge(ws, label_row, 7, label_row, 8)
        vc = ws.cell(row=label_row, column=7)
        vc.font = value_font
        vc.alignment = RIGHT
        vc.number_format = MONEY_FMT
        vc.border = BORDER_BOX
        if fill:
            lc.fill = fill
            vc.fill = fill

    # --- amount-in-words bar ------------------------------------------
    _merge(ws, layout.words_bar_row, 1, layout.words_bar_row, 8)
    words_cell = ws.cell(row=layout.words_bar_row, column=1)
    words_cell.font = FONT_WORDS_BAR
    words_cell.alignment = CENTER
    words_cell.fill = FILL_TOTAL_TINT

    # --- closing sentence -----------------------------------------------
    _merge(ws, layout.closing_row, 1, layout.closing_row, 8)
    closing_cell = ws.cell(row=layout.closing_row, column=1, value=cfg["closing"])
    closing_cell.font = FONT_CLOSING
    closing_cell.alignment = CENTER


# ---------------------------------------------------------------------------
# Data phase: writes the transaction values/formulas the template reserved,
# then grows whatever row/column the actual content needs more room than
# the static defaults provide.
# ---------------------------------------------------------------------------

def _get(spec, dotted_key):
    """spec['issuer']['businessNumber'] via 'issuer.businessNumber'."""
    node = spec
    for part in dotted_key.split("."):
        if node is None:
            return ""
        node = node.get(part) if isinstance(node, dict) else None
    return node if node is not None else ""


def write_values(ws, doc_type, layout, spec, delivery=()):
    """Writes every value/formula, then sizes rows/columns to fit what was
    actually written. Returns the grand total (int won) so the caller can
    spell it out in the amount-in-words bar."""
    cfg = DOC_CONFIGS[doc_type]
    gross_mode = spec.get("priceMode") == "gross"
    if gross_mode:
        # 포함가 문서: 단가 x 수량 = 포함 합계가 그대로 맞아 보이도록 칸 이름을
        # 바꾼다. 공급가액·부가세는 아래 합계 칸에서 포함 합계로부터 역산한다.
        ws.cell(row=layout.table_header_row, column=7, value="단가(VAT포함)")
        ws.cell(row=layout.table_header_row, column=8, value="합계(VAT포함)")

    ws.cell(row=layout.doc_no_row, column=7, value=spec.get("docNo", ""))

    left_value_width = sum(COLUMN_WIDTHS[1:3])
    right_value_width = sum(COLUMN_WIDTHS[5:8])
    line_counts = {}

    for offset, (_label, key) in enumerate(cfg["left_fields"]):
        r = layout.info_row_start + offset
        value = _get(spec, key)
        cell = ws.cell(row=r, column=2, value=value)
        cell.font = FONT_FIELD_VALUE_BOLD if key == "partner.displayName" else FONT_FIELD_VALUE
        line_counts[r] = max(line_counts.get(r, 0), _wrapped_line_count(value, left_value_width))

    for offset, (_label, key) in enumerate(cfg["right_fields"]):
        r = layout.info_row_start + offset
        value = _get(spec, key)
        cell = ws.cell(row=r, column=6, value=value)
        cell.font = FONT_FIELD_VALUE_BOLD if key == "issuer.businessName" else FONT_FIELD_VALUE
        line_counts[r] = max(line_counts.get(r, 0), _wrapped_line_count(value, right_value_width))

    for r in range(layout.info_row_start, layout.info_row_end + 1):
        ws.row_dimensions[r].height = _row_height_for_lines(max(line_counts.get(r, 0), 1))

    # delivery-place values (labels/merges/borders were drawn by the
    # template phase; the value column is B:G merged, so it wraps against
    # the full remaining width).
    delivery_value_width = sum(COLUMN_WIDTHS[1:8])
    for offset, (_label, value) in enumerate(delivery):
        r = layout.delivery_row_start + offset
        cell = ws.cell(row=r, column=2, value=value)
        cell.font = FONT_FIELD_VALUE
        ws.row_dimensions[r].height = _row_height_for_lines(
            max(_wrapped_line_count(value, delivery_value_width), 1))

    items = spec.get("lineItems", [])
    shown_sum = 0   # sum of the 공급가합계 column as displayed (mode-dependent)
    max_unit_price = 0
    max_quantity = 0
    max_line_total = 0
    max_consumer_price = 0
    for i in range(layout.item_count):
        r = layout.table_first_data_row + i
        if i >= len(items):
            continue
        item = items[i]
        name_val = item.get("itemName", "")
        spec_val = item.get("spec", "")
        code_val = item.get("itemCode", "")
        # 거래명세서·세금계산서 관례대로 모든 금액은 1원 단위 정수로만 적는다
        # -- 소수점이 섞인 값이 저장돼 있어도(이 규칙 이전 데이터) 반올림한다.
        consumer_price = _round_half_up(item.get("consumerPrice") or 0)
        quantity = item.get("quantity") or 0
        supply_price = _round_half_up(item.get("unitPrice") or 0)
        # 포함 단가는 저장된 값을 그대로 쓴다(입력 시점의 1원 단위까지 보존).
        # 이 필드가 없는 옛 발주서는 공급가에서 10%를 붙여 되살린다.
        gross_price = _round_half_up(item.get("grossUnitPrice") or 0) \
            or (supply_price + _round_half_up(supply_price * 0.1))
        unit_price = gross_price if gross_mode else supply_price
        line_total = _round_half_up(quantity * unit_price)
        shown_sum += line_total
        max_unit_price = max(max_unit_price, abs(unit_price))
        max_quantity = max(max_quantity, abs(quantity))
        max_line_total = max(max_line_total, abs(line_total))
        max_consumer_price = max(max_consumer_price, consumer_price)

        ws.cell(row=r, column=1, value=i + 1)
        ws.cell(row=r, column=2, value=code_val)
        ws.cell(row=r, column=3, value=name_val)
        ws.cell(row=r, column=4, value=spec_val)
        if consumer_price:
            ws.cell(row=r, column=5, value=consumer_price)
        ws.cell(row=r, column=6, value=quantity)
        ws.cell(row=r, column=7, value=unit_price)
        # line total is a formula, never a stored number, so editing qty/price
        # in Excel recalculates it live. INT(x+0.5) keeps it at whole won and
        # rounds .5 up like the server (Math.round) -- Excel ROUND would round
        # a negative .5 away from zero and differ by 1원 on 차감 lines.
        ws.cell(row=r, column=8, value=f"=INT(F{r}*G{r}+0.5)")

        lines = max(
            _wrapped_line_count(code_val, COLUMN_WIDTHS[1]),
            _wrapped_line_count(name_val, COLUMN_WIDTHS[2]),
            _wrapped_line_count(spec_val, COLUMN_WIDTHS[3]),
            1,
        )
        if lines > 1:
            ws.row_dimensions[r].height = _row_height_for_lines(lines)

    sum_range = f"H{layout.table_first_data_row}:H{layout.table_last_data_row}"
    rounding = spec.get("rounding") or ""
    if gross_mode:
        # 품목 합이 곧 부가세 포함 총액 -- 공급가액/부가세는 (끝전 처리한) 총액에서 역산한다.
        grand_total = apply_doc_rounding(shown_sum, rounding)
        subtotal = _round_half_up(grand_total / 1.1)
        ws.cell(row=layout.total_grand_row, column=7, value=_rounding_formula(f"SUM({sum_range})", rounding))
        ws.cell(row=layout.total_supply_row, column=7,
                value=f"=INT(G{layout.total_grand_row}/1.1+0.5)")
        ws.cell(row=layout.total_vat_row, column=7,
                value=f"=G{layout.total_grand_row}-G{layout.total_supply_row}")
    else:
        subtotal = shown_sum
        vat = _round_half_up(subtotal * 0.1)
        # 별도 문서: 공급가액·부가세는 그대로, 합계만 끝전 처리한다.
        grand_total = apply_doc_rounding(subtotal + vat, rounding)
        ws.cell(row=layout.total_supply_row, column=7, value=f"=SUM({sum_range})")
        ws.cell(row=layout.total_vat_row, column=7,
                value=f"=INT(G{layout.total_supply_row}*0.1+0.5)")
        ws.cell(row=layout.total_grand_row, column=7,
                value=_rounding_formula(f"G{layout.total_supply_row}+G{layout.total_vat_row}", rounding))
    if ROUNDING_LABELS.get(rounding):
        ws.cell(row=layout.total_grand_row, column=5, value=f"총 합계금액\n({ROUNDING_LABELS[rounding]})")
        ws.cell(row=layout.total_grand_row, column=5).alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        ws.row_dimensions[layout.total_grand_row].height = max(ws.row_dimensions[layout.total_grand_row].height or 0, 30)

    # A formula cell renders as "###..." exactly like a literal number does
    # when its column is too narrow -- widen 단가/공급가합계/소비자정가 (and
    # 수량, for a very large order) if the real data needs more room than the
    # default.
    qty_width = _numeric_width_for(max_quantity, COLUMN_WIDTHS[5], padding=1)
    consumer_width = _numeric_width_for(max_consumer_price, COLUMN_WIDTHS[4])
    price_width = _numeric_width_for(max_unit_price, COLUMN_WIDTHS[6])
    amount_width = _numeric_width_for(max(max_line_total, abs(grand_total)), COLUMN_WIDTHS[7])
    for col_idx, width in ((5, consumer_width), (6, qty_width), (7, price_width), (8, amount_width)):
        letter = get_column_letter(col_idx)
        if width > ws.column_dimensions[letter].width:
            ws.column_dimensions[letter].width = width

    notes_lines = _notes_lines(cfg, spec)
    ws.cell(row=layout.notes_body_row_start, column=1, value="\n".join(notes_lines))
    # amount-in-words bar is written by render() -- Excel has no function to
    # spell a number out in Korean, so the caller writes the pre-computed
    # words string once render() has this return value.

    return grand_total


def render(ws, doc_type, spec):
    """Full pipeline: size the layout to the actual content, draw the
    template, write the values. `spec` must already contain resolved
    issuer/partner dicts and lineItems (plus any derived fields the doc
    type's DOC_CONFIGS entry references -- see the CLI script for each
    doc type)."""
    cfg = DOC_CONFIGS[doc_type]
    info_rows = max(len(cfg["left_fields"]), len(cfg["right_fields"]))
    notes_box_width = sum(COLUMN_WIDTHS[0:4])
    notes_rows = max(3, _wrapped_line_count("\n".join(_notes_lines(cfg, spec)), notes_box_width))
    delivery = delivery_fields(spec.get("deliveryPlace")) if cfg["show_delivery"] else []

    layout = compute_layout(len(spec.get("lineItems", [])), info_rows, notes_rows,
                            delivery_rows=len(delivery))
    apply_template(ws, doc_type, layout, spec.get("issuer", {}), delivery)
    grand_total = write_values(ws, doc_type, layout, spec, delivery)
    # amount-in-words must be a literal string (Excel can't spell numbers in
    # Korean), computed here now that the actual grand total is known.
    ws.cell(row=layout.words_bar_row, column=1, value=amount_in_words_line(grand_total))
    return layout
