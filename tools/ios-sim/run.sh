#!/bin/bash
# iPad シミュレータ（Mac 専用）で、ホーム画面アプリとしての見た目を確かめる。使い方は docs/DESIGN.md の 2。
#   tools/ios-sim/run.sh                    このリポジトリの今の版を撮る
#   tools/ios-sim/run.sh 前=../old-checkout  ほかの版のフォルダも続けて撮る（名前=フォルダ。いくつでも）
set -euo pipefail
# Mac の bash は古く（3.2）、変数のすぐ後ろに全角文字があると名前の一部とみなす。必ず ${n} のように囲む（単体テストが見る）
# 途中で止まったのに、後片付けの結果で「成功」になってしまわないよう、最後まで行ったとき（DONE=1）だけ NG の値で終わる
DONE=0; NG=1; SERVER=; UDID=
finish() {
  [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null
  [ -n "$UDID" ] && { xcrun simctl shutdown "$UDID" 2>/dev/null; xcrun simctl delete "$UDID" || true; }
  [ "$DONE" = 1 ] || { echo "最後まで測れずに止まった"; exit 1; }
  exit "$NG"
}
trap finish EXIT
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
# 組み立てを終えてから起動する（同時に走らせると GitHub の Mac では重すぎて、Safari がページを開けないことがあった）
xcodebuild build-for-testing -quiet -project "$BUILD/RonshoSim.xcodeproj" -scheme UITests -destination "generic/platform=iOS Simulator" -derivedDataPath "$BUILD/dd"
xcrun simctl list runtimes | grep iOS
UDID="$(xcrun simctl create ronsho-test "$DEVICE" ${RUNTIME:+"$RUNTIME"})"
xcrun simctl boot "$UDID"
xcrun simctl bootstatus "$UDID" -b | tail -1
xcrun simctl list devices booted | grep -B1 Booted
# 起動した直後は重いので、Safari がページの続きのファイルまで取りに来るのを待ってから始める（8分まで）
for n in $(seq 1 16); do
  xcrun simctl openurl "$UDID" "http://localhost:$PORT/ronsho-app/" || true
  for k in $(seq 1 6); do sleep 5; grep -q "js/init.js" "$OUT/requests.txt" && break 2; done
  echo "MEASURE Safari の準備を待っている（${n}）"
done

run_test() { # $1=テストの名前 $2=写真の名前の頭 $3=1なら、ぼけていたら不合格にする
  TEST_RUNNER_SHOT_DIR="$OUT" TEST_RUNNER_SHOT_NAME="$2" TEST_RUNNER_SHOT_CHECK="${3:-0}" xcodebuild test-without-building -project "$BUILD/RonshoSim.xcodeproj" -scheme UITests \
    -only-testing "UITests/HomeAppTests/$1" -destination "id=$UDID" -derivedDataPath "$BUILD/dd" -parallel-testing-enabled NO > "$BUILD/$1_$2.log" 2>&1 || true
  grep -E "MEASURE|error:|Test Case|\*\* " "$BUILD/$1_$2.log" || true
  grep -q "TEST EXECUTE SUCCEEDED" "$BUILD/$1_$2.log"
}
for try in 1 2 3; do
  run_test test1_add now && break
  [ $try = 3 ] && exit 1
  echo "MEASURE ホーム画面に追加できなかったので、やり直す（${try}）"
  xcrun simctl terminate "$UDID" com.apple.mobilesafari 2>/dev/null || true
  xcrun simctl openurl "$UDID" "http://localhost:$PORT/ronsho-app/" || true
done
NG=0
for i in "${!NAMES[@]}"; do # 不合格にするのは今の版（0番）だけ。ほかの版は見比べるために測る
  xcrun simctl terminate "$UDID" com.apple.webapp 2>/dev/null || true
  curl -sS "http://localhost:$PORT/use/$i"
  # 「ぼけていた」はやり直さない。「測れなかった」（混んだ Mac で、初めて開いたときに白いままになるなど）だけ、3回まで測り直す
  for try in 1 2 3 4; do
    run_test test2_scroll "${NAMES[$i]}" $((i == 0)) && break
    if [ $try = 4 ] || grep -q "タブの1段目がぼけている" "$BUILD/test2_scroll_${NAMES[$i]}.log"; then NG=1; break; fi
    echo "MEASURE ${NAMES[$i]}：測れなかったので、測り直す（${try}）"
    xcrun simctl terminate "$UDID" com.apple.webapp 2>/dev/null || true
  done
done
DONE=1
