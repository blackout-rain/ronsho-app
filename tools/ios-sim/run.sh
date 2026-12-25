#!/bin/bash
# iPad シミュレータ（Mac 専用）で、ホーム画面アプリとしての見た目を確かめる。使い方は docs/DESIGN.md の 2。
#   tools/ios-sim/run.sh [配信するフォルダ（既定はこのリポジトリ）]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SITE="$(cd "${1:-$HERE/../..}" && pwd)"
OUT="$HERE/out"; BUILD="$HERE/build"
DEVICE="${DEVICE:-iPad mini (A17 Pro)}"
export PORT="${PORT:-8080}"
rm -rf "$OUT" "$BUILD"; mkdir -p "$OUT" "$BUILD"
command -v xcodegen >/dev/null || HOMEBREW_NO_AUTO_UPDATE=1 brew install -q xcodegen
xcodegen -q -s "$HERE/project.yml" -p "$BUILD" -r "$HERE"

node "$SITE/tools/dev-server/serve.js" & SERVER=$!
UDID="$(xcrun simctl create ronsho-test "$DEVICE")"
trap 'kill $SERVER 2>/dev/null; xcrun simctl shutdown "$UDID" 2>/dev/null; xcrun simctl delete "$UDID"' EXIT
xcrun simctl boot "$UDID"
# 起動を待つ間に組み立てる
xcodebuild build-for-testing -quiet -project "$BUILD/RonshoSim.xcodeproj" -scheme UITests -destination "generic/platform=iOS Simulator" -derivedDataPath "$BUILD/dd" & BUILDING=$!
xcrun simctl bootstatus "$UDID" -b | tail -1
xcrun simctl list devices booted
wait $BUILDING
curl -sS -o /dev/null -w "サーバー %{http_code}\n" "http://localhost:$PORT/ronsho-app/"
xcrun simctl openurl "$UDID" "http://localhost:$PORT/ronsho-app/"
sleep 8
TEST_RUNNER_SHOT_DIR="$OUT" xcodebuild test-without-building -project "$BUILD/RonshoSim.xcodeproj" -scheme UITests -destination "id=$UDID" -derivedDataPath "$BUILD/dd" -parallel-testing-enabled NO 2>&1 | tee "$OUT/xcodebuild.log" | grep --line-buffered -E "MEASURE|error:|Test Case|\*\*" || true
grep -q "TEST EXECUTE SUCCEEDED" "$OUT/xcodebuild.log"
