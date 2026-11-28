#!/data/data/com.termux/files/usr/bin/bash
set -e

echo "[1/3] Termux 패키지 업데이트 및 Python/Chromium 설치 중..."
pkg update -y
pkg install -y python x11-repo tur-repo
pkg install -y chromium chromedriver termux-api

echo "[2/3] Python selenium 설치 중..."
pip install --upgrade pip
pip install selenium

echo "[3/3] 설치 완료! 실행 방법:"
echo "  1) config.json 에서 최대 10개 세트 예약 목표 설정"
echo "  2) python gytennis_android.py 실행"
