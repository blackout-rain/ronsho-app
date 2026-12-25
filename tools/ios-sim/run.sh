#!/bin/bash
# iPad シミュレータ（Mac 専用）で、ホーム画面アプリとしての見た目を確かめる。使い方は docs/DESIGN.md の 2。
#   tools/ios-sim/run.sh                    このリポジトリの今の版を撮る
#   tools/ios-sim/run.sh 前=../old-checkout  ほかの版のフォルダも続けて撮る（名前=フォルダ。いくつでも）
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$HERE/out"; BUILD="$HERE/build"
DEVICE="${DEVICE:-iPad mini (A17 Pro)}" # 画面の大きさ 744×1133
RUNTIME="${RUNTIME:-}"                   # 例：iOS27.2（空なら Xcode に任せる）
export PORT="${PORT:-8080}"
rm -rf "$OUT" "$BUILD"; mkdir -p "$OUT" "$BUILD"
command -v xcodegen >/dev/null || HOMEBREW_NO_AUTO_UPDATE=1 brew install -q xcodegen
xcodegen -q -s "$HERE/project.yml" -p "$BUILD" -r "$HERE"

SERVER=
serve() { # 同じ番地で配信するフォルダを入れ替える（ホーム画面のアイコンはそのまま使える）
  [ -n "$SERVER" ] && { kill "$SERVER"; wait "$SERVER" 2>/dev/null || true; }
  node "$1/tools/dev-server/serve.js" & SERVER=$!
  curl -sS --retry 30 --retry-delay 1 --retry-connrefused "http://localhost:$PORT/ronsho-app/" | grep -o '<title>[^（]*'
}
serve "$ROOT"
# 起動したばかりの Mac は、iPadOS の一覧を読み終わるまで「Incompatible device」で断ることがあるので、読ませてから作り、だめなら待って作り直す
xcrun simctl list runtimes | grep iOS
UDID=
for n in 1 2 3 4 5 6; do
  UDID="$(xcrun simctl create ronsho-test "$DEVICE" ${RUNTIME:+"$RUNTIME"})" && break
  echo "シミュレータを作り直す（$n）"; sleep 10
done
[ -n "$UDID" ] || { echo "シミュレータを作れない：$DEVICE $RUNTIME"; xcrun simctl list devicetypes | grep iPad; kill $SERVER; exit 1; }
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
NG=0; CHECK=1
for v in "今=$ROOT" "$@"; do # 不合格にするのは今の版だけ。ほかの版は見比べるために測る
  xcrun simctl terminate "$UDID" com.apple.webapp 2>/dev/null || true
  serve "${v#*=}"
  run_test test2_scroll "${v%%=*}" $CHECK || NG=1
  CHECK=0
done
exit $NG
