/* ▼▼▼ 「⚙️ その他」の「🔗 引き継がれなかった学習記録」の画面（v35.7〜。前は duplicate-check.js） ▼▼▼
   ・論点名・本文が似ている今の論証を候補に出し、前の論証と今の論証を左右に並べて見比べてから引き継ぐ
   ・候補は出すだけで、自動では引き継がない（別の論証に付けてしまうと戻せないため）
   ・前の論証の本文は、残っているところから探す：引き継ぎに失敗したときの控え（orphanEntryArchive）→
     重複チェックで消した論証のアーカイブ → 「✍️ 書く」の履歴。どこにも無ければ、昔のバックアップ（.json）や
     Word（.docx）を選んでもらい、同じ論点名の本文を控えに足す（今の論証・学習記録は変えない）
   ・引き継ぎ・破棄そのもの（manualCarryOverStudyLog・discardOrphanedStudyLog）と控えの保存は duplicate-check.js */

const ORPHAN_CAND_MAX = 5;          // 見比べる画面に出す候補の数
const ORPHAN_CAND_MIN = 0.34;       // これより似ていないものは候補に出さない
const ORPHAN_CAND_STRONG = 0.6;     // これ以上は「かなり似ている」
const ORPHAN_SEARCH_MAX = 20;

let orphanedStudyLogVisible = false;
let orphanOpenTitle = '';           // 見比べる画面を開いている学習記録
let orphanTargetTitle = '';         // その引き継ぎ先に選んでいる論証
let orphanSearchQuery = '';
let orphanNotice = '';
let orphanRows = null;               // 最後に計算した一覧（見比べる相手を選び直すだけのときに使い回す）

// ---- 似ている度合い ----
function orphanNorm(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}
function orphanGrams(s, n) {
  const t = orphanNorm(s);
  const out = new Set();
  if (t && t.length < n) out.add(t);
  for (let i = 0; i + n <= t.length; i++) out.add(t.slice(i, i + n));
  return out;
}
// 論点名の2字の並びごとに、珍しいものほど重くする（「訴訟」「請求」だけが同じものを候補にしないため）
function orphanBuildIndex(list) {
  const df = new Map();
  const items = list.map(e => {
    const grams = orphanGrams(e.title, 2);
    grams.forEach(g => df.set(g, (df.get(g) || 0) + 1));
    return { e, grams, bodyNorm: orphanNorm(e.body), bodyGrams: null };
  });
  const weight = g => Math.log(1 + (list.length + 1) / (1 + (df.get(g) || 0)));
  return { items, weight };
}
function orphanWeighted(a, b, weight) {
  let inter = 0, wa = 0, wb = 0;
  a.forEach(g => { const w = weight(g); wa += w; if (b.has(g)) inter += w; });
  b.forEach(g => { wb += weight(g); });
  return { inter, wa, wb };
}
function orphanTitleSim(a, b, weight) {
  const { inter, wa, wb } = orphanWeighted(a, b, weight);
  if (!inter) return 0;
  const dice = 2 * inter / (wa + wb);
  // 片方の論点名が、もう片方にほぼ入っている（言葉を足した・削った）とき。短い論点名はどれにも入るので見ない
  const contain = Math.min(a.size, b.size) >= 3 ? 0.85 * inter / Math.min(wa, wb) : 0;
  return Math.max(dice, contain);
}
// 前の論点名の言葉が、今の論証の本文に出てくる割合（論点名を付け替えた論証を拾う）
function orphanTitleInBody(oldTitle, bodyNorm) {
  const grams = orphanGrams(oldTitle, 3);
  if (grams.size < 3 || !bodyNorm) return 0;
  let hit = 0;
  grams.forEach(g => { if (bodyNorm.includes(g)) hit++; });
  return hit / grams.size;
}
function orphanBodySim(oldGrams, item) {
  if (!item.bodyGrams) item.bodyGrams = orphanGrams(item.e.body, 2);
  if (!oldGrams.size || !item.bodyGrams.size) return 0;
  let inter = 0;
  oldGrams.forEach(g => { if (item.bodyGrams.has(g)) inter++; });
  return 2 * inter / (oldGrams.size + item.bodyGrams.size);
}
// old：{ title, subject, body }。本文が分かっていれば本文も比べ、分からなければ論点名の言葉が本文にあるかを見る
function orphanFindCandidates(old, index) {
  const titleGrams = orphanGrams(old.title, 2);
  const oldBody = old.body ? orphanGrams(old.body, 2) : null;
  const best = new Map();
  index.items.forEach(item => {
    const e = item.e;
    const title = orphanTitleSim(titleGrams, item.grams, index.weight);
    const body = oldBody ? orphanBodySim(oldBody, item) : null;
    const inBody = oldBody ? 0 : orphanTitleInBody(old.title, item.bodyNorm);
    let score = oldBody
      ? Math.max(title * 0.45 + body * 0.55, body * 0.9, title * 0.7)
      : Math.max(title, inBody >= 0.6 ? inBody * 0.55 : 0);
    if (old.subject && e.subject && old.subject !== e.subject) score *= 0.6;
    const sameHid = !!(old.hid && e.hid && old.hid === e.hid);
    if (sameHid) score = 1;
    if (score < ORPHAN_CAND_MIN) return;
    const prev = best.get(e.title);
    if (!prev || prev.score < score) best.set(e.title, { entry: e, score, title, body, inBody, sameHid });
  });
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, ORPHAN_CAND_MAX);
}

// ---- 前の論証の中身を、残っているところから探す ----
function orphanBuildOldContents(titles) {
  const want = new Set(titles);
  const out = {};
  titles.forEach(t => {
    const log = studyLog[t] || {};
    out[t] = { title: t, subject: log.subject || '', category: log.category || '', body: '', bodyHtml: '', year: '', from: '' };
  });
  const fill = (t, o, from) => {
    if (out[t].from || !o.body) return;
    Object.assign(out[t], {
      subject: o.subject || out[t].subject, category: o.category || out[t].category,
      body: o.body, bodyHtml: o.bodyHtml || '', year: o.year || '', from
    });
  };
  titles.forEach(t => {
    if (Object.prototype.hasOwnProperty.call(orphanEntryArchive, t)) fill(t, orphanEntryArchive[t] || {}, '控え');
  });
  dupArchiveList.forEach(item => {
    const e = item && item.entry;
    if (e && want.has(e.title)) fill(e.title, e, '重複チェックで消した論証');
  });
  const hist = typeof writeHistLoad === 'function' ? writeHistLoad() : {};
  Object.keys(hist).forEach(hid => {
    (Array.isArray(hist[hid]) ? hist[hid].slice().reverse() : []).forEach(v => {
      if (!v || !want.has(v.t)) return;
      out[v.t].hid = out[v.t].hid || hid;
      fill(v.t, { subject: v.subj, category: v.c, body: bodyHtmlToPlainText(v.b || ''), bodyHtml: v.b || '' }, '「✍️ 書く」の履歴');
    });
  });
  return out;
}
// 昔のバックアップ・Word の論証から、本文の分からない学習記録と同じ論点名のものを控えに足す。足した数を返す
function orphanFillFromEntries(list) {
  const olds = orphanBuildOldContents(findOrphanedStudyLogTitles());
  const byName = new Map();
  (list || []).forEach(e => {
    if (!e || typeof e.title !== 'string' || typeof e.body !== 'string' || !e.body) return;
    const k = orphanNorm(e.title);
    if (!byName.has(k) || e.title in olds) byName.set(k, e);
  });
  let count = 0;
  Object.keys(olds).forEach(t => {
    if (olds[t].body) return;
    const e = byName.get(orphanNorm(t));
    if (!e) return;
    orphanEntryArchive[t] = {
      subject: e.subject || '', category: e.category || '', body: e.body, year: e.year || '', importedAt: e.importedAt || null
    };
    count++;
  });
  if (count > 0) saveOrphanEntryArchive();
  return count;
}
async function orphanFillFromFiles(files) {
  let count = 0;
  const bad = [];
  for (const file of files) {
    try {
      let list;
      if (/\.docx$/i.test(file.name)) list = await parseSingleFile(file);
      else {
        const data = JSON.parse(await file.text());
        if (!data || !Array.isArray(data.entries)) throw new Error('論証が入っていません');
        list = data.entries.concat(Object.keys(data.orphanEntryArchive || {}).map(t => Object.assign({}, data.orphanEntryArchive[t], { title: t })));
      }
      count += orphanFillFromEntries(list);
    } catch (e) {
      console.error('前の本文を探すファイルを読めませんでした:', e);
      bad.push(file.name);
    }
  }
  orphanNotice = (count > 0 ? '📂 ' + count + '件の前の本文が見つかりました。' : '📂 同じ論点名の論証は見つかりませんでした。')
    + (bad.length ? '（読めなかったファイル：' + bad.join('、') + '）' : '');
  renderOrphanedStudyLog();
}

// ---- 表示 ----
function orphanPct(n) { return Math.round(n * 100) + '%'; }
function orphanCandReason(c) {
  if (c.sameHid) return '「✍️ 書く」の履歴で同じ論証';
  const parts = ['論点名 ' + orphanPct(Math.min(1, c.title))];
  if (c.body != null) parts.push('本文 ' + orphanPct(c.body));
  else if (c.inBody >= 0.6) parts.push('前の論点名の言葉が本文にある');
  return parts.join('・');
}
function orphanLogFlags(log) {
  const flags = [];
  if (!log) return flags;
  if (log.memorized) flags.push('✅ 暗記済み');
  if (log.starred) flags.push('😰 苦手');
  if (log.bookmarked) flags.push('🔖 ブックマーク');
  if (log.history && log.history.length) flags.push('学習' + log.history.length + '回');
  return flags;
}
function orphanLogDetailHtml(log) {
  const flags = orphanLogFlags(log);
  const dates = (log && log.history || []).slice().sort();
  return '<div class="dupEntryMeta">📊 ' + escapeHtml(flags.length ? flags.join('／') : '学習記録なし')
    + (dates.length ? '<br>📅 ' + escapeHtml((dates.length > 6 ? '…' : '') + dates.slice(-6).join('、')) : '')
    + (log && log.memo ? '<br>📝 ' + escapeHtml(log.memo) : '') + '</div>';
}
function orphanCandBtnHtml(entry, reason, strong) {
  const on = entry.title === orphanTargetTitle;
  return '<button type="button" class="orphanCandBtn' + (on ? ' active' : '') + '" aria-pressed="' + on + '" data-target="' + escapeHtml(entry.title) + '">'
    + '<span class="orphanCandTitle">' + (strong ? '⭐ ' : '') + escapeHtml(entry.title) + '</span>'
    + '<span class="orphanCandReason">' + escapeHtml([entry.subject, reason].filter(Boolean).join(' ／ ')) + '</span></button>';
}
function orphanSearchResultsHtml() {
  const words = orphanSearchQuery.split(/[\s\u3000]+/).map(orphanNorm).filter(Boolean);
  if (!words.length) return '';
  const subject = (studyLog[orphanOpenTitle] || {}).subject || '';
  const seen = new Set();
  const hits = [];
  entries.forEach(e => {
    const t = orphanNorm(e.title);
    const inTitle = words.every(w => t.includes(w));
    if (!inTitle) { const all = t + orphanNorm(e.body); if (!words.every(w => all.includes(w))) return; }
    if (seen.has(e.title)) return;
    seen.add(e.title);
    hits.push({ e, rank: (inTitle ? 2 : 0) + (subject && e.subject === subject ? 1 : 0), inTitle });
  });
  if (!hits.length) return '<div class="dupArchiveMeta">見つかりませんでした。</div>';
  hits.sort((a, b) => b.rank - a.rank);
  return '<div class="orphanCandList">' + hits.slice(0, ORPHAN_SEARCH_MAX).map(h => orphanCandBtnHtml(h.e, h.inTitle ? '論点名にある' : '本文にある', false)).join('') + '</div>'
    + (hits.length > ORPHAN_SEARCH_MAX ? '<div class="dupArchiveMeta">ほか' + (hits.length - ORPHAN_SEARCH_MAX) + '件。言葉を足すと絞れます。</div>' : '');
}
function orphanCompareHtml(old, cands) {
  const oldLog = studyLog[old.title];
  // 同じ論点名の論証が2つあるときは、候補に出した方を見せる
  const cand = cands.find(c => c.entry.title === orphanTargetTitle);
  const target = cand ? cand.entry : entries.find(e => e.title === orphanTargetTitle);
  const titleDiff = target ? dupCharDiffMarks(old.title, target.title || '') : null;
  const bodyDiff = target && old.body ? dupCharDiffMarks(old.body, target.body || '') : null;
  const meta = o => escapeHtml(o.subject || '科目不明') + (o.category ? ' ／ ' + escapeHtml(o.category) : '') + (o.year ? ' ／ 出題年: ' + buildYearHtml(o.year) : '');
  const body = (o, marks) => marks ? dupHighlightHtml(o.body || '', marks) : (o.bodyHtml || escapeHtml(o.body || ''));
  const left = '<div class="dupEntryCol"><div class="orphanColHead">前の論証（学習記録の元）</div>'
    + '<div class="dupEntryTitle">' + dupHighlightHtml(old.title, titleDiff && titleDiff.aDiff) + '</div>'
    + '<div class="dupEntryMeta">' + meta(old) + (old.from ? '<br>本文の出どころ：' + escapeHtml(old.from) : '') + '</div>'
    + orphanLogDetailHtml(oldLog)
    + (old.body ? '<div class="dupEntryBody orphanBody">' + body(old, bodyDiff && bodyDiff.aDiff) + '</div>'
      : '<div class="orphanNoBody">本文はアプリに残っていません。一覧の上の「📂 前の本文を探す」で、昔のバックアップか Word を選ぶと出せることがあります。</div>')
    + '</div>';
  let right = '<div class="dupEntryCol"><div class="orphanColHead">今の論証（引き継ぎ先）</div>';
  if (!target) {
    right += '<div class="orphanNoBody">上の候補か、検索で引き継ぎ先を選ぶと、ここに論証が出ます。</div></div>';
  } else {
    const tLog = studyLog[target.title];
    const a = (tLog && tLog.history || []).length, b = (oldLog && oldLog.history || []).length;
    right += '<div class="dupEntryTitle">' + dupHighlightHtml(target.title || '', titleDiff && titleDiff.bDiff) + '</div>'
      + '<div class="dupEntryMeta">' + meta(target) + '</div>'
      + orphanLogDetailHtml(tLog)
      + '<div class="dupEntryBody orphanBody">' + body(target, bodyDiff && bodyDiff.bDiff) + '</div>'
      + '<button type="button" class="dupArchiveRestoreBtn orphanedStudyLogLinkBtn">🔗 この論証に引き継ぐ（学習 ' + a + '回 → ' + (a + b) + '回）</button></div>';
  }
  return '<div class="orphanCompare">'
    + '<div class="orphanColHead">似ている論証' + (cands.length ? '（押すと下に出ます）' : '') + '</div>'
    + (cands.length ? '<div class="orphanCandList">' + cands.map(c => orphanCandBtnHtml(c.entry, orphanCandReason(c), c.score >= ORPHAN_CAND_STRONG)).join('') + '</div>'
      : '<div class="dupArchiveMeta">似ている論証は見つかりませんでした。下の検索で探せます。</div>')
    + '<input type="search" class="orphanedStudyLogTargetInput" value="' + escapeHtml(orphanSearchQuery) + '" placeholder="🔎 ほかの論証を探す（論点名・本文の言葉）" aria-label="引き継ぎ先の論証を探す">'
    + '<div class="orphanSearchResults">' + orphanSearchResultsHtml() + '</div>'
    + '<div class="dupPairEntries">' + left + right + '</div></div>';
}
function renderOrphanedStudyLogToggle(count) {
  const btn = document.getElementById('orphanedStudyLogToggleBtn');
  if (!btn) return;
  btn.textContent = (orphanedStudyLogVisible ? '▼ 一覧を隠す' : '▶ 一覧を表示する') + '（' + count + '件）';
}
// reuse：論証も学習記録も変わっていない（開く・相手を選ぶ）ときは、候補を計算し直さない
function renderOrphanedStudyLog(reuse) {
  const wrap = document.getElementById('orphanedStudyLogWrap');
  if (!wrap) return;
  const titles = findOrphanedStudyLogTitles();
  renderOrphanedStudyLogToggle(titles.length);
  wrap.style.display = orphanedStudyLogVisible ? '' : 'none';
  // 閉じているあいだは作らない（候補の計算を、その他タブを開くたびに走らせない）
  if (!orphanedStudyLogVisible) { wrap.innerHTML = ''; return; }
  const noticeHtml = orphanNotice ? '<div class="orphanNotice" role="status">' + escapeHtml(orphanNotice) + '</div>' : '';
  if (titles.length === 0) {
    wrap.innerHTML = noticeHtml + '<div class="dupCheckEmpty">引き継がれなかった学習記録はありません。</div>';
    return;
  }
  if (reuse !== true || !orphanRows) {
    const index = orphanBuildIndex(entries);
    const olds = orphanBuildOldContents(titles);
    // 似ている候補のあるものから順に
    orphanRows = titles.map(t => ({ old: olds[t], cands: orphanFindCandidates(olds[t], index) }))
      .sort((a, b) => (b.cands.length ? b.cands[0].score : 0) - (a.cands.length ? a.cands[0].score : 0));
  }
  const rows = orphanRows;
  if (!rows.some(r => r.old.title === orphanOpenTitle)) orphanOpenTitle = '';
  const rowsHtml = rows.map(({ old, cands }) => {
    const open = old.title === orphanOpenTitle;
    const flags = orphanLogFlags(studyLog[old.title]);
    const top = cands[0];
    return '<div class="dupArchiveRow orphanedStudyLogRow" data-orphan-title="' + escapeHtml(old.title) + '">'
      + '<div class="dupArchiveInfo">'
      + '<div class="dupArchiveTitle">' + escapeHtml(old.title) + '</div>'
      + '<div class="dupArchiveMeta">' + escapeHtml([old.subject || '科目不明', flags.length ? flags.join('・') : '記録なし', old.body ? '前の本文あり' : '前の本文なし'].join(' ／ ')) + '</div>'
      + (open ? '' : '<div class="orphanTopCand">' + (top
        ? (top.score >= ORPHAN_CAND_STRONG ? '⭐ ' : '') + '候補：<b>' + escapeHtml(top.entry.title) + '</b>（' + escapeHtml(orphanCandReason(top)) + '）' + (cands.length > 1 ? ' ほか' + (cands.length - 1) + '件' : '')
        : '似ている論証なし') + '</div>')
      + '</div>'
      + '<div class="dupArchiveActions">'
      + '<button type="button" class="orphanCompareBtn" aria-expanded="' + open + '">' + (open ? '▲ 閉じる' : '🔍 見比べる') + '</button>'
      + '<button type="button" class="dupArchivePurgeBtn orphanedStudyLogDiscardBtn">🗑 破棄</button>'
      + '</div>'
      + (open ? orphanCompareHtml(old, cands) : '')
      + '</div>';
  }).join('');
  const withCand = rows.filter(r => r.cands.length).length;
  const noBody = rows.filter(r => !r.old.body).length;
  const html = noticeHtml
    + '<div class="dupCheckSummary">' + titles.length + '件、引き継ぎ先が見つからなかった学習記録があります（似ている候補あり ' + withCand + '件。⭐ はかなり似ているもの）。</div>'
    + (noBody ? '<div class="orphanFill"><label class="orphanFillBtn">📂 前の本文を探す<input type="file" class="orphanFillInput" accept=".json,.docx" multiple></label>'
      + '<span class="dupArchiveMeta">' + noBody + '件は前の本文がアプリに残っていません。昔のバックアップ（.json）か Word（.docx）を選ぶと、同じ論点名の本文を見比べに使います（今の論証・学習記録は変わりません）。</span></div>' : '')
    + rowsHtml;
  // 同期で描き直されても、検索の入力を続けられるように
  const act = document.activeElement;
  const typing = act && act.classList && act.classList.contains('orphanedStudyLogTargetInput') ? [act.selectionStart, act.selectionEnd] : null;
  wrap.innerHTML = html;
  if (typing) {
    const input = wrap.querySelector('.orphanedStudyLogTargetInput');
    if (input) { input.focus({ preventScroll: true }); input.setSelectionRange(typing[0], typing[1]); }
  }
}
function orphanOpen(title) {
  orphanSearchQuery = '';
  orphanNotice = '';
  orphanTargetTitle = '';
  orphanOpenTitle = orphanOpenTitle === title ? '' : title;
  if (orphanOpenTitle) {
    const row = (orphanRows || []).find(r => r.old.title === title);
    if (row && row.cands.length) orphanTargetTitle = row.cands[0].entry.title;
  }
  renderOrphanedStudyLog(true);
}
function orphanHandleClick(e) {
  const row = e.target.closest('.orphanedStudyLogRow');
  if (!row) return;
  const oldTitle = row.dataset.orphanTitle;
  if (e.target.closest('.orphanCompareBtn')) { orphanOpen(oldTitle); return; }
  const cand = e.target.closest('.orphanCandBtn');
  if (cand) { orphanTargetTitle = cand.dataset.target; renderOrphanedStudyLog(true); return; }
  if (e.target.closest('.orphanedStudyLogLinkBtn')) {
    const targetTitle = orphanTargetTitle;
    if (manualCarryOverStudyLog(oldTitle, targetTitle)) {
      orphanOpenTitle = '';
      orphanNotice = '🔗 「' + oldTitle + '」の学習記録を「' + targetTitle + '」に引き継ぎました。';
      renderAll();
    } else {
      orphanNotice = '⚠️ 引き継げませんでした（論証か学習記録が、同期などで変わっています）。';
    }
    status.textContent = orphanNotice;
    renderOrphanedStudyLog();
    return;
  }
  if (e.target.closest('.orphanedStudyLogDiscardBtn')) {
    if (!confirm('「' + oldTitle + '」の学習記録を破棄しますか？（元に戻せません）')) return;
    if (discardOrphanedStudyLog(oldTitle)) {
      orphanNotice = '🗑 「' + oldTitle + '」の学習記録を破棄しました。';
      status.textContent = orphanNotice;
      renderOrphanedStudyLog();
    }
  }
}
(function orphanInitEvents() {
  const btn = document.getElementById('orphanedStudyLogToggleBtn');
  if (btn) btn.addEventListener('click', () => {
    orphanedStudyLogVisible = !orphanedStudyLogVisible;
    orphanNotice = '';
    renderOrphanedStudyLog();
  });
  const wrap = document.getElementById('orphanedStudyLogWrap');
  if (!wrap) return;
  wrap.addEventListener('click', orphanHandleClick);
  wrap.addEventListener('input', (e) => {
    if (!e.target.classList.contains('orphanedStudyLogTargetInput')) return;
    orphanSearchQuery = e.target.value;
    const res = wrap.querySelector('.orphanSearchResults');
    if (res) res.innerHTML = orphanSearchResultsHtml();
  });
  wrap.addEventListener('change', (e) => {
    if (e.target.classList.contains('orphanFillInput') && e.target.files.length) orphanFillFromFiles([...e.target.files]);
  });
})();
registerSettingsPageRenderer(renderOrphanedStudyLog);
/* ▲▲▲ 引き継がれなかった学習記録の画面 ここまで ▲▲▲ */
