#!/usr/bin/env node
// 同期ロジック(drive-sync.js)と重複チェック(js/duplicate-check.js)の自動テスト。
// アプリの実ファイルをそのまま Node の vm に読み込み、localStorage / fetch(GAS) / DOM を
// スタブに差し替えて検証する。実行: node tools/sync-test/run.js
//
// 同期の設計（v21.64〜）: 端末間のデータはマージ（統合）せず、
// 「クラウドを唯一の正本とし、片方だけが変わっていれば丸ごと採用、
// 　両方が変わっていれば確認ポップアップでユーザーに選んでもらう」方式。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const driveSyncCode = fs.readFileSync(path.join(ROOT, 'drive-sync.js'), 'utf8');
const dupCheckCode = fs.readFileSync(path.join(ROOT, 'js', 'duplicate-check.js'), 'utf8');

const deepCopy = x => JSON.parse(JSON.stringify(x));
let failures = 0;
function check(label, cond, detail) {
  console.log((cond ? '  ✅ ' : '  ❌ ') + label + (detail != null ? ' — ' + detail : ''));
  if (!cond) failures++;
}

// ---- スタブ ----
function makeStorage() {
  const m = new Map();
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: k => { m.delete(k); },
    clear: () => { m.clear(); }
  };
}

// 簡易DOM: id付き要素の innerHTML / onclick だけを再現する
function makeElements() {
  const elements = new Map();
  const getEl = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, _innerHTML: '', onclick: null,
        get innerHTML() { return this._innerHTML; },
        set innerHTML(html) {
          this._innerHTML = html;
          // innerHTMLの再代入で子要素は消える扱いにする(実DOMの挙動を簡易再現)
          for (const [k] of elements) {
            if (k !== id && k.startsWith(id + '::')) elements.delete(k);
          }
        },
        textContent: '',
        style: {},
        addEventListener: () => {},
        classList: { add: () => {}, remove: () => {} }
      });
    }
    return elements.get(id);
  };
  return { elements, getEl };
}

// GAS(コード.gs)の doGet / doPost を忠実に再現したモック
function makeMockGas(initial) {
  const gas = {
    store: initial ? deepCopy(initial) : { revision: 0, updatedAt: '2026-08-25T00:00:00.000Z', data: {} },
    failNextPost: 0,
    conflictWithoutLatestOnce: false,
    postCount: 0
  };
  gas.fetchImpl = async (url, opts) => {
    if (!opts || opts.method !== 'POST') {
      return { ok: true, json: async () => deepCopy(gas.store) };
    }
    gas.postCount++;
    if (gas.failNextPost > 0) { gas.failNextPost--; return { ok: false, json: async () => ({}) }; }
    const req = JSON.parse(opts.body);
    if (gas.conflictWithoutLatestOnce) {
      gas.conflictWithoutLatestOnce = false;
      return { ok: true, json: async () => ({ ok: false, reason: 'conflict' }) };
    }
    if (req.revision !== gas.store.revision) {
      return { ok: true, json: async () => ({ ok: false, reason: 'conflict', latest: deepCopy(gas.store) }) };
    }
    gas.store = { revision: gas.store.revision + 1, updatedAt: '2026-08-25T00:00:00.000Z', data: deepCopy(req.data) };
    return { ok: true, json: async () => ({ ok: true, result: deepCopy(gas.store) }) };
  };
  return gas;
}

// drive-sync.js を1つの「端末」として読み込む。withDom=true で確認ポップアップの検証もできる
function loadDevice(gas, opts) {
  opts = opts || {};
  const storage = makeStorage();
  // 同期用APIはGoogleアカウントでのログインを必須にしているが、このテストは
  // 同期ロジック自体の検証が目的でGoogle Identity Servicesの実物は使えないため、
  // 有効期限内のダミートークンをあらかじめ入れておき、ログイン処理自体は
  // 素通りするようにする（モックGASのfetchImplはtoken項目の中身を見ないので
  // ダミー値で問題ない）
  storage.setItem('ronshoAuthTokenV1', JSON.stringify({ token: 'test-token', expiresAt: Date.now() + 3600000 }));
  const { elements, getEl } = makeElements();
  let confirmReturn = !!opts.confirmReturnsUseCloud;
  const sandbox = {
    console,
    localStorage: storage,
    navigator: { onLine: true },
    window: { addEventListener: () => {} },
    document: {
      getElementById: opts.withDom === false ? (() => null) : getEl,
      addEventListener: () => {}, visibilityState: 'hidden'
    },
    status: { after: () => {} },
    confirm: (msg) => { sandbox.__lastConfirmMsg = msg; return confirmReturn; },
    // 実アプリのjs/core.jsのsaveEntries()を模したスタブ。applyRemoteData()内から
    // 呼ばれた際に、都度同期フックが誤って反応しないかを検証するために使う
    saveEntries: () => { if (typeof sandbox.window.ronshoSyncNotifyChange === 'function') sandbox.window.ronshoSyncNotifyChange(); },
    fetch: gas ? gas.fetchImpl : (async () => { throw new Error('fetch未設定'); }),
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {}
  };
  vm.createContext(sandbox);
  vm.runInContext(driveSyncCode, sandbox, { filename: 'drive-sync.js' });
  const api = sandbox.window.__ronshoSyncTest;
  const setLocal = (key, value) => storage.setItem(key, JSON.stringify(value));
  const getLocal = (key, dflt) => { const v = storage.getItem(key); return v == null ? dflt : JSON.parse(v); };
  return { api, storage, elements, getEl, setLocal, getLocal, sandbox, setConfirmReturnsUseCloud: v => { confirmReturn = v; } };
}

const K = {
  entries: 'ronshoEntries',
  studyLog: 'ronshoStudyLog',
  dupArchive: 'ronshoDupArchiveV1',
  revision: 'ronshoSyncRevisionV1'
};

const mkEntry = (title, body, subject) => ({ title, body, subject });

function makeCloudStore(entries, revision) {
  return {
    revision: revision || 10,
    updatedAt: '2026-08-25T00:00:00.000Z',
    data: { schemaVersion: 4, entries, studyLog: {}, manualLog: {}, pastExamLogs: [], countdowns: [], dupArchive: [], dupResolved: [], speechDict: [], dailyStats: {}, dailyGoal: null }
  };
}

console.log('=== 同期フロー(E2E)試験: マージせず「片方だけ変更なら採用／両方変更なら確認」方式 ===');

async function e2e() {
  console.log('\n■ E0: 真っさらな端末が既にデータのあるクラウドに初めて繋いだ場合、競合ポップアップを出さずそのまま採用する');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法'), mkEntry('民法B', '本文B', '民法')], 10);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    // setLocalを一切呼ばない＝この端末は本当に何も持っていない（revision=0, last=''）
    await dev.api.pullFromCloud(true);
    check('確認ポップアップは表示されない', dev.getEl('driveSyncConflictModal').innerHTML === '');
    check('クラウドの内容がそのまま反映される', dev.getLocal(K.entries, []).length === 2);
    check('revisionがクラウドに追従する', dev.api.getRevision() === 10);
  }

  console.log('\n■ E1: 通常のpush（誰とも競合していない）で revision が進み、クラウドが端末の内容で上書きされる');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法')], 10);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法'), mkEntry('民法B', '本文B', '民法')]);
    dev.api.setRevision(cloud.revision);
    await dev.api.pushToCloud();
    check('push成功でrevisionが進む', dev.api.getRevision() === cloud.revision + 1, `revision=${dev.api.getRevision()}`);
    check('クラウドが端末の内容で丸ごと上書きされる', gas.store.data.entries.length === 2);
  }

  console.log('\n■ E2: クラウド・端末ともに変更なし → 何もしない');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法')], 10);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, cloud.data.entries);
    dev.api.setRevision(cloud.revision);
    dev.api.markSynced(dev.api.snapshot());
    await dev.api.pullFromCloud(false);
    check('revisionは変わらない', dev.api.getRevision() === cloud.revision);
    check('クラウドへのpushは発生しない', gas.store.revision === cloud.revision);
  }

  console.log('\n■ E3: クラウドだけが更新されている（この端末は無変更）→ そのままクラウドを採用する');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法'), mkEntry('民法C（他端末で追加）', '本文C', '民法')], 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    // この端末は revision=10 時点の状態のまま何も変えていない
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    await dev.api.pullFromCloud(false);
    check('revisionがクラウドに追従する', dev.api.getRevision() === 11);
    check('クラウドの内容がそのまま反映される', dev.getLocal(K.entries, []).some(e => e.title === '民法C（他端末で追加）'));
  }

  console.log('\n■ E3b: クラウドだけが更新されているが、論証が大きく減っている（例: 空になっている）場合は、この端末に変更が無くても確認なしでは採用しない');
  {
    const cloud = makeCloudStore([], 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    // この端末は revision=10 時点の状態のまま何も変えていない（論証が複数ある）
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法'), mkEntry('民法B', '本文B', '民法')]);
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    await dev.api.pullFromCloud(false);
    check('この端末に変更が無くても、確認なしでは上書きしない（revisionは据え置き）', dev.api.getRevision() === 10);
    check('この端末の論証は消えずに残る', dev.getLocal(K.entries, []).length === 2);
    const modalHtml = dev.getEl('driveSyncConflictModal').innerHTML;
    check('確認ポップアップが表示される', modalHtml.includes('driveSyncConfirmMergeBtn'));
  }

  console.log('\n■ E4: 両方で変更＝本当の競合 → 自動統合せず、項目ごとに選べる確認ポップアップを出す');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法'), mkEntry('クラウド側の新規', '本文cloud', '民法')], 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    // この端末側でオフライン中に変更（同期前）
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法'), mkEntry('端末側の新規', '本文local', '民法')]);
    await dev.api.pullFromCloud(false);
    const modalHtml = dev.getEl('driveSyncConflictModal').innerHTML;
    check('確認ポップアップが表示される（項目ごとの選択ボタン・まとめて選ぶボタン・確定ボタンがある）',
      modalHtml.includes('diffChoiceBtn') && modalHtml.includes('driveSyncQuickAllLocalBtn') && modalHtml.includes('driveSyncConfirmMergeBtn'));
    check('まだ自動では上書きされない（revisionは据え置き）', dev.api.getRevision() === 10);

    console.log('\n  ▶ E4-a: 「すべてこの端末」→ 確定 を選ぶ → 端末の内容でクラウドを上書き');
    dev.getEl('driveSyncQuickAllLocalBtn').onclick();
    await dev.getEl('driveSyncConfirmMergeBtn').onclick();
    check('revisionがクラウドに確定する', dev.api.getRevision() === gas.store.revision);
    check('クラウドが端末側の内容になる', gas.store.data.entries.some(e => e.title === '端末側の新規') && !gas.store.data.entries.some(e => e.title === 'クラウド側の新規'));
  }

  console.log('\n■ E4c: 競合時の既定選択は、一括で片方を捨てるのではなく、なるべく両方の内容を残す');
  {
    const dev = loadDevice(null);
    const local = { entries: [mkEntry('端末側だけの新規', '本文local', '民法'), mkEntry('共通A', '同じ本文', '民法'), mkEntry('編集された論点', 'ローカル版', '民法')], studyLog: {} };
    const remote = { entries: [mkEntry('クラウド側だけの新規', '本文cloud', '民法'), mkEntry('共通A', '同じ本文', '民法'), mkEntry('編集された論点', 'クラウド版', '民法')], studyLog: {} };
    const diff = dev.api.computeSyncDiff(local, remote);
    // 何も選ばない（selectionsが空）＝各グループの既定値のまま確定した場合
    const merged = dev.api.buildManualMergeSnapshot(diff, local, remote, new Map(), 'local');
    check('既定では、端末にしかない論証も残る', merged.entries.some(e => e.title === '端末側だけの新規'));
    check('既定では、クラウドにしかない論証も取り込まれる', merged.entries.some(e => e.title === 'クラウド側だけの新規'));
    check('共通の論証は重複しない', merged.entries.filter(e => e.title === '共通A').length === 1);
    check('本文が競合する論証は、既定でこの端末の内容になる', merged.entries.find(e => e.title === '編集された論点').body === 'ローカル版');
  }

  console.log('\n■ E4d: 項目ごとに個別選択できる（この論証だけクラウドを採用し、他はこの端末のまま）');
  {
    const dev = loadDevice(null);
    const local = {
      entries: [mkEntry('論点1（ローカルのまま）', 'ローカル版1', '民法'), mkEntry('論点2（クラウドを採用）', 'ローカル版2', '民法')],
      studyLog: { '論点3': { memorized: false, history: ['2026-08-20'] } }
    };
    const remote = {
      entries: [mkEntry('論点1（ローカルのまま）', 'クラウド版1', '民法'), mkEntry('論点2（クラウドを採用）', 'クラウド版2', '民法')],
      studyLog: { '論点3': { memorized: true, history: ['2026-08-20', '2026-08-21', '2026-08-22'] } }
    };
    const diff = dev.api.computeSyncDiff(local, remote);
    check('本文が違う論証が2件、学習記録が違う論証が1件、それぞれ別項目として検出される',
      diff.groups.find(g => g.kind === 'edited').titles.length === 2 && diff.groups.find(g => g.kind === 'studyLog').titles.length === 1);
    // 「論点2」の本文だけクラウドを選び、「論点3」の学習記録もクラウドを選ぶ。
    // 「論点1」はあえて選択せず、既定（この端末）のままにする
    const selections = new Map([['edited|論点2（クラウドを採用）', 'cloud'], ['studyLog|論点3', 'cloud']]);
    const merged = dev.api.buildManualMergeSnapshot(diff, local, remote, selections, 'local');
    check('選ばなかった論点1は、この端末の内容のまま', merged.entries.find(e => e.title === '論点1（ローカルのまま）').body === 'ローカル版1');
    check('選んだ論点2だけ、クラウドの内容に差し替わる', merged.entries.find(e => e.title === '論点2（クラウドを採用）').body === 'クラウド版2');
    check('選んだ論点3の学習記録だけ、クラウドの内容になる', merged.studyLog['論点3'].memorized === true && merged.studyLog['論点3'].history.length === 3);
  }

  console.log('\n■ E4b: 論証・学習記録は同じでも、他の項目（カウントダウン等）が違う場合はそれを案内する（「違いなし」と誤解させない）');
  {
    const dev = loadDevice(null);
    const sameEntries = [mkEntry('民法A', '本文A', '民法')];
    const sameLog = { '民法A': { memorized: true, history: ['2026-08-20'] } };
    const local = { entries: sameEntries, studyLog: sameLog, countdowns: [{ id: 'c1', label: '予備試験', date: '2027-05-01' }], manualLog: {}, pastExamLogs: [], dupArchive: [], dupResolved: [], speechDict: [], dailyGoal: null };
    const remote = { entries: sameEntries, studyLog: sameLog, countdowns: [], manualLog: {}, pastExamLogs: [], dupArchive: [], dupResolved: [], speechDict: [], dailyGoal: null };
    const diff = dev.api.computeSyncDiff(local, remote);
    check('論証・学習記録のグループは無い', diff.groups.length === 0);
    check('カウントダウンの差は検出される', diff.otherFieldLabels.some(l => l.includes('カウントダウン')));
  }

  console.log('\n■ E5: 競合ポップアップで「すべてクラウド」→ 確定 を選ぶ → 端末側がクラウドの内容で上書きされる');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法'), mkEntry('クラウド側の新規', '本文cloud', '民法')], 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法'), mkEntry('端末側の新規', '本文local', '民法')]);
    await dev.api.pullFromCloud(false);
    dev.getEl('driveSyncQuickAllCloudBtn').onclick();
    await dev.getEl('driveSyncConfirmMergeBtn').onclick();
    check('端末側の未同期の変更は破棄され、クラウドの内容になる', dev.getLocal(K.entries, []).some(e => e.title === 'クラウド側の新規') && !dev.getLocal(K.entries, []).some(e => e.title === '端末側の新規'));
    // 「すべてクラウド」を選んでも、内部的には選んだ内容を改めて保存し直す
    // （マージ）ため、押す前と中身が同じでもrevisionは1つ進む
    check('revisionがクラウドに確定する', dev.api.getRevision() === gas.store.revision);
  }

  console.log('\n■ E6: push時のレース（送信直前に他がpush済み）でも自動統合せず確認ポップアップを出す');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法')], 10);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法'), mkEntry('端末側の新規', '本文local', '民法')]);
    dev.api.setRevision(9); // 古いrevisionのまま(直前に別の変更がpushされていた状況)
    await dev.api.pushToCloud();
    check('クラウドは上書きされない', gas.store.revision === cloud.revision, `cloud.revision=${gas.store.revision}`);
    check('確認ポップアップが表示される', dev.getEl('driveSyncConflictModal').innerHTML.includes('driveSyncConflictBox'));
  }

  console.log('\n■ E6b: 学習中（直近の学習記録の更新から間もない）は、競合してもポップアップを出さずこの端末を優先して自動マージする（pullFromCloud）');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法'), mkEntry('クラウド側の新規', '本文cloud', '民法')], 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    // この端末側でオフライン中に変更（同期前）。studyLogのupdatedAtを「たった今」にして学習中を再現する
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法'), mkEntry('端末側の新規', '本文local', '民法')]);
    dev.setLocal(K.studyLog, { '民法A': { memorized: true, history: ['2026-08-25'], updatedAt: new Date().toISOString() } });
    check('学習中と判定される', dev.api.isActivelyStudying() === true);
    await dev.api.pullFromCloud(false);
    check('確認ポップアップは表示されない', dev.getEl('driveSyncConflictModal').innerHTML === '');
    check('端末側の内容は残る', dev.getLocal(K.entries, []).some(e => e.title === '端末側の新規'));
    check('クラウド側にしかなかった論証も自動的に取り込まれる（既定のマージ結果と同じ）', dev.getLocal(K.entries, []).some(e => e.title === 'クラウド側の新規'));
    check('revisionはクラウドに確定する', dev.api.getRevision() === gas.store.revision);
  }

  console.log('\n■ E6c: 学習中でも、自動マージが立て続けに競合し続ける想定外の状況では、最終的に確認ポップアップにフォールバックする');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法')], 10);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法'), mkEntry('端末側の新規', '本文local', '民法')]);
    dev.setLocal(K.studyLog, { '民法A': { memorized: true, history: ['2026-08-25'], updatedAt: new Date().toISOString() } });
    dev.api.setRevision(9); // 古いrevisionのまま(直前に別の変更がpushされていた状況)
    // pushのたびに必ず競合させ、自動リトライの上限に達しても解決しない状況を再現する。
    // gas.fetchImplではなく、実際にsandboxが参照しているdev.sandbox.fetchを差し替える
    // 必要がある（loadDevice()の時点でgas.fetchImplの参照値がsandboxに渡し済みのため）
    const origFetch = dev.sandbox.fetch;
    dev.sandbox.fetch = async (url, opts) => {
      if (opts && opts.method === 'POST') {
        gas.postCount++;
        return { ok: true, json: async () => ({ ok: false, reason: 'conflict', latest: deepCopy(gas.store) }) };
      }
      return origFetch(url, opts);
    };
    await dev.api.pushToCloud();
    check('自動マージが上限まで試みられても解決しなければ確認ポップアップにフォールバックする', dev.getEl('driveSyncConflictModal').innerHTML.includes('driveSyncConflictBox'));
  }

  console.log('\n■ E6d: revision番号がずれているだけで中身に実質的な違いが無い場合、確認ポップアップを出さずに黙って同期する（pushToCloud）');
  {
    // クラウドは既に revision 11 だが、中身（entries・studyLog・その他の同期項目）は
    // この端末の内容と完全に同じ。この端末側のrevisionだけが古いまま
    // （何らかの理由で更新前のrevisionを持っている）状況を再現する。
    // 「その他の同期項目」の既定値まで完全に一致させるため、一度この端末の
    // snapshot()をそのままクラウド側のデータとして使う
    const sameEntries = [mkEntry('民法A', '本文A', '民法'), mkEntry('民法B', '本文B', '民法')];
    const seedDev = loadDevice(null);
    seedDev.setLocal(K.entries, sameEntries);
    const cloud = { revision: 11, updatedAt: '2026-08-25T00:00:00.000Z', data: seedDev.api.snapshot() };
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, sameEntries);
    dev.api.setRevision(10);
    await dev.api.pushToCloud();
    check('確認ポップアップは表示されない（中身は同じなので競合として扱わない）', dev.getEl('driveSyncConflictModal').innerHTML === '');
    check('revisionはクラウドの値に追従する', dev.api.getRevision() === 11);
  }

  console.log('\n■ E6e: revision番号がずれているだけで中身に実質的な違いが無い場合、確認ポップアップを出さずに黙って同期する（pullFromCloud）');
  {
    const sameEntries = [mkEntry('民法A', '本文A', '民法')];
    const seedDev = loadDevice(null);
    seedDev.setLocal(K.entries, sameEntries);
    const cloud = { revision: 11, updatedAt: '2026-08-25T00:00:00.000Z', data: seedDev.api.snapshot() };
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, sameEntries);
    dev.api.setRevision(10);
    // markSynced()に実際とは違うスナップショットを渡し、
    // 「この端末で未同期の変更がある」と判定される状態を意図的に作る
    // （中身は実際にはクラウドと同じだが、直前の同期記録とは異なる、という状況）
    dev.api.markSynced({ entries: [mkEntry('別の内容', '別の本文', '民法')], studyLog: {} });
    check('この端末には未同期の変更があると判定される', dev.api.hasUnsyncedLocalChanges() === true);
    await dev.api.pullFromCloud(false);
    check('確認ポップアップは表示されない（中身は同じなので競合として扱わない）', dev.getEl('driveSyncConflictModal').innerHTML === '');
    check('revisionはクラウドの値に追従する', dev.api.getRevision() === 11);
  }

  console.log('\n■ E7: DOM（ポップアップ用の要素）が無い環境でも confirm() にフォールバックして動作する');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法'), mkEntry('クラウド側の新規', '本文cloud', '民法')], 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas, { withDom: false, confirmReturnsUseCloud: true });
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法'), mkEntry('端末側の新規', '本文local', '民法')]);
    await dev.api.pullFromCloud(false);
    check('confirm()でクラウド優先を選ぶとクラウドの内容が反映される', dev.getLocal(K.entries, []).some(e => e.title === 'クラウド側の新規'));
  }

  console.log('\n■ E8: 配列の並び順だけが違うデータは「未同期の変更あり」と誤検知しない（並び順だけの違いで競合ポップアップが出ないようにする）');
  {
    const dev = loadDevice(null);
    dev.setLocal(K.entries, [mkEntry('A', '本文A', '民法'), mkEntry('B', '本文B', '民法')]);
    dev.api.markSynced(dev.api.snapshot());
    // 中身は同じだが、entries配列の並びだけを入れ替える（同期時の再取り込み等で起こりうる）
    dev.setLocal(K.entries, [mkEntry('B', '本文B', '民法'), mkEntry('A', '本文A', '民法')]);
    check('entries配列の並び順だけの違いは「変更あり」と判定しない', dev.api.hasUnsyncedLocalChanges() === false);
  }

  console.log('\n■ E8b: dupResolved（Setから復元される配列）の並び順だけの違いは「差がある項目」として案内しない');
  {
    const dev = loadDevice(null);
    const base = { entries: [], studyLog: {}, countdowns: [], manualLog: {}, pastExamLogs: [], dupArchive: [], speechDict: [], dailyGoal: null };
    const local = { ...base, dupResolved: ['sigA', 'sigB', 'sigC'] };
    const remote = { ...base, dupResolved: ['sigC', 'sigA', 'sigB'] };
    const diff = dev.api.computeSyncDiff(local, remote);
    check('並び順だけの違いはotherFieldLabelsに含まれない', diff.otherFieldLabels.length === 0, JSON.stringify(diff.otherFieldLabels));
  }

  console.log('\n■ E8c: 並び順ではなく実際に中身が違う場合は、引き続き正しく検知する');
  {
    const dev = loadDevice(null);
    const base = { entries: [], studyLog: {}, manualLog: {}, pastExamLogs: [], dupArchive: [], dupResolved: [], speechDict: [], dailyGoal: null };
    const local = { ...base, countdowns: [{ id: 'c1', label: 'X', date: '2027-01-01' }] };
    const remote = { ...base, countdowns: [] };
    const diff = dev.api.computeSyncDiff(local, remote);
    check('実際に中身が違う場合はotherFieldLabelsで検知される', diff.otherFieldLabels.some(l => l.includes('カウントダウン')));
  }

  console.log('\n■ E9: 表示テーマ・ペット設定・各画面の既定フィルタなど、新たに同期対象へ追加した端末設定も同期される');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法')], 10);
    const gas = makeMockGas(cloud);
    const devA = loadDevice(gas);
    devA.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    devA.api.setRevision(cloud.revision);
    // これらは生の文字列・数値のまま保存される項目なので、setLocal（JSON.stringify）
    // ではなくstorage.setItemで直接、実際のアプリと同じ形式で入れる
    devA.storage.setItem('ronshoThemeV1', 'dark');
    devA.storage.setItem('ronshoPetSpeciesV1', '2');
    devA.storage.setItem('ronshoStarFilterDefaultV1', 'weak');
    devA.storage.setItem('ronshoPastExamDefaultTypeV1', '新司法試験');
    devA.storage.setItem('ronshoQuizDefaultFiltersV1', JSON.stringify({ random: true, hideMemorized: true }));
    await devA.api.pushToCloud();

    const devB = loadDevice(gas);
    await devB.api.pullFromCloud(true);
    check('表示テーマ（生の文字列）がそのまま同期される', devB.storage.getItem('ronshoThemeV1') === 'dark');
    check('ペットの種類（生の文字列）がそのまま同期される', devB.storage.getItem('ronshoPetSpeciesV1') === '2');
    check('苦手フィルタの既定（生の文字列）がそのまま同期される', devB.storage.getItem('ronshoStarFilterDefaultV1') === 'weak');
    check('過去問ログの既定種別（日本語の生の文字列）がそのまま同期される', devB.storage.getItem('ronshoPastExamDefaultTypeV1') === '新司法試験');
    check('問題演習の既定フィルタ（JSON）が同期される', JSON.parse(devB.storage.getItem('ronshoQuizDefaultFiltersV1')).hideMemorized === true);
  }

  console.log('\n■ E10: 同期用APIがunauthorized（ログイン許可されたアカウントではない等）を返した場合、ログインエラーとして扱い、この端末のデータは書き換えない');
  {
    const gas = { fetchImpl: async () => ({ ok: true, json: async () => ({ ok: false, reason: 'unauthorized' }) }) };
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.api.setRevision(5);
    dev.api.markSynced(dev.api.snapshot());
    let caught = null;
    try {
      await dev.api.pullFromCloud(false);
    } catch (e) {
      caught = e;
    }
    check('ログインエラーとして例外が投げられる', !!(caught && caught.isAuthError));
    check('この端末のデータは変更されない', dev.getLocal(K.entries, []).length === 1);
    check('保存済みのログイントークンは破棄される', dev.getLocal('ronshoAuthTokenV1', null) === null);
  }
}

// ---- duplicate-check.js の関数試験 ----
const T_DELETE = '2026-08-23T01:30:00.000Z';
const T_REVOKE = '2026-08-25T13:00:00.000Z';
const timeOf = s => { const t = Date.parse(s || ''); return isNaN(t) ? 0 : t; };
const isActive = x => timeOf(x && x.deletedAt) > timeOf(x && x.revokedAt);

function loadDupCheck(initialArchive, initialEntries) {
  const storage = makeStorage();
  storage.setItem('ronshoDupArchiveV1', JSON.stringify(initialArchive || []));
  const { getEl } = makeElements();
  const sandbox = {
    console,
    localStorage: storage,
    document: { getElementById: getEl, addEventListener: () => {} },
    entries: initialEntries || [],
    studyLog: {},
    status: { textContent: '' },
    saveEntries: () => {},
    saveStudyLog: () => {},
    renderAll: () => {},
    confirm: () => true,
    escapeHtml: s => String(s == null ? '' : s),
    formatLocalDate: () => '2026-08-25',
    buildYearHtml: () => '',
    getYearTokensPlain: () => [],
    // 「その他」タブの再描画リスナー登録先(js/core.js)。このテストでは
    // タブUI自体を検証しないため、登録だけ受け付けて何もしないスタブでよい
    registerSettingsPageRenderer: () => {}
  };
  vm.createContext(sandbox);
  vm.runInContext(dupCheckCode, sandbox, { filename: 'duplicate-check.js' });
  return { sandbox, storage, getEl };
}

console.log('\n=== duplicate-check.js: アーカイブ・復元の試験 ===');

console.log('\n■ D1: 「これだけ削除」— 完全一致ペアでは削除記録を作らない');
{
  const a = { title: '双子', body: '本文T', subject: '民法' };
  const b = { title: '双子', body: '本文T', subject: '民法' };
  const env = loadDupCheck([], [a, b]);
  const r = env.sandbox.dupDeleteOneFromPair({ a, b, reasons: new Set(['title', 'body']), score: 1 }, b, a);
  check('sameKeyと判定され記録は作られない', r.sameKey === true && JSON.parse(env.storage.getItem('ronshoDupArchiveV1')).length === 0);
  check('対象の1件だけが削除される', env.sandbox.entries.length === 1);
  const c = { title: 'キーK', body: '', subject: '刑法' };
  const d2 = { title: 'キーK', subject: '刑法' };
  const env2 = loadDupCheck([], [c, d2]);
  const r2 = env2.sandbox.dupDeleteOneFromPair({ a: c, b: d2, reasons: new Set(['title']), score: 1 }, d2, c);
  check('body空とフィールド無しもsameKey扱い', r2.sameKey === true && JSON.parse(env2.storage.getItem('ronshoDupArchiveV1')).length === 0);
  const e1 = { title: '類似A', body: '本文1', subject: '商法' };
  const e2 = { title: '類似A(修正)', body: '本文2', subject: '商法' };
  const env3 = loadDupCheck([], [e1, e2]);
  const r3 = env3.sandbox.dupDeleteOneFromPair({ a: e1, b: e2, reasons: new Set(['fuzzy']), score: 0.9 }, e2, e1);
  const saved3 = JSON.parse(env3.storage.getItem('ronshoDupArchiveV1'));
  check('非完全一致ペアは有効な削除記録を作る', r3.sameKey === false && saved3.length === 1 && isActive(saved3[0]));
}

console.log('\n■ D2: 復元は記録を取り消しつつrestoredAtを付けて論証を戻す');
{
  const archived = [{ entry: { title: '復元対象', body: '本文R', subject: '商法' }, deletedAt: T_DELETE, reason: 'x' }];
  const { sandbox, storage } = loadDupCheck(archived, []);
  sandbox.loadDupArchive();
  sandbox.dupRestoreArchivedEntry(0);
  check('entriesにrestoredAt付きで戻る', sandbox.entries.length === 1 && !!sandbox.entries[0].restoredAt);
  const saved = JSON.parse(storage.getItem('ronshoDupArchiveV1'));
  check('記録は残るが取り消し済みになる', saved.length === 1 && !isActive(saved[0]));
  check('取り消しが削除より新しい', timeOf(saved[0].revokedAt) > timeOf(saved[0].deletedAt));
}

console.log('\n■ D3: アーカイブ一覧は有効な記録だけを表示し、ボタンの添字は元配列を指す');
{
  const archived = [
    { entry: { title: '有効1', body: 'b1', subject: '民法' }, deletedAt: T_DELETE, reason: 'x' },
    { entry: { title: '取消済', body: 'b2', subject: '民法' }, deletedAt: T_DELETE, revokedAt: T_REVOKE, reason: 'x' },
    { entry: { title: '有効2', body: 'b3', subject: '民法' }, deletedAt: T_DELETE, reason: 'x' }
  ];
  const { sandbox, getEl } = loadDupCheck(archived, []);
  sandbox.loadDupArchive();
  sandbox.dupArchiveListVisible = true;
  sandbox.renderDupArchive();
  const html = getEl('dupArchiveWrap').innerHTML;
  check('有効な2件だけが表示される', html.includes('有効1') && html.includes('有効2') && !html.includes('取消済'));
  check('復元ボタンの添字が元配列の位置(0,2)を指す', html.includes('data-archive-idx="0"') && html.includes('data-archive-idx="2"') && !html.includes('data-archive-idx="1"'));
  check('件数表示は2件', html.includes('2件のアーカイブ'));
}

// 読み上げの「画面を真っ黒にするモード」の間は、電池を使わないよう定期の取り込みを止める
async function speechDarkPauseTest() {
  console.log('\n■ S1: 読み上げで画面を真っ黒にしている間は、定期の取り込みをしない');
  const gas = makeMockGas(makeCloudStore([mkEntry('A', '本文A', '民法')], 10));
  const dev = loadDevice(gas);
  await dev.api.pullFromCloud(false);
  let gets = 0;
  dev.sandbox.fetch = async (url, opts) => { if (!opts || opts.method !== 'POST') gets++; return gas.fetchImpl(url, opts); };
  const classes = new Set(['speechDarkActive']);
  dev.sandbox.document.documentElement = { classList: { contains: c => classes.has(c) } };
  check('真っ黒の画面を見分けられる', dev.api.isSpeechDarkActive() === true);
  check('同期の前提：未同期の変更は無い', dev.api.hasUnsyncedLocalChanges() === false);
  dev.api.maybePullIfIdle();
  await new Promise(r => setImmediate(r));
  check('真っ黒の間は取り込みに行かない', gets === 0, 'GET ' + gets + '回');
  classes.delete('speechDarkActive');
  dev.api.maybePullIfIdle();
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  check('戻ったら取り込みに行く', gets === 1, 'GET ' + gets + '回');
  delete dev.sandbox.document.documentElement;
  check('documentElement が無い環境でも止まらない', dev.api.isSpeechDarkActive() === false);
}

// 条文タブ「📜 開いた条文」の記録（ronshoLawHistoryV1、v34.1〜）は、確認ポップアップを出さず自動で足し合わせる
async function lawHistoryTest() {
  const LH = 'ronshoLawHistoryV1';
  const T = 1700000000000;
  const canon = x => loadDevice(null).api.canonicalJSON(x);
  const merge = loadDevice(null).api.mergeLawHistory;
  // 論証などは端末と同じで、開いた条文の記録だけが違うクラウドのデータを作る
  const cloudLike = (entries, lawHistory, revision) => {
    const seed = loadDevice(null);
    seed.setLocal(K.entries, entries);
    const data = seed.api.snapshot();
    data.lawHistory = lawHistory;
    return { revision, updatedAt: '2026-08-25T00:00:00.000Z', data };
  };
  console.log('\n■ L1: 足し合わせのきまり（順番・回数によらず同じ結果）');
  {
    const a = { 'minpou|709': { c: { A: { n: 3, at: T + 30 }, B: { n: 1, at: T + 10 } } }, 'keiho|199': { c: { A: { n: 1, at: T } }, fav: true, favAt: T + 1 } };
    const b = { 'minpou|709': { c: { B: { n: 4, at: T + 40 } }, del: T + 20 }, 'keiho|199': { c: { A: { n: 1, at: T } }, favAt: T + 5 }, 'kenpou|9': { c: { B: { n: 1, at: T } } } };
    const ab = merge(a, b), ba = merge(b, a);
    check('どちらから合わせても同じ', canon(ab) === canon(ba));
    check('何度合わせても同じ', canon(merge(ab, b)) === canon(ab) && canon(merge(ab, ab)) === canon(ab));
    check('端末ごとの回数は、時刻の新しい方を採る', ab['minpou|709'].c.B.n === 4 && ab['minpou|709'].c.A.n === 3);
    check('削除の印は新しい方を残す', ab['minpou|709'].del === T + 20);
    check('☆は、変えた時刻の新しい方（外した方）を採る', !ab['keiho|199'].fav && ab['keiho|199'].favAt === T + 5);
    check('片方にしかない条文も残る', !!ab['kenpou|9']);
    check('おかしな値（配列・null）でも止まらない', canon(merge(null, [])) === '{}' && !!merge({ x: null }, { x: { c: [] } }).x);
  }

  console.log('\n■ L2: 2台で同期の前に条文を開いた（記録だけが違う）→ 確認ポップアップを出さず、足し合わせて送る（pullFromCloud）');
  {
    const cloud = cloudLike([mkEntry('民法A', '本文A', '民法')], { 'minpou|709': { c: { B: { n: 2, at: T + 50 } } }, 'keiho|199': { c: { B: { n: 1, at: T + 60 } } } }, 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.setLocal(LH, { 'minpou|709': { c: { B: { n: 1, at: T + 5 } } } });
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    dev.setLocal(LH, { 'minpou|709': { c: { A: { n: 1, at: T + 70 }, B: { n: 1, at: T + 5 } } } });
    await dev.api.pullFromCloud(false);
    check('確認ポップアップは出ない', dev.getEl('driveSyncConflictModal').innerHTML === '');
    const local = dev.getLocal(LH, {});
    check('この端末の記録が、2台ぶんの足し合わせになる', local['minpou|709'].c.A.n === 1 && local['minpou|709'].c.B.n === 2 && !!local['keiho|199']);
    check('クラウドのrevisionに合わせる', dev.api.getRevision() === 11);
    check('足し合わせた結果は、まだ送っていない変更として残る', dev.api.hasUnsyncedLocalChanges() === true);
    await dev.api.pushToCloud();
    check('送るとクラウドも足し合わせた結果になる', canon(gas.store.data.lawHistory) === canon(local) && gas.store.revision === 12);
    check('送った後は未同期の変更なし', dev.api.hasUnsyncedLocalChanges() === false);
  }

  console.log('\n■ L3: 送る直前にほかの端末が送っていた（記録だけが違う）→ 確認ポップアップを出さず、足し合わせて送り直す（pushToCloud）');
  {
    const cloud = cloudLike([mkEntry('民法A', '本文A', '民法')], { 'kenpou|21': { c: { B: { n: 1, at: T + 50 } } } }, 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    dev.setLocal(LH, { 'minpou|1': { c: { A: { n: 1, at: T + 70 } } } });
    await dev.api.pushToCloud();
    check('確認ポップアップは出ない', dev.getEl('driveSyncConflictModal').innerHTML === '');
    check('この端末に、ほかの端末の記録も入る', !!dev.getLocal(LH, {})['kenpou|21'] && !!dev.getLocal(LH, {})['minpou|1']);
    await dev.api.pushToCloud();
    check('送り直すと、クラウドに両方の記録が入る', !!gas.store.data.lawHistory['kenpou|21'] && !!gas.store.data.lawHistory['minpou|1']);
  }

  console.log('\n■ L4: 論証も食い違う本当の競合 → 確認ポップアップには記録を「違う項目」として出さず、どちらを選んでも記録は足し合わせる');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法'), mkEntry('クラウド側の新規', '本文cloud', '民法')], 11);
    cloud.data.lawHistory = { 'kenpou|21': { c: { B: { n: 1, at: T + 50 } } } };
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法'), mkEntry('端末側の新規', '本文local', '民法')]);
    dev.setLocal(LH, { 'minpou|1': { c: { A: { n: 1, at: T + 70 } } } });
    await dev.api.pullFromCloud(false);
    const html = dev.getEl('driveSyncConflictModal').innerHTML;
    check('確認ポップアップは出る（論証が違うため）', html.includes('driveSyncConfirmMergeBtn'));
    check('開いた条文は「違う項目」に出さない', !html.includes('開いた条文'));
    dev.getEl('driveSyncQuickAllCloudBtn').onclick();
    const otherCloud = dev.getEl('driveSyncOtherFieldsChoice');
    await dev.getEl('driveSyncConfirmMergeBtn').onclick();
    check('「すべてクラウド」を選んでも、この端末の記録は残り、クラウドにも入る',
      !!gas.store.data.lawHistory['minpou|1'] && !!gas.store.data.lawHistory['kenpou|21'] && !!dev.getLocal(LH, {})['minpou|1'], otherCloud ? '' : '');
  }

  console.log('\n■ L5: 古い版のアプリが送ったデータ（記録の項目が無い）を丸ごと採用しても、この端末の記録は消えない');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法'), mkEntry('民法B', '本文B', '民法')], 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.setLocal(LH, { 'minpou|709': { c: { A: { n: 5, at: T } } } });
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    await dev.api.pullFromCloud(false);
    check('クラウドの論証を採用する', dev.getLocal(K.entries, []).length === 2);
    check('この端末の記録は残る', dev.getLocal(LH, {})['minpou|709'].c.A.n === 5);
    check('記録をクラウドへ送り直す変更として残る', dev.api.hasUnsyncedLocalChanges() === true);
  }

  console.log('\n■ L6: ほかの端末で削除した条文は、この端末から戻らない');
  {
    const cloud = makeCloudStore([mkEntry('民法A', '本文A', '民法')], 10);
    cloud.data.lawHistory = { 'minpou|709': { c: { A: { n: 2, at: T } } } };
    const gas = makeMockGas(cloud);
    const devA = loadDevice(gas);
    await devA.api.pullFromCloud(true);
    const devB = loadDevice(gas);
    await devB.api.pullFromCloud(true);
    // A で削除して送る
    devA.setLocal(LH, { 'minpou|709': { c: { A: { n: 2, at: T } }, del: T + 100 } });
    await devA.api.pushToCloud();
    // B は同期の前に別の条文を開いていた
    devB.setLocal(LH, { 'minpou|709': { c: { A: { n: 2, at: T } } }, 'keiho|1': { c: { B: { n: 1, at: T + 200 } } } });
    await devB.api.pullFromCloud(false);
    await devB.api.pushToCloud();
    const item = gas.store.data.lawHistory['minpou|709'];
    check('削除の印が残り、削除前に開いた回数は数えない形のまま', item.del === T + 100 && item.c.A.at <= item.del);
    check('B で開いた条文はそのまま入る', !!gas.store.data.lawHistory['keiho|1']);
    check('確認ポップアップは出ない', devB.getEl('driveSyncConflictModal').innerHTML === '');
  }

  console.log('\n■ L7: この端末に変更が無く、クラウドだけ記録が増えた → そのまま採用し、送り返さない');
  {
    const cloud = cloudLike([mkEntry('民法A', '本文A', '民法')], { 'minpou|709': { c: { A: { n: 1, at: T }, B: { n: 1, at: T + 9 } } } }, 11);
    const gas = makeMockGas(cloud);
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.setLocal(LH, { 'minpou|709': { c: { A: { n: 1, at: T } } } });
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    await dev.api.pullFromCloud(false);
    check('クラウドの記録になる', dev.getLocal(LH, {})['minpou|709'].c.B.n === 1);
    check('送り返す変更は無い（クラウドのrevisionは進まない）', dev.api.hasUnsyncedLocalChanges() === false && gas.store.revision === 11, 'revision=' + gas.store.revision);
  }
}

async function pastExamLogsTest() {
  const PE = 'ronshoPastExamLogs_v1', PD = 'ronshoPastExamDeletedV1';
  const T = 1700000000000;
  const canon = x => loadDevice(null).api.canonicalJSON(x);
  const api0 = loadDevice(null).api;
  const merge = (a, b, da, db) => api0.mergePastExamLogs(a, b, da || {}, db || {});
  const log = (subject, year, date, extra) => Object.assign({ key: '司法試験|' + subject + '|' + year + '|1|' + date, examType: '司法試験', subject, year, round: 1, date, memo: '' }, extra || {});
  const subjects = list => (list || []).map(l => l.subject).sort();
  const eq = (label, actual, expected) => check(label, canon(actual) === canon(expected), JSON.stringify(actual));

  console.log('\n■ P1: 過去問ログの足し合わせのきまり（順番・回数によらず同じ結果）');
  {
    const a = [log('民法', '令和7年', '2026-11-20', { at: T + 10, memo: '古いメモ' }), log('刑法', '令和6年', '2026-11-01', { at: T })];
    const b = [log('民法', '令和7年', '2026-11-20', { at: T + 20, memo: '新しいメモ' }), log('憲法', '令和5年', '2026-10-01')];
    const ab = merge(a, b), ba = merge(b, a);
    check('どちらから合わせても同じ', canon(ab) === canon(ba));
    check('何度合わせても同じ', canon(merge(ab, b)) === canon(ab) && canon(merge(ab, ab)) === canon(ab));
    eq('片方にしかないログも残る', subjects(ab), ['刑法', '憲法', '民法']);
    eq('同じログは、時刻の新しい方のメモを採る', ab.find(l => l.subject === '民法').memo, '新しいメモ');
    eq('時刻が同じ（古いログで時刻が無い）ときは、メモの長い方', merge([log('民法', 'R7', 'd', { memo: '' })], [log('民法', 'R7', 'd', { memo: 'あり' })])[0].memo, 'あり');
    const del = { pastExamDeleted: { [log('刑法', '令和6年', '2026-11-01').key]: T + 5 } };
    eq('消した印より前のログは、どちらにあっても入れない', subjects(merge(a, b, del, {})), ['憲法', '民法']);
    eq('消した印は相手側のものでも効く', subjects(merge(a, b, {}, del)), ['憲法', '民法']);
    const readded = [log('刑法', '令和6年', '2026-11-01', { at: T + 9 })];
    eq('消した後に付け直したログは入る', subjects(merge(readded, [], del, {})), ['刑法']);
    eq('時刻の無い古いログも、消した印があれば消える', merge([log('憲法', '令和5年', '2026-10-01')], [], { pastExamDeleted: { [log('憲法', '令和5年', '2026-10-01').key]: 1 } }, {}), []);
    eq('keyの無い古いログにもkeyを付けて合わせる', merge([{ subject: '民法', year: '令和7年', round: 1, date: 'd' }], [{ examType: '予備試験', subject: '民法', year: '令和7年', round: 1, date: 'd', key: '予備試験|民法|令和7年|1|d' }]).length, 1);
    check('おかしな値（null・配列でない）でも止まらない', canon(merge(null, 'x')) === '[]' && merge([null, 3, log('民法', 'R7', 'd')], {}).length === 1);
    // v34.18：解答日を直すと、前の日付の key に消した印を付けて、新しい key のログにする
    const moved = [log('民法', '令和7年', '2026-11-21', { at: T + 30, memo: '新しいメモ' })];
    const movedDel = { pastExamDeleted: { [log('民法', '令和7年', '2026-11-20').key]: T + 30 } };
    eq('解答日を直したログは、ほかの端末に前の日付のまま残っていても1件になる', merge(moved, b, movedDel, {}).filter(l => l.subject === '民法').map(l => l.date), ['2026-11-21']);
    const md = api0.mergePastExamDeleted;
    eq('消した印は、新しい方の時刻を残す', md({ a: T, b: T + 1 }, { a: T + 3 }), { a: T + 3, b: T + 1 });
  }

  // 2台（iPad・パソコン）が同じクラウドから始める
  const twoDevices = async () => {
    const gas = makeMockGas(makeCloudStore([mkEntry('民法A', '本文A', '民法')], 10));
    const ipad = loadDevice(gas); await ipad.api.pullFromCloud(true);
    const pc = loadDevice(gas); await pc.api.pullFromCloud(true);
    return { gas, ipad, pc };
  };

  console.log('\n■ P2: 2台の両方で同期の前に過去問ログを付けた → 確認ポップアップを出さず、両方のログを残す（v34.1までは片方が消えていた）');
  {
    const { gas, ipad, pc } = await twoDevices();
    ipad.setLocal(PE, [log('民法', '令和7年', '2026-11-20', { at: T + 1 })]);
    await ipad.api.pushToCloud();
    pc.setLocal(PE, [log('刑法', '令和6年', '2026-11-21', { at: T + 2 })]);
    await pc.api.pullFromCloud(false);
    check('確認ポップアップは出ない', pc.getEl('driveSyncConflictModal').innerHTML === '');
    eq('パソコンに両方のログがある', subjects(pc.getLocal(PE, [])), ['刑法', '民法']);
    await pc.api.pushToCloud();
    eq('クラウドにも両方のログがある', subjects(gas.store.data.pastExamLogs), ['刑法', '民法']);
    await ipad.api.pullFromCloud(false);
    eq('iPadにも両方のログがある', subjects(ipad.getLocal(PE, [])), ['刑法', '民法']);
  }

  console.log('\n■ P3: 論証も両方で変わった本当の競合 → ポップアップで「その他の項目」をどちらにしても、ログは両方残る');
  for (const side of ['local', 'cloud']) {
    const { gas, ipad, pc } = await twoDevices();
    ipad.setLocal(PE, [log('民法', '令和7年', '2026-11-20', { at: T + 1 })]);
    ipad.setLocal(K.entries, [mkEntry('民法A', 'iPadの本文', '民法')]);
    await ipad.api.pushToCloud();
    pc.setLocal(PE, [log('刑法', '令和6年', '2026-11-21', { at: T + 2 })]);
    pc.setLocal(K.entries, [mkEntry('民法A', 'パソコンの本文', '民法')]);
    await pc.api.pullFromCloud(false);
    check('[' + side + '] 確認ポップアップが出る', pc.getEl('driveSyncConflictModal').innerHTML !== '');
    check('[' + side + '] 「その他の項目」に過去問ログは出さない', !/過去問ログ/.test(pc.getEl('driveSyncConflictModal').innerHTML));
    const remote = gas.store.data;
    const local = pc.api.snapshot();
    const merged = pc.api.buildManualMergeSnapshot(pc.api.computeSyncDiff(local, remote), local, remote, new Map(), side);
    eq('[' + side + '] 合わせた結果に両方のログがある', subjects(merged.pastExamLogs), ['刑法', '民法']);
  }

  console.log('\n■ P4: 学習中の自動同期（この端末を優先）でも、ほかの端末のログは消えない');
  {
    const { gas, ipad, pc } = await twoDevices();
    ipad.setLocal(PE, [log('民法', '令和7年', '2026-11-20', { at: T + 1 })]);
    await ipad.api.pushToCloud();
    pc.setLocal(PE, [log('刑法', '令和6年', '2026-11-21', { at: T + 2 })]);
    pc.setLocal(K.studyLog, { '民法A': { count: 1, updatedAt: new Date().toISOString() } });
    check('学習中と判定される', pc.api.isActivelyStudying() === true);
    pc.setLocal(K.entries, [mkEntry('民法A', 'パソコンの本文', '民法')]);
    ipad.setLocal(K.entries, [mkEntry('民法A', 'iPadの本文', '民法')]);
    await ipad.api.pushToCloud();
    await pc.api.pullFromCloud(false);
    eq('クラウドに両方のログがある', subjects(gas.store.data.pastExamLogs), ['刑法', '民法']);
    eq('パソコンにも両方のログがある', subjects(pc.getLocal(PE, [])), ['刑法', '民法']);
  }

  console.log('\n■ P5: 片方の端末で消したログは、ほかの端末から戻ってこない');
  {
    const { gas, ipad, pc } = await twoDevices();
    const x = log('民法', '令和7年', '2026-11-20', { at: T + 1 });
    ipad.setLocal(PE, [x]);
    await ipad.api.pushToCloud();
    await pc.api.pullFromCloud(false);
    eq('はじめは両方にある', subjects(pc.getLocal(PE, [])), ['民法']);
    // iPad で消す（印を残す）
    ipad.setLocal(PE, []);
    ipad.setLocal(PD, { [x.key]: T + 100 });
    await ipad.api.pushToCloud();
    // パソコンは消したことを知らずに別のログを付けていた
    pc.setLocal(PE, [x, log('刑法', '令和6年', '2026-11-21', { at: T + 200 })]);
    await pc.api.pullFromCloud(false);
    check('確認ポップアップは出ない', pc.getEl('driveSyncConflictModal').innerHTML === '');
    eq('パソコンでも消える（付けたログは残る）', subjects(pc.getLocal(PE, [])), ['刑法']);
    await pc.api.pushToCloud();
    eq('クラウドでも消えたまま', subjects(gas.store.data.pastExamLogs), ['刑法']);
    // 何も変えていない端末がクラウドを丸ごと採るときも、戻さない
    const pc2 = loadDevice(gas);
    pc2.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    pc2.setLocal(PE, [x]);
    pc2.api.setRevision(1);
    pc2.api.markSynced(pc2.api.snapshot());
    await pc2.api.pullFromCloud(false);
    eq('丸ごと採るときも、消したログは戻らない', subjects(pc2.getLocal(PE, [])), ['刑法']);
  }

  console.log('\n■ P6: 古い版のアプリが送った（消した印の無い）データでも、この端末の印とログは残る');
  {
    const { gas, pc } = await twoDevices();
    const x = log('民法', '令和7年', '2026-11-20', { at: T + 1 });
    pc.setLocal(PE, [log('刑法', '令和6年', '2026-11-21', { at: T + 2 })]);
    pc.setLocal(PD, { [x.key]: T + 100 });
    pc.api.markSynced(pc.api.snapshot());
    gas.store.data = Object.assign({}, gas.store.data, { pastExamLogs: [x, log('憲法', '令和5年', '2026-10-01')] });
    delete gas.store.data.pastExamDeleted;
    gas.store.revision += 1;
    await pc.api.pullFromCloud(false);
    eq('消した印は残る', pc.getLocal(PD, {}), { [x.key]: T + 100 });
    eq('この端末のログ＋クラウドのログ（消したものは除く）', subjects(pc.getLocal(PE, [])), ['刑法', '憲法']);
    check('足し合わせた結果は送り直す変更として残る', pc.api.hasUnsyncedLocalChanges() === true);
  }
}


// ---- ログインの持ち（v34.19〜）：GAS のセッションと、アプリ側の期限の延ばし方 ----
// GAS（tools/gas-backup/code.gs）を vm に読み込み、Apps Script のサービスをスタブにして確かめる
function loadGas(opts) {
  const crypto = require('crypto');
  const props = new Map(Object.entries(Object.assign({ ALLOWED_EMAILS: 'me@example.com', CLIENT_SECRET: 's' }, (opts && opts.props) || {})));
  const env = { clock: Date.UTC(2026, 0, 1), tokeninfoCalls: 0, googleEmail: 'me@example.com', fileText: JSON.stringify({ revision: 3, updatedAt: 'x', data: { entries: [] } }) };
  const FakeDate = class extends Date {
    constructor(...a) { super(...(a.length ? a : [env.clock])); }
    static now() { return env.clock; }
  };
  const propsApi = {
    getProperty: k => (props.has(k) ? props.get(k) : null),
    setProperty: (k, v) => { props.set(k, String(v)); },
    deleteProperty: k => { props.delete(k); },
    getProperties: () => Object.fromEntries(props)
  };
  const json = (code, obj) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(obj) });
  const sandbox = {
    Date: FakeDate, JSON, String, Number, Object,
    PropertiesService: { getScriptProperties: () => propsApi },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, v) => Array.from(crypto.createHash('sha256').update(v, 'utf8').digest()),
      base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
      getUuid: () => crypto.randomUUID()
    },
    UrlFetchApp: {
      fetch: (url) => {
        if (url.indexOf('/token') !== -1 && url.indexOf('tokeninfo') === -1) return json(200, { access_token: 'google-good', expires_in: 3599 });
        env.tokeninfoCalls++;
        if (url.indexOf('access_token=google-good') !== -1) return json(200, { aud: '1008108195377-3i95ujevlk1keuf02tcitnuikniie9al.apps.googleusercontent.com', email: env.googleEmail, email_verified: 'true' });
        return json(400, { error: 'invalid_token' });
      }
    },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: text => ({ text, setMimeType() { return this; } }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    DriveApp: {
      getFileById: () => ({ getId: () => 'f', getBlob: () => ({ getDataAsString: () => env.fileText }), setContent: t => { env.fileText = t; } })
    },
    MimeType: { PLAIN_TEXT: 'text/plain' }
  };
  props.set('FILE_ID', 'f');
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'tools', 'gas-backup', 'code.gs'), 'utf8'), sandbox, { filename: 'code.gs' });
  const out = r => JSON.parse(r.text);
  return {
    env, props,
    exchange: () => out(sandbox.doPost({ postData: { contents: JSON.stringify({ action: 'exchange_code', code: 'c', redirect_uri: 'u' }) } })),
    get: token => out(sandbox.doGet({ parameter: { token } })),
    post: (token, body) => out(sandbox.doPost({ postData: { contents: JSON.stringify(Object.assign({ token }, body)) } }))
  };
}

async function loginSessionTest() {
  const DAY = 24 * 60 * 60 * 1000;
  console.log('\n■ G1: ログインすると、GAS はこのアプリ専用のセッション（最後に使ってから90日）を返す');
  {
    const gas = loadGas();
    const r = gas.exchange();
    check('ログインに成功する', r.ok === true);
    check('Googleのアクセストークンではなくセッションを返す', typeof r.token === 'string' && r.token.indexOf('rs1.') === 0 && r.token !== 'google-good');
    check('session: true と、期限90日（秒）を返す', r.session === true && r.expires_in === 90 * 24 * 60 * 60);
    const sessionKeys = [...gas.props.keys()].filter(k => k.indexOf('SESSION_') === 0);
    check('スクリプト プロパティにセッションが1件できる', sessionKeys.length === 1);
    check('合い言葉そのものはプロパティに保存しない', ![...gas.props.keys(), ...gas.props.values()].some(v => String(v).indexOf(r.token) !== -1));
    const calls = gas.env.tokeninfoCalls;
    const g = gas.get(r.token);
    check('セッションで同期データを読める', g.revision === 3 && g.ok !== false);
    check('セッションの確認で Google に問い合わせない', gas.env.tokeninfoCalls === calls);
    const p = gas.post(r.token, { revision: 3, data: { entries: [1] } });
    check('セッションで保存できる', p.ok === true && p.result.revision === 4);
  }

  console.log('\n■ G2: 使っている間は切れない・90日使わないと切れる・許可を外すと切れる');
  {
    const gas = loadGas();
    const t = gas.exchange().token;
    gas.env.clock += 89 * DAY;
    check('89日後に使える', gas.get(t).ok !== false);
    gas.env.clock += 89 * DAY;
    check('そこからさらに89日後（最初から178日）も使える（使うたびに延びる）', gas.get(t).ok !== false);
    gas.env.clock += 91 * DAY;
    const r = gas.get(t);
    check('91日使わないと unauthorized', r.ok === false && r.reason === 'unauthorized');
    check('切れたセッションはプロパティから消える', ![...gas.props.keys()].some(k => k.indexOf('SESSION_') === 0));

    const gas2 = loadGas();
    const t2 = gas2.exchange().token;
    gas2.props.set('ALLOWED_EMAILS', 'other@example.com');
    check('許可アカウントから外すと、そのセッションは使えない', gas2.get(t2).reason === 'unauthorized');
    check('知らない合い言葉は unauthorized', gas2.get('rs1.' + 'x'.repeat(64)).reason === 'unauthorized');
    check('空の合い言葉は unauthorized', gas2.get('').reason === 'unauthorized');
  }

  console.log('\n■ G3: 許可していないアカウントにはセッションを作らない・古い版のアクセストークンも受け付ける・古いセッションを掃除する');
  {
    const gas = loadGas();
    gas.env.googleEmail = 'stranger@example.com';
    const r = gas.exchange();
    check('許可していないアカウントはログインできない', r.ok === false && r.reason === 'unauthorized');
    check('セッションは作られない', ![...gas.props.keys()].some(k => k.indexOf('SESSION_') === 0));
    gas.env.googleEmail = 'me@example.com';
    check('古い版のアプリが持つ Google のアクセストークンも受け付ける', gas.get('google-good').ok !== false);
    check('でたらめなトークンは受け付けない', gas.get('bad-token').reason === 'unauthorized');
    gas.exchange();
    gas.env.clock += 100 * DAY;
    gas.exchange();
    check('新しくログインしたとき、切れたセッションは消え、新しい1件だけ残る', [...gas.props.keys()].filter(k => k.indexOf('SESSION_') === 0).length === 1);
  }

  console.log('\n■ G4: アプリ側：セッションなら同期できるたびに期限を延ばす（Google のアクセストークンは延ばさない）');
  {
    const store = { revision: 1, updatedAt: 'x', data: {} };
    let exchangeReply = { ok: true, token: 'rs1.abc', expires_in: 90 * 24 * 3600, session: true };
    const gas = { fetchImpl: async (url, opts) => {
      if (opts && opts.method === 'POST' && JSON.parse(opts.body).action === 'exchange_code') return { ok: true, json: async () => exchangeReply };
      return { ok: true, json: async () => deepCopy(store) };
    } };
    const dev = loadDevice(gas);
    dev.storage.removeItem('ronshoAuthTokenV1');
    await dev.api.exchangeAuthCode('code');
    const saved = dev.getLocal('ronshoAuthTokenV1', null);
    check('セッションを保存する', saved && saved.token === 'rs1.abc' && saved.sliding === true);
    check('期限は約90日先', saved.expiresAt > Date.now() + 89 * DAY);
    // 期限の近づいたセッションで同期すると延びる
    dev.setLocal('ronshoAuthTokenV1', Object.assign({}, saved, { expiresAt: Date.now() + DAY }));
    await dev.api.pullFromCloud(false).catch(() => {});
    check('同期できると、期限が約90日先に延びる', dev.getLocal('ronshoAuthTokenV1', {}).expiresAt > Date.now() + 89 * DAY);

    exchangeReply = { ok: true, token: 'google-token', expires_in: 3599 };
    await dev.api.exchangeAuthCode('code');
    const g = dev.getLocal('ronshoAuthTokenV1', null);
    check('古い GAS（Google のアクセストークン）なら延ばす印を付けない', g.token === 'google-token' && !g.sliding);
    const before = g.expiresAt;
    await dev.api.pullFromCloud(false).catch(() => {});
    check('Google のアクセストークンは同期しても延ばさない', dev.getLocal('ronshoAuthTokenV1', {}).expiresAt === before);

    const devX = loadDevice({ fetchImpl: async () => ({ ok: true, json: async () => ({ ok: false, reason: 'unauthorized' }) }) });
    devX.setLocal('ronshoAuthTokenV1', { token: 'rs1.dead', expiresAt: Date.now() + DAY, sliding: true, ttlMs: 90 * DAY });
    await devX.api.pullFromCloud(false).catch(() => {});
    check('GAS に断られたセッションは捨てる（ログインの案内を出す）', devX.storage.getItem('ronshoAuthTokenV1') === null);
  }
}

// 「✍️ 書く」の論証の履歴（ronshoWriteHistoryV1、v35.4〜）は、版の id ごとに自動で足し合わせる
async function writeHistoryTest() {
  const WH = 'ronshoWriteHistoryV1';
  const T = 1700000000000;
  const canon = x => loadDevice(null).api.canonicalJSON(x);
  const merge = loadDevice(null).api.mergeWriteHistory;
  const V = (id, at, b, op) => ({ id, at, op: op || 'edit', t: '94条2項', i: 1, y: '', s: '', b, c: '総則', sec: '', subj: '民法' });
  console.log('\n■ W1: 書くの履歴の足し合わせ（順番・回数によらず同じ・両方の版が残る）');
  {
    const a = { h1: [V('base', 0, '前', 'base'), V('x', T + 10, 'Aで書いた')], h2: [V('y', T, '2つ目')] };
    const b = { h1: [V('base', 0, '前', 'base'), V('z', T + 5, 'Bで書いた'), V('x', T + 20, 'Aの版をBが同じ日に書き足した')], h3: [V('w', T, '3つ目', 'del')] };
    const ab = merge(a, b), ba = merge(b, a);
    check('どちらから合わせても同じ', canon(ab) === canon(ba));
    check('何度合わせても同じ', canon(merge(ab, b)) === canon(ab) && canon(merge(ab, ab)) === canon(ab));
    check('2台で書いた版が両方残り、時刻の順に並ぶ', ab.h1.map(v => v.id).join(',') === 'base,z,x');
    check('同じ版は、時刻の新しい方（その日の最後の内容）', ab.h1[2].b === 'Aの版をBが同じ日に書き足した');
    check('片方にしかない論証の履歴も残る', !!ab.h2 && !!ab.h3);
    const many = { h: [] };
    for (let k = 0; k < 70; k++) many.h.push(V('v' + k, T + k, '版' + k));
    const m = merge(many, {});
    check('1つの論証の版は新しい方から50個', m.h.length === 50 && m.h[0].id === 'v20' && m.h[49].id === 'v69');
    check('おかしな値（配列・null・idの無い版）でも止まらない', canon(merge(null, [])) === '{}' && !merge({ x: [null, { at: 1 }] }, { x: 'a' }).x);
  }
  console.log('\n■ W2: 2台で書いた（履歴だけが違う）→ 確認ポップアップを出さず、足し合わせて送る');
  {
    const seed = loadDevice(null);
    seed.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    const data = seed.api.snapshot();
    data.writeHistory = { h1: [V('b1', T + 50, 'Bで書いた')] };
    const gas = makeMockGas({ revision: 11, updatedAt: '2026-12-20T00:00:00.000Z', data });
    const dev = loadDevice(gas);
    dev.setLocal(K.entries, [mkEntry('民法A', '本文A', '民法')]);
    dev.api.setRevision(10);
    dev.api.markSynced(dev.api.snapshot());
    dev.setLocal(WH, { h1: [V('a1', T + 70, 'Aで書いた')] });
    await dev.api.pullFromCloud(false);
    check('確認ポップアップは出ない', dev.getEl('driveSyncConflictModal').innerHTML === '');
    check('この端末の履歴が、2台ぶんの足し合わせになる', dev.getLocal(WH, {}).h1.map(v => v.id).join(',') === 'b1,a1');
    await dev.api.pushToCloud();
    check('送るとクラウドも両方の版を持つ', gas.store.data.writeHistory.h1.length === 2);
  }
}

(async () => {
  await e2e();
  await speechDarkPauseTest();
  await lawHistoryTest();
  await writeHistoryTest();
  await pastExamLogsTest();
  await loginSessionTest();
  console.log('\n' + (failures === 0 ? '🎉 全チェック合格' : `⚠️ ${failures}件のチェックが不合格`));
  process.exit(failures === 0 ? 0 : 1);
})();
