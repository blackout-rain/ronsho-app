/* ▼▼▼ 過去問の資料（問題・出題趣旨・採点実感）v32.0〜 ▼▼▼
   法務省ウェブサイトのPDFから抜き出した文（data/exam/*.json、作り方は tools/exam-fetch/build.py）を、
   「📝 過去問ログ」タブの中で年度・科目ごとに読めるようにする。
   ・入口：年度×科目の表のマスを長押し（右クリック）→ 下から資料のボタン（案1）／表の上の「📄 資料」
   ・読む画面：問題／出題趣旨／採点実感をタブで切り替え（案3）、広い画面では3列に並べる（案4）
   ・採点実感の文に色を付ける（良い例＝緑、注意点＝赤）（案5）
   ・論証の「出題年」が同じ年度・科目の論証を並べる。頻出論点ランキングの年度からも開ける（案7）
   ・「✍ 解く」でタイマー → 書き終えるまで趣旨・実感は閉じたまま → 書き終えたら解答ログに記録（案8）
   ・読んだ印（ronshoExamReadV1、同期・バックアップ対象）と年度ごとの進み具合（案10）
   データは開いた年度の分だけ取得し、端末（IndexedDB ronshoExamDocsDB）に控えを残すので、
   一度開いた年度はオフラインでも読める。控えは再取得できるので同期・バックアップの対象外。
   出典：法務省ウェブサイト（公共データ利用規約 PDL1.0）。各資料の下に元のページを表示する。 */
const EXAM_DOCS_BASE = 'data/exam/';
const EXAM_DOCS_DB_NAME = 'ronshoExamDocsDB';
const EXAM_READ_KEY = 'ronshoExamReadV1';
const EXAM_PRACTICE_KEY = 'ronshoExamPracticeV1';
const EXAM_DOCS_VIEW_KEY = 'ronshoExamDocsViewV1';
const EXAM_DOCS_KINDS = [
  { id: 'mondai', label: '問題', icon: '📄', mark: 'm' },
  { id: 'shushi', label: '出題趣旨', icon: '🎯', mark: 's' },
  { id: 'jikkan', label: '採点実感', icon: '✍', mark: 'j' }
];
// アプリの種別名（過去問ログの「新司法試験」「予備試験」）→ データのファイル名の頭
const EXAM_DOCS_EXAM_CODE = { '新司法試験': 'shiho', '予備試験': 'yobi' };
const EXAM_DOCS_REIWA_MIN = 1;

function examDocsKind(id) { return EXAM_DOCS_KINDS.find(k => k.id === id) || EXAM_DOCS_KINDS[0]; }
function examDocsCode(examType) { return EXAM_DOCS_EXAM_CODE[examType] || 'shiho'; }
function examDocsFileName(examType, year) { return examDocsCode(examType) + '-R' + year + '.json'; }
function examDocsYearLabel(year) { return year === 1 ? '令和元年' : '令和' + year + '年'; }
function examDocsSubjects() {
  return typeof PAST_EXAM_MATRIX_SUBJECTS !== 'undefined' ? PAST_EXAM_MATRIX_SUBJECTS.map(s => s.name)
    : ['憲法', '民法', '刑法', '行政法', '商法', '民事訴訟法', '刑事訴訟法', '労働法', '実務基礎民事', '実務基礎刑事'];
}
// その試験・年度にその科目があるか（過去問ログの表と同じ決まり：実務基礎は予備試験だけ、
// 予備試験の労働法は令和4年から）
function examDocsSubjectApplies(examType, subject, year) {
  if (typeof pastMatrixApplicable === 'function') return pastMatrixApplicable(examType, subject, { era: 'R', num: year });
  if ((subject === '実務基礎民事' || subject === '実務基礎刑事') && examType !== '予備試験') return false;
  if (subject === '労働法' && examType === '予備試験') return year >= 4;
  return true;
}
function examDocsMaxYear() {
  return typeof pastMatrixMaxReiwaYear === 'function' ? pastMatrixMaxReiwaYear() : Math.max(8, new Date().getFullYear() - 2018);
}

// --- 文の見た目 ---
// 段落が見出し（〔第１問〕・［労働法］・【事例】・「１　出題の趣旨」など）かどうか
function examDocsIsHeading(p) {
  const s = String(p || '');
  if (s.length > 48) return false;
  if (/[。]$/.test(s)) return false;
  return /^(〔[^〕]*〕|［[^］]*］|\[[^\]]*\]|【[^】]*】|（[^）]{1,20}）$|[0-9０-９]{1,2}[　\s．.]|第[0-9０-９一二三四五六七八九十]+[　\s]|[⑴-⒇]|\([0-9０-９]+\)|（[0-9０-９]+）)/.test(s);
}
// 「。」で文に分ける（「。」は前の文に付けたまま）。括弧の中の「。」でも切るが、色付けの単位としては十分
function examDocsSplitSentences(p) {
  const out = [];
  const re = /[^。]*。|[^。]+$/g;
  let m;
  const s = String(p || '');
  while ((m = re.exec(s)) !== null) {
    if (m[0] === '') break;
    out.push(m[0]);
  }
  return out;
}
// 採点実感の文の色分け（案5）。言い回しだけで判定するので、外れることもある
const EXAM_DOCS_BAD_RE = /(不十分|不正確|不適切|不明確|不明瞭|誤り|誤って|誤解|誤った|欠く|欠いて|欠ける|乏しい|残念|散見|目立った|目に付いた|少なくなか|少なからず|できていない|できていなかった|論じていない|論じられていない|触れていない|触れられていない|言及していない|言及がない|検討していない|検討されていない|示していない|示されていない|理解していない|意識していない|見られなかった|見当たらなかった|ほとんどなかった|ほとんど見られ|混同|看過|曖昧|安易|羅列|途中答案|時間切れ|物足りな|疑問がある|問題がある|留意すべき|注意すべき|すべきでない|避けるべき|書き写|写しただけ|丸写し|一定数見られ|相当数見られ|多数見られ|まま結論)/;
// 良い例：はっきり褒めている言い回しはそれだけで緑。「的確に」「正確に」のような言葉は、
// 採点方針の説明（「〜を的確に行うことができるかを問う」）にも出てくるので、「答案」の話をしている文だけ緑にする
const EXAM_DOCS_GOOD_STRONG_RE = /(よく書けて|良く書けて|よくできて|良くできて|高く評価|高い評価|好印象|良好な答案|優秀な答案|良い答案|優れた答案|評価できる|好ましい|出来が良|出来は良)/;
const EXAM_DOCS_GOOD_SOFT_RE = /(的確に(論|指摘|検討|分析|示|理解|把握)|正確に(論|理解|指摘|把握|示)|適切に(論|指摘|検討|分析|示|理解|把握)|十分に(論|検討)|説得的|丁寧に(論|検討|分析)|充実した論述)/;
function examDocsClassifySentence(s) {
  const t = String(s || '');
  if (EXAM_DOCS_BAD_RE.test(t)) return 'bad';
  if (EXAM_DOCS_GOOD_STRONG_RE.test(t)) return 'good';
  if (EXAM_DOCS_GOOD_SOFT_RE.test(t) && /答案/.test(t)) return 'good';
  return '';
}
// 文の色を決める（v34.7〜）。ctx（js/exam-hl.js の examHlContext）があれば、
// 手で直した文 ＞ 学んだ言い回し ＞ 自動 の順。返す形：{ c: 'good'|'bad'|'', src: 'fix'|'learn'|'auto', fix: 手で直した色 }
function examDocsSentenceKind(s, ctx) {
  if (ctx) {
    const key = String(s || '').trim();
    const rec = ctx.fixes && key && Object.prototype.hasOwnProperty.call(ctx.fixes, key) ? ctx.fixes[key] : null;
    if (rec && (rec.c === 'good' || rec.c === 'bad' || rec.c === 'none')) return { c: rec.c === 'none' ? '' : rec.c, src: 'fix', fix: rec.c };
    if (ctx.model && typeof examHlPredict === 'function') {
      const l = examHlPredict(ctx.model, s);
      if (l) return { c: l === 'none' ? '' : l, src: 'learn', learn: l };
    }
  }
  return { c: examDocsClassifySentence(s), src: 'auto' };
}
// 文の一部だけを手で直したところ（v34.8〜、js/exam-hl.js の examHlSetPart）も入れて、文を色ごとの切れ目に分ける。
// 返す形：[{ a, b: 文の中の位置, k: examDocsSentenceKind と同じ形 }]。一部の直しが無ければ文全体の1つだけ（今までと同じ）。
// 直したところの位置は「前後の空白を除いた文」の中の位置。c: 'auto' は「文全体を直した色をここだけ外す（学習・自動に戻す）」
function examDocsSentencePieces(s, ctx) {
  const str = String(s || '');
  const k = examDocsSentenceKind(str, ctx);
  const key = str.trim();
  const rec = ctx && ctx.fixes && key && Object.prototype.hasOwnProperty.call(ctx.fixes, key) ? ctx.fixes[key] : null;
  const parts = rec && Array.isArray(rec.parts)
    ? rec.parts.filter(x => x && Number.isInteger(x.s) && Number.isInteger(x.e) && x.s >= 0 && x.e > x.s && ['good', 'bad', 'none', 'auto'].includes(x.c))
      .slice().sort((x, y) => x.s - y.s || x.e - y.e)
    : [];
  if (parts.length === 0) return [{ a: 0, b: str.length, k: k }];
  const lead = str.indexOf(key);
  let noFix = null;
  const autoKind = () => noFix || (noFix = examDocsSentenceKind(str, Object.assign({}, ctx, { fixes: {} })));
  const out = [];
  let pos = 0;
  parts.forEach(x => {
    const a = Math.max(pos, lead + Math.min(x.s, key.length));
    const b = lead + Math.min(x.e, key.length);
    if (b <= a) return;
    if (a > pos) out.push({ a: pos, b: a, k: k });
    out.push({ a: a, b: b, k: x.c === 'auto' ? autoKind() : { c: x.c === 'none' ? '' : x.c, src: 'fix', fix: x.c, part: true } });
    pos = b;
  });
  if (pos < str.length) out.push({ a: pos, b: str.length, k: k });
  return out;
}
// 文に付いている色（空白だけの切れ目は数えない）
function examDocsSentenceColors(s, ctx) {
  const str = String(s || '');
  const out = [];
  examDocsSentencePieces(str, ctx).forEach(pc => {
    if (pc.k.c && !out.includes(pc.k.c) && str.slice(pc.a, pc.b).trim()) out.push(pc.k.c);
  });
  return out;
}
function examDocsParagraphClass(p, ctx) {
  const kinds = [];
  examDocsSplitSentences(p).forEach(s => examDocsSentenceColors(s, ctx).forEach(c => kinds.push(c)));
  return { bad: kinds.includes('bad'), good: kinds.includes('good') };
}
// 文1つ分のHTML（一部だけ直したところがあれば、切れ目ごとに印を付ける）。a：段落の中の文の始まり
function examDocsSentencePiecesHtml(s, a, slice, si, ctx) {
  return examDocsSentencePieces(s, ctx).map(pc => examDocsSentenceHtml(slice(a + pc.a, a + pc.b), pc.k, si, ctx)).join('');
}
// 1つの文の色の印。自動の色は今までどおり class="examHlGood" / "examHlBad" だけ。
// 手で直した文は examHlFix、学んだ言い回しで決めた文は examHlLearn を足す（下線で見分ける）。
// 色なしに直した文・切れ目には下線を付けない（手直しの最中も。v34.12）。
// 手直しの最中（ctx.edit）は、色の無い文も含めて文ごとに data-si（段落の中の文の番号）を付け、押せるようにする
function examDocsSentenceHtml(inner, k, si, ctx) {
  const edit = !!(ctx && ctx.edit);
  const cls = [];
  if (k.c === 'bad') cls.push('examHlBad');
  else if (k.c === 'good') cls.push('examHlGood');
  if (k.src === 'fix' && k.c) cls.push('examHlFix');
  else if (k.src === 'learn' && k.c) cls.push('examHlLearn');
  if (edit) cls.push('examHlS');
  if (cls.length === 0) return inner;
  return '<span class="' + cls.join(' ') + '"' + (edit ? ' data-si="' + si + '"' : '') + '>' + inner + '</span>';
}
// 段落の頭を1字下げるか（v34.0）。ふつうの文で始まる段落だけ下げ、
// 「（１）」「ア　」「１　」「⑴」「・」「〔設問〕」「弁護士Ｄ：」のような、番号・記号・括弧・話し手で始まる段落は下げない。
// 「「優秀」に該当する答案は…」のように「 で始まる文は、ふつうの文として下げる
// 括弧（「 『 は除く）・数字・①⑴⒈Ⅰ・漢数字の番号（「一　」）・「第１」・1字の記号（「ア　」「Ａ　」）・記号・
// 話し手（「弁護士Ｄ：」「甲：」）・すでに空白で始まるもの
const EXAM_DOCS_NO_INDENT_RE = /^(?:[（(［\[〔【｛{〈《＜<]|[0-9０-９]|[①-⓿❶-➓Ⅰ-ⅿ]|[一二三四五六七八九十]+[\s　、，．.）)～〜]|第[0-9０-９一二三四五六七八九十]+|[ァ-ヶｦ-ﾝＡ-Ｚａ-ｚA-Za-z][\s　．.）)～〜]|[・○〇●◯◎■□◆◇▲△▼▽★☆※＊*→⇒－―—\-•▶➢]|[^\s　。、，．「」（）()]{1,8}[：:]|[\s　])/;
function examDocsParaIndent(p) {
  const s = String(p || '');
  if (!s || examDocsIsHeading(s)) return false;
  return !EXAM_DOCS_NO_INDENT_RE.test(s);
}
// 1つの段落をHTMLにする。hl が真なら文ごとに色を付ける
// pi：段落の番号（出題趣旨で指摘された条文・判例の一覧から、その段落へ飛ぶため・マーカーの位置のため）
// marks：この段落のマーカー（js/exam-marks.js の examMarksByPara の1段落分。重ならない・並べ済み）
// ctx：色分けの手直し・学習（examDocsSentenceKind）。無ければ自動の色分けだけ
function examDocsParaHtml(p, hl, pi, marks, ctx) {
  const at = pi == null ? '' : ' data-pi="' + pi + '"';
  const text = String(p == null ? '' : p);
  const mk = Array.isArray(marks) && marks.length > 0 && typeof examMarksSliceHtml === 'function' ? marks : null;
  const slice = (a, b) => mk ? examMarksSliceHtml(text, a, b, mk) : escapeHtml(text.slice(a, b));
  if (examDocsIsHeading(text)) return '<p class="examDocH"' + at + '>' + slice(0, text.length) + '</p>';
  const cls = examDocsParaIndent(text) ? ' class="examDocIndent"' : '';
  if (!hl) return '<p' + cls + at + '>' + slice(0, text.length) + '</p>';
  let pos = 0;
  const html = examDocsSplitSentences(text).map((s, si) => {
    const a = pos;
    pos += s.length;
    return examDocsSentencePiecesHtml(s, a, slice, si, ctx);
  }).join('');
  return '<p' + cls + at + '>' + html + '</p>';
}
// 表のマス1つ分の段落（見出し・字下げの見た目は付けない。マスの中の改行 \n は CSS の pre-wrap でそのまま改行）
function examDocsCellHtml(p, hl, pi, marks, ctx) {
  const text = String(p == null ? '' : p);
  const mk = Array.isArray(marks) && marks.length > 0 && typeof examMarksSliceHtml === 'function' ? marks : null;
  const slice = (a, b) => mk ? examMarksSliceHtml(text, a, b, mk) : escapeHtml(text.slice(a, b));
  if (!hl) return '<p data-pi="' + pi + '">' + slice(0, text.length) + '</p>';
  let pos = 0;
  return '<p data-pi="' + pi + '">' + examDocsSplitSentences(text).map((s, si) => {
    const a = pos;
    pos += s.length;
    return examDocsSentencePiecesHtml(s, a, slice, si, ctx);
  }).join('') + '</p>';
}
// 資料の表（v34.6〜、tools/exam-fetch/build.py）。t = { at, rows, cols, cells: [[行, 列, 行の数, 列の数], ...] }。
// cells の k 番目のマスの文は paras[t.at + k]。正しくない形なら null（ふつうの段落として並べる）
function examDocsTableValid(t, n) {
  if (!t || !Number.isInteger(t.at) || t.at < 0 || !Number.isInteger(t.rows) || t.rows < 1 || !Number.isInteger(t.cols) || t.cols < 1) return false;
  if (!Array.isArray(t.cells) || t.cells.length === 0 || t.at + t.cells.length > n) return false;
  return t.cells.every(c => Array.isArray(c) && c.length === 4 && c.every(v => Number.isInteger(v))
    && c[0] >= 0 && c[1] >= 0 && c[2] >= 1 && c[3] >= 1 && c[0] + c[2] <= t.rows && c[1] + c[3] <= t.cols);
}
function examDocsTableHtml(paras, t, hl, marks, ctx) {
  const byRow = [];
  t.cells.forEach((c, k) => { (byRow[c[0]] = byRow[c[0]] || []).push({ c: c, pi: t.at + k }); });
  let html = '<div class="examDocTableWrap"><table class="examDocTable"><tbody>';
  for (let r = 0; r < t.rows; r++) {
    html += '<tr>' + (byRow[r] || []).sort((a, b) => a.c[1] - b.c[1]).map(x =>
      '<td' + (x.c[2] > 1 ? ' rowspan="' + x.c[2] + '"' : '') + (x.c[3] > 1 ? ' colspan="' + x.c[3] + '"' : '') + '>'
      + examDocsCellHtml(paras[x.pi], hl, x.pi, marks ? marks[x.pi] : null, ctx) + '</td>').join('') + '</tr>';
  }
  return html + '</tbody></table></div>';
}
// filter: 'all' | 'bad' | 'good'。絞り込むときも見出しは残し、どの設問の話かが分かるようにする
// opts.tables：資料の表（examDocsTableHtml）。表は、絞り込むときはどれかのマスが当てはまれば表ごと出す
// opts.hlCtx：色分けの手直し・学習（js/exam-hl.js の examHlContext）
function examDocsBodyHtml(paras, opts) {
  const hl = !!(opts && opts.hl);
  const ctx = (opts && opts.hlCtx) || null;
  const filter = (opts && opts.filter) || 'all';
  const ps = paras || [];
  const marks = opts && opts.marks ? opts.marks : null;
  const tableAt = {};
  ((opts && opts.tables) || []).forEach(t => { if (examDocsTableValid(t, ps.length) && !tableAt[t.at]) tableAt[t.at] = t; });
  const keep = p => {
    if (filter === 'all' || examDocsIsHeading(p)) return true;
    const c = examDocsParagraphClass(p, ctx);
    return filter === 'bad' ? c.bad : c.good;
  };
  let html = '';
  for (let pi = 0; pi < ps.length; pi++) {
    const t = tableAt[pi];
    if (t) {
      const cells = ps.slice(t.at, t.at + t.cells.length);
      if (filter === 'all' || cells.some(p => p && keep(p))) html += examDocsTableHtml(ps, t, hl, marks, ctx);
      pi += t.cells.length - 1;
      continue;
    }
    if (!keep(ps[pi])) continue;
    html += examDocsParaHtml(ps[pi], hl, pi, marks ? marks[pi] : null, ctx);
  }
  // 判例の引用に下線（押すと百選・判例タブ・ほかの年度の指摘。js/exam-refs.js、v33.0〜）
  if (opts && opts.cases && typeof examRefsLinkifyCasesHtml === 'function') html = examRefsLinkifyCasesHtml(html);
  // 条文リンク：試験の文は「本件条例第３２条」のような架空の法令が多いので、
  // 法律名つきの参照（「民法第４１５条」「行訴法第９条」など）だけに付ける（科目を渡さない）
  if (typeof linkifyLawRefs === 'function') html = linkifyLawRefs(html, null);
  return html;
}
function examDocsCountMarks(paras, ctx) {
  let good = 0, bad = 0;
  (paras || []).forEach(p => {
    if (examDocsIsHeading(p)) return;
    // 文の一部だけ色を変えたときは、その文を両方に数える
    examDocsSplitSentences(p).forEach(s => {
      const cs = examDocsSentenceColors(s, ctx);
      if (cs.includes('good')) good++;
      if (cs.includes('bad')) bad++;
    });
  });
  return { good: good, bad: bad };
}

// --- 読んだ印（案10）。他の端末にも同期する ---
// 形：{ "新司法試験|7|民法": { m: "2026-11-21", s: "...", j: "..." } }（読んだ日。読んでいなければ項目なし）
function examDocsReadKey(examType, year, subject) { return examType + '|' + year + '|' + subject; }
function loadExamRead() {
  try {
    const v = JSON.parse(localStorage.getItem(EXAM_READ_KEY) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (e) { return {}; }
}
function saveExamRead(map) {
  localStorage.setItem(EXAM_READ_KEY, JSON.stringify(map || {}));
  if (typeof window !== 'undefined' && typeof window.ronshoSyncNotifyChange === 'function') window.ronshoSyncNotifyChange();
}
function examDocsTodayStr(d) {
  const t = d || new Date();
  return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
}
function examDocsIsRead(map, examType, year, subject, kindId) {
  const rec = map[examDocsReadKey(examType, year, subject)];
  return !!(rec && rec[examDocsKind(kindId).mark]);
}
// on: true＝読んだ／false＝読んでいない。新しい map を返す（引数は書き換えない）
function examDocsSetRead(map, examType, year, subject, kindId, on, dateStr) {
  const out = Object.assign({}, map);
  const key = examDocsReadKey(examType, year, subject);
  const rec = Object.assign({}, out[key] || {});
  const mark = examDocsKind(kindId).mark;
  if (on) rec[mark] = dateStr || examDocsTodayStr(); else delete rec[mark];
  if (Object.keys(rec).length === 0) delete out[key]; else out[key] = rec;
  return out;
}
// 年度ごとの進み具合：公表されている資料のうち、読んだ数
function examDocsYearProgress(map, examType, year, indexEntry) {
  let total = 0, done = 0;
  const subjects = (indexEntry && indexEntry.subjects) || {};
  Object.keys(subjects).forEach(subj => {
    subjects[subj].forEach(kindId => {
      total++;
      if (examDocsIsRead(map, examType, year, subj, kindId)) done++;
    });
  });
  return { total: total, done: done };
}

// --- 論証とのつながり（案7） ---
// 「出題年」の1つの区切り（例 "R5|#2fff2e"）から、令和の年と試験を読み取る。
// 緑（#2fff2e）＝新司法試験、水色（#00ccff/#00dcff）＝予備試験、色なし＝どちらか決めていない（null）
function examDocsParseYearToken(tok) {
  const [rawText, rawColor] = String(tok || '').split('|');
  const text = String(rawText || '').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).trim();
  let m = text.match(/^(?:R|Ｒ|令和)\s*(元|[0-9]{1,2})/);
  if (!m) return null;
  const year = m[1] === '元' ? 1 : Number(m[1]);
  if (!(year >= 1 && year <= 99)) return null;
  const color = String(rawColor || '').toLowerCase();
  let examType = null;
  if (color === '#2fff2e') examType = '新司法試験';
  else if (color === '#00ccff' || color === '#00dcff') examType = '予備試験';
  return { year: year, examType: examType, text: rawText };
}
function examDocsEntryMatches(e, examType, year, subject) {
  if (!e || (e.subject || '') !== subject) return false;
  return String(e.year || '').split(';').filter(Boolean).some(tok => {
    const t = examDocsParseYearToken(tok);
    return t && t.year === year && (t.examType === null || t.examType === examType);
  });
}
function examDocsRelatedEntries(list, examType, year, subject) {
  return (list || []).filter(e => examDocsEntryMatches(e, examType, year, subject));
}
// 頻出論点ランキングの「出題年」を、令和の年度は資料へのリンクにして返す（色は元のまま）
function examDocsYearLinksHtml(e, fallbackExamType) {
  const yearStr = e && e.year;
  if (!yearStr) return '';
  return String(yearStr).split(';').filter(Boolean).map(tok => {
    const [text, rawColor] = tok.split('|');
    const color = typeof sanitizeHexColor === 'function' ? sanitizeHexColor(rawColor) : null;
    const style = color ? ' style="color:' + color + '; font-weight:bold;"' : '';
    const t = examDocsParseYearToken(tok);
    if (!t || t.year > examDocsMaxYear()) return '<span' + style + '>' + escapeHtml(text) + '</span>';
    const examType = t.examType || fallbackExamType || '新司法試験';
    if (!examDocsSubjectApplies(examType, e.subject || '', t.year)) return '<span' + style + '>' + escapeHtml(text) + '</span>';
    return '<span class="examYearLink"' + style + ' data-exam="' + escapeHtml(examType) + '" data-year="' + t.year
      + '" data-subj="' + escapeHtml(e.subject || '') + '" title="' + escapeHtml(examType + ' ' + examDocsYearLabel(t.year) + ' ' + (e.subject || '') + 'の出題趣旨を開く') + '">'
      + escapeHtml(text) + '</span>';
  }).join(', ');
}

// --- 解いてから答え合わせ（案8） ---
// 試験時間の目安（分）。司法試験は1問2時間（選択科目は2問で3時間）、
// 予備試験は1科目70分（法律実務基礎科目は民事・刑事で3時間＝各90分）。
// v32.2〜：解く時間の選択肢は「40分・45分・その他（入力）」。「その他」を選んだとき、入力欄の最初の値にこの目安を入れる
function examDocsDefaultMinutes(examType, subject) {
  if (examType === '予備試験') return (subject === '実務基礎民事' || subject === '実務基礎刑事') ? 90 : 70;
  return subject === '労働法' ? 180 : 120;
}
const EXAM_DOCS_MINUTE_PRESETS = [40, 45];
const EXAM_DOCS_MINUTES_MAX = 600;
// 入力された時間（分）を整数にする。1〜600の範囲外・数でないときは null
function examDocsParseMinutes(v) {
  const n = Math.floor(Number(String(v == null ? '' : v).normalize('NFKC').replace(/[^\d.]/g, '') || NaN));
  return n >= 1 && n <= EXAM_DOCS_MINUTES_MAX ? n : null;
}
// 解く時間（分）：最後に選んだ値（この端末だけ）。まだ選んでいなければ40分
function examDocsPracticeMinutes() {
  const m = loadExamDocsView().minutes;
  return m >= 1 ? m : EXAM_DOCS_MINUTE_PRESETS[0];
}
function loadExamPractice() {
  try {
    const v = JSON.parse(localStorage.getItem(EXAM_PRACTICE_KEY) || 'null');
    if (v && v.examType && v.year && v.subject && v.startedAt) return v;
  } catch (e) {}
  return null;
}
function saveExamPractice(p) {
  try {
    if (p) localStorage.setItem(EXAM_PRACTICE_KEY, JSON.stringify(p));
    else localStorage.removeItem(EXAM_PRACTICE_KEY);
  } catch (e) {}
}
// 残り時間（ミリ秒）。一時停止中（pausedAt あり。v34.14〜）は、止めた時点のまま進めない
function examDocsPracticeRemaining(p, now) {
  if (!p) return 0;
  const t = p.pausedAt ? p.pausedAt : (now || Date.now());
  return p.startedAt + p.minutes * 60000 - t;
}
// 解答の一時停止（v34.14〜）。止めた時刻を覚える（すでに止めていれば何もしない）
function examDocsPausePractice(now) {
  const p = loadExamPractice();
  if (!p || p.pausedAt) return false;
  p.pausedAt = now || Date.now();
  saveExamPractice(p);
  return true;
}
// 再開：止めていた時間だけ始めた時刻を後ろへずらす（残り時間・かかった時間に止めていた間を数えない）
function examDocsResumePractice(now) {
  const p = loadExamPractice();
  if (!p || !p.pausedAt) return false;
  const t = now || Date.now();
  p.startedAt += Math.max(0, t - p.pausedAt);
  delete p.pausedAt;
  saveExamPractice(p);
  return true;
}
function examDocsPracticeMatches(p, examType, year, subject) {
  return !!(p && p.examType === examType && p.year === year && p.subject === subject);
}
// 残り時間（ミリ秒）を「1:05:09」「-0:03:00」（超過）の形にする
function examDocsFormatRemaining(ms) {
  const neg = ms < 0;
  const s = Math.floor(Math.abs(ms) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return (neg ? '-' : '') + h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
}

// --- 表示の好み（この端末だけ）：並べ方・色分け・絞り込み ---
function loadExamDocsView() {
  // mkColor・mkTap：マーカーの色と「文をタップで引く」（v34.0、js/exam-marks.js）
  // hlUnit：色分けを直すとき、文を押して選ぶ単位（'clause'＝読点（、）まで／'sent'＝文全体。v34.8、js/exam-hl.js）
  const d = { layout: 'tabs', hl: true, filter: 'all', minutes: EXAM_DOCS_MINUTE_PRESETS[0], mkColor: 'y', mkTap: false, hlUnit: 'clause' };
  try {
    const v = JSON.parse(localStorage.getItem(EXAM_DOCS_VIEW_KEY) || '{}');
    if (v && (v.layout === 'tabs' || v.layout === 'side')) d.layout = v.layout;
    if (v && typeof v.hl === 'boolean') d.hl = v.hl;
    if (v && (v.filter === 'all' || v.filter === 'bad' || v.filter === 'good')) d.filter = v.filter;
    if (v && Number.isInteger(v.minutes) && v.minutes >= 1 && v.minutes <= EXAM_DOCS_MINUTES_MAX) d.minutes = v.minutes;
    // 'g'＝加点事由（採点実感だけ。v34.15〜、v34.17 で出題趣旨から採点実感へ）、'w'＝自分の注意点（出題趣旨・採点実感。v34.22〜）
    if (v && (v.mkColor === 'y' || v.mkColor === 'b' || v.mkColor === 'p' || v.mkColor === 'g' || v.mkColor === 'w')) d.mkColor = v.mkColor;
    if (v && typeof v.mkTap === 'boolean') d.mkTap = v.mkTap;
    if (v && (v.hlUnit === 'clause' || v.hlUnit === 'sent')) d.hlUnit = v.hlUnit;
  } catch (e) {}
  return d;
}
function saveExamDocsView(v) {
  try { localStorage.setItem(EXAM_DOCS_VIEW_KEY, JSON.stringify(v)); } catch (e) {}
}

// --- データの取得と端末への控え（IndexedDB） ---
let examDocsDbPromise = null;
function examDocsOpenDb() {
  if (examDocsDbPromise) return examDocsDbPromise;
  examDocsDbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('IndexedDBが使えません')); return; }
    let req;
    try { req = indexedDB.open(EXAM_DOCS_DB_NAME, 1); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('years')) db.createObjectStore('years', { keyPath: 'file' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('保存領域を開けませんでした'));
  });
  examDocsDbPromise.catch(() => { examDocsDbPromise = null; });
  return examDocsDbPromise;
}
function examDocsIdb(store, mode, fn) {
  return examDocsOpenDb().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    let result;
    if (req) req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('保存に失敗しました'));
    tx.onabort = () => reject(tx.error || new Error('保存が中断されました（空き容量が足りない可能性があります）'));
  }));
}
let examDocsIndexPromise = null;
let examDocsIndexCache = null;
function examDocsGetIndex() {
  if (examDocsIndexPromise) return examDocsIndexPromise;
  examDocsIndexPromise = fetch(EXAM_DOCS_BASE + 'index.json', { cache: 'no-cache' })
    .then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
    .then(index => {
      examDocsIdb('meta', 'readwrite', st => st.put({ id: 'index', data: index })).catch(() => {});
      return index;
    })
    .catch(err => examDocsIdb('meta', 'readonly', st => st.get('index')).then(rec => {
      if (rec && rec.data) return rec.data;
      throw err;
    }, () => { throw err; }))
    .then(index => { examDocsIndexCache = index; return index; });
  // 失敗したら次に開いたときにもう一度試す
  examDocsIndexPromise.catch(() => { examDocsIndexPromise = null; });
  return examDocsIndexPromise;
}
function examDocsIndexEntry(index, examType, year) {
  const label = examDocsCode(examType) === 'yobi' ? '予備試験' : '司法試験';
  return ((index && index.years) || []).find(y => y.exam === label && y.year === year) || null;
}
const examDocsYearMemo = {};
async function examDocsGetYear(examType, year) {
  const index = await examDocsGetIndex();
  const entry = examDocsIndexEntry(index, examType, year);
  if (!entry) return null;
  const memo = examDocsYearMemo[entry.file];
  if (memo && memo.rev === entry.rev) return memo.data;
  let saved = null;
  try { saved = await examDocsIdb('years', 'readonly', st => st.get(entry.file)); } catch (e) {}
  if (saved && saved.rev === entry.rev && saved.data) {
    examDocsYearMemo[entry.file] = saved;
    return saved.data;
  }
  try {
    const res = await fetch(EXAM_DOCS_BASE + entry.file, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const rec = { file: entry.file, rev: entry.rev, data: data, savedAt: Date.now() };
    examDocsYearMemo[entry.file] = rec;
    examDocsIdb('years', 'readwrite', st => st.put(rec)).then(() => { examDocsSavedFilesCache = null; }).catch(() => {});
    return data;
  } catch (err) {
    // オフラインなどで取り直せないときは、古い控えでも見せる
    if (saved && saved.data) { examDocsYearMemo[entry.file] = saved; return saved.data; }
    throw err;
  }
}
let examDocsSavedFilesCache = null;
function examDocsSavedFiles() {
  if (examDocsSavedFilesCache) return Promise.resolve(examDocsSavedFilesCache);
  return examDocsIdb('years', 'readonly', st => st.getAll()).then(list => {
    const map = {};
    (list || []).forEach(r => { if (r && r.file) map[r.file] = r.rev; });
    examDocsSavedFilesCache = map;
    return map;
  }).catch(() => ({}));
}

// --- 画面 ---
const examDocsState = {
  open: false,
  examType: '新司法試験',
  year: null,         // null のときは年度の一覧（進み具合）
  subject: '憲法',
  kind: 'mondai',
  message: '',        // 解答を記録したときなどの一言
  saveAllRunning: false,
  saveAllText: '',
  quitArmed: false
};
let examDocsTimerId = null;
let examDocsRenderSeq = 0;

function examDocsEls() {
  return {
    page: document.getElementById('pastExamPage'),
    view: document.getElementById('examDocView'),
    sheet: document.getElementById('examDocSheet')
  };
}
function examDocsExamTypeDefault() {
  return typeof pastMatrixCurrentType !== 'undefined' && pastMatrixCurrentType ? pastMatrixCurrentType : '新司法試験';
}
function openExamDocs(opts) {
  const o = opts || {};
  examDocsState.examType = o.examType || examDocsState.examType || examDocsExamTypeDefault();
  examDocsState.year = o.year == null ? null : Number(o.year);
  if (o.subject) examDocsState.subject = o.subject;
  if (o.kind) examDocsState.kind = o.kind;
  examDocsState.focusPara = o.focusPara == null || !Number.isFinite(Number(o.focusPara)) ? null : Number(o.focusPara);
  examDocsState.message = '';
  examDocsState.quitArmed = false;
  examDocsState.open = true;
  closeExamDocSheet();
  const tabBtn = document.querySelector('.tabBtn[data-page="pastExamPage"]');
  if (tabBtn && !tabBtn.classList.contains('active')) tabBtn.click();
  const els = examDocsEls();
  if (els.page) els.page.classList.add('examDocsOpen');
  renderExamDocs();
  if (els.view && els.view.scrollIntoView && examDocsState.focusPara == null) {
    try { els.view.scrollIntoView({ block: 'start' }); } catch (e) {}
  }
}
function closeExamDocs() {
  examDocsState.open = false;
  if (typeof examMarksHideBar === 'function') examMarksHideBar();
  if (typeof examHlHideBar === 'function') examHlHideBar();
  const els = examDocsEls();
  if (els.page) els.page.classList.remove('examDocsOpen');
  if (els.view) els.view.innerHTML = '';
  examDocsUpdateTimer();
}
function renderExamDocsIfOpen() {
  if (examDocsState.open) renderExamDocs();
}

function examDocsExamTabsHtml(current, act) {
  return '<span class="examDocExamTabs">' + Object.keys(EXAM_DOCS_EXAM_CODE).map(t =>
    '<button type="button" class="pastMatrixTabBtn' + (t === current ? ' active' : '') + '" data-act="' + act + '" data-exam="' + escapeHtml(t) + '">' + escapeHtml(t) + '</button>'
  ).join('') + '</span>';
}
function examDocsSourceHtml(doc) {
  return '<div class="examDocSource">出典：<a href="' + escapeHtml(doc.page) + '" target="_blank" rel="noopener">法務省ウェブサイト（' + escapeHtml(doc.title) + '）</a>を加工して作成'
    + '　<a href="' + escapeHtml(doc.pdf) + '" target="_blank" rel="noopener">📎 元のPDF</a>'
    + '<div class="examDocSourceNote">PDFから文を抜き出して段落につなげ直しています。表・図・改行の位置は元のPDFと違うことがあります。</div></div>';
}
function examDocsPracticeBarHtml(st, docAvailable) {
  const p = loadExamPractice();
  if (p && !examDocsPracticeMatches(p, st.examType, st.year, st.subject)) {
    return '<div class="examDocPractice examDocPracticeOther">✍ 解答中：' + escapeHtml(p.examType + ' ' + examDocsYearLabel(p.year) + ' ' + p.subject)
      + '　<span class="examDocTimer" data-timer="1">' + examDocsFormatRemaining(examDocsPracticeRemaining(p)) + '</span>'
      + (p.pausedAt ? '（⏸ 一時停止中）' : '')
      + '　<button type="button" class="stackBtn" data-act="practiceGo">▶ 戻る</button></div>';
  }
  if (p) {
    const remain = examDocsPracticeRemaining(p);
    const paused = !!p.pausedAt;
    return '<div class="examDocPractice examDocPracticeRun' + (remain < 0 ? ' examDocPracticeOver' : '') + (paused ? ' examDocPracticePaused' : '') + '">'
      + '<span class="examDocPracticeLabel">' + (paused ? '⏸ 一時停止中' : '✍ 解答中') + '</span>'
      + '<span class="examDocTimer" data-timer="1">' + examDocsFormatRemaining(remain) + '</span>'
      + '<span class="examDocPracticeOf">／ ' + p.minutes + '分' + (remain < 0 ? '（時間です）' : '') + '</span>'
      + (paused
        ? '<button type="button" class="stackBtn examDocResumeBtn" data-act="practiceResume">▶ 再開</button>'
        : '<button type="button" class="stackBtn examDocPauseBtn" data-act="practicePause">⏸ 一時停止</button>')
      + '<button type="button" class="stackBtn examDocDoneBtn" data-act="practiceDone">✅ 書き終えた（解答ログに記録）</button>'
      + '<button type="button" class="stackBtn" data-act="practiceQuit">' + (st.quitArmed ? 'もう一度押すと中止（記録しない）' : '中止') + '</button>'
      + '</div>';
  }
  if (!docAvailable) return '';
  const cur = examDocsPracticeMinutes();
  const isOther = !EXAM_DOCS_MINUTE_PRESETS.includes(cur);
  return '<div class="examDocPractice">'
    + '<button type="button" class="stackBtn examDocStartBtn" data-act="practiceStart">✍ 時間を計って解く</button>'
    + '<select id="examDocMinutes" data-act="selMinutes" aria-label="制限時間">'
    + EXAM_DOCS_MINUTE_PRESETS.map(m => '<option value="' + m + '"' + (m === cur ? ' selected' : '') + '>' + m + '分</option>').join('')
    + '<option value="other"' + (isOther ? ' selected' : '') + '>その他（入力する）</option></select>'
    + (isOther ? '<span class="examDocMinutesOther"><input type="number" id="examDocMinutesOther" data-act="minutesOther" min="1" max="' + EXAM_DOCS_MINUTES_MAX + '" step="1" inputmode="numeric" value="' + cur + '" aria-label="制限時間（分）"> 分</span>' : '')
    + '<span class="examDocPracticeHint">解き終えるまで出題趣旨・採点実感は閉じておきます</span>'
    + '</div>';
}
function examDocsPanelHtml(st, data, kind, view, readMap, locked) {
  const subjData = data && data.subjects ? data.subjects[st.subject] : null;
  const doc = subjData ? subjData[kind.id] : null;
  let html = '<section class="examDocPanel" data-kind="' + kind.id + '">';
  const read = examDocsIsRead(readMap, st.examType, st.year, st.subject, kind.id);
  html += '<div class="examDocPanelHead"><span class="examDocPanelTitle">' + kind.icon + ' ' + kind.label + '</span>';
  if (doc && !locked) {
    html += '<button type="button" class="examReadBtn' + (read ? ' on' : '') + '" data-act="toggleRead" data-kind="' + kind.id + '">' + (read ? '✔ 読んだ' : '○ 読んだ印をつける') + '</button>';
  }
  html += '</div>';
  if (!doc) {
    let why = 'この資料はまだ入っていません（法務省で公表されたら追加します）。';
    if (kind.id === 'jikkan' && st.examType === '予備試験') why = '予備試験は、採点実感が公表されていません。';
    html += '<div class="examDocEmpty">' + why + '</div></section>';
    return html;
  }
  if (locked) {
    html += '<div class="examDocLocked">🔒 解き終えるまで閉じています。<br>「✅ 書き終えた」を押すと開きます。</div></section>';
    return html;
  }
  // 色分けの手直し・学習（v34.7、js/exam-hl.js）
  const hlCtx = kind.id === 'jikkan' && typeof examHlContext === 'function' ? examHlContext(st.examType, st.year, st.subject, !!st.hlEdit && view.hl) : null;
  if (kind.id === 'jikkan') {
    const c = examDocsCountMarks(doc.paras, hlCtx);
    html += '<div class="examHlBar">'
      + '<label class="examHlToggle"><input type="checkbox" data-act="toggleHl"' + (view.hl ? ' checked' : '') + '> 色分け</label>'
      + '<span class="examHlCount"><span class="examHlGood">良い例 ' + c.good + '</span> <span class="examHlBad">注意点 ' + c.bad + '</span></span>'
      + '<span class="examHlFilters">'
      + [['all', 'すべて'], ['bad', '注意点だけ'], ['good', '良い例だけ']].map(f =>
        '<button type="button" class="examHlFilterBtn' + (view.filter === f[0] ? ' active' : '') + '" data-act="hlFilter" data-filter="' + f[0] + '">' + f[1] + '</button>').join('')
      + '</span>'
      + '<span class="examHlNote">言い回しで機械的に判定し、手で直した文とそこから学んだ言い回しを優先します</span>'
      + (typeof examHlToolsHtml === 'function' ? examHlToolsHtml(st) : '')
      + '</div>';
  }
  const opts = kind.id === 'jikkan' ? { hl: view.hl, filter: view.filter, cases: true, hlCtx: hlCtx } : { hl: false, filter: 'all', cases: kind.id === 'shushi' };
  // マーカー（v34.0、js/exam-marks.js）
  if (typeof examMarksForDoc === 'function') opts.marks = examMarksForDoc(st.examType, st.year, st.subject, kind.id, doc.paras);
  if (Array.isArray(doc.tables)) opts.tables = doc.tables;
  html += '<div class="examDocBody">' + examDocsBodyHtml(doc.paras, opts) + '</div>';
  html += '<div class="examDocPanelFoot">'
    + '<button type="button" class="examReadBtn' + (read ? ' on' : '') + '" data-act="toggleRead" data-kind="' + kind.id + '">' + (read ? '✔ 読んだ' : '○ 読んだ印をつける') + '</button>'
    + examDocsSourceHtml(doc) + '</div>';
  html += '</section>';
  return html;
}
// subjData：開いている科目の資料。locked：解答中（出題趣旨・採点実感を閉じている）
function examDocsRelatedHtml(st, subjData, locked) {
  const list = typeof entries !== 'undefined' ? examDocsRelatedEntries(entries, st.examType, st.year, st.subject) : [];
  let html = '<div class="examDocRelated"><div class="examDocRelatedTitle">📚 この年度・科目の論証（' + list.length + '件）</div>';
  if (list.length === 0) {
    html += '<div class="examDocRelatedNote">論証の「出題年」に「R' + st.year + '」が入っている' + escapeHtml(st.subject) + 'の論証が、ここに出ます。</div>';
  } else {
    html += '<div class="examDocRelatedList">' + list.map(e =>
      '<button type="button" class="examDocRelatedItem" data-act="openEntry" data-title="' + escapeHtml(e.title) + '">' + escapeHtml(e.title) + '</button>').join('') + '</div>';
  }
  // 出題趣旨・採点実感で指摘された判例（v34.20、js/exam-refs.js）。両方に出たものは1つにまとめる
  const hasDocs = !!(subjData && (subjData.shushi || subjData.jikkan));
  if (hasDocs && typeof examRefsDocCases === 'function') {
    html += locked
      ? '<div class="examDocCases"><div class="examDocRelatedTitle">⚖️ 出題趣旨・採点実感の判例</div><div class="examDocRelatedNote">🔒 解答中は隠しています（書き終えると出ます）。</div></div>'
      : examRefsDocCasesHtml(examRefsDocCases(subjData));
  }
  return html + '</div>';
}
function examDocsSelectHtml(id, act, options, value) {
  return '<select id="' + id + '" data-act="' + act + '">' + options.map(o =>
    '<option value="' + escapeHtml(o.value) + '"' + (String(o.value) === String(value) ? ' selected' : '') + (o.disabled ? ' disabled' : '') + '>' + escapeHtml(o.label) + '</option>').join('') + '</select>';
}
function examDocsWide() {
  return typeof window !== 'undefined' && window.innerWidth >= 900;
}

// --- 横のスワイプで資料を切り替える（v34.13） ---
// タブで読むときだけ。左へなぞる＝次（問題→出題趣旨→採点実感）、右へなぞる＝前。端では止まる（ぐるっと回らない）。
// 資料の入っていないタブ（予備試験の採点実感・未公表の資料）は飛ばす。解答中で閉じている資料（🔒）には移る（タブを押したときと同じ）。
// 縦のスクロール・なぞって文を選ぶ操作・ゆっくりした指の動きは、切り替えとみなさない。
const EXAM_DOCS_SWIPE_MIN_PX = 60;       // 横にこれだけ動いたら
const EXAM_DOCS_SWIPE_MAX_RATIO = 0.6;   // 縦の動きが横の 0.6 倍を超えたらスクロールとみなす
const EXAM_DOCS_SWIPE_MAX_MS = 800;      // これより長くかかった動きは、文を選ぶ・読む指の動きとみなす
// current：今の資料。dx・dy：指の動き（右・下が正）。ms：かかった時間。available：移れる資料の id（省くと全部）
// 移る先の資料の id を返す。切り替えないときは null
function examDocsSwipeKind(current, dx, dy, ms, available) {
  if (!(Math.abs(dx) >= EXAM_DOCS_SWIPE_MIN_PX)) return null;
  if (Math.abs(dy) > Math.abs(dx) * EXAM_DOCS_SWIPE_MAX_RATIO) return null;
  if (ms != null && ms > EXAM_DOCS_SWIPE_MAX_MS) return null;
  const ids = EXAM_DOCS_KINDS.map(k => k.id).filter(id => id === current || !available || available.includes(id));
  const i = ids.indexOf(current);
  if (i < 0) return null;
  return ids[dx < 0 ? i + 1 : i - 1] || null;
}
// スワイプを始めても切り替えない場所（ボタン・入力欄・リンク・横に送れる表）
const EXAM_DOCS_SWIPE_IGNORE = 'button, a, input, select, textarea, label, [contenteditable="true"], .lawRef, .examDocTableWrap, .examDocSide';
// 今の画面で、スワイプで移れる資料（タブで読んでいて、資料が入っているもの）
function examDocsSwipeAvailable(view) {
  if (!view || !view.querySelectorAll) return [];
  return Array.from(view.querySelectorAll('.examDocKindTab')).filter(b => !b.classList.contains('missing')).map(b => b.dataset.kind);
}
function examDocsSwipeTo(kind, dir) {
  const st = examDocsState;
  if (!st.open || !kind || kind === st.kind) return;
  st.kind = kind;
  st.message = '';
  st.swipeDir = dir;
  // 読んでいた位置（ページの縦の位置）を覚えておき、描き直したあとに同じ位置へ戻す（v34.21）
  st.swipeScrollY = examDocsPageScrollY();
  renderExamDocs();
}
function examDocsPageScrollY() {
  if (typeof window === 'undefined') return null;
  const y = window.scrollY != null ? window.scrollY : window.pageYOffset;
  return typeof y === 'number' && isFinite(y) ? y : null;
}
// 切り替えたら、横から入ってくる動きを付ける。ページの位置はスワイプした時のまま（v34.21）。
// v34.13 ではタブが見えるところまで戻していたが、読んでいる途中でページの上へ飛ぶので、やめた。
// 描き直しで中身の高さが変わってもブラウザが位置をずらさないよう、覚えておいた位置へ明示的に戻す
// （新しい資料が短いときは、ブラウザがいちばん下までに収める）
function examDocsAfterSwipe(view, dir, scrollY) {
  if (!dir || !view || !view.querySelector) return;
  const panel = view.querySelector('.examDocPanel');
  if (panel && panel.classList) panel.classList.add(dir === 'next' ? 'examDocSwipeNext' : 'examDocSwipePrev');
  if (typeof scrollY === 'number' && typeof window !== 'undefined' && window.scrollTo && examDocsPageScrollY() !== scrollY) {
    window.scrollTo(window.scrollX || 0, scrollY);
  }
}

async function renderExamDocs() {
  const els = examDocsEls();
  if (!els.view || !examDocsState.open) return;
  const seq = ++examDocsRenderSeq;
  const st = examDocsState;
  // スワイプで切り替えたときの向き（描き終えたら動きを付ける。描けなかったときに次の描き直しへ持ち越さない）
  const swipeDir = st.swipeDir;
  const swipeScrollY = st.swipeScrollY;
  st.swipeDir = null;
  st.swipeScrollY = null;
  // 色分けを直す文を選んでいたら閉じる（描き直すと、選んだ文の印も、どの資料の文かも変わりうるため）
  if (typeof examHlHideBar === 'function') examHlHideBar();
  const prevScroll = els.view.dataset.renderedFor === examDocsRenderKey() ? examDocsPanelScrolls(els.view) : null;
  if (!els.view.innerHTML) els.view.innerHTML = '<div class="examDocLoading">読み込み中…</div>';
  let index;
  try {
    index = await examDocsGetIndex();
  } catch (err) {
    if (seq !== examDocsRenderSeq) return;
    els.view.innerHTML = examDocsHeaderHtml(st, true)
      + '<div class="examDocError">資料の一覧を読み込めませんでした。' + (typeof navigator !== 'undefined' && !navigator.onLine ? 'オフラインのようです。' : '')
      + 'オンラインになってからもう一度開いてください。（' + escapeHtml(err.message) + '）</div>';
    return;
  }
  if (seq !== examDocsRenderSeq) return;
  if (st.year == null) {
    const saved = await examDocsSavedFiles();
    if (seq !== examDocsRenderSeq) return;
    els.view.innerHTML = examDocsHomeHtml(st, index, saved);
    els.view.dataset.renderedFor = '';
    // 資料の画面の「全年度の自分の注意点を見る」から来たときは、その一覧まで送る
    if (st.mkWarnScroll) {
      st.mkWarnScroll = false;
      const w = document.getElementById('examMarkWarnList');
      if (w && w.scrollIntoView) { try { w.scrollIntoView({ block: 'start' }); } catch (e) {} }
    }
    examDocsUpdateTimer();
    return;
  }
  let data = null;
  let loadErr = null;
  try {
    data = await examDocsGetYear(st.examType, st.year);
  } catch (err) { loadErr = err; }
  if (seq !== examDocsRenderSeq) return;
  const readMap = loadExamRead();
  const view = loadExamDocsView();
  const practice = loadExamPractice();
  const locked = examDocsPracticeMatches(practice, st.examType, st.year, st.subject);
  const side = view.layout === 'side' && examDocsWide();
  let html = examDocsHeaderHtml(st, false);
  if (loadErr) {
    html += '<div class="examDocError">この年度の資料を読み込めませんでした。' + (typeof navigator !== 'undefined' && !navigator.onLine ? 'オフラインのようです（一度開いた年度はオフラインでも読めます）。' : '')
      + '（' + escapeHtml(loadErr.message) + '）</div>';
    els.view.innerHTML = html;
    return;
  }
  if (!data) {
    html += '<div class="examDocEmpty">' + escapeHtml(st.examType + ' ' + examDocsYearLabel(st.year)) + 'の資料は、まだ入っていません。</div>';
    els.view.innerHTML = html;
    return;
  }
  const subjData = data.subjects && data.subjects[st.subject];
  // マーカーを引くときに段落の文を引けるよう、今開いている資料の段落を覚えておく（js/exam-marks.js）
  st.docParas = {};
  EXAM_DOCS_KINDS.forEach(k => { if (subjData && subjData[k.id] && Array.isArray(subjData[k.id].paras)) st.docParas[k.id] = subjData[k.id].paras; });
  // 全年度の「自分の注意点」から開いたときは、そのマーカーの場所を探す（js/exam-marks.js、v34.22〜）
  if (typeof examMarksFindFocus === 'function') examMarksFindFocus(st);
  html += examDocsPracticeBarHtml(st, !!(subjData && subjData.mondai));
  if (st.message) html += '<div class="examDocMessage">' + escapeHtml(st.message) + '</div>';
  // タブ（狭い画面・タブ表示のとき）
  html += '<div class="examDocKindTabs">';
  if (!side) {
    html += EXAM_DOCS_KINDS.map(k => {
      const has = !!(subjData && subjData[k.id]);
      const read = examDocsIsRead(readMap, st.examType, st.year, st.subject, k.id);
      const lock = locked && k.id !== 'mondai';
      return '<button type="button" class="examDocKindTab' + (k.id === st.kind ? ' active' : '') + (has ? '' : ' missing') + '" data-act="kind" data-kind="' + k.id + '">'
        + k.icon + ' ' + k.label + (lock ? ' 🔒' : read ? ' ✔' : '') + '</button>';
    }).join('');
    // 指で触る端末だけに出す（CSS の hover: none）
    html += '<span class="examDocSwipeHint">← 左右になぞって切り替え →</span>';
  }
  if (examDocsWide()) {
    html += '<button type="button" class="examDocLayoutBtn" data-act="layout">' + (side ? '▤ タブで切り替える' : '▥ 3つ並べて読む') + '</button>';
  }
  html += '</div>';
  if (typeof examMarksToolsHtml === 'function') html += examMarksToolsHtml(view, side ? EXAM_DOCS_KINDS.map(k => k.id) : [st.kind]);
  if (side) {
    html += '<div class="examDocSide">' + EXAM_DOCS_KINDS.map(k => examDocsPanelHtml(st, data, k, view, readMap, locked && k.id !== 'mondai')).join('') + '</div>';
  } else {
    const k = examDocsKind(st.kind);
    html += examDocsPanelHtml(st, data, k, view, readMap, locked && k.id !== 'mondai');
  }
  if (typeof examMarksListHtml === 'function') html += examMarksListHtml(st, subjData, locked);
  html += examDocsRelatedHtml(st, subjData, locked);
  // 1列で読むときは、横に長くならないよう幅をおさえて中央に置く（v32.2）
  if (!side) html = '<div class="examDocReadCol">' + html + '</div>';
  els.view.innerHTML = html;
  if (els.view.classList) els.view.classList.toggle('examMarkTapOn', !!view.mkTap);
  if (st.focusMinutes) {
    st.focusMinutes = false;
    const inp = document.getElementById('examDocMinutesOther');
    if (inp && inp.focus) { try { inp.focus(); inp.select(); } catch (e) {} }
  }
  els.view.dataset.renderedFor = examDocsRenderKey();
  if (prevScroll) examDocsRestoreScrolls(els.view, prevScroll);
  if (!side) examDocsAfterSwipe(els.view, swipeDir, swipeScrollY);
  // 出題趣旨の一覧（条文・判例）から開いたときは、その段落まで送って目印を付ける。
  // 採点実感を初めて開くと、色分けの学習の表が届いてすぐ描き直すので、少しのあいだは目印を付け直す（v34.20）
  let focus = null;
  if (st.focusPara != null) {
    focus = { pi: st.focusPara, mark: st.focusMark, key: examDocsRenderKey(), at: Date.now(), again: false };
    st.focusPara = null;
    st.focusMark = null;
    st.lastFocus = focus;
  } else if (st.lastFocus && st.lastFocus.key === examDocsRenderKey() && Date.now() - st.lastFocus.at < EXAM_DOCS_REFOCUS_MS) {
    focus = Object.assign({}, st.lastFocus, { again: true });
  } else {
    st.lastFocus = null;
  }
  if (focus) {
    const panel = els.view.querySelector('.examDocPanel[data-kind="' + st.kind + '"]') || els.view;
    const para = panel.querySelector('p[data-pi="' + focus.pi + '"]');
    // 「引いたところ」の一覧から開いたときは、そのマーカーに目印を付ける
    const mark = focus.mark != null && para ? para.querySelector('mark[data-mi="' + focus.mark + '"]') : null;
    const target = mark || para;
    if (target) {
      target.classList.add(mark ? 'examMarkFocus' : 'examDocFocus');
      // 付け直しのときは、見えていなければだけ送る
      if (!focus.again || !examDocsInView(target)) {
        try { target.scrollIntoView({ block: 'center' }); } catch (e) {}
      }
    }
  }
  examDocsUpdateTimer();
}
// 目印を付けた直後に描き直したとき、目印を付け直すあいだ（ミリ秒）。画面を押したら付け直さない
const EXAM_DOCS_REFOCUS_MS = 4000;
function examDocsInView(el) {
  if (!el || !el.getBoundingClientRect || typeof window === 'undefined') return true;
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.top < (window.innerHeight || 0);
}
function examDocsRenderKey() {
  const st = examDocsState;
  return [st.examType, st.year, st.subject, st.kind, loadExamDocsView().layout].join('|');
}
// 3列表示では各列が自分でスクロールするので、読んだ印などで描き直しても位置を保つ
function examDocsPanelScrolls(view) {
  const out = {};
  view.querySelectorAll('.examDocSide .examDocPanel').forEach(p => { out[p.dataset.kind] = p.scrollTop; });
  return out;
}
function examDocsRestoreScrolls(view, map) {
  view.querySelectorAll('.examDocSide .examDocPanel').forEach(p => {
    if (map[p.dataset.kind] != null) p.scrollTop = map[p.dataset.kind];
  });
}
function examDocsHeaderHtml(st, home) {
  let html = '<div class="examDocHeader">'
    + '<button type="button" class="stackBtn" data-act="' + (home || st.year == null ? 'close' : 'home') + '">← ' + (home || st.year == null ? '過去問ログに戻る' : '年度の一覧') + '</button>';
  if (st.year == null || home) {
    html += '<span class="examDocHeaderTitle">📄 問題・出題趣旨・採点実感</span>';
    return html + '</div>';
  }
  const exams = Object.keys(EXAM_DOCS_EXAM_CODE).map(t => ({ value: t, label: t }));
  const years = [];
  for (let y = examDocsMaxYear(); y >= EXAM_DOCS_REIWA_MIN; y--) years.push({ value: y, label: examDocsYearLabel(y) });
  const subjects = examDocsSubjects().map(s => ({ value: s, label: s, disabled: !examDocsSubjectApplies(st.examType, s, st.year) }));
  html += examDocsSelectHtml('examDocExamSel', 'selExam', exams, st.examType)
    + examDocsSelectHtml('examDocYearSel', 'selYear', years, st.year)
    + examDocsSelectHtml('examDocSubjSel', 'selSubj', subjects, st.subject);
  return html + '</div>';
}
function examDocsHomeHtml(st, index, saved) {
  const readMap = loadExamRead();
  let html = examDocsHeaderHtml(st, true);
  html += '<div class="examDocHomeBar">' + examDocsExamTabsHtml(st.examType, 'homeExam') + '</div>';
  const code = examDocsCode(st.examType);
  const list = ((index && index.years) || []).filter(y => (code === 'yobi' ? y.exam === '予備試験' : y.exam === '司法試験'));
  const totalBytes = ((index && index.years) || []).reduce((a, y) => a + (y.bytes || 0), 0);
  const savedCount = ((index && index.years) || []).filter(y => saved[y.file] === y.rev).length;
  const allCount = ((index && index.years) || []).length;
  html += '<div class="examDocHomeNote">令和の論文式試験（' + (code === 'yobi' ? '予備試験は採点実感が公表されていないため、問題と出題趣旨' : '問題・出題趣旨・採点実感') + '）を読めます。科目の点を押すとその資料が開きます。'
    + '<br>一度開いた年度は、この端末に控えが残り、オフラインでも読めます。</div>';
  html += '<div class="examDocSaveAll"><button type="button" class="stackBtn" data-act="saveAll"' + (st.saveAllRunning ? ' disabled' : '') + '>📥 全年度をこの端末に保存（約' + (Math.round(totalBytes / 100000) / 10) + 'MB）</button>'
    + '<span class="examDocSaveAllState">' + escapeHtml(st.saveAllText || ('保存済み ' + savedCount + '／' + allCount + '年度')) + '</span></div>';
  // 全年度の「自分の注意点」（js/exam-marks.js、v34.22〜）
  if (typeof examMarksWarnListHtml === 'function') html += examMarksWarnListHtml(st, loadExamPractice());
  html += '<div class="examDocYears">';
  list.forEach(y => {
    const prog = examDocsYearProgress(readMap, st.examType, y.year, y);
    const pct = prog.total ? Math.round(prog.done * 100 / prog.total) : 0;
    html += '<div class="examDocYearCard">'
      + '<div class="examDocYearHead"><span class="examDocYearName">' + examDocsYearLabel(y.year) + '</span>'
      + '<span class="examDocYearCount">読んだ ' + prog.done + '／' + prog.total + (prog.total && prog.done === prog.total ? ' ✔' : '') + '</span>'
      + (saved[y.file] === y.rev ? '<span class="examDocSavedMark" title="この端末に保存済み（オフラインで読めます）">📥</span>' : '')
      + '</div>'
      + '<div class="examDocProg"><i style="width:' + pct + '%"></i></div>'
      + '<div class="examDocYearSubjects">';
    examDocsSubjects().forEach(subj => {
      if (!examDocsSubjectApplies(st.examType, subj, y.year)) return;
      const kinds = (y.subjects && y.subjects[subj]) || [];
      html += '<div class="examDocSubjRow"><button type="button" class="examDocSubjName" data-act="openDoc" data-year="' + y.year + '" data-subj="' + escapeHtml(subj) + '" data-kind="' + (kinds[0] || 'mondai') + '">' + escapeHtml(subj) + '</button>';
      EXAM_DOCS_KINDS.forEach(k => {
        if (k.id === 'jikkan' && code === 'yobi') return;
        const has = kinds.includes(k.id);
        const read = has && examDocsIsRead(readMap, st.examType, y.year, subj, k.id);
        html += '<button type="button" class="examDot examDot-' + k.id + (read ? ' read' : '') + (has ? '' : ' none') + '" data-act="openDoc" data-year="' + y.year + '" data-subj="' + escapeHtml(subj) + '" data-kind="' + k.id + '"'
          + ' title="' + escapeHtml(subj + ' ' + k.label + (has ? (read ? '（読んだ）' : '') : '（未公表）')) + '" aria-label="' + escapeHtml(subj + ' ' + k.label) + '"' + (has ? '' : ' disabled') + '></button>';
      });
      html += '</div>';
    });
    html += '</div></div>';
  });
  html += '</div>';
  html += '<div class="examDocLegend"><span class="examDot examDot-mondai read"></span>問題 <span class="examDot examDot-shushi read"></span>出題趣旨'
    + (code === 'yobi' ? '' : ' <span class="examDot examDot-jikkan read"></span>採点実感') + '（塗りつぶし＝読んだ、白＝まだ、点線＝未公表）</div>';
  html += '<div class="examDocSource">出典：法務省ウェブサイト（司法試験・司法試験予備試験の各年度のページ）を加工して作成</div>';
  return html;
}

// --- 下から出す小さな画面（案1：表のマスを長押し） ---
function openExamDocSheet(examType, year, subject) {
  const els = examDocsEls();
  if (!els.sheet) return;
  const isReiwa = year && year.era === 'R';
  const label = (typeof pastMatrixYearFullLabel === 'function' ? pastMatrixYearFullLabel(year) : '') + '　' + subject;
  let html = '<div class="examDocSheetBox" role="dialog" aria-label="' + escapeHtml(label) + 'の資料">'
    + '<div class="examDocSheetHead"><b>' + escapeHtml(label) + '</b><span class="examDocSheetExam">' + escapeHtml(examType) + '</span>'
    + '<button type="button" class="examDocSheetClose" data-act="sheetClose" aria-label="閉じる">✖</button></div>';
  if (!isReiwa) {
    html += '<div class="examDocSheetNote">平成の年度の資料は、まだ入っていません（今は令和だけです）。</div>';
  } else {
    html += '<div class="examDocSheetBtns" id="examDocSheetBtns"><span class="examDocSheetNote">読み込み中…</span></div>';
  }
  html += '<div class="examDocSheetNote">ふつうにタップすると、今までどおり解答を記録します。</div></div>';
  els.sheet.innerHTML = html;
  els.sheet.classList.add('show');
  if (!isReiwa) return;
  examDocsGetIndex().then(index => {
    const entry = examDocsIndexEntry(index, examType, year.num);
    const kinds = (entry && entry.subjects && entry.subjects[subject]) || [];
    const readMap = loadExamRead();
    const box = document.getElementById('examDocSheetBtns');
    if (!box) return;
    box.innerHTML = EXAM_DOCS_KINDS.filter(k => !(k.id === 'jikkan' && examType === '予備試験')).map(k => {
      const has = kinds.includes(k.id);
      const read = has && examDocsIsRead(readMap, examType, year.num, subject, k.id);
      return '<button type="button" class="examDocSheetBtn examDocSheetBtn-' + k.id + '" data-act="sheetOpen" data-exam="' + escapeHtml(examType) + '" data-year="' + year.num + '" data-subj="' + escapeHtml(subject) + '" data-kind="' + k.id + '"' + (has ? '' : ' disabled') + '>'
        + k.icon + ' ' + k.label + (has ? (read ? ' ✔' : '') : '（未公表）') + '</button>';
    }).join('')
      + (kinds.includes('mondai') ? '<button type="button" class="examDocSheetBtn examDocSheetBtn-solve" data-act="sheetSolve" data-exam="' + escapeHtml(examType) + '" data-year="' + year.num + '" data-subj="' + escapeHtml(subject) + '">✍ 時間を計って解く</button>' : '');
  }).catch(err => {
    const box = document.getElementById('examDocSheetBtns');
    if (box) box.innerHTML = '<span class="examDocSheetNote">資料の一覧を読み込めませんでした（' + escapeHtml(err.message) + '）。</span>';
  });
}
function closeExamDocSheet() {
  const els = examDocsEls();
  if (!els.sheet) return;
  els.sheet.classList.remove('show');
  els.sheet.innerHTML = '';
}

// --- 解答の開始・終了 ---
function examDocsSaveMinutes(m) {
  const v = loadExamDocsView();
  v.minutes = m;
  saveExamDocsView(v);
}
function examDocsStartPractice(minutes) {
  const st = examDocsState;
  const m = Number(minutes) || examDocsDefaultMinutes(st.examType, st.subject);
  saveExamPractice({ examType: st.examType, year: st.year, subject: st.subject, startedAt: Date.now(), minutes: m });
  st.kind = 'mondai';
  st.message = '';
  st.quitArmed = false;
}
// 書き終えた：解答ログに1件足し（表のマスを押したときと同じ：今日の日付・次の回数）、問題を読んだ印にする
function examDocsFinishPractice() {
  const p = loadExamPractice();
  if (!p) return '';
  const yearObj = { era: 'R', num: p.year };
  let msg = '';
  if (typeof upsertPastExamLogEntry === 'function' && typeof computePastMatrixRounds === 'function') {
    const round = (computePastMatrixRounds(p.examType)[p.subject + '|R' + p.year] || 0) + 1;
    const date = examDocsTodayStr();
    upsertPastExamLogEntry(p.examType, p.subject, pastMatrixYearFullLabel(yearObj), round, date);
    // 一時停止中に「書き終えた」を押したときは、止めた時刻までを数える
    const usedMin = Math.max(1, Math.round(((p.pausedAt || Date.now()) - p.startedAt) / 60000));
    msg = '解答ログに記録しました（' + p.examType + ' ' + examDocsYearLabel(p.year) + ' ' + p.subject + '・' + round + '回目・' + usedMin + '分）。出題趣旨・採点実感が開きました。';
    if (typeof renderPastMatrixTable === 'function') renderPastMatrixTable();
    if (typeof renderPastLogs === 'function') renderPastLogs();
  }
  saveExamRead(examDocsSetRead(loadExamRead(), p.examType, p.year, p.subject, 'mondai', true));
  saveExamPractice(null);
  return msg;
}
function examDocsUpdateTimer() {
  examDocsUpdateOpenBtn();
  const need = examDocsState.open && !!loadExamPractice();
  if (need && !examDocsTimerId && typeof setInterval === 'function') {
    examDocsTimerId = setInterval(() => {
      const p = loadExamPractice();
      if (!p || !examDocsState.open) { clearInterval(examDocsTimerId); examDocsTimerId = null; return; }
      const remain = examDocsPracticeRemaining(p);
      document.querySelectorAll('#examDocView [data-timer]').forEach(el => { el.textContent = examDocsFormatRemaining(remain); });
      const bar = document.querySelector('#examDocView .examDocPracticeRun');
      if (bar && remain < 0 && !bar.classList.contains('examDocPracticeOver')) renderExamDocs();
    }, 1000);
  } else if (!need && examDocsTimerId) {
    clearInterval(examDocsTimerId);
    examDocsTimerId = null;
  }
}

async function examDocsSaveAll() {
  const st = examDocsState;
  if (st.saveAllRunning) return;
  st.saveAllRunning = true;
  try {
    const index = await examDocsGetIndex();
    const list = (index && index.years) || [];
    let done = 0, failed = 0;
    for (const y of list) {
      st.saveAllText = '保存中… ' + done + '／' + list.length;
      const s = document.querySelector('#examDocView .examDocSaveAllState');
      if (s) s.textContent = st.saveAllText;
      const examType = y.exam === '予備試験' ? '予備試験' : '新司法試験';
      try { await examDocsGetYear(examType, y.year); } catch (e) { failed++; }
      done++;
    }
    examDocsSavedFilesCache = null;
    st.saveAllText = failed ? (failed + '年度を保存できませんでした（オンラインでもう一度お試しください）') : '';
  } catch (e) {
    st.saveAllText = '保存できませんでした（' + e.message + '）';
  } finally {
    st.saveAllRunning = false;
    // 書き込みが終わってから数え直す
    setTimeout(() => { examDocsSavedFilesCache = null; renderExamDocsIfOpen(); }, 300);
  }
}

// --- 操作の受け付け ---
function examDocsHandleAction(el, evt) {
  const st = examDocsState;
  const act = el.dataset.act;
  // マーカーの操作（js/exam-marks.js）
  if (/^mk/.test(act || '')) { if (typeof examMarksHandleAction === 'function') examMarksHandleAction(el); return; }
  // 色分けの手直し（js/exam-hl.js）。'hlFilter' はこの下で扱う
  if (/^hl(Edit|LearnList|Ignore|Unignore|Ok)$/.test(act || '')) { if (typeof examHlHandleAction === 'function') examHlHandleAction(el); return; }
  if (act === 'close') { closeExamDocs(); return; }
  if (act === 'home') { st.year = null; st.message = ''; renderExamDocs(); return; }
  if (act === 'homeExam') { st.examType = el.dataset.exam; renderExamDocs(); return; }
  if (act === 'openDoc') {
    openExamDocs({ examType: st.examType, year: Number(el.dataset.year), subject: el.dataset.subj, kind: el.dataset.kind || 'mondai' });
    return;
  }
  if (act === 'kind') { st.kind = el.dataset.kind; st.message = ''; renderExamDocs(); return; }
  if (act === 'layout') {
    const v = loadExamDocsView();
    v.layout = v.layout === 'side' ? 'tabs' : 'side';
    saveExamDocsView(v);
    renderExamDocs();
    return;
  }
  if (act === 'toggleRead') {
    const kindId = el.dataset.kind;
    const now = examDocsIsRead(loadExamRead(), st.examType, st.year, st.subject, kindId);
    saveExamRead(examDocsSetRead(loadExamRead(), st.examType, st.year, st.subject, kindId, !now));
    renderExamDocs();
    return;
  }
  if (act === 'hlFilter') {
    const v = loadExamDocsView();
    v.filter = el.dataset.filter;
    saveExamDocsView(v);
    renderExamDocs();
    return;
  }
  if (act === 'caseRef') {
    if (typeof openExamCasePopup === 'function') openExamCasePopup(el.dataset.ck, el.dataset.rep || '', el.firstChild && el.firstChild.nodeValue ? el.firstChild.nodeValue : el.textContent);
    return;
  }
  // 「この年度・科目の判例」の「🎯 出題趣旨」「✍ 採点実感」：その資料のその段落へ送る
  if (act === 'caseJump') {
    st.kind = el.dataset.kind;
    st.focusPara = Number(el.dataset.pi);
    st.message = '';
    renderExamDocs();
    return;
  }
  if (act === 'openEntry') {
    if (typeof jumpToEntryByTitle === 'function') jumpToEntryByTitle(el.dataset.title);
    return;
  }
  if (act === 'practiceStart') {
    // 入力欄の値をそのまま使う（入力してすぐ「解く」を押しても、入力が反映されるように）
    const sel = document.getElementById('examDocMinutes');
    let mins = examDocsPracticeMinutes();
    if (sel && sel.value === 'other') {
      const inp = document.getElementById('examDocMinutesOther');
      mins = examDocsParseMinutes(inp ? inp.value : '');
      if (mins == null) {
        st.message = '解く時間は、1〜' + EXAM_DOCS_MINUTES_MAX + '分の数で入力してください。';
        renderExamDocs();
        return;
      }
      examDocsSaveMinutes(mins);
    }
    examDocsStartPractice(mins);
    renderExamDocs();
    return;
  }
  if (act === 'practiceDone') {
    st.message = examDocsFinishPractice();
    st.kind = 'shushi';
    st.quitArmed = false;
    renderExamDocs();
    return;
  }
  if (act === 'practicePause' || act === 'practiceResume') {
    if (act === 'practicePause') examDocsPausePractice(); else examDocsResumePractice();
    st.quitArmed = false;
    st.message = '';
    renderExamDocs();
    return;
  }
  if (act === 'practiceQuit') {
    if (!st.quitArmed) { st.quitArmed = true; renderExamDocs(); return; }
    saveExamPractice(null);
    st.quitArmed = false;
    st.message = '解答を中止しました（解答ログには記録していません）。';
    renderExamDocs();
    return;
  }
  if (act === 'practiceGo') {
    const p = loadExamPractice();
    if (p) openExamDocs({ examType: p.examType, year: p.year, subject: p.subject, kind: 'mondai' });
    return;
  }
  if (act === 'saveAll') { examDocsSaveAll(); renderExamDocs(); return; }
  if (act === 'sheetClose') { closeExamDocSheet(); return; }
  if (act === 'sheetOpen') {
    openExamDocs({ examType: el.dataset.exam, year: Number(el.dataset.year), subject: el.dataset.subj, kind: el.dataset.kind });
    return;
  }
  if (act === 'sheetSolve') {
    const p = loadExamPractice();
    openExamDocs({ examType: el.dataset.exam, year: Number(el.dataset.year), subject: el.dataset.subj, kind: 'mondai' });
    if (!p) {
      examDocsStartPractice(examDocsPracticeMinutes());
      renderExamDocs();
    }
  }
}
function examDocsHandleChange(el) {
  const st = examDocsState;
  const act = el.dataset.act;
  if (act === 'selExam') {
    st.examType = el.value;
    if (!examDocsSubjectApplies(st.examType, st.subject, st.year)) st.subject = '憲法';
  } else if (act === 'selYear') {
    st.year = Number(el.value);
    if (!examDocsSubjectApplies(st.examType, st.subject, st.year)) st.subject = '憲法';
  } else if (act === 'selSubj') {
    st.subject = el.value;
  } else if (act === 'selMinutes') {
    if (el.value === 'other') {
      // 「その他」に切り替えたら、入力欄には試験時間の目安（70・90・120・180分）を入れる
      const cur = examDocsPracticeMinutes();
      examDocsSaveMinutes(EXAM_DOCS_MINUTE_PRESETS.includes(cur) ? examDocsDefaultMinutes(st.examType, st.subject) : cur);
      st.focusMinutes = true;
    } else {
      examDocsSaveMinutes(Number(el.value));
    }
    st.message = '';
    renderExamDocs();
    return;
  } else if (act === 'minutesOther') {
    // 入力の途中で描き直さない（打っている最中に消えないように）。使えない値（0・空・601以上など）は
    // 保存せず入力欄にも手を入れない（「解く」を押したときに知らせる。黙って前の値に戻して始めてしまわないように）
    const m = examDocsParseMinutes(el.value);
    if (m != null) { el.value = m; examDocsSaveMinutes(m); }
    return;
  } else if (act === 'mkTap') {
    const v = loadExamDocsView();
    v.mkTap = !!el.checked;
    saveExamDocsView(v);
    if (typeof examMarksHideBar === 'function') examMarksHideBar();
  } else if (act === 'toggleHl') {
    const v = loadExamDocsView();
    v.hl = !!el.checked;
    saveExamDocsView(v);
    // 色分けを消したら、色分けの手直しも終える
    if (!v.hl) st.hlEdit = false;
  } else {
    return;
  }
  st.message = '';
  st.quitArmed = false;
  renderExamDocs();
}

// 表の上のボタン：解答中は「✍ 解答中」にして、押すとその問題に戻れるようにする
function examDocsUpdateOpenBtn() {
  const btn = document.getElementById('examDocOpenBtn');
  if (!btn) return;
  const p = loadExamPractice();
  btn.textContent = p ? (p.pausedAt ? '⏸ 解答を一時停止中' : '✍ 解答中') : '📄 資料';
  if (btn.classList) btn.classList.toggle('examDocOpenBtnRun', !!p);
}
function initExamDocsFeature() {
  const els = examDocsEls();
  if (!els.view || !els.view.addEventListener) return;
  els.view.addEventListener('click', (e) => {
    // 画面を押したら、開いたときの目印は付け直さない（押した操作の描き直しで、送り直さないように）
    examDocsState.lastFocus = null;
    if (!e.target || !e.target.closest) return;
    // 条文リンクは document の委任リスナーに任せる（ここでは止めない）
    if (e.target.closest('.lawRef')) return;
    // 色分けを直している最中に採点実感の文を押した（js/exam-hl.js）。マーカーより先に見る
    if (typeof examHlHandleBodyClick === 'function' && examHlHandleBodyClick(e)) return;
    // 本文のマーカーを押した・「文をタップで引く」で文を押した（js/exam-marks.js）
    if (typeof examMarksHandleBodyClick === 'function' && examMarksHandleBodyClick(e)) return;
    const el = e.target.closest('[data-act]');
    if (!el || el.tagName === 'SELECT' || el.tagName === 'INPUT') return;
    examDocsHandleAction(el, e);
  });
  els.view.addEventListener('change', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (el) examDocsHandleChange(el);
  });
  // 横のスワイプで問題・出題趣旨・採点実感を切り替える（v34.13）。指（タッチ）だけ。
  // スクロールを止めないよう passive で見るだけにし、指を離したときに判定する。
  // 指が取り消された（cancel）ときは touchend が来ないので、次の touchstart で必ず初めからにする（touchcancel は使わない）
  let swipe = null;
  els.view.addEventListener('touchstart', (e) => {
    swipe = null;
    if (!examDocsState.open || examDocsState.year == null || !e.touches || e.touches.length !== 1) return;
    const t = e.target;
    if (t && t.closest && t.closest(EXAM_DOCS_SWIPE_IGNORE)) return;
    swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY, at: Date.now() };
  }, { passive: true });
  els.view.addEventListener('touchmove', (e) => {
    // 2本目の指が乗った（拡大・縮小）ら、切り替えない
    if (swipe && e.touches && e.touches.length !== 1) swipe = null;
  }, { passive: true });
  els.view.addEventListener('touchend', (e) => {
    const s0 = swipe;
    swipe = null;
    if (!s0 || !e.changedTouches || !e.changedTouches[0]) return;
    // なぞって文を選んでいる（マーカー・色分けの手直し）ときは切り替えない
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
    if (sel && !sel.isCollapsed && String(sel).trim()) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - s0.x;
    const kind = examDocsSwipeKind(examDocsState.kind, dx, t.clientY - s0.y, Date.now() - s0.at, examDocsSwipeAvailable(els.view));
    if (kind) examDocsSwipeTo(kind, dx < 0 ? 'next' : 'prev');
  }, { passive: true });
  if (els.sheet && els.sheet.addEventListener) {
    els.sheet.addEventListener('click', (e) => {
      if (e.target === els.sheet) { closeExamDocSheet(); return; }
      const el = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
      if (el) examDocsHandleAction(el, e);
    });
  }
  // 表の上に「📄 資料」ボタン（長押しを知らなくても開けるように）
  const tabsEl = document.getElementById('pastMatrixTabs');
  if (tabsEl && tabsEl.appendChild && !document.getElementById('examDocOpenBtn')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'examDocOpenBtn';
    btn.className = 'pastMatrixTabBtn examDocOpenBtn';
    btn.textContent = '📄 資料';
    btn.title = '問題・出題趣旨・採点実感を読む（表のマスを長押ししても開けます）';
    btn.addEventListener('click', () => {
      // 解答中なら、その問題に戻る（タブを移ったり開き直したりしても、時間は計り続けている）
      const p = loadExamPractice();
      if (p) openExamDocs({ examType: p.examType, year: p.year, subject: p.subject, kind: 'mondai' });
      else openExamDocs({ examType: examDocsExamTypeDefault(), year: null });
    });
    tabsEl.appendChild(btn);
  }
  // 表のマスの長押し（案1）。長押しのあとの click は、記録してしまわないよう捨てる
  const wrap = document.getElementById('pastMatrixTableWrap');
  if (wrap && wrap.addEventListener) {
    let pressTimer = null;
    let startX = 0, startY = 0;
    let suppressClick = false;
    const cellOf = (t) => (t && t.closest ? t.closest('td.pastMatrixCell:not(.pastMatrixNa)') : null);
    const cancel = () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } };
    const fire = (td) => {
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 1200);
      try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) {}
      openExamDocSheet(examDocsExamTypeDefault(), { era: td.dataset.yearEra, num: Number(td.dataset.yearNum) }, td.dataset.subj);
    };
    // マウス・ペン：pointer イベント。指（タッチ）は下の touch イベントで見る。
    // iPad(Safari) は指の長押しの途中で pointercancel を出してしまい、長押しが途切れていたため（v32.1）
    wrap.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') return;
      const td = cellOf(e.target);
      if (!td || (e.pointerType === 'mouse' && e.button !== 0)) return;
      startX = e.clientX; startY = e.clientY;
      cancel();
      pressTimer = setTimeout(() => { pressTimer = null; fire(td); }, 550);
    });
    wrap.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      if (pressTimer && (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10)) cancel();
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(t => wrap.addEventListener(t, (e) => {
      if (e.pointerType === 'touch') return;
      cancel();
    }));
    // 指：touchcancel では止めない（iPad が長押しで出すことがあるため）。
    // 指が動いた・離した・表や画面がスクロールしたときだけ取り消す
    let touchFired = false;
    wrap.addEventListener('touchstart', (e) => {
      touchFired = false;
      const td = cellOf(e.target);
      if (!td || !e.touches || e.touches.length !== 1) { cancel(); return; }
      startX = e.touches[0].clientX; startY = e.touches[0].clientY;
      cancel();
      pressTimer = setTimeout(() => { pressTimer = null; touchFired = true; fire(td); }, 550);
    }, { passive: true });
    wrap.addEventListener('touchmove', (e) => {
      const t = e.touches && e.touches[0];
      if (pressTimer && t && (Math.abs(t.clientX - startX) > 10 || Math.abs(t.clientY - startY) > 10)) cancel();
    }, { passive: true });
    wrap.addEventListener('touchend', (e) => {
      cancel();
      // 長押しが効いたあと、指を離したときの click（＝記録）を出させない
      if (touchFired && e.cancelable) e.preventDefault();
      touchFired = false;
    });
    if (document.addEventListener) document.addEventListener('scroll', cancel, true);
    wrap.addEventListener('contextmenu', (e) => {
      const td = cellOf(e.target);
      if (!td) return;
      e.preventDefault();
      cancel();
      const sheet = examDocsEls().sheet;
      if (!(sheet && sheet.classList.contains('show'))) fire(td);
    });
    // 捕捉段階で止めるので、past-exam.js の「マスを押したら記録」より先に効く
    wrap.addEventListener('click', (e) => {
      if (suppressClick && cellOf(e.target)) {
        suppressClick = false;
        e.stopPropagation();
        e.preventDefault();
      }
    }, true);
  }
  // 頻出論点ランキングの年度リンク（案7の逆向き：論証 → 出題趣旨）
  const trend = document.getElementById('examTrendBody');
  if (trend && trend.addEventListener) {
    trend.addEventListener('click', (e) => {
      const link = e.target && e.target.closest ? e.target.closest('.examYearLink') : null;
      if (!link) return;
      openExamDocs({ examType: link.dataset.exam, year: Number(link.dataset.year), subject: link.dataset.subj, kind: 'shushi' });
    });
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    let lastWide = examDocsWide();
    window.addEventListener('resize', () => {
      const w = examDocsWide();
      if (w !== lastWide) { lastWide = w; renderExamDocsIfOpen(); }
    });
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeExamDocSheet();
    });
  }
  examDocsUpdateOpenBtn();
}
initExamDocsFeature();
/* ▲▲▲ 過去問の資料 ここまで ▲▲▲ */
