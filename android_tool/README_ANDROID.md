# 안드로이드 스마트폰 외부 실행 툴 가이드 (Termux)

브라우저 확장(Tampermonkey) 대신 **안드로이드 Termux 환경에서 외부 Python + Chromium으로 실행**하는 독립 툴입니다. (동일 스크립트를 PC Python 환경에서도 실행할 수 있습니다.)

## 1. 사전 준비 (안드로이드)
1. **Termux** 설치 (Google Play 버전은 구버전이므로 **F-Droid** 또는 GitHub Releases 최신판 권장)
2. 결제 화면을 스마트폰 화면에 띄우려면 **Termux:X11** 앱 설치 (또는 VNC Viewer)
3. (선택) 진동/상단 알림을 받으려면 **Termux:API** 앱 설치

## 2. 설치 방법
Termux를 열고 이 폴더(`Goyangtennis_R/android_tool`)로 이동한 뒤 아래 명령을 실행합니다:
```bash
chmod +x setup_termux.sh
./setup_termux.sh
```

## 3. 조건 설정 (`config.json` — 최대 10개 세트 지원)
`android_tool/config.json`의 `targets` 배열에 **최대 10개 세트**까지 원하는 순서대로 등록할 수 있습니다.
- `enabled`: `true` / `false` (사용 여부)
- `court_id`: 코트 번호 (`1` 대화 ~ `10` 화정)
- `target_month`: 예약 월 (`"2026-12"`)
- `target_days`: 우선순위 일자 배열 (`[5, 6, 12, 13]`)
- `time_priorities`: 우선순위 시간대 (`["06:00", "08:00", "10:00"]`)
- `court_priorities`: 우선순위 코트번호 (`["1", "2", "3", "4"]`)

계정은 상위 폴더의 `PWD.txt`를 자동으로 읽습니다.

## 4. 실행 방법
Termux:X11을 켠 상태에서 Termux에 입력:
```bash
export DISPLAY=:0
python gytennis_android.py
```

## 5. 주의사항 (결제 단계)
- `예약하기 → 일일예약 주문/결제 → 결제하기 → 결제창`까지 자동 진행 후 진동/알림과 함께 일시 정지합니다.
- **참고**: 안드로이드에서 카드사 앱(ISP/신한/국민 등)이나 카카오페이 앱 호출이 필요한 결제는 Termux 내부 Chromium보다 **브라우저 유저스크립트(`gytennis_auto.user.js` + Edge Canary/Kiwi)** 방식이 앱 전환 호환성이 더 높습니다.
