/* ▼▼▼ 「✍️ 書く」の論証の履歴（v35.4〜） ▼▼▼
   ・論証ごとに「版」を残す。版は、その時点の論点名・★・年度・参照・本文（と分野・項目・科目）をまるごと持つ
   ・同じ日の書き換えは1つの版にまとめる（その日の最後の内容）。戻した・消した版はまとめない
   ・論証には名札（hid）を付ける。論点名を変えても名札は変わらないので、履歴が付いてくる。
     名札の無い論証は、科目・論点名・作成日から決まった名札を作る（2台で同時に初めて書いても同じ名札になる）
   ・記録の無い論証（取り込んだもの・前の版で書いたもの）を初めて変えるときは、変える前の内容を「記録を始める前」の版として残す
   ・保存は ronshoWriteHistoryV1（{ hid: [版, …] }）。同期では版の id ごとに足し合わせる（drive-sync.js の mergeWriteHistory）
   ・右の欄：選んだ論証の履歴（前の版との違い・中身・この版に戻す）と、科目で最近変えた論証の一覧 */

const WRITE_HISTORY_KEY = 'ronshoWriteHistoryV1';
const WRITE_HISTORY_MAX = 50;            // 1つの論証で残す版の数（drive-sync.js と同じ）
const WRITE_HISTORY_RECENT_MAX = 40;     // 「最近変えた論証」に出す数
const WRITE_FONT_SIZE_KEY = 'ronshoWriteFontSizeV1';
const WRITE_FONT_SIZES = [11, 12, 13, 14, 15, 16, 18, 20, 22];
const WRITE_FONT_SIZE_DEFAULT = 14;

let writeHistSelHid = '';
let writeHistOpenIds = new Set();

function writeHistLoad() {
  try {
    const o = JSON.parse(localStorage.getItem(WRITE_HISTORY_KEY) || '{}');
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
  } catch (e) {
    return {};
  }
}
function writeHistSave(all) {
  try {
    localStorage.setItem(WRITE_HISTORY_KEY, JSON.stringify(all));
  } catch (e) {
    console.error('論証の履歴の保存に失敗しました:', e);
  }
}
// 小さなハッシュ（名札を決めるためだけ。暗号の強さは要らない）
function writeHistHash(str) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 + c, 2246822519) >>> 0;
  }
  return h1.toString(36) + h2.toString(36);
}
function writeHistIdOf(ent) {
  if (!ent.hid) ent.hid = 'h' + writeHistHash((ent.subject || 'その他') + '|' + ent.title + '|' + (ent.createdAt || ''));
  return ent.hid;
}
function writeHistNewId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function writeHistSnap(ent) {
  return {
    t: ent.title || '', i: Math.max(1, Number(ent.importance) || 1), y: writeEntryYearLine(ent), s: ent.source || '',
    b: ent.bodyHtml || escapeHtml(ent.body || ''), c: ent.category || '', sec: ent.section || '', subj: ent.subject || 'その他'
  };
}
// 中身（論点名・★・年度・参照・本文）が同じか。分野・項目を移しただけでは版を作らない
function writeHistSame(a, b) {
  return a.t === b.t && Number(a.i) === Number(b.i) && a.y === b.y && a.s === b.s && a.b === b.b;
}
function writeHistDayKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}
function writeHistTimeOf(iso) {
  const t = Date.parse(iso || '');
  return isFinite(t) ? t : 0;
}
// 1つの論証の版を、古い方から並べて上限で切る
function writeHistTrim(list) {
  list.sort((x, y) => ((Number(x.at) || 0) - (Number(y.at) || 0)) || (String(x.id) < String(y.id) ? -1 : String(x.id) > String(y.id) ? 1 : 0));
  return list.length > WRITE_HISTORY_MAX ? list.slice(-WRITE_HISTORY_MAX) : list;
}

// 変える前に呼ぶ：記録が無い・記録のあとに取り込みやほかの画面で変わっていたら、今の内容を版として残す
function writeHistBefore(ent, now) {
  if (!ent) return;
  now = now || Date.now();
  const all = writeHistLoad();
  const hid = writeHistIdOf(ent);
  const list = Array.isArray(all[hid]) ? all[hid] : [];
  const last = list[list.length - 1];
  const snap = writeHistSnap(ent);
  if (last && last.op !== 'del' && writeHistSame(last, snap)) return;
  const known = Math.max(writeHistTimeOf(ent.editedAt), writeHistTimeOf(ent.importedAt), writeHistTimeOf(ent.createdAt));
  let at = known;
  if (last && at <= (Number(last.at) || 0)) at = Math.min(now - 1, (Number(last.at) || 0) + 1);
  all[hid] = writeHistTrim(list.concat([Object.assign({ id: writeHistNewId(), at: Math.max(0, at), op: last ? 'outside' : 'base' }, snap)]));
  writeHistSave(all);
}
// 変えたあとに呼ぶ。op：edit（書き換え。同じ日はまとめる）・new（作った）・restore（版に戻した）・del（消した）・back（元に戻すで戻った）
function writeHistRecord(ent, op, now) {
  if (!ent) return false;
  op = op || 'edit';
  now = now || Date.now();
  const all = writeHistLoad();
  const hid = writeHistIdOf(ent);
  const list = Array.isArray(all[hid]) ? all[hid] : [];
  const last = list[list.length - 1];
  const snap = writeHistSnap(ent);
  if (op === 'edit' && last && last.op !== 'del' && writeHistSame(last, snap)) return false;
  if (op === 'edit' && last && (last.op === 'edit' || last.op === 'new') && writeHistDayKey(Number(last.at) || 0) === writeHistDayKey(now)) {
    Object.assign(last, snap, { at: Math.max(now, (Number(last.at) || 0) + 1) });
  } else {
    // 前の版と同じミリ秒だと並びが id（乱数）で決まり、入れ替わることがあるので、必ず前の版より後にする
    list.push(Object.assign({ id: writeHistNewId(), at: Math.max(now, (last ? Number(last.at) || 0 : 0) + 1), op: op }, snap));
  }
  all[hid] = writeHistTrim(list);
  writeHistSave(all);
  return true;
}
// 中身を変える操作を包む（変える前の版を残してから変え、変えたあとを残す）
function writeHistEdit(ent, fn) {
  writeHistBefore(ent);
  fn();
  writeHistRecord(ent, 'edit');
}
// 「元に戻す」のあと：戻った論証は版を足し、消えた論証は「消した」に（作っただけで何も書いていない論証は履歴ごと消す）
function writeHistAfterUndo(beforeList, subject) {
  const now = Date.now();
  const nowList = writeSubjectEntries(subject);
  const nowHids = new Set(nowList.map(e => e.hid).filter(Boolean));
  const all = writeHistLoad();
  beforeList.forEach(e => {
    if (!e.hid || nowHids.has(e.hid)) return;
    const list = all[e.hid] || [];
    if (list.length === 1 && list[0].op === 'new') { delete all[e.hid]; writeHistSave(all); return; }
    writeHistRecord(e, 'del', now);
  });
  nowList.forEach(e => {
    if (!e.hid) return;
    const list = writeHistLoad()[e.hid] || [];
    const last = list[list.length - 1];
    if (!last) return;
    if (last.op === 'del' || !writeHistSame(last, writeHistSnap(e))) writeHistRecord(e, last.op === 'del' ? 'back' : 'edit', now);
  });
}

// ---- 違いを出す（本文は字ごと） ----
function writeHistPlain(html) {
  return writeHtmlToRuns(html || '').map(r => r.t).join('');
}
// 前と後の文の違い：[['=',字], ['-',字], ['+',字], …]。前後の同じ所を除いてから、残りを字ごとに比べる
function writeHistDiff(a, b) {
  a = String(a || ''); b = String(b || '');
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const am = a.slice(p, a.length - s), bm = b.slice(p, b.length - s);
  const out = [];
  const push = (op, t) => { if (!t) return; const l = out[out.length - 1]; if (l && l[0] === op) l[1] += t; else out.push([op, t]); };
  push('=', a.slice(0, p));
  if (am.length * bm.length > 400000) {
    push('-', am); push('+', bm);
  } else {
    const n = am.length, m = bm.length;
    const dp = [];
    for (let i = 0; i <= n; i++) dp.push(new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) { push('=', am[i]); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) { push('-', am[i]); i++; } else { push('+', bm[j]); j++; }
    }
    push('-', am.slice(i)); push('+', bm.slice(j));
  }
  push('=', a.slice(a.length - s));
  return out;
}
// 違いの所だけを前後の字を少し付けて見せる
function writeHistDiffHtml(parts, ctx) {
  ctx = ctx || 12;
  const n = parts.length;
  return parts.map((p, k) => {
    const t = p[1];
    if (p[0] !== '=') { const tag = p[0] === '-' ? 'del' : 'ins'; return '<' + tag + '>' + escapeHtml(t) + '</' + tag + '>'; }
    if (n === 1) return '';
    if (k === 0) return t.length > ctx ? '…' + escapeHtml(t.slice(-ctx)) : escapeHtml(t);
    if (k === n - 1) return t.length > ctx ? escapeHtml(t.slice(0, ctx)) + '…' : escapeHtml(t);
    return t.length > ctx * 2 + 1 ? escapeHtml(t.slice(0, ctx)) + '…' + escapeHtml(t.slice(-ctx)) : escapeHtml(t);
  }).join('');
}
// 前の版から何が変わったか（短い言葉）
function writeHistChangeWords(prev, v) {
  if (!prev) return [];
  const w = [];
  if (prev.t !== v.t) w.push('論点名');
  if (Number(prev.i) !== Number(v.i)) w.push('★');
  if (prev.y !== v.y) w.push('年度');
  if (prev.s !== v.s) w.push('参照');
  if (prev.b !== v.b) w.push(writeHistPlain(prev.b) === writeHistPlain(v.b) ? '本文の色' : '本文');
  if (!w.length && (prev.c !== v.c || prev.sec !== v.sec)) w.push('分野・項目');
  return w;
}
function writeHistFmt(ms, withYear) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return (withYear ? d.getFullYear() + '-' : '') + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// ---- 右の欄 ----
function writeHistEntryByHid(hid) {
  return hid ? entries.find(e => e.hid === hid) || null : null;
}
function writeHistSelect(ent) {
  const hid = ent ? writeHistIdOf(ent) : '';
  if (hid === writeHistSelHid) return;
  writeHistSelHid = hid;
  writeHistOpenIds = new Set();
  renderWriteHistory();
}
// 科目で最近変えた論証（履歴のあるもの・前の版で書いた・作ったもの）
function writeHistRecent(subject) {
  const all = writeHistLoad();
  const rows = new Map();
  writeSubjectEntries(subject).forEach(e => {
    const list = e.hid && Array.isArray(all[e.hid]) ? all[e.hid] : [];
    const last = list[list.length - 1];
    const at = Math.max(last && last.op !== 'base' ? Number(last.at) || 0 : 0, writeHistTimeOf(e.editedAt), writeHistTimeOf(e.createdAt));
    if (!at) return;
    const created = !!list.length && list.every(v => v.op === 'new') || (!list.length && e.createdAt && e.createdAt === e.editedAt);
    rows.set(e.hid || ('t:' + e.title), { hid: e.hid || '', title: e.title, at: at, created: created, deleted: false, ent: e });
  });
  Object.keys(all).forEach(hid => {
    if (rows.has(hid)) return;
    const list = all[hid];
    const last = Array.isArray(list) && list[list.length - 1];
    if (!last || last.subj !== subject || writeHistEntryByHid(hid)) return;
    rows.set(hid, { hid: hid, title: last.t, at: Number(last.at) || 0, created: false, deleted: true, ent: null });
  });
  return [...rows.values()].sort((a, b) => b.at - a.at).slice(0, WRITE_HISTORY_RECENT_MAX);
}
const WRITE_HIST_OP_LABEL = {
  base: '記録を始める前の内容', outside: 'ほかの画面・取り込みで変わった内容', new: '作った', edit: '書き換えた',
  restore: '前の版に戻した', del: '削除した', back: '「元に戻す」で戻した'
};
function writeHistVersionHtml(v, prev, isCurrent, deleted) {
  const words = writeHistChangeWords(prev, v);
  let what = WRITE_HIST_OP_LABEL[v.op] || '書き換えた';
  if ((v.op === 'edit' || v.op === 'restore' || v.op === 'back' || v.op === 'outside') && words.length) what += '：' + words.join('・');
  let diff = '';
  if (prev && v.op !== 'del') {
    if (prev.t !== v.t) diff += '<div class="whDiff">' + writeHistDiffHtml(writeHistDiff(prev.t, v.t), 40) + '</div>';
    if (prev.y !== v.y) diff += '<div class="whDiff">年度 ' + writeHistDiffHtml(writeHistDiff(prev.y, v.y), 40) + '</div>';
    if (prev.s !== v.s) diff += '<div class="whDiff">参照 ' + writeHistDiffHtml(writeHistDiff(prev.s, v.s), 40) + '</div>';
    const pb = writeHistPlain(prev.b), vb = writeHistPlain(v.b);
    if (pb !== vb) diff += '<div class="whDiff">' + writeHistDiffHtml(writeHistDiff(pb, vb), 12) + '</div>';
  }
  const when = v.at ? writeHistFmt(Number(v.at), true) : '日付の記録なし';
  const open = writeHistOpenIds.has(v.id);
  let body = '';
  if (open) {
    const lines = writeRunsToLines(writeHtmlToRuns(v.b || '')).filter(l => l.length).map(l => '<div class="whLine">' + l.map(writeRunHtml).join('') + '</div>').join('');
    const year = writeYearHtml(v.y);
    body = '<div class="whBody"><div class="whBodyTitle">' + writeStarsHtml(v.i) + escapeHtml(v.t) + (year ? '\u3000' + year : '')
      + (v.s ? '\u3000<span style="color:' + WRITE_SOURCE_COLOR + ';">' + escapeHtml(v.s) + '</span>' : '') + '</div>' + lines + '</div>';
  }
  const btns = '<button type="button" data-h="open" data-v="' + escapeHtml(v.id) + '">' + (open ? '中身を閉じる' : '中身を見る') + '</button>'
    + (!isCurrent && v.op !== 'del' ? '<button type="button" data-h="restore" data-v="' + escapeHtml(v.id) + '">' + (deleted ? 'この版で論証を戻す' : 'この版に戻す') + '</button>' : '');
  return '<div class="whItem' + (isCurrent ? ' whCur' : '') + (v.op === 'del' ? ' whDel' : '') + '">'
    + '<div class="whWhen">' + escapeHtml(when) + (isCurrent ? ' <span class="whTag">今の内容</span>' : '') + '</div>'
    + '<div class="whWhat">' + escapeHtml(what) + '</div>' + diff + body
    + '<div class="whBtns">' + btns + '</div></div>';
}
function writeHistSelectedHtml() {
  const hid = writeHistSelHid;
  if (!hid) return '<div class="whNote">論証を押すと、ここにその論証の履歴（いつ作った・変えたか、前の版との違い）が出ます。</div>';
  const ent = writeHistEntryByHid(hid);
  const list = (writeHistLoad()[hid] || []).slice();
  const lastV = list[list.length - 1];
  if (!ent && !lastV) return '<div class="whNote">論証を押すと、ここにその論証の履歴が出ます。</div>';
  const title = ent ? ent.title : lastV.t;
  let meta = '';
  if (ent) {
    const created = ent.createdAt ? '作成 ' + writeHistFmt(writeHistTimeOf(ent.createdAt), true)
      : ent.importedAt ? '取り込み ' + writeHistFmt(writeHistTimeOf(ent.importedAt), true) : '作成日の記録なし（前の版で取り込み）';
    const edited = ent.editedAt ? '・最後に変えた ' + writeHistFmt(writeHistTimeOf(ent.editedAt), true) : '';
    meta = created + edited;
  } else {
    meta = '🗑 削除した論証（下の版から戻せます）';
  }
  let html = '<div class="whSelHead"><div class="whSelTitle">' + escapeHtml(title) + '</div><div class="whMeta">' + escapeHtml(meta) + '</div></div>';
  // 記録のあとに、ほかの画面・端末・取り込みで変わっていれば、今の内容を先頭に（まだ版にはしていない）
  const items = [];
  if (ent && lastV && (lastV.op === 'del' || !writeHistSame(lastV, writeHistSnap(ent)))) {
    items.push(writeHistVersionHtml(Object.assign({ id: '__now', at: Math.max(writeHistTimeOf(ent.editedAt), writeHistTimeOf(ent.importedAt)), op: 'outside' }, writeHistSnap(ent)), lastV, true, false));
  }
  for (let k = list.length - 1; k >= 0; k--) {
    const isCur = !!ent && k === list.length - 1 && !items.length;
    items.push(writeHistVersionHtml(list[k], k > 0 ? list[k - 1] : null, isCur, !ent));
  }
  if (!list.length) {
    html += '<div class="whNote">まだ版の記録はありません。ここで書き換えると、変える前の内容と一緒に残ります（同じ日の書き換えは1つにまとめます）。</div>';
  }
  return html + items.join('');
}
function renderWriteHistory() {
  const pane = document.getElementById('writeHistory');
  if (!pane || !document.getElementById('writePage')) return;
  const recent = writeHistRecent(writeSubject);
  const recentHtml = recent.length
    ? recent.map(r => '<button type="button" class="whRow' + (r.hid && r.hid === writeHistSelHid ? ' whRowSel' : '') + '" data-h="pick" data-hid="' + escapeHtml(r.hid) + '" data-title="' + escapeHtml(r.title) + '">'
      + '<span class="whRowAt">' + escapeHtml(writeHistFmt(r.at, false)) + '</span>'
      + (r.deleted ? '<span class="whMark">🗑</span>' : r.created ? '<span class="whMark">＋</span>' : '')
      + '<span class="whRowTitle">' + escapeHtml(r.title) + '</span></button>').join('')
    : '<div class="whNote">この科目では、まだ書き換えた論証がありません。</div>';
  pane.innerHTML = '<div class="whSec"><div class="whHead">📜 履歴</div>' + writeHistSelectedHtml() + '</div>'
    + '<div class="whSec"><div class="whHead">🕘 ' + escapeHtml(writeSubject) + 'で最近変えた論証</div>' + recentHtml + '</div>';
}
function renderWriteHistoryIfShown() {
  if (typeof writeIsVisible === 'function' && writeIsVisible()) renderWriteHistory();
}
let writeHistRenderTimer = null;
function writeHistScheduleRender() {
  clearTimeout(writeHistRenderTimer);
  writeHistRenderTimer = setTimeout(renderWriteHistoryIfShown, 300);
}
// 版の内容に戻す（消した論証なら、その版で作り直して項目の最後に置く）
function writeHistRestore(hid, vid) {
  const list = writeHistLoad()[hid] || [];
  const v = list.find(x => x.id === vid);
  if (!v) return;
  writeFlushBodies();
  let ent = writeHistEntryByHid(hid);
  const apply = e => {
    e.importance = Math.max(1, Number(v.i) || 1);
    e.yearLine = v.y || '';
    e.year = writeYearStrFromLine(e.yearLine);
    e.source = v.s || '';
    e.bodyHtml = v.b || '';
    e.body = bodyHtmlToPlainText(e.bodyHtml);
    e.editedAt = new Date().toISOString();
  };
  writePushUndo();
  if (!ent) {
    const title = entries.some(e => e.title === v.t) ? writeUniqueTitle(v.t) : v.t;
    ent = { title: title, body: '', bodyHtml: '', year: '', yearLine: '', category: v.c || '', section: v.sec || '', subject: v.subj || writeSubject, importance: 1, hid: hid };
    apply(ent);
    ent.createdAt = ent.editedAt;
    if (writeSubject !== ent.subject) writeSubject = ent.subject;
    writeAppendTo(ent);
    writeHistRecord(ent, 'restore');
    status.textContent = '「' + title + '」を ' + writeHistFmt(Number(v.at), true) + ' の版で戻しました（' + (v.sec ? '【' + v.sec + '】' : '<' + (v.c || '') + '>') + 'の最後）。';
  } else {
    if (v.t !== ent.title && entries.some(e => e !== ent && e.title === v.t)) {
      writeUndoStack.pop();
      status.textContent = '⚠️ 「' + v.t + '」という論点名はほかの論証にあるので、この版には戻せません。';
      return;
    }
    writeHistBefore(ent);
    if (v.t !== ent.title) {
      moveStudyLogToNewTitle(ent.title, v.t);
      ent.title = v.t;
      saveStudyLog();
    }
    apply(ent);
    writeHistRecord(ent, 'restore');
    status.textContent = '「' + ent.title + '」を ' + (v.at ? writeHistFmt(Number(v.at), true) : '記録を始める前') + ' の版に戻しました（「元に戻す」で戻せます）。';
  }
  writeHistSelHid = hid;
  writeSaveAfterChange(true);
  writeFocusTitle(ent.title, false);
}
function writeHistHandleClick(e) {
  const b = e.target.closest('button[data-h]');
  if (!b) return;
  const h = b.dataset.h;
  if (h === 'open') {
    const id = b.dataset.v;
    if (writeHistOpenIds.has(id)) writeHistOpenIds.delete(id); else writeHistOpenIds.add(id);
    renderWriteHistory();
    return;
  }
  if (h === 'restore') {
    writeHistRestore(writeHistSelHid, b.dataset.v);
    return;
  }
  if (h === 'pick') {
    const ent = b.dataset.hid ? writeHistEntryByHid(b.dataset.hid) : entries.find(x => x.title === b.dataset.title);
    if (ent) {
      if (writeCatFilter !== 'all' && (ent.category || '') !== writeCatFilter) { writeCatFilter = 'all'; renderWritePage(); }
      writeHistSelect(ent);
      writeFocusTitle(ent.title, false);
    } else {
      writeHistSelHid = b.dataset.hid;
      writeHistOpenIds = new Set();
      renderWriteHistory();
    }
  }
}

// ---- 字の大きさ（端末ごと） ----
function writeFontSize() {
  const n = Number(localStorage.getItem(WRITE_FONT_SIZE_KEY));
  return WRITE_FONT_SIZES.includes(n) ? n : WRITE_FONT_SIZE_DEFAULT;
}
function writeApplyFontSize() {
  const n = writeFontSize();
  const ed = document.getElementById('writeEditor');
  if (ed && ed.style) ed.style.fontSize = n + 'px';
  const label = document.getElementById('writeFontSizeLabel');
  if (label) label.textContent = n + 'px';
  const minus = document.getElementById('writeFontMinusBtn'), plus = document.getElementById('writeFontPlusBtn');
  if (minus) minus.disabled = n <= WRITE_FONT_SIZES[0];
  if (plus) plus.disabled = n >= WRITE_FONT_SIZES[WRITE_FONT_SIZES.length - 1];
}
function writeStepFontSize(dir) {
  const i = WRITE_FONT_SIZES.indexOf(writeFontSize());
  const n = WRITE_FONT_SIZES[Math.max(0, Math.min(WRITE_FONT_SIZES.length - 1, i + dir))];
  try { localStorage.setItem(WRITE_FONT_SIZE_KEY, String(n)); } catch (e) {}
  writeApplyFontSize();
}

// ---- 本文と履歴の幅（端末ごと。v35.5〜） ----
// 履歴の欄の幅（px）を、間のつまみを左右になぞって変える。書く欄は WRITE_EDITOR_MIN_W より狭くしない（CSS の clamp も同じ）
const WRITE_HIST_W_KEY = 'ronshoWriteHistWidthV1';
const WRITE_HIST_W_DEFAULT = 320;
const WRITE_HIST_W_MIN = 200;
const WRITE_EDITOR_MIN_W = 320;
const WRITE_SPLIT_W = 16;
function writeHistWidthClamp(w, wrapW) {
  const n = Number(w);
  const max = wrapW > 0 ? Math.max(WRITE_HIST_W_MIN, Math.floor(wrapW - WRITE_EDITOR_MIN_W - WRITE_SPLIT_W)) : Infinity;
  if (!isFinite(n)) return Math.min(WRITE_HIST_W_DEFAULT, max);
  return Math.max(WRITE_HIST_W_MIN, Math.min(max, Math.round(n)));
}
function writeHistWidth() {
  const v = localStorage.getItem(WRITE_HIST_W_KEY);
  const n = Number(v);
  return v != null && v !== '' && isFinite(n) && n >= WRITE_HIST_W_MIN ? Math.round(n) : WRITE_HIST_W_DEFAULT;
}
function writeApplyHistWidth(w) {
  const pane = document.getElementById('writeHistory');
  const wrap = pane && pane.parentElement;
  if (wrap && wrap.style) wrap.style.setProperty('--write-hist-w', (w == null ? writeHistWidth() : w) + 'px');
}
function writeSetHistWidth(w, wrapW) {
  const n = writeHistWidthClamp(w, wrapW);
  try { localStorage.setItem(WRITE_HIST_W_KEY, String(n)); } catch (e) {}
  writeApplyHistWidth(n);
  return n;
}
function writeResetHistWidth() {
  try { localStorage.removeItem(WRITE_HIST_W_KEY); } catch (e) {}
  writeApplyHistWidth(WRITE_HIST_W_DEFAULT);
}
function writeSplitInitEvents() {
  const split = document.getElementById('writeSplit');
  const pane = document.getElementById('writeHistory');
  const wrap = pane && pane.parentElement;
  if (!split || !pane || !wrap || !split.addEventListener) return;
  writeApplyHistWidth();
  const wrapW = () => wrap.getBoundingClientRect().width;
  let drag = null, lastTap = 0;
  split.addEventListener('pointerdown', e => {
    if (e.button) return;
    e.preventDefault();   // 書く欄のフォーカス・選んだ所を外さない
    drag = { id: e.pointerId, x: e.clientX, w: pane.getBoundingClientRect().width, cur: null };
    try { split.setPointerCapture(e.pointerId); } catch (err) {}
    document.body.classList.add('writeResizing');
  });
  split.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    if (drag.cur == null && Math.abs(dx) < 4) return;   // 押しただけ（2回押すと元の幅）と分ける
    drag.cur = writeHistWidthClamp(drag.w - dx, wrapW());
    writeApplyHistWidth(drag.cur);
  });
  const end = e => {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    const d = drag;
    drag = null;
    document.body.classList.remove('writeResizing');
    if (d.cur != null) { writeSetHistWidth(d.cur, wrapW()); lastTap = 0; return; }
    if (e && e.type !== 'pointerup') return;
    const now = Date.now();
    if (now - lastTap < 400) { writeResetHistWidth(); lastTap = 0; } else lastTap = now;
  };
  split.addEventListener('pointerup', end);
  split.addEventListener('pointercancel', end);
  split.addEventListener('lostpointercapture', end);
  // キーボード：← で履歴を広く・→ で狭く・Home で元の幅
  split.addEventListener('keydown', e => {
    const step = e.shiftKey ? 60 : 20;
    if (e.key === 'ArrowLeft') writeSetHistWidth(pane.getBoundingClientRect().width + step, wrapW());
    else if (e.key === 'ArrowRight') writeSetHistWidth(pane.getBoundingClientRect().width - step, wrapW());
    else if (e.key === 'Home') writeResetHistWidth();
    else return;
    e.preventDefault();
  });
}

function writeHistInitEvents() {
  const pane = document.getElementById('writeHistory');
  if (!pane || pane.dataset.ready) return;
  pane.dataset.ready = '1';
  pane.addEventListener('click', writeHistHandleClick);
  const ed = document.getElementById('writeEditor');
  ed.addEventListener('focusin', e => {
    const blk = e.target.closest && e.target.closest('.writeBlk');
    if (blk) writeHistSelect(writeFindByTitle(blk.dataset.title));
  });
  const minus = document.getElementById('writeFontMinusBtn'), plus = document.getElementById('writeFontPlusBtn');
  [minus, plus].forEach(b => b && b.addEventListener('mousedown', e => e.preventDefault()));
  if (minus) minus.addEventListener('click', () => writeStepFontSize(-1));
  if (plus) plus.addEventListener('click', () => writeStepFontSize(1));
  writeApplyFontSize();
  writeSplitInitEvents();
  // 右の欄は、上に貼り付く道具の帯（狭い画面では2段になる）のすぐ下に止める
  const tools = document.getElementById('writeTools');
  const page = document.getElementById('writePage');
  const fit = () => { if (tools.offsetHeight) page.style.setProperty('--write-tools-h', tools.offsetHeight + 'px'); };
  if (typeof ResizeObserver === 'function' && tools && page) new ResizeObserver(fit).observe(tools);
}
if (typeof document !== 'undefined' && document.getElementById('writeHistory') && document.getElementById('writeHistory').querySelector) {
  writeHistInitEvents();
}
/* ▲▲▲ 「✍️ 書く」の論証の履歴ここまで ▲▲▲ */
