// ==UserScript==
// @name         고양시테니스협회 자동 로그인 및 코트 예약 매크로
// @namespace    https://www.gytennis.or.kr/
// @version      1.1.0
// @description  고양시테니스협회(gytennis.or.kr) 자동 로그인, 팝업 닫기, 오픈시간 대기, 우선순위 기반 코트 예약 및 결제 후 반복 지원 (PC/모바일 겸용)
// @match        https://www.gytennis.or.kr/*
// @match        http://www.gytennis.or.kr/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const STORAGE_KEY_CFG = 'gyt_auto_config_v1';
    const STORAGE_KEY_STATE = 'gyt_auto_state_v1';
    const SESSION_KEY_CRED = 'gyt_session_cred_v1';

    const COURTS = [
        { id: '1', name: '대화코트' },
        { id: '2', name: '삼송유수지코트' },
        { id: '3', name: '성라코트' },
        { id: '4', name: '성사전천후코트' },
        { id: '5', name: '성사실외코트' },
        { id: '6', name: '중산코트' },
        { id: '7', name: '충장코트' },
        { id: '8', name: '킨텍스유수지코트' },
        { id: '9', name: '토당코트' },
        { id: '10', name: '화정코트' },
    ];

    const ALL_TIME_SLOTS = [
        '06:00', '08:00', '10:00', '12:00',
        '14:00', '16:00', '18:00', '20:00',
    ];

    const DEFAULT_CONFIG = {
        userId: '',
        userPw: '',
        saveCredentials: true,
        useOpenTimer: false,
        openDateTime: '', // YYYY-MM-DDTHH:MM:SS
        courtId: '1',
        targetMonth: '',
        targetDays: '1, 2, 3',
        timePriorities: '08:00',
        courtPriorities: '1, 2, 3, 4',
        customDayRules: [], // [{ day: '12', times: '10:00', courts: '3, 4' }]
        fallbackOtherCourts: true,
        fallbackOtherTimes: false,
        repeatAfterPayment: true,
        retryIntervalMs: 350,
    };

    const DEFAULT_STATE = {
        running: false,
        phase: 'IDLE', // IDLE | WAITING_OPEN | RESERVING | PAYMENT_WAIT | COMPLETED
        dayIndex: 0,
        activeTargetDate: '',
        activeBookingInfo: '',
        lockedDates: [], // 일 1회 제한: 결제하기 진행한 날짜("YYYY-MM-DD")는 재시도 불가
        attemptedKeys: [], // "YYYY-MM-DD|time|court"
        completedCount: 0,
        lastLog: '대기 중',
        minimized: false,
    };

    function loadConfig() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY_CFG);
            const parsed = raw ? { ...DEFAULT_CONFIG, ...JSON.parse(raw) } : { ...DEFAULT_CONFIG };
            // 이전 세트 구조에서 단일 설정으로 마이그레이션
            if (Array.isArray(parsed.targetSets) && parsed.targetSets.length > 0) {
                const first = parsed.targetSets.find((s) => s && s.enabled) || parsed.targetSets[0];
                if (first) {
                    if (!parsed.courtId) parsed.courtId = first.courtId || '1';
                    if (!parsed.targetMonth) parsed.targetMonth = first.targetMonth || getDefaultTargetMonth();
                    if (!parsed.targetDays) parsed.targetDays = first.targetDays || '1, 2, 3';
                    if (!parsed.timePriorities) parsed.timePriorities = first.timePriorities || '08:00';
                    if (!parsed.courtPriorities) parsed.courtPriorities = first.courtPriorities || '1, 2, 3, 4';
                }
                delete parsed.targetSets;
                delete parsed.activeEditSet;
            }
            if (!Array.isArray(parsed.customDayRules)) parsed.customDayRules = [];
            if (!parsed.targetMonth) parsed.targetMonth = getDefaultTargetMonth();
            // 기본 규칙: 다른코트 순차 허용, 지정시간 외 타시간 예약 절대 금지, 결제 후 반복
            parsed.fallbackOtherCourts = true;
            parsed.fallbackOtherTimes = false;
            parsed.repeatAfterPayment = true;

            // 세션 임시 계정 정보 병합 (로그인 진행 중 유지용)
            const sCred = sessionStorage.getItem(SESSION_KEY_CRED);
            if (sCred) {
                const { userId, userPw } = JSON.parse(sCred);
                if (!parsed.userId && userId) parsed.userId = userId;
                if (!parsed.userPw && userPw) parsed.userPw = userPw;
            }
            return parsed;
        } catch {
            return { ...DEFAULT_CONFIG, targetMonth: getDefaultTargetMonth() };
        }
    }

    function saveConfig(cfg, persistCredentialsNow = false) {
        const toStore = { ...cfg };
        // 계정저장하기가 꺼져 있거나 아직 정상 로그인 전이면 localStorage에는 계정을 비워둠
        if (!cfg.saveCredentials) {
            toStore.userId = '';
            toStore.userPw = '';
        } else if (!persistCredentialsNow) {
            // 기존에 이미 저장된 계정이 있으면 유지, 없으면 정상 로그인 성공 시점에 저장
            try {
                const prev = JSON.parse(localStorage.getItem(STORAGE_KEY_CFG) || '{}');
                if (!prev.userId && !prev.userPw) {
                    toStore.userId = '';
                    toStore.userPw = '';
                }
            } catch {
                toStore.userId = '';
                toStore.userPw = '';
            }
        }
        localStorage.setItem(STORAGE_KEY_CFG, JSON.stringify(toStore));

        if (cfg.userId || cfg.userPw) {
            sessionStorage.setItem(SESSION_KEY_CRED, JSON.stringify({ userId: cfg.userId, userPw: cfg.userPw }));
        } else {
            sessionStorage.removeItem(SESSION_KEY_CRED);
        }
    }

    function loadState() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY_STATE);
            return raw ? { ...DEFAULT_STATE, ...JSON.parse(raw) } : { ...DEFAULT_STATE };
        } catch {
            return { ...DEFAULT_STATE };
        }
    }

    function saveState(st) {
        localStorage.setItem(STORAGE_KEY_STATE, JSON.stringify(st));
    }

    let config = loadConfig();
    let state = loadState();
    let countdownTimer = null;
    let actionTimer = null;
    let paymentWatchTimer = null;
    let isNavigating = false;

    window.addEventListener('beforeunload', () => {
        isNavigating = true;
    });

    // -------------------------------------------------------------------------
    // 유틸리티 & 알림
    // -------------------------------------------------------------------------
    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function pad2(n) {
        return String(n).padStart(2, '0');
    }

    function logMsg(msg) {
        const now = new Date();
        const ts = now.toTimeString().slice(0, 8);
        state.lastLog = `[${ts}] ${msg}`;
        saveState(state);
        const logEl = document.getElementById('gyt-log');
        if (logEl) logEl.textContent = state.lastLog;
        console.log('[GYT-AUTO]', state.lastLog);
    }

    function notifyUserPayment() {
        try {
            if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 500]);
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (AudioCtx) {
                const ctx = new AudioCtx();
                [523.25, 659.25, 783.99].forEach((freq, idx) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'sine';
                    osc.frequency.value = freq;
                    gain.gain.setValueAtTime(0.15, ctx.currentTime + idx * 0.15);
                    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + idx * 0.15 + 0.25);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(ctx.currentTime + idx * 0.15);
                    osc.stop(ctx.currentTime + idx * 0.15 + 0.26);
                });
            }
        } catch {
            // 오디오 재생 제한 환경 무시
        }
    }

    function parseList(str) {
        return (str || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
    }

    function getDefaultOpenTimeStr() {
        const now = new Date();
        const target = new Date(now);
        target.setHours(22, 0, 0, 0);
        if (now.getTime() > target.getTime() + 2 * 3600 * 1000) {
            target.setDate(target.getDate() + 1);
        }
        return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}T22:00:00`;
    }

    function getDefaultTargetMonth() {
        const now = new Date();
        const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
        return `${next.getFullYear()}-${pad2(next.getMonth() + 1)}`;
    }

    function getTargetDateStr(dayNum, targetMonth) {
        const ym = targetMonth || getDefaultTargetMonth();
        return `${ym}-${pad2(dayNum)}`;
    }

    function getCurrentTargetSet() {
        return {
            courtId: config.courtId || '1',
            targetMonth: config.targetMonth || getDefaultTargetMonth(),
            targetDays: config.targetDays || '',
            timePriorities: config.timePriorities || '08:00',
            courtPriorities: config.courtPriorities || '1, 2, 3, 4',
        };
    }

    function getAllOrderedTargetDays() {
        const baseDays = parseList(config.targetDays).map(Number).filter((n) => n >= 1 && n <= 31);
        const customDays = (config.customDayRules || [])
            .map((r) => Number(r.day))
            .filter((n) => n >= 1 && n <= 31);
        const seen = new Set();
        const result = [];
        [...baseDays, ...customDays].forEach((d) => {
            if (!seen.has(d)) {
                seen.add(d);
                result.push(d);
            }
        });
        return result;
    }

    function getSetForDay(dayNum) {
        const base = getCurrentTargetSet();
        const rule = (config.customDayRules || []).find((r) => Number(r.day) === Number(dayNum));
        if (!rule) return base;
        return {
            ...base,
            timePriorities: (rule.times || '').trim() || base.timePriorities,
            courtPriorities: (rule.courts || '').trim() || base.courtPriorities,
            isCustom: true,
        };
    }

    function removeDateFromTargetDays(dateStr) {
        if (!dateStr) return false;
        const m = dateStr.match(/\d{4}-\d{2}-(\d{1,2})/);
        if (!m) return false;
        const dayNum = Number(m[1]);
        const beforeDays = parseList(config.targetDays).map(Number).filter((n) => n >= 1 && n <= 31);
        const idxInBase = beforeDays.indexOf(dayNum);
        let removed = false;

        if (idxInBase !== -1) {
            const filtered = beforeDays.filter((d) => d !== dayNum);
            config.targetDays = filtered.join(', ');
            removed = true;
        }
        if (Array.isArray(config.customDayRules) && config.customDayRules.some((r) => Number(r.day) === dayNum)) {
            config.customDayRules = config.customDayRules.filter((r) => Number(r.day) !== dayNum);
            removed = true;
        }
        if (removed) {
            saveConfig(config, false);
            const daysInput = document.getElementById('gyt-days');
            if (daysInput) daysInput.value = config.targetDays;
            if (typeof window.__gytRenderCustomRules === 'function') window.__gytRenderCustomRules();
            logMsg(`확정/진행 완료 일자(${dayNum}일) 예약일 목록에서 자동 제외됨`);
        }
        return removed;
    }

    // -------------------------------------------------------------------------
    // 네이티브 alert / confirm & SweetAlert2 감지
    // -------------------------------------------------------------------------
    let lastNativeAlert = '';
    const origAlert = window.alert;
    window.alert = function (msg) {
        lastNativeAlert = String(msg || '');
        if (state.running && state.phase === 'RESERVING') {
            logMsg(`알림 자동확인: ${lastNativeAlert}`);
            return;
        }
        return origAlert.apply(window, arguments);
    };

    const origConfirm = window.confirm;
    window.confirm = function (msg) {
        lastNativeAlert = String(msg || '');
        if (state.running && state.phase === 'RESERVING') {
            logMsg(`확인창 자동승인: ${lastNativeAlert}`);
            return true;
        }
        return origConfirm.apply(window, arguments);
    };

    function checkAndDismissSwal() {
        const popup = document.querySelector('.swal2-popup');
        if (!popup) return null;
        const title = popup.querySelector('#swal2-title, .swal2-title')?.textContent?.trim() || '';
        const body = popup.querySelector('#swal2-html-container, .swal2-html-container')?.textContent?.trim() || '';
        const text = `${title} ${body}`.trim();
        const confirmBtn = popup.querySelector('button.swal2-confirm');
        if (confirmBtn) confirmBtn.click();
        return text;
    }

    // -------------------------------------------------------------------------
    // 1. 팝업 닫기 ("오늘 하루 팝업창 안보기" + CLOSE)
    // -------------------------------------------------------------------------
    function closeAllPopups() {
        const popups = document.querySelectorAll('div.pops');
        let closed = 0;
        popups.forEach((pop) => {
            const style = window.getComputedStyle(pop);
            if (style.display === 'none') return;
            const chk = pop.querySelector('.pops_footer input[type="checkbox"].popupChk, input[type="checkbox"]');
            if (chk && !chk.checked) {
                chk.click();
                chk.checked = true;
            }
            const closeBtn = pop.querySelector('.pops_footer button[type="button"], .pops_header button[type="button"]');
            if (closeBtn) {
                closeBtn.click();
                closed++;
            } else {
                pop.style.display = 'none';
                closed++;
            }
        });
        if (closed > 0) logMsg(`팝업 ${closed}개 닫음`);
        return closed;
    }

    // -------------------------------------------------------------------------
    // 2. 로그인 상태 확인 및 자동 로그인
    // -------------------------------------------------------------------------
    function isLoggedIn() {
        if (document.querySelector('a[href*="/Logout" i], a[href*="logout" i]')) {
            return true;
        }
        if (document.querySelector('.short_contact_list a[href*="/Login" i], a[href*="/Login" i]')) {
            return false;
        }
        const cta = document.querySelector('.partcolumn .ct a.btn.btn-gyprime.wtc');
        if (cta && (cta.textContent || '').includes('로그인')) {
            return false;
        }
        return true;
    }

    async function handleLoginPage() {
        if (!config.userId || !config.userPw) {
            logMsg('아이디/비밀번호를 입력하세요.');
            state.running = false;
            saveState(state);
            updateUI();
            return;
        }
        const idInput = document.querySelector('form[action="/Login"] input[name="userid"], input[name="userid"]');
        const pwInput = document.querySelector('form[action="/Login"] input[name="passwd"], input[name="passwd"]');
        const submitBtn = document.querySelector('form[action="/Login"] button[type="submit"], button.genric-btn.info[type="submit"]');

        if (idInput && pwInput && submitBtn) {
            idInput.value = config.userId;
            idInput.dispatchEvent(new Event('input', { bubbles: true }));
            pwInput.value = config.userPw;
            pwInput.dispatchEvent(new Event('input', { bubbles: true }));
            logMsg('자동 로그인 시도 중...');
            await sleep(150);
            submitBtn.click();
        }
    }

    // -------------------------------------------------------------------------
    // 3. 달력(FullCalendar v4 + #ensdat JSON) 파싱 및 월/일 이동
    // -------------------------------------------------------------------------
    function parseEnsdatMap() {
        const el = document.querySelector('input#ensdat');
        if (!el || !el.value) return null;
        try {
            const arr = JSON.parse(el.value);
            if (!Array.isArray(arr)) return null;
            const map = new Map();
            arr.forEach((item) => {
                if (item && item.date) {
                    map.set(item.date, {
                        date: item.date,
                        avail: Number(item.total_cnt ?? 0),
                        reserved: Number(item.reserved ?? 0),
                    });
                }
            });
            return map;
        } catch {
            return null;
        }
    }

    function parseDisplayedYearMonth() {
        const fcSelectors = [
            '#calendar .fc-toolbar .fc-center h2',
            '#calendar .fc-toolbar-title',
            '#calendar h2',
        ];
        for (const sel of fcSelectors) {
            const el = document.querySelector(sel);
            if (!el) continue;
            const m = (el.textContent || '').trim().match(/(\d{4})\s*[.\-년]\s*(\d{1,2})\s*월?/);
            if (m) return { year: Number(m[1]), month: Number(m[2]), el };
        }
        return null;
    }

    function clickCalendarNavButton(isNext) {
        const selectors = isNext
            ? ['#calendar button.fc-next-button', '#calendar .fc-next-button', '#calendar button[aria-label="next"]', 'button.fc-next-button']
            : ['#calendar button.fc-prev-button', '#calendar .fc-prev-button', '#calendar button[aria-label="prev"]', 'button.fc-prev-button'];
        for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (!btn || btn.disabled || btn.classList.contains('fc-state-disabled')) continue;
            btn.click();
            return true;
        }
        return false;
    }

    async function ensureTargetMonth(targetMonth, courtId) {
        if (!targetMonth) return true;
        const [tYear, tMonth] = targetMonth.split('-').map(Number);
        if (!tYear || !tMonth) return true;

        // FullCalendar 초기화 대기 (최대 2.5초)
        let current = null;
        for (let w = 0; w < 16; w++) {
            current = parseDisplayedYearMonth();
            if (current) break;
            await sleep(150);
        }
        if (!current) {
            logMsg(`달력 월 헤더 미검출 -> /daily/${courtId}/${targetMonth}-01 직접 이동`);
            window.location.href = `/daily/${courtId}/${targetMonth}-01`;
            return false;
        }

        for (let step = 0; step < 6; step++) {
            current = parseDisplayedYearMonth();
            if (!current) break;
            if (current.year === tYear && current.month === tMonth) return true;

            const diff = (tYear - current.year) * 12 + (tMonth - current.month);
            const clicked = clickCalendarNavButton(diff > 0);
            if (!clicked) break;
            logMsg(`달력 월 이동: ${current.year}-${pad2(current.month)} -> ${tYear}-${pad2(tMonth)}`);
            await sleep(450);
        }

        // 화살표 클릭으로 월 전환이 안 된 경우 URL로 해당 월 1일 직접 이동
        const after = parseDisplayedYearMonth();
        if (!after || after.year !== tYear || after.month !== tMonth) {
            const targetUrl = `/daily/${courtId}/${targetMonth}-01`;
            if (!window.location.pathname.endsWith(`/${targetMonth}-01`)) {
                logMsg(`달력 화살표 미반응 -> ${targetMonth} 직접 이동`);
                window.location.href = targetUrl;
                return false;
            }
        }
        return true;
    }

    function getDayAvailabilityFromCalendar(dateStr) {
        // 1순위: #ensdat JSON (가장 빠르고 정확)
        const ensdat = parseEnsdatMap();
        if (ensdat && ensdat.has(dateStr)) {
            return ensdat.get(dateStr).avail;
        }
        // 2순위: FullCalendar DOM 이벤트 텍스트 ("가능 8", "마감 24")
        const links = document.querySelectorAll(`#calendar a.fc-day-grid-event[href$="/${dateStr}"]`);
        if (links.length === 0) return null;
        for (const a of links) {
            const title = a.querySelector('.fc-title')?.textContent?.trim() || '';
            const m = title.match(/가능\s*(\d+)/);
            if (m) return Number(m[1]);
        }
        return 0;
    }

    function getCurrentPageDateStr() {
        const cdate = document.querySelector('input[name="cdate"]')?.value?.trim();
        if (cdate && /^\d{4}-\d{2}-\d{2}$/.test(cdate)) return cdate;
        const m = window.location.pathname.match(/\/(\d{4}-\d{2}-\d{2})$/);
        return m ? m[1] : null;
    }

    // -------------------------------------------------------------------------
    // 4. 코트별 예약가능 내역 테이블 (table.wholeTable 중첩 구조) 파싱
    // -------------------------------------------------------------------------
    function isElementVisible(el) {
        if (!el) return false;
        if (window._f_v_ && el.classList.contains(window._f_v_)) return false;
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
    }

    function isWholeTableSlotAvailable(td) {
        if (!td) return false;
        // 1) /rsvDaily/... 예약 페이지: 실제 체크박스(허니팟 제외) 확인
        const wholeTable = document.querySelector('table.wholeTable');
        const srv = wholeTable?.dataset?.srv;
        const checkboxes = Array.from(td.querySelectorAll('input[type="checkbox"]')).filter((inp) => {
            if (inp.disabled) return false;
            if (!isElementVisible(inp)) return false;
            if (srv && inp.name && inp.name !== `${srv}[]`) return false;
            return true;
        });
        if (checkboxes.length > 0) return true;

        // 2) /daily/... 조회 페이지: 빈 사각(.public-empty-slot) 확인
        if (td.querySelector('.public-empty-slot')) return true;

        // 3) 불가 아이콘(FontAwesome fa-user-clock 또는 tooltip-trigger) 확인
        if (td.querySelector('.fa-user-clock, .public-tooltip-trigger, .ctooltip-trigger')) return false;

        return false;
    }

    function getSlotClickTarget(td) {
        const wholeTable = document.querySelector('table.wholeTable');
        const srv = wholeTable?.dataset?.srv;
        const checkboxes = Array.from(td.querySelectorAll('input[type="checkbox"]')).filter((inp) => {
            if (inp.disabled || !isElementVisible(inp)) return false;
            if (srv && inp.name && inp.name !== `${srv}[]`) return false;
            return true;
        });
        if (checkboxes.length > 0) {
            return checkboxes[0];
        }
        return td.querySelector('a, button, label, .public-empty-slot') || td;
    }

    function normalizeTimeKey(str) {
        const cleaned = (str || '').replace(/\s+/g, '');
        // PC("06:00 ~ 08:00"), 모바일("06 ~ 08"), 사용자 입력("06:00", "6", "06") 모두 "06:00"으로 정규화
        const m = cleaned.match(/(\d{1,2})(?::\d{2})?/);
        if (!m) return '';
        const h = Number(m[1]);
        if (Number.isNaN(h) || h < 0 || h > 23) return '';
        return `${pad2(h)}:00`;
    }

    function normalizeCourtNo(str) {
        const m = (str || '').match(/(\d+)/);
        return m ? String(Number(m[1])) : '';
    }

    function parseWholeTableGrid() {
        const wholeTable = document.querySelector('table.wholeTable');
        if (!wholeTable) return null;

        // 외곽 행의 각 <td>가 1개의 열(첫 열=시간, 나머지=코트별 innerCustom 테이블)
        const outerRow = wholeTable.querySelector(':scope > tbody > tr, :scope > tr');
        if (!outerRow) return null;
        const outerCells = Array.from(outerRow.children).filter((el) => el.tagName === 'TD' || el.tagName === 'TH');
        if (outerCells.length < 2) return null;

        // 첫 번째 열: 시간 목록 (table.custom td.wide) — PC("06:00 ~ 08:00") 및 모바일("06 ~ 08") 모두 지원
        const timeRows = Array.from(outerCells[0].querySelectorAll('td.wide'));
        const timeKeys = timeRows.map((td) => normalizeTimeKey(td.textContent)).filter(Boolean);

        if (timeKeys.length === 0) return null;

        // 나머지 열: 각 코트별 table.innerCustom
        const courtCols = [];
        const slotsByTime = timeKeys.map((tKey) => ({ timeKey: tKey, cells: [] }));

        for (let c = 1; c < outerCells.length; c++) {
            const innerTbl = outerCells[c].querySelector('table.innerCustom, table');
            if (!innerTbl) continue;
            const courtHeader = innerTbl.querySelector('td.courtTag, th.courtTag');
            const headerTxt = (courtHeader?.textContent || '').trim();
            const courtNo = normalizeCourtNo(headerTxt) || String(c);
            courtCols.push({ courtNo, label: headerTxt });

            const resTds = Array.from(innerTbl.querySelectorAll('td.resTag'));
            for (let r = 0; r < timeKeys.length && r < resTds.length; r++) {
                const td = resTds[r];
                const available = isWholeTableSlotAvailable(td);
                slotsByTime[r].cells.push({
                    timeKey: timeKeys[r],
                    courtNo,
                    td,
                    available,
                    clickTarget: getSlotClickTarget(td),
                });
            }
        }

        return { courtCols, slots: slotsByTime };
    }

    function findReserveSubmitButton() {
        // 1순위: 확인된 예약/이동 CTA (.partcolumn .ct a.btn.btn-gyprime.wtc)
        const cta = document.querySelector('.partcolumn .ct a.btn.btn-gyprime.wtc, .partcolumn .ct button');
        if (cta && !cta.closest('#gyt-panel')) return cta;

        // 2순위: 텍스트 매칭 ("예약합니다", "예약하기")
        const candidates = document.querySelectorAll('button, input[type="button"], input[type="submit"], a.btn');
        for (const el of candidates) {
            if (el.closest('#gyt-panel')) continue;
            const txt = (el.textContent || el.value || '').trim();
            if (txt.includes('예약합니다') || txt.includes('예약하기')) {
                return el;
            }
        }
        return null;
    }

    // -------------------------------------------------------------------------
    // 5. 메인 자동화 루프
    // -------------------------------------------------------------------------
    function lockCurrentTargetDate() {
        const locked = Array.isArray(state.lockedDates) ? state.lockedDates : [];
        let targetDate = state.activeTargetDate || '';
        if (!targetDate) {
            const m = getPageTextWithoutPanel().match(/(20\d{2}-\d{2}-\d{2})/);
            if (m) targetDate = m[1];
        }
        if (targetDate && !locked.includes(targetDate)) {
            locked.push(targetDate);
            state.lockedDates = locked;
            removeDateFromTargetDays(targetDate);
            logMsg(`일 1회 제한 적용: ${targetDate} 확정/진행 제외`);
        }
    }

    function isAlreadyInProgressMessage(msg) {
        const clean = (msg || '').replace(/\s+/g, '');
        return clean.includes('이미예약') ||
            clean.includes('예약이진행중') ||
            clean.includes('진행중입니다') ||
            clean.includes('1일1회') ||
            clean.includes('중복예약');
    }

    function moveToNextTargetDate(reason) {
        lockCurrentTargetDate();
        state.dayIndex += 1;
        saveState(state);
        logMsg(`${reason} -> 다음 예정일로 이동`);
        scheduleNextStep(120);
    }

    function proceedAfterPaymentConfirmed() {
        if (paymentWatchTimer) {
            clearInterval(paymentWatchTimer);
            paymentWatchTimer = null;
        }
        lockCurrentTargetDate();
        state.completedCount += 1;
        state.activeBookingInfo = '';
        logMsg(`🎉 예약 확정! (누적 ${state.completedCount}건)`);

        const remainingDays = getAllOrderedTargetDays().filter((d) => {
            const dStr = getTargetDateStr(d, config.targetMonth);
            return !(state.lockedDates || []).includes(dStr);
        });

        if (config.repeatAfterPayment && remainingDays.length > 0) {
            state.phase = 'RESERVING';
            state.dayIndex = 0;
            state.running = true;
            saveState(state);
            updateUI();
            const baseSet = getCurrentTargetSet();
            window.location.href = `/daily/${baseSet.courtId}`;
            return;
        }

        state.running = false;
        state.phase = 'COMPLETED';
        saveState(state);
        updateUI();
        logMsg('모든 예약 예정일 완료!');
    }

    function startPaymentWatcher() {
        if (paymentWatchTimer) clearInterval(paymentWatchTimer);
        paymentWatchTimer = setInterval(() => {
            if (!state.running || state.phase !== 'PAYMENT_WAIT') {
                clearInterval(paymentWatchTimer);
                paymentWatchTimer = null;
                return;
            }
            const swal = checkAndDismissSwal();
            if (swal && isPaymentCompleteText(swal)) {
                proceedAfterPaymentConfirmed();
                return;
            }
            if (isPaymentCompletePage(window.location.pathname)) {
                proceedAfterPaymentConfirmed();
            }
        }, 300);
    }

    function getPageTextWithoutPanel() {
        if (!document.body) return '';
        const clone = document.body.cloneNode(true);
        clone.querySelectorAll('#gyt-panel, script, style, noscript').forEach((el) => el.remove());
        return (clone.textContent || '').replace(/\s+/g, '');
    }

    function isPaymentCompleteText(rawText) {
        const clean = (rawText || '').replace(/\s+/g, '');
        return clean.includes('예약이완료') ||
            clean.includes('예약이확정') ||
            clean.includes('결제가완료') ||
            clean.includes('정상적으로예약') ||
            clean.includes('주문이완료') ||
            clean.includes('승인이완료');
    }

    async function runAutomationStep() {
        if (!state.running || isNavigating) return;

        // 0) 열려있는 팝업 먼저 닫기
        closeAllPopups();

        // 1) SweetAlert2 모달 확인 (오픈 전이거나 이미 예약/진행중/제한 메시지)
        const swalText = checkAndDismissSwal();
        if (swalText) {
            logMsg(`안내창: ${swalText}`);
            if (swalText.includes('예약 가능한 시간이 아닙니다')) {
                await sleep(config.retryIntervalMs);
                const firstSet = getCurrentTargetSet();
                window.location.href = `/daily/${firstSet ? firstSet.courtId : '1'}`;
                return;
            }
            if (isAlreadyInProgressMessage(swalText)) {
                moveToNextTargetDate(`이미 예약/진행중(${swalText})`);
                return;
            }
            if (swalText.includes('진행중') || swalText.includes('이미') || swalText.includes('불가')) {
                await sleep(200);
            }
        }

        const path = window.location.pathname;
        const lowerPath = path.toLowerCase();

        // 2) 로그인 페이지 및 로그인 여부 최우선 확인 (결제 대기 중이 아닐 때)
        if (lowerPath.startsWith('/login')) {
            await handleLoginPage();
            return;
        }

        if (state.phase !== 'PAYMENT_WAIT' && !isLoggedIn()) {
            logMsg('로그인 필요 -> 로그인 페이지 이동');
            window.location.href = '/Login';
            return;
        }

        // 정상 로그인 확인 시 '계정저장하기'가 켜져 있으면 핸드폰 내부(localStorage)에 영구 저장
        if (config.saveCredentials && (config.userId || config.userPw)) {
            saveConfig(config, true);
        }

        // 3) 결제 완료 페이지 판별 (반드시 결제 대기 이후 또는 완료 URL에서만 동작)
        if (isPaymentCompletePage(path)) {
            proceedAfterPaymentConfirmed();
            return;
        }

        // 4) 코트선택/결제예정 상세내역(주문/결제) 화면 -> 결제하기 버튼 클릭 -> 결제창 전환
        if (isOrderCheckoutPage(path)) {
            if (hasActivePaymentGatewayUI()) {
                lockCurrentTargetDate();
                state.phase = 'PAYMENT_WAIT';
                saveState(state);
                updateUI();
                logMsg('💳 결제창 전환 완료! 결제를 직접 진행해 주세요.');
                notifyUserPayment();
                startPaymentWatcher();
                return;
            }
            const payBtn = findPaySubmitButton();
            if (payBtn) {
                // 동의 체크박스가 있으면 자동 체크
                document.querySelectorAll('input[type="checkbox"]').forEach((chk) => {
                    if (chk.closest('#gyt-panel') || chk.disabled || !isElementVisible(chk)) return;
                    const labelTxt = (chk.closest('label')?.textContent || chk.parentElement?.textContent || '').trim();
                    if ((labelTxt.includes('동의') || labelTxt.includes('확인')) && !chk.checked) {
                        chk.click();
                    }
                });
                lockCurrentTargetDate();
                logMsg('결제예정 상세내역(주문/결제) 화면 감지 -> 결제하기 버튼 클릭!');
                payBtn.click();
                state.phase = 'PAYMENT_WAIT';
                saveState(state);
                updateUI();
                notifyUserPayment();
                startPaymentWatcher();
                return;
            }
            // 결제예정 상세내역 화면인데 버튼이 아직 로딩 중이면 /daily로 튕기지 않고 대기
            logMsg('결제예정 상세내역 화면 대기 중(결제하기 버튼 탐색)...');
            scheduleNextStep(400);
            return;
        }

        // 4-1) 결제창 판별
        if (isPaymentPage(path)) {
            lockCurrentTargetDate();
            state.phase = 'PAYMENT_WAIT';
            saveState(state);
            updateUI();
            logMsg('💳 결제창 감지! 결제를 직접 진행해 주세요.');
            notifyUserPayment();
            startPaymentWatcher();
            return;
        }

        // 4) 오픈 시간 대기 체크 (사전 '자동예약 오픈시간 사용' 체크 시에만 동작)
        if (config.useOpenTimer && config.openDateTime) {
            const openTs = new Date(config.openDateTime).getTime();
            const nowTs = Date.now();
            if (!Number.isNaN(openTs) && nowTs < openTs) {
                state.phase = 'WAITING_OPEN';
                saveState(state);
                updateUI();
                startCountdown(openTs);
                return;
            }
        }

        const baseSet = getCurrentTargetSet();
        const targetDays = getAllOrderedTargetDays();
        if (targetDays.length === 0 || state.dayIndex >= targetDays.length) {
            logMsg('모든 목표 일자 예약을 시도했습니다.');
            stopAutomation(false);
            return;
        }

        const currentTargetDay = targetDays[state.dayIndex];
        const currentSet = getSetForDay(currentTargetDay);
        const targetDateStr = getTargetDateStr(currentTargetDay, currentSet.targetMonth);

        // 5) /daily 또는 /rsvDaily 진입 확인
        const isDailyPage = path.startsWith('/daily');
        const isRsvPage = path.startsWith('/rsvDaily');

        if (!isDailyPage && !isRsvPage) {
            state.phase = 'RESERVING';
            saveState(state);
            logMsg(`코트예약 이동: /daily/${baseSet.courtId}`);
            window.location.href = `/daily/${baseSet.courtId}`;
            return;
        }

        state.phase = 'RESERVING';
        state.activeTargetDate = targetDateStr;
        const cName = COURTS.find((c) => c.id === String(currentSet.courtId))?.name || `코트${currentSet.courtId}`;
        if (!state.activeBookingInfo || !state.activeBookingInfo.includes(targetDateStr)) {
            state.activeBookingInfo = `${cName} | ${targetDateStr} | ${currentSet.timePriorities}`;
        }
        saveState(state);
        updateUI();

        // 일 1회 이상 예약불가 규칙: 이미 결제하기를 진행한 날짜는 시간대/코트 상관없이 즉시 다음 예정일로 이행
        if (Array.isArray(state.lockedDates) && state.lockedDates.includes(targetDateStr)) {
            logMsg(`${targetDateStr} 일 1회 제한(결제진행 완료) -> 다음 예정일 이동`);
            state.dayIndex += 1;
            saveState(state);
            scheduleNextStep(50);
            return;
        }
        saveState(state);

        // 6) /daily 페이지에서는 #ensdat / 달력으로 가능수 확인 후 /rsvDaily로 직행
        if (isDailyPage) {
            if (!path.startsWith(`/daily/${currentSet.courtId}`)) {
                window.location.href = `/daily/${currentSet.courtId}`;
                return;
            }
            const monthOk = await ensureTargetMonth(currentSet.targetMonth, currentSet.courtId);
            if (!monthOk) {
                scheduleNextStep(400);
                return;
            }

            const avail = getDayAvailabilityFromCalendar(targetDateStr);
            if (avail === 0) {
                logMsg(`${targetDateStr} 가능수 00 -> 다음 목표일 이동`);
                state.dayIndex += 1;
                saveState(state);
                scheduleNextStep(150);
                return;
            }

            logMsg(`${targetDateStr} 예약 화면 진입 (가능수: ${avail ?? '확인중'})`);
            window.location.href = `/rsvDaily/${currentSet.courtId}/${targetDateStr}`;
            return;
        }

        // 7) /rsvDaily/{courtId}/{YYYY-MM-DD} 실제 예약 페이지 처리
        const currentPageDate = getCurrentPageDateStr();
        if (!path.startsWith(`/rsvDaily/${currentSet.courtId}`) || (currentPageDate && currentPageDate !== targetDateStr)) {
            logMsg(`목표 날짜 전환: ${targetDateStr}`);
            window.location.href = `/rsvDaily/${currentSet.courtId}/${targetDateStr}`;
            return;
        }

        const grid = parseWholeTableGrid();
        if (!grid || grid.slots.length === 0) {
            logMsg('예약 시간표(table.wholeTable) 로딩 대기 중...');
            scheduleNextStep(300);
            return;
        }

        // 기존에 체크되어 있던 슬롯 해제 (초과 선택 에러 방지)
        grid.slots.forEach((row) => {
            row.cells.forEach((c) => {
                if (c.clickTarget?.tagName === 'INPUT' && c.clickTarget.checked) {
                    c.clickTarget.checked = false;
                }
            });
        });

        const chosenSlot = pickBestSlot(targetDateStr, grid, currentSet);
        if (!chosenSlot) {
            logMsg(`${targetDateStr} 예약 가능한 슬롯 없음 -> 다음 목표일 이동`);
            state.dayIndex += 1;
            saveState(state);
            scheduleNextStep(200);
            return;
        }

        // 시도 이력 기록 및 상단 현재 진행 예약 정보 업데이트
        const attemptKey = `${targetDateStr}|${chosenSlot.timeKey}|${chosenSlot.courtNo}`;
        state.attemptedKeys.push(attemptKey);
        const courtName = COURTS.find((c) => c.id === String(currentSet.courtId))?.name || `코트${currentSet.courtId}`;
        state.activeBookingInfo = `${courtName} · ${targetDateStr} · ${chosenSlot.timeKey} · ${chosenSlot.courtNo}번 코트`;
        saveState(state);
        updateUI();

        logMsg(`슬롯 선택: ${targetDateStr} ${chosenSlot.timeKey} ${chosenSlot.courtNo}번 코트`);
        chosenSlot.clickTarget.click();
        chosenSlot.clickTarget.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(180);

        const clickSwal = checkAndDismissSwal();
        if (clickSwal) {
            if (isAlreadyInProgressMessage(clickSwal)) {
                moveToNextTargetDate(`이미 예약/진행중(${clickSwal})`);
                return;
            }
            logMsg(`선택 제한(${clickSwal}) -> 다음 슬롯 시도`);
            scheduleNextStep(180);
            return;
        }

        // 정상 체크 여부 확인 (체크박스인 경우 checked === true 검증)
        if (chosenSlot.clickTarget?.tagName === 'INPUT' && !chosenSlot.clickTarget.checked) {
            logMsg('체크박스 정상 선택 실패 -> 다음 슬롯 시도');
            scheduleNextStep(180);
            return;
        }

        lastNativeAlert = '';
        const reserveBtn = findReserveSubmitButton();
        if (reserveBtn) {
            logMsg('예약하기 버튼 클릭 -> 주문/결제 이동 대기 중...');
            reserveBtn.click();
        } else if (typeof window.utils?.confirm === 'function') {
            logMsg('예약 전송(utils.confirm) 호출 -> 주문/결제 이동 대기 중...');
            window.utils.confirm();
        } else {
            logMsg('"예약하기" 버튼을 찾지 못했습니다.');
            scheduleNextStep(500);
            return;
        }

        // 폼 제출 및 주문/결제 페이지 전환을 충분히 대기 (최대 2.4초 동안 200ms 간격으로 오류창 감시)
        for (let w = 0; w < 12; w++) {
            await sleep(200);
            if (isNavigating) return;

            const errMsg = checkAndDismissSwal() || lastNativeAlert;
            if (errMsg) {
                if (isAlreadyInProgressMessage(errMsg)) {
                    lastNativeAlert = '';
                    moveToNextTargetDate(`이미 예약/진행중(${errMsg})`);
                    return;
                }
                logMsg(`예약 불가/경합(${errMsg}) -> 다음 슬롯 시도`);
                scheduleNextStep(180);
                return;
            }
            if (isOrderCheckoutPage(window.location.pathname) || isPaymentPage(window.location.pathname)) {
                scheduleNextStep(100);
                return;
            }
        }

        // 버튼 클릭만으로 submit되지 않은 경우 utils.confirm 재시도
        if (!isNavigating && typeof window.utils?.confirm === 'function') {
            logMsg('폼 제출 재확인(utils.confirm)...');
            window.utils.confirm();
            await sleep(1500);
            if (isNavigating) return;
        }

        scheduleNextStep(600);
    }

    function pickBestSlot(dateStr, grid, currentSet) {
        const timePrefs = parseList(currentSet.timePriorities).map(normalizeTimeKey).filter(Boolean);
        const courtPrefs = parseList(currentSet.courtPriorities).map(normalizeCourtNo).filter(Boolean);
        const attempted = new Set(state.attemptedKeys);

        // 반드시 사용자가 지정한 예약 시간(④ 예약 시)만 시도 (타시간 절대 예약 금지)
        const orderedTimes = timePrefs;

        for (const tKey of orderedTimes) {
            const row = grid.slots.find((s) => s.timeKey === tKey);
            if (!row) continue;

            const allCourtsInRow = row.cells.map((c) => c.courtNo);
            const orderedCourts = [
                ...courtPrefs,
                ...(config.fallbackOtherCourts ? allCourtsInRow.filter((c) => !courtPrefs.includes(c)) : []),
            ];

            for (const cNo of orderedCourts) {
                const cell = row.cells.find((c) => c.courtNo === cNo);
                if (!cell || !cell.available) continue;
                const key = `${dateStr}|${tKey}|${cNo}`;
                if (attempted.has(key)) continue;
                return cell;
            }
        }
        return null;
    }

    function findPaySubmitButton() {
        const primarySelectors = 'button, input[type="button"], input[type="submit"], a, [role="button"], [onclick]';
        for (const el of document.querySelectorAll(primarySelectors)) {
            if (el.closest('#gyt-panel') || !isElementVisible(el)) continue;
            const txt = (el.textContent || el.value || '').replace(/\s+/g, '').trim();
            if (txt === '결제하기' || txt === '결제진행' || txt === '결제요청' ||
                (txt.includes('결제하기') && txt.length <= 20)) {
                return el;
            }
        }
        // Fallback: div / span / p / strong / label 등 비표준 버튼 요소 탐색
        for (const el of document.querySelectorAll('div, span, p, strong, b, label')) {
            if (el.closest('#gyt-panel') || !isElementVisible(el)) continue;
            const txt = (el.textContent || '').replace(/\s+/g, '').trim();
            if (txt === '결제하기' || txt === '결제진행') {
                return el.closest('button, a, [role="button"], [onclick]') || el;
            }
        }
        return null;
    }

    function hasActivePaymentGatewayUI() {
        const pgSelectors = [
            'iframe[src*="inicis"]', 'iframe[src*="kcp"]', 'iframe[src*="toss"]',
            'iframe[src*="nice"]', 'iframe[src*="pay"]', 'iframe[name*="pay"]',
            '#inicis_wrap', '.kcp_layer', '#__tosspayments_modal__',
        ];
        return pgSelectors.some((sel) => {
            const el = document.querySelector(sel);
            return el && isElementVisible(el);
        });
    }

    function isOrderCheckoutPage(path) {
        if (isPaymentCompletePage(path)) return false;
        const lower = path.toLowerCase();
        const hasPayBtn = !!findPaySubmitButton();
        if (lower === '/' || lower.startsWith('/login')) return false;
        if (lower.startsWith('/daily') || lower.startsWith('/rsvdaily')) {
            return hasPayBtn;
        }
        const pageText = getPageTextWithoutPanel();
        return hasPayBtn ||
            pageText.includes('결제예정') ||
            pageText.includes('주문/결제') ||
            pageText.includes('주문결제') ||
            lower.includes('order') ||
            lower.includes('checkout');
    }

    function isPaymentPage(path) {
        const lower = path.toLowerCase();
        if (lower === '/' || lower.startsWith('/login') || lower.startsWith('/daily') || lower.startsWith('/rsvdaily')) {
            return hasActivePaymentGatewayUI();
        }
        if (hasActivePaymentGatewayUI()) return true;
        const pageText = getPageTextWithoutPanel();
        return (lower.includes('pay') || (pageText.includes('결제수단') && pageText.includes('결제금액'))) &&
            !findPaySubmitButton();
    }

    function isPaymentCompletePage(path) {
        const lower = path.toLowerCase();
        // 메인(/), 로그인(/login), 조회(/daily), 예약(/rsvdaily) 화면에서는 절대 완료 화면으로 오인하지 않음
        if (lower === '/' || lower.startsWith('/login') || lower.startsWith('/daily') || lower.startsWith('/rsvdaily')) {
            return false;
        }
        if (lower.includes('complete') || lower.includes('result')) {
            return true;
        }
        // 결제 대기 상태(PAYMENT_WAIT)일 때만 본문 텍스트(#gyt-panel 제외)로 완료 판정
        if (state.phase === 'PAYMENT_WAIT' && !hasActivePaymentGatewayUI() && !findPaySubmitButton()) {
            return isPaymentCompleteText(getPageTextWithoutPanel());
        }
        return false;
    }

    function startCountdown(openTs) {
        if (countdownTimer) clearInterval(countdownTimer);
        countdownTimer = setInterval(() => {
            if (!state.running) {
                clearInterval(countdownTimer);
                return;
            }
            const diff = openTs - Date.now();
            if (diff <= 0) {
                clearInterval(countdownTimer);
                logMsg('오픈 시간 도달! 예약 시작!');
                const firstSet = getCurrentTargetSet();
                window.location.href = `/daily/${firstSet ? firstSet.courtId : '1'}`;
                return;
            }
            const sec = Math.floor(diff / 1000);
            const h = pad2(Math.floor(sec / 3600));
            const m = pad2(Math.floor((sec % 3600) / 60));
            const s = pad2(sec % 60);
            const logEl = document.getElementById('gyt-log');
            if (logEl) logEl.textContent = `⏳ 오픈 대기 중: ${h}:${m}:${s} 남음`;
        }, 250);
    }

    function scheduleNextStep(ms) {
        if (actionTimer) clearTimeout(actionTimer);
        actionTimer = setTimeout(() => runAutomationStep(), ms);
    }

    function startAutomation() {
        state.running = true;
        state.dayIndex = 0;
        state.activeTargetDate = '';
        state.activeBookingInfo = '';
        state.lockedDates = [];
        state.attemptedKeys = [];
        state.phase = 'RESERVING';
        saveState(state);
        updateUI();
        runAutomationStep();
    }

    function stopAutomation(goHome = false) {
        state.running = false;
        state.phase = 'IDLE';
        state.activeBookingInfo = '';
        if (countdownTimer) clearInterval(countdownTimer);
        if (actionTimer) clearTimeout(actionTimer);
        logMsg('중지됨');
        updateUI();
        if (goHome && window.location.pathname !== '/') {
            window.location.href = '/';
        }
    }

    // -------------------------------------------------------------------------
    // 6. PC / 모바일 반응형 플로팅 UI
    // -------------------------------------------------------------------------
    function injectUI() {
        if (document.getElementById('gyt-panel')) return;

        const style = document.createElement('style');
        style.textContent = `
            #gyt-panel {
                position: fixed; right: 8px; bottom: 8px; z-index: 2147483647;
                width: 360px; max-width: calc(100vw - 16px); max-height: 62vh;
                background: #14171a; color: #f1f5f9; border: 1px solid #334155;
                border-radius: 10px; box-shadow: 0 12px 32px rgba(0,0,0,0.65);
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                font-size: 11px; overflow: hidden; display: flex; flex-direction: column;
            }
            #gyt-panel.minimized { width: auto; max-width: calc(100vw - 16px); }
            #gyt-panel.minimized #gyt-body { display: none; }
            #gyt-header {
                display: flex; align-items: center; justify-content: space-between;
                padding: 7px 10px; background: #0f172a; border-bottom: 1px solid #334155;
                font-weight: 800; font-size: 12px; gap: 6px;
            }
            #gyt-active-banner {
                display: none; padding: 5px 10px; background: #fef3c7; color: #78350f;
                border-bottom: 1px solid #fcd34d; font-size: 11px; font-weight: 800;
                line-height: 1.3; word-break: keep-all;
            }
            #gyt-body {
                padding: 7px 8px; overflow-y: auto; display: flex; flex-direction: column; gap: 5px;
                background: #14171a;
            }
            .gyt-card-dark {
                background: #1e293b; border: 1px solid #334155; border-radius: 7px;
                padding: 5px 7px; display: flex; flex-direction: column; gap: 5px;
            }
            .gyt-card-ivory {
                background: #ffffff; color: #0f172a; border: 1px solid #cbd5e1; border-radius: 7px;
                padding: 6px 7px; display: flex; flex-direction: column; gap: 5px;
            }
            .gyt-row { display: flex; gap: 5px; align-items: center; }
            .gyt-col { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; }
            .gyt-label { font-size: 10px; font-weight: 800; color: #cbd5e1; }
            .gyt-card-ivory .gyt-label { color: #1e293b; }
            #gyt-panel input[type="text"], #gyt-panel input[type="password"],
            #gyt-panel input[type="datetime-local"], #gyt-panel input[type="month"], #gyt-panel select {
                width: 100%; box-sizing: border-box; padding: 4px 6px;
                background: #0f172a; color: #f8fafc; border: 1px solid #475569;
                border-radius: 5px; font-size: 11px; font-weight: 600;
            }
            .gyt-card-ivory input[type="text"], .gyt-card-ivory input[type="password"],
            .gyt-card-ivory input[type="month"], .gyt-card-ivory select {
                background: #f8fafc; color: #0f172a; border: 1px solid #94a3b8;
            }
            .gyt-custom-row {
                display: flex; gap: 4px; align-items: center; background: #f1f5f9;
                padding: 4px; border-radius: 5px; border: 1px solid #cbd5e1;
            }
            .gyt-btn {
                padding: 6px 8px; border: 1px solid transparent; border-radius: 6px; cursor: pointer;
                font-weight: 800; font-size: 11px;
            }
            .gyt-btn-volt { background: #a3e635; color: #0f172a; border-color: #65a30d; }
            .gyt-btn-danger { background: #dc2626; color: #ffffff; border-color: #991b1b; }
            .gyt-btn-secondary { background: #334155; color: #f8fafc; border-color: #475569; }
            .gyt-btn-warn { background: #10b981; color: #022c22; border-color: #34d399; }
            #gyt-log {
                background: #090d16; border: 1px solid #334155; border-radius: 5px;
                padding: 5px 7px; font-family: monospace; font-size: 10px;
                color: #34d399; word-break: break-all; line-height: 1.35;
            }
        `;
        document.head.appendChild(style);

        const panel = document.createElement('div');
        panel.id = 'gyt-panel';
        if (state.minimized) panel.classList.add('minimized');

        panel.innerHTML = `
            <div id="gyt-header">
                <span style="color:#f8fafc;">🎾 <span style="color:#a3e635;">고양테니스 자동예약</span></span>
                <div class="gyt-row">
                    <span id="gyt-badge" style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 7px;border-radius:99px;background:#0f766e;color:#4edea3;">대기</span>
                    <button id="gyt-toggle-min" class="gyt-btn gyt-btn-secondary" style="padding:1px 7px;">_</button>
                </div>
            </div>
            <div id="gyt-active-banner"></div>
            <div id="gyt-body">
                <div class="gyt-card-dark">
                    <div class="gyt-row">
                        <input id="gyt-id" type="text" placeholder="회원아이디" style="flex:1.1;">
                        <input id="gyt-pw" type="password" placeholder="비밀번호" style="flex:1.1;">
                        <label style="display:flex;align-items:center;gap:3px;font-size:10px;font-weight:700;color:#4edea3;white-space:nowrap;">
                            <input id="gyt-save-cred" type="checkbox"> 저장
                        </label>
                        <button id="gyt-close-pop" class="gyt-btn gyt-btn-secondary" style="padding:4px 6px;font-size:10px;white-space:nowrap;">팝업닫기</button>
                    </div>
                    <div class="gyt-row">
                        <label style="display:flex;align-items:center;gap:4px;font-size:10px;font-weight:700;color:#a3e635;white-space:nowrap;">
                            <input id="gyt-use-open-timer" type="checkbox"> ⏰ 오픈시간
                        </label>
                        <input id="gyt-open-dt" type="datetime-local" step="1" style="flex:1;">
                    </div>
                </div>

                <div class="gyt-card-ivory">
                    <div class="gyt-row">
                        <div class="gyt-col">
                            <span class="gyt-label">① 코트명</span>
                            <select id="gyt-court">
                                ${COURTS.map((c) => `<option value="${c.id}">${c.name}</option>`).join('')}
                            </select>
                        </div>
                        <div class="gyt-col">
                            <span class="gyt-label">② 예약 월</span>
                            <input id="gyt-month" type="month">
                        </div>
                    </div>
                    <div class="gyt-row">
                        <div class="gyt-col" style="flex:1.1;">
                            <span class="gyt-label">③ 예약 일</span>
                            <input id="gyt-days" type="text" placeholder="5, 6, 12">
                        </div>
                        <div class="gyt-col" style="flex:1.1;">
                            <span class="gyt-label">④ 예약 시 (지정만)</span>
                            <input id="gyt-times" type="text" placeholder="08:00">
                        </div>
                        <div class="gyt-col" style="flex:0.8;">
                            <span class="gyt-label">⑤ 코트번호</span>
                            <input id="gyt-courts" type="text" placeholder="1, 2, 3">
                        </div>
                    </div>
                    <div id="gyt-custom-rules" style="display:flex;flex-direction:column;gap:4px;"></div>
                    <button id="gyt-add-custom" type="button" class="gyt-btn" style="background:#e2e8f0;color:#0f172a;border:1px solid #94a3b8;padding:3px 6px;font-size:10px;">+ 특정일 별도조건 추가 (③일·④시·⑤코트)</button>
                </div>

                <div id="gyt-log">${state.lastLog}</div>

                <div class="gyt-row">
                    <button id="gyt-start" class="gyt-btn gyt-btn-volt" style="flex:1.4;">▶ 자동예약 시작</button>
                    <button id="gyt-stop" class="gyt-btn gyt-btn-danger" style="flex:1;">■ 중지</button>
                </div>
                <button id="gyt-resume-pay" class="gyt-btn gyt-btn-warn" style="display:none;">✅ 결제완료 → 다음 예약 계속</button>
            </div>
        `;
        document.body.appendChild(panel);

        const $ = (id) => document.getElementById(id);

        const syncOpenTimerInputState = () => {
            const enabled = $('gyt-use-open-timer').checked;
            $('gyt-open-dt').disabled = !enabled;
            $('gyt-open-dt').style.opacity = enabled ? '1' : '0.45';
            if (enabled && !$('gyt-open-dt').value) {
                $('gyt-open-dt').value = getDefaultOpenTimeStr();
            }
        };

        const renderCustomRules = () => {
            const wrap = $('gyt-custom-rules');
            if (!wrap) return;
            const rules = Array.isArray(config.customDayRules) ? config.customDayRules : [];
            wrap.innerHTML = rules.map((r, idx) => `
                <div class="gyt-custom-row" data-idx="${idx}">
                    <input class="gyt-cr-day" type="text" value="${r.day || ''}" placeholder="③일" style="flex:0.7;">
                    <input class="gyt-cr-time" type="text" value="${r.times || ''}" placeholder="④시(예:10)" style="flex:1.2;">
                    <input class="gyt-cr-court" type="text" value="${r.courts || ''}" placeholder="⑤코트(예:2,3)" style="flex:1;">
                    <button type="button" class="gyt-cr-del gyt-btn" style="background:#ef4444;color:#fff;padding:3px 6px;font-size:10px;">✕</button>
                </div>
            `).join('');

            wrap.querySelectorAll('.gyt-custom-row').forEach((rowEl) => {
                const idx = Number(rowEl.dataset.idx);
                const syncRow = () => {
                    config.customDayRules[idx] = {
                        day: rowEl.querySelector('.gyt-cr-day').value.trim(),
                        times: rowEl.querySelector('.gyt-cr-time').value.trim(),
                        courts: rowEl.querySelector('.gyt-cr-court').value.trim(),
                    };
                    saveConfig(config, false);
                };
                rowEl.querySelectorAll('input').forEach((inp) => {
                    inp.addEventListener('input', syncRow);
                    inp.addEventListener('change', syncRow);
                });
                rowEl.querySelector('.gyt-cr-del').addEventListener('click', () => {
                    config.customDayRules.splice(idx, 1);
                    saveConfig(config, false);
                    renderCustomRules();
                });
            });
        };
        window.__gytRenderCustomRules = renderCustomRules;

        $('gyt-id').value = config.userId;
        $('gyt-pw').value = config.userPw;
        $('gyt-save-cred').checked = !!config.saveCredentials;
        $('gyt-use-open-timer').checked = !!config.useOpenTimer;
        $('gyt-open-dt').value = config.openDateTime || '';
        syncOpenTimerInputState();
        $('gyt-court').value = config.courtId || '1';
        $('gyt-month').value = config.targetMonth || getDefaultTargetMonth();
        $('gyt-days').value = config.targetDays || '';
        $('gyt-times').value = config.timePriorities || '08:00';
        $('gyt-courts').value = config.courtPriorities || '1, 2, 3, 4';
        renderCustomRules();

        const syncConfigFromInputs = () => {
            config.userId = $('gyt-id').value.trim();
            config.userPw = $('gyt-pw').value;
            config.saveCredentials = $('gyt-save-cred').checked;
            config.useOpenTimer = $('gyt-use-open-timer').checked;
            syncOpenTimerInputState();
            config.openDateTime = $('gyt-open-dt').value;
            config.courtId = $('gyt-court').value;
            config.targetMonth = $('gyt-month').value;
            config.targetDays = $('gyt-days').value;
            config.timePriorities = $('gyt-times').value;
            config.courtPriorities = $('gyt-courts').value;
            config.fallbackOtherCourts = true;
            config.fallbackOtherTimes = false;
            config.repeatAfterPayment = true;
            saveConfig(config, false);
        };

        ['gyt-id', 'gyt-pw', 'gyt-save-cred', 'gyt-use-open-timer', 'gyt-court', 'gyt-month', 'gyt-open-dt', 'gyt-days', 'gyt-times', 'gyt-courts'].forEach((id) => {
            $(id).addEventListener('change', syncConfigFromInputs);
            $(id).addEventListener('input', syncConfigFromInputs);
        });

        $('gyt-add-custom').addEventListener('click', () => {
            if (!Array.isArray(config.customDayRules)) config.customDayRules = [];
            config.customDayRules.push({ day: '', times: '', courts: '' });
            saveConfig(config, false);
            renderCustomRules();
        });

        $('gyt-toggle-min').addEventListener('click', () => {
            state.minimized = !state.minimized;
            panel.classList.toggle('minimized', state.minimized);
            saveState(state);
        });

        $('gyt-close-pop').addEventListener('click', closeAllPopups);
        $('gyt-start').addEventListener('click', () => {
            syncConfigFromInputs();
            startAutomation();
        });
        $('gyt-stop').addEventListener('click', () => stopAutomation(true));

        $('gyt-resume-pay').addEventListener('click', () => {
            proceedAfterPaymentConfirmed();
        });

        updateUI();
    }

    function updateUI() {
        const badge = document.getElementById('gyt-badge');
        const resumeBtn = document.getElementById('gyt-resume-pay');
        const logEl = document.getElementById('gyt-log');
        const bannerEl = document.getElementById('gyt-active-banner');
        if (!badge) return;

        const phaseLabels = {
            IDLE: ['대기', '#334155'],
            WAITING_OPEN: ['오픈대기', '#2563eb'],
            RESERVING: ['예약진행', '#059669'],
            PAYMENT_WAIT: ['결제대기', '#d97706'],
            COMPLETED: ['완료', '#7c3aed'],
        };
        const [label, color] = phaseLabels[state.phase] || ['대기', '#334155'];
        badge.textContent = label;
        badge.style.background = color;
        if (resumeBtn) resumeBtn.style.display = state.phase === 'PAYMENT_WAIT' ? 'block' : 'none';
        if (logEl) logEl.textContent = state.lastLog;
        if (bannerEl) {
            if (state.activeBookingInfo && (state.running || state.phase === 'PAYMENT_WAIT')) {
                bannerEl.style.display = 'block';
                bannerEl.textContent = `📌 진행중: ${state.activeBookingInfo}`;
            } else {
                bannerEl.style.display = 'none';
            }
        }
        // Android APK 네이티브 상단 배너 연동 (외부 PG 결제창에서도 항상 표시)
        try {
            if (window.AndroidBridge) {
                if (state.activeBookingInfo && (state.running || state.phase === 'PAYMENT_WAIT')) {
                    window.AndroidBridge.setBookingInfo(state.activeBookingInfo);
                } else {
                    window.AndroidBridge.clearBookingInfo();
                }
            }
        } catch {
            // 일반 브라우저 환경 무시
        }
    }

    // 초기화
    injectUI();
    if (state.running) {
        scheduleNextStep(300);
    }
})();
