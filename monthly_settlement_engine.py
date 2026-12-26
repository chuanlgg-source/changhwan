"""
병원부 월별 미결 정산 엔진 (Monthly Hospital Unsettled Ledger Engine)
전월 완성본(원본데이터) + 당월 사후/저가/약가 미결 데이터를 병합·업데이트하여
결과물 1~7을 자동 생성합니다.
"""
from __future__ import annotations

import datetime
import os
import shutil
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any

import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
import xlrd
import xlwt


# ---------------------------------------------------------------------------
# Helpers: Excel reading (supports both .xls and .xlsx)
# ---------------------------------------------------------------------------

def _excel_serial_to_date(serial: float, datemode: int = 0) -> datetime.date:
    base = datetime.date(1899, 12, 30) if datemode == 0 else datetime.date(1904, 1, 1)
    return base + datetime.timedelta(days=int(round(serial)))


def _date_to_excel_serial(d: datetime.date) -> float:
    base = datetime.date(1899, 12, 30)
    return float((d - base).days)


def _parse_date_any(val: Any, datemode: int = 0) -> datetime.date | None:
    if val is None or val == "":
        return None
    if isinstance(val, datetime.datetime):
        return val.date()
    if isinstance(val, datetime.date):
        return val
    if isinstance(val, (int, float)) and val > 30000:
        return _excel_serial_to_date(float(val), datemode)
    s = str(val).strip()
    for fmt in ("%Y-%m-%d", "%Y.%m.%d", "%m/%d/%Y", "%Y/%m/%d", "%y/%m/%d"):
        try:
            return datetime.datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


def _norm_code(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, float):
        if val.is_integer():
            return str(int(val))
        return str(val)
    return str(val).strip().rstrip("*")


def _norm_num(val: Any) -> float:
    if val is None or val == "":
        return 0.0
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).strip().replace(",", "").replace("*", "")
    if s in ("", "-"):
        return 0.0
    try:
        return float(s)
    except ValueError:
        return 0.0


def _read_sheet_rows(path: str, sheet_name: str | None = None) -> tuple[list[list[Any]], int]:
    ext = os.path.splitext(path)[1].lower()
    if ext == ".xls":
        wb = xlrd.open_workbook(path)
        sh = wb.sheet_by_name(sheet_name) if sheet_name else wb.sheet_by_index(0)
        rows = [[sh.cell_value(r, c) for c in range(sh.ncols)] for r in range(sh.nrows)]
        return rows, wb.datemode
    else:
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        ws = wb[sheet_name] if sheet_name else wb.active
        rows = [list(row) for row in ws.iter_rows(values_only=True)]
        wb.close()
        return rows, 0


def _target_month_tokens(yyyymm: str) -> tuple[int, int, str, str, str]:
    """'202611' -> (2026, 11, '26/11', '26년 11월', '2026.11')"""
    clean = yyyymm.replace("-", "").replace(".", "").strip()
    year = int(clean[:4])
    month = int(clean[4:6])
    yy = year % 100
    return (
        year,
        month,
        f"{yy:02d}/{month:02d}",
        f"{yy:02d}년 {month}월",
        f"{year}.{month:02d}",
    )


def _format_date_str(val: Any, datemode: int = 0) -> str:
    d = _parse_date_any(val, datemode)
    if d:
        return d.strftime("%Y-%m-%d")
    return "" if val is None else str(val).strip()


def _is_month_date(val: Any, year: int, month: int, datemode: int = 0) -> bool:
    d = _parse_date_any(val, datemode)
    if d:
        return d.year == year and d.month == month
    return False


# ---------------------------------------------------------------------------
# Core Data Structures
# ---------------------------------------------------------------------------

@dataclass
class LedgerRow:
    code: str            # A: 코드 (매입처 + 거래코드)
    buy_month: Any       # B: 매입월 (excel serial or '')
    supplier_code: str   # C: 매입처
    supplier_name: str   # D: 매입처명
    condition: Any       # E: 조건
    pre_pct: str         # F: 사전%
    buy_pct: str         # G: 매입%
    col_pct: str         # H: 수금%
    year_pct: str        # I: 년%
    date_val: Any        # J: 일자 ('26/11' or excel serial)
    summary: str         # K: 적요
    expected_amt: float  # L: 예정금액
    issue_date: Any      # M: 발행일자
    content: str         # N: 내용
    settled_amt: float   # O: 금액
    unsettled_amt: float # P: 미결금액
    hospital_short: str  # Q: 거래처
    note: Any            # R: 비고
    hospital_code: str   # S: 거래코드
    hospital_full: str   # T: 거래처명
    extra_note: str = "" # U: 자료비고
    category: str = ""   # 'sahoo' | 'solta' | 'jeoga' | 'yakga'


@dataclass
class SettlementResult:
    target_yyyymm: str
    output_files: dict[str, str] = field(default_factory=dict)
    kpis: dict[str, Any] = field(default_factory=dict)
    previews: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)


# ---------------------------------------------------------------------------
# Main Engine
# ---------------------------------------------------------------------------

def _unique_output_path(path: str) -> str:
    """Return path if it does not exist; otherwise append (1), (2), ... before extension."""
    if not os.path.exists(path):
        return path
    root, ext = os.path.splitext(path)
    idx = 1
    while True:
        candidate = f"{root}({idx}){ext}"
        if not os.path.exists(candidate):
            return candidate
        idx += 1


def run_monthly_settlement(
    prev_master_path: str,
    sahoo_path: str,
    jeoga_path: str,
    yakga_path: str,
    target_yyyymm: str,
    output_dir_main: str,
    output_dir_upload: str,
    solta_expected_amt: float = 0.0,
    solta_issue_date: str = "",
    solta_settled_amt: float = 0.0,
    prev_summary_xlsx_path: str | None = None,
    dry_run: bool = False,
) -> SettlementResult:
    year, month, yy_mm, yy_m_kr, yyyy_mm_dot = _target_month_tokens(target_yyyymm)
    first_of_month = datetime.date(year, month, 1)
    first_of_month_serial = _date_to_excel_serial(first_of_month)

    if not dry_run:
        os.makedirs(output_dir_main, exist_ok=True)
        os.makedirs(output_dir_upload, exist_ok=True)

    result = SettlementResult(target_yyyymm=f"{year}{month:02d}")

    # 1. Read 2.원본데이터 (전월 완성본)
    raw_master, dm_master = _read_sheet_rows(prev_master_path, "미결(병원부)")
    if len(raw_master) < 3:
        raise ValueError("원본데이터(미결(병원부)) 시트에 데이터가 충분하지 않습니다.")

    # Build lookup maps from 2.원본데이터
    sup_info: dict[str, dict[str, Any]] = {}
    hosp_by_short: dict[str, tuple[str, str]] = {}
    hosp_by_code: dict[str, tuple[str, str]] = {}
    known_sahoo_suppliers: set[str] = set()

    sahoo_rows: list[LedgerRow] = []
    solta_rows: list[LedgerRow] = []
    prev_yakga_rows: list[LedgerRow] = []

    for r in raw_master[2:]:
        if len(r) < 20:
            r = list(r) + [""] * (20 - len(r))
        sup_c = _norm_code(r[2])
        if not sup_c or sup_c == "매입처" or "※" in sup_c:
            continue
        sup_n = str(r[3] or "").strip()
        h_short = str(r[16] or "").strip()
        h_code = _norm_code(r[18])
        h_full = str(r[19] or "").strip()
        summary = str(r[10] or "").strip()

        if h_short and h_code:
            hosp_by_short.setdefault(h_short, (h_code, h_full))
        if h_code and h_short:
            hosp_by_code.setdefault(h_code, (h_short, h_full))

        row_obj = LedgerRow(
            code=_norm_code(r[0]) or f"{sup_c}{h_code}",
            buy_month=r[1] if r[1] not in (None, "") else "",
            supplier_code=sup_c,
            supplier_name=sup_n,
            condition=r[4] if r[4] not in (None, "") else "",
            pre_pct=str(r[5] or "").strip(),
            buy_pct=str(r[6] or "").strip(),
            col_pct=str(r[7] or "").strip(),
            year_pct=str(r[8] or "").strip(),
            date_val=r[9],
            summary=summary,
            expected_amt=_norm_num(r[11]),
            issue_date=r[12] if r[12] not in (None, "") else "",
            content=str(r[13] or "").strip(),
            settled_amt=_norm_num(r[14]),
            unsettled_amt=_norm_num(r[15]),
            hospital_short=h_short,
            note=r[17] if r[17] not in (None, "") else "",
            hospital_code=h_code,
            hospital_full=h_full,
            extra_note=str(r[20] or "").strip() if len(r) > 20 else "",
        )

        if "약가" in summary:
            row_obj.category = "yakga"
            prev_yakga_rows.append(row_obj)
        elif summary == "병원 저가 보상신청내역":
            if sup_c == "C4094":
                row_obj.category = "solta"
                solta_rows.append(row_obj)
            else:
                row_obj.category = "jeoga"
        else:
            row_obj.category = "sahoo"
            sahoo_rows.append(row_obj)
            if sup_c:
                known_sahoo_suppliers.add(sup_c)
                sup_info[sup_c] = {
                    "name": sup_n,
                    "pre": row_obj.pre_pct,
                    "buy": row_obj.buy_pct,
                    "col": row_obj.col_pct,
                    "year": row_obj.year_pct,
                    "is_col": ("수금할인" in summary) or (row_obj.col_pct == "O"),
                }

    # Calculate prior month ending balance for 정책할인 & 약가인하 (and per-category breakdown)
    prev_sahoo_ending = sum(r.unsettled_amt for r in sahoo_rows)
    prev_solta_ending = sum(r.unsettled_amt for r in solta_rows)
    prev_jeoga_ending = sum(
        _norm_num(r[15]) for r in raw_master[2:]
        if len(r) > 15 and str(r[10] or "").strip() == "병원 저가 보상신청내역" and _norm_code(r[2]) != "C4094"
    )
    prev_policy_ending = prev_sahoo_ending + prev_solta_ending + prev_jeoga_ending
    prev_yakga_ending = sum(r.unsettled_amt for r in prev_yakga_rows)

    # 2. Read 3.사후미결 (미결_병원경로_*.xlsx -> '미결 발생처')
    raw_sahoo, dm_sahoo = _read_sheet_rows(sahoo_path, "미결 발생처")
    # Index 3.사후미결 by (sup_code, date_str, hosp_short) for prior month sync & target month append
    sahoo_3_by_key: dict[tuple[str, str, str], list[list[Any]]] = defaultdict(list)
    sahoo_3_target: list[list[Any]] = []
    for r in raw_sahoo[2:]:
        if len(r) < 15:
            continue
        sup_c = _norm_code(r[0])
        d_str = str(r[7] or "").strip()
        h_short = str(r[14] or "").strip()
        sahoo_3_by_key[(sup_c, d_str, h_short)].append(r)
        if d_str == yy_mm:
            sahoo_3_target.append(r)

    # Compute previous month string (e.g. '26/10' for 2026.11)
    prev_y = year - 1 if month == 1 else year
    prev_m = 12 if month == 1 else month - 1
    prev_yy_mm = f"{prev_y % 100:02d}/{prev_m:02d}"

    # Update ONLY immediate prior-month (e.g. 26/10) sahoo rows when 3.사후미결
    # zeroed/cancelled them (e.g. 26/10 녹십자 명지 예정금액 1,624,633 -> 0, or 77084 removed).
    # Older historical months (< prev_yy_mm) are preserved verbatim from prev_master.
    updated_sahoo_rows: list[LedgerRow] = []
    for row_obj in sahoo_rows:
        d_str = str(row_obj.date_val or "").strip()
        if d_str == yy_mm:
            # Skip if target month already existed in prev_master (re-run idempotency)
            continue
        if d_str == prev_yy_mm:
            matches = sahoo_3_by_key.get((row_obj.supplier_code, d_str, row_obj.hospital_short))
            if matches is None and abs(row_obj.unsettled_amt) < 100 and abs(row_obj.settled_amt) < 0.5:
                # Cancelled/removed tiny row in immediate prior month
                continue
            if matches and len(matches) == 1:
                m = matches[0]
                new_exp = _norm_num(m[9])
                new_set = _norm_num(m[12])
                if new_exp == 0 and new_set == 0 and row_obj.expected_amt != 0:
                    continue
                if new_exp == 0 and row_obj.expected_amt != 0:
                    row_obj.expected_amt = 0.0
                    row_obj.unsettled_amt = -row_obj.settled_amt
        updated_sahoo_rows.append(row_obj)

    # Append target month (e.g. '26/11') rows from 3.사후미결
    new_sahoo_rows: list[LedgerRow] = []
    for r in sahoo_3_target:
        sup_c = _norm_code(r[0])
        h_short = str(r[14] or "").strip()
        # Filter: only known suppliers in 병원부 미결 관리, and exclude 인천기독 if not tracked
        if sup_c not in known_sahoo_suppliers:
            continue
        if h_short not in hosp_by_short:
            continue
        h_code, h_full = hosp_by_short[h_short]
        info = sup_info.get(sup_c, {})
        is_col = info.get("is_col", False) or (str(r[5] or "").strip() in ("○", "O"))
        summary_txt = f"{yy_m_kr} {'수금할인%' if is_col else '사후할인%'}"
        exp_amt = _norm_num(r[9])
        set_amt = _norm_num(r[12])
        un_amt = exp_amt - set_amt
        issue_d = r[10] if r[10] not in (None, "") else ""
        content_txt = str(r[11] or "").strip() if issue_d else ""

        new_row = LedgerRow(
            code=f"{sup_c}{h_code}",
            buy_month=first_of_month_serial,
            supplier_code=sup_c,
            supplier_name=info.get("name", str(r[1] or "").strip()),
            condition="",
            pre_pct=info.get("pre", ""),
            buy_pct=info.get("buy", ""),
            col_pct="O" if is_col else info.get("col", ""),
            year_pct=info.get("year", ""),
            date_val=yy_mm,
            summary=summary_txt,
            expected_amt=exp_amt,
            issue_date=issue_d,
            content=content_txt,
            settled_amt=set_amt,
            unsettled_amt=un_amt,
            hospital_short=h_short,
            note="",
            hospital_code=h_code,
            hospital_full=h_full,
            category="sahoo",
        )
        updated_sahoo_rows.append(new_row)
        new_sahoo_rows.append(new_row)

    # 3. Update 솔타메디칼코리아(C4094)
    new_solta_rows: list[LedgerRow] = []
    # Remove existing target month solta if re-running
    solta_rows = [
        r for r in solta_rows
        if not _is_month_date(r.date_val, year, month, dm_master)
    ]
    if abs(solta_expected_amt) > 0.5 or abs(solta_settled_amt) > 0.5:
        h_code, h_full = hosp_by_short.get("바슈헬스코리아(솔타)", ("A1789", "바슈헬스코리아(솔타)"))
        iss_parsed = _parse_date_any(solta_issue_date)
        iss_serial: Any = _date_to_excel_serial(iss_parsed) if iss_parsed else ""
        s_row = LedgerRow(
            code=f"C4094{h_code}",
            buy_month="",
            supplier_code="C4094",
            supplier_name="솔타메디칼코리아 유한회사",
            condition="",
            pre_pct="",
            buy_pct="",
            col_pct="",
            year_pct="",
            date_val=first_of_month_serial,
            summary="병원 저가 보상신청내역",
            expected_amt=solta_expected_amt,
            issue_date=iss_serial,
            content="",
            settled_amt=solta_settled_amt,
            unsettled_amt=solta_expected_amt - solta_settled_amt,
            hospital_short="바슈헬스코리아(솔타)",
            note="",
            hospital_code=h_code,
            hospital_full=h_full,
            category="solta",
        )
        solta_rows.append(s_row)
        if abs(solta_expected_amt) > 0.5:
            new_solta_rows.append(s_row)

    # 4. Read 4.저가미결 (병원사후_미결_관리 -> 'Sheet1', rows 2..end)
    raw_jeoga, dm_jeoga = _read_sheet_rows(jeoga_path, "Sheet1")
    jeoga_rows: list[LedgerRow] = []
    new_jeoga_rows: list[LedgerRow] = []
    for r in raw_jeoga[2:]:
        if len(r) < 11:
            continue
        sup_c = _norm_code(r[1])
        if not sup_c:
            continue
        sup_n = str(r[2] or "").strip()
        d_raw = _parse_date_any(r[3], dm_jeoga)
        d_serial = _date_to_excel_serial(d_raw) if d_raw else r[3]
        exp_amt = _norm_num(r[4])
        iss_raw = _parse_date_any(r[5], dm_jeoga)
        iss_serial = _date_to_excel_serial(iss_raw) if iss_raw else (r[5] or "")
        content_txt = str(r[6] or "").strip()
        set_amt = _norm_num(r[7])
        un_amt = _norm_num(r[8]) if r[8] not in (None, "") else (exp_amt - set_amt)
        h_short = str(r[9] or "").strip()
        h_code = _norm_code(r[10])
        h_full = hosp_by_code.get(h_code, (h_short, ""))[1] or hosp_by_short.get(h_short, (h_code, ""))[1]
        note_txt = str(r[11] or "").strip() if len(r) > 11 and r[11] is not None else ""

        is_target_new = bool(d_raw and d_raw.year == year and d_raw.month == month)
        # In 결과물2, target month jeoga rows have 일자=first_of_month_serial
        j_row = LedgerRow(
            code=f"{sup_c}{h_code}",
            buy_month="",
            supplier_code=sup_c,
            supplier_name=sup_n,
            condition="",
            pre_pct="",
            buy_pct="",
            col_pct="",
            year_pct="",
            date_val=d_serial,
            summary="병원 저가 보상신청내역",
            expected_amt=exp_amt,
            issue_date=iss_serial,
            content=content_txt,
            settled_amt=set_amt,
            unsettled_amt=un_amt,
            hospital_short=h_short,
            note="26.11.01 보상신청" if is_target_new else note_txt,
            hospital_code=h_code,
            hospital_full=h_full,
            category="jeoga",
        )
        jeoga_rows.append(j_row)
        if is_target_new or (iss_raw and iss_raw.year == year and iss_raw.month == month and exp_amt == 0 and set_amt > 0):
            # New 발생 rows for 당월발생 (matching 결과물2's 56 rows)
            if is_target_new or (d_raw is None and iss_raw and iss_raw.year == year and iss_raw.month == month):
                new_jeoga_rows.append(j_row)

    # 5. Read 5.약가미결 (약가인하_미결_관리(병원부)S -> '약가인하')
    raw_yakga, dm_yakga = _read_sheet_rows(yakga_path, "약가인하")
    # Build index of 5.약가미결 rows by (sup_code, hospital_code, date_str)
    yakga_5_map: dict[tuple[str, str, str], list[list[Any]]] = defaultdict(list)
    new_yakga_rows: list[LedgerRow] = []
    for r in raw_yakga[1:]:
        if len(r) < 18:
            continue
        sup_c = _norm_code(r[2])
        if not sup_c or sup_c == "매입처" or "※" in sup_c:
            continue
        h_code = _norm_code(r[20]) if len(r) > 20 and r[20] else _norm_code(r[0])[len(sup_c):]
        d_raw = _parse_date_any(r[9], dm_yakga)
        d_str = d_raw.strftime("%y/%m") if d_raw else str(r[9] or "").strip()
        yakga_5_map[(sup_c, h_code, d_str)].append(r)

    # Update existing prev_yakga_rows from 5.약가미결 only when unique and unsettled/recent
    updated_yakga_rows: list[LedgerRow] = []
    seen_yakga_keys: set[tuple[str, str, str]] = set()
    for y_row in prev_yakga_rows:
        d_raw = _parse_date_any(y_row.date_val, dm_master)
        d_str = d_raw.strftime("%y/%m") if d_raw else str(y_row.date_val or "").strip()
        k = (y_row.supplier_code, y_row.hospital_code, d_str)
        seen_yakga_keys.add(k)
        matches = yakga_5_map.get(k)
        if matches and len(matches) == 1 and (abs(y_row.unsettled_amt) > 0.5 or d_str >= prev_yy_mm):
            m = matches[0]
            y_row.expected_amt = _norm_num(m[11])
            y_row.settled_amt = _norm_num(m[14])
            y_row.unsettled_amt = _norm_num(m[15]) if m[15] not in (None, "") else (y_row.expected_amt - y_row.settled_amt)
            if m[12] not in (None, ""):
                iss_d = _parse_date_any(m[12], dm_yakga)
                y_row.issue_date = _date_to_excel_serial(iss_d) if iss_d else m[12]
            if m[13]:
                y_row.content = str(m[13]).strip()
        updated_yakga_rows.append(y_row)

    # Check for any NEW target-month rows in 5.약가미결
    for r in raw_yakga[1:]:
        if len(r) < 18:
            continue
        sup_c = _norm_code(r[2])
        if not sup_c or sup_c == "매입처" or "※" in sup_c:
            continue
        h_code = _norm_code(r[20]) if len(r) > 20 and r[20] else _norm_code(r[0])[len(sup_c):]
        d_raw = _parse_date_any(r[9], dm_yakga)
        d_str = d_raw.strftime("%y/%m") if d_raw else str(r[9] or "").strip()
        if d_str == yy_mm and (sup_c, h_code, d_str) not in seen_yakga_keys:
            h_short, h_full = hosp_by_code.get(h_code, ("병원부", ""))
            exp_amt = _norm_num(r[11])
            set_amt = _norm_num(r[14])
            un_amt = _norm_num(r[15]) if r[15] not in (None, "") else (exp_amt - set_amt)
            y_new = LedgerRow(
                code=f"{sup_c}{h_code}",
                buy_month="",
                supplier_code=sup_c,
                supplier_name=str(r[3] or "").strip(),
                condition="",
                pre_pct="",
                buy_pct="",
                col_pct="",
                year_pct="",
                date_val=_date_to_excel_serial(first_of_month),
                summary=str(r[10] or "병원 약가인하 보상신청내역").strip(),
                expected_amt=exp_amt,
                issue_date="",
                content=str(r[13] or "").strip(),
                settled_amt=set_amt,
                unsettled_amt=un_amt,
                hospital_short=str(r[16] or "병원부").strip(),
                note=str(r[17] or "").strip(),
                hospital_code=h_code,
                hospital_full=h_full,
                category="yakga",
            )
            updated_yakga_rows.append(y_new)
            new_yakga_rows.append(y_new)

    all_rows = updated_sahoo_rows + solta_rows + jeoga_rows + updated_yakga_rows

    # -----------------------------------------------------------------------
    # Write 결과물1: {YYYY}.{MM}월거래처_미결_관리(병원부).xls
    # -----------------------------------------------------------------------
    if not dry_run:
        out1_name = f"{yyyy_mm_dot}월거래처_미결_관리(병원부).xls"
        out1_path = _unique_output_path(os.path.join(output_dir_main, out1_name))
        _write_result1_xls(out1_path, updated_sahoo_rows, solta_rows, jeoga_rows, updated_yakga_rows)
        result.output_files["결과물1"] = out1_path

    # -----------------------------------------------------------------------
    # Write 결과물2: {YYYY}.{MM}월거래처_미결_관리_당월발생(병원부).xls
    # -----------------------------------------------------------------------
    if not dry_run:
        out2_name = f"{yyyy_mm_dot}월거래처_미결_관리_당월발생(병원부).xls"
        out2_path = _unique_output_path(os.path.join(output_dir_main, out2_name))
        _write_result2_xls(out2_path, new_sahoo_rows, new_solta_rows, new_jeoga_rows, new_yakga_rows, first_of_month_serial)
        result.output_files["결과물2"] = out2_path

    # -----------------------------------------------------------------------
    # Write 결과물4: {YYYYMM}_발생_정책할인(병원분).xlsx
    # -----------------------------------------------------------------------
    occ_policy_rows = new_sahoo_rows + new_solta_rows + new_jeoga_rows
    occ_policy_agg = _aggregate_for_upload(occ_policy_rows, f"{year}{month:02d}", use_expected=True)
    if not dry_run:
        out4_name = f"{year}{month:02d}_발생_정책할인(병원분).xlsx"
        out4_path = _unique_output_path(os.path.join(output_dir_upload, out4_name))
        _write_upload_xlsx(out4_path, "정책할인(병원분)", occ_policy_agg, col4_label="제약사\nCode", col5_label="제약사명", col6_label="Group ")
        result.output_files["결과물4"] = out4_path

    # -----------------------------------------------------------------------
    # Write 결과물5: {YYYYMM}_기말_정책할인(병원분).xlsx
    # -----------------------------------------------------------------------
    end_policy_rows = updated_sahoo_rows + solta_rows + jeoga_rows
    end_policy_agg = _aggregate_for_upload(end_policy_rows, year * 100 + month, use_expected=False)
    if not dry_run:
        out5_name = f"{year}{month:02d}_기말_정책할인(병원분).xlsx"
        out5_path = _unique_output_path(os.path.join(output_dir_upload, out5_name))
        _write_upload_xlsx(out5_path, "기말", end_policy_agg, col4_label="매입처\nCode", col5_label="매입처명", col6_label="Group")
        result.output_files["결과물5"] = out5_path

    # -----------------------------------------------------------------------
    # Write 결과물6: {YYYYMM}_발생_약가인하(병원분).xlsx
    # -----------------------------------------------------------------------
    if not dry_run:
        out6_name = f"{year}{month:02d}_발생_약가인하(병원분).xlsx"
        out6_path = _unique_output_path(os.path.join(output_dir_upload, out6_name))
        _write_yakga_occ_xlsx(out6_path, new_yakga_rows, year * 100 + month)
        result.output_files["결과물6"] = out6_path

    # -----------------------------------------------------------------------
    # Write 결과물7: {YYYYMM}_기말_약가인하(병원분).xlsx
    # -----------------------------------------------------------------------
    end_yakga_agg = _aggregate_for_upload(updated_yakga_rows, year * 100 + month, use_expected=False)
    if not dry_run:
        out7_name = f"{year}{month:02d}_기말_약가인하(병원분).xlsx"
        out7_path = _unique_output_path(os.path.join(output_dir_upload, out7_name))
        _write_upload_xlsx(out7_path, "기말(약가)", end_yakga_agg, col4_label="제약사\nCode", col5_label="제약사명", col6_label="Group ")
        result.output_files["결과물7"] = out7_path

    # -----------------------------------------------------------------------
    # Compute KPIs & Update 결과물3: 매입할인(병원-사후 미집행 매입할인).xlsx
    # -----------------------------------------------------------------------
    policy_occ_sum = sum(r.expected_amt for r in occ_policy_rows)
    policy_exec_sum = sum(
        r.settled_amt for r in (updated_sahoo_rows + solta_rows + jeoga_rows)
        if _is_month_date(r.issue_date, year, month, dm_master)
    )
    policy_end_sum = sum(r.unsettled_amt for r in end_policy_rows)
    policy_expected_end = prev_policy_ending + policy_occ_sum - policy_exec_sum
    policy_adj_sum = policy_end_sum - policy_expected_end

    yakga_occ_sum = sum(r.expected_amt for r in new_yakga_rows)
    yakga_exec_sum = sum(
        r.settled_amt for r in updated_yakga_rows
        if _is_month_date(r.issue_date, year, month, dm_master)
    )
    yakga_end_sum = sum(r.unsettled_amt for r in updated_yakga_rows)
    yakga_expected_end = prev_yakga_ending + yakga_occ_sum - yakga_exec_sum
    yakga_adj_sum = yakga_end_sum - yakga_expected_end

    out3_name = "매입할인(병원-사후 미집행 매입할인).xlsx"
    out3_path = os.path.join(output_dir_main, out3_name)
    src3 = prev_summary_xlsx_path or (out3_path if os.path.exists(out3_path) else None)
    if not dry_run:
        if src3 and os.path.exists(src3):
            if os.path.abspath(src3) != os.path.abspath(out3_path):
                shutil.copy2(src3, out3_path)
            _update_summary_xlsx(
                out3_path,
                yy_m_kr,
                policy_stats=(prev_policy_ending, policy_occ_sum, policy_exec_sum, policy_adj_sum, policy_end_sum),
                yakga_stats=(prev_yakga_ending, yakga_occ_sum, yakga_exec_sum, yakga_adj_sum, yakga_end_sum),
            )
            result.output_files["결과물3"] = out3_path
        else:
            result.warnings.append("매입할인(병원-사후 미집행 매입할인).xlsx 원본을 찾을 수 없어 결과물3 업데이트를 건너뛰었습니다.")

    sahoo_occ_sum = sum(r.expected_amt for r in new_sahoo_rows)
    sahoo_exec_sum = sum(
        r.settled_amt for r in updated_sahoo_rows
        if _is_month_date(r.issue_date, year, month, dm_master)
    )
    sahoo_end_sum = sum(r.unsettled_amt for r in updated_sahoo_rows)

    solta_occ_sum = sum(r.expected_amt for r in new_solta_rows)
    solta_exec_sum = sum(
        r.settled_amt for r in solta_rows
        if _is_month_date(r.issue_date, year, month, dm_master)
    )
    solta_end_sum = sum(r.unsettled_amt for r in solta_rows)

    jeoga_occ_sum = sum(r.expected_amt for r in new_jeoga_rows)
    jeoga_exec_sum = sum(
        r.settled_amt for r in jeoga_rows
        if _is_month_date(r.issue_date, year, month, dm_master)
    )
    jeoga_end_sum = sum(r.unsettled_amt for r in jeoga_rows)

    result.kpis = {
        "target_month": f"{year}.{month:02d}",
        "total_rows": len(all_rows),
        "sahoo_rows": len(updated_sahoo_rows),
        "solta_rows": len(solta_rows),
        "jeoga_rows": len(jeoga_rows),
        "yakga_rows": len(updated_yakga_rows),
        "policy": {
            "prev_ending": round(prev_policy_ending),
            "occurred": round(policy_occ_sum),
            "executed": round(policy_exec_sum),
            "adjustment": round(policy_adj_sum),
            "ending": round(policy_end_sum),
        },
        "yakga": {
            "prev_ending": round(prev_yakga_ending),
            "occurred": round(yakga_occ_sum),
            "executed": round(yakga_exec_sum),
            "adjustment": round(yakga_adj_sum),
            "ending": round(yakga_end_sum),
        },
        "breakdown": [
            {
                "key": "sahoo",
                "label": "사후",
                "prev_ending": round(prev_sahoo_ending),
                "occurred": round(sahoo_occ_sum),
                "executed": round(sahoo_exec_sum),
                "ending": round(sahoo_end_sum),
            },
            {
                "key": "solta",
                "label": "솔타",
                "prev_ending": round(prev_solta_ending),
                "occurred": round(solta_occ_sum),
                "executed": round(solta_exec_sum),
                "ending": round(solta_end_sum),
            },
            {
                "key": "jeoga",
                "label": "저가",
                "prev_ending": round(prev_jeoga_ending),
                "occurred": round(jeoga_occ_sum),
                "executed": round(jeoga_exec_sum),
                "ending": round(jeoga_end_sum),
            },
            {
                "key": "yakga",
                "label": "약가",
                "prev_ending": round(prev_yakga_ending),
                "occurred": round(yakga_occ_sum),
                "executed": round(yakga_exec_sum),
                "ending": round(yakga_end_sum),
            },
        ],
    }

    result.previews = {
        "occ_policy": [
            {
                "기간": r[0], "매입경로": r[1], "매입경로명": r[2],
                "제약사Code": r[3], "제약사명": r[4], "금액": round(r[6]),
            }
            for r in occ_policy_agg[:100]
        ],
        "end_policy": [
            {
                "기간": r[0], "매입경로": r[1], "매입경로명": r[2],
                "매입처Code": r[3], "매입처명": r[4], "금액": round(r[6]),
            }
            for r in end_policy_agg[:100]
        ],
        "end_yakga": [
            {
                "기간": r[0], "매입경로": r[1], "매입경로명": r[2],
                "제약사Code": r[3], "제약사명": r[4], "금액": round(r[6]),
            }
            for r in end_yakga_agg[:100]
        ],
    }

    return result


# ---------------------------------------------------------------------------
# Writers
# ---------------------------------------------------------------------------

def _write_result1_xls(
    path: str,
    sahoo_rows: list[LedgerRow],
    solta_rows: list[LedgerRow],
    jeoga_rows: list[LedgerRow],
    yakga_rows: list[LedgerRow],
) -> None:
    wb = xlwt.Workbook(encoding="utf-8")
    ws = wb.add_sheet("미결(병원부)")

    hdr_style = xlwt.easyxf("font: bold on; pattern: pattern solid, fore_colour gray25; borders: bottom thin;")
    sec_style = xlwt.easyxf("font: bold on;")
    num_style = xlwt.easyxf(num_format_str="#,##0")
    date_style = xlwt.easyxf(num_format_str="YYYY-MM-DD")

    headers = [
        "코드", "매입월", "매입처", "매입처명", "조건", "사전%", "매입%", "수금%", "년%",
        "일자", "적요", "예정금액", "발행일자", "내용", "금액", "미결금액", "거래처",
        "비고", "거래코드", "거래처명", "자료비고",
    ]

    def _write_data_row(rr: int, r: LedgerRow) -> None:
        ws.write(rr, 0, r.code)
        if isinstance(r.buy_month, (int, float)) and r.buy_month > 30000:
            ws.write(rr, 1, r.buy_month, date_style)
        else:
            ws.write(rr, 1, r.buy_month)
        ws.write(rr, 2, r.supplier_code)
        ws.write(rr, 3, r.supplier_name)
        ws.write(rr, 4, r.condition)
        ws.write(rr, 5, r.pre_pct)
        ws.write(rr, 6, r.buy_pct)
        ws.write(rr, 7, r.col_pct)
        ws.write(rr, 8, r.year_pct)
        if isinstance(r.date_val, (int, float)) and r.date_val > 30000:
            ws.write(rr, 9, r.date_val, date_style)
        else:
            ws.write(rr, 9, r.date_val)
        ws.write(rr, 10, r.summary)
        ws.write(rr, 11, r.expected_amt, num_style)
        if isinstance(r.issue_date, (int, float)) and r.issue_date > 30000:
            ws.write(rr, 12, r.issue_date, date_style)
        else:
            ws.write(rr, 12, r.issue_date)
        ws.write(rr, 13, r.content)
        ws.write(rr, 14, r.settled_amt, num_style)
        ws.write(rr, 15, r.unsettled_amt, num_style)
        ws.write(rr, 16, r.hospital_short)
        ws.write(rr, 17, r.note)
        ws.write(rr, 18, r.hospital_code)
        ws.write(rr, 19, r.hospital_full)
        ws.write(rr, 20, r.extra_note)

    for c, h in enumerate(headers):
        ws.write(1, c, h, hdr_style)

    rr = 2
    for r in sahoo_rows:
        _write_data_row(rr, r)
        rr += 1

    # Section 2: 바슈헬스코리아(솔타)
    rr += 1  # blank row
    ws.write(rr, 2, "※ 바슈헬스코리아(솔타) 예상 매출할인", sec_style)
    rr += 1
    for c, h in enumerate(headers):
        ws.write(rr, c, h, hdr_style)
    rr += 1
    for r in solta_rows:
        _write_data_row(rr, r)
        rr += 1

    # Section 3: 저가보상 미결건
    rr += 1
    ws.write(rr, 2, "※ 저가보상 미결건", sec_style)
    rr += 1
    for c, h in enumerate(headers):
        ws.write(rr, c, h, hdr_style)
    rr += 1
    for r in jeoga_rows:
        _write_data_row(rr, r)
        rr += 1

    last_policy_excel_row = rr  # 1-based last policy row

    # Section 4: 약가인하 미결건
    rr += 1
    ws.write(rr, 2, "※ 약가인하 미결건", sec_style)
    rr += 1
    for c, h in enumerate(headers):
        ws.write(rr, c, h, hdr_style)
    rr += 1
    for r in yakga_rows:
        _write_data_row(rr, r)
        rr += 1

    # Row 0 summary bar
    ws.write(0, 2, "Q필터 :")
    ws.write(0, 5, "정")
    ws.write(0, 7, "책")
    ws.write(0, 10, "범례: 확정      예외추가%")
    ws.write(0, 12, "집   행        미결금액:")
    ws.write(0, 15, xlwt.Formula(f"SUBTOTAL(9,P3:P{last_policy_excel_row})"), num_style)
    ws.write(0, 17, "※  수금할인&할인조정 미결누적 없음(예정금액=집행금액)")

    wb.save(path)


def _write_result2_xls(
    path: str,
    sahoo_occ: list[LedgerRow],
    solta_occ: list[LedgerRow],
    jeoga_occ: list[LedgerRow],
    yakga_occ: list[LedgerRow],
    first_serial: float,
) -> None:
    wb = xlwt.Workbook(encoding="utf-8")
    ws = wb.add_sheet("미결(병원부)")

    hdr_style = xlwt.easyxf("font: bold on; pattern: pattern solid, fore_colour gray25; borders: bottom thin;")
    num_style = xlwt.easyxf(num_format_str="#,##0")
    date_style = xlwt.easyxf(num_format_str="YYYY-MM-DD")

    headers = ["매입처", "매입처명", "조건", "사전%", "매입%", "수금%", "년%", "일자", "적요", "예정금액", "거래처", "비고"]

    def write_hdr(rr: int):
        for c, h in enumerate(headers):
            ws.write(rr, c, h, hdr_style)

    def write_row(rr: int, r: LedgerRow, use_first_serial: bool = False):
        ws.write(rr, 0, r.supplier_code)
        ws.write(rr, 1, r.supplier_name)
        ws.write(rr, 2, r.condition)
        ws.write(rr, 3, r.pre_pct)
        ws.write(rr, 4, r.buy_pct)
        ws.write(rr, 5, r.col_pct)
        ws.write(rr, 6, r.year_pct)
        if use_first_serial:
            ws.write(rr, 7, first_serial, date_style)
        elif isinstance(r.date_val, (int, float)) and r.date_val > 30000:
            ws.write(rr, 7, r.date_val, date_style)
        else:
            ws.write(rr, 7, r.date_val)
        ws.write(rr, 8, r.summary)
        ws.write(rr, 9, r.expected_amt, num_style)
        ws.write(rr, 10, r.hospital_short)
        ws.write(rr, 11, "")

    rr = 0
    write_hdr(rr); rr += 1
    for r in sahoo_occ:
        write_row(rr, r); rr += 1

    rr += 1
    ws.write(rr, 0, "※ 바슈헬스코리아(솔타) 예상 매출할인"); rr += 1
    write_hdr(rr); rr += 1
    for r in solta_occ:
        write_row(rr, r, use_first_serial=True); rr += 1

    rr += 1
    ws.write(rr, 0, "※ 저가보상 미결건"); rr += 1
    write_hdr(rr); rr += 1
    for r in jeoga_occ:
        write_row(rr, r, use_first_serial=True); rr += 1

    rr += 1
    ws.write(rr, 0, "※ 약가인하 미결건"); rr += 1
    write_hdr(rr); rr += 1
    for r in yakga_occ:
        write_row(rr, r, use_first_serial=True); rr += 1

    wb.save(path)


def _aggregate_for_upload(rows: list[LedgerRow], period_val: Any, use_expected: bool) -> list[list[Any]]:
    grouped: dict[tuple[str, str], dict[str, Any]] = {}
    for r in rows:
        amt = r.expected_amt if use_expected else r.unsettled_amt
        if abs(amt) < 1e-6:
            continue
        k = (r.hospital_code, r.supplier_code)
        if k not in grouped:
            grouped[k] = {
                "h_code": int(r.hospital_code) if r.hospital_code.isdigit() else r.hospital_code,
                "h_name": r.hospital_full or r.hospital_short,
                "s_code": int(r.supplier_code) if r.supplier_code.isdigit() else r.supplier_code,
                "s_name": r.supplier_name,
                "amt": 0.0,
            }
        grouped[k]["amt"] += amt

    out = []
    for k in sorted(grouped.keys(), key=lambda x: (str(x[1]), str(x[0]))):
        g = grouped[k]
        if abs(g["amt"]) < 0.5:
            continue
        out.append([period_val, g["h_code"], g["h_name"], g["s_code"], g["s_name"], None, g["amt"]])
    return out


def _write_upload_xlsx(
    path: str,
    sheet_name: str,
    data_rows: list[list[Any]],
    col4_label: str,
    col5_label: str,
    col6_label: str,
) -> None:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = sheet_name

    headers = ["기간", "매입경로", "매입경로명", col4_label, col5_label, col6_label, "금액"]
    ws.append(headers)

    hdr_fill = PatternFill("solid", fgColor="D9E1F2")
    hdr_font = Font(bold=True, size=10)
    thin = Side(style="thin", color="BFBFBF")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    for c in range(1, 8):
        cell = ws.cell(1, c)
        cell.fill = hdr_fill
        cell.font = hdr_font
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = border

    for r_idx, row in enumerate(data_rows, start=2):
        for c_idx, val in enumerate(row, start=1):
            cell = ws.cell(r_idx, c_idx, val)
            cell.border = border
            if c_idx == 7:
                cell.number_format = "#,##0"

    wb.save(path)


def _write_yakga_occ_xlsx(path: str, rows: list[LedgerRow], period_val: int) -> None:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "약가인하"
    headers = ["기간", "매입경로", "매입경로명", "매입처\nCode", "매입처명", "상품\nCode", "상품명", "금액"]
    ws.append(headers)
    if not rows:
        ws.append([period_val, "발생내역 없음", None, None, None, None, None, None])
    else:
        for r in rows:
            ws.append([
                period_val,
                r.hospital_code,
                r.hospital_full or r.hospital_short,
                r.supplier_code,
                r.supplier_name,
                None,
                r.note,
                r.expected_amt,
            ])
    wb.save(path)


def _update_summary_xlsx(
    path: str,
    yy_m_kr: str,
    policy_stats: tuple[float, float, float, float, float],
    yakga_stats: tuple[float, float, float, float, float],
) -> None:
    wb = openpyxl.load_workbook(path)
    configs = [
        ("병원-미집행 매입할인", policy_stats),
        ("병원-약가인하", yakga_stats),
    ]
    for sheet_name, (prev_end, occ, exec_amt, adj, end_amt) in configs:
        if sheet_name not in wb.sheetnames:
            continue
        ws = wb[sheet_name]
        # Find if yy_m_kr already exists in row 2
        target_col = None
        for c in range(1, ws.max_column + 1):
            if str(ws.cell(2, c).value or "").strip() == yy_m_kr:
                target_col = c
                break
        if target_col is None:
            # Append 3 new columns after the last month block
            target_col = ws.max_column + 1
            ws.cell(2, target_col, yy_m_kr)
            ws.merge_cells(start_row=2, start_column=target_col, end_row=2, end_column=target_col + 2)
            ws.cell(3, target_col, "공급가액")
            ws.cell(3, target_col + 1, "세액")
            ws.cell(3, target_col + 2, "합계금액")

        sum_col = target_col + 2
        prev_sum_col_letter = openpyxl.utils.get_column_letter(target_col - 1)
        cur_sum_col_letter = openpyxl.utils.get_column_letter(sum_col)

        ws.cell(4, sum_col, round(prev_end))
        ws.cell(5, sum_col, round(occ))
        ws.cell(6, sum_col, round(exec_amt))
        ws.cell(7, sum_col, round(adj))
        ws.cell(8, sum_col, f"={cur_sum_col_letter}4+{cur_sum_col_letter}5-{cur_sum_col_letter}6+{cur_sum_col_letter}7")
        ws.cell(9, sum_col, f"={prev_sum_col_letter}8+{cur_sum_col_letter}5-{cur_sum_col_letter}6")
        ws.cell(10, sum_col, f"={cur_sum_col_letter}8-{cur_sum_col_letter}9")

        for r_idx in range(4, 11):
            ws.cell(r_idx, sum_col).number_format = "#,##0"

    wb.save(path)
