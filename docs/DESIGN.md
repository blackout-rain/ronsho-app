# 設計（論証集アプリ）

最初にぜんぶは読まない。CLAUDE.md の目次から、触るところの節だけを読む（節を足したら、CLAUDE.md の目次にも足す）。

## 1. アーキテクチャ概要

このアプリは**ローカルファースト**のPWA（GitHub Pagesでホストする静的サイト）。

- **ローカルストレージが正**：全データ（論証・学習記録・設定など）は各端末の`localStorage`に保存される。オフラインでも全機能が動くことを最優先する設計。ネットワーク・クラウド同期・ログインが一切使えなくても、その端末に保存済みのデータは問題なく見られる・編集できる。
- **クラウド同期は「複数端末間でデータを揃えるための付加機能」**であり、ローカルの動作を妨げてはいけない。同期に失敗しても、ローカルの保存・表示は常に正常に続行できること。
- 主要ファイル：
  - `index.html` … 全ページのマークアップ（タブ切り替えのSPA）
  - `js/core.js` … 論証データの中核ロジック（entries/studyLogの読み書き・レンダリング）
  - `js/*.js` … 機能ごとに分割（問題演習・読み上げ・過去問ログ・判例・重複チェック・バックアップ等）
  - `drive-sync.js` … クラウド同期＋認証まわり全部（後述）
  - `sw.js` … Service Worker（オフラインキャッシュ）
  - `manifest.json` … PWAのホーム画面追加用設定
  - `tools/sync-test/run.js` … 同期ロジックの自動テスト（Node、Apps Scriptの実物無しで検証できるモック環境）
  - `tools/unit-test/run.js` … Word解析・条文参照・書籍などの自動テストと、localStorageキーの同期／バックアップ登録漏れの自動チェック。新しいキーを端末固有として同期対象から外す場合は、このファイルの`DEVICE_LOCAL_KEYS`に理由つきで追記する
  - `.github/workflows/test.yml` … プッシュ・PRのたびに上記2つのテストと構文チェックをGitHub Actionsで実行する
  - `tools/dev-server/serve.js` … ローカル確認用の静的サーバー（後述「ローカルでの確認」）
  - `tools/device-test/run.js` … iPad・iPhone（WebKit）とパソコン（Chromium）をまねた画面テスト（後述「ローカルでの確認」）
  - `tools/gas-backup/code.gs` … クラウド同期用Google Apps Script（GAS）の**参照用コピー**（後述、重要）

## 2. ローカルでの確認（実機に近い環境）

- `node tools/dev-server/serve.js` → `http://localhost:8080/ronsho-app/`。本番（GitHub Pages）と同じ `/ronsho-app/` の下で配信するので、Service Worker・相対パス・manifest が本番と揃う。Claude Code のブラウザペインでは `.claude/launch.json` の `ronsho-app` で開ける。
- `node tools/device-test/run.js [端末名の一部]` … Playwright で iPad（縦・横）・iPad Pro 11・iPhone 15 を **WebKit（Safariと同じエンジン）**、パソコンを Chromium で開き、起動・バージョン表示・全タブの切り替え・横のはみ出し・Service Worker・オフラインでの再表示・localStorage の保存・画面のエラーを確かめる。画面写真は `tools/device-test/out/`（git管理外）。`HEADED=1` で画面を出して動きを見られる。
  - 本物のクラウド同期（GAS）・Googleログインへの通信は止めてある（実データを触らないため）。ログイン・同期は `redirect_uri` が本番URL固定のため、ローカルでは確かめられない。
  - 必要なもの：`npm i -g playwright && npx playwright install webkit chromium`。
  - WebKit でも、iPad実機の「ホーム画面アプリ」特有の動き（読み上げと音の取り合い・画面オフ・Media Session の指示など）は再現できない。読み上げの不具合は引き続き実機の「🔧 読み上げの記録」で確かめる。

## 3. 条文（js/lawref.js）

- 論証本文の「民法90条」などに下線リンクを付け、押すとe-Gov法令API（v1、CORS開放済み）から条文を出す。1条ずつ取得したものは `ronshoLawCacheV1`（localStorage、最大300件、端末固有）に保存。
- **全条ダウンロード（v31.0〜）**：「📜 条文」タブ →「📖 全条を読む」で、`LAWREF_LAWS` のうち `noFull` の無い17法（民事再生法・破産法以外）を `api/1/lawdata/` から法律まるごと取得し、IndexedDB `ronshoLawFullDB`（`laws`＝本体、`meta`＝一覧用）に保存する。localStorageには入らない大きさ（XMLで約11MB、保存後約3MB）のためIndexedDBを使う。再ダウンロードできる端末内の控えなので**同期・バックアップの対象外**（`tools/unit-test/run.js` の `DEVICE_LOCAL_KEYS` に登録済み）。
  - 条文リンクは、その法律がダウンロード済みならネットを使わずそこから表示する（`lawrefGetArticle` → `lawfullLookup`）。
  - 本則（MainProvision）だけを読み、附則は条番号が重なるので含めない。範囲削除の条（`Num="38:84"`）は範囲として引ける。
  - XMLの解析関数は firstChild / nextSibling / nodeType / tagName / nodeValue / getAttribute だけを使う（Nodeのテストで小さなXML読み取り器を渡して検証するため）。ルビの読み（Rt）は捨て、整形用の改行は取り除く。
- 条文リンクのクリックは document の委任リスナーで拾う。本文欄・空欄などのクリック処理で `stopPropagation()` する場合は、**`.lawRef` かどうかの判定を `stopPropagation()` より前に**置くこと（後に置くと条文が開かなくなる。v31.0で論証一覧・問題演習の空欄の不具合を修正済み）。
- 「📜 開いた条文」の一覧（v34.1〜）は、端末のキャッシュではなく記録 `ronshoLawHistoryV1`（**同期・バックアップ対象**）から作る。条文の文は持たず、`{ "minpou|709": { c: { 端末ID: { n: 開いた回数, at } }, del: 一覧から消した時刻, fav: ☆, favAt } }`。条文リンク（ポップアップ・その場に展開）で条文が出たら数える（全条を読むでは数えない）。文はこの端末のキャッシュにあれば添え、無ければ「📖 表示」で取り直す。
  - 端末ID `ronshoLawHistoryDeviceV1` と、v34.0までのキャッシュを記録に移した印 `ronshoLawHistoryMigratedV1` は端末固有。
  - **この項目だけは、2台で両方変わっても確認ポップアップを出さず自動で足し合わせる**（`drive-sync.js` の `AUTO_MERGED_FIELDS`・`mergeLawHistory`。端末ごとの回数は時刻の新しい方、削除の印・☆は時刻の新しい方を採るので、どの順で合わせても同じ結果で失うものが無い）。消した条文はキーを消さず `del` を残す（消すとほかの端末から戻ってくるため）。

## 4. 読み上げ（js/speech.js）

- iPadでは、読み上げの途中で音の種類（`navigator.audioSession.type`）を変えると声が切られる（v31.5で事故）。真っ黒の画面の出し入れなどで、無音の音声・audioSession に触らないこと。
- ▶を押したら、無音の音声が流れ始めてから話し始める（v34.3〜。ほかのアプリの作業用BGMを止める切り替えの最中に話すと声が切られるため）。▶から5秒より後に声が切られた・流れていた無音の音声が止められたときは、ほかのアプリ（BGMなど）に切り替わったと見なして**読み直さずに止める**（読み直すとBGMを止め返すため。`pauseSpeechByOtherAudio`）。
- 発話の「終わった・切られた」の知らせは、発話の組の番号（`speechRunId`）が今のものか確かめてから扱う（取り消した古い発話の知らせが遅れて届くため）。
- iPadでは、読み上げの声と無音の音声（どちらもこの画面の音）が音を取り合い、片方がもう片方を止めることがある。v34.3はこれを「BGMに切り替わった」と見なして読み上げをすぐ止めていた（v34.4で修正）。**無音の音声が止められた・声が切られただけで止めず、少し待ってから、声も無音の音声も止まっているかで見分ける**（`speechSilentPauseVerdict`・`speechLateInterruptVerdict`）。
- 読み上げタブの「🔧 読み上げの記録」（`speechLogAdd`、メモリだけで保存しない）に、止まったわけが残る。実機で読み上げが止まる報告があれば、まずこの記録の写真・コピーをもらう。
- **iPadは、声・無音の音声が鳴り始めた直後に、システム（Media Session）から「一時停止」の指示を自分で送ってくる**（v34.4の記録で確認：▶の0.1〜1.2秒後）。ロック画面・イヤホンの操作は `onSpeechSystemCommand` を通し、音を鳴らし始めてから3秒以内（`SPEECH_SYSTEM_PAUSE_IGNORE_MS`。`markSpeechOwnSoundStart` で印を付ける）の一時停止・停止は聞かない。Media Session の操作を `pauseSpeech` などに直接つながないこと（v34.4までは直接つないでいて、▶のたびに止まり「再生→一時停止」を繰り返していた）。
- **`speechSynthesis.pause()/resume()` は使わない**（iPadでは再開しても黙ったまま・一時停止のまま固まる）。一時停止は声を止めて（cancel）、読んでいた文の頭（`onboundary` の位置から `speechSentenceStart`）を `speechResumePart`・`speechResumeOffset` に覚え、▶でそこから新しく話しかける（v34.5〜）。

## 5. 過去問の資料（js/exam-docs.js、v32.0〜）

- 「📝 過去問ログ」タブで、司法試験・予備試験の**令和の論文式**の問題・出題趣旨・採点実感を、年度・科目ごとに読める（予備試験は採点実感が公表されていない）。科目は過去問ログの表と同じ10科目（選択科目は労働法だけ）。
- 文のデータは `data/exam/*.json`（年度ごと）と `data/exam/index.json`（一覧・rev）。**法務省のPDFから `tools/exam-fetch/build.py` で作る**（`python3 tools/exam-fetch/build.py <PDFを置くフォルダ>`）。取得する資料のURLは `tools/exam-fetch/sources.json` に手で並べてある。新しい年度・新しく公表された資料（出題趣旨・採点実感）は、ここにURLを足して作り直す。
  - 法務省のサイトは curl の既定の名乗りを断る（403）。build.py は `exam-pdf-fetcher/1.0` と正直に名乗り、2秒ずつ間を空けて取得する。ブラウザのふりはしないこと。
  - 日本語のPDFの一部は poppler-data が無いと文が取れない（`apt-get install poppler-data`）。
  - 行の組み立ては `pdftotext -bbox-layout`（座標つき）で、同じ高さの語を左から順につなぐ（`-layout` は「 や 【 の前後で1行を別々の行にしてしまい、段落が途中で切れていた＝v32.3で修正）。段落のつなぎ直し（`to_paragraphs`）を変えたら `python3 tools/exam-fetch/test_paragraphs.py` を実行する（CIでも実行）。
  - 罫線の表（v34.6〜）：`pdfplumber`（`pip install pdfplumber`）で罫線からマスを読み、マスごとの文を `paras` に左上から行ごとに入れ、`tables: [{ at: 最初のマスの段落の番号, rows, cols, cells: [[行, 列, 行の数, 列の数], ...] }]`（cells の k 番目＝`paras[at + k]`）に形を持つ。マスの中の改行は `\n`（画面は pre-wrap）。マスも1つの段落なので、マーカー・段落の番号はそのまま使える。表ではない図（土地の位置関係・見取り図）が表として拾われるときは `build.py` の `TABLE_SKIP` に足す（1つのマスが全体を囲む契約書の枠は自動で外す）。作り直すと `表: …` と表の一覧が出るので、新しい表は画面で確かめる。
  - 出典：法務省ウェブサイト（公共データ利用規約 PDL1.0）。各資料に元のページ・PDFのURLを持たせ、画面に「法務省ウェブサイト（…）を加工して作成」と出している。この表示は消さないこと。
  - 作り直したら `node tools/unit-test/run.js` を実行する（rev と中身の一致、科目のそろい方、ページ番号の消し残りなどを確かめる）。
- アプリは開いた年度のファイルだけ取得し、IndexedDB `ronshoExamDocsDB` に控えを残す（rev が変わったら取り直す。オフラインでは古い控えでも見せる）。再取得できるので同期・バックアップの対象外。
- 「読んだ」印 `ronshoExamReadV1` は同期・バックアップ対象。解答中のタイマー `ronshoExamPracticeV1` と表示の好み `ronshoExamDocsViewV1` は端末固有。
- 表のマスの長押しは、`js/exam-docs.js` が捕捉段階の click で止める（past-exam.js の「マスを押したら記録」より先に効かせるため）。
- 条文リンクは法律名つきの参照だけに付ける（`linkifyLawRefs(html, null)`）。試験の文には「本件条例第３２条」のような架空の法令が多いため。

- 段落の頭の字下げ（v34.0〜）：ふつうの文で始まる段落だけ1字下げる（`examDocsParaIndent`・`EXAM_DOCS_NO_INDENT_RE`。番号・記号・括弧・「ア　」・話し手「甲：」で始まる段落と見出しは下げない）。CSSの `text-indent` で下げるので、文そのものに空白は入れない（マーカーの位置がずれないように）。

## 6. 過去問の資料のマーカー（js/exam-marks.js、v34.0〜）

- 問題・出題趣旨・採点実感に3色（黄・青・ピンク）のマーカー。①なぞって選ぶ→画面の下の色のボタン ②「文をタップで引く」で文（。まで）全体 ③引いたマーカーを押す→色を変える・消す。「引いたところ」の一覧（年度・科目ごと、押すとその場所へ）。
- 保存は `ronshoExamMarksV1`（同期・バックアップ対象）。`{ "試験|年|科目|資料": [{ p: 段落の番号, s, e: 段落の中の文字の位置, c: 'y'|'b'|'p', t: 引いた文 }] }`。**資料（`data/exam/*.json`）を作り直して文がずれても**、`t` を同じ段落→ほかの段落の順に探し直す（`examMarksResolve`）。見つからないものは一覧にだけ出し、消さずに残す。
- 位置は段落の元の文（`paras[pi]`）の文字の番号。画面の文字から数えるときは、判例の印（`.examCaseBadge`「百選○」「⚖️」）を数えない（`examMarksTextOffset`）。段落の文に字を足す変更（印・記号など）を入れるときは、同じように数えない印にすること。
- マーカーの色と「文をタップで引く」は表示の好み `ronshoExamDocsViewV1`（端末固有）の `mkColor`・`mkTap`。

## 7. 出題趣旨の条文・判例のつながり（js/exam-refs.js、v33.0〜）

- 出題趣旨（`shushi` だけ。採点実感・問題は数えない）に出てくる条文・判例の索引 `data/exam/refs.json` を、`node tools/exam-fetch/build-refs.js` で作る（採点実感の色分けの学習に使う `data/exam/hl-stats.json` も一緒に作る。設計の 12）。**`data/exam/*.json` を作り直したら、続けてこれも実行する**（`tools/unit-test/run.js` が作り直した索引と一致するか確かめるので、忘れるとCIが落ちる）。
  - 条文は法律名つきの参照と「同法第○条」（同じ段落で直前に出た法律）だけ。「法第○条」・条例・「旧民法」「改正前…」は数えない。
  - 判例は「裁判所の種類（最・大・高・地・家・簡）＋判決日（西暦）」で照合し、判例集の巻号頁が両方にあって食い違うときだけ別の判例とみなす（`examRefsRepCompatible`）。
- 画面：過去問の資料（出題趣旨・採点実感）の判例に下線→百選・判例タブ・ほかの年度。判例タブ「🎯 出題趣旨の判例」（既定は百選の目次か判例タブにある判例だけ）と、判例カードの「出題趣旨で指摘」。条文タブ「🎯 出題趣旨の条文」、全条を読む・条文ポップアップの「🎯 出題趣旨で指摘」。指摘のボタンを押すと、その出題趣旨の段落（`data-pi`）へ送る。
- **百選の目次はアプリ（リポジトリ）に入れない**（出版社の編集物のため）。利用者が手元の百選の目次を写真→Claudeアプリで文にして取り込んだもの（`ronshoHyakusenTocV1`、同期・バックアップ対象）だけを使う。テストの例も架空の書名・判例名にする。

## 8. クラウド同期の仕組み（drive-sync.js）

- 同期用バックエンドは、Google Apps Script（GAS）のウェブアプリ（`drive-sync.js`内の`SYNC_URL`）。GETで現在の全データ(JSON)を取得、POSTでrevision番号ベースの楽観ロックにより丸ごと上書き保存する。マージ・競合解決はすべてクライアント側（`drive-sync.js`）で行う。
- 同期ロジックの設計思想：「クラウドを唯一の正本とし、片方の端末だけが変わっていれば丸ごと採用、両方が変わっていれば確認ポップアップでユーザーに選んでもらう」方式（マージはしない）。
- 例外として、`AUTO_MERGED_FIELDS` の項目（「📜 開いた条文」`lawHistory`、v34.2〜「📄 過去問ログ」`pastExamLogs` とその削除の印 `pastExamDeleted`）は、確認ポップアップに出さず常に足し合わせる。合わせ方の関数は `(この項目の値a, 相手の値b, aのデータ全体, bのデータ全体)` を受け取る。
  - 過去問ログ（v34.2〜）：以前は「その他の項目」として片方の端末の分をまるごと採っていたため、2台の両方でログを付けると片方の分が消えていた。今は key（種別|科目|年度|回数|解答日）ごとに足し合わせ、同じkeyは `at`（付けた・メモを変えた時刻）の新しい方。消したログは `ronshoPastExamDeletedV1`（`{ key: 消した時刻 }`、同期・バックアップ対象）に印を残し、それより古いログはどの端末にあっても入れない。**過去問ログを消す処理は必ず `deletePastExamLog()`（js/past-exam.js）を通す**（直接 splice して保存すると、ほかの端末から戻ってくる）。
  - 予・復習の欄（v34.8〜）：ログの `prep`（'予習'|'復習'|'予復習'）。変えたら `at` を今にする（`setPastExamLogPrep`）。メモが「予習」「復習」「予習・復習」だけだったログは、読み込むときに `prep` へ移してメモを空にし、`at` を**1ミリ秒だけ**進める（同期で古い版と並んだとき移した方を採り、ほかの端末で消したログを生き返らせないため。今の時刻にはしない）。
- **クラウド側が意図せず空・激減した場合に、確認なしで上書きしてしまわないための安全装置**（`isSuspiciousDataLoss`）が入っている。過去に実際にこれが原因でデータ消失事故が起きたことがある（経緯は `docs/history/` を探す）。この安全装置は削除・弱体化しないこと。
- 同期成功のたびに、Googleドライブの`ronsho-app-backups`フォルダにも自動でバックアップファイルを保存する（`maybeAutoBackupToDrive`、最短15分間隔）。同期用ファイル自体のGoogleドライブ「バージョン履歴」はGoogle側の都合で間引かれ当てにできないため、この自動バックアップが実質的な世代管理になっている。
- 編集競合をマージで解決した際、内容が食い違っていた論証タイトルは `ronshoSyncConflictsV1` に記録され、他端末にも同期される（バナー→重複チェックで確認、✖で確認済み消去）。
- 自動テストは `node tools/sync-test/run.js` で実行できる（Apps Scriptの実物無しでモックを使って検証）。**同期ロジックを変更したら必ずこれを実行し、全チェック合格を確認すること。**
- それ以外のロジック（Word解析・条文参照など）を変更したら `node tools/unit-test/run.js` も実行する。Wordの文字色は `sanitizeHexColor()` で「#＋16進6桁」だけを通してから HTML に埋め込むこと（任意のHTMLを差し込まれないため）。

## 9. Googleアカウント認証（重要・経緯あり）

同期用のGAS URLは、公開リポジトリ・公開GitHub Pagesのソースから誰でも読める場所にあるため、**認証なしではURLを知っている第三者が全データを読み書きできてしまう**。これを防ぐため、Googleアカウントでのログインを必須にしている（許可した特定のメールアドレスのみアクセス可）。

### 現在の実装方式：OAuth 2.0 認可コードフロー（ページ遷移方式）

以下の方式を順番に試し、いずれも実機で失敗したため、最終的に「ページ全体をGoogleのログイン画面へ遷移させ、認可コード(`code`)をURLのクエリ文字列で受け取り、GAS側でアクセストークンに交換する」という、最も枯れた方式に落ち着いた。**今後この認証部分を変更する場合は、必ずこの経緯を踏まえること（同じ失敗を繰り返さないため）。**

1. **`google.accounts.oauth2.initTokenClient()`のポップアップ方式** → GitHub Pagesが送る`Cross-Origin-Opener-Policy`ヘッダーにより、ポップアップの`window.closed`監視がブラウザにブロックされ、ログイン自体は完了してもアプリ側が検知できず固まる。GitHub Pagesは静的ホスティングのためこのレスポンスヘッダーを変更できない。
2. **`google.accounts.id`（公式の「Googleでログイン」ボタン、FedCM/ID連携方式）** → 同じくCOOPが内部のpostMessage通信をブロックし、失敗。
3. **OAuth 2.0 Implicit Grant（`response_type=token`、ページ遷移方式）** → COOPの影響は受けなくなったが、**Google側のポリシーでこの方式自体が拒否される**（「このアプリはGoogleのOAuth 2.0ポリシーを遵守していない」）。近年Googleは素のImplicit Grantを制限する方向にあるため。
4. **OAuth 2.0 認可コードフロー（`response_type=code`、ページ遷移方式）** → ✅ 現在の実装。ポップアップ・iframeを一切使わないためCOOPの影響を受けず、Googleのポリシー制限も受けない。

#### 実装の要点（`drive-sync.js`）

- `buildAuthRedirectUrl()` / `authRedirectUri()`：Googleのログイン画面へのURLを組み立てる。**`authRedirectUri()`は固定文字列`'https://blackout-rain.github.io/ronsho-app/'`を返す**（`window.location`から動的に組み立てない）。理由：`manifest.json`の`start_url`が`./index.html`のため、ホーム画面に追加したPWAから開くと`window.location.pathname`が`/ronsho-app/index.html`になり、通常ブラウザの`/ronsho-app/`と食い違って`redirect_uri_mismatch`エラーになるため。
- `URLSearchParams`は使わない（Safari実機で`The string did not match the expected pattern.`という互換性エラーが発生したため）。クエリ文字列の組み立て・分解は手書きの文字列処理で行う。
- `consumeAuthRedirectCode()`：ページ読み込み時、URLの`?code=...`を読み取る。**読み取りより先にURLから消す**（`history.replaceState`）。解析に失敗しても認可コードがURLに残り続けて開くたびに同じ処理を繰り返さないため。
- 認可コードはクライアントからGAS側に送り、**GAS側でのみ**Googleのトークンエンドポイントに対しクライアントシークレットを使ってアクセストークンに交換する（`handleCodeExchange`、GAS側）。クライアントシークレットは絶対にリポジトリに含めない（後述）。
- ログイン待ちの間、バックグラウンドの保険的なポーリング（`maybePullIfIdle`等）が無言のログイン再試行を繰り返さないよう、`authGateActive`フラグで抑制している（これが無いと、ポップアップブロック等の問題が悪化する）。

### サーバー側（GAS）の認証

- `isAuthorized(token)`：受け取ったアクセストークンをGoogleの`tokeninfo`エンドポイントに問い合わせ、`aud`（クライアントID一致）・`email_verified`・許可メールアドレスリスト（`ALLOWED_EMAILS`）を確認する。
- `doGet`・`doPost`は、想定外の例外が起きても**必ずJSONを返す**ようtry/catchで包んである（`{ok:false, reason:'server_error', message:...}`）。理由：Apps Script側で例外が起きると、JSONの代わりにGoogleの汎用エラーページ(HTML)が返り、それにはCORS用ヘッダーが無いため、ブラウザ側で「CORSポリシーによってブロックされました」という原因の分かりにくいエラーになる。この仕組みは削除しないこと。

## 10. GAS（Google Apps Script）の反映について【最重要・見落としやすい】

`tools/gas-backup/code.gs`は**参照用のコピーにすぎず、実際にデプロイされているコードはGoogle Apps Scriptエディタ側にある**。このファイルをリポジトリに書いてpushしても、**サーバー側の挙動は一切変わらない**。

`drive-sync.js`側の変更だけで完結するタスクなら気にする必要はないが、**`tools/gas-backup/code.gs`を変更した場合は、必ずユーザーに次を案内すること**：

1. Google Apps Scriptエディタ（プロジェクト名「論証集アプリ同期」）を開く
2. `コード.gs`の中身を、更新後の`tools/gas-backup/code.gs`の内容に置き換える（全文コピペが確実）
3. 保存
4. 「デプロイ」→「デプロイを管理」→ 既存デプロイの鉛筆マーク（編集）→「バージョン」で「新しいバージョン」を選択 →「デプロイ」（**「新しいデプロイ」ではなく既存デプロイの編集**を選ぶこと。新規デプロイを作るとURLが変わり、アプリ側の設定変更が必要になってしまう）

### クライアントシークレットについて

- Google CloudのOAuthクライアントの「クライアント シークレット」は、**このリポジトリのどのファイルにも絶対に書かないこと**（コミットしない）。
- GAS側で、Apps Scriptエディタの ⚙️「プロジェクトの設定」→「スクリプト プロパティ」に、プロパティ名`CLIENT_SECRET`として保存されている。`handleCodeExchange()`がここから読み出す。
- `AUTH_CLIENT_ID`（OAuthクライアントID）は非公開情報ではないため、`drive-sync.js`・`tools/gas-backup/code.gs`の両方にハードコードしてよい。両者は必ず同じ値にすること。

### Google Cloud Console側の設定

OAuthクライアント（`1008108195377-3i95ujevlk1keuf02tcitnuikniie9al.apps.googleusercontent.com`）に、以下を登録する（2026-10-24にリポジトリをblackout0802からblackout-rainへ移管し、公開URLが`https://blackout-rain.github.io/ronsho-app/`に変わった。旧URL`https://blackout0802.github.io/ronsho-app/`は404になる）：
- 承認済みのJavaScript生成元：`https://blackout-rain.github.io`
- 承認済みのリダイレクトURI：`https://blackout-rain.github.io/ronsho-app/`

アプリのURL自体を変更しない限り、これらの再設定は不要。

### 許可アカウント

ログイン許可アカウントはリポジトリに書かず、GASのスクリプト プロパティ `ALLOWED_EMAILS`（カンマ区切り）で管理する。許可アカウントを増減する場合はGAS側のプロパティ値を編集すればよく、コード変更・再デプロイは不要。なお2026-09-15より前の版では `tools/gas-backup/code.gs` に2件のメアド直書きがあったが、秘匿化のため削除済み。

### GAS側の権限承認（新しい外部通信を追加した場合の注意）

GASのコードに、今まで使っていなかった種類のAPI（例：新しい外部ドメインへの`UrlFetchApp.fetch`）を追加すると、コードを反映してデプロイし直すだけでは動かない。**スクリプトの所有者が一度手動で権限を承認する必要がある**（自動では行われない）。

承認済みかどうか不明な変更をした場合は、ユーザーに次を案内する：
1. Apps Scriptエディタで、その新しいAPIを実際に呼び出す簡単なテスト関数を一時的に追加する（例: `function testAuth(){ UrlFetchApp.fetch('https://www.google.com'); }`）
2. 関数選択ドロップダウンでその関数を選び、▷実行
3. 「承認が必要です」ダイアログが出たら、権限を確認→アカウント選択→（未確認アプリの警告が出たら）詳細→安全でないページに移動→許可
4. テスト関数は不要になったら削除してよい

（このダイアログはブラウザのポップアップブロックの影響を受けることがある。出ない場合はアドレスバーのブロック通知アイコンを確認する。）

## 11. デバッグ時の勘所

- 実機（特にモバイル）での不具合報告は、可能な限り**ブラウザの開発者ツールのConsole/Networkタブの実際の内容**（エラーメッセージ全文、レスポンスのJSON、ステータスコード）を確認してから対応すること。憶測での複数回の修正は手戻りが大きい。
- GASの実行ログ（Apps Scriptエディタ左メニューの「実行数」）で、直近の`doGet`/`doPost`の成否・エラー内容を確認できる。ただし「失敗しました」ではなく「完了」と出ていても、**中身のJSONが`{ok:false, ...}`という「アプリケーションレベルの失敗」であることがある**（例外は起きていないが処理は失敗、というケース）ため、実行ログのステータスだけで判断しないこと。
- iOSでホーム画面に追加したPWAは、通常のブラウザ（Safari/Chrome）とは**別の独立したlocalStorage領域**を持つ。データが「消えた」ように見えても、実際は別の保存領域を見ているだけのことが多い（クラウド同期・再ログインで復旧できる）。
- GitHub PagesおよびService Workerのキャッシュは、デプロイ直後は反映まで数分かかることがある。「デプロイしたのに直らない」という報告を受けたら、まずバージョン番号（`index.html`のh1表示）が最新になっているか確認する。

## 12. 採点実感の色分けの手直しと学習（js/exam-hl.js、v34.7〜）

- 採点実感の文の色（良い例・注意点）は、**手で直した文 ＞ 学んだ言い回し ＞ 自動（`EXAM_DOCS_BAD_RE` など）** の順で決める（`examDocsSentenceKind`）。描く・「注意点だけ」の絞り込み・数は、どれもこれを通す。自動で決めた色は今までどおり `class="examHlBad"` だけ。手で直した文は `examHlFix`（実線の下線）、学んだ言い回しで決めた文は `examHlLearn`（破線の下線）を足す。
- 操作：色分けの帯の「✏️ 色分けを直す」→文を押す→画面の下の帯で 良い例・注意点・色なし・自動に戻す。直している最中だけ、色の無い文も含めて文ごとに `<span class="examHlS" data-si="段落の中の文の番号">` を付けて押せるようにする（`examHlHandleBodyClick`。マーカーの「文をタップで引く」より先に見る）。描き直すと選んだ文の帯は閉じる。
- 保存は `ronshoExamHlFixV1`（**同期・バックアップ対象**）。`{ d: { "試験|年|科目": { "<文>": { c: 'good'|'bad'|'none', at } } }, ign: { "<言い回し>": 時刻 } }`。文は位置でなく**文そのもの（前後の空白を除く）**で覚えるので、資料を作り直しても文が同じなら効く。同期は「その他の項目」と同じく、2台の両方で変わると確認ポップアップでどちらかを選ぶ（足し合わせはしない）。
- 学び方（`examHlLearn`・`examHlPredict`）：直した文の3〜6字のつながり（数字は0・英字はＡにそろえる）のうち、同じ色に直した文の2つ以上にあり、ほかの色に直した文には無く、採点実感の全体で出る割合 r からみて偶然とは考えにくい（二項分布で 1e-3 以下）ものを、その色の言い回しにする。文に入っている言い回しの -log r を足して6以上、かつほかの色の2倍以上なら、その色にする。値は令和の採点実感（約5,500文）で「2〜3文直すと同じ言い回しの文に広がり、関係のない文はほとんど変わらない」ことを確かめて決めた（`tools/unit-test/run.js` の「にとどまった」の例が、この性質を見張っている）。
  - 全体の出る割合は `data/exam/hl-stats.json`（`{ v, n: 文の数, g: { 言い回し: 出てくる文の数 } }`）。採点実感の**15科目・年度以上**に出てくる言い回し（その年の論点の言葉を入れないため）で、全体の5%以下のものだけを入れる。**`node tools/exam-fetch/build-refs.js` が refs.json と一緒に作る**（資料を作り直したら必ず実行。単体テストが作り直したものと一致するか確かめる）。
  - 同じ資料の中で直した文だけから学ぶと、その年の論点の言葉を拾うことがある。学んだ言い回しは帯の「🧠 学んだ言い回し」に出し、✕で外せる（`ign`）。
- 文の一部・なぞった範囲（v34.8〜）：手直しの最中に文を押すと**読点（、，）までの区切り**（`examHlTapRange`・`examHlClauseRange`。帯の「、まで／文全体」で切り替え、好みは `ronshoExamDocsViewV1` の `hlUnit`）を、なぞると選んだところ（文の一部・いくつかの文。`exam-marks.js` の selectionchange から `examHlTakeSelection` が先に受け、マーカーの帯は出さない）を直す。選んだところはブラウザの選択にして見せる。保存は文の記録に `parts: [{ s, e, c }]`（前後の空白を除いた文の中の位置。c は 'good'|'bad'|'none' か、文全体を直した色をそこだけ外す 'auto'）を足す（`examHlSetPart`。文のほぼ全体なら文全体の直しと同じ）。文全体の `c` が無い記録もある。描くときは `examDocsSentencePieces` で切れ目ごとに印を付け、数・絞り込みは切れ目の色のどれかで数える（一部だけ良い例の文は良い例にも数える）。一部の直しも、その部分の文を1つの例として学習に使う。古い版のアプリは `parts` を読まない（文全体の `c` だけ効く）。
- 表 `hl-stats.json` は開いたときに取り（Service Worker が先に取っておく）、取れないときは学習だけ止まる（手で直した文には効く）。30秒あけて取り直す。

