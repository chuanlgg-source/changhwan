#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
지급결과보고(현금/어음) 자동 생성 및 최종금액 일치 검증 엔진.
- 기본양식: 직전월 지급결과보고*.xlsx (현금, 어음 시트) -> 기존 당월 확정값을 전월값으로 전환
- 참조파일: 당월 결재집행비교*.xlsx (내역 시트) -> 당월 예정금액, 확정금액, 어음만기일 참조
- 전월·당월(예정/확정) 모두 0원인 거래처 제외, 매입처명 오름차순(어음은 만기일순) 정렬
- 비고란은 비워두고 Excel COM으로 기존 서식 100% 유지 저장
"""

import argparse
from collections import defaultdict
from datetime import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

import openpyxl

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")


def norm_code(val):
    if val is None:
        return ""
    if isinstance(val, float):
        return str(int(val)) if val.is_integer() else str(val).strip()
    if isinstance(val, int):
        return str(val)
    s = str(val).strip()
    if s.endswith(".0") and s[:-2].isdigit():
        return s[:-2]
    return s


def to_number(val):
    if val is None or val == "":
        return 0.0
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).replace(",", "").strip()
    try:
        return float(s)
    except ValueError:
        return 0.0


def fmt_date(val):
    if val is None or val == "":
        return None
    if isinstance(val, datetime):
        return val.strftime("%Y-%m-%d")
    s = str(val).strip()
    m = re.search(r"(20\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})", s)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    return None


def extract_target_year_month(comparison_path, template_path):
    """결재집행비교 파일명/시트에서 당월 (YYYY, MM) 추출"""
    comp_name = os.path.basename(comparison_path)
    matches = re.findall(r"(20\d{2})\.(\d{1,2})", comp_name)
    if matches:
        y, m = int(matches[-1][0]), int(matches[-1][1])
        return y, m
    # fallback: 템플릿 파일명의 다음 달
    tmpl_name = os.path.basename(template_path)
    m2 = re.search(r"(20\d{2})년\s*(\d{1,2})월", tmpl_name)
    if m2:
        y, m = int(m2.group(1)), int(m2.group(2))
        return (y + 1, 1) if m == 12 else (y, m + 1)
    now = datetime.now()
    return now.year, now.month


def prev_ym(y, m):
    return (y - 1, 12) if m <= 1 else (y, m - 1)


def parse_template_report(template_path):
    """직전월 지급결과보고*.xlsx 파싱 (기존 당월 확정값 -> 새 전월값으로 전환)"""
    wb = openpyxl.load_workbook(template_path, data_only=True)
    if "현금" not in wb.sheetnames or "어음" not in wb.sheetnames:
        raise ValueError(f"지급결과보고 기본양식에 '현금', '어음' 시트가 필요합니다. (현재: {wb.sheetnames})")

    ws_cash = wb["현금"]
    old_cash_last = 5
    cash_prev = {}  # (buyerCode, buyerName) -> prevAmount
    for r in range(6, ws_cash.max_row + 1):
        bc = norm_code(ws_cash.cell(r, 1).value)
        bn = str(ws_cash.cell(r, 2).value or "").strip()
        if not bc and not bn:
            continue
        old_cash_last = r
        # 기존 E열(5) 당월 확정금액 -> 새 전월 결제금액
        confirmed_amt = round(to_number(ws_cash.cell(r, 5).value))
        key = (bc, bn)
        cash_prev[key] = cash_prev.get(key, 0) + confirmed_amt

    ws_bill = wb["어음"]
    old_bill_last = 5
    bill_prev = defaultdict(list)  # (buyerCode, buyerName) -> [{dueDate, amount}]
    for r in range(6, ws_bill.max_row + 1):
        bc = norm_code(ws_bill.cell(r, 1).value)
        bn = str(ws_bill.cell(r, 2).value or "").strip()
        if not bc and not bn:
            continue
        old_bill_last = r
        # 기존 G열(7) 확정 어음만기일, H열(8) 당월 확정금액 -> 새 전월 어음만기일/결제금액
        due = fmt_date(ws_bill.cell(r, 7).value) or fmt_date(ws_bill.cell(r, 5).value)
        confirmed_amt = round(to_number(ws_bill.cell(r, 8).value))
        if confirmed_amt != 0:
            bill_prev[(bc, bn)].append({"dueDate": due, "amount": confirmed_amt})

    # 만기일 오름차순 정렬
    for k in bill_prev:
        bill_prev[k].sort(key=lambda x: x["dueDate"] or "9999-99-99")

    return {
        "cashSheet": "현금",
        "billSheet": "어음",
        "oldCashLastRow": old_cash_last,
        "oldBillLastRow": old_bill_last,
        "cashPrev": cash_prev,
        "billPrev": bill_prev,
        "cashPrevTotal": sum(cash_prev.values()),
        "billPrevTotal": sum(x["amount"] for lst in bill_prev.values() for x in lst),
    }


def parse_comparison_reference(comparison_path):
    """당월 결재집행비교*.xlsx 의 '내역' 시트에서 현금/어음 예정·확정금액 및 만기일 집계"""
    wb = openpyxl.load_workbook(comparison_path, data_only=True)
    detail_sheet = None
    for name in wb.sheetnames:
        if "내역" in name:
            detail_sheet = name
            break
    if not detail_sheet:
        raise ValueError(f"결재집행비교 파일에 '내역' 시트가 없습니다. (현재: {wb.sheetnames})")

    ws = wb[detail_sheet]

    # 헤더(R3) 기반 열 탐색 (기본: B=2 매입처, C=3 매입처명, F=6 전월, G=7 예정, H=8 유형, I=9 예정만기일, L=12 확정금액, M=13 만기일수정)
    col_prev, col_plan, col_kind, col_due, col_conf, col_due_mod = 6, 7, 8, 9, 12, 13
    for c in range(1, min(20, ws.max_column + 1)):
        hv = re.sub(r"\s+", "", str(ws.cell(3, c).value or ""))
        if "지급금액" in hv:
            col_prev = c
        elif "예정" in hv and "금액" in hv:
            col_plan = c
        elif hv == "유형":
            col_kind = c
        elif "예정" in hv and "만기일" in hv:
            col_due = c
        elif "확정금액" in hv:
            col_conf = c
        elif "만기일수정" in hv:
            col_due_mod = c

    cash_curr = defaultdict(lambda: {"planned": 0, "confirmed": 0, "prevRef": 0})
    bill_curr = defaultdict(lambda: defaultdict(lambda: {"planned": 0, "confirmed": 0, "plannedDue": None, "confirmedDue": None}))

    ref_totals = {
        "cashPrevRef": 0,
        "cashPlanned": 0,
        "cashConfirmed": 0,
        "billPrevRef": 0,
        "billPlanned": 0,
        "billConfirmed": 0,
    }

    for r in range(4, ws.max_row + 1):
        b_val = ws.cell(r, 2).value
        c_val = ws.cell(r, 3).value
        if b_val is None and c_val is None:
            continue
        kind = str(ws.cell(r, col_kind).value or "").strip()
        if kind not in ("현금", "어음"):
            continue

        bc = norm_code(b_val)
        bn = str(c_val or "").strip()
        prev_amt = round(to_number(ws.cell(r, col_prev).value))
        plan_amt = round(to_number(ws.cell(r, col_plan).value))
        conf_amt = round(to_number(ws.cell(r, col_conf).value))

        if kind == "현금":
            ref_totals["cashPrevRef"] += prev_amt
            ref_totals["cashPlanned"] += plan_amt
            ref_totals["cashConfirmed"] += conf_amt
            if plan_amt != 0 or conf_amt != 0:
                rec = cash_curr[(bc, bn)]
                rec["planned"] += plan_amt
                rec["confirmed"] += conf_amt
                rec["prevRef"] += prev_amt
        else:
            ref_totals["billPrevRef"] += prev_amt
            ref_totals["billPlanned"] += plan_amt
            ref_totals["billConfirmed"] += conf_amt
            if plan_amt != 0 or conf_amt != 0:
                due_plan = fmt_date(ws.cell(r, col_due).value)
                due_mod = fmt_date(ws.cell(r, col_due_mod).value)
                due_conf = due_mod or due_plan
                # 어음은 (매입처코드, 매입처명) 내에서 만기일별로 분리 집계 (보령제약, 한국팜비오 등)
                group_due_key = due_plan or due_conf or ""
                rec = bill_curr[(bc, bn)][group_due_key]
                rec["planned"] += plan_amt
                rec["confirmed"] += conf_amt
                if due_plan and not rec["plannedDue"]:
                    rec["plannedDue"] = due_plan
                if due_conf and conf_amt != 0:
                    rec["confirmedDue"] = due_conf

    return {
        "cashCurr": cash_curr,
        "billCurr": bill_curr,
        "refTotals": ref_totals,
    }


def build_report_rows(tmpl, ref):
    # --- 1. 현금 행 구성 ---
    all_cash_keys = set(tmpl["cashPrev"].keys()) | set(ref["cashCurr"].keys())
    cash_rows = []
    for bc, bn in all_cash_keys:
        prev_amt = tmpl["cashPrev"].get((bc, bn), 0)
        curr = ref["cashCurr"].get((bc, bn), {"planned": 0, "confirmed": 0})
        plan_amt = curr["planned"]
        conf_amt = curr["confirmed"]
        # 전월·당월(예정/확정) 모두 0원이면 제외
        if prev_amt == 0 and plan_amt == 0 and conf_amt == 0:
            continue
        cash_rows.append({
            "buyerCode": bc,
            "buyerName": bn,
            "prevAmount": prev_amt,
            "plannedAmount": plan_amt,
            "confirmedAmount": conf_amt,
        })
    cash_rows.sort(key=lambda x: (x["buyerName"], x["buyerCode"]))

    # --- 2. 어음 행 구성 (매입처별 만기일 다건 분리 매칭) ---
    all_bill_keys = set(tmpl["billPrev"].keys()) | set(ref["billCurr"].keys())
    bill_rows = []
    for bc, bn in all_bill_keys:
        prev_list = list(tmpl["billPrev"].get((bc, bn), []))
        curr_due_map = ref["billCurr"].get((bc, bn), {})
        curr_list = []
        for due_key, vals in sorted(curr_due_map.items(), key=lambda kv: kv[0] or "9999-99-99"):
            if vals["planned"] == 0 and vals["confirmed"] == 0:
                continue
            curr_list.append({
                "plannedDue": vals["plannedDue"],
                "planned": vals["planned"],
                "confirmedDue": vals["confirmedDue"] if vals["confirmed"] != 0 else None,
                "confirmed": vals["confirmed"],
            })

        max_len = max(len(prev_list), len(curr_list))
        for i in range(max_len):
            p = prev_list[i] if i < len(prev_list) else {"dueDate": None, "amount": 0}
            c = curr_list[i] if i < len(curr_list) else {"plannedDue": None, "planned": 0, "confirmedDue": None, "confirmed": 0}
            if p["amount"] == 0 and c["planned"] == 0 and c["confirmed"] == 0:
                continue
            bill_rows.append({
                "buyerCode": bc,
                "buyerName": bn,
                "prevDueDate": p["dueDate"],
                "prevAmount": p["amount"],
                "plannedDueDate": c["plannedDue"],
                "plannedAmount": c["planned"],
                "confirmedDueDate": c["confirmedDue"],
                "confirmedAmount": c["confirmed"],
            })

    bill_rows.sort(key=lambda x: (x["buyerName"], x["buyerCode"], x["plannedDueDate"] or x["prevDueDate"] or "9999-99-99"))
    return cash_rows, bill_rows


def run_com_script(plan_data):
    script_dir = os.path.dirname(os.path.abspath(__file__))
    ps1_path = os.path.join(script_dir, "apply_payment_result_com.ps1")

    with tempfile.NamedTemporaryFile(mode="w", suffix=".json", encoding="utf-8", delete=False) as tf:
        json.dump(plan_data, tf, ensure_ascii=False)
        plan_path = tf.name

    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1_path, "-PlanPath", plan_path],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
        )
        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()
        if proc.returncode != 0:
            raise RuntimeError(f"Excel COM 실행 실패 (code={proc.returncode}): {stdout or stderr}")
        lines = [ln.strip() for ln in stdout.splitlines() if ln.strip()]
        if not lines:
            raise RuntimeError(f"Excel COM 출력이 비어있습니다. stderr={stderr}")
        return json.loads(lines[-1])
    finally:
        try:
            os.remove(plan_path)
        except OSError:
            pass


def main():
    parser = argparse.ArgumentParser(description="지급결과보고 자동 생성 및 검증")
    parser.add_argument("--template", required=True, help="직전월 지급결과보고*.xlsx 경로")
    parser.add_argument("--comparison", required=True, help="당월 결재집행비교*.xlsx 경로")
    parser.add_argument("--output-dir", default="", help="출력 폴더 (생략 시 기본양식 폴더)")
    parser.add_argument("--output-path", default="", help="직접 지정 출력 파일 경로")
    parser.add_argument("--dry-run", action="store_true", help="실제 생성 없이 미리보기")
    args = parser.parse_args()

    try:
        if not os.path.exists(args.template):
            raise FileNotFoundError(f"지급결과보고 기본양식을 찾을 수 없습니다: {args.template}")
        if not os.path.exists(args.comparison):
            raise FileNotFoundError(f"결재집행비교 파일을 찾을 수 없습니다: {args.comparison}")

        target_year, target_month = extract_target_year_month(args.comparison, args.template)
        prev_year, prev_month = prev_ym(target_year, target_month)

        out_dir = args.output_dir or os.path.dirname(os.path.abspath(args.template))
        out_name = f"지급결과보고{target_year}년{target_month:02d}월Re.xlsx"
        output_path = args.output_path or os.path.join(out_dir, out_name)

        tmpl = parse_template_report(args.template)
        ref = parse_comparison_reference(args.comparison)
        cash_rows, bill_rows = build_report_rows(tmpl, ref)

        planned_summary = {
            "cashPrevSum": sum(x["prevAmount"] for x in cash_rows),
            "cashPlannedSum": sum(x["plannedAmount"] for x in cash_rows),
            "cashConfirmedSum": sum(x["confirmedAmount"] for x in cash_rows),
            "billPrevSum": sum(x["prevAmount"] for x in bill_rows),
            "billPlannedSum": sum(x["plannedAmount"] for x in bill_rows),
            "billConfirmedSum": sum(x["confirmedAmount"] for x in bill_rows),
        }

        if args.dry_run:
            rt = ref["refTotals"]
            verif = {
                "cashPrevDiff": planned_summary["cashPrevSum"] - tmpl["cashPrevTotal"],
                "cashPlannedDiff": planned_summary["cashPlannedSum"] - rt["cashPlanned"],
                "cashConfirmedDiff": planned_summary["cashConfirmedSum"] - rt["cashConfirmed"],
                "billPrevDiff": planned_summary["billPrevSum"] - tmpl["billPrevTotal"],
                "billPlannedDiff": planned_summary["billPlannedSum"] - rt["billPlanned"],
                "billConfirmedDiff": planned_summary["billConfirmedSum"] - rt["billConfirmed"],
            }
            verif["isExactMatch"] = all(v == 0 for v in verif.values())
            print(json.dumps({
                "ok": True,
                "dryRun": True,
                "targetYear": target_year,
                "targetMonth": target_month,
                "prevMonth": prev_month,
                "outputPath": os.path.abspath(output_path),
                "outputName": os.path.basename(output_path),
                "cashRowCount": len(cash_rows),
                "billRowCount": len(bill_rows),
                "templatePrev": {"cash": tmpl["cashPrevTotal"], "bill": tmpl["billPrevTotal"]},
                "referenceTotals": rt,
                "result": planned_summary,
                "verification": verif,
            }, ensure_ascii=False))
            return

        # 기본양식 파일을 출력 경로로 복사 후 Excel COM 반영 (서식 100% 보존)
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        if os.path.abspath(args.template) != os.path.abspath(output_path):
            shutil.copy2(args.template, output_path)

        plan_data = {
            "outputPath": os.path.abspath(output_path),
            "cashSheet": tmpl["cashSheet"],
            "billSheet": tmpl["billSheet"],
            "targetMonth": target_month,
            "prevMonth": prev_month,
            "oldCashLastRow": tmpl["oldCashLastRow"],
            "oldBillLastRow": tmpl["oldBillLastRow"],
            "cashRows": cash_rows,
            "billRows": bill_rows,
        }

        com_res = run_com_script(plan_data)
        if not com_res.get("ok"):
            raise RuntimeError(com_res.get("error") or "Excel COM 처리 실패")

        rt = ref["refTotals"]
        verif = {
            "cashPrevDiff": round(com_res["cashPrevSum"]) - tmpl["cashPrevTotal"],
            "cashPlannedDiff": round(com_res["cashPlannedSum"]) - rt["cashPlanned"],
            "cashConfirmedDiff": round(com_res["cashConfirmedSum"]) - rt["cashConfirmed"],
            "billPrevDiff": round(com_res["billPrevSum"]) - tmpl["billPrevTotal"],
            "billPlannedDiff": round(com_res["billPlannedSum"]) - rt["billPlanned"],
            "billConfirmedDiff": round(com_res["billConfirmedSum"]) - rt["billConfirmed"],
        }
        verif["isExactMatch"] = all(v == 0 for v in verif.values())

        print(json.dumps({
            "ok": True,
            "dryRun": False,
            "targetYear": target_year,
            "targetMonth": target_month,
            "prevMonth": prev_month,
            "outputPath": com_res["outputPath"],
            "outputName": os.path.basename(com_res["outputPath"]),
            "cashRowCount": com_res["cashRowCount"],
            "billRowCount": com_res["billRowCount"],
            "templatePrev": {"cash": tmpl["cashPrevTotal"], "bill": tmpl["billPrevTotal"]},
            "referenceTotals": rt,
            "result": {
                "cashPrevSum": round(com_res["cashPrevSum"]),
                "cashPlannedSum": round(com_res["cashPlannedSum"]),
                "cashConfirmedSum": round(com_res["cashConfirmedSum"]),
                "cashDiffSum": round(com_res["cashDiffSum"]),
                "billPrevSum": round(com_res["billPrevSum"]),
                "billPlannedSum": round(com_res["billPlannedSum"]),
                "billConfirmedSum": round(com_res["billConfirmedSum"]),
                "billDiffSum": round(com_res["billDiffSum"]),
            },
            "verification": verif,
        }, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
