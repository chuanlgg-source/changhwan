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

    const MAX_TARGET_SETS = 5;

    function createDefaultTargetSets(defaultMonth) {
        return Array.from({ length: MAX_TARGET_SETS }, (_, idx) => ({
            enabled: idx === 0,
            courtId: '1',
            targetMonth: defaultMonth,
            targetDays: idx === 0 ? '1, 2, 3' : '',
            timePriorities: '06:00, 08:00, 10:00',
            courtPriorities: '1, 2, 3, 4',
        }));
    }

    const DEFAULT_CONFIG = {
        userId: '',
        userPw: '',
        saveCredentials: true,
        useOpenTimer: false,
        openDateTime: '', // YYYY-MM-DDTHH:MM:SS
        activeEditSet: 0, // UI에서 편집 중인 세트 인덱스 (0~4)
        targetSets: [],
        fallbackOtherCourts: true,
        fallbackOtherTimes: false,
        repeatAfterPayment: true,
        retryIntervalMs: 350,
    };

    const DEFAULT_STATE = {
        running: false,
        phase: 'IDLE', // IDLE | WAITING_OPEN | RESERVING | PAYMENT_WAIT | COMPLETED
        setIndex: 0,
        dayIndex: 0,
        activeTargetDate: '',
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
            if (!Array.isArray(parsed.targetSets) || parsed.targetSets.length === 0) {
                parsed.targetSets = createDefaultTargetSets(getDefaultTargetMonth());
            } else if (parsed.targetSets.length !== MAX_TARGET_SETS) {
                const defaults = createDefaultTargetSets(getDefaultTargetMonth());
                parsed.targetSets = defaults.map((d, i) => parsed.targetSets[i] || d);
            }
            if ((parsed.activeEditSet || 0) >= MAX_TARGET_SETS) parsed.activeEditSet = 0;

            // 세션 임시 계정 정보 병합 (로그인 진행 중 유지용)
            const sCred = sessionStorage.getItem(SESSION_KEY_CRED);
            if (sCred) {
                const { userId, userPw } = JSON.parse(sCred);
                if (!parsed.userId && userId) parsed.userId = userId;
                if (!parsed.userPw && userPw) parsed.userPw = userPw;
            }
            return parsed;
        } catch {
            const cfg = { ...DEFAULT_CONFIG };
            cfg.targetSets = createDefaultTargetSets(getDefaultTargetMonth());
            return cfg;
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

    function getEnabledSets() {
        return (config.targetSets || []).filter((s) => s.enabled && parseList(s.targetDays).length > 0);
    }

    function getCurrentTargetSet() {
        const sets = getEnabledSets();
        return sets[state.setIndex] || null;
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
        const loginLink = document.querySelector('.short_contact_list a[href="/Login"], a[href="/Login"]');
        return !loginLink;
    }

    async function handleLoginPage() {
        if (!config.userId || !config.userPw) {
            logMsg('아이디/비밀번호가 비어있습니다. PWD.txt를 불러오거나 입력하세요.');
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
            const m = (document.body?.textContent || '').match(/\b(20\d{2}-\d{2}-\d{2})\b/);
            if (m) targetDate = m[1];
        }
        if (targetDate && !locked.includes(targetDate)) {
            locked.push(targetDate);
            state.lockedDates = locked;
            logMsg(`일 1회 제한 적용: ${targetDate} 재시도 잠금`);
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

        // 2) 코트선택/결제예정 상세내역(주문/결제) 화면 -> 결제하기 버튼 클릭 -> 결제창 전환
        if (isOrderCheckoutPage(path)) {
            if (hasActivePaymentGatewayUI()) {
                lockCurrentTargetDate();
                state.phase = 'PAYMENT_WAIT';
                saveState(state);
                updateUI();
                logMsg('💳 결제창 전환 완료! 결제를 직접 진행해 주세요.');
                notifyUserPayment();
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
                return;
            }
            // 결제예정 상세내역 화면인데 버튼이 아직 로딩 중이면 /daily로 튕기지 않고 대기
            logMsg('결제예정 상세내역 화면 대기 중(결제하기 버튼 탐색)...');
            scheduleNextStep(400);
            return;
        }

        // 2-1) 결제창 / 결제 완료 페이지 판별
        if (isPaymentPage(path)) {
            lockCurrentTargetDate();
            state.phase = 'PAYMENT_WAIT';
            saveState(state);
            updateUI();
            logMsg('💳 결제창 감지! 결제를 직접 진행해 주세요.');
            notifyUserPayment();
            return;
        }

        if (isPaymentCompletePage(path)) {
            state.completedCount += 1;
            logMsg(`🎉 예약 완료! (누적 ${state.completedCount}건)`);
            if (config.repeatAfterPayment) {
                state.phase = 'RESERVING';
                state.dayIndex += 1;
                saveState(state);
                updateUI();
                await sleep(1000);
                window.location.href = '/';
                return;
            } else {
                state.running = false;
                state.phase = 'COMPLETED';
                saveState(state);
                updateUI();
                return;
            }
        }

        // 3) 로그인 확인
        if (path.toLowerCase().startsWith('/login')) {
            await handleLoginPage();
            return;
        }

        if (!isLoggedIn()) {
            logMsg('로그인 필요 -> 로그인 페이지 이동');
            window.location.href = '/Login';
            return;
        }

        // 정상 로그인 확인 시 '계정저장하기'가 켜져 있으면 핸드폰 내부(localStorage)에 영구 저장
        if (config.saveCredentials && (config.userId || config.userPw)) {
            saveConfig(config, true);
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

        const currentSet = getCurrentTargetSet();
        if (!currentSet) {
            logMsg('모든 예약 목표 세트(최대 5세트) 시도를 완료했거나 활성 세트가 없습니다.');
            stopAutomation();
            return;
        }

        // 5) /daily 또는 /rsvDaily 진입 확인
        const isDailyPage = path.startsWith('/daily');
        const isRsvPage = path.startsWith('/rsvDaily');

        if (!isDailyPage && !isRsvPage) {
            state.phase = 'RESERVING';
            saveState(state);
            logMsg(`[세트 ${state.setIndex + 1}] 코트예약 이동: /daily/${currentSet.courtId}`);
            window.location.href = `/daily/${currentSet.courtId}`;
            return;
        }

        state.phase = 'RESERVING';
        saveState(state);
        updateUI();

        const targetDays = parseList(currentSet.targetDays).map(Number).filter((n) => n >= 1 && n <= 31);
        if (targetDays.length === 0 || state.dayIndex >= targetDays.length) {
            logMsg(`[세트 ${state.setIndex + 1}] 완료 -> 다음 목표 세트로 이동`);
            state.setIndex += 1;
            state.dayIndex = 0;
            saveState(state);
            scheduleNextStep(180);
            return;
        }

        const currentTargetDay = targetDays[state.dayIndex];
        const targetDateStr = getTargetDateStr(currentTargetDay, currentSet.targetMonth);
        state.activeTargetDate = targetDateStr;

        // 일 1회 이상 예약불가 규칙: 이미 결제하기를 진행한 날짜는 시간대/코트 상관없이 즉시 다음 예정일로 이행
        if (Array.isArray(state.lockedDates) && state.lockedDates.includes(targetDateStr)) {
            logMsg(`[세트 ${state.setIndex + 1}] ${targetDateStr} 일 1회 제한(결제진행 완료) -> 다음 예정일 이동`);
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
                logMsg(`[세트 ${state.setIndex + 1}] ${targetDateStr} 가능수 00 -> 다음 목표일 이동`);
                state.dayIndex += 1;
                saveState(state);
                scheduleNextStep(150);
                return;
            }

            logMsg(`[세트 ${state.setIndex + 1}] ${targetDateStr} 예약 화면 진입 (가능수: ${avail ?? '확인중'})`);
            window.location.href = `/rsvDaily/${currentSet.courtId}/${targetDateStr}`;
            return;
        }

        // 7) /rsvDaily/{courtId}/{YYYY-MM-DD} 실제 예약 페이지 처리
        const currentPageDate = getCurrentPageDateStr();
        if (!path.startsWith(`/rsvDaily/${currentSet.courtId}`) || (currentPageDate && currentPageDate !== targetDateStr)) {
            logMsg(`[세트 ${state.setIndex + 1}] 목표 날짜 전환: ${targetDateStr}`);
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

        // 시도 이력 기록
        const attemptKey = `${targetDateStr}|${chosenSlot.timeKey}|${chosenSlot.courtNo}`;
        state.attemptedKeys.push(attemptKey);
        saveState(state);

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

        const orderedTimes = [
            ...timePrefs,
            ...(config.fallbackOtherTimes ? ALL_TIME_SLOTS.filter((t) => !timePrefs.includes(t)) : []),
        ];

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
        if (lower.startsWith('/daily') || lower.startsWith('/rsvdaily')) {
            return hasPayBtn;
        }
        const bodyText = (document.body?.textContent || '').replace(/\s+/g, '');
        return hasPayBtn ||
            bodyText.includes('결제예정') ||
            bodyText.includes('주문/결제') ||
            bodyText.includes('주문결제') ||
            lower.includes('order') ||
            lower.includes('checkout');
    }

    function isPaymentPage(path) {
        const lower = path.toLowerCase();
        const bodyText = document.body?.textContent || '';
        if (hasActivePaymentGatewayUI()) return true;
        return (lower.includes('pay') || (bodyText.includes('결제수단') && bodyText.includes('결제금액'))) &&
            !findPaySubmitButton();
    }

    function isPaymentCompletePage(path) {
        const lower = path.toLowerCase();
        const bodyText = document.body?.textContent || '';
        return lower.includes('complete') || lower.includes('result') ||
            (bodyText.includes('예약이 완료') && !isPaymentPage(path));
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
        state.setIndex = 0;
        state.dayIndex = 0;
        state.activeTargetDate = '';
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
                position: fixed; right: 10px; bottom: 10px; z-index: 2147483647;
                width: 356px; max-width: calc(100vw - 20px); max-height: 82vh;
                background: #121416; color: #e2e2e5; border: 1px solid #2d3139;
                border-radius: 10px; box-shadow: 0 12px 32px rgba(0,0,0,0.65);
                font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                font-size: 12px; overflow: hidden; display: flex; flex-direction: column;
            }
            #gyt-panel.minimized { width: auto; }
            #gyt-panel.minimized #gyt-body { display: none; }
            #gyt-header {
                display: flex; align-items: center; justify-content: space-between;
                padding: 9px 12px; background: #1a1c1e; border-bottom: 1px solid #2d3139;
                font-weight: 800; letter-spacing: -0.02em; gap: 8px;
            }
            #gyt-body {
                padding: 10px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;
                background: #121416;
            }
            .gyt-card-dark {
                background: #1a1c1e; border: 1px solid #2d3139; border-radius: 8px;
                padding: 8px 9px; display: flex; flex-direction: column; gap: 6px;
            }
            .gyt-card-ivory {
                background: #faf9f6; color: #111315; border: 1px solid #e2e0d8; border-radius: 8px;
                padding: 9px; display: flex; flex-direction: column; gap: 7px;
            }
            .gyt-row { display: flex; gap: 6px; align-items: center; }
            .gyt-col { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; }
            .gyt-label { font-size: 10px; font-weight: 700; color: #bbcabf; letter-spacing: 0.02em; }
            .gyt-card-ivory .gyt-label { color: #3c4a42; }
            #gyt-panel input[type="text"], #gyt-panel input[type="password"],
            #gyt-panel input[type="datetime-local"], #gyt-panel input[type="month"], #gyt-panel select {
                width: 100%; box-sizing: border-box; padding: 6px 8px;
                background: #0c0e10; color: #faf9f6; border: 1px solid #3c4a42;
                border-radius: 5px; font-size: 12px; font-weight: 600;
            }
            .gyt-card-ivory input[type="text"], .gyt-card-ivory input[type="password"],
            .gyt-card-ivory input[type="month"], .gyt-card-ivory select {
                background: #ffffff; color: #111315; border: 1px solid #c9c7be;
            }
            .gyt-pills {
                display: grid; grid-template-columns: repeat(5, 1fr); gap: 4px;
            }
            .gyt-pill {
                position: relative; padding: 5px 0; border-radius: 5px; border: 1px solid #2d3139;
                background: #0c0e10; color: #bbcabf; font-family: "JetBrains Mono", monospace;
                font-size: 11px; font-weight: 700; cursor: pointer; text-align: center;
            }
            .gyt-pill.active {
                background: #a3e635; color: #111315; border-color: #a3e635;
            }
            .gyt-pill .gyt-dot {
                position: absolute; top: 3px; right: 4px; width: 5px; height: 5px;
                border-radius: 99px; background: #10b981; display: none;
            }
            .gyt-pill.enabled .gyt-dot { display: block; }
            .gyt-pill.active.enabled .gyt-dot { background: #003824; }
            .gyt-btn {
                padding: 7px 10px; border: 1px solid transparent; border-radius: 6px; cursor: pointer;
                font-weight: 800; font-size: 12px; letter-spacing: -0.01em;
            }
            .gyt-btn-volt { background: #a3e635; color: #111315; border-color: #83c300; }
            .gyt-btn-danger { background: #1a1c1e; color: #ffb4ab; border-color: #93000a; }
            .gyt-btn-secondary { background: #282a2c; color: #e2e2e5; border-color: #3c4a42; }
            .gyt-btn-warn { background: #10b981; color: #002113; border-color: #4edea3; }
            #gyt-log {
                background: #0c0e10; border: 1px solid #2d3139; border-radius: 6px;
                padding: 7px 9px; font-family: "JetBrains Mono", monospace; font-variant-numeric: tabular-nums;
                font-size: 11px; color: #4edea3; word-break: break-all; line-height: 1.4;
            }
        `;
        document.head.appendChild(style);

        const panel = document.createElement('div');
        panel.id = 'gyt-panel';
        if (state.minimized) panel.classList.add('minimized');

        panel.innerHTML = `
            <div id="gyt-header">
                <span style="color:#faf9f6;">🎾 <span style="color:#a3e635;">SAGA</span> 고양테니스</span>
                <div class="gyt-row">
                    <span id="gyt-badge" style="font-family:monospace;font-size:10px;font-weight:700;padding:2px 8px;border-radius:99px;background:#0f766e;color:#4edea3;">대기</span>
                    <button id="gyt-toggle-min" class="gyt-btn gyt-btn-secondary" style="padding:2px 8px;">_</button>
                </div>
            </div>
            <div id="gyt-body">
                <div class="gyt-card-dark">
                    <div class="gyt-row">
                        <div class="gyt-col">
                            <span class="gyt-label">회원아이디</span>
                            <input id="gyt-id" type="text" placeholder="회원아이디">
                        </div>
                        <div class="gyt-col">
                            <span class="gyt-label">비밀번호</span>
                            <input id="gyt-pw" type="password" placeholder="비밀번호">
                        </div>
                    </div>
                    <div class="gyt-row" style="justify-content:space-between;">
                        <label style="display:flex;align-items:center;gap:5px;font-size:11px;font-weight:700;color:#4edea3;">
                            <input id="gyt-save-cred" type="checkbox"> 계정저장하기 (정상 로그인 시 기기 저장)
                        </label>
                        <button id="gyt-close-pop" class="gyt-btn gyt-btn-secondary" style="padding:4px 8px;font-size:11px;">팝업닫기</button>
                    </div>
                </div>

                <div class="gyt-card-dark">
                    <div class="gyt-row" style="justify-content:space-between;">
                        <label style="display:flex;align-items:center;gap:5px;font-size:11px;font-weight:700;color:#a3e635;">
                            <input id="gyt-use-open-timer" type="checkbox"> ⏰ 자동예약 오픈시간 사용
                        </label>
                        <span style="font-size:10px;color:#bbcabf;">체크 해제 시 즉시 실행</span>
                    </div>
                    <input id="gyt-open-dt" type="datetime-local" step="1">
                </div>

                <div class="gyt-card-ivory">
                    <div class="gyt-row" style="justify-content:space-between;">
                        <span class="gyt-label" style="font-size:11px;color:#111315;">예약 목표 세트 (1~5)</span>
                        <label style="display:flex;align-items:center;gap:4px;font-size:11px;font-weight:700;color:#003824;">
                            <input id="gyt-set-enabled" type="checkbox"> 이 세트 사용
                        </label>
                    </div>
                    <div id="gyt-set-pills" class="gyt-pills">
                        ${Array.from({ length: MAX_TARGET_SETS }, (_, i) => `<button type="button" class="gyt-pill" data-set="${i}">${i + 1}<span class="gyt-dot"></span></button>`).join('')}
                    </div>
                    <input id="gyt-set-idx" type="hidden" value="0">
                    <div class="gyt-row">
                        <div class="gyt-col">
                            <span class="gyt-label">1) 코트명</span>
                            <select id="gyt-court">
                                ${COURTS.map((c) => `<option value="${c.id}">${c.name}</option>`).join('')}
                            </select>
                        </div>
                        <div class="gyt-col">
                            <span class="gyt-label">2) 예약 월</span>
                            <input id="gyt-month" type="month">
                        </div>
                    </div>
                    <div class="gyt-col">
                        <span class="gyt-label">3) 예약 일(날짜, 쉼표 구분 우선순위)</span>
                        <input id="gyt-days" type="text" placeholder="예: 5, 6, 12, 13">
                    </div>
                    <div class="gyt-row">
                        <div class="gyt-col">
                            <span class="gyt-label">4) 예약 시(시간)</span>
                            <input id="gyt-times" type="text" placeholder="06:00, 08:00, 10:00">
                        </div>
                        <div class="gyt-col">
                            <span class="gyt-label">5) 코트번호</span>
                            <input id="gyt-courts" type="text" placeholder="1, 2, 3, 4">
                        </div>
                    </div>
                    <div id="gyt-sets-summary" style="font-size:10px;font-weight:600;color:#3c4a42;background:#efeeeb;padding:5px 7px;border-radius:5px;border:1px solid #e2e0d8;line-height:1.35;"></div>
                </div>

                <div class="gyt-row" style="flex-wrap:wrap;gap:8px;font-size:11px;padding:2px 2px;color:#bbcabf;">
                    <label><input id="gyt-fb-court" type="checkbox"> 다른코트 순차</label>
                    <label><input id="gyt-fb-time" type="checkbox"> 다른시간 순차</label>
                    <label><input id="gyt-repeat" type="checkbox"> 결제후 반복</label>
                </div>

                <div id="gyt-log">${state.lastLog}</div>

                <div class="gyt-row">
                    <button id="gyt-start" class="gyt-btn gyt-btn-volt" style="flex:1.4;">▶ 자동예약 시작</button>
                    <button id="gyt-stop" class="gyt-btn gyt-btn-danger" style="flex:1;">■ 중지</button>
                </div>
                <button id="gyt-resume-pay" class="gyt-btn gyt-btn-warn" style="display:none;">✅ 결제완료 → 다음 예약 계속</button>
                <button id="gyt-inspect" class="gyt-btn gyt-btn-secondary">🔍 현재 페이지 DOM 점검 (콘솔)</button>
            </div>
        `;
        document.body.appendChild(panel);

        const $ = (id) => document.getElementById(id);

        const renderSetsSummary = () => {
            const pills = panel.querySelectorAll('.gyt-pill');
            const editIdx = Number($('gyt-set-idx').value) || 0;
            pills.forEach((btn, i) => {
                const s = config.targetSets[i];
                btn.classList.toggle('active', i === editIdx);
                btn.classList.toggle('enabled', !!(s && s.enabled));
            });

            const sumEl = $('gyt-sets-summary');
            if (!sumEl) return;
            const active = (config.targetSets || [])
                .map((s, idx) => ({ s, idx }))
                .filter(({ s }) => s.enabled);
            if (active.length === 0) {
                sumEl.textContent = '활성 세트 없음 (위 "이 세트 사용" 체크 필요)';
                return;
            }
            sumEl.textContent = active
                .map(({ s, idx }) => {
                    const cName = COURTS.find((c) => c.id === String(s.courtId))?.name || `코트${s.courtId}`;
                    return `[${idx + 1}] ${cName} ${s.targetMonth || '-'} (${s.targetDays || '-'}일 / ${s.timePriorities || '-'} / ${s.courtPriorities || '-'}번)`;
                })
                .join(' · ');
        };

        const loadSetToInputs = (idx) => {
            const s = config.targetSets[idx] || config.targetSets[0];
            $('gyt-set-idx').value = String(idx);
            $('gyt-set-enabled').checked = !!s.enabled;
            $('gyt-court').value = s.courtId || '1';
            $('gyt-month').value = s.targetMonth || getDefaultTargetMonth();
            $('gyt-days').value = s.targetDays || '';
            $('gyt-times').value = s.timePriorities || '06:00, 08:00, 10:00';
            $('gyt-courts').value = s.courtPriorities || '1, 2, 3, 4';
            renderSetsSummary();
        };

        const syncOpenTimerInputState = () => {
            const enabled = $('gyt-use-open-timer').checked;
            $('gyt-open-dt').disabled = !enabled;
            $('gyt-open-dt').style.opacity = enabled ? '1' : '0.45';
            if (enabled && !$('gyt-open-dt').value) {
                $('gyt-open-dt').value = getDefaultOpenTimeStr();
            }
        };

        $('gyt-id').value = config.userId;
        $('gyt-pw').value = config.userPw;
        $('gyt-save-cred').checked = !!config.saveCredentials;
        $('gyt-use-open-timer').checked = !!config.useOpenTimer;
        $('gyt-open-dt').value = config.openDateTime || '';
        syncOpenTimerInputState();
        $('gyt-fb-court').checked = config.fallbackOtherCourts;
        $('gyt-fb-time').checked = config.fallbackOtherTimes;
        $('gyt-repeat').checked = config.repeatAfterPayment;
        loadSetToInputs(config.activeEditSet || 0);

        const syncConfigFromInputs = () => {
            const idx = Number($('gyt-set-idx').value) || 0;
            config.activeEditSet = idx;
            config.userId = $('gyt-id').value.trim();
            config.userPw = $('gyt-pw').value;
            config.saveCredentials = $('gyt-save-cred').checked;
            config.useOpenTimer = $('gyt-use-open-timer').checked;
            syncOpenTimerInputState();
            config.openDateTime = $('gyt-open-dt').value;
            config.fallbackOtherCourts = $('gyt-fb-court').checked;
            config.fallbackOtherTimes = $('gyt-fb-time').checked;
            config.repeatAfterPayment = $('gyt-repeat').checked;
            config.targetSets[idx] = {
                enabled: $('gyt-set-enabled').checked,
                courtId: $('gyt-court').value,
                targetMonth: $('gyt-month').value,
                targetDays: $('gyt-days').value,
                timePriorities: $('gyt-times').value,
                courtPriorities: $('gyt-courts').value,
            };
            saveConfig(config, false);
            renderSetsSummary();
        };

        panel.querySelectorAll('.gyt-pill').forEach((btn) => {
            btn.addEventListener('click', () => {
                const idx = Number(btn.dataset.set) || 0;
                config.activeEditSet = idx;
                saveConfig(config, false);
                loadSetToInputs(idx);
            });
        });

        ['gyt-id', 'gyt-pw', 'gyt-save-cred', 'gyt-use-open-timer', 'gyt-set-enabled', 'gyt-court', 'gyt-month', 'gyt-open-dt', 'gyt-days', 'gyt-times', 'gyt-courts',
            'gyt-fb-court', 'gyt-fb-time', 'gyt-repeat'].forEach((id) => {
            $(id).addEventListener('change', syncConfigFromInputs);
            $(id).addEventListener('input', syncConfigFromInputs);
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
            state.completedCount += 1;
            state.dayIndex += 1;
            state.phase = 'RESERVING';
            state.running = true;
            saveState(state);
            window.location.href = '/';
        });

        $('gyt-inspect').addEventListener('click', () => {
            const ym = parseDisplayedYearMonth();
            const ensdat = parseEnsdatMap();
            const grid = parseWholeTableGrid();
            console.log('=== GYT DOM INSPECTION ===', {
                url: window.location.href,
                loggedIn: isLoggedIn(),
                yearMonth: ym,
                ensdatDaysCount: ensdat ? ensdat.size : 0,
                wholeTableSrv: document.querySelector('table.wholeTable')?.dataset?.srv || null,
                gridSummary: grid ? {
                    courts: grid.courtCols.map((c) => c.courtNo),
                    rows: grid.slots.length,
                    availableCount: grid.slots.reduce((acc, r) => acc + r.cells.filter((c) => c.available).length, 0),
                } : null,
            });
            logMsg('콘솔(F12)에 현재 페이지 DOM 진단 결과를 출력했습니다.');
        });

        updateUI();
    }

    function updateUI() {
        const badge = document.getElementById('gyt-badge');
        const resumeBtn = document.getElementById('gyt-resume-pay');
        const logEl = document.getElementById('gyt-log');
        if (!badge) return;

        const phaseLabels = {
            IDLE: ['대기', '#374151'],
            WAITING_OPEN: ['오픈대기', '#2563eb'],
            RESERVING: ['예약진행', '#059669'],
            PAYMENT_WAIT: ['결제대기', '#d97706'],
            COMPLETED: ['완료', '#7c3aed'],
        };
        const [label, color] = phaseLabels[state.phase] || ['대기', '#374151'];
        badge.textContent = label;
        badge.style.background = color;
        if (resumeBtn) resumeBtn.style.display = state.phase === 'PAYMENT_WAIT' ? 'block' : 'none';
        if (logEl) logEl.textContent = state.lastLog;
    }

    // 초기화
    injectUI();
    if (state.running) {
        scheduleNextStep(300);
    }
})();
