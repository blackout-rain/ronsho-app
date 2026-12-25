#!/bin/bash
# GitHub Actions の ipad-sim の写真を、ログから取り出す（成果物の置き場所を開けない作業環境用）
#   tools/ios-sim/fetch-shots.sh <run の番号> [入れるフォルダ（既定 tools/ios-sim/out）]
set -euo pipefail
R="repos/${REPO:-blackout-rain/ronsho-app}"; OUT="${2:-$(cd "$(dirname "$0")" && pwd)/out}"
JOB="$(gh api "$R/actions/runs/$1/jobs" --jq '.jobs[0].id')"
LOG="$(mktemp)"; trap 'rm -f "$LOG"' EXIT
gh api "$R/actions/jobs/$JOB/logs" | sed 's/^[^ ]* //' > "$LOG"
grep -aE "^(MEASURE|Test Case)|error:|\*\* TEST" "$LOG" || true
mkdir -p "$OUT"
sed -n '/^SHOTS_BEGIN/,/^SHOTS_END/p' "$LOG" | grep -v SHOTS_ | base64 -di | tar xzf - -C "$OUT"
ls "$OUT"
