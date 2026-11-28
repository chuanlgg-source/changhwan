# 고양시테니스협회 자동 로그인 및 코트 예약 툴

`https://www.gytennis.or.kr/` 전용 PC 및 스마트폰 겸용 브라우저 자동화 유저스크립트입니다.

## 1. 파일 구성
- `gytennis_auto.user.js`: Tampermonkey / Violentmonkey / Safari Userscripts 용 자동 예약 스크립트
- `PWD.txt`: 로그인 계정 보관 파일 (브라우저 패널의 `📂 PWD.txt 불러오기` 버튼으로 로컬에서 직접 읽어 저장)

---

## 2. 환경별 설치 및 실행 방법

### A. PC (Microsoft Edge / Chrome)
1. Edge 또는 Chrome 확장 프로그램 스토어에서 **Tampermonkey** 설치
2. Tampermonkey 아이콘 → **새 스크립트 만들기** 클릭
3. `gytennis_auto.user.js` 전체 내용을 복사하여 붙여넣고 저장 (`Ctrl + S`)
4. `https://www.gytennis.or.kr/` 접속 → 우측 하단 **🎾 고양테니스 자동예약** 패널 확인

### B. 스마트폰 — Android
1. **Microsoft Edge Canary** 또는 **Kiwi Browser** 또는 **Firefox** 설치
2. 브라우저 내 확장 기능에서 **Tampermonkey** 설치
3. `gytennis_auto.user.js` 등록 후 `https://www.gytennis.or.kr/` 접속

### C. 스마트폰 — iOS (iPhone / iPad)
1. App Store에서 **Userscripts** (무료, 오픈소스 Safari 확장) 설치
2. iOS 설정 → Safari → 확장 프로그램 → **Userscripts** 활성화 (`gytennis.or.kr` 권한 허용)
3. `gytennis_auto.user.js` 파일을 Userscripts 지정 폴더에 저장 후 Safari로 접속

---

## 3. 사용 순서
1. 패널에서 `📂 PWD.txt 불러오기`를 눌러 `PWD.txt` 선택 (모바일은 아이디/비밀번호 직접 입력)
2. **코트 선택**, **예약 월**, **오픈 일시**(예: `22:00:00`), **목표 일자**(예: `5, 6, 12`), **시간 우선순위**(예: `06:00, 08:00, 10:00`), **코트번호 우선순위**(예: `1, 2, 3, 4`) 설정
3. **▶ 자동예약 시작** 클릭
   - 로그인 및 `오늘 하루 팝업창 안보기` + `CLOSE` 자동 처리
   - 오픈 시간까지 카운트다운 후 오픈 시 `/daily/{코트번호}` 즉시 진입
   - 가능수 `00`인 날짜는 건너뛰고 다음 목표일 시도
   - 목표 코트 불가(사람 이미지) 또는 `예약이 진행중` 발생 시 다른 코트/다른 시간대 순차 시도
   - 결제창 진입 시 진동/알림음과 함께 일시 정지 → 사용자가 직접 결제 진행
   - 결제 완료 후 `결제후 반복` 옵션이 켜져 있으면 메인 이동 후 다음 목표일 반복

---

## 4. 유의사항 (오픈 시간 22:00~24:00)
- 협회 서버 정책상 `22:00 ~ 24:00` 외 시간대에는 `/daily` 페이지가 서버에서 차단(`예약 가능한 시간이 아닙니다`)됩니다.
- 22:00 오픈 직후 실제 달력/시간표 DOM 구조에 미세한 차이가 있을 경우 패널의 `🔍 현재 페이지 DOM 점검 (콘솔)` 버튼으로 구조를 확인할 수 있습니다.
