// GAS(Google Apps Script)側ソースの参照用コピー(2026-12-10 時点・v34.19、プロジェクト「論証集アプリ同期」の コード.gs)。
// デプロイされている実体は GAS エディタ側にあり、このファイルを変更しても反映されない。
// このファイルを更新した場合は、GASエディタ側のコード.gsに手動で反映し、
// 「デプロイを管理」から既存のデプロイを「新しいバージョン」で更新すること
// （URLは変わらないため、アプリ側(drive-sync.js)の設定変更は不要）。
//
// 同期の仕様: GET は保存済み JSON({revision, updatedAt, data})をそのまま返す。
// POST（action省略、または'sync'）は revision が一致すれば丸ごと保存して revision+1、
// 一致しなければ {ok:false, reason:'conflict', latest:(現在の全データ)} を返す。
// マージや削除の判断はすべてクライアント側(drive-sync.js)で行う。
//
// POST { action: 'backup', data, fileName } は、上記の同期用ファイルとは別に、
// 専用フォルダに日付入りのバックアップファイルを1件追加保存する（revisionには無関係）。
// 古いバックアップは件数上限を超えたら自動的に削除する。
const FILE_NAME = 'ronsho-app-sync-data.json';
const BACKUP_FOLDER_NAME = 'ronsho-app-backups';
// アプリ側で同期成功のたびに自動バックアップ（最短15分間隔）も行うようになったため、
// 手動バックアップと合わせてすぐに古いものから消えてしまわないよう保持件数を増やしている
const BACKUP_KEEP_COUNT = 200;

// このウェブアプリのURLは公開リポジトリ・公開ページのソースから誰でも読める場所に
// あるため、URLさえ知っていれば誰でも全データの閲覧・書き換えができてしまう状態
// だった。クライアント側(drive-sync.js)はGoogleアカウントでのログイン（ページ全体を
// Googleのログイン画面へ移動する認可コードフロー）を必須にしている。
// クライアント側はGoogleから受け取った認可コード(code)をここに送ってくるだけで、
// それをアクセストークンに交換する処理（クライアントシークレットが必要）は
// この関数（サーバー側）でのみ行う。交換して得られたアクセストークンを
// Googleに問い合わせて実在の・有効なものか確認したうえで、許可したメール
// アドレスと一致する場合だけリクエストを受け付ける。
// AUTH_CLIENT_IDはdrive-sync.js側の値と必ず一致させること（非公開情報ではないので
// ここに書いても問題ない）。利用を許可するGoogleアカウントのメールアドレスは
// 公開リポジトリに書かず、GASエディタの「プロジェクトの設定」(⚙️)→「スクリプト プロパティ」で、
// プロパティ名 ALLOWED_EMAILS・値はカンマ区切り（例: a@example.com,b@example.com）で登録して使う。
// CLIENT_SECRETは絶対にこのファイル（公開リポジトリ）に書かないこと。
// GASエディタの「プロジェクトの設定」(⚙️)→「スクリプト プロパティ」で、
// プロパティ名 CLIENT_SECRET・値はGoogle Cloud Consoleの同じOAuthクライアントの
// ページに表示されている「クライアント シークレット」を登録して使う
const AUTH_CLIENT_ID = '1008108195377-3i95ujevlk1keuf02tcitnuikniie9al.apps.googleusercontent.com';

function getAllowedEmails() {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty('ALLOWED_EMAILS') || '';
    return raw.split(',').map(function (s) { return s.trim(); }).filter(function (s) { return !!s; });
  } catch (e) {
    return [];
  }
}

// --- ログインの持ち（v34.19〜） ---
// Googleのアクセストークンは約1時間で切れるため、それをそのまま使っていた頃は、
// 1時間ごと（アプリを開くたび）に「Googleでログイン」を押さないと同期されなかった。
// いまはログインのとき（handleCodeExchange）に、このアプリ専用の「合い言葉」
// （セッション）を作って返し、以後はそれで受け付ける。最後に使ってから
// SESSION_TTL_DAYS 日あくと切れる（使っている間は延びる）。
// スクリプト プロパティに SESSION_<合い言葉のハッシュ> として {email, lastUsed} を
// 保存する（合い言葉そのものは保存しない）。許可アカウント（ALLOWED_EMAILS）から
// 外したメールアドレスのセッションは、次に使われたときに受け付けない。
// 全端末をログアウトさせたいときは、SESSION_ で始まるプロパティを消せばよい。
const SESSION_TTL_DAYS = 90;
const SESSION_TTL_MS = SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
// 使うたびにプロパティを書き換えないよう、最後に使った時刻はこの間隔でだけ更新する
const SESSION_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
const SESSION_PREFIX = 'SESSION_';

function sessionPropKey(token) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(token), Utilities.Charset.UTF_8);
  return SESSION_PREFIX + Utilities.base64EncodeWebSafe(digest).replace(/=+$/, '');
}

function createSession(email) {
  const props = PropertiesService.getScriptProperties();
  pruneExpiredSessions(props);
  const token = 'rs1.' + Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  props.setProperty(sessionPropKey(token), JSON.stringify({ email: email, lastUsed: Date.now() }));
  return token;
}

function pruneExpiredSessions(props) {
  const all = props.getProperties();
  const now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf(SESSION_PREFIX) !== 0) return;
    let s = null;
    try { s = JSON.parse(all[k]); } catch (e) { s = null; }
    if (!s || !(now - Number(s.lastUsed) < SESSION_TTL_MS)) props.deleteProperty(k);
  });
}

// セッションの合い言葉なら true/false、そうでなければ null（Googleのアクセストークンとして調べる）
function checkSession(token) {
  if (String(token).indexOf('rs1.') !== 0) return null;
  const props = PropertiesService.getScriptProperties();
  const key = sessionPropKey(token);
  const raw = props.getProperty(key);
  if (!raw) return false;
  let s = null;
  try { s = JSON.parse(raw); } catch (e) { s = null; }
  const now = Date.now();
  if (!s || !(now - Number(s.lastUsed) < SESSION_TTL_MS) || getAllowedEmails().indexOf(s.email) === -1) {
    props.deleteProperty(key);
    return false;
  }
  if (now - Number(s.lastUsed) >= SESSION_TOUCH_INTERVAL_MS) {
    props.setProperty(key, JSON.stringify({ email: s.email, lastUsed: now }));
  }
  return true;
}

// Googleのアクセストークンを調べ、許可したアカウントならそのメールアドレスを返す（だめなら null）
function authorizedEmailOfGoogleToken(token) {
  if (!token) return null;
  try {
    const res = UrlFetchApp.fetch(
      'https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(token),
      { muteHttpExceptions: true }
    );
    if (res.getResponseCode() !== 200) return null;
    const info = JSON.parse(res.getContentText());
    // audは「このトークンがどのアプリ向けに発行されたか」。ここが一致しないと、
    // 同じGoogleアカウントの別アプリ向けトークンを誤って受け付けてしまいかねない
    if (info.aud !== AUTH_CLIENT_ID) return null;
    if (!info.email || info.email_verified !== 'true') return null;
    return getAllowedEmails().indexOf(info.email) !== -1 ? info.email : null;
  } catch (e) {
    return null;
  }
}

function isAuthorized(token) {
  if (!token) return false;
  const session = checkSession(token);
  if (session !== null) return session;
  // 古い版のアプリが持っているGoogleのアクセストークン（約1時間で切れる）もこれまでどおり受け付ける
  return authorizedEmailOfGoogleToken(token) !== null;
}

// クライアント側から受け取った認可コードを、Googleのトークンエンドポイントで
// アクセストークンに交換する。ここでしかクライアントシークレットを使わない
function handleCodeExchange(request) {
  const secret = PropertiesService.getScriptProperties().getProperty('CLIENT_SECRET');
  if (!secret) return jsonResponse({ ok: false, reason: 'server_not_configured' });
  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    payload: {
      code: request.code,
      client_id: AUTH_CLIENT_ID,
      client_secret: secret,
      redirect_uri: request.redirect_uri,
      grant_type: 'authorization_code'
    },
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) return jsonResponse({ ok: false, reason: 'exchange_failed' });
  const tokenData = JSON.parse(res.getContentText());
  const email = authorizedEmailOfGoogleToken(tokenData.access_token);
  if (!email) return jsonResponse({ ok: false, reason: 'unauthorized' });
  // Googleのアクセストークン（約1時間で切れる）の代わりに、このアプリ専用のセッションを返す。
  // session: true のとき、アプリは同期できるたびに手元の期限を延ばす
  return jsonResponse({ ok: true, token: createSession(email), expires_in: SESSION_TTL_DAYS * 24 * 60 * 60, session: true });
}

function getOrCreateFile() {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty('FILE_ID');
  if (savedId) {
    try {
      return DriveApp.getFileById(savedId);
    } catch (e) {
      // 保存されていたIDが無効な場合は下で作り直す
    }
  }
  const files = DriveApp.getFilesByName(FILE_NAME);
  if (files.hasNext()) {
    const file = files.next();
    props.setProperty('FILE_ID', file.getId());
    return file;
  }
  const initial = JSON.stringify({ revision: 0, updatedAt: new Date().toISOString(), data: {} });
  const file = DriveApp.createFile(FILE_NAME, initial, MimeType.PLAIN_TEXT);
  props.setProperty('FILE_ID', file.getId());
  return file;
}

function getOrCreateBackupFolder() {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty('BACKUP_FOLDER_ID');
  if (savedId) {
    try {
      return DriveApp.getFolderById(savedId);
    } catch (e) {
      // 保存されていたIDが無効な場合は下で作り直す
    }
  }
  const folders = DriveApp.getFoldersByName(BACKUP_FOLDER_NAME);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(BACKUP_FOLDER_NAME);
  props.setProperty('BACKUP_FOLDER_ID', folder.getId());
  return folder;
}

function handleBackupUpload(request) {
  const folder = getOrCreateBackupFolder();
  const fileName = request.fileName || ('論証集バックアップ_' + new Date().toISOString().slice(0, 10) + '.json');
  folder.createFile(fileName, JSON.stringify(request.data), MimeType.PLAIN_TEXT);
  pruneOldBackups(folder);
  return jsonResponse({ ok: true });
}

function pruneOldBackups(folder) {
  const files = [];
  const it = folder.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    files.push({ file: f, created: f.getDateCreated().getTime() });
  }
  if (files.length <= BACKUP_KEEP_COUNT) return;
  files.sort((a, b) => b.created - a.created);
  files.slice(BACKUP_KEEP_COUNT).forEach(entry => entry.file.setTrashed(true));
}

function doGet(e) {
  try {
    const token = e && e.parameter && e.parameter.token;
    if (!isAuthorized(token)) return jsonResponse({ ok: false, reason: 'unauthorized' });
    const file = getOrCreateFile();
    const text = file.getBlob().getDataAsString() || '{"revision":0,"data":{}}';
    return jsonResponse(JSON.parse(text));
  } catch (err) {
    return jsonResponse({ ok: false, reason: 'server_error', message: String(err && err.message || err) });
  }
}

function doPost(e) {
  // ここで想定外の例外が発生すると、Apps ScriptはJSONの代わりに独自の
  // エラーページ(HTML)を返してしまい、それにはCORS用のヘッダーが無いため、
  // ブラウザ側で「CORSポリシーによってブロックされました」という分かりにくい
  // エラーになる。原因を特定しやすくするため、必ずJSONで返すようにする
  try {
    return doPostInner(e);
  } catch (err) {
    return jsonResponse({ ok: false, reason: 'server_error', message: String(err && err.message || err) });
  }
}

function doPostInner(e) {
  const request = JSON.parse(e.postData.contents);
  if (request.action === 'exchange_code') {
    // この時点ではまだトークンを持っていない（これから取得する）ため、
    // 他のactionのようなisAuthorizedチェックの対象外にする
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      return handleCodeExchange(request);
    } finally {
      lock.releaseLock();
    }
  }
  if (!isAuthorized(request.token)) return jsonResponse({ ok: false, reason: 'unauthorized' });
  if (request.action === 'backup') {
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      return handleBackupUpload(request);
    } finally {
      lock.releaseLock();
    }
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const file = getOrCreateFile();
    const currentText = file.getBlob().getDataAsString() || '{"revision":0,"data":{}}';
    const current = JSON.parse(currentText);

    if (request.revision !== current.revision) {
      return jsonResponse({ ok: false, reason: 'conflict', latest: current });
    }

    const next = {
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
      data: request.data
    };
    file.setContent(JSON.stringify(next));
    return jsonResponse({ ok: true, result: next });
  } finally {
    lock.releaseLock();
  }
}

function jsonResponse(value) {
  return ContentService
    .createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}
