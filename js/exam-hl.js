/* ▼▼▼ 採点実感の色分けの手直しと学習（js/exam-hl.js、v34.7〜） ▼▼▼ */
// 採点実感の文の色分け（良い例・注意点）は、言い回しで自動に決める（js/exam-docs.js の examDocsClassifySentence）。
// ここでは、
//   ① 文ごとに手で直す（良い例・注意点・色なし・自動に戻す）
//   ② 直した文から言い回しを学び、ほかの文（ほかの年度・科目の採点実感も）の色分けに使う
// を受け持つ。決まる順は「手で直した文 ＞ 学んだ言い回し ＞ 自動」。
//
// 保存：ronshoExamHlFixV1（他の端末にも同期・手動バックアップの対象）
//   形：{ d: { "新司法試験|7|民法": { "<文>": { c: 'good'|'bad'|'none', at: 直した時刻, parts: [{ s, e, c }] } } }, ign: { "<言い回し>": 外した時刻 } }
//   文は位置ではなく文そのもので覚える（資料を作り直して段落がずれても効くように）。
//   parts（v34.8〜）は文の一部だけ直したところ。s, e は「前後の空白を除いた文」の中の字の位置（e の字は含まない）、
//   c は 'good'|'bad'|'none' か 'auto'（文全体を直した色を、ここだけ外して学習・自動に戻す）。文全体の c は無いこともある。
//   ign は「学んだ言い回し」の一覧で ✕ を押して、学習に使わないことにした言い回し。
//   ok は「候補」（v34.9〜）から ✓ で確定した言い回し（{ "<言い回し>": { c, at } }）。確定した言い回しは、それだけで文の色を決める。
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
// 条件をゆるめると関係のない文の色も変わるため、v34.9 からは、同じ色に直した2文以上に共通する言い回しを
// 「候補」として出し、利用者が ✓ で確定したものを使う（model.cand・ok）。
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
const EXAM_HL_CAND_MAX = 12;       // 候補を色ごとにいくつまで出すか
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
// 引数を書き換えないための写し（v34.8 までの保存には ok が無いので、そのときは空にする）
function examHlCopy(map) {
  const src = map && typeof map === 'object' ? map : {};
  return { d: Object.assign({}, src.d || {}), ign: Object.assign({}, src.ign || {}), ok: Object.assign({}, src.ok || {}) };
}
function examHlSetFix(map, docKey, sentence, c, now) {
  const src = map && typeof map === 'object' ? map : {};
  const out = examHlCopy(src);
  const key = examHlSentKey(sentence);
  if (!key) return out;
  const doc = Object.assign({}, out.d[docKey] || {});
  if (EXAM_HL_CLASSES.includes(c)) doc[key] = { c: c, at: now || Date.now() };
  else delete doc[key];
  if (Object.keys(doc).length > 0) out.d[docKey] = doc; else delete out.d[docKey];
  return out;
}
// 文の一部 [s, e)（前後の空白を除いた文の中の位置）の色を c にした新しい map を返す（c が null なら、そこを自動に戻す）。
// 文のほぼ全体（終わりの「。」は無くてもよい）なら、文全体を直す（examHlSetFix）のと同じにする
const EXAM_HL_PART_CLASSES = ['good', 'bad', 'none', 'auto'];
function examHlPartValid(x) {
  return !!x && typeof x === 'object' && Number.isInteger(x.s) && Number.isInteger(x.e) && x.s >= 0 && x.e > x.s && EXAM_HL_PART_CLASSES.includes(x.c);
}
function examHlCoversSentence(key, s, e) {
  const k = String(key || '');
  return s <= 0 && e >= k.length - (/。$/.test(k) ? 1 : 0);
}
function examHlSetPart(map, docKey, sentence, s, e, c, now) {
  const src = map && typeof map === 'object' ? map : {};
  const key = examHlSentKey(sentence);
  const color = EXAM_HL_CLASSES.includes(c) ? c : null;
  if (!key) return examHlCopy(src);
  s = Math.max(0, Math.min(key.length, Number(s) | 0));
  e = Math.max(0, Math.min(key.length, Number(e) | 0));
  while (s < e && /[\s　]/.test(key[s])) s++;
  while (e > s && /[\s　]/.test(key[e - 1])) e--;
  if (e <= s) return examHlCopy(src);
  if (examHlCoversSentence(key, s, e)) return examHlSetFix(map, docKey, key, color, now);
  const out = examHlCopy(src);
  const doc = Object.assign({}, out.d[docKey] || {});
  const rec = examHlFixValid(doc[key]) ? doc[key] : {};
  const whole = EXAM_HL_CLASSES.includes(rec.c) ? rec.c : '';
  const here = [];
  (Array.isArray(rec.parts) ? rec.parts : []).filter(examHlPartValid).forEach(x => {
    if (x.e <= s || x.s >= e) { here.push({ s: x.s, e: x.e, c: x.c }); return; }
    if (x.s < s) here.push({ s: x.s, e: s, c: x.c });
    if (x.e > e) here.push({ s: e, e: x.e, c: x.c });
  });
  // 自動に戻す：文全体を直していれば、ここだけ 'auto'（学習・自動の色）にする。直していなければ、直したところを消すだけ
  const nc = color || (whole ? 'auto' : '');
  if (nc) here.push({ s: s, e: e, c: nc });
  here.sort((x, y) => x.s - y.s || x.e - y.e);
  const merged = [];
  here.forEach(x => {
    const last = merged[merged.length - 1];
    if (last && last.c === x.c && x.s <= last.e) last.e = Math.max(last.e, x.e);
    else merged.push({ s: x.s, e: x.e, c: x.c });
  });
  // 文全体と同じ色のところ・文全体を直していないのに 'auto' のところは、書いておく意味が無いので除く
  const parts = merged.filter(x => x.c !== whole && !(x.c === 'auto' && !whole));
  if (!whole && parts.length === 0) delete doc[key];
  else {
    const r = { at: now || Date.now() };
    if (whole) r.c = whole;
    if (parts.length > 0) r.parts = parts;
    doc[key] = r;
  }
  if (Object.keys(doc).length > 0) out.d[docKey] = doc; else delete out.d[docKey];
  return out;
}
// 学んだ言い回しを使わないことにする（on=false で戻す。phrase が null なら全部戻す）
function examHlSetIgnore(map, phrase, on, now) {
  const out = examHlCopy(map);
  if (phrase == null) { out.ign = {}; return out; }
  // ✕ は、候補から確定した言い回しの確定も取り消す
  if (on) { out.ign[phrase] = now || Date.now(); delete out.ok[phrase]; } else delete out.ign[phrase];
  return out;
}
// 候補の言い回しを色 c に確定する（c が null なら確定をやめる）。確定したら、外した印は消す（v34.9〜）
function examHlSetOk(map, phrase, c, now) {
  const out = examHlCopy(map);
  if (!phrase) return out;
  if (EXAM_HL_CLASSES.includes(c)) { out.ok[phrase] = { c: c, at: now || Date.now() }; delete out.ign[phrase]; } else delete out.ok[phrase];
  return out;
}
// 直した文の一覧（学習に使う）：[{ t: 文, c, doc }]。文の一部だけ直したところ（v34.8〜）も、その部分の文を1つとして入れる
function examHlFixExamples(map) {
  const out = [];
  const d = (map && map.d) || {};
  Object.keys(d).forEach(docKey => {
    const doc = d[docKey];
    if (!examHlFixValid(doc)) return;
    Object.keys(doc).forEach(t => {
      const rec = doc[t];
      if (!rec || typeof rec !== 'object') return;
      if (EXAM_HL_CLASSES.includes(rec.c)) out.push({ t: t, c: rec.c, doc: docKey });
      (Array.isArray(rec.parts) ? rec.parts : []).forEach(x => {
        if (!examHlPartValid(x) || !EXAM_HL_CLASSES.includes(x.c)) return;
        const part = t.slice(x.s, x.e);
        if (examHlNorm(part).length >= EXAM_HL_NMIN) out.push({ t: part, c: x.c, doc: docKey, part: true });
      });
    });
  });
  return out;
}
// 直した文の数（文の一部だけ直したものも1文と数える）。docKey が無ければ全部
function examHlFixCount(map, docKey) {
  const d = (map && map.d) || {};
  const keys = docKey == null ? Object.keys(d) : [docKey];
  return keys.reduce((n, k) => n + (examHlFixValid(d[k]) ? Object.keys(d[k]).length : 0), 0);
}
// 読点（、，）で区切ったときの、位置 off を含む区切り [s, e)（文 key の中の位置。区切りの頭の空白は除く）
function examHlClauseRange(key, off) {
  const k = String(key || '');
  const re = /[^、，]*[、，]|[^、，]+$/g;
  let m, last = null;
  while ((m = re.exec(k)) !== null) {
    if (m[0] === '') break;
    let a = m.index;
    const b = m.index + m[0].length;
    while (a < b && /[\s　]/.test(k[a])) a++;
    last = { s: a, e: b };
    if (off < b) return last;
  }
  return last || { s: 0, e: k.length };
}
// 段落 text の位置 off を押したときに選ぶところ（段落の中の位置）。unit：'clause'＝読点まで、'sent'＝文全体
function examHlTapRange(text, off, unit) {
  const t = String(text || '');
  let a = 0;
  const sents = examDocsSplitSentences(t);
  for (let i = 0; i < sents.length; i++) {
    const sent = sents[i];
    const b = a + sent.length;
    if (off < b || i === sents.length - 1) {
      const key = examHlSentKey(sent);
      if (!key) return null;
      const ks = a + sent.indexOf(key);
      const r = unit === 'sent' ? { s: 0, e: key.length } : examHlClauseRange(key, Math.max(0, Math.min(key.length - 1, off - ks)));
      const sentence = { s: ks, e: ks + key.length };
      return { s: ks + r.s, e: ks + r.e, sentence: sentence, clause: examHlClauseRange(key, 0).e < key.length };
    }
    a = b;
  }
  return null;
}
// 段落ごとの範囲 [{ p, s, e }] を、文ごとの直すところ [{ p, sentence: 文, s, e: 文（前後の空白を除く）の中の位置 }] にする。見出しは除く
function examHlPiecesFromRanges(paras, ranges) {
  const out = [];
  (ranges || []).forEach(r => {
    const text = paras && typeof paras[r.p] === 'string' ? paras[r.p] : null;
    if (text == null || examDocsIsHeading(text)) return;
    let a = 0;
    examDocsSplitSentences(text).forEach(sent => {
      const key = examHlSentKey(sent);
      const ks = a + (key ? sent.indexOf(key) : 0);
      a += sent.length;
      if (!key) return;
      const s = Math.max(r.s, ks), e = Math.min(r.e, ks + key.length);
      if (e <= s || !key.slice(s - ks, e - ks).trim()) return;
      out.push({ p: r.p, sentence: key, s: s - ks, e: e - ks });
    });
  });
  return out;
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
      // 読点（，、）をまたぐ言い回し（「て，そ」「など，」）は、文の切れ目にたまたま重なっただけの切れ端なので使わない（v34.9）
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
  const all = examHlFixCount(map);
  html += '<div class="examHlEditPanel">'
    + '<div class="examHlEditHint">文を押すと読点（、）までの区切りを、なぞると選んだところ（文の一部・いくつかの文）を、良い例・注意点・色なしに直せます（下の帯の「文全体」で文ごとにも）。直した文から言い回しを学び、ほかの文（ほかの年度・科目の採点実感も）の色分けに使います。'
    + '<br>下線：<span class="examHlLegend examHlFix">手で直した</span> <span class="examHlLegend examHlLearn">学んだ言い回しで決めた</span>（色なしに直した文には付けません）'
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

// 手直しの最中に文を押したとき（exam-docs.js の click から）。扱ったら true。
// 押したところの読点（、）までの区切り（帯の「文全体」で文全体）を選び、画面の下の帯で直す（v34.8〜）
const examHlUi = { picked: null, progSel: '', progSelAt: 0 };
function examHlUnitOf() {
  const v = typeof loadExamDocsView === 'function' ? loadExamDocsView() : {};
  return v && v.hlUnit === 'sent' ? 'sent' : 'clause';
}
// 色分けを直している最中か（色分けを消していれば、直さない）
function examHlEditing() {
  return !!examDocsState.hlEdit && (typeof loadExamDocsView !== 'function' || loadExamDocsView().hl !== false);
}
function examHlHandleBodyClick(e) {
  const st = examDocsState;
  if (!examHlEditing()) return false;
  const t = e.target;
  if (!t || !t.closest) return false;
  const body = t.closest('.examDocBody');
  const panel = body && body.closest('.examDocPanel');
  if (!panel || panel.dataset.kind !== 'jikkan') return false;
  // 判例の下線・条文リンク・ボタンは、そちらを優先する
  if (t.closest('.lawRef, [data-act], a, button, input, select')) return false;
  // なぞって選んでいる最中は、選んだところで直す（examHlTakeSelection）。押して選んだ区切りがまだ残っているだけなら、続けて押せる
  const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
  if (sel && !sel.isCollapsed && String(sel).trim() && String(sel) !== examHlUi.progSel) return false;
  const pEl = t.closest('p[data-pi]');
  if (!pEl) return false;
  const paras = st.docParas && st.docParas.jikkan;
  const pi = Number(pEl.dataset.pi);
  const text = paras && typeof paras[pi] === 'string' ? paras[pi] : null;
  if (text == null || examDocsIsHeading(text)) return false;
  let off = typeof examMarksCaretOffset === 'function' ? examMarksCaretOffset(pEl, e.clientX, e.clientY) : null;
  if (off == null) {
    // 押した位置の字が分からないときは、押した文の頭
    const sEl = t.closest('[data-si]');
    if (!sEl) return false;
    const si = Number(sEl.dataset.si);
    off = examDocsSplitSentences(text).slice(0, si).reduce((n, x) => n + x.length, 0);
  }
  return examHlPickTap(pEl, pi, text, off, examHlUnitOf());
}
function examHlPickTap(pEl, pi, text, off, unit) {
  const st = examDocsState;
  const r = examHlTapRange(text, off, unit);
  if (!r) return false;
  const ranges = [{ p: pi, s: r.s, e: r.e }];
  examHlUi.picked = {
    docKey: examHlDocKey(st.examType, st.year, st.subject),
    ranges: ranges,
    pieces: examHlPiecesFromRanges(st.docParas.jikkan, ranges),
    tap: { p: pi, off: off, unit: unit, clause: r.clause }
  };
  if (!examHlUi.picked.pieces.length) { examHlUi.picked = null; return false; }
  examHlSelectDom(pEl, r.s, r.e);
  examHlShowBar();
  return true;
}
// 選んだところを画面でも見えるように、ブラウザの「選択」にする（iPad でもつまみで広げ・縮められる）
function examHlDomPoint(pEl, off) {
  if (typeof document === 'undefined' || !document.createTreeWalker) return null;
  const walker = document.createTreeWalker(pEl, 4 /* NodeFilter.SHOW_TEXT */, null);
  let n, acc = 0, last = null;
  while ((n = walker.nextNode())) {
    // 判例の印（百選○・⚖️）は資料の文ではないので数えない（exam-marks.js の examMarksTextOffset と同じ）
    if (n.parentElement && n.parentElement.closest && n.parentElement.closest('.examCaseBadge')) continue;
    const len = n.nodeValue.length;
    if (off < acc + len) return { node: n, off: off - acc };
    acc += len;
    last = n;
  }
  return last ? { node: last, off: last.nodeValue.length } : null;
}
function examHlSelectDom(pEl, s, e) {
  try {
    const a = examHlDomPoint(pEl, s), b = examHlDomPoint(pEl, e);
    if (!a || !b) return;
    const range = document.createRange();
    range.setStart(a.node, a.off);
    range.setEnd(b.node, b.off);
    const sel = window.getSelection();
    examHlUi.progSelAt = Date.now();
    sel.removeAllRanges();
    sel.addRange(range);
    examHlUi.progSel = String(sel);
  } catch (err) { examHlUi.progSel = ''; }
}
function examHlClearSelection() {
  examHlUi.progSel = '';
  try { const sel = window.getSelection && window.getSelection(); if (sel && sel.removeAllRanges) sel.removeAllRanges(); } catch (e) {}
}
// なぞって選んだとき（exam-marks.js の selectionchange から。r は examMarksSelectionRanges の値）。
// 色分けを直している最中の採点実感なら、マーカーの帯の代わりにこちらの帯を出して true
function examHlTakeSelection(r) {
  const st = examDocsState;
  if (!examHlEditing() || !r || r.kind !== 'jikkan') return false;
  const cur = examHlUi.picked;
  // 押して選んだ区切りを「選択」にしたときの知らせ。区切りのまま（読点・文全体の切り替えを残す）
  if (cur && (Date.now() - examHlUi.progSelAt < 600 || JSON.stringify(cur.ranges) === JSON.stringify(r.ranges))) return true;
  const pieces = examHlPiecesFromRanges(st.docParas && st.docParas.jikkan, r.ranges);
  if (typeof examMarksHideBar === 'function') examMarksHideBar();
  if (!pieces.length) return true;
  examHlUi.picked = { docKey: examHlDocKey(st.examType, st.year, st.subject), ranges: r.ranges, pieces: pieces, tap: null };
  examHlShowBar();
  return true;
}
function examHlBarEl() {
  let bar = document.getElementById('examHlFixBar');
  if (!bar && document.body) {
    bar = document.createElement('div');
    bar.id = 'examHlFixBar';
    bar.className = 'examMarkBar examHlFixBar';
    bar.setAttribute('role', 'toolbar');
    // ボタンを押しても選んだところが消えないように（パソコン）
    bar.addEventListener('mousedown', (e) => { if (e.target && e.target.closest && e.target.closest('button')) e.preventDefault(); });
    bar.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-hl]') : null;
      if (btn) examHlBarAction(btn.dataset.hl);
    });
    document.body.appendChild(bar);
  }
  return bar;
}
// 選んだところの今の色（どこも同じなら { c, how }、まちまちなら null）
function examHlPickedNow(p) {
  const st = examDocsState;
  const ctx = examHlContext(st.examType, st.year, st.subject, true);
  let now = undefined;
  p.pieces.forEach(pc => {
    examDocsSentencePieces(pc.sentence, ctx).forEach(x => {
      if (x.b <= pc.s || x.a >= pc.e || !pc.sentence.slice(Math.max(x.a, pc.s), Math.min(x.b, pc.e)).trim()) return;
      const v = { c: x.k.c, how: x.k.src === 'fix' ? '手で直した' : x.k.src === 'learn' ? '学習' : '自動' };
      if (now === undefined) now = v;
      else if (now && (now.c !== v.c || now.how !== v.how)) now = null;
    });
  });
  return now || null;
}
function examHlSnippet(t, max) {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
function examHlShowBar() {
  const bar = examHlBarEl();
  const p = examHlUi.picked;
  if (!bar || !p) return;
  const map = loadExamHlFix();
  const doc = map.d[p.docKey] || {};
  const anyFix = p.pieces.some(pc => Object.prototype.hasOwnProperty.call(doc, pc.sentence));
  const now = examHlPickedNow(p);
  const text = p.pieces.map(pc => pc.sentence.slice(pc.s, pc.e)).join('');
  const sents = new Set(p.pieces.map(pc => pc.p + '|' + pc.sentence)).size;
  const what = sents > 1 ? sents + '文' : '「' + examHlSnippet(text, 16) + '」';
  const nowLabel = now ? (now.c ? EXAM_HL_LABELS[now.c] : '色なし') + '・' + now.how : 'いろいろ';
  let html = '<span class="examMarkBarLabel">✏️<span class="examMarkBarText"> ' + escapeHtml(what) + '（今：' + nowLabel + '）</span></span>';
  // 押して選んだときは、読点（、）までと文全体を切り替えられる（文に読点が無ければ出さない）
  if (p.tap && p.tap.clause) {
    html += '<span class="examHlUnit">' + [['clause', '、まで'], ['sent', '文全体']].map(([u, label]) =>
      '<button type="button" class="examHlUnitBtn' + (p.tap.unit === u ? ' active' : '') + '" data-hl="unit-' + u + '" aria-pressed="' + (p.tap.unit === u) + '">' + label + '</button>').join('') + '</span>';
  }
  html += [['good', 'examHlGood'], ['bad', 'examHlBad'], ['none', '']].map(([c, cls]) =>
    '<button type="button" class="examMarkBarBtn examHlBarBtn ' + cls + (now && now.how === '手で直した' && now.c === (c === 'none' ? '' : c) ? ' active' : '') + '" data-hl="' + c + '">' + EXAM_HL_LABELS[c] + '</button>').join('')
    + (anyFix ? '<button type="button" class="examMarkBarBtn examMarkBarErase" data-hl="auto">自動に戻す</button>' : '')
    + '<button type="button" class="examMarkBarClose" data-hl="close" aria-label="閉じる">✕</button>';
  bar.innerHTML = html;
  bar.classList.add('show');
}
function examHlHideBar() {
  examHlUi.picked = null;
  const bar = typeof document !== 'undefined' && document.getElementById ? document.getElementById('examHlFixBar') : null;
  if (bar && bar.classList) bar.classList.remove('show');
}
// 選んだところ（pieces）を色 c（null なら自動に戻す）にした新しい map
function examHlApplyPieces(map, docKey, pieces, c, now) {
  let m = map;
  (pieces || []).forEach(pc => { m = examHlSetPart(m, docKey, pc.sentence, pc.s, pc.e, c, now); });
  return m;
}
function examHlBarAction(what) {
  const p = examHlUi.picked;
  if (what === 'close' || !p) { examHlClearSelection(); examHlHideBar(); return; }
  if (what === 'unit-clause' || what === 'unit-sent') {
    const unit = what === 'unit-sent' ? 'sent' : 'clause';
    if (typeof loadExamDocsView === 'function') { const v = loadExamDocsView(); v.hlUnit = unit; saveExamDocsView(v); }
    const st = examDocsState;
    const pEl = document.querySelector('.examDocPanel[data-kind="jikkan"] p[data-pi="' + p.tap.p + '"]');
    const text = st.docParas && st.docParas.jikkan ? st.docParas.jikkan[p.tap.p] : null;
    if (pEl && typeof text === 'string') examHlPickTap(pEl, p.tap.p, text, p.tap.off, unit);
    return;
  }
  if (what !== 'auto' && !EXAM_HL_CLASSES.includes(what)) return;
  saveExamHlFix(examHlApplyPieces(loadExamHlFix(), p.docKey, p.pieces, what === 'auto' ? null : what));
  examHlClearSelection();
  examHlHideBar();
  renderExamDocs();
}
/* ▲▲▲ 採点実感の色分けの手直しと学習 ここまで ▲▲▲ */
