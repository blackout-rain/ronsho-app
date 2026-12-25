# このリポジトリでの作業ルール

最初に `docs/HANDOFF.md`（今の版・残っていること・間違えやすいこと）だけを読む。済んだ版の経緯は `docs/history/`（要るときだけ探す）。

設計 `docs/DESIGN.md` は最初には読まず、触るところの節だけを読む（節を足したら、この目次にも足す）:
- 1. アーキテクチャ概要（ローカルファースト・主要ファイル・テストの道具）
- 2. ローカルでの確認（`tools/dev-server`・`tools/device-test`・iPad シミュレータ `tools/ios-sim`）
- 3. 条文（`js/lawref.js`。全条ダウンロード・開いた条文）
- 4. 読み上げ（`js/speech.js`。iPad の癖）
- 5. 過去問の資料（`js/exam-docs.js`・`tools/exam-fetch`）
- 6. 過去問の資料のマーカー（`js/exam-marks.js`）
- 7. 出題趣旨の条文・判例のつながり（`js/exam-refs.js`）
- 8. クラウド同期の仕組み（`drive-sync.js`）
- 9. Googleアカウント認証（経緯あり。認証を変える前に必ず読む）
- 10. GAS の反映・クライアントシークレット・許可アカウント
- 11. デバッグ時の勘所
- 12. 採点実感の色分けの手直しと学習（`js/exam-hl.js`。v34.24 から画面では使っていない）
- 13. 「✍️ 書く」（`js/write.js`。論証の正本・空行と並び・年度の色・A4横の印刷・.docx の書き出し・履歴 `js/write-history.js`）
- 14. 引き継がれなかった学習記録（`js/orphan-log.js`。候補・見比べ・前の本文）

## 大事な決まり

- 機能追加・不具合修正のたびに版を上げる。ふつうはパッチ番号を1つ（v34.5 → v34.6）、大きな節目はメジャー番号を上げてパッチを0（迷ったらパッチ）。`index.html` の `<title>`・`<h1>` の版と括弧書き（その回の変更の説明）、`sw.js` の `CACHE_NAME` を一緒に変える。
- 新しい localStorage キーは、`drive-sync.js` の `snapshot()`・`applyRemoteData()`・`OTHER_FIELD_LABELS` と、`js/backup.js` の `restoreFromBackupPayload()` に足す。JSON の値は `read()`/`write()`、生の文字列・数値は `readRaw()`/`writeRaw()`。端末固有にするなら `tools/unit-test/run.js` の `DEVICE_LOCAL_KEYS` に理由つきで足す。
- 同期の安全装置 `isSuspiciousDataLoss` を消さない・弱めない。過去問ログを消すときは必ず `deletePastExamLog()` を通す。
- `tools/gas-backup/code.gs` は参照用のコピー。変えたら、GAS エディタへの反映（既存のデプロイを新しいバージョンに）をユーザーに案内する（設計の 10）。
- クライアントシークレット・許可メールアドレスはリポジトリに書かない。
- テスト: `node tools/sync-test/run.js`（同期を変えたら必ず）/ `node tools/unit-test/run.js` / `python3 tools/exam-fetch/test_paragraphs.py`（CI でも流れる）。
- 修正を頼まれたら、実装・コミット・push・PR・マージ（main）まで一続きで行う（ユーザー指示済み。事前の確認は不要）。
- 引き継ぎメモは「今」だけを上書きし 8,000字まで、この CLAUDE.md は 3,000字まで（`tools/unit-test/run.js` が見る）。済んだことは `docs/history/年-月.md` へ移す。
