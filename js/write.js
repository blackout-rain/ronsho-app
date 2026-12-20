/* ▼▼▼ 「✍️ 書く」（v35.0〜）：論証を印刷と同じ見た目で直接書く ▼▼▼
   ・論証の間の空行・見出し（<分野>・【項目】）はアプリが入れる。入力は論証の中身だけ
   ・並びは entries の順。分野→項目→論証 のまとまりはいつも保つ（writeNormalizeOrder）
   ・本文は文字の色・背景の色を選んで付ける。★・年度・参照の色は今の文書と同じに自動で付く
   ・印刷は A4横の2段（v35.1 から画面・印刷とも中央の線なし。.docx は境界線あり）。論証が段の途中で切れないよう、論証ごと次の段・次のページへ送る
   ・.docx に書き出せる（「📥 データ」でそのまま取り込める形。控え・Word で開く用）
   論証は論点名（title）で学習記録とつながっているので、論点名を変えたら moveStudyLogToNewTitle で付け替える */

const WRITE_STAR_COLOR_1 = '#ff0000';
const WRITE_STAR_COLOR_2 = '#9900ff';
const WRITE_YEAR_OLD = '#ff9900';   // 旧司法試験
const WRITE_YEAR_SHIN = '#2fff2e';  // 新司法試験（「新」から後ろ）
const WRITE_YEAR_YOBI = '#00dcff';  // 予備試験（「予」から後ろ）・「ス」の区切り
const WRITE_SOURCE_COLOR = '#f92269';
const WRITE_FG_COLORS = [
  ['#000000', '黒（色なし）'], ['#ff00ff', 'マゼンタ（キーワード）'], ['#ff0000', '赤'], ['#9900ff', '紫'],
  ['#ff9900', 'オレンジ'], ['#00dcff', '水色'], ['#f92269', 'ピンク']
];
const WRITE_BG_COLORS = [
  ['', 'なし'], ['#ffff00', '黄'], ['#b7f0ff', '水色'], ['#c8f7c5', '黄緑'], ['#ffd1e8', 'ピンク']
];
const WRITE_NEW_TITLE = '新しい論証';
const WRITE_NEW_SECTION = '新しい項目';
const WRITE_NEW_CATEGORY = '新しい分野';

let writeSubject = '';
let writeCatFilter = 'all';
let writePrintImportantOnly = false;
let writePrintExcludeMemorized = false;
let writeUndoStack = [];
let writeNeedsRender = false;
let writeChanged = false;
let writeBodyTimers = new Map();
let writePreviewTimer = null;
let writeSavedRange = null;

// ---- 年度：今の文書と同じ色の付け方 ----
// 区切り（全角スペース）ごと。「ス」で始まる区切りは水色（年度の回数には数えない）。
// それ以外は旧司（オレンジ）から始まり、「新」で始まる字から後ろは新司（緑）、「予」から後ろは予備（水色）
function writeYearSegments(yearLine) {
  let mode = WRITE_YEAR_OLD;
  return String(yearLine || '').split(/[\u3000 ]+/).map(s => s.trim()).filter(Boolean).map(seg => {
    const su = seg.startsWith('ス');
    return seg.split(/[,，、]/).map(t => t.trim()).filter(Boolean).map(t => {
      if (!su) {
        if (t.startsWith('新')) mode = WRITE_YEAR_SHIN;
        else if (t.startsWith('予')) mode = WRITE_YEAR_YOBI;
      }
      return { text: t, color: su ? WRITE_YEAR_YOBI : mode, groupIsSu: su };
    });
  }).filter(seg => seg.length);
}
// 年度の回数に使う形（core.js の buildFilteredYearStr。旧司と「ス」は数えない）
function writeYearStrFromLine(yearLine) {
  const tokens = [];
  writeYearSegments(yearLine).forEach(seg => seg.forEach(t => tokens.push(t)));
  return buildFilteredYearStr(tokens);
}
function writeYearHtml(yearLine) {
  return writeYearSegments(yearLine).map(seg =>
    seg.map(t => '<span style="color:' + t.color + ';">' + escapeHtml(t.text) + '</span>').join(',')
  ).join('\u3000');
}
// 前の版で取り込んだ論証には yearLine が無い。数える年度（新司・予備）だけでも出す
function writeEntryYearLine(e) {
  if (typeof e.yearLine === 'string') return e.yearLine;
  if (!e.year) return '';
  return e.year.split(';').filter(Boolean).map(t => t.split('|')[0]).join(',');
}
function writeStarsHtml(importance) {
  const n = Math.max(1, Number(importance) || 1);
  return '<span style="color:' + (n >= 2 ? WRITE_STAR_COLOR_2 : WRITE_STAR_COLOR_1) + ';">' + '★'.repeat(n) + '</span>';
}

// ---- 本文：色の付いた文字の並び（runs）と HTML の行き来 ----
// runs = [{ t: 文字（改行は '\n'）, fg: '#rrggbb'|'', bg: '#rrggbb'|'', b: 太字 }]
function writeNormColor(c) {
  if (!c) return '';
  const s = String(c).trim().toLowerCase();
  let m = s.match(/^#([0-9a-f]{6})$/);
  if (m) return '#' + m[1];
  m = s.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/);
  if (m) return '#' + m[1] + m[1] + m[2] + m[2] + m[3] + m[3];
  m = s.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/);
  if (m) {
    if (m[4] !== undefined && Number(m[4]) === 0) return '';
    const h = n => Math.min(255, Number(n)).toString(16).padStart(2, '0');
    return '#' + h(m[1]) + h(m[2]) + h(m[3]);
  }
  return '';
}
function writeDecodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp|#39);/g, (all, k) => {
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos' || k === '#39') return "'";
    if (k === 'nbsp') return ' ';
    const code = k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return isFinite(code) ? String.fromCodePoint(code) : all;
  });
}
// 保存してある本文の HTML（取り込み・この画面・前の編集機能が作る形）を runs にする。DOM を使わない
function writeHtmlToRuns(html) {
  const runs = [];
  const stack = [{ fg: '', bg: '', b: false }];
  const top = () => stack[stack.length - 1];
  const pushText = (t) => { if (t) runs.push({ t: t, fg: top().fg, bg: top().bg, b: top().b }); };
  const endsWithBreak = () => !runs.length || runs[runs.length - 1].t.endsWith('\n');
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+)/g;
  let m;
  const src = String(html || '');
  while ((m = re.exec(src))) {
    if (m[4] !== undefined) { pushText(writeDecodeEntities(m[4])); continue; }
    const close = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] || '';
    if (tag === 'br') { pushText('\n'); continue; }
    if (tag === 'div' || tag === 'p') { if (!close && !endsWithBreak()) pushText('\n'); continue; }
    if (tag !== 'span' && tag !== 'b' && tag !== 'strong' && tag !== 'font' && tag !== 'mark') continue;
    if (close) { if (stack.length > 1) stack.pop(); continue; }
    const n = Object.assign({}, top());
    if (tag === 'b' || tag === 'strong') n.b = true;
    const style = (attrs.match(/style\s*=\s*"([^"]*)"/i) || attrs.match(/style\s*=\s*'([^']*)'/i) || [])[1] || '';
    style.split(';').forEach(decl => {
      const i = decl.indexOf(':');
      if (i < 0) return;
      const prop = decl.slice(0, i).trim().toLowerCase();
      const val = decl.slice(i + 1).trim();
      if (prop === 'color') n.fg = writeNormColor(val);
      else if (prop === 'background-color' || prop === 'background') n.bg = writeNormColor(val);
      else if (prop === 'font-weight') n.b = val === 'bold' || Number(val) >= 600;
    });
    const fontColor = (attrs.match(/color\s*=\s*"([^"]*)"/i) || [])[1];
    if (tag === 'font' && fontColor) n.fg = writeNormColor(fontColor);
    stack.push(n);
  }
  return writeMergeRuns(runs);
}
function writeMergeRuns(runs) {
  const out = [];
  runs.forEach(r => {
    const fgN = writeNormColor(r.fg), bgN = writeNormColor(r.bg);
    const fg = fgN === '#000000' ? '' : fgN;
    const bg = bgN === '#ffffff' ? '' : bgN;
    const b = !!r.b || !!fg; // 色の付いた字は太字（取り込みと同じ。穴埋めの問題もこの太字を使う）
    const last = out[out.length - 1];
    if (last && last.fg === fg && last.bg === bg && last.b === b) last.t += r.t;
    else out.push({ t: r.t, fg: fg, bg: bg, b: b });
  });
  return out;
}
// runs を行に分ける（印刷・書き出し用）
function writeRunsToLines(runs) {
  const lines = [[]];
  runs.forEach(r => {
    r.t.split('\n').forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part) lines[lines.length - 1].push({ t: part, fg: r.fg, bg: r.bg, b: r.b });
    });
  });
  return lines;
}
function writeRunHtml(r) {
  let h = escapeHtml(r.t);
  if (r.b) h = '<b>' + h + '</b>';
  const fg = sanitizeHexColor(r.fg);
  const bg = sanitizeHexColor(r.bg);
  if (fg || bg) h = '<span style="' + (fg ? 'color:' + fg + ';' : '') + (bg ? 'background-color:' + bg + ';' : '') + '">' + h + '</span>';
  return h;
}
// runs → 保存する本文の HTML。改行（<br>）は span の外に置く（取り込みと同じ形）
function writeRunsToHtml(runs) {
  const lines = writeRunsToLines(writeMergeRuns(runs));
  while (lines.length && !lines[0].length) lines.shift();
  while (lines.length && !lines[lines.length - 1].length) lines.pop();
  return lines.map(line => line.map(writeRunHtml).join('')).join('<br>');
}
// 編集欄（contenteditable）の中身を runs にする。貼り付けや編集で入った余計な書式は落とし、
// 文字の色・背景の色・太字だけを残す
function writeRunsFromNode(root) {
  const runs = [];
  const walk = (n, st) => {
    if (n.nodeType === 3) { if (n.nodeValue) runs.push({ t: n.nodeValue.replace(/\u00a0/g, ' '), fg: st.fg, bg: st.bg, b: st.b }); return; }
    if (n.nodeType !== 1) return;
    const tag = n.tagName;
    if (tag === 'BR') { runs.push({ t: '\n', fg: st.fg, bg: st.bg, b: st.b }); return; }
    if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'META' || tag === 'TITLE') return;
    const isBlock = tag === 'DIV' || tag === 'P' || tag === 'LI';
    if (isBlock && runs.length && !runs[runs.length - 1].t.endsWith('\n')) runs.push({ t: '\n', fg: st.fg, bg: st.bg, b: st.b });
    const ns = Object.assign({}, st);
    if (tag === 'B' || tag === 'STRONG') ns.b = true;
    if (n.style) {
      if (n.style.color) ns.fg = writeNormColor(n.style.color);
      if (n.style.backgroundColor) ns.bg = writeNormColor(n.style.backgroundColor);
      const fw = n.style.fontWeight;
      if (fw) ns.b = fw === 'bold' || Number(fw) >= 600;
    }
    if (tag === 'FONT' && n.getAttribute('color')) ns.fg = writeNormColor(n.getAttribute('color'));
    n.childNodes.forEach(c => walk(c, ns));
  };
  root.childNodes.forEach(c => walk(c, { fg: '', bg: '', b: false }));
  return runs;
}
function writeCleanBodyElement(el) {
  return writeRunsToHtml(writeRunsFromNode(el));
}

// ---- 並び（分野 → 項目 → 論証） ----
function writeSubjectEntries(subject) {
  return entries.filter(e => (e.subject || 'その他') === subject);
}
// 分野・項目のまとまり。表に出る順（はじめて出てきた順）
function writeGroups(subject) {
  const cats = [];
  writeSubjectEntries(subject).forEach(e => {
    const catName = e.category || '';
    let cat = cats.find(c => c.cat === catName);
    if (!cat) { cat = { cat: catName, secs: [] }; cats.push(cat); }
    const secName = e.section || '';
    let sec = cat.secs.find(s => s.sec === secName);
    if (!sec) { sec = { sec: secName, items: [] }; cat.secs.push(sec); }
    sec.items.push(e);
  });
  return cats;
}
// entries の中の科目のまとまりを、表に出る順（分野→項目→論証）に並べ直す。
// 科目の論証は、その科目がはじめて出てくる位置にまとめる（ほかの科目の位置は変えない）
function writeNormalizeOrder(subject) {
  const ordered = [];
  writeGroups(subject).forEach(c => c.secs.forEach(s => s.items.forEach(e => ordered.push(e))));
  const first = entries.findIndex(e => (e.subject || 'その他') === subject);
  const rest = entries.filter(e => (e.subject || 'その他') !== subject);
  if (first < 0) { entries = rest.concat(ordered); return; }
  const before = entries.slice(0, first).filter(e => (e.subject || 'その他') !== subject);
  entries = before.concat(ordered, rest.slice(before.length));
}
function writeFindByTitle(title) {
  return entries.find(e => e.title === title) || null;
}
function writeUniqueTitle(base) {
  let t = base;
  let n = 2;
  while (entries.some(e => e.title === t)) t = base + n++;
  return t;
}
function writeUniqueName(base, used) {
  let t = base;
  let n = 2;
  while (used.includes(t)) t = base + n++;
  return t;
}
function writeNewEntry(subject, category, section) {
  const now = new Date().toISOString();
  const ent = {
    title: writeUniqueTitle(WRITE_NEW_TITLE), body: '', bodyHtml: '', year: '', yearLine: '', source: '',
    category: category || '', section: section || '', subject: subject, importance: 1, createdAt: now, editedAt: now
  };
  writeHistRecord(ent, 'new');
  return ent;
}
// 論証 ref のすぐ下に足す
function writeInsertAfter(ref, ent) {
  const i = entries.indexOf(ref);
  if (i < 0) entries.push(ent); else entries.splice(i + 1, 0, ent);
  writeNormalizeOrder(ent.subject);
}
// 分野・項目の最後に足す（その項目がまだ無ければ分野の最後、分野も無ければ科目の最後）
function writeAppendTo(ent) {
  const same = writeSubjectEntries(ent.subject);
  const inSec = same.filter(e => (e.category || '') === ent.category && (e.section || '') === ent.section);
  const inCat = same.filter(e => (e.category || '') === ent.category);
  const ref = inSec[inSec.length - 1] || inCat[inCat.length - 1] || same[same.length - 1];
  if (ref) entries.splice(entries.indexOf(ref) + 1, 0, ent); else entries.push(ent);
  writeNormalizeOrder(ent.subject);
}
// 同じ項目の中で1つ上・下と入れ替える。動かせたら true
function writeMoveWithinGroup(ent, dir) {
  const same = writeSubjectEntries(ent.subject).filter(e => (e.category || '') === (ent.category || '') && (e.section || '') === (ent.section || ''));
  const k = same.indexOf(ent);
  const other = same[dir < 0 ? k - 1 : k + 1];
  if (!other) return false;
  const i1 = entries.indexOf(ent), i2 = entries.indexOf(other);
  entries[i1] = other;
  entries[i2] = ent;
  return true;
}
function writeMoveToSection(ent, category, section) {
  entries.splice(entries.indexOf(ent), 1);
  ent.category = category;
  ent.section = section;
  writeAppendTo(ent);
}
function writeRenameSection(subject, category, oldName, newName) {
  writeSubjectEntries(subject).forEach(e => {
    if ((e.category || '') === category && (e.section || '') === oldName) { e.section = newName; e.editedAt = new Date().toISOString(); }
  });
  writeNormalizeOrder(subject);
}
function writeRenameCategory(subject, oldName, newName) {
  writeSubjectEntries(subject).forEach(e => {
    if ((e.category || '') === oldName) { e.category = newName; e.editedAt = new Date().toISOString(); }
  });
  writeNormalizeOrder(subject);
}
// 論点名の最初の「N条（のM）（K項）」の順。条文の無い論証は、直前の論証の後ろについていく
function writeArticleKey(title) {
  const m = String(title || '').replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
    .match(/(\d+)条(?:の(\d+))?(?:第?(\d+)項)?/);
  return m ? Number(m[1]) * 10000 + Number(m[2] || 0) * 100 + Number(m[3] || 0) : null;
}
// 項目ごとに条文の順に並べる。動いた論証の数を返す
function writeSortByArticle(subject) {
  let moved = 0;
  const ordered = [];
  writeGroups(subject).forEach(c => c.secs.forEach(s => {
    let prev = -1;
    const keyed = s.items.map((e, idx) => {
      const a = writeArticleKey(e.title);
      const key = a === null ? prev : a;
      prev = key;
      return { e: e, key: key, idx: idx };
    });
    keyed.sort((p, q) => p.key - q.key || p.idx - q.idx);
    keyed.forEach((p, i) => { if (p.idx !== i) moved++; ordered.push(p.e); });
  }));
  if (!moved) return 0;
  const first = entries.findIndex(e => (e.subject || 'その他') === subject);
  const rest = entries.filter(e => (e.subject || 'その他') !== subject);
  const before = entries.slice(0, first).filter(e => (e.subject || 'その他') !== subject);
  entries = before.concat(ordered, rest.slice(before.length));
  return moved;
}

// ---- 元に戻す（構成を変える操作だけ。この画面を開いている間） ----
function writePushUndo() {
  writeUndoStack.push({ subject: writeSubject, list: JSON.stringify(writeSubjectEntries(writeSubject)) });
  if (writeUndoStack.length > 30) writeUndoStack.shift();
}
function writePopUndo() {
  const snap = writeUndoStack.pop();
  if (!snap) return false;
  const list = JSON.parse(snap.list);
  const first = entries.findIndex(e => (e.subject || 'その他') === snap.subject);
  const rest = entries.filter(e => (e.subject || 'その他') !== snap.subject);
  if (first < 0) { entries = rest.concat(list); return true; }
  const before = entries.slice(0, first).filter(e => (e.subject || 'その他') !== snap.subject);
  entries = before.concat(list, rest.slice(before.length));
  return true;
}

// ---- 印刷・書き出しの中身 ----
function writePrintEntries(subject) {
  return writeSubjectEntries(subject).filter(e => {
    if (writeCatFilter !== 'all' && (e.category || '') !== writeCatFilter) return false;
    if (writePrintImportantOnly && (Number(e.importance) || 1) < 2) return false;
    if (writePrintExcludeMemorized && studyLog[e.title] && studyLog[e.title].memorized) return false;
    return true;
  });
}
function writeTitleLineHtml(e) {
  const year = writeYearHtml(writeEntryYearLine(e));
  return writeStarsHtml(e.importance) + escapeHtml(e.title)
    + (year ? '\u3000' + year : '')
    + (e.source ? '\u3000<span style="color:' + WRITE_SOURCE_COLOR + ';">' + escapeHtml(e.source) + '</span>' : '');
}
// 印刷の1まとまり（見出しは次の論証と一緒に送る）
function writePrintChunks(subject, list) {
  const chunks = [];
  let lastCat = null, lastSec = null;
  let head = '<div class="wpHead">' + escapeHtml(subject) + '</div>';
  list.forEach(e => {
    const cat = e.category || '', sec = e.section || '';
    // 項目のある論証のあとに項目の無い論証が来たら、分野の見出しをもう一度出す（前の項目の続きに見えないように）
    if (cat !== lastCat || (!sec && lastSec)) {
      if (cat) head += '<div class="wpHead">&lt;' + escapeHtml(cat) + '&gt;</div>';
      lastCat = cat;
      lastSec = null;
    }
    if (sec !== lastSec) {
      if (sec) head += '<div class="wpHead">【' + escapeHtml(sec) + '】</div>';
      lastSec = sec;
    }
    const lines = writeRunsToLines(writeHtmlToRuns(e.bodyHtml || escapeHtml(e.body || '')))
      .filter(l => l.length)
      .map(l => '<div class="wpLine">' + l.map(writeRunHtml).join('') + '</div>').join('');
    chunks.push('<div class="wpChunk">' + head + '<div class="wpTitle">' + writeTitleLineHtml(e) + '</div><div class="wpBody">' + lines + '</div></div>');
    head = '';
  });
  return chunks;
}

// ---- .docx に書き出す（「📥 データ」でそのまま取り込める形） ----
// 段落ごとの runs（core.js の extractEntries が読む形：{ text, color, bold, bg }）
function writeBuildParaRuns(subject, list) {
  const R = (text, color, bg) => ({ text: text, color: color || null, bold: true, bg: bg || null });
  const paras = [];
  const para = (runs, kind) => { const p = runs.slice(); p.kind = kind || ''; paras.push(p); };
  const blank = (kind) => para([], kind);
  para([R(subject)], 'head'); blank('head');
  let lastCat = null, lastSec = null;
  list.forEach(e => {
    const cat = e.category || '', sec = e.section || '';
    // 項目のある論証のあとに項目の無い論証が来たら、分野の行をもう一度入れる（取り込むと項目が外れる）
    if (cat !== lastCat || (!sec && lastSec)) {
      if (cat) { para([R('<' + cat + '>')], 'head'); blank('head'); }
      lastCat = cat;
      lastSec = null;
    }
    if (sec !== lastSec) {
      if (sec) { para([R('【' + sec + '】')], 'head'); blank('head'); }
      lastSec = sec;
    }
    const n = Math.max(1, Number(e.importance) || 1);
    const title = [R('★'.repeat(n), n >= 2 ? WRITE_STAR_COLOR_2 : WRITE_STAR_COLOR_1), R(e.title)];
    writeYearSegments(writeEntryYearLine(e)).forEach(seg => {
      title.push(R('\u3000'));
      seg.forEach((t, i) => title.push(R(t.text + (i < seg.length - 1 ? ',' : ''), t.color)));
    });
    if (e.source) { title.push(R('\u3000')); title.push(R(e.source, WRITE_SOURCE_COLOR)); }
    para(title, 'title');
    blank('title');
    const lines = writeRunsToLines(writeHtmlToRuns(e.bodyHtml || escapeHtml(e.body || ''))).filter(l => l.length);
    lines.forEach((l, i) => para([R('\u3000')].concat(l.map(r => R(r.t, r.fg, r.bg))), i < lines.length - 1 ? 'bodyMid' : 'body'));
    blank();
  });
  return paras;
}
function writeXmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function writeDocumentXml(paras) {
  const font = 'Zen Old Mincho';
  const runXml = r => '<w:r><w:rPr><w:rFonts w:ascii="' + font + '" w:hAnsi="' + font + '" w:eastAsia="' + font + '"/>'
    + (r.bold ? '<w:b/>' : '')
    + (sanitizeHexColor(r.color) ? '<w:color w:val="' + r.color.slice(1).toUpperCase() + '"/>' : '')
    + '<w:sz w:val="14"/><w:szCs w:val="14"/>'
    + (sanitizeHexColor(r.bg) ? '<w:shd w:val="clear" w:color="auto" w:fill="' + r.bg.slice(1).toUpperCase() + '"/>' : '')
    + '</w:rPr><w:t xml:space="preserve">' + writeXmlEscape(r.text) + '</w:t></w:r>';
  // 見出し・論点名・本文の途中の行は「次の段落と分離しない」、本文は「段落を分割しない」
  const pXml = p => '<w:p><w:pPr>'
    + (p.kind === 'head' || p.kind === 'title' || p.kind === 'bodyMid' ? '<w:keepNext/>' : '')
    + (p.kind === 'body' || p.kind === 'bodyMid' ? '<w:keepLines/>' : '')
    + '<w:spacing w:before="0" w:after="0" w:line="200" w:lineRule="exact"/></w:pPr>'
    + p.map(runXml).join('') + '</w:p>';
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + paras.map(pXml).join('')
    + '<w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>'
    + '<w:pgMar w:top="397" w:right="454" w:bottom="397" w:left="425" w:header="0" w:footer="0" w:gutter="0"/>'
    + '<w:cols w:num="2" w:sep="1" w:space="425"/></w:sectPr>'
    + '</w:body></w:document>';
}
async function writeExportDocx() {
  const subject = writeSubject;
  const list = writePrintEntries(subject);
  if (!list.length) { status.textContent = '書き出す論証がありません。'; return; }
  if (typeof JSZip === 'undefined') { status.textContent = '書き出しの部品が読み込めませんでした。'; return; }
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>');
  zip.file('word/document.xml', writeDocumentXml(writeBuildParaRuns(subject, list)));
  const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  const d = new Date();
  const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = subject + '_論証_' + ymd + '.docx';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  status.textContent = '📄 ' + subject + 'の論証' + list.length + '件を .docx に書き出しました。';
}

// ---- 画面 ----
function writeIsVisible() {
  const page = document.getElementById('writePage');
  return !!page && page.classList.contains('active');
}
function writeEditorHasFocus() {
  const ed = document.getElementById('writeEditor');
  return !!ed && ed.contains(document.activeElement);
}
// 同期などで論証が変わったとき（core.js の renderAll から）
function writeRefreshIfVisible() {
  if (!writeIsVisible()) return;
  if (writeEditorHasFocus()) { writeNeedsRender = true; return; }
  renderWritePage();
}
// ほかのタブへ移るとき（core.js のタブ切り替えから）：書きかけを保存し、ほかの画面を新しくする
function writeFlushOnLeave() {
  writeFlushBodies();
  if (writeChanged) {
    writeChanged = false;
    if (typeof renderAll === 'function') renderAll(true);
  }
}
function writeSubjectsForSelect() {
  const list = getUniqueSubjects();
  SUBJECT_ORDER.forEach(s => { if (!list.includes(s)) list.push(s); });
  return list;
}
function renderWritePage() {
  const page = document.getElementById('writePage');
  if (!page) return;
  writeNeedsRender = false;
  const subjects = writeSubjectsForSelect();
  if (!writeSubject || !subjects.includes(writeSubject)) {
    writeSubject = getUniqueSubjects().find(s => SUBJECT_ORDER.includes(s)) || getUniqueSubjects()[0] || subjects[0];
  }
  const subjSel = document.getElementById('writeSubjectSelect');
  subjSel.innerHTML = subjects.map(s => '<option value="' + escapeHtml(s) + '"' + (s === writeSubject ? ' selected' : '') + '>' + escapeHtml(s)
    + '（' + writeSubjectEntries(s).length + '）</option>').join('');
  const groups = writeGroups(writeSubject);
  if (writeCatFilter !== 'all' && !groups.some(g => g.cat === writeCatFilter)) writeCatFilter = 'all';
  const catSel = document.getElementById('writeCatSelect');
  catSel.innerHTML = '<option value="all">すべての分野</option>' + groups.map(g => '<option value="' + escapeHtml(g.cat) + '"'
    + (g.cat === writeCatFilter ? ' selected' : '') + '>' + escapeHtml(g.cat || '（分野なし）') + '</option>').join('');
  document.getElementById('writeUndoBtn').disabled = !writeUndoStack.length;
  document.getElementById('writeImportantOnlyChk').checked = writePrintImportantOnly;
  document.getElementById('writeExcludeMemorizedChk').checked = writePrintExcludeMemorized;
  renderWriteNotice();
  renderWriteEditor(groups);
  writeSchedulePreview(0);
  if (typeof renderWriteHistory === 'function') renderWriteHistory();
}
function renderWriteNotice() {
  const el = document.getElementById('writeNotice');
  const list = writeSubjectEntries(writeSubject);
  const old = list.filter(e => !e.editedAt && typeof e.yearLine !== 'string').length;
  el.innerHTML = old
    ? '<div class="writeNoticeBox">この科目は前の版で取り込んだので、【項目】の見出しと旧司の年度がまだ入っていません（' + old + '件）。'
      + '書き始める前に1回、いつものドキュメント（.docx）を「📥 データ」で取り込むと入ります。取り込みのあとは、ここで書いたものが正本です。</div>'
    : '';
}
function writeBlockHtml(e, group, allSecs) {
  const t = escapeHtml(e.title);
  const moveOpts = allSecs.filter(s => !(s.cat === group.cat && s.sec === group.sec))
    .map(s => '<option value="' + escapeHtml(JSON.stringify([s.cat, s.sec])) + '">' + escapeHtml((s.cat ? '<' + s.cat + '> ' : '') + (s.sec ? '【' + s.sec + '】' : '（項目なし）')) + 'へ</option>').join('');
  return '<article class="writeBlk" data-title="' + t + '">'
    + '<div class="writeHl"><button type="button" class="writeStar" data-a="star" title="重要度（押すと ★→★★→★★★→★）">' + writeStarsHtml(e.importance) + '</button>'
    + '<span class="writeTitle" contenteditable="true" data-f="title" data-ph="論点名">' + t + '</span>'
    + '<span class="writeYear" contenteditable="true" data-f="year" data-ph="年度（例 S48,新H28,予H23）">' + writeYearHtml(writeEntryYearLine(e)) + '</span>'
    + '<span class="writeSrc" contenteditable="true" data-f="source" data-ph="参照">' + escapeHtml(e.source || '') + '</span></div>'
    + '<div class="writeBody" contenteditable="true" data-f="body" data-ph="本文">' + (e.bodyHtml || escapeHtml(e.body || '')) + '</div>'
    + '<div class="writeActs"><button type="button" data-a="up">↑ 上へ</button><button type="button" data-a="down">↓ 下へ</button>'
    + '<button type="button" data-a="add">＋ 下に足す</button>'
    + (moveOpts ? '<select data-a="move" aria-label="ほかの項目へ移す"><option value="">項目を移す…</option>' + moveOpts + '</select>' : '')
    + '<button type="button" data-a="del">🗑 削除</button></div>'
    + '</article>';
}
function renderWriteEditor(groups) {
  const ed = document.getElementById('writeEditor');
  const allSecs = [];
  groups.forEach(g => g.secs.forEach(s => allSecs.push({ cat: g.cat, sec: s.sec })));
  const shown = groups.filter(g => writeCatFilter === 'all' || g.cat === writeCatFilter);
  let html = '<div class="writeSubjHead">' + escapeHtml(writeSubject) + '</div>';
  if (!groups.length) html += '<div class="writeEmpty">まだ論証がありません。下の「＋ 分野を足す」から書き始められます。</div>';
  shown.forEach(g => {
    html += '<div class="writeCat">&lt;<span contenteditable="true" class="writeCatName" data-cat="' + escapeHtml(g.cat) + '" data-ph="分野名">' + escapeHtml(g.cat) + '</span>&gt;</div>';
    g.secs.forEach(s => {
      const grp = { cat: g.cat, sec: s.sec };
      if (s.sec) html += '<div class="writeSec">【<span contenteditable="true" class="writeSecName" data-cat="' + escapeHtml(g.cat) + '" data-sec="' + escapeHtml(s.sec) + '" data-ph="項目名">' + escapeHtml(s.sec) + '</span>】</div>';
      else if (g.secs.length > 1) html += '<div class="writeSec writeSecNone">（項目なし）</div>';
      html += s.items.map(e => writeBlockHtml(e, grp, allSecs)).join('');
      html += '<button type="button" class="writeAdd" data-a="addEnd" data-cat="' + escapeHtml(g.cat) + '" data-sec="' + escapeHtml(s.sec) + '">＋ '
        + escapeHtml(s.sec ? '【' + s.sec + '】' : '<' + g.cat + '>') + 'の最後に論証を足す</button>';
    });
    html += '<button type="button" class="writeAdd writeAddSec" data-a="addSec" data-cat="' + escapeHtml(g.cat) + '">＋ &lt;' + escapeHtml(g.cat) + '&gt; に項目を足す</button>';
  });
  html += '<button type="button" class="writeAdd writeAddSec" data-a="addCat">＋ 分野を足す</button>';
  ed.innerHTML = html;
}
function writeFocusTitle(title, selectAll) {
  const blk = Array.from(document.querySelectorAll('#writeEditor .writeBlk')).find(b => b.dataset.title === title);
  if (!blk) return;
  blk.classList.add('writeFlash');
  setTimeout(() => blk.classList.remove('writeFlash'), 1000);
  const t = blk.querySelector('.writeTitle');
  t.focus();
  if (selectAll) { const sel = getSelection(); sel.removeAllRanges(); const r = document.createRange(); r.selectNodeContents(t); sel.addRange(r); }
  blk.scrollIntoView({ block: 'center' });
}
function writeFocusName(selector) {
  const el = document.querySelector(selector);
  if (!el) return;
  el.focus();
  const sel = getSelection(); sel.removeAllRanges(); const r = document.createRange(); r.selectNodeContents(el); sel.addRange(r);
  el.scrollIntoView({ block: 'center' });
}
function writeSaveAfterChange(rerender) {
  writeChanged = true;
  saveEntries();
  if (rerender) renderWritePage(); else { writeSchedulePreview(); writeHistScheduleRender(); }
}

// 本文：打つたびに保存（少し待ってから）
function writeCommitBody(el) {
  const blk = el.closest('.writeBlk');
  if (!blk) return;
  const ent = writeFindByTitle(blk.dataset.title);
  if (!ent) return;
  const html = writeCleanBodyElement(el);
  if (html === (ent.bodyHtml || '')) return;
  writeHistEdit(ent, () => {
    ent.bodyHtml = html;
    ent.body = bodyHtmlToPlainText(html);
    ent.editedAt = new Date().toISOString();
  });
  writeSaveAfterChange(false);
}
function writeFlushBodies() {
  writeBodyTimers.forEach((timer, el) => { clearTimeout(timer); writeCommitBody(el); });
  writeBodyTimers.clear();
}
function writeCommitField(el) {
  const blk = el.closest('.writeBlk');
  const ent = blk && writeFindByTitle(blk.dataset.title);
  if (!ent) return;
  const f = el.dataset.f;
  const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
  if (f === 'title') {
    if (!text || text === ent.title) { el.textContent = ent.title; return; }
    if (entries.some(e => e !== ent && e.title === text)) {
      el.textContent = ent.title;
      status.textContent = '⚠️ 「' + text + '」という論点名はもうあります。別の論点名にしてください。';
      return;
    }
    const oldTitle = ent.title;
    moveStudyLogToNewTitle(oldTitle, text);
    writeHistEdit(ent, () => {
      ent.title = text;
      ent.editedAt = new Date().toISOString();
    });
    blk.dataset.title = text;
    saveStudyLog();
    writeSaveAfterChange(false);
    return;
  }
  if (f === 'year') {
    const line = text.replace(/ /g, '\u3000');
    if (line !== writeEntryYearLine(ent)) {
      writeHistEdit(ent, () => {
        ent.yearLine = line;
        ent.year = writeYearStrFromLine(line);
        ent.editedAt = new Date().toISOString();
      });
      writeSaveAfterChange(false);
    }
    el.innerHTML = writeYearHtml(writeEntryYearLine(ent));
    return;
  }
  if (f === 'source') {
    if (text !== (ent.source || '')) {
      writeHistEdit(ent, () => {
        ent.source = text;
        ent.editedAt = new Date().toISOString();
      });
      writeSaveAfterChange(false);
    }
    el.textContent = ent.source || '';
  }
}
function writeCommitHeading(el) {
  const text = (el.textContent || '').replace(/[<>＜＞【】]/g, '').replace(/\s+/g, ' ').trim();
  if (el.classList.contains('writeCatName')) {
    const old = el.dataset.cat;
    if (!text || text === old) { el.textContent = old; return; }
    writePushUndo();
    writeRenameCategory(writeSubject, old, text);
    if (writeCatFilter === old) writeCatFilter = text;
    writeSaveAfterChange(true);
  } else {
    const old = el.dataset.sec;
    if (!text || text === old) { el.textContent = old; return; }
    writePushUndo();
    writeRenameSection(writeSubject, el.dataset.cat, old, text);
    writeSaveAfterChange(true);
  }
}

// ---- 色 ----
function writeApplyColor(kind, color) {
  const saved = writeSavedRange;
  if (!saved || !document.contains(saved.host)) {
    status.textContent = '本文の中で、色を付けたい文字を選んでから押してください。';
    return;
  }
  saved.host.focus();
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(saved.range);
  document.execCommand('styleWithCSS', false, true);
  if (kind === 'fg') document.execCommand('foreColor', false, color || '#000000');
  else document.execCommand('hiliteColor', false, color || 'transparent');
  writeCommitBody(saved.host);
}
function renderWriteColorTools() {
  const fg = document.getElementById('writeFgColors');
  const bg = document.getElementById('writeBgColors');
  if (!fg || !bg || fg.dataset.ready) return;
  fg.dataset.ready = '1';
  fg.innerHTML = '<span class="writeToolLabel">文字</span>' + WRITE_FG_COLORS.map(([c, n]) =>
    '<button type="button" class="writeSwatch" data-k="fg" data-c="' + c + '" title="' + n + '" aria-label="文字の色：' + n + '" style="color:' + c + ';">あ</button>').join('')
    + '<label class="writeSwatch writeSwatchFree" title="ほかの色"><input type="color" data-k="fg" value="#ff00ff" aria-label="文字のほかの色">ほか</label>';
  bg.innerHTML = '<span class="writeToolLabel">背景</span>' + WRITE_BG_COLORS.map(([c, n]) =>
    '<button type="button" class="writeSwatch writeSwatchBg" data-k="bg" data-c="' + c + '" title="' + n + '" aria-label="背景の色：' + n + '" style="background:' + (c || '#fff') + ';">' + (c ? 'あ' : '✕') + '</button>').join('')
    + '<label class="writeSwatch writeSwatchFree" title="ほかの色"><input type="color" data-k="bg" value="#ffff00" aria-label="背景のほかの色">ほか</label>';
}

// ---- 印刷の見本・印刷 ----
function writeSchedulePreview(delay) {
  clearTimeout(writePreviewTimer);
  writePreviewTimer = setTimeout(renderWritePreview, delay == null ? 700 : delay);
}
function writePreviewShown() {
  const wrap = document.getElementById('writeWrap');
  const pane = document.getElementById('writePreviewPane');
  return writeIsVisible() && !!pane && !!wrap && pane.offsetParent !== null;
}
function writeNewPrintPage(root) {
  const wrap = document.createElement('div');
  wrap.className = 'wpPageWrap';
  wrap.innerHTML = '<div class="wpPage"><div class="wpCols"></div><div class="wpNo"></div></div>';
  root.appendChild(wrap);
  return wrap.querySelector('.wpCols');
}
// 見本のページを作る。論証が段に収まらなければ（右に3つ目の段ができたら）次のページへ送る
function writeBuildPages(root, chunks) {
  root.innerHTML = '';
  let cols = writeNewPrintPage(root);
  chunks.forEach(h => {
    cols.insertAdjacentHTML('beforeend', h);
    if (cols.scrollWidth > cols.clientWidth + 2 && cols.children.length > 1) {
      const last = cols.lastElementChild;
      last.remove();
      cols = writeNewPrintPage(root);
      cols.appendChild(last);
    }
  });
  const pages = root.querySelectorAll('.wpPageWrap');
  pages.forEach((p, i) => { p.querySelector('.wpNo').textContent = (i + 1) + ' / ' + pages.length; });
  return pages.length;
}
function writeFitPreview() {
  const root = document.getElementById('writePreview');
  if (!root) return;
  const first = root.querySelector('.wpPage');
  if (!first) return;
  const s = root.clientWidth / first.offsetWidth;
  root.querySelectorAll('.wpPageWrap').forEach(w => {
    w.style.height = (first.offsetHeight * s) + 'px';
    w.querySelector('.wpPage').style.transform = 'scale(' + s + ')';
  });
}
function renderWritePreview() {
  if (!writePreviewShown()) return;
  const root = document.getElementById('writePreview');
  const list = writePrintEntries(writeSubject);
  const count = list.length ? writeBuildPages(root, writePrintChunks(writeSubject, list)) : 0;
  if (!list.length) root.innerHTML = '<div class="writeEmpty">印刷する論証がありません。</div>';
  document.getElementById('writePageCount').textContent = count ? count + 'ページ・' + list.length + '件' : '';
  writeFitPreview();
}
function writePrint() {
  writeFlushBodies();
  const list = writePrintEntries(writeSubject);
  if (!list.length) { status.textContent = '印刷する論証がありません。'; return; }
  let root = document.getElementById('writePrintRoot');
  if (!root) { root = document.createElement('div'); root.id = 'writePrintRoot'; document.body.appendChild(root); }
  document.body.classList.add('writePrinting');
  writeBuildPages(root, writePrintChunks(writeSubject, list));
  const cleanup = () => { document.body.classList.remove('writePrinting'); root.innerHTML = ''; window.removeEventListener('afterprint', cleanup); };
  window.addEventListener('afterprint', cleanup);
  window.print();
}

// ---- 操作 ----
function writeHandleAction(btn) {
  const a = btn.dataset.a;
  const blk = btn.closest('.writeBlk');
  const ent = blk ? writeFindByTitle(blk.dataset.title) : null;
  if (a === 'star' && ent) {
    writeHistEdit(ent, () => {
      ent.importance = (Math.max(1, Number(ent.importance) || 1) % 3) + 1;
      ent.editedAt = new Date().toISOString();
    });
    btn.innerHTML = writeStarsHtml(ent.importance);
    writeSaveAfterChange(false);
    return;
  }
  if ((a === 'up' || a === 'down') && ent) {
    writePushUndo();
    if (!writeMoveWithinGroup(ent, a === 'up' ? -1 : 1)) {
      writeUndoStack.pop();
      status.textContent = a === 'up' ? 'この項目のいちばん上です。' : 'この項目のいちばん下です。';
      return;
    }
    writeSaveAfterChange(true);
    writeFocusTitle(ent.title, false);
    return;
  }
  if (a === 'add' && ent) {
    writePushUndo();
    const n = writeNewEntry(writeSubject, ent.category || '', ent.section || '');
    writeInsertAfter(ent, n);
    writeSaveAfterChange(true);
    writeFocusTitle(n.title, true);
    status.textContent = '「' + ent.title + '」の下に1つ足しました。論点名から書いてください。';
    return;
  }
  if (a === 'addEnd') {
    writePushUndo();
    const n = writeNewEntry(writeSubject, btn.dataset.cat, btn.dataset.sec);
    writeAppendTo(n);
    writeSaveAfterChange(true);
    writeFocusTitle(n.title, true);
    return;
  }
  if (a === 'addSec') {
    writePushUndo();
    const cat = btn.dataset.cat;
    const used = writeSubjectEntries(writeSubject).filter(e => (e.category || '') === cat).map(e => e.section || '');
    const name = writeUniqueName(WRITE_NEW_SECTION, used);
    const n = writeNewEntry(writeSubject, cat, name);
    writeAppendTo(n);
    writeSaveAfterChange(true);
    writeFocusName('#writeEditor .writeSecName[data-sec="' + CSS.escape(name) + '"][data-cat="' + CSS.escape(cat) + '"]');
    return;
  }
  if (a === 'addCat') {
    writePushUndo();
    const used = writeSubjectEntries(writeSubject).map(e => e.category || '');
    const name = writeUniqueName(WRITE_NEW_CATEGORY, used);
    const n = writeNewEntry(writeSubject, name, '');
    writeAppendTo(n);
    writeCatFilter = 'all';
    writeSaveAfterChange(true);
    writeFocusName('#writeEditor .writeCatName[data-cat="' + CSS.escape(name) + '"]');
    return;
  }
  if (a === 'del' && ent) {
    writePushUndo();
    if (!deleteEntryConfirmed(ent)) { writeUndoStack.pop(); return; }
    writeSaveAfterChange(true);
    status.textContent = '🗑 「' + ent.title + '」を削除しました（「元に戻す」で戻せます。学習記録は残っています）。';
  }
}

function writeInitEvents() {
  const ed = document.getElementById('writeEditor');
  if (!ed || ed.dataset.ready) return;
  ed.dataset.ready = '1';
  ed.addEventListener('input', e => {
    const t = e.target;
    if (t.dataset && t.dataset.f === 'body') {
      clearTimeout(writeBodyTimers.get(t));
      writeBodyTimers.set(t, setTimeout(() => { writeBodyTimers.delete(t); writeCommitBody(t); }, 800));
    }
  });
  ed.addEventListener('keydown', e => {
    const t = e.target;
    const single = (t.dataset && (t.dataset.f === 'title' || t.dataset.f === 'year' || t.dataset.f === 'source')) || t.classList.contains('writeCatName') || t.classList.contains('writeSecName');
    if (e.key === 'Enter' && single && !e.isComposing) {
      e.preventDefault();
      const blk = t.closest('.writeBlk');
      if (blk) blk.querySelector('.writeBody').focus(); else t.blur();
    }
  });
  ed.addEventListener('paste', e => {
    const t = e.target.closest('[contenteditable]');
    if (!t) return;
    e.preventDefault();
    if (t.dataset.f === 'body') {
      // ドキュメントから貼ったときは、文字の色・背景の色を残す
      const html = e.clipboardData.getData('text/html');
      if (html) {
        const tmp = document.createElement('div');
        tmp.innerHTML = html;
        document.execCommand('insertHTML', false, writeRunsToHtml(writeRunsFromNode(tmp)));
      } else {
        document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
      }
      return;
    }
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain').replace(/\s*\n\s*/g, ' '));
  });
  ed.addEventListener('focusout', e => {
    const t = e.target;
    if (t.dataset && t.dataset.f === 'body') {
      clearTimeout(writeBodyTimers.get(t));
      writeBodyTimers.delete(t);
      // 保存だけする。欄の中身は書き直さない（iPad で色のボタンを押すと欄から出たことになり、
      // 書き直すと選んだ範囲が消えて色を付けられなくなるため）
      writeCommitBody(t);
    } else if (t.dataset && t.dataset.f) {
      writeCommitField(t);
    } else if (t.classList && (t.classList.contains('writeCatName') || t.classList.contains('writeSecName'))) {
      writeCommitHeading(t);
      return;
    }
    if (writeNeedsRender && !(e.relatedTarget && ed.contains(e.relatedTarget))) setTimeout(() => { if (!writeEditorHasFocus()) renderWritePage(); }, 0);
  });
  ed.addEventListener('click', e => {
    const btn = e.target.closest('button[data-a]');
    if (btn) writeHandleAction(btn);
  });
  ed.addEventListener('change', e => {
    const s = e.target;
    if (s.dataset.a !== 'move' || !s.value) return;
    const ent = writeFindByTitle(s.closest('.writeBlk').dataset.title);
    if (!ent) return;
    const [cat, sec] = JSON.parse(s.value);
    writePushUndo();
    writeMoveToSection(ent, cat, sec);
    ent.editedAt = new Date().toISOString();
    writeSaveAfterChange(true);
    writeFocusTitle(ent.title, false);
    status.textContent = (sec ? '【' + sec + '】' : '<' + cat + '>') + 'の最後へ移しました。';
  });
  // 本文で選んだ範囲を覚えておく（色を選ぶ画面に移っても、その範囲に色を付けるため）
  document.addEventListener('selectionchange', () => {
    if (!writeIsVisible()) return;
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const r = sel.getRangeAt(0);
    const node = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
    const host = node && node.closest ? node.closest('#writeEditor .writeBody') : null;
    if (host && !r.collapsed) writeSavedRange = { range: r.cloneRange(), host: host };
  });
  const tools = document.getElementById('writeTools');
  tools.addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
  tools.addEventListener('click', e => {
    const b = e.target.closest('button[data-k]');
    if (b) writeApplyColor(b.dataset.k, b.dataset.c);
  });
  tools.addEventListener('change', e => {
    const i = e.target.closest('input[type=color]');
    if (i) writeApplyColor(i.dataset.k, i.value);
  });
  document.getElementById('writeSubjectSelect').addEventListener('change', e => {
    writeFlushBodies();
    writeSubject = e.target.value;
    writeCatFilter = 'all';
    writeUndoStack = [];
    renderWritePage();
  });
  document.getElementById('writeCatSelect').addEventListener('change', e => {
    writeFlushBodies();
    writeCatFilter = e.target.value;
    renderWritePage();
  });
  document.getElementById('writeSortBtn').addEventListener('click', () => {
    writeFlushBodies();
    writePushUndo();
    const moved = writeSortByArticle(writeSubject);
    if (!moved) { writeUndoStack.pop(); status.textContent = 'もう条文の順になっています。'; return; }
    writeSaveAfterChange(true);
    status.textContent = '項目ごとに条文の順に並べ替えました（' + moved + '件が動きました。「元に戻す」で戻せます）。';
  });
  document.getElementById('writeUndoBtn').addEventListener('click', () => {
    writeFlushBodies();
    const beforeList = writeSubjectEntries(writeSubject).map(e => JSON.parse(JSON.stringify(e)));
    if (!writePopUndo()) return;
    writeHistAfterUndo(beforeList, writeSubject);
    writeSaveAfterChange(true);
    status.textContent = '1つ前に戻しました。';
  });
  document.getElementById('writePrintBtn').addEventListener('click', writePrint);
  document.getElementById('writeDocxBtn').addEventListener('click', () => { writeFlushBodies(); writeExportDocx(); });
  document.getElementById('writeImportantOnlyChk').addEventListener('change', e => { writePrintImportantOnly = e.target.checked; writeSchedulePreview(0); });
  document.getElementById('writeExcludeMemorizedChk').addEventListener('change', e => { writePrintExcludeMemorized = e.target.checked; writeSchedulePreview(0); });
  // 押したときに書く欄からフォーカスが外れると、論証の下のボタンが消えて画面が縮み、押した所がずれる（v35.1）
  document.getElementById('writeViewSwitch').addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
  document.querySelectorAll('#writeViewSwitch button').forEach(b => b.addEventListener('click', () => {
    const wrap = document.getElementById('writeWrap');
    wrap.classList.toggle('writeShowPreview', b.dataset.view === 'preview');
    document.querySelectorAll('#writeViewSwitch button').forEach(x => x.classList.toggle('active', x === b));
    if (b.dataset.view === 'preview') { writeFlushBodies(); writeSchedulePreview(0); }
  }));
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => writeFitPreview());
    ro.observe(document.getElementById('writePreview'));
  }
}
if (typeof document !== 'undefined' && document.getElementById('writePage') && document.getElementById('writePage').querySelector) {
  renderWriteColorTools();
  writeInitEvents();
}
/* ▲▲▲ 「✍️ 書く」ここまで ▲▲▲ */
