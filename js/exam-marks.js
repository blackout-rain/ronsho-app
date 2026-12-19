/* ▼▼▼ 過去問の資料のマーカー（js/exam-marks.js、v34.0〜） ▼▼▼ */
// 問題・出題趣旨・採点実感の文に、3色（黄・青・ピンク）のマーカーを引く。
// 採点実感だけは4色目の「加点」（黄緑、v34.24〜）も、出題趣旨・採点実感では5色目の「注意点」（オレンジ、v34.22〜。v34.23 までの名は「自分の注意点」）も引ける。
// v34.24 で採点実感の自動の色分け（良い例・注意点）をやめ（ユーザーの指定）、色はすべて自分で引くマーカーにした。
// v34.15〜v34.23 の「加点事由」（紫、保存の色は g）は、いったん出さない（引けない・描かない・一覧に出さない）が、保存には残す（EXAM_MARK_KEEP）。
// 「注意点」は、年度の一覧の画面で全年度・全科目をまとめて見られる（examMarksWarnListHtml）。
// 引き方：
//   ① 文字をなぞって選ぶ → 画面の下に出る色のボタン（「消す」で、選んだところのマーカーを消す）
//   ② 「文をタップで引く」をオンにして文を押す → その文（。まで）全体に引く。同じ色で引いてある文を押すと消す
//   ③ 引いてあるマーカーを押す → 色を変える・消す
// 「引いたところ」の一覧（年度・科目ごと）から、その場所へ飛べる。
//
// 保存：ronshoExamMarksV1（他の端末にも同期・手動バックアップの対象）
//   形：{ "新司法試験|7|民法|jikkan": [ { p: 段落の番号, s: 始まり, e: 終わり（その字は含まない）, c: 'y'|'b'|'p'|'k'（加点）|'w'（注意点）|'g'（前の加点事由。出さない）, t: 引いた文 } ] }
//   位置は段落の文字の位置。資料を作り直して文がずれたときのため、引いた文（t）も持ち、
//   位置の文が t と違えば、同じ段落→ほかの段落の順に t を探し直す（見つからなければ一覧にだけ出す）。
const EXAM_MARKS_KEY = 'ronshoExamMarksV1';
// kinds があれば、その資料でだけ引ける色（加点は採点実感だけ、注意点は出題趣旨・採点実感だけ）
// tag があれば、一覧で札と数を出す色
const EXAM_MARK_COLORS = [
  { id: 'y', label: '黄' },
  { id: 'b', label: '青' },
  { id: 'p', label: 'ピンク' },
  { id: 'k', label: '加点', kinds: ['jikkan'], tag: true },
  { id: 'w', label: '注意点', kinds: ['shushi', 'jikkan'], tag: true }
];
// 引けない・描かないが、保存からは消さない色（前の加点事由 g。v34.24 でいったんやめた。ユーザーの指定）。
// 同じ段落に引き直しても、重ならないところの g はそのまま残る（examMarksApply）
const EXAM_MARK_KEEP = ['g'];
// 全年度の一覧にまとめる色（注意点）
const EXAM_MARK_WARN = 'w';
function examMarksColorOk(c) { return EXAM_MARK_COLORS.some(x => x.id === c) || EXAM_MARK_KEEP.indexOf(c) >= 0; }
// 画面に出す色か（描く・一覧に出す）
function examMarksColorShown(c) { return EXAM_MARK_COLORS.some(x => x.id === c); }
// 資料（kind）で引ける色。kind が無ければ全部
function examMarksColorsFor(kind) {
  return EXAM_MARK_COLORS.filter(x => !x.kinds || !kind || x.kinds.indexOf(kind) >= 0);
}
// その資料で実際に引く色：選んでいる色が引けない資料（加点を選んで問題を押したなど）では黄
function examMarksColorIn(c, kind) {
  return examMarksColorsFor(kind).some(x => x.id === c) ? c : 'y';
}
function examMarksColorLabel(c) {
  const f = EXAM_MARK_COLORS.find(x => x.id === c);
  return f ? f.label : '';
}
function examMarksDocKey(examType, year, subject, kind) {
  return examType + '|' + year + '|' + subject + '|' + kind;
}
function loadExamMarks() {
  try {
    const v = JSON.parse(localStorage.getItem(EXAM_MARKS_KEY) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (e) { return {}; }
}
function saveExamMarks(map) {
  try { localStorage.setItem(EXAM_MARKS_KEY, JSON.stringify(map || {})); } catch (e) {}
}
function examMarksValid(m) {
  return !!m && typeof m === 'object' && Number.isInteger(m.p) && m.p >= 0 && Number.isInteger(m.s) && m.s >= 0
    && Number.isInteger(m.e) && m.e > m.s && examMarksColorOk(m.c) && typeof m.t === 'string';
}

// 今の資料の段落に合わせて、各マーカーの位置を決める（i は保存している並びの番号）。
// 見つからないもの・壊れた値は p: null
function examMarksResolve(paras, list) {
  const ps = Array.isArray(paras) ? paras : [];
  return (Array.isArray(list) ? list : []).map((m, i) => {
    if (!examMarksValid(m)) return { i: i, p: null, s: 0, e: 0, c: '', t: '' };
    const base = { i: i, c: m.c, t: m.t };
    const para = typeof ps[m.p] === 'string' ? ps[m.p] : null;
    if (para != null && para.slice(m.s, m.e) === m.t) return Object.assign(base, { p: m.p, s: m.s, e: m.e });
    if (m.t) {
      if (para != null) {
        const k = para.indexOf(m.t);
        if (k >= 0) return Object.assign(base, { p: m.p, s: k, e: k + m.t.length });
      }
      for (let q = 0; q < ps.length; q++) {
        const k = typeof ps[q] === 'string' ? ps[q].indexOf(m.t) : -1;
        if (k >= 0) return Object.assign(base, { p: q, s: k, e: k + m.t.length });
      }
    }
    return Object.assign(base, { p: null, s: 0, e: 0 });
  });
}
// 段落ごとに並べる（重なりがあれば後のものを切り詰める。描くときに入れ子にしないため）
function examMarksByPara(resolved) {
  const out = {};
  (resolved || []).forEach(r => {
    if (r.p == null) return;
    (out[r.p] = out[r.p] || []).push({ s: r.s, e: r.e, c: r.c, i: r.i });
  });
  Object.keys(out).forEach(p => {
    const list = out[p].sort((a, b) => a.s - b.s || a.e - b.e);
    const kept = [];
    let end = 0;
    list.forEach(m => {
      const s = Math.max(m.s, end);
      if (m.e <= s) return;
      kept.push({ s: s, e: m.e, c: m.c, i: m.i });
      end = m.e;
    });
    out[p] = kept;
  });
  return out;
}
// 資料1つ分のマーカー（段落ごと）。exam-docs.js の examDocsPanelHtml から呼ぶ
function examMarksForDoc(examType, year, subject, kind, paras) {
  const list = loadExamMarks()[examMarksDocKey(examType, year, subject, kind)];
  if (!Array.isArray(list) || list.length === 0) return null;
  return examMarksByPara(examMarksResolve(paras, list).filter(r => examMarksColorShown(r.c)));
}
// 段落の [a, b) の部分を、マーカーを入れてHTMLにする（marks は examMarksByPara の1段落分）
function examMarksSliceHtml(text, a, b, marks) {
  let out = '', pos = a;
  (marks || []).forEach(m => {
    const s = Math.max(m.s, pos), e = Math.min(m.e, b);
    if (e <= s) return;
    if (s > pos) out += escapeHtml(text.slice(pos, s));
    out += '<mark class="examMark examMark-' + m.c + '" data-mi="' + m.i + '">' + escapeHtml(text.slice(s, e)) + '</mark>';
    pos = e;
  });
  if (pos < b) out += escapeHtml(text.slice(pos, b));
  return out;
}

// 段落 p の [s, e) を色 c にする（c が null なら、そこのマーカーを消す）。元の list は変えない。
// 重なっていたところは新しい色で上書きし、同じ色で重なる・隣り合うものは1つにまとめる。
// 色を付けるときは、前後の空白は含めない。見失ったもの（作り直しで場所が分からないもの）はそのまま残す
function examMarksApply(paras, list, p, s, e, c) {
  const ps = Array.isArray(paras) ? paras : [];
  const src = Array.isArray(list) ? list : [];
  const para = typeof ps[p] === 'string' ? ps[p] : null;
  if (para == null) return src.slice();
  s = Math.max(0, Math.min(para.length, s | 0));
  e = Math.max(0, Math.min(para.length, e | 0));
  if (c) {
    while (s < e && /[\s　]/.test(para[s])) s++;
    while (e > s && /[\s　]/.test(para[e - 1])) e--;
  }
  if (e <= s) return src.slice();
  const keep = [], here = [];
  examMarksResolve(ps, src).forEach(r => {
    if (r.p == null) {
      if (examMarksValid(src[r.i])) keep.push(src[r.i]);
      return;
    }
    if (r.p !== p) { keep.push({ p: r.p, s: r.s, e: r.e, c: r.c, t: r.t }); return; }
    if (r.e <= s || r.s >= e) { here.push({ s: r.s, e: r.e, c: r.c }); return; }
    if (r.s < s) here.push({ s: r.s, e: s, c: r.c });
    if (r.e > e) here.push({ s: e, e: r.e, c: r.c });
  });
  if (c) here.push({ s: s, e: e, c: c });
  here.sort((a, b) => a.s - b.s || a.e - b.e);
  const merged = [];
  here.forEach(r => {
    const last = merged[merged.length - 1];
    if (last && last.c === r.c && r.s <= last.e) last.e = Math.max(last.e, r.e);
    else if (last && r.s < last.e) {
      // 違う色が重なっていれば（古い値など）、後のものを切り詰める
      if (r.e > last.e) merged.push({ s: last.e, e: r.e, c: r.c });
    } else merged.push({ s: r.s, e: r.e, c: r.c });
  });
  const out = keep.concat(merged.filter(r => r.e > r.s).map(r => ({ p: p, s: r.s, e: r.e, c: r.c, t: para.slice(r.s, r.e) })));
  out.sort((a, b) => a.p - b.p || a.s - b.s);
  return out;
}
// 段落 p の [s, e) が、全部 色 c のマーカーで覆われているか
function examMarksCovered(paras, list, p, s, e, c) {
  if (e <= s) return false;
  const rs = examMarksResolve(paras, list).filter(r => r.p === p && r.c === c).sort((a, b) => a.s - b.s);
  let pos = s;
  for (const r of rs) {
    if (r.s > pos) break;
    if (r.e > pos) pos = r.e;
    if (pos >= e) return true;
  }
  return pos >= e;
}
// offset の字を含む文（「。」まで）の範囲。前後の空白は含めない
function examMarksSentenceAt(text, offset) {
  const t = String(text || '');
  if (!t) return null;
  const sents = typeof examDocsSplitSentences === 'function' ? examDocsSplitSentences(t) : [t];
  let pos = 0;
  for (let k = 0; k < sents.length; k++) {
    const end = pos + sents[k].length;
    if (offset < end || k === sents.length - 1) {
      let s = pos, e = end;
      while (s < e && /[\s　]/.test(t[s])) s++;
      while (e > s && /[\s　]/.test(t[e - 1])) e--;
      return e > s ? { s: s, e: e } : null;
    }
    pos = end;
  }
  return null;
}
// 文をタップしたとき：その文が今の色で全部引いてあれば消し、そうでなければ今の色で引く
function examMarksToggleSentence(paras, list, p, offset, c) {
  const r = examMarksSentenceAt(paras && paras[p], offset);
  if (!r) return { list: (list || []).slice(), changed: false };
  const covered = examMarksCovered(paras, list, p, r.s, r.e, c);
  return { list: examMarksApply(paras, list, p, r.s, r.e, covered ? null : c), changed: true, removed: covered };
}
// 「引いたところ」の一覧の1行の文（長いものは途中まで）
function examMarksSnippet(t, max) {
  const s = String(t || '').replace(/\s+/g, ' ');
  const n = max || 90;
  return s.length > n ? s.slice(0, n) + '…' : s;
}

// --- 画面（exam-docs.js の examDocsState・renderExamDocs を使う） ---
const examMarksUi = {
  mode: '',          // '' | 'sel'（なぞって選んだところ） | 'edit'（押したマーカー）
  pending: null,     // { kind, ranges: [{ p, s, e }] }
  editing: null,     // { kind, mi }
  hideTimer: null,
  selTimer: null,
  pressed: false
};
function examMarksStoreFor(kind) {
  const st = examDocsState;
  const key = examMarksDocKey(st.examType, st.year, st.subject, kind);
  const map = loadExamMarks();
  return { key: key, map: map, list: Array.isArray(map[key]) ? map[key] : [], paras: (st.docParas && st.docParas[kind]) || [] };
}
function examMarksSaveList(store, list) {
  if (list.length > 0) store.map[store.key] = list;
  else delete store.map[store.key];
  saveExamMarks(store.map);
}
// kinds：いま見えている資料（タブなら1つ、3つ並べるときは全部）。その資料で引ける色のボタンだけ出す
function examMarksToolsHtml(view, kinds) {
  const v = view || loadExamDocsView();
  const ks = Array.isArray(kinds) && kinds.length > 0 ? kinds : null;
  const colors = EXAM_MARK_COLORS.filter(c => !c.kinds || !ks || ks.some(k => c.kinds.indexOf(k) >= 0));
  // タブで1つの資料を見ているときは、その資料で実際に引く色を選んでいる色として見せる
  const cur = ks && ks.length === 1 ? examMarksColorIn(v.mkColor, ks[0]) : (examMarksColorShown(v.mkColor) ? v.mkColor : 'y');
  const only = c => c.kinds && ks && ks.length > 1 ? '（' + c.kinds.map(k => (EXAM_DOCS_KINDS.find(x => x.id === k) || { label: k }).label).join('・') + '）' : '';
  const curDef = EXAM_MARK_COLORS.find(x => x.id === cur);
  return '<div class="examMarkTools">'
    + '<span class="examMarkToolsLabel">🖍 マーカー</span>'
    + '<span class="examMarkColors">' + colors.map(c =>
      '<button type="button" class="examMarkColorBtn examMark-' + c.id + (cur === c.id ? ' active' : '') + '" data-act="mkColor" data-c="' + c.id + '" aria-pressed="' + (cur === c.id) + '">' + c.label + only(c) + '</button>').join('') + '</span>'
    + '<label class="examMarkTapToggle"><input type="checkbox" data-act="mkTap"' + (v.mkTap ? ' checked' : '') + '> 文をタップで引く</label>'
    + '<span class="examMarkHint">' + (v.mkTap
      ? '文を押すと、その文に' + examMarksColorLabel(cur) + 'のマーカー（同じ色の文をもう一度押すと消す）'
        + (curDef && curDef.kinds && ks && ks.length > 1 ? '。' + curDef.label + 'は' + only(curDef).slice(1, -1) + 'だけで、ほかの資料では黄' : '')
      : '文字をなぞって選ぶと、下に色のボタンが出ます。引いたマーカーを押すと色を変える・消す')
    + '</span></div>';
}
function examMarksListHtml(st, subjData, locked) {
  const map = loadExamMarks();
  const groups = [];
  let total = 0;
  EXAM_DOCS_KINDS.forEach(k => {
    const list = map[examMarksDocKey(st.examType, st.year, st.subject, k.id)];
    if (!Array.isArray(list) || list.length === 0) return;
    const paras = subjData && subjData[k.id] && Array.isArray(subjData[k.id].paras) ? subjData[k.id].paras : [];
    const rs = examMarksResolve(paras, list).filter(r => r.t && examMarksColorShown(r.c));
    // 出さない色（前の加点事由）しか無い資料は、見出しも出さない
    if (rs.length === 0) return;
    rs.sort((a, b) => (a.p == null) - (b.p == null) || (a.p || 0) - (b.p || 0) || a.s - b.s);
    total += rs.length;
    groups.push({ kind: k, rs: rs, hidden: locked && k.id !== 'mondai' });
  });
  const open = !!st.mkListOpen;
  let html = '<div class="examMarkList">'
    + '<button type="button" class="examMarkListHead" data-act="mkList" aria-expanded="' + open + '">' + (open ? '▾' : '▸') + ' 🖍 引いたところ（' + total + '件）</button>';
  if (!open) return html + '</div>';
  const more = '<div class="examMarkListMore"><button type="button" class="stackBtn" data-act="mkWarnAll">⚠️ 全年度の注意点を見る</button></div>';
  if (total === 0) return html + '<div class="examMarkListNote">この年度・科目では、まだマーカーを引いていません。</div>' + more + '</div>';
  groups.forEach(g => {
    const tags = g.hidden ? [] : EXAM_MARK_COLORS.filter(c => c.tag).map(c => ({ c: c, n: g.rs.filter(r => r.c === c.id).length })).filter(x => x.n > 0);
    html += '<div class="examMarkListKind" data-kind="' + g.kind.id + '">' + g.kind.icon + ' ' + g.kind.label + '（' + g.rs.length + '件'
      + (tags.length > 0 ? '・うち' + tags.map(x => x.c.label + ' ' + x.n + '件').join('・') : '') + '）</div>';
    if (g.hidden) {
      html += '<div class="examMarkListNote">解き終えるまで隠しています。</div>';
      return;
    }
    html += g.rs.map(r => {
      const armed = st.mkDelArmed === g.kind.id + ':' + r.i;
      return '<div class="examMarkItem">'
        + '<button type="button" class="examMarkItemGo" data-act="mkGo" data-kind="' + g.kind.id + '" data-mi="' + r.i + '"' + (r.p == null ? ' disabled' : '') + '>'
        + examMarksTagHtml(r.c)
        + '<mark class="examMark examMark-' + r.c + '">' + escapeHtml(examMarksSnippet(r.t)) + '</mark>'
        + (r.p == null ? '<span class="examMarkLost">（資料が作り直されて、場所が見つかりません）</span>' : '') + '</button>'
        + '<button type="button" class="examMarkItemDel' + (armed ? ' armed' : '') + '" data-act="mkDel" data-kind="' + g.kind.id + '" data-mi="' + r.i + '" title="このマーカーを消す">' + (armed ? '消す？' : '✕') + '</button>'
        + '</div>';
    }).join('');
  });
  return html + more + '</div>';
}
function examMarksTagHtml(c) {
  const def = EXAM_MARK_COLORS.find(x => x.id === c);
  return def && def.tag ? '<span class="examMarkTag examMarkTag-' + c + '">' + def.label + '</span>' : '';
}

// --- 全年度の「注意点」（v34.22〜。v34.23 までの名は「自分の注意点」） ---
// 保存しているマーカーから、色 c のものを全部集める。科目（examDocsSubjects の順）→試験→新しい年度→資料→場所の順
function examMarksCollect(map, c) {
  const m = map && typeof map === 'object' ? map : {};
  const subjects = typeof examDocsSubjects === 'function' ? examDocsSubjects() : [];
  const exams = Object.keys(typeof EXAM_DOCS_EXAM_CODE !== 'undefined' ? EXAM_DOCS_EXAM_CODE : {});
  const kinds = EXAM_DOCS_KINDS.map(k => k.id);
  const rank = (arr, v) => { const i = arr.indexOf(v); return i < 0 ? arr.length : i; };
  const out = [];
  Object.keys(m).forEach(key => {
    const parts = key.split('|');
    if (parts.length !== 4 || !Array.isArray(m[key])) return;
    const year = Number(parts[1]);
    if (!Number.isFinite(year)) return;
    m[key].forEach((x, i) => {
      if (!examMarksValid(x) || x.c !== c || !x.t) return;
      out.push({ key: key, examType: parts[0], year: year, subject: parts[2], kind: parts[3], i: i, p: x.p, s: x.s, t: x.t });
    });
  });
  out.sort((a, b) => rank(subjects, a.subject) - rank(subjects, b.subject) || (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0)
    || rank(exams, a.examType) - rank(exams, b.examType) || b.year - a.year || rank(kinds, a.kind) - rank(kinds, b.kind) || a.p - b.p || a.s - b.s);
  return out;
}
// 年度の一覧の画面に出す、全年度の注意点（科目ごと）。解いている年度・科目の分は文を隠す
function examMarksWarnListHtml(st, practice) {
  const items = examMarksCollect(loadExamMarks(), EXAM_MARK_WARN);
  const open = !!st.mkWarnOpen;
  let html = '<div class="examMarkList examMarkWarnList" id="examMarkWarnList">'
    + '<button type="button" class="examMarkListHead" data-act="mkWarnList" aria-expanded="' + open + '">' + (open ? '▾' : '▸') + ' ⚠️ 注意点（全年度・' + items.length + '件）</button>';
  if (!open) return html + '</div>';
  html += '<div class="examMarkListNote">出題趣旨・採点実感で「注意点」のマーカーを引いたところを、全年度・全科目まとめて出します。押すとその場所へ。</div>';
  if (items.length === 0) return html + '<div class="examMarkListNote">まだありません。出題趣旨・採点実感を開いて、マーカーの色で「注意点」を選んで引いてください。</div></div>';
  let subj = null;
  items.forEach(it => {
    if (it.subject !== subj) {
      subj = it.subject;
      html += '<div class="examMarkListKind examMarkWarnSubj">' + escapeHtml(subj) + '（' + items.filter(x => x.subject === subj).length + '件）</div>';
    }
    const kind = EXAM_DOCS_KINDS.find(k => k.id === it.kind) || { icon: '', label: it.kind };
    const where = '<span class="examMarkWhere">' + escapeHtml((it.examType === '予備試験' ? '予備' : '司法') + ' ' + (typeof examDocsYearLabel === 'function' ? examDocsYearLabel(it.year) : 'R' + it.year)) + ' ' + kind.icon + escapeHtml(kind.label) + '</span>';
    const hidden = typeof examDocsPracticeMatches === 'function' && examDocsPracticeMatches(practice, it.examType, it.year, it.subject);
    const id = it.key + '#' + it.i;
    const armed = st.mkWarnDelArmed === id;
    html += '<div class="examMarkItem">'
      + '<button type="button" class="examMarkItemGo" data-act="mkWarnGo" data-key="' + escapeHtml(it.key) + '" data-mi="' + it.i + '"' + (hidden ? ' disabled' : '') + '>' + where
      + (hidden ? '<span class="examMarkLost">解き終えるまで隠しています。</span>' : '<mark class="examMark examMark-' + EXAM_MARK_WARN + '">' + escapeHtml(examMarksSnippet(it.t)) + '</mark>') + '</button>'
      + (hidden ? '' : '<button type="button" class="examMarkItemDel' + (armed ? ' armed' : '') + '" data-act="mkWarnDel" data-key="' + escapeHtml(it.key) + '" data-mi="' + it.i + '" title="このマーカーを消す">' + (armed ? '消す？' : '✕') + '</button>')
      + '</div>';
  });
  return html + '</div>';
}
// 資料を開いたとき（renderExamDocs から）：全年度の一覧から選んだマーカーの、今の資料での場所を決める
function examMarksFindFocus(st) {
  if (st.focusMarkFind == null) return;
  const mi = st.focusMarkFind;
  st.focusMarkFind = null;
  const list = loadExamMarks()[examMarksDocKey(st.examType, st.year, st.subject, st.kind)];
  const paras = st.docParas && st.docParas[st.kind];
  if (!Array.isArray(list) || !paras) return;
  const r = examMarksResolve(paras, list)[mi];
  if (r && r.p != null) { st.focusPara = r.p; st.focusMark = mi; }
}
function examMarksHandleAction(el) {
  const st = examDocsState;
  const act = el.dataset.act;
  if (act === 'mkColor') {
    const v = loadExamDocsView();
    if (examMarksColorShown(el.dataset.c)) v.mkColor = el.dataset.c;
    saveExamDocsView(v);
    renderExamDocs();
    return;
  }
  if (act === 'mkList') {
    st.mkListOpen = !st.mkListOpen;
    st.mkDelArmed = null;
    renderExamDocs();
    return;
  }
  if (act === 'mkGo') {
    const kind = el.dataset.kind;
    const mi = Number(el.dataset.mi);
    const store = examMarksStoreFor(kind);
    const r = examMarksResolve(store.paras, store.list)[mi];
    if (!r || r.p == null) return;
    st.kind = kind;
    st.focusPara = r.p;
    st.focusMark = mi;
    st.message = '';
    renderExamDocs();
    return;
  }
  if (act === 'mkWarnList') {
    st.mkWarnOpen = !st.mkWarnOpen;
    st.mkWarnDelArmed = null;
    renderExamDocs();
    return;
  }
  if (act === 'mkWarnAll') {
    // 年度の一覧の画面へ戻り、全年度の注意点を開いて見せる
    st.year = null;
    st.message = '';
    st.mkWarnOpen = true;
    st.mkWarnDelArmed = null;
    st.mkWarnScroll = true;
    examMarksHideBar();
    renderExamDocs();
    return;
  }
  if (act === 'mkWarnGo') {
    const parts = String(el.dataset.key || '').split('|');
    if (parts.length !== 4) return;
    st.focusMarkFind = Number(el.dataset.mi);
    openExamDocs({ examType: parts[0], year: Number(parts[1]), subject: parts[2], kind: parts[3] });
    return;
  }
  if (act === 'mkWarnDel') {
    const id = el.dataset.key + '#' + el.dataset.mi;
    if (st.mkWarnDelArmed !== id) { st.mkWarnDelArmed = id; renderExamDocs(); return; }
    st.mkWarnDelArmed = null;
    const map = loadExamMarks();
    const mi = Number(el.dataset.mi);
    if (Array.isArray(map[el.dataset.key])) {
      const list = map[el.dataset.key].filter((m, i) => i !== mi);
      if (list.length > 0) map[el.dataset.key] = list;
      else delete map[el.dataset.key];
      saveExamMarks(map);
    }
    renderExamDocs();
    return;
  }
  if (act === 'mkDel') {
    const id = el.dataset.kind + ':' + el.dataset.mi;
    if (st.mkDelArmed !== id) { st.mkDelArmed = id; renderExamDocs(); return; }
    st.mkDelArmed = null;
    const store = examMarksStoreFor(el.dataset.kind);
    const mi = Number(el.dataset.mi);
    examMarksSaveList(store, store.list.filter((m, i) => i !== mi));
    examMarksHideBar();
    renderExamDocs();
  }
}

// --- 本文の文字の位置（DOM） ---
// 判例の印（「百選12」「⚖️」）は資料の文ではないので数えない
function examMarksTextOffset(pEl, node, off) {
  try {
    const r = document.createRange();
    r.setStart(pEl, 0);
    r.setEnd(node, off);
    const frag = r.cloneContents();
    frag.querySelectorAll('.examCaseBadge').forEach(b => b.parentNode.removeChild(b));
    return frag.textContent.length;
  } catch (e) { return null; }
}
// 押した点の字の位置（段落の中の文字の番号）
function examMarksCaretOffset(pEl, x, y) {
  let node = null, off = 0;
  try {
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) { node = r.startContainer; off = r.startOffset; }
    } else if (document.caretPositionFromPoint) {
      const c = document.caretPositionFromPoint(x, y);
      if (c) { node = c.offsetNode; off = c.offset; }
    }
  } catch (e) { node = null; }
  if (!node || !pEl.contains(node)) return null;
  // 字の右半分を押すと「その字の後ろ」が返るので、押した点がその字の上でなければ1つ前の字にする
  // （「。」の右側を押して、次の文に引いてしまわないように）
  if (node.nodeType === 3 && off > 0) {
    let onChar = false;
    if (off < node.length) {
      try {
        const rr = document.createRange();
        rr.setStart(node, off);
        rr.setEnd(node, off + 1);
        const rect = rr.getBoundingClientRect();
        onChar = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      } catch (e) {}
    }
    if (!onChar) off -= 1;
  }
  return examMarksTextOffset(pEl, node, off);
}
function examMarksBodyOf(node) {
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  return el && el.closest ? el.closest('.examDocBody') : null;
}
// 今なぞって選んでいるところを、段落ごとの範囲にする（1つの資料の中だけ）
function examMarksSelectionRanges() {
  const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const body = examMarksBodyOf(range.startContainer) || examMarksBodyOf(range.endContainer) || examMarksBodyOf(range.commonAncestorContainer);
  if (!body) return null;
  const panel = body.closest('.examDocPanel');
  const kind = panel && panel.dataset.kind;
  const paras = examDocsState.docParas && examDocsState.docParas[kind];
  if (!paras) return null;
  const ranges = [];
  body.querySelectorAll('p[data-pi]').forEach(pEl => {
    let hit = false;
    try { hit = range.intersectsNode(pEl); } catch (e) {}
    if (!hit) return;
    const pi = Number(pEl.dataset.pi);
    const text = paras[pi];
    if (typeof text !== 'string') return;
    let s = 0, e = text.length;
    if (pEl.contains(range.startContainer)) s = examMarksTextOffset(pEl, range.startContainer, range.startOffset);
    if (pEl.contains(range.endContainer)) e = examMarksTextOffset(pEl, range.endContainer, range.endOffset);
    if (s == null || e == null) return;
    s = Math.max(0, Math.min(text.length, s));
    e = Math.max(0, Math.min(text.length, e));
    if (text.slice(s, e).trim()) ranges.push({ p: pi, s: s, e: e });
  });
  return ranges.length > 0 ? { kind: kind, ranges: ranges } : null;
}

// --- 画面の下に出る色のボタン ---
function examMarksBarEl() {
  let bar = document.getElementById('examMarkBar');
  if (!bar && document.body) {
    bar = document.createElement('div');
    bar.id = 'examMarkBar';
    bar.className = 'examMarkBar';
    bar.setAttribute('role', 'toolbar');
    // 押している間に選んだところが消えても、押したボタンが効くように（選ぶ操作を止めない）
    const press = (e) => {
      examMarksUi.pressed = true;
      if (examMarksUi.hideTimer) { clearTimeout(examMarksUi.hideTimer); examMarksUi.hideTimer = null; }
      if (e.type === 'mousedown') e.preventDefault();
    };
    bar.addEventListener('mousedown', press);
    bar.addEventListener('touchstart', press, { passive: true });
    bar.addEventListener('click', (e) => {
      examMarksUi.pressed = false;
      const btn = e.target && e.target.closest ? e.target.closest('[data-mk]') : null;
      if (btn) examMarksBarAction(btn.dataset.mk, btn.dataset.c);
    });
    document.body.appendChild(bar);
  }
  return bar;
}
function examMarksShowBar(mode) {
  const bar = examMarksBarEl();
  if (!bar) return;
  examMarksUi.mode = mode;
  if (examMarksUi.hideTimer) { clearTimeout(examMarksUi.hideTimer); examMarksUi.hideTimer = null; }
  let current = '';
  const kind = mode === 'edit' ? examMarksUi.editing && examMarksUi.editing.kind : examMarksUi.pending && examMarksUi.pending.kind;
  if (mode === 'edit' && examMarksUi.editing) {
    const store = examMarksStoreFor(examMarksUi.editing.kind);
    const m = store.list[examMarksUi.editing.mi];
    current = m ? m.c : '';
  }
  bar.innerHTML = '<span class="examMarkBarLabel">🖍<span class="examMarkBarText"> ' + (mode === 'edit' ? 'このマーカー' : '選んだところに') + '</span></span>'
    + examMarksColorsFor(kind).map(c => '<button type="button" class="examMarkBarBtn examMark-' + c.id + (current === c.id ? ' active' : '') + '" data-mk="color" data-c="' + c.id + '">' + c.label + '</button>').join('')
    + '<button type="button" class="examMarkBarBtn examMarkBarErase" data-mk="erase">消す</button>'
    + '<button type="button" class="examMarkBarClose" data-mk="close" aria-label="閉じる">✕</button>';
  bar.classList.add('show');
}
function examMarksHideBar() {
  examMarksUi.mode = '';
  examMarksUi.pending = null;
  examMarksUi.editing = null;
  examMarksUi.pressed = false;
  if (examMarksUi.hideTimer) { clearTimeout(examMarksUi.hideTimer); examMarksUi.hideTimer = null; }
  const bar = typeof document !== 'undefined' && document.getElementById ? document.getElementById('examMarkBar') : null;
  if (bar && bar.classList) bar.classList.remove('show');
}
function examMarksBarAction(what, color) {
  if (what === 'close') { examMarksClearSelection(); examMarksHideBar(); return; }
  if (what !== 'color' && what !== 'erase') return;
  const kind = examMarksUi.mode === 'edit' ? examMarksUi.editing && examMarksUi.editing.kind : examMarksUi.pending && examMarksUi.pending.kind;
  // その資料で引けない色（採点実感のほかで加点など）は引かない
  if (what === 'color' && !examMarksColorsFor(kind).some(x => x.id === color)) return;
  const c = what === 'color' ? color : null;
  if (examMarksUi.mode === 'sel' && examMarksUi.pending) {
    const pend = examMarksUi.pending;
    const store = examMarksStoreFor(pend.kind);
    let list = store.list;
    pend.ranges.forEach(r => { list = examMarksApply(store.paras, list, r.p, r.s, r.e, c); });
    examMarksSaveList(store, list);
    if (c) {
      const v = loadExamDocsView();
      v.mkColor = c;
      saveExamDocsView(v);
    }
  } else if (examMarksUi.mode === 'edit' && examMarksUi.editing) {
    const ed = examMarksUi.editing;
    const store = examMarksStoreFor(ed.kind);
    const r = examMarksResolve(store.paras, store.list)[ed.mi];
    if (r && r.p != null) examMarksSaveList(store, examMarksApply(store.paras, store.list, r.p, r.s, r.e, c));
  } else {
    return;
  }
  examMarksClearSelection();
  examMarksHideBar();
  renderExamDocs();
}
function examMarksClearSelection() {
  try { const sel = window.getSelection && window.getSelection(); if (sel && sel.removeAllRanges) sel.removeAllRanges(); } catch (e) {}
}
// 本文を押したとき（exam-docs.js の click から）。マーカーの操作をしたら true
function examMarksHandleBodyClick(e) {
  const t = e.target;
  if (!t || !t.closest) return false;
  const body = t.closest('.examDocBody');
  if (!body) return false;
  // 判例の下線・条文リンク・ボタンは、そちらを優先する
  if (t.closest('.lawRef, [data-act], a, button, input, select')) return false;
  const sel = window.getSelection ? window.getSelection() : null;
  if (sel && !sel.isCollapsed && String(sel).trim()) return false;
  const panel = body.closest('.examDocPanel');
  const kind = panel && panel.dataset.kind;
  if (!kind) return false;
  const view = loadExamDocsView();
  if (view.mkTap) {
    const pEl = t.closest('p[data-pi]');
    if (!pEl) return false;
    const off = examMarksCaretOffset(pEl, e.clientX, e.clientY);
    if (off == null) return false;
    const store = examMarksStoreFor(kind);
    const res = examMarksToggleSentence(store.paras, store.list, Number(pEl.dataset.pi), off, examMarksColorIn(view.mkColor, kind));
    if (!res.changed) return false;
    examMarksSaveList(store, res.list);
    examMarksHideBar();
    renderExamDocs();
    return true;
  }
  const mEl = t.closest('mark.examMark[data-mi]');
  if (mEl) {
    examMarksUi.editing = { kind: kind, mi: Number(mEl.dataset.mi) };
    examMarksUi.pending = null;
    examMarksShowBar('edit');
    return true;
  }
  if (examMarksUi.mode === 'edit') examMarksHideBar();
  return false;
}
function initExamMarks() {
  if (typeof document === 'undefined' || !document.addEventListener) return;
  document.addEventListener('selectionchange', () => {
    if (!examDocsState.open) return;
    if (examMarksUi.selTimer) clearTimeout(examMarksUi.selTimer);
    examMarksUi.selTimer = setTimeout(() => {
      examMarksUi.selTimer = null;
      const r = examMarksSelectionRanges();
      // 色分けを直している最中の採点実感は、色分けの帯で直す（js/exam-hl.js、v34.8〜）
      if (r && typeof examHlTakeSelection === 'function' && examHlTakeSelection(r)) return;
      if (r) {
        examMarksUi.pending = r;
        examMarksUi.editing = null;
        examMarksShowBar('sel');
      } else if (examMarksUi.mode === 'sel' && !examMarksUi.pressed && !examMarksUi.hideTimer) {
        // 選んだところが消えたら、少し待ってから隠す（ボタンを押した拍子に選択が消える端末でも、押したボタンが効くように）
        examMarksUi.hideTimer = setTimeout(() => {
          examMarksUi.hideTimer = null;
          if (!examMarksUi.pressed) examMarksHideBar();
        }, 700);
      }
    }, 150);
  });
}
initExamMarks();
/* ▲▲▲ 過去問の資料のマーカー ここまで ▲▲▲ */
