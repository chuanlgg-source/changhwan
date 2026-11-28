#!/usr/bin/env python3
"""
고양시테니스협회(gytennis.or.kr) 안드로이드(Termux) / PC 겸용 외부 자동예약 툴
- PWD.txt 자동 읽기
- 최대 10개 예약 목표 세트 순차 실행
- 코트 선택 -> 예약하기 -> 일일예약 주문/결제 -> 결제하기 -> 결제창 전환 후 유저 개입
"""

import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

from selenium import webdriver
from selenium.common.exceptions import (
    NoAlertPresentException,
    NoSuchElementException,
    TimeoutException,
    WebDriverException,
)
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By

BASE_URL = "https://www.gytennis.or.kr"
ALL_TIME_SLOTS = ["06:00", "08:00", "10:00", "12:00", "14:00", "16:00", "18:00", "20:00"]
MAX_TARGET_SETS = 10


def log(msg: str) -> None:
    ts = datetime.now().strftime("%H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


def notify_android(title: str, content: str) -> None:
    """Termux 환경이면 진동/알림을 울리고, 아니면 터미널 벨을 울립니다."""
    try:
        subprocess.run(["termux-vibrate", "-d", "600"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(
            ["termux-notification", "--title", title, "--content", content, "--priority", "high"],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except FileNotFoundError:
        print("\a", end="", flush=True)


def load_credentials(pwd_path: Path) -> tuple[str, str]:
    if not pwd_path.exists():
        raise FileNotFoundError(f"계정 파일을 찾을 수 없습니다: {pwd_path}")
    text = pwd_path.read_text(encoding="utf-8")
    id_m = re.search(r"회원아이디\s*[:=]\s*(\S+)", text)
    pw_m = re.search(r"비밀번호\s*[:=]\s*(\S+)", text)
    if not id_m or not pw_m:
        raise ValueError("PWD.txt 형식이 올바르지 않습니다. (회원아이디 : ... / 비밀번호 : ...)")
    return id_m.group(1).strip(), pw_m.group(1).strip()


def load_config(cfg_path: Path) -> dict:
    with cfg_path.open("r", encoding="utf-8") as f:
        cfg = json.load(f)
    targets = [t for t in cfg.get("targets", []) if t.get("enabled", True)]
    if len(targets) > MAX_TARGET_SETS:
        log(f"예약 목표는 최대 {MAX_TARGET_SETS}개 세트까지 지원됩니다. 상위 {MAX_TARGET_SETS}개만 사용합니다.")
        targets = targets[:MAX_TARGET_SETS]
    cfg["active_targets"] = targets
    return cfg


def create_driver() -> webdriver.Chrome:
    opts = Options()
    # Termux X11 또는 PC 화면 표시용 설정
    if os.environ.get("DISPLAY"):
        log(f"DISPLAY={os.environ['DISPLAY']} 화면 모드로 실행합니다.")
    else:
        log("DISPLAY 환경변수가 없어 기본 창 모드로 시도합니다. (Termux에서는 Termux:X11 또는 VNC 필요)")

    opts.add_argument("--no-sandbox")
    opts.add_argument("--disable-dev-shm-usage")
    opts.add_argument("--disable-blink-features=AutomationControlled")

    # Termux Chromium 경로 자동 감지
    for bin_path in ("/data/data/com.termux/files/usr/bin/chromium-browser", "/data/data/com.termux/files/usr/bin/chromium"):
        if os.path.exists(bin_path):
            opts.binary_location = bin_path
            break

    driver_path = "/data/data/com.termux/files/usr/bin/chromedriver"
    if os.path.exists(driver_path):
        return webdriver.Chrome(service=Service(driver_path), options=opts)
    return webdriver.Chrome(options=opts)


def dismiss_native_alert(driver: webdriver.Chrome) -> str | None:
    try:
        alert = driver.switch_to.alert
        txt = alert.text
        alert.accept()
        log(f"알림창 자동확인: {txt}")
        return txt
    except NoAlertPresentException:
        return None


def dismiss_swal(driver: webdriver.Chrome) -> str | None:
    try:
        popups = driver.find_elements(By.CSS_SELECTOR, ".swal2-popup")
        if not popups:
            return None
        title = ""
        body = ""
        try:
            title = driver.find_element(By.CSS_SELECTOR, "#swal2-title, .swal2-title").text.strip()
        except NoSuchElementException:
            pass
        try:
            body = driver.find_element(By.CSS_SELECTOR, "#swal2-html-container, .swal2-html-container").text.strip()
        except NoSuchElementException:
            pass
        msg = f"{title} {body}".strip()
        btns = driver.find_elements(By.CSS_SELECTOR, "button.swal2-confirm")
        if btns:
            btns[0].click()
        return msg
    except WebDriverException:
        return None


def close_main_popups(driver: webdriver.Chrome) -> None:
    popups = driver.find_elements(By.CSS_SELECTOR, "div.pops")
    closed = 0
    for pop in popups:
        if not pop.is_displayed():
            continue
        chks = pop.find_elements(By.CSS_SELECTOR, ".pops_footer input[type='checkbox'].popupChk, input[type='checkbox']")
        if chks and not chks[0].is_selected():
            chks[0].click()
        btns = pop.find_elements(By.CSS_SELECTOR, ".pops_footer button[type='button'], .pops_header button[type='button']")
        if btns:
            btns[0].click()
            closed += 1
    if closed:
        log(f"팝업 {closed}개 닫음")


def ensure_logged_in(driver: webdriver.Chrome, user_id: str, user_pw: str) -> None:
    driver.get(BASE_URL)
    time.sleep(0.5)
    close_main_popups(driver)
    login_links = driver.find_elements(By.CSS_SELECTOR, ".short_contact_list a[href='/Login'], a[href='/Login']")
    if not login_links:
        log("이미 로그인되어 있습니다.")
        return

    log("로그인 페이지 이동 및 자동 로그인 시도...")
    driver.get(f"{BASE_URL}/Login")
    time.sleep(0.4)
    driver.find_element(By.CSS_SELECTOR, "input[name='userid']").send_keys(user_id)
    driver.find_element(By.CSS_SELECTOR, "input[name='passwd']").send_keys(user_pw)
    driver.find_element(By.CSS_SELECTOR, "form[action='/Login'] button[type='submit'], button.genric-btn.info").click()
    time.sleep(0.8)
    close_main_popups(driver)


def wait_until_open(open_dt_str: str) -> None:
    if not open_dt_str:
        return
    target_dt = datetime.strptime(open_dt_str, "%Y-%m-%d %H:%M:%S")
    while True:
        diff = (target_dt - datetime.now()).total_seconds()
        if diff <= 0:
            log("오픈 시간 도달! 예약을 시작합니다.")
            return
        if diff > 10:
            log(f"오픈 대기 중... 남은 시간: {int(diff)}초")
            time.sleep(min(5.0, diff - 5.0))
        else:
            time.sleep(0.05)


def get_ensdat_availability(driver: webdriver.Chrome) -> dict[str, int]:
    els = driver.find_elements(By.CSS_SELECTOR, "input#ensdat")
    if not els:
        return {}
    raw = els[0].get_attribute("value") or ""
    try:
        arr = json.loads(raw)
        return {item["date"]: int(item.get("total_cnt", 0)) for item in arr if "date" in item}
    except Exception:
        return {}


def pick_and_click_slot(
    driver: webdriver.Chrome,
    date_str: str,
    time_prefs: list[str],
    court_prefs: list[str],
    fb_courts: bool,
    fb_times: bool,
    attempted: set[str],
) -> tuple[str, str] | None:
    """table.wholeTable 중첩 구조에서 우선순위에 맞는 체크박스를 찾아 클릭합니다."""
    script = """
    const timePrefs = arguments[0];
    const courtPrefs = arguments[1];
    const fbCourts = arguments[2];
    const fbTimes = arguments[3];
    const allTimes = arguments[4];
    const attempted = new Set(arguments[5]);
    const dateStr = arguments[6];

    const wholeTable = document.querySelector('table.wholeTable');
    if (!wholeTable) return { status: 'NO_TABLE' };

    const srv = wholeTable.dataset.srv || '';
    const honeypotCls = window._f_v_ || '';
    const outerRow = wholeTable.querySelector(':scope > tbody > tr, :scope > tr');
    if (!outerRow) return { status: 'NO_TABLE' };
    const outerCells = Array.from(outerRow.children).filter(e => e.tagName === 'TD' || e.tagName === 'TH');
    if (outerCells.length < 2) return { status: 'NO_TABLE' };

    const timeKeys = Array.from(outerCells[0].querySelectorAll('td.wide')).map(td => {
        const m = (td.textContent || '').replace(/\\s+/g, '').match(/(\\d{2}:\\d{2})/);
        return m ? m[1] : '';
    }).filter(Boolean);

    const grid = {}; // timeKey -> { courtNo -> checkbox }
    const allCourts = [];
    for (let c = 1; c < outerCells.length; c++) {
        const innerTbl = outerCells[c].querySelector('table.innerCustom, table');
        if (!innerTbl) continue;
        const header = innerTbl.querySelector('td.courtTag, th.courtTag');
        const m = (header ? header.textContent : '').match(/(\\d+)/);
        const courtNo = m ? m[1] : String(c);
        allCourts.push(courtNo);

        const resTds = Array.from(innerTbl.querySelectorAll('td.resTag'));
        for (let r = 0; r < timeKeys.length && r < resTds.length; r++) {
            const td = resTds[r];
            const chks = Array.from(td.querySelectorAll('input[type="checkbox"]')).filter(inp => {
                if (inp.disabled) return false;
                if (honeypotCls && inp.classList.contains(honeypotCls)) return false;
                const st = window.getComputedStyle(inp);
                if (st.display === 'none' || st.visibility === 'hidden') return false;
                if (srv && inp.name && inp.name !== srv + '[]') return false;
                return true;
            });
            if (chks.length > 0) {
                if (!grid[timeKeys[r]]) grid[timeKeys[r]] = {};
                grid[timeKeys[r]][courtNo] = chks[0];
            }
        }
    }

    // 기존 체크 해제
    Object.values(grid).forEach(row => Object.values(row).forEach(chk => { chk.checked = false; }));

    const orderedTimes = fbTimes ? [...timePrefs, ...allTimes.filter(t => !timePrefs.includes(t))] : timePrefs;
    const orderedCourts = fbCourts ? [...courtPrefs, ...allCourts.filter(c => !courtPrefs.includes(c))] : courtPrefs;

    for (const t of orderedTimes) {
        const row = grid[t];
        if (!row) continue;
        for (const c of orderedCourts) {
            const chk = row[c];
            if (!chk) continue;
            const key = dateStr + '|' + t + '|' + c;
            if (attempted.has(key)) continue;
            chk.click();
            if (!chk.checked) chk.checked = true;
            return { status: 'CLICKED', timeKey: t, courtNo: c, checked: chk.checked };
        }
    }
    return { status: 'NO_SLOT' };
    """
    res = driver.execute_script(
        script,
        time_prefs,
        court_prefs,
        fb_courts,
        fb_times,
        ALL_TIME_SLOTS,
        list(attempted),
        date_str,
    )
    if not res or res.get("status") != "CLICKED" or not res.get("checked"):
        return None
    return res["timeKey"], res["courtNo"]


def click_button_by_text(driver: webdriver.Chrome, keywords: list[str]) -> bool:
    for el in driver.find_elements(By.CSS_SELECTOR, "button, input[type='button'], input[type='submit'], a.btn, a"):
        if not el.is_displayed():
            continue
        txt = (el.text or el.get_attribute("value") or "").strip()
        if any(k in txt for k in keywords):
            el.click()
            return True
    return False


def handle_order_and_payment(driver: webdriver.Chrome) -> bool:
    """일일예약 주문/결제 화면 -> 결제하기 클릭 -> 결제창 전환 대기."""
    deadline = time.time() + 10
    while time.time() < deadline:
        body_txt = driver.find_element(By.TAG_NAME, "body").text
        url_l = driver.current_url.lower()
        if ("일일예약" in body_txt or "주문/결제" in body_txt or "order" in url_l) and click_button_by_text(driver, ["결제하기"]):
            log("일일예약 주문/결제 화면 -> [결제하기] 버튼 클릭 완료!")
            notify_android("고양테니스 결제 대기", "결제창으로 전환되었습니다. 결제를 진행해 주세요.")
            return True
        if "pay" in url_l or ("결제수단" in body_txt and "결제금액" in body_txt):
            notify_android("고양테니스 결제 대기", "결제창이 열렸습니다. 결제를 진행해 주세요.")
            return True
        time.sleep(0.3)
    return False


def run_target_set(driver: webdriver.Chrome, idx: int, target: dict, cfg: dict) -> bool:
    """단일 목표 세트 실행. 결제창 도달 시 True 반환."""
    court_id = str(target["court_id"])
    court_name = target.get("court_name", f"코트{court_id}")
    month = target["target_month"]
    days = [int(d) for d in target.get("target_days", [])]
    time_prefs = target.get("time_priorities", ["06:00"])
    court_prefs = [str(c) for c in target.get("court_priorities", ["1"])]

    log(f"=== [세트 {idx + 1}] {court_name} ({month}) 시작 ===")

    # /daily/{court_id} 진입 (오픈 전이면 재시도)
    while True:
        driver.get(f"{BASE_URL}/daily/{court_id}")
        time.sleep(0.35)
        swal = dismiss_swal(driver)
        if swal and "예약 가능한 시간이 아닙니다" in swal:
            log(f"오픈 전 차단({swal}) -> 재시도")
            time.sleep(cfg.get("retry_interval_sec", 0.35))
            continue
        break

    avail_map = get_ensdat_availability(driver)

    for day in days:
        date_str = f"{month}-{day:02d}"
        if date_str in avail_map and avail_map[date_str] == 0:
            log(f"{date_str} 가능수 00 -> 다음 날짜로 이동")
            continue

        driver.get(f"{BASE_URL}/rsvDaily/{court_id}/{date_str}")
        time.sleep(0.4)
        dismiss_swal(driver)

        attempted: set[str] = set()
        while True:
            picked = pick_and_click_slot(
                driver,
                date_str,
                time_prefs,
                court_prefs,
                cfg.get("fallback_other_courts", True),
                cfg.get("fallback_other_times", True),
                attempted,
            )
            if not picked:
                log(f"{date_str} 예약 가능한 슬롯 없음 -> 다음 날짜 시도")
                break

            t_key, c_no = picked
            attempted.add(f"{date_str}|{t_key}|{c_no}")
            log(f"선택 완료: {date_str} {t_key} {c_no}번 코트 -> 예약하기 클릭")

            if not click_button_by_text(driver, ["예약하기", "예약합니다"]):
                driver.execute_script("if (window.utils && window.utils.confirm) window.utils.confirm();")

            time.sleep(0.45)
            alert_msg = dismiss_native_alert(driver) or dismiss_swal(driver)
            if alert_msg and any(k in alert_msg for k in ("진행중", "불가", "이미")):
                log(f"경합 발생({alert_msg}) -> 다음 슬롯 시도")
                continue

            # 주문/결제 화면 및 결제하기 처리
            if handle_order_and_payment(driver):
                return True

    return False


def main() -> None:
    base_dir = Path(__file__).resolve().parent
    cfg = load_config(base_dir / "config.json")
    pwd_path = (base_dir / cfg.get("pwd_file", "../PWD.txt")).resolve()
    user_id, user_pw = load_credentials(pwd_path)

    targets = cfg["active_targets"]
    if not targets:
        log("활성화된 예약 목표 세트가 없습니다. config.json을 확인하세요.")
        sys.exit(1)

    log(f"총 {len(targets)}개 예약 목표 세트 로드 완료 (최대 {MAX_TARGET_SETS}개)")
    driver = create_driver()

    try:
        ensure_logged_in(driver, user_id, user_pw)
        wait_until_open(cfg.get("open_datetime", ""))

        for idx, target in enumerate(targets):
            reached_payment = run_target_set(driver, idx, target, cfg)
            if reached_payment:
                log("결제창 전환 완료! 브라우저에서 결제를 진행하세요.")
                if cfg.get("repeat_after_payment", True) and idx + 1 < len(targets):
                    input("결제 완료 후 다음 세트로 계속하려면 Enter를 누르세요 (종료: Ctrl+C)... ")
                    driver.get(BASE_URL)
                    time.sleep(0.5)
                else:
                    input("모든 작업이 대기 중입니다. 종료하려면 Enter를 누르세요... ")
                    break

        log("설정된 모든 예약 목표 세트 처리를 완료했습니다.")
    finally:
        driver.quit()


if __name__ == "__main__":
    main()
