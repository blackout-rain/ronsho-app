#!/bin/bash
# iPad シミュレータ（Mac 専用）で、ホーム画面アプリとしての見た目を確かめる。使い方は docs/DESIGN.md の 2。
#   tools/ios-sim/run.sh                    このリポジトリの今の版を撮る
#   tools/ios-sim/run.sh 前=../old-checkout  ほかの版のフォルダも続けて撮る（名前=フォルダ。いくつでも）
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$HERE/out"; BUILD="$HERE/build"
DEVICE="${DEVICE:-iPad mini (A17 Pro)}" # 画面の大きさ 744×1133
# iPadOS の版。空なら Xcode に任せる。「iOS27.2」のような短い名前は使わない：同じ 27.2 に特定の iPhone 専用の版もあり、
# そちらが選ばれると iPad を作れない（Incompatible device）。xcrun simctl list runtimes の右端の名前で指定する
RUNTIME="${RUNTIME:-}"
export PORT="${PORT:-8080}"
rm -rf "$OUT" "$BUILD"; mkdir -p "$OUT" "$BUILD"
command -v xcodegen >/dev/null || HOMEBREW_NO_AUTO_UPDATE=1 brew install -q xcodegen
xcodegen -q -s "$HERE/project.yml" -p "$BUILD" -r "$HERE"

DIRS=("$ROOT"); NAMES=(今)
for v in "$@"; do NAMES+=("${v%%=*}"); DIRS+=("$(cd "${v#*=}" && pwd)"); done
node "$HERE/site.js" "$OUT" "${DIRS[@]}" & SERVER=$!
curl -sS --retry 120 --retry-delay 1 --retry-connrefused "http://localhost:$PORT/use/0" 2>/dev/null
xcrun simctl list runtimes | grep iOS
UDID="$(xcrun simctl create ronsho-test "$DEVICE" ${RUNTIME:+"$RUNTIME"})"
trap 'kill $SERVER 2>/dev/null; xcrun simctl shutdown "$UDID" 2>/dev/null; xcrun simctl delete "$UDID"' EXIT
xcrun simctl boot "$UDID"
# 起動を待つ間に組み立てる
xcodebuild build-for-testing -quiet -project "$BUILD/RonshoSim.xcodeproj" -scheme UITests -destination "generic/platform=iOS Simulator" -derivedDataPath "$BUILD/dd" & BUILDING=$!
xcrun simctl bootstatus "$UDID" -b | tail -1
xcrun simctl list devices booted | grep -B1 Booted
wait $BUILDING
xcrun simctl openurl "$UDID" "http://localhost:$PORT/ronsho-app/"

run_test() { # $1=テストの名前 $2=写真の名前の頭 $3=1なら、ぼけていたら不合格にする
  TEST_RUNNER_SHOT_DIR="$OUT" TEST_RUNNER_SHOT_NAME="$2" TEST_RUNNER_SHOT_CHECK="${3:-0}" xcodebuild test-without-building -project "$BUILD/RonshoSim.xcodeproj" -scheme UITests \
    -only-testing "UITests/HomeAppTests/$1" -destination "id=$UDID" -derivedDataPath "$BUILD/dd" -parallel-testing-enabled NO > "$BUILD/$1_$2.log" 2>&1 || true
  grep -E "MEASURE|error:|Test Case|\*\* " "$BUILD/$1_$2.log" || true
  grep -q "TEST EXECUTE SUCCEEDED" "$BUILD/$1_$2.log"
}
run_test test1_add now
NG=0
for i in "${!NAMES[@]}"; do # 不合格にするのは今の版（0番）だけ。ほかの版は見比べるために測る
  xcrun simctl terminate "$UDID" com.apple.webapp 2>/dev/null || true
  curl -sS "http://localhost:$PORT/use/$i"
  # 「ぼけていた」はやり直さない。「測れなかった」（混んだ Mac で、初めて開いたときに白いままになるなど）だけ、2回まで測り直す
  for try in 1 2 3; do
    run_test test2_scroll "${NAMES[$i]}" $((i == 0)) && break
    if [ $try = 3 ] || grep -q "タブの1段目がぼけている" "$BUILD/test2_scroll_${NAMES[$i]}.log"; then NG=1; break; fi
    echo "MEASURE ${NAMES[$i]}：測れなかったので、測り直す（$try）"
    xcrun simctl terminate "$UDID" com.apple.webapp 2>/dev/null || true
  done
done
exit $NG
