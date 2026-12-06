/* ▼▼▼ 採点実感の色分けの手直しと学習（js/exam-hl.js、v34.7〜） ▼▼▼ */
// 採点実感の文の色分け（良い例・注意点）は、言い回しで自動に決める（js/exam-docs.js の examDocsClassifySentence）。
// ここでは、
//   ① 文ごとに手で直す（良い例・注意点・色なし・自動に戻す）
//   ② 直した文から言い回しを学び、ほかの文（ほかの年度・科目の採点実感も）の色分けに使う
// を受け持つ。決まる順は「手で直した文 ＞ 学んだ言い回し ＞ 自動」。
//
// 保存：ronshoExamHlFixV1（他の端末にも同期・手動バックアップの対象）
//   形：{ d: { "新司法試験|7|民法": { "<文>": { c: 'good'|'bad'|'none', at: 直した時刻 } } }, ign: { "<言い回し>": 外した時刻 },
//         ok: { "<言い回し>": { c, at } } }
//   文は位置ではなく文そのもので覚える（資料を作り直して段落がずれても効くように）。
//   ign は「学んだ言い回し」の一覧で ✕ を押して、学習に使わないことにした言い回し。
//   ok は「候補」（v34.8〜）から ✓ で確定した言い回し。確定した言い回しは、それだけで文の色を決める。
//
// 学び方（言い回しの傾向）：直した文の3〜6字のつながりのうち、
//   ・同じ色に直した文の2つ以上に出てくる
//   ・ほかの色に直した文には1つも出てこない
//   ・採点実感の全体（data/exam/hl-stats.json）で、たまたまそれだけの文に重なるとは考えにくい（二項分布で千分の一以下）
//   ・採点実感の15科目・年度以上に出てくる一般の言い回し（「違法性の承継」のような、その年の論点の言葉は入れない）
// を「その色の言い回し」とする。文に入っている言い回しの珍しさ（-log 出る割合）を足し、
// 6以上で、ほかの色の2倍以上なら、その色にする。実データ（令和の採点実感 約5,500文）で、
// 2〜3文直すと同じ言い回しの文に広がり、関係のない文はほとんど変わらないことを確かめて決めた値。
// ただしこの条件では、種類のちがう文を2文ずつ直してもほとんど学ばない（v34.7 の実機で、学んだ言い回しが0のまま）。
// 条件をゆるめると関係のない文の色も変わるため、v34.8 からは、同じ色に直した2文以上に共通する言い回しを
// 「候補」として出し、利用者が ✓ で確定したものを使う（examHlCandidates・ok）。
const EXAM_HL_FIX_KEY = 'ronshoExamHlFixV1';
const EXAM_HL_STATS_URL = 'data/exam/hl-stats.json';
const EXAM_HL_NMIN = 3;
const EXAM_HL_NMAX = 6;
const EXAM_HL_MIN_DOCS = 15;       // 言い回しの表に入れる：採点実感の何科目・年度以上に出てくるか
const EXAM_HL_MAX_RATE = 0.05;     // 全体の5%より多くの文に出てくる言い回しは、ありふれているので使わない
const EXAM_HL_MIN_SUPPORT = 2;     // 同じ色に直した文の、いくつ以上に出てくるか
const EXAM_HL_ALPHA = 1e-3;        // たまたま重なった見込み（二項分布）がこれ以下なら、その色の言い回し
const EXAM_HL_THRESHOLD = 6;       // 文の点（-log 出る割合 の合計）がこれ以上なら学んだ色にする
const EXAM_HL_CLASSES = ['good', 'bad', 'none'];
const EXAM_HL_CAND_MAX = 12;        // 候補を色ごとにいくつまで出すか
const EXAM_HL_LABELS = { good: '良い例', bad: '注意点', none: '色なし' };

// 文字の決まり：空白を除き、数字は 0、英字は Ａ にまとめる（「設問１」「設問２」、「Ａ社」「Ｂ社」を同じに扱う）
function examHlNorm(t) {
  return String(t || '').replace(/[\s　]/g, '').replace(/[0-9０-９]+/g, '0').replace(/[A-Za-zＡ-Ｚａ-ｚ]/g, 'Ａ');
}
function examHlGrams(t) {
  const s = examHlNorm(t);
  const out = new Set();
  for (let n = EXAM_HL_NMIN; n <= EXAM_HL_NMAX; n++) {
    for (let i = 0; i + n <= s.length; i++) out.add(s.slice(i, i + n));
  }
  return out;
}
// 文を覚えるときの名前（前後の空白を除いた文そのもの）
function examHlSentKey(s) { return String(s || '').trim(); }
function examHlDocKey(examType, year, subject) { return examType + '|' + year + '|' + subject; }

// --- 採点実感の全体の言い回しの表（tools/exam-fetch/build-refs.js が作る） ---
// files：[{ code: 'shiho'|'yobi', year, data }]。予備試験は採点実感が無いので、実質は司法試験だけ
function examHlBuildStats(files) {
  const docCount = {}, sentCount = {};
  let n = 0;
  (files || []).forEach(f => {
    const subjects = (f.data && f.data.subjects) || {};
    Object.keys(subjects).sort().forEach(subj => {
      const doc = subjects[subj] && subjects[subj].jikkan;
      if (!doc || !Array.isArray(doc.paras)) return;
      const seen = new Set();
      doc.paras.forEach(p => {
        if (examDocsIsHeading(p)) return;
        examDocsSplitSentences(p).forEach(s => {
          if (examHlNorm(s).length < 5) return;
          n++;
          examHlGrams(s).forEach(g => { sentCount[g] = (sentCount[g] || 0) + 1; seen.add(g); });
        });
      });
      seen.forEach(g => { docCount[g] = (docCount[g] || 0) + 1; });
    });
  });
  const g = {};
  Object.keys(docCount).sort().forEach(k => {
    if (docCount[k] >= EXAM_HL_MIN_DOCS && sentCount[k] / n <= EXAM_HL_MAX_RATE) g[k] = sentCount[k];
  });
  return { v: 1, n: n, g: g };
}
let examHlStatsData = null;
let examHlStatsPromise = null;
let examHlStatsFailed = false;
let examHlStatsFailedAt = 0;
function examHlStatsGet() {
  if (examHlStatsData) return Promise.resolve(examHlStatsData);
  if (examHlStatsPromise) return examHlStatsPromise;
  examHlStatsPromise = fetch(EXAM_HL_STATS_URL, { cache: 'no-cache' })
    .then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
    .then(data => {
      if (!data || !Number.isFinite(data.n) || !data.g || typeof data.g !== 'object') throw new Error('形が違います');
      examHlStatsData = data;
      examHlStatsFailed = false;
      return data;
    });
  examHlStatsPromise.catch(() => { examHlStatsPromise = null; examHlStatsFailed = true; examHlStatsFailedAt = Date.now(); });
  return examHlStatsPromise;
}

// --- 手直しの保存 ---
function examHlFixValid(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function loadExamHlFix() {
  try {
    const v = JSON.parse(localStorage.getItem(EXAM_HL_FIX_KEY) || '{}');
    if (!examHlFixValid(v)) return { d: {}, ign: {}, ok: {} };
    return { d: examHlFixValid(v.d) ? v.d : {}, ign: examHlFixValid(v.ign) ? v.ign : {}, ok: examHlFixValid(v.ok) ? v.ok : {} };
  } catch (e) { return { d: {}, ign: {}, ok: {} }; }
}
function saveExamHlFix(map) {
  try { localStorage.setItem(EXAM_HL_FIX_KEY, JSON.stringify(map || { d: {}, ign: {}, ok: {} })); } catch (e) {}
  if (typeof window !== 'undefined' && typeof window.ronshoSyncNotifyChange === 'function') window.ronshoSyncNotifyChange();
}
// 文 sentence の色を c（'good'|'bad'|'none'、null なら自動に戻す）にした新しい map を返す（引数は書き換えない）
// 引数を書き換えないための写し（v34.7 の保存には ok が無いので、そのときは空にする）
function examHlCopy(map) {
  const src = map && typeof map === 'object' ? map : {};
  return { d: Object.assign({}, src.d || {}), ign: Object.assign({}, src.ign || {}), ok: Object.assign({}, src.ok || {}) };
}
function examHlSetFix(map, docKey, sentence, c, now) {
  const out = examHlCopy(map);
  const key = examHlSentKey(sentence);
  if (!key) return out;
  const doc = Object.assign({}, out.d[docKey] || {});
  if (EXAM_HL_CLASSES.includes(c)) doc[key] = { c: c, at: now || Date.now() };
  else delete doc[key];
  if (Object.keys(doc).length > 0) out.d[docKey] = doc; else delete out.d[docKey];
  return out;
}
// 学んだ言い回しを使わないことにする（on=false で戻す。phrase が null なら全部戻す）
// 確定した言い回しを外すときも、ここで ok から消す（✕ は確定も取り消す）
function examHlSetIgnore(map, phrase, on, now) {
  const out = examHlCopy(map);
  if (phrase == null) { out.ign = {}; return out; }
  if (on) { out.ign[phrase] = now || Date.now(); delete out.ok[phrase]; } else delete out.ign[phrase];
  return out;
}
// 候補の言い回しを色 c に確定する（c が null なら確定をやめる）。確定したら、外した印は消す
function examHlSetOk(map, phrase, c, now) {
  const out = examHlCopy(map);
  if (!phrase) return out;
  if (EXAM_HL_CLASSES.includes(c)) { out.ok[phrase] = { c: c, at: now || Date.now() }; delete out.ign[phrase]; } else delete out.ok[phrase];
  return out;
}
// 直した文の一覧（学習に使う）：[{ t: 文, c, doc }]
function examHlFixExamples(map) {
  const out = [];
  const d = (map && map.d) || {};
  Object.keys(d).forEach(docKey => {
    const doc = d[docKey];
    if (!examHlFixValid(doc)) return;
    Object.keys(doc).forEach(t => {
      const rec = doc[t];
      if (rec && EXAM_HL_CLASSES.includes(rec.c)) out.push({ t: t, c: rec.c, doc: docKey });
    });
  });
  return out;
}
function examHlFixCount(map, docKey) {
  const doc = map && map.d && map.d[docKey];
  return examHlFixValid(doc) ? Object.keys(doc).length : 0;
}

// --- 学習 ---
// 二項分布で、n 回のうち k 回以上起きる見込みの対数（起きる割合 p）
function examHlLogBinomTail(n, k, p) {
  if (k <= 0) return 0;
  if (p <= 0) return -Infinity;
  if (p >= 1) return 0;
  let sum = 0;
  let logC = 0;
  for (let j = 0; j <= n; j++) {
    if (j > 0) logC += Math.log(n - j + 1) - Math.log(j);
    if (j >= k) sum += Math.exp(logC + j * Math.log(p) + (n - j) * Math.log(1 - p));
  }
  return Math.log(Math.max(sum, 1e-300));
}
// 直した文から、色ごとの言い回しを学ぶ。stats が無ければ null（学ばない）。
// 返す形：{ good: [{ g: 言い回し, k: 出てきた直した文の数, r: 全体で出る割合, ok: 確定したものか }], bad: [...], none: [...],
//          cand: { good: [{ g, k, r }], bad: [...], none: [...] }（まだ使っていない候補）, n: 直した文の数 }
function examHlLearn(map, stats) {
  if (!stats || !stats.g || !(stats.n > 0)) return null;
  const ign = (map && map.ign) || {};
  const okMap = (map && map.ok && typeof map.ok === 'object') ? map.ok : {};
  const examples = examHlFixExamples(map);
  const total = {};
  const df = {};
  EXAM_HL_CLASSES.forEach(c => { total[c] = 0; df[c] = {}; });
  // 同じ文を2か所で直していても、1つと数える（同じ文が2つあるだけで言い回しにしないため）
  const seen = new Set();
  examples.forEach(ex => {
    const id = ex.c + '|' + examHlNorm(ex.t);
    if (seen.has(id)) return;
    seen.add(id);
    total[ex.c]++;
    examHlGrams(ex.t).forEach(g => {
      if (!Object.prototype.hasOwnProperty.call(stats.g, g)) return;
      df[ex.c][g] = (df[ex.c][g] || 0) + 1;
    });
  });
  const model = { n: seen.size, cand: {} };
  const logAlpha = Math.log(EXAM_HL_ALPHA);
  // 長い言い回しに含まれていて、出てくる数も同じかそれ以下の短いものは除く（同じ言い回しを重ねて数えすぎない）
  const dedupe = list => list.filter(x => !list.some(y => y !== x && y.g.length > x.g.length && y.k >= x.k && y.g.indexOf(x.g) >= 0))
    .sort((a, b) => b.k - a.k || a.r - b.r || (a.g < b.g ? -1 : a.g > b.g ? 1 : 0));
  // 確定した言い回し（表から消えたものは、いちばん珍しい扱い）
  const rateOf = g => (Object.prototype.hasOwnProperty.call(stats.g, g) ? stats.g[g] : 1) / stats.n;
  const okOf = c => Object.keys(okMap).filter(g => okMap[g] && okMap[g].c === c && !ign[g] && g)
    .sort().map(g => ({ g: g, k: (df[c] && df[c][g]) || 0, r: rateOf(g), ok: true }));
  EXAM_HL_CLASSES.forEach(c => {
    const learned = [], cand = [];
    Object.keys(df[c]).forEach(g => {
      const k = df[c][g];
      if (k < EXAM_HL_MIN_SUPPORT || ign[g] || okMap[g]) return;
      // 読点（，、）をまたぐ言い回し（「て，そ」「など，」）は、文の切れ目にたまたま重なっただけの切れ端なので使わない（v34.8）
      if (/[，、,]/.test(g)) return;
      if (EXAM_HL_CLASSES.some(o => o !== c && df[o][g])) return;
      const r = stats.g[g] / stats.n;
      if (!(r > 0) || r > EXAM_HL_MAX_RATE) return;
      (examHlLogBinomTail(total[c], k, r) > logAlpha ? cand : learned).push({ g: g, k: k, r: r });
    });
    const auto = dedupe(learned);
    model[c] = okOf(c).concat(auto);
    // 候補：自動で使っている言い回しを含むもの・含まれるものは出さない（同じ言い回しの重ね出しになるため）
    // 並びは、多くの文に共通する順→長い順（短い言い回しは偶然の重なりが多い）
    model.cand[c] = dedupe(cand).filter(x => !model[c].some(y => y.g.indexOf(x.g) >= 0 || x.g.indexOf(y.g) >= 0))
      .sort((a, b) => b.k - a.k || b.g.length - a.g.length || a.r - b.r || (a.g < b.g ? -1 : a.g > b.g ? 1 : 0)).slice(0, EXAM_HL_CAND_MAX);
  });
  return model;
}
// 学んだ言い回しで文の色を決める。決まらなければ ''（自動のまま）
function examHlPredict(model, sentence) {
  if (!model) return '';
  const s = examHlNorm(sentence);
  if (s.length < 5) return '';
  let best = '', bestScore = 0, second = 0;
  EXAM_HL_CLASSES.forEach(c => {
    let score = 0;
    // 確定した言い回しは、それだけで色を決められる点にする
    (model[c] || []).forEach(x => { if (s.indexOf(x.g) >= 0) score += x.ok ? Math.max(-Math.log(x.r), EXAM_HL_THRESHOLD) : -Math.log(x.r); });
    if (score > bestScore) { second = bestScore; bestScore = score; best = c; } else if (score > second) second = score;
  });
  if (!best || bestScore < EXAM_HL_THRESHOLD || bestScore < second * 2) return '';
  return best;
}
// 学んだ結果は、直した文・外した言い回し・言い回しの表が変わったときだけ作り直す
let examHlModelCache = { raw: null, stats: null, model: null };
function examHlCurrentModel() {
  if (!examHlStatsData) return null;
  let raw = '';
  try { raw = localStorage.getItem(EXAM_HL_FIX_KEY) || ''; } catch (e) { raw = ''; }
  if (examHlModelCache.raw === raw && examHlModelCache.stats === examHlStatsData) return examHlModelCache.model;
  const model = examHlLearn(loadExamHlFix(), examHlStatsData);
  examHlModelCache = { raw: raw, stats: examHlStatsData, model: model };
  return model;
}
// 採点実感1つ分の色分けの決め手（exam-docs.js の examDocsSentenceKind に渡す）。
// edit：手直しの最中か（文ごとに印を付け、押せるようにする）
function examHlContext(examType, year, subject, edit) {
  // 読み込めなかったときは、30秒あけてから取り直す（オフラインで開くたびに取りに行かないように）
  if (!examHlStatsData && !examHlStatsPromise && Date.now() - examHlStatsFailedAt > 30000 && typeof fetch === 'function') {
    examHlStatsGet().then(() => { if (typeof renderExamDocsIfOpen === 'function') renderExamDocsIfOpen(); }).catch(() => {});
  }
  const map = loadExamHlFix();
  const doc = map.d[examHlDocKey(examType, year, subject)];
  return { fixes: examHlFixValid(doc) ? doc : {}, model: examHlCurrentModel(), edit: !!edit };
}

// --- 画面 ---
// 採点実感の色分けの帯に足す部分（直すボタン・直している最中の説明・学んだ言い回し）
function examHlToolsHtml(st) {
  const edit = !!st.hlEdit;
  let html = '<button type="button" class="examHlEditBtn' + (edit ? ' active' : '') + '" data-act="hlEdit" aria-pressed="' + edit + '">✏️ 色分けを直す</button>';
  if (!edit) return html;
  const map = loadExamHlFix();
  const here = examHlFixCount(map, examHlDocKey(st.examType, st.year, st.subject));
  const all = examHlFixExamples(map).length;
  html += '<div class="examHlEditPanel">'
    + '<div class="examHlEditHint">文を押すと、良い例・注意点・色なしに直せます。直した文から言い回しを学び、ほかの文（ほかの年度・科目の採点実感も）の色分けに使います。'
    + '<br>下線：<span class="examHlLegend examHlFix">手で直した</span> <span class="examHlLegend examHlLearn">学んだ言い回しで決めた</span>'
    + '（直した文：この資料 ' + here + '件・全部で ' + all + '件）</div>';
  html += examHlLearnedHtml(st, map);
  html += '</div>';
  return html;
}
function examHlLearnedHtml(st, map) {
  const open = !!st.hlLearnOpen;
  const nIgn = Object.keys(map.ign || {}).length;
  let html = '<div class="examHlLearned"><button type="button" class="examHlLearnedHead" data-act="hlLearnList" aria-expanded="' + open + '">'
    + (open ? '▾' : '▸') + ' 🧠 学んだ言い回し';
  if (!examHlStatsData) {
    html += '</button><div class="examHlLearnedNote">' + (examHlStatsFailed
      ? '学習に使う表を読み込めませんでした（オンラインになると学習します。手で直した文には今も効きます）。'
      : '学習に使う表を読み込んでいます…') + '</div></div>';
    return html;
  }
  const model = examHlCurrentModel();
  const count = model ? EXAM_HL_CLASSES.reduce((a, c) => a + (model[c] || []).length, 0) : 0;
  const nCand = model ? EXAM_HL_CLASSES.reduce((a, c) => a + ((model.cand && model.cand[c]) || []).length, 0) : 0;
  html += '（' + count + '）' + (nCand > 0 ? '<span class="examHlCandBadge">候補 ' + nCand + '</span>' : '') + '</button>';
  if (!open) return html + '</div>';
  const del = x => '<button type="button" class="examHlPhraseDel" data-act="hlIgnore" data-g="' + escapeHtml(x.g) + '" aria-label="この言い回しを使わない">✕</button>';
  if (count === 0) {
    html += '<div class="examHlLearnedNote">まだありません。同じような言い回しの文を2〜3文（できれば別の年度・科目でも）直すと、その言い回しを学びます。'
      + (nCand > 0 ? '下の候補から ✓ で選ぶと、すぐに使います。' : '') + '</div>';
  } else {
    html += '<div class="examHlLearnedNote">✕ を押すと、その言い回しを使わなくなります（数字は0、英字はＡにまとめて表示しています。✓ は自分で確定した言い回し）。</div>';
    EXAM_HL_CLASSES.forEach(c => {
      const list = (model && model[c]) || [];
      if (list.length === 0) return;
      html += '<div class="examHlLearnedRow"><span class="examHlLearnedKind examHlKind-' + c + '">' + EXAM_HL_LABELS[c] + '</span>'
        + list.map(x => '<span class="examHlPhrase' + (x.ok ? ' examHlPhraseOk' : '') + '">' + (x.ok ? '✓' : '') + escapeHtml(x.g)
          + (x.k ? '<span class="examHlPhraseN">' + x.k + '</span>' : '') + del(x) + '</span>').join('')
        + '</div>';
    });
  }
  // 候補（v34.8〜）：同じ色に直した2文以上に共通するが、それだけでは偶然かもしれない言い回し
  if (nCand > 0) {
    html += '<div class="examHlCandHead">候補（同じ色に直した文に共通する言い回し。✓ を押すと、その言い回しのある文をその色にします）</div>';
    EXAM_HL_CLASSES.forEach(c => {
      const list = (model.cand && model.cand[c]) || [];
      if (list.length === 0) return;
      html += '<div class="examHlLearnedRow"><span class="examHlLearnedKind examHlKind-' + c + '">' + EXAM_HL_LABELS[c] + '</span>'
        + list.map(x => '<span class="examHlPhrase examHlPhraseCand">' + escapeHtml(x.g) + '<span class="examHlPhraseN">' + x.k + '</span>'
          + '<button type="button" class="examHlPhraseOkBtn" data-act="hlOk" data-g="' + escapeHtml(x.g) + '" data-c="' + c + '" aria-label="この言い回しを' + EXAM_HL_LABELS[c] + 'として使う">✓</button>'
          + del(x) + '</span>').join('')
        + '</div>';
    });
  }
  if (nIgn > 0) html += '<button type="button" class="examHlUnignore" data-act="hlUnignore">✕で外した言い回しを戻す（' + nIgn + '）</button>';
  return html + '</div>';
}
function examHlHandleAction(el) {
  const st = examDocsState;
  const act = el.dataset.act;
  if (act === 'hlEdit') {
    st.hlEdit = !st.hlEdit;
    examHlHideBar();
    // 直すときは色分けを出しておく（消えたままだと、どの文が何色か分からないため）
    if (st.hlEdit) {
      const v = loadExamDocsView();
      if (!v.hl) { v.hl = true; saveExamDocsView(v); }
      if (typeof examMarksHideBar === 'function') examMarksHideBar();
    }
    renderExamDocs();
    return;
  }
  if (act === 'hlLearnList') { st.hlLearnOpen = !st.hlLearnOpen; renderExamDocs(); return; }
  if (act === 'hlIgnore') {
    saveExamHlFix(examHlSetIgnore(loadExamHlFix(), el.dataset.g, true));
    renderExamDocs();
    return;
  }
  if (act === 'hlOk') {
    saveExamHlFix(examHlSetOk(loadExamHlFix(), el.dataset.g, el.dataset.c));
    renderExamDocs();
    return;
  }
  if (act === 'hlUnignore') {
    saveExamHlFix(examHlSetIgnore(loadExamHlFix(), null));
    renderExamDocs();
  }
}

// 手直しの最中に文を押したとき（exam-docs.js の click から）。扱ったら true
const examHlUi = { picked: null };
function examHlHandleBodyClick(e) {
  const st = examDocsState;
  if (!st.hlEdit) return false;
  const t = e.target;
  if (!t || !t.closest) return false;
  const body = t.closest('.examDocBody');
  const panel = body && body.closest('.examDocPanel');
  if (!panel || panel.dataset.kind !== 'jikkan') return false;
  // 判例の下線・条文リンク・ボタンは、そちらを優先する
  if (t.closest('.lawRef, [data-act], a, button, input, select')) return false;
  const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
  if (sel && !sel.isCollapsed && String(sel).trim()) return false;
  const sEl = t.closest('[data-si]');
  const pEl = t.closest('p[data-pi]');
  if (!sEl || !pEl) return false;
  const paras = st.docParas && st.docParas.jikkan;
  const pi = Number(pEl.dataset.pi), si = Number(sEl.dataset.si);
  const text = paras && typeof paras[pi] === 'string' ? paras[pi] : null;
  const sentence = text != null ? examDocsSplitSentences(text)[si] : null;
  if (!examHlSentKey(sentence)) return false;
  examHlUnpick();
  if (sEl.classList) sEl.classList.add('examHlPicked');
  examHlUi.picked = { el: sEl, sentence: sentence, docKey: examHlDocKey(st.examType, st.year, st.subject) };
  examHlShowBar();
  return true;
}
function examHlUnpick() {
  const p = examHlUi.picked;
  if (p && p.el && p.el.classList) p.el.classList.remove('examHlPicked');
}
function examHlBarEl() {
  let bar = document.getElementById('examHlFixBar');
  if (!bar && document.body) {
    bar = document.createElement('div');
    bar.id = 'examHlFixBar';
    bar.className = 'examMarkBar examHlFixBar';
    bar.setAttribute('role', 'toolbar');
    bar.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-hl]') : null;
      if (btn) examHlBarAction(btn.dataset.hl);
    });
    document.body.appendChild(bar);
  }
  return bar;
}
function examHlShowBar() {
  const bar = examHlBarEl();
  const p = examHlUi.picked;
  if (!bar || !p) return;
  const st = examDocsState;
  const k = examDocsSentenceKind(p.sentence, examHlContext(st.examType, st.year, st.subject, true));
  const fixed = k.src === 'fix';
  const now = k.c ? EXAM_HL_LABELS[k.c] : '色なし';
  const how = fixed ? '手で直した' : k.src === 'learn' ? '学習' : '自動';
  bar.innerHTML = '<span class="examMarkBarLabel">✏️<span class="examMarkBarText"> この文（今：' + now + '・' + how + '）</span></span>'
    + [['good', 'examHlGood'], ['bad', 'examHlBad'], ['none', '']].map(([c, cls]) =>
      '<button type="button" class="examMarkBarBtn examHlBarBtn ' + cls + (fixed && k.fix === c ? ' active' : '') + '" data-hl="' + c + '">' + EXAM_HL_LABELS[c] + '</button>').join('')
    + (fixed ? '<button type="button" class="examMarkBarBtn examMarkBarErase" data-hl="auto">自動に戻す</button>' : '')
    + '<button type="button" class="examMarkBarClose" data-hl="close" aria-label="閉じる">✕</button>';
  bar.classList.add('show');
}
function examHlHideBar() {
  examHlUnpick();
  examHlUi.picked = null;
  const bar = typeof document !== 'undefined' && document.getElementById ? document.getElementById('examHlFixBar') : null;
  if (bar && bar.classList) bar.classList.remove('show');
}
function examHlBarAction(what) {
  const p = examHlUi.picked;
  if (what === 'close' || !p) { examHlHideBar(); return; }
  if (what !== 'auto' && !EXAM_HL_CLASSES.includes(what)) return;
  saveExamHlFix(examHlSetFix(loadExamHlFix(), p.docKey, p.sentence, what === 'auto' ? null : what));
  examHlHideBar();
  renderExamDocs();
}
/* ▲▲▲ 採点実感の色分けの手直しと学習 ここまで ▲▲▲ */
