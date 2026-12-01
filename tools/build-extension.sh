#!/usr/bin/env bash
# 把手機版的網頁（app.js / style.css / index.html）和 extension/ 組成 Chrome 擴充功能
# 用法：tools/build-extension.sh [輸出資料夾]   預設 dist/ai-trio-chrome
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-dist/ai-trio-chrome}"
A=app/src/main/assets
rm -rf "$OUT"; mkdir -p "$OUT"
cp -r extension/. "$OUT/"
cp "$A/app.js" "$A/style.css" "$OUT/"
sed -e 's#<link rel="stylesheet" href="style.css">#<link rel="stylesheet" href="style.css">\n<link rel="stylesheet" href="ext.css">#' \
    -e 's#<script src="app.js"></script>#<script src="ext-bridge.js"></script>\n<script src="app.js"></script>#' \
    "$A/index.html" > "$OUT/app.html"
grep -q 'ext-bridge.js' "$OUT/app.html" || { echo "app.html 產生失敗"; exit 1; }
if grep -n '<script>' "$OUT/app.html"; then echo "擴充功能頁面不能有內嵌 script"; exit 1; fi
VER=$(grep -oP 'versionName "\K[^"]+' app/build.gradle)
sed -i "s/\"version\": \"[^\"]*\"/\"version\": \"$VER\"/" "$OUT/manifest.json"
echo "完成：$OUT（v$VER）"
