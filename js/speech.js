/* ▼▼▼ 新規追加：論証の読み上げ機能（既存の変数・関数名と一切重複しない名前空間で実装） ▼▼▼
   既存の entries / studyLog などには一切触れていません。ブラウザ標準の音声合成（Web Speech API）を使用します。 */
let speechQueue = [];
let speechIndex = 0;
let speechIsPlaying = false;
let speechGapTimer = null;
// 読み上げを始める準備中（無音の音声が流れ始めるのを待っている間）か。この間は止まって
// いるとは見なさない
let speechPreparing = false;
let speechPrepareId = 0;
// 今読んでいる部分（'title' か 'body'）。読み直すときはこの部分の頭から読む
let speechPart = 'title';
// 一時停止・ほかのアプリの音で止めたとき、▶で続きから読む部分（無ければ null＝タイトルから）
let speechResumePart = null;
// 本文の続きから読むときの位置（読み上げ用に整えた本文の文字の番号。止めたときに読んでいた文の頭）
let speechResumeOffset = 0;
// 今読んでいる本文（読み上げ用に整えた文）と、最後に届いた区切り（onboundary）の位置。
// 一時停止したとき、読んでいた文の頭を求めるのに使う
let speechBodyText = '';
let speechBodyCharIndex = -1;
// iPadでは speechSynthesis の pause()/resume() が当てにならない（再開しても黙ったまま・一時停止の
// まま固まる。v34.4の記録で確認）。そこで一時停止は「止めて、読んでいた文の頭を覚えておく」にし、
// ▶でその文の頭から読み直す（v34.5）。文の区切りは「。」「！」「？」と改行
function speechSentenceStart(text, idx) {
  const s = String(text || '');
  if (!(idx > 0) || s.length === 0) return 0;
  let k = Math.min(Math.floor(idx), s.length) - 1;
  while (k >= 0 && !/[。．！？!?\n]/.test(s[k])) k--;
  let start = k + 1;
  while (start < s.length && /\s/.test(s[start])) start++;
  // 最後の文を読み終えたところで止めたときは、最後の文の頭から
  if (start >= s.length) return k > 0 ? speechSentenceStart(s, k) : 0;
  return start;
}
// 今の部分（タイトル・本文）で、読み直すならどこからか（本文なら読んでいた文の頭）
function speechCurrentOffset(part) {
  return part === 'body' ? speechSentenceStart(speechBodyText, speechBodyCharIndex) : 0;
}
function rememberSpeechResumePoint(part) {
  speechResumePart = part || speechPart;
  speechResumeOffset = speechCurrentOffset(speechResumePart);
}
function speechResumeLabel() {
  if (speechResumePart !== 'body') return 'タイトル';
  return speechResumeOffset > 0 ? '本文の続き（読んでいた文の頭）' : '本文';
}
// ロック画面・コントロールセンター・イヤホンなど、システムから届く再生・一時停止の指示（Media Session）。
// iPadでは、読み上げの声や無音の音声が鳴り始めた直後に、だれも押していないのにシステムから
// 「一時停止」の指示が届く（v34.4の記録で確認：▶の0.1〜1.2秒後）。これに従っていたため、▶を押す
// たびに止まり、再生→一時停止を繰り返していた（v34.5で修正）。自分で音を鳴らし始めてからこの時間の
// うちに届いた一時停止・停止の指示は聞かない
const SPEECH_SYSTEM_PAUSE_IGNORE_MS = 3000;
let speechOwnSoundStartAt = 0;
function markSpeechOwnSoundStart() {
  speechOwnSoundStartAt = Date.now();
}
// 'run'＝指示に従う、'ignore'＝聞かない
function speechSystemCommandVerdict(action, now, ownStartAt, playing) {
  if (action === 'play') return playing ? 'ignore' : 'run';
  if (action === 'pause' && !playing) return 'ignore';
  if (playing && now - ownStartAt <= SPEECH_SYSTEM_PAUSE_IGNORE_MS) return 'ignore';
  return 'run';
}
function onSpeechSystemCommand(action) {
  const name = action === 'play' ? '再生' : action === 'pause' ? '一時停止' : '停止';
  const v = speechSystemCommandVerdict(action, Date.now(), speechOwnSoundStartAt, speechIsPlaying);
  if (v === 'ignore') {
    if (speechIsPlaying || action === 'play') {
      speechLogAdd('システム（ロック画面・イヤホンなど）から' + name + 'の指示が来たが、'
        + (action === 'play' ? 'もう読み上げ中なので' : '音を鳴らし始めた直後なので（iPadが自分で送ってくる）') + '聞かない');
    }
    if (speechIsPlaying) {
      try { navigator.mediaSession.playbackState = 'playing'; } catch (e) {}
    }
    return;
  }
  speechLogAdd('システム（ロック画面・イヤホンなど）から' + name + 'の指示が来た');
  if (action === 'play') startSpeech('system');
  else if (action === 'pause') pauseSpeech('system');
  else stopSpeech();
}
// 話しかけ（発話）の組の番号。自分で止めた・次へ進んだ後に、古い発話から遅れて届いた
// 「終わった」「切られた」の知らせを無視するために使う
let speechRunId = 0;
// ▶を押した時刻と、その直後に声が切られたときの読み直しの回数
let speechStartedAt = 0;
let speechInterruptRetries = 0;
// ▶を押してからこの時間のうちに声が切られたのは、音の種類の切り替えのせい（自分のせい）と
// 見なしてすぐ読み直す。それより後に切られたのは、ほかのアプリ（作業用BGMなど）が音を
// 使い始めたせいと見なして、読み直さずに止める（読み直すとBGMを止めてしまうため）
const SPEECH_START_WINDOW_MS = 5000;
const SPEECH_INTERRUPT_RETRY_MS = 500;
const SPEECH_MAX_INTERRUPT_RETRIES = 3;
// 無音の音声が流れ始めてから、話し始めるまでに置く間（音の切り替えが落ち着くのを待つ）
const SPEECH_AUDIO_SETTLE_MS = 350;
// しばらく読んだ後に声が切られたとき・無音の音声が止められたときに、ほかのアプリ（作業用BGMなど）
// に切り替わったのか、この画面の音同士（読み上げの声と無音の音声）がぶつかっただけなのかを
// 見分けるまでの間。v34.3 では見分けずにすぐ止めていたため、iPadで読み上げの声が無音の音声を
// 止めた（または逆）だけでも「BGMに切り替わった」と見なし、読み上げがすぐ止まっていた（v34.4で修正）
const SPEECH_LATE_INTERRUPT_CHECK_MS = 800;
const SPEECH_MAX_LATE_RETRIES = 3;
let speechLateRetries = 0;
const SPEECH_SILENT_PAUSE_CHECK_MS = 1000;
const SPEECH_SILENT_PAUSE_MAX_WAITS = 3;
let speechSilentPauseCheckId = 0;
// 読み上げの記録（止まってしまったわけを実機で確かめるため。この端末のメモリの中だけで、
// 保存・同期・バックアップはしない）。読み上げタブの「🔧 読み上げの記録」に出す
const SPEECH_LOG_MAX = 60;
let speechLog = [];
function speechLogTime(ms) {
  const d = new Date(ms);
  const two = (n) => (n < 10 ? '0' : '') + n;
  return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()) + '.' + Math.floor(d.getMilliseconds() / 100);
}
function speechLogText(log) {
  return log.map(r => speechLogTime(r.at) + ' ' + r.msg).join('\n');
}
function speechLogAdd(msg) {
  speechLog.push({ at: Date.now(), msg: String(msg) });
  if (speechLog.length > SPEECH_LOG_MAX) speechLog.splice(0, speechLog.length - SPEECH_LOG_MAX);
  renderSpeechLog();
}
function renderSpeechLog() {
  try {
    const box = document.getElementById('speechLogBox');
    const el = document.getElementById('speechLogList');
    if (!box || !el || box.open !== true) return;
    el.textContent = speechLog.length ? speechLogText(speechLog) : '（まだ記録はありません。▶ 再生を押すと記録が始まります）';
  } catch (e) {}
}
function speechPartLabel(part) {
  return part === 'body' ? '本文' : 'タイトル';
}
// 今の音の様子（記録用）：音の種類・無音の音声・読み上げの状態
function speechAudioStateText() {
  const parts = [];
  try {
    if (typeof navigator !== 'undefined' && navigator.audioSession) parts.push('音の種類=' + navigator.audioSession.type);
  } catch (e) {}
  parts.push('無音の音声=' + (!speechSilentAudio ? 'なし' : (speechSilentAudio.paused === false ? '流れている' : '止まっている')));
  try {
    const synth = window.speechSynthesis;
    if (synth) parts.push('声=' + (synth.paused ? '一時停止' : synth.speaking ? '話している' : synth.pending ? '待ち' : '黙っている'));
  } catch (e) {}
  return parts.join('・');
}
// 画面を真っ黒にしている最中か（下の「画面を真っ黒にするモード」で使う。ほかの関数からも見るため先に宣言する）
let speechDarkOpen = false;
// 真っ黒の間は見えない読み上げ画面を描き直さず、戻ったときに1回だけ描き直す
let speechDarkCardStale = false;
const SPEECH_TITLE_BODY_PAUSE_MS = 700;
const SPEECH_ENTRY_PAUSE_MS = 1400;
// 「読み上げ」タブを開いたときに最初から選ばれている内容を、設定画面
// (js/settings.js)から変更できるようにする（drive-sync.jsで同期対象）
const SPEECH_DEFAULT_RATE_KEY = 'ronshoSpeechDefaultRateV1';
const SPEECH_RATE_OPTIONS = ['0.75', '1', '1.15', '1.25', '1.5', '2'];
function loadSpeechDefaultRate() {
  const raw = localStorage.getItem(SPEECH_DEFAULT_RATE_KEY);
  return SPEECH_RATE_OPTIONS.includes(raw) ? raw : '1.5';
}
function saveSpeechDefaultRate(rate) {
  localStorage.setItem(SPEECH_DEFAULT_RATE_KEY, String(rate));
}
const SPEECH_DEFAULT_IMPORTANCE_KEY = 'ronshoSpeechDefaultImportanceV1';
const SPEECH_IMPORTANCE_OPTIONS = ['all', '2', '1', '0'];
function loadSpeechDefaultImportance() {
  const raw = localStorage.getItem(SPEECH_DEFAULT_IMPORTANCE_KEY);
  return SPEECH_IMPORTANCE_OPTIONS.includes(raw) ? raw : 'all';
}
function saveSpeechDefaultImportance(v) {
  localStorage.setItem(SPEECH_DEFAULT_IMPORTANCE_KEY, String(v));
}
const SPEECH_DEFAULT_LOOP_KEY = 'ronshoSpeechDefaultLoopV1';
const SPEECH_LOOP_OPTIONS = ['none', 'one', 'all'];
function loadSpeechDefaultLoop() {
  const raw = localStorage.getItem(SPEECH_DEFAULT_LOOP_KEY);
  return SPEECH_LOOP_OPTIONS.includes(raw) ? raw : 'all';
}
function saveSpeechDefaultLoop(v) {
  localStorage.setItem(SPEECH_DEFAULT_LOOP_KEY, String(v));
}
const SPEECH_DEFAULT_INCLUDE_MEMORIZED_KEY = 'ronshoSpeechDefaultIncludeMemorizedV1';
function loadSpeechDefaultIncludeMemorized() {
  return localStorage.getItem(SPEECH_DEFAULT_INCLUDE_MEMORIZED_KEY) === '1';
}
function saveSpeechDefaultIncludeMemorized(v) {
  localStorage.setItem(SPEECH_DEFAULT_INCLUDE_MEMORIZED_KEY, v ? '1' : '0');
}
(() => {
  const rateSel = document.getElementById('speechRateSelect');
  if (rateSel) rateSel.value = loadSpeechDefaultRate();
  const importanceSel = document.getElementById('speechImportanceSelect');
  if (importanceSel) importanceSel.value = loadSpeechDefaultImportance();
  const loopSel = document.getElementById('speechLoopSelect');
  if (loopSel) loopSel.value = loadSpeechDefaultLoop();
  const includeMemorizedChk = document.getElementById('speechIncludeMemorizedChk');
  if (includeMemorizedChk) includeMemorizedChk.checked = loadSpeechDefaultIncludeMemorized();
})();
function clearSpeechGapTimer() {
  if (speechGapTimer) {
    clearTimeout(speechGapTimer);
    speechGapTimer = null;
  }
}
// 間（ま）を置いてから次を読む。待ち時間が終わったら speechGapTimer を空に戻し、
// 「いま間を置いている最中か」を画面復帰時の判定（recoverStalledSpeech）で使う
function scheduleSpeechGap(fn, ms) {
  clearSpeechGapTimer();
  speechGapTimer = setTimeout(() => {
    speechGapTimer = null;
    fn();
  }, ms);
}
// 一定時間ごとの「一時停止→再開」は、パソコンのChromeが約15秒で読み上げを
// 打ち切ってしまう不具合への対策。iPhone・iPadでは必要が無いうえ、画面を消して
// いる間にこれが動くと再開されずに止まったり、再開後に別の声に切り替わったり
// することがあるため、iPhone・iPadでは行わない
function speechIsAppleMobile(nav) {
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS 13以降のSafariはMacと同じUAを名乗るため、タッチ対応かどうかで見分ける
  return /Macintosh/.test(ua) && Number(nav.maxTouchPoints) > 1;
}
function speechNeedsKeepAlive(nav) {
  return !speechIsAppleMobile(nav);
}
let speechKeepAliveTimer = null;
// 見張り役：読み上げ中なのに止まっていたら（画面オフで端末に止められた等）、
// 一時停止状態なら再開し、何も話していなければ今の論証を頭から読み直す。
// 読み直しは1つの論証につき2回まで（端末が止め続ける場合に、同じ論証の
// 冒頭を何度も繰り返さないため）。論証を最後まで読むと回数を戻す
const SPEECH_WATCHDOG_MS = 3000;
const SPEECH_MAX_STALL_RETRIES = 2;
let speechWatchdogTimer = null;
let speechStallRetries = 0;
// 一時停止のまま固まっていたら、まず再開を試し、それでも次の見回りで固まっていたら
// 今の部分（タイトル・本文）の頭から読み直す（iPadでは、ほかの音に割り込まれた後に
// 再開を押しても声が戻らないことがあるため）
let speechResumeTried = false;
function speechWatchdogTick() {
  const synth = window.speechSynthesis;
  if (!speechLooksStalled(synth)) {
    speechResumeTried = false;
    return;
  }
  if (speechOtherAudioTookOver()) {
    // ほかのアプリ（作業用BGMなど）が音を使い始めた。読み直すとその音を止めてしまうので、止める
    speechLogAdd('見張り役：声が止まっていて、無音の音声も止められている（' + speechAudioStateText() + '）');
    pauseSpeechByOtherAudio();
    return;
  }
  if (synth.paused && !speechResumeTried) {
    speechResumeTried = true;
    speechLogAdd('見張り役：一時停止で固まっていたので再開する');
    markSpeechOwnSoundStart();
    try { synth.resume(); } catch (e) {}
    return;
  }
  speechResumeTried = false;
  if (speechStallRetries >= SPEECH_MAX_STALL_RETRIES) {
    if (speechStallRetries === SPEECH_MAX_STALL_RETRIES) {
      speechStallRetries++;
      speechLogAdd('見張り役：声が止まったまま。読み直しは2回までなので、これ以上読み直さない（' + speechAudioStateText() + '）');
    }
    return;
  }
  speechStallRetries++;
  speechLogAdd('見張り役：声が止まっていたので' + speechPartLabel(speechPart) + 'から読み直す（' + speechAudioStateText() + '）');
  speakCurrentEntry(speechPart, speechCurrentOffset(speechPart));
}
function startSpeechKeepAlive() {
  stopSpeechKeepAlive();
  speechWatchdogTimer = setInterval(speechWatchdogTick, SPEECH_WATCHDOG_MS);
  if (!speechNeedsKeepAlive(typeof navigator !== 'undefined' ? navigator : null)) return;
  speechKeepAliveTimer = setInterval(() => {
    if (!speechIsPlaying) return;
    if (window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
      window.speechSynthesis.pause();
      window.speechSynthesis.resume();
    }
  }, 10000);
}
function stopSpeechKeepAlive() {
  if (speechKeepAliveTimer) {
    clearInterval(speechKeepAliveTimer);
    speechKeepAliveTimer = null;
  }
  if (speechWatchdogTimer) {
    clearInterval(speechWatchdogTimer);
    speechWatchdogTimer = null;
  }
}

const SPEECH_DICT_KEY = 'ronshoSpeechDictV1';
const SPEECH_DICT_DEFAULT = [
  { word: '瑕疵', reading: 'かし' },
  { word: '相殺', reading: 'そうさい' },
  { word: '幇助', reading: 'ほうじょ' },
  { word: '教唆', reading: 'きょうさ' },
  { word: '心裡留保', reading: 'しんりりゅうほ' },
  { word: '表見代理', reading: 'ひょうけんだいり' },
  { word: '既判力', reading: 'きはんりょく' },
  { word: '不当利得', reading: 'ふとうりとく' },
  { word: '詐害行為', reading: 'さがいこうい' },
  { word: '帰責事由', reading: 'きせきじゆう' }
];
let speechDict = [];
function loadSpeechDict() {
  try {
    const raw = localStorage.getItem(SPEECH_DICT_KEY);
    speechDict = raw ? JSON.parse(raw) : SPEECH_DICT_DEFAULT.slice();
  } catch (e) {
    speechDict = SPEECH_DICT_DEFAULT.slice();
  }
}
function saveSpeechDict() {
  localStorage.setItem(SPEECH_DICT_KEY, JSON.stringify(speechDict));
  if (typeof window !== 'undefined' && typeof window.ronshoSyncNotifyChange === 'function') window.ronshoSyncNotifyChange();
}
loadSpeechDict();
function isKanjiChar(ch) {
  return /[一-鿿々〆〤]/.test(ch);
}
// 連続する漢字のかたまり（例:「金曜日」）を、登録済みの単語だけで
// 過不足なく端から端まで埋められる場合に限って分割する。「金」だけが
// 単独で登録されているからといって「金曜日」の頭だけをそれに置き換えて
// しまうと、別の場所の「お金」（かね）と読みを共有してしまい、片方を
// 直すともう片方も変わってしまう（同じ漢字でも組み合わせで読みが
// 変わることに対応できない）ため、埋めきれない場合はそのかたまり
// 全体を1つの未登録語として扱う
function tileKanjiRun(text, start, end, sortedDict) {
  const segs = [];
  let i = start;
  while (i < end) {
    const matched = sortedDict.find(d => i + d.word.length <= end && text.startsWith(d.word, i));
    if (!matched) return null;
    segs.push(matched);
    i += matched.word.length;
  }
  return segs;
}
function applySpeechDict(text) {
  if (!text) return '';
  const sorted = [...speechDict].filter(d => d.word).sort((a, b) => b.word.length - a.word.length);
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (isKanjiChar(text[i])) {
      let j = i + 1;
      while (j < text.length && isKanjiChar(text[j])) j++;
      const tiled = tileKanjiRun(text, i, j, sorted);
      if (tiled) {
        tiled.forEach(d => { out += d.reading; });
      } else {
        out += text.slice(i, j);
      }
      i = j;
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}
let speechDictListVisible = false;
function renderSpeechDictToggle() {
  const btn = document.getElementById('speechDictToggleBtn');
  if (!btn) return;
  btn.textContent = (speechDictListVisible ? '▼ 登録一覧を隠す' : '▶ 登録一覧を表示する') + '（' + speechDict.length + '件）';
}
function renderSpeechDictList() {
  const wrap = document.getElementById('speechDictListWrap');
  if (!wrap) return;
  wrap.style.display = speechDictListVisible ? '' : 'none';
  renderSpeechDictToggle();
  if (speechDict.length === 0) {
    wrap.innerHTML = '<div class="speechDictEmpty">登録された読み方はありません。</div>';
    return;
  }
  wrap.innerHTML = speechDict.map((d, idx) =>
    '<div class="speechDictRow" data-idx="' + idx + '">'
    + '<span class="speechDictWord">' + escapeHtml(d.word) + '</span>'
    + '<span class="speechDictArrow">→</span>'
    + '<span class="speechDictReading">' + escapeHtml(d.reading) + '</span>'
    + '<span class="speechDictDeleteBtn" data-idx="' + idx + '">🗑</span>'
    + '</div>'
  ).join('');
}
document.getElementById('speechDictAddBtn').addEventListener('click', () => {
  const wordInput = document.getElementById('speechDictWordInput');
  const readingInput = document.getElementById('speechDictReadingInput');
  const word = wordInput.value.trim();
  const reading = readingInput.value.trim();
  if (!word || !reading) {
    alert('表記と読みの両方を入力してください。');
    return;
  }
  const existingIdx = speechDict.findIndex(d => d.word === word);
  if (existingIdx !== -1) speechDict[existingIdx].reading = reading;
  else speechDict.push({ word, reading });
  saveSpeechDict();
  wordInput.value = '';
  readingInput.value = '';
  renderSpeechDictList();
});
document.getElementById('speechDictListWrap').addEventListener('click', (e) => {
  const deleteBtn = e.target.closest('.speechDictDeleteBtn');
  if (!deleteBtn) return;
  const idx = Number(deleteBtn.dataset.idx);
  speechDict.splice(idx, 1);
  saveSpeechDict();
  renderSpeechDictList();
});
document.getElementById('speechDictToggleBtn').addEventListener('click', () => {
  speechDictListVisible = !speechDictListVisible;
  renderSpeechDictList();
});
renderSpeechDictList();

// 読み上げ用に、音声合成が「えー」のような意味の無い音として読んでしまう
// 記号を整える。仮名の直後以外にある長音記号「ー」（例：見出しの前後に
// 置いた「ーーー」や、漢字・記号の直後の「ー」）は、直前の母音を伸ばす
// 音として発音されてしまうため取り除き、区切り線として使われがちな
// ダッシュ類は読点に置き換えて短い間にする
// 画面では見えないが音声合成が雑音のように読んでしまう文字（Wordなどから
// 貼り付けた際に混ざるゼロ幅文字・ソフトハイフン・制御文字・私用領域の記号など）
const SPEECH_INVISIBLE_CHAR_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFF\uE000-\uF8FF]/g;
function normalizeSpeechText(text) {
  if (!text) return '';
  return text
    .replace(SPEECH_INVISIBLE_CHAR_RE, '')
    .replace(/[―—─━‐－]+/g, '、')
    .replace(/(^|[^ぁ-ゖァ-ヺー])ー+/gm, '$1');
}
function speechTextFor(text) {
  return applySpeechDict(normalizeSpeechText(text));
}
// タイトルのうち、耳で聞いても役に立たない番号を読み上げから外す（v35.6〜。画面の表示と本文は変えない）。
//   留学費用の返還合意(長谷工コーポレーション事件;百選12,野村證券事件(83))
//   → 留学費用の返還合意(長谷工コーポレーション事件、野村證券事件)
// 外すのは「百選＋番号」と、「〜事件」「〜判決」「〜決定」のすぐ後ろのかっこに入った番号だけ。
// 「(1)総論」「〜の意義(2)」のような、論点の区別になる番号は残す
const SPEECH_TITLE_NO = '[A-ZＡ-Ｚ]?[0-9０-９]+(?:[-－‐の][0-9０-９]+)?[①-⑳]?(?:事件)?';
const SPEECH_TITLE_NO_LIST = SPEECH_TITLE_NO + '(?:\\s*[,，、・･]\\s*' + SPEECH_TITLE_NO + '(?=\\s*(?:[,，、・･;；)）〕\\]］]|$)))*';
const SPEECH_TITLE_NO_PAREN = '[(（〔\\[［]\\s*' + SPEECH_TITLE_NO_LIST + '\\s*[)）〕\\]］]';
const SPEECH_TITLE_HYAKUSEN_RE = new RegExp(
  '\\s*[;；,，、・･]?\\s*(?:(?:憲法|行政法?|民法|家族法|商法|会社法|民事訴訟法|民訴法?|刑法|刑事訴訟法|刑訴法?|労働法?)?(?:判例)?)百選'
  + '\\s*[ⅠⅡⅢ]?\\s*(?:[(（〔\\[［<＜〈]\\s*第?[0-9０-９]+版\\s*[)）〕\\]］>＞〉])?\\s*[-－‐]?\\s*'
  + SPEECH_TITLE_NO_LIST + '(?:\\s*' + SPEECH_TITLE_NO_PAREN + ')*', 'g');
const SPEECH_TITLE_CASE_NO_RE = new RegExp('(事件|判決|決定)(?:\\s*' + SPEECH_TITLE_NO_PAREN + ')+', 'g');
function speechTitleWithoutNumbers(title) {
  const src = String(title || '').replace(SPEECH_INVISIBLE_CHAR_RE, '');
  const cut = src.replace(SPEECH_TITLE_HYAKUSEN_RE, '\u0000').replace(SPEECH_TITLE_CASE_NO_RE, '$1');
  const out = cut
    .replace(/([(（〔\[［])[\s\u0000]*\u0000[\s;；,，、・･\u0000]*/g, '$1') // かっこの頭から外した
    .replace(/[\s\u0000]*\u0000[\s\u0000]*(?=[)）〕\]］]|$)/g, '') // かっこ・タイトルの終わりを外した
    .replace(/[\s\u0000]*\u0000[\s;；,，、・･\u0000]*/g, '、') // 間を外した
    .replace(/[(（〔\[［]\s*[)）〕\]］]/g, '') // 中身が無くなったかっこ
    .replace(/^、/, '')
    .trim();
  return out || src; // 番号だけのタイトルは、黙ってしまわないようそのまま読む
}
function speechTitleTextFor(title) {
  return speechTextFor(speechTitleWithoutNumbers(title));
}
// 画面を消した（ロックした）ときも読み上げが止まりにくいよう、読み上げ中は
// 無音の音声をループ再生してページを「音声再生中」の状態に保ち、ロック画面の
// 再生コントロール（Media Session）にも対応させる。ブラウザの音声合成そのものは
// 画面オフで止められることがあるため、端末によっては効かない
let speechSilentAudio = null;
function buildSilentWavUrl() {
  const sampleRate = 8000;
  const samples = sampleRate; // 1秒
  const buf = new ArrayBuffer(44 + samples);
  const v = new DataView(buf);
  const writeStr = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  writeStr(0, 'RIFF'); v.setUint32(4, 36 + samples, true); writeStr(8, 'WAVE');
  writeStr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  writeStr(36, 'data'); v.setUint32(40, samples, true);
  for (let i = 0; i < samples; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
function speechBackgroundEnabled() {
  const chk = document.getElementById('speechBackgroundChk');
  return !chk || chk.checked;
}
// iPadOS・iOS 17以降のSafariは、ページの音の種類を指定できる（navigator.audioSession）。
// 標準（auto）のままだと、ホーム画面に追加したアプリでは画面を消すと音が止められる
// ことがあるため、読み上げ中だけ「再生（playback）」＝音楽アプリと同じ扱いにする。
// この間は、ほかのアプリの音楽は止まる。読み上げを止めたら標準に戻す
function setSpeechAudioSession(type) {
  try {
    if (typeof navigator !== 'undefined' && navigator.audioSession) navigator.audioSession.type = type;
  } catch (e) {}
}
// 無音の音声を流し始める（音の種類を「再生」に切り替える）と、iPadではその切り替えの間に
// ほかのアプリ（作業用BGMなど）の音が止められ、同時に話し始めた読み上げの声が切られる
// ことがある。そこで、止まっていた無音の音声を流し始めたときは「流れ始めた」約束を返し、
// 読み上げはそれを待ってから話し始める（待つ必要が無いときは null）
const SPEECH_AUDIO_READY_MAX_MS = 1500;
// 無音の音声が本当に流れ始めたか（'playing' の知らせが来たか）。来ていたのに止まっていたら、
// ほかのアプリが音を使い始めたしるし（speechOtherAudioTookOver）
let speechSilentAudioConfirmed = false;
function onSpeechSilentAudioPlaying() {
  speechSilentAudioConfirmed = true;
  markSpeechOwnSoundStart();
  if (speechIsPlaying) speechLogAdd('無音の音声が流れ始めた');
}
// 無音の音声が止められたあと、読み上げの声の様子から次の手を決める。
// 'wait'＝間を置いている・準備中なのでもう少し見る、'keep'＝声は出続けている（読み上げの声が
// 無音の音声を止めただけ。iPadでは声と無音の音声が音を取り合うことがある）、'pause'＝声も止まった
// （ほかのアプリが音を使い始めた）
function speechSilentPauseVerdict(synth, waiting) {
  if (waiting) return 'wait';
  if (!synth) return 'pause';
  if (synth.speaking && !synth.paused) return 'keep';
  if (synth.pending && !synth.paused) return 'wait';
  return 'pause';
}
function onSpeechSilentAudioPaused() {
  if (!speechOtherAudioTookOver()) return;
  speechLogAdd('無音の音声が止められた（' + speechAudioStateText() + '）');
  // すぐには止めない。少し待って、読み上げの声も止まっていたときだけ止める
  const id = ++speechSilentPauseCheckId;
  let waits = 0;
  const check = () => {
    if (id !== speechSilentPauseCheckId || !speechOtherAudioTookOver()) return;
    let v = speechSilentPauseVerdict(window.speechSynthesis, !!(speechGapTimer || speechPreparing));
    if (v === 'wait') {
      if (waits < SPEECH_SILENT_PAUSE_MAX_WAITS) {
        waits++;
        setTimeout(check, SPEECH_SILENT_PAUSE_CHECK_MS);
        return;
      }
      v = speechSilentPauseVerdict(window.speechSynthesis, false);
      if (v === 'wait') v = 'pause';
    }
    if (v === 'keep') {
      // 声は出続けているので、ほかのアプリに切り替わったのではない。読み上げを続ける。
      // 無音の音声が止まっていることは、もう「BGMに切り替わった」しるしとしては使わない
      speechSilentAudioConfirmed = false;
      speechLogAdd('声は出続けているので、読み上げを続ける');
      return;
    }
    speechLogAdd('声も止まっている（' + speechAudioStateText() + '）');
    pauseSpeechByOtherAudio();
  };
  setTimeout(check, SPEECH_SILENT_PAUSE_CHECK_MS);
}
function speechOtherAudioTookOver() {
  return !!(speechIsPlaying && speechSilentAudio && speechSilentAudioConfirmed && speechSilentAudio.paused === true);
}
function startSpeechBackgroundAudio() {
  if (!speechBackgroundEnabled()) return null;
  setSpeechAudioSession('playback');
  let ready = null;
  try {
    if (!speechSilentAudio) {
      speechSilentAudio = new Audio(buildSilentWavUrl());
      speechSilentAudio.loop = true;
      speechSilentAudio.setAttribute('playsinline', '');
      try {
        speechSilentAudio.addEventListener('playing', onSpeechSilentAudioPlaying);
        speechSilentAudio.addEventListener('pause', onSpeechSilentAudioPaused);
      } catch (e) {}
    }
    const wasPlaying = speechSilentAudio.paused === false;
    if (!wasPlaying) speechSilentAudioConfirmed = false;
    const p = speechSilentAudio.play();
    if (p && p.then) {
      const settled = p.then(() => {}, () => {});
      if (!wasPlaying) {
        ready = Promise.race([settled, new Promise(resolve => setTimeout(resolve, SPEECH_AUDIO_READY_MAX_MS))]);
      }
    }
  } catch (e) {}
  setupSpeechMediaSession();
  return ready;
}
function stopSpeechBackgroundAudio() {
  speechSilentAudioConfirmed = false;
  if (speechSilentAudio) speechSilentAudio.pause();
  setSpeechAudioSession('auto');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
}
let speechMediaSessionReady = false;
function setupSpeechMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const e = speechQueue[speechIndex];
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: e ? e.title : '論証の読み上げ',
      artist: e ? (e.subject || '') : '',
      album: '論証集アプリ'
    });
    navigator.mediaSession.playbackState = 'playing';
  } catch (err) {}
  if (speechMediaSessionReady) return;
  speechMediaSessionReady = true;
  const handlers = {
    play: () => onSpeechSystemCommand('play'),
    pause: () => onSpeechSystemCommand('pause'),
    stop: () => onSpeechSystemCommand('stop'),
    nexttrack: () => speechStep(1),
    previoustrack: () => speechStep(-1)
  };
  Object.keys(handlers).forEach(action => {
    try { navigator.mediaSession.setActionHandler(action, handlers[action]); } catch (err) {}
  });
}
function speechSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}
// ▼ 声の選択：端末に入っている日本語の声から選んで固定できるようにする。
// 「おまかせ」のままだと端末の標準の声で読むため、OSの更新などで標準の声が
// 変わると読み上げの声も変わってしまう。声の一覧は端末ごとに違うので、
// 選んだ声はこの端末にだけ保存する（同期しない）
const SPEECH_VOICE_KEY = 'ronshoSpeechVoiceV1';
function loadSpeechVoiceUri() {
  try { return localStorage.getItem(SPEECH_VOICE_KEY) || ''; } catch (e) { return ''; }
}
function saveSpeechVoiceUri(uri) {
  try {
    if (uri) localStorage.setItem(SPEECH_VOICE_KEY, uri);
    else localStorage.removeItem(SPEECH_VOICE_KEY);
  } catch (e) {}
}
function speechJapaneseVoices(voices) {
  return (voices || []).filter(v => v && /^ja([-_]|$)/i.test(String(v.lang || '')));
}
function findSpeechVoice(voices, uri) {
  if (!uri) return null;
  const list = speechJapaneseVoices(voices);
  return list.find(v => v.voiceURI === uri) || list.find(v => v.name === uri) || null;
}
// iPhone・iPadでは、同じ名前の声（例：Kyoko）が「軽量」「高音質」など音質違いで
// 別々に入っていたり、同じ声が書き方の違うvoiceURIで2回届いたりして、選択肢に同じ
// 名前が並んでしまう。名前と音質が同じものは1つにまとめ、名前が同じで音質が違うものは
// 名前のあとに音質を書いて見分けられるようにする
function speechVoiceQuality(v) {
  const s = String((v && v.voiceURI) || '') + ' ' + String((v && v.name) || '');
  if (/premium/i.test(s)) return 'プレミアム';
  if (/enhanced/i.test(s)) return '高音質';
  if (/compact/i.test(s)) return '軽量';
  return '';
}
function speechVoiceLabelNote(notes) {
  const list = notes.filter(Boolean);
  return list.length ? '（' + list.join('・') + '）' : '';
}
function speechVoiceOptions(voices, savedUri) {
  const groups = [];
  const byKey = {};
  speechJapaneseVoices(voices).forEach(v => {
    const name = String(v.name || v.voiceURI || '');
    const uri = String(v.voiceURI || v.name || '');
    if (!uri) return;
    const quality = speechVoiceQuality(v);
    const key = name + '|' + quality;
    let g = byKey[key];
    if (!g) {
      g = byKey[key] = { name, quality, uri, isDefault: false };
      groups.push(g);
    } else if (savedUri && uri === savedUri) {
      // まとめた声のうち、選んであった方を残す（選択欄がその声を指せるように）
      g.uri = uri;
    }
    if (v.default) g.isDefault = true;
  });
  const nameCount = {};
  groups.forEach(g => { nameCount[g.name] = (nameCount[g.name] || 0) + 1; });
  return groups.map(g => ({
    uri: g.uri,
    label: g.name + speechVoiceLabelNote([nameCount[g.name] > 1 ? g.quality : '', g.isDefault ? '標準' : ''])
  }));
}
function speechAvailableVoices() {
  try { return window.speechSynthesis.getVoices() || []; } catch (e) { return []; }
}
function applySpeechVoice(utterance) {
  const v = findSpeechVoice(speechAvailableVoices(), loadSpeechVoiceUri());
  utterance.lang = 'ja-JP';
  if (!v) return;
  // 声を当てられなくても、標準の日本語の声で読み上げは続ける
  try {
    utterance.voice = v;
    utterance.lang = String(v.lang).replace('_', '-');
  } catch (e) {}
}
function renderSpeechVoiceSelect() {
  const sel = document.getElementById('speechVoiceSelect');
  if (!sel || !speechSupported()) return;
  const voices = speechJapaneseVoices(speechAvailableVoices());
  const saved = loadSpeechVoiceUri();
  let html = '<option value="">おまかせ（端末の標準の声）</option>';
  speechVoiceOptions(voices, saved).forEach(o => {
    html += '<option value="' + escapeHtml(o.uri) + '">' + escapeHtml(o.label) + '</option>';
  });
  const found = findSpeechVoice(voices, saved);
  if (saved && !found && voices.length > 0) {
    // 選んでいた声がこの端末から無くなった（OSの更新で消えた等）。選択は消さずに知らせる
    html += '<option value="' + escapeHtml(saved) + '">⚠ 選んでいた声が見つかりません（標準の声で読みます）</option>';
  }
  sel.innerHTML = html;
  // 一覧がまだ届いていないときは、該当する選択肢が無いので「おまかせ」表示になる
  sel.value = found ? found.voiceURI : saved;
}
(() => {
  const sel = document.getElementById('speechVoiceSelect');
  if (!sel || !speechSupported()) return;
  sel.addEventListener('change', () => {
    saveSpeechVoiceUri(sel.value);
    if (speechIsPlaying) renderSpeechStatus('🔊 次に読む部分（本文・次の論証）から、選んだ声で読みます。');
  });
  // iPhone・iPadでは、声の一覧がページを開いた直後には空のことがあるため、
  // 一覧が届いたとき・選択欄を触ったときにも作り直す
  sel.addEventListener('focus', renderSpeechVoiceSelect);
  try { window.speechSynthesis.addEventListener('voiceschanged', renderSpeechVoiceSelect); } catch (e) {}
  renderSpeechVoiceSelect();
  const testBtn = document.getElementById('speechVoiceTestBtn');
  if (testBtn) {
    testBtn.addEventListener('click', () => {
      if (speechIsPlaying) {
        renderSpeechStatus('読み上げ中は試し聞きできません。一時停止か停止をしてから押してください。');
        return;
      }
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance('この声で論証を読み上げます。');
      applySpeechVoice(u);
      const rateSel = document.getElementById('speechRateSelect');
      u.rate = rateSel ? Number(rateSel.value) || 1 : 1;
      window.speechSynthesis.speak(u);
    });
  }
})();
// ▲ 声の選択 ここまで
let speechWakeLock = null;
// 読み上げ中は画面が自動で消えないようにする（画面が消えるとiPadでは読み上げが
// 止まるため）。取得中に重ねて呼ばれても二重に取らないよう、取得中の約束を使い回す。
// 戻り値の約束は、取れたら true・取れなかったら false になる
let speechWakeLockPromise = null;
function acquireSpeechWakeLock() {
  if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return Promise.resolve(false);
  if (speechWakeLock) return Promise.resolve(true);
  if (!speechWakeLockPromise) {
    let p;
    try { p = Promise.resolve(navigator.wakeLock.request('screen')); } catch (e) { p = Promise.reject(e); }
    speechWakeLockPromise = p.then(lock => {
      speechWakeLockPromise = null;
      if (!speechIsPlaying && !speechDarkOpen) {
        // 取得を待つ間に読み上げが止められていたら、すぐ手放す
        try { lock.release().catch(() => {}); } catch (e) {}
        return false;
      }
      speechWakeLock = lock;
      lock.addEventListener('release', () => { if (speechWakeLock === lock) speechWakeLock = null; });
      return true;
    }, () => {
      speechWakeLockPromise = null;
      speechWakeLock = null;
      return false;
    });
  }
  return speechWakeLockPromise;
}
function releaseSpeechWakeLock() {
  if (speechWakeLock) {
    speechWakeLock.release().catch(() => {});
    speechWakeLock = null;
  }
}
// ▼ 画面を真っ黒にするモード：iPadでは画面を消すと（SafariでもiPadの仕組み上）
// 読み上げが止められるため、画面は点けたまま全体を真っ黒にして画面オフの代わりにする。
// うっかり触って戻らないよう、2回タップ（3秒以内）で戻る
const SPEECH_DARK_DOUBLE_TAP_MS = 3000;
let speechDarkLastTapAt = 0;
let speechDarkHintTimer = null;
function speechDarkTapAction(now, lastTapAt) {
  return lastTapAt > 0 && now - lastTapAt <= SPEECH_DARK_DOUBLE_TAP_MS ? 'close' : 'hint';
}
// iPad mini などの液晶の画面は、黒を映しても後ろのライトが点いたままなので、
// 真っ黒にするだけでは電池はあまり持たない。ウェブアプリからは明るさを変えられない
// ため、明るさを下げる方法を案内する
function speechDarkHintText(wakeLockOk, nav) {
  const brightness = speechIsAppleMobile(nav)
    ? '電池を長持ちさせるには、画面の右上から下へなぞって\nコントロールセンターを出し、明るさ（☀）をいちばん下にしてください。'
    : '電池を長持ちさせるには、画面の明るさをいちばん下にしてください。';
  const head = wakeLockOk
    ? '🌑 画面を暗くしました。読み上げは続きます。'
    : '⚠ 画面が自動で消えるのを止められませんでした。\niPadの「設定 → 画面表示と明るさ → 自動ロック」を「なし」にしてください。';
  return head + '\n\n' + brightness + '\n\n2回タップで戻ります';
}
const SPEECH_DARK_HINT_MS = 10000;
const SPEECH_DARK_HINT_WARN_MS = 15000;
// 真っ黒の間は、Safariの上の帯（theme-color の色で塗られる）も黒くする
let speechDarkSavedThemeColor = null;
function setSpeechDarkThemeColor(on) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta || !meta.setAttribute) return;
  if (on) {
    if (speechDarkSavedThemeColor === null) speechDarkSavedThemeColor = meta.getAttribute('content') || '';
    meta.setAttribute('content', '#000000');
  } else if (speechDarkSavedThemeColor !== null) {
    meta.setAttribute('content', speechDarkSavedThemeColor);
    speechDarkSavedThemeColor = null;
  }
}
function showSpeechDarkHint(text, ms) {
  const hint = document.getElementById('speechDarkHint');
  if (!hint) return;
  hint.textContent = text;
  hint.style.opacity = '1';
  if (speechDarkHintTimer) clearTimeout(speechDarkHintTimer);
  speechDarkHintTimer = setTimeout(() => { hint.style.opacity = '0'; }, ms);
}
function openSpeechDarkScreen() {
  const ov = document.getElementById('speechDarkOverlay');
  if (!ov) return;
  speechDarkOpen = true;
  speechDarkLastTapAt = 0;
  ov.classList.add('show');
  document.documentElement.classList.add('speechDarkActive');
  setSpeechDarkThemeColor(true);
  // 無音の音声・音の種類（audioSession）には触らない。v31.5 で真っ黒にするときに止めたら、
  // iPadで読み上げが止まってしまった（読み上げ中に音の種類が変わると切られるため）
  if (!speechIsPlaying) startSpeech();
  acquireSpeechWakeLock().then(ok => {
    if (!speechDarkOpen) return;
    showSpeechDarkHint(speechDarkHintText(ok, typeof navigator !== 'undefined' ? navigator : null), ok ? SPEECH_DARK_HINT_MS : SPEECH_DARK_HINT_WARN_MS);
  });
}
function closeSpeechDarkScreen() {
  const ov = document.getElementById('speechDarkOverlay');
  speechDarkOpen = false;
  speechDarkLastTapAt = 0;
  if (ov) ov.classList.remove('show');
  document.documentElement.classList.remove('speechDarkActive');
  setSpeechDarkThemeColor(false);
  if (!speechIsPlaying) releaseSpeechWakeLock();
  if (speechDarkCardStale) {
    speechDarkCardStale = false;
    renderSpeechCurrentCard();
  }
  // 真っ黒の間に止めていたクラウド同期の定期チェックを、ここで1回だけ行う（drive-sync.js）
  try { document.dispatchEvent(new Event('ronsho:speechDarkClosed')); } catch (e) {}
}
(() => {
  const ov = document.getElementById('speechDarkOverlay');
  const btn = document.getElementById('speechDarkBtn');
  if (!ov || !btn) return;
  btn.addEventListener('click', openSpeechDarkScreen);
  ov.addEventListener('click', () => {
    const now = Date.now();
    if (speechDarkTapAction(now, speechDarkLastTapAt) === 'close') {
      closeSpeechDarkScreen();
      return;
    }
    speechDarkLastTapAt = now;
    showSpeechDarkHint('もう一度タップすると戻ります', SPEECH_DARK_DOUBLE_TAP_MS);
  });
})();
// ▲ 画面を真っ黒にするモード ここまで
// 画面を消している間に端末が読み上げを止めてしまった場合、画面を点け直した
// ときに、読んでいた論証の頭から読み直す（読み上げ中のまま無音で固まらないように）
function speechLooksStalled(synth) {
  if (!speechIsPlaying || speechGapTimer || speechPreparing || !synth) return false;
  if (synth.paused) return true;
  return !synth.speaking && !synth.pending;
}
function recoverStalledSpeech() {
  if (!speechLooksStalled(window.speechSynthesis)) return;
  if (speechQueue.length === 0) return;
  if (speechOtherAudioTookOver()) {
    // 作業用BGMなどに切り替えて戻ってきたときは、勝手に読み直してBGMを止めない
    speechLogAdd('画面に戻ったら声も無音の音声も止まっていた（' + speechAudioStateText() + '）');
    pauseSpeechByOtherAudio();
    return;
  }
  speechLogAdd('画面に戻ったら声が止まっていたので' + speechPartLabel(speechPart) + 'から読み直す');
  speechStallRetries = 0;
  startSpeechBackgroundAudio();
  speakCurrentEntry(speechPart, speechCurrentOffset(speechPart));
}
document.addEventListener('visibilitychange', () => {
  if (speechIsPlaying) speechLogAdd(document.visibilityState === 'visible' ? '画面に戻った' : '画面から離れた（ほかのアプリ・画面オフ）');
  if (document.visibilityState !== 'visible' || !speechIsPlaying) return;
  if (!speechWakeLock) acquireSpeechWakeLock();
  setTimeout(recoverStalledSpeech, 1000);
});
function renderSpeechSubjectSelect() {
  const sel = document.getElementById('speechSubjectSelect');
  if (!sel) return;
  const subjects = getUniqueSubjects();
  const current = sel.value || 'all';
  let html = '<option value="all">📚 すべて</option>';
  subjects.forEach(s => {
    html += '<option value="' + escapeHtml(s) + '">' + getSubjectEmoji(s) + ' ' + escapeHtml(s) + '</option>';
  });
  sel.innerHTML = html;
  if ([...sel.options].some(o => o.value === current)) sel.value = current;
  renderSpeechCategorySelect();
}
function getSpeechCategories(subject) {
  const scoped = subject === 'all' ? entries : entries.filter(e => (e.subject || 'その他') === subject);
  const seen = [];
  scoped.forEach(e => {
    const c = e.category || '未分類';
    if (!seen.includes(c)) seen.push(c);
  });
  return seen;
}
function renderSpeechCategorySelect() {
  const sel = document.getElementById('speechCategorySelect');
  const subjectSel = document.getElementById('speechSubjectSelect');
  if (!sel) return;
  const subject = subjectSel ? subjectSel.value : 'all';
  const categories = getSpeechCategories(subject);
  const current = sel.value || 'all';
  let html = '<option value="all">すべての分野</option>';
  categories.forEach(c => {
    html += '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + '</option>';
  });
  sel.innerHTML = html;
  sel.value = [...sel.options].some(o => o.value === current) ? current : 'all';
}
function buildSpeechQueue() {
  const sel = document.getElementById('speechSubjectSelect');
  const subject = sel ? sel.value : 'all';
  const catSel = document.getElementById('speechCategorySelect');
  const category = catSel ? catSel.value : 'all';
  const importanceSel = document.getElementById('speechImportanceSelect');
  const importance = importanceSel ? importanceSel.value : 'all';
  const includeMemorized = document.getElementById('speechIncludeMemorizedChk').checked;
  return entries.filter(e => {
    if (subject !== 'all' && (e.subject || 'その他') !== subject) return false;
    if (category !== 'all' && (e.category || '未分類') !== category) return false;
    if (importance !== 'all' && (e.importance || 0) !== Number(importance)) return false;
    if (!includeMemorized && studyLog[e.title] && studyLog[e.title].memorized) return false;
    return true;
  });
}
function renderSpeechStatus(text) {
  const el = document.getElementById('speechStatus');
  if (el) el.textContent = text;
}
// ▼▼▼ 新規追加：読み上げ中の文章を読み仮名カードで表示・直接編集する機能
// 表示中の論証（タイトル・本文）を、辞書登録済みの単語は「読み」に、
// まだ辞書に無い漢字のかたまりは「そのままの表記」に置き換えた断片列に
// 分解する。カード側では断片ごとに編集可能なspanとして表示し、そこを
// 直接編集すると読み方辞書（speechDict）にそのまま反映される
let speechFuriganaVisible = false;
function buildFuriganaSegments(text) {
  if (!text) return [];
  const sorted = [...speechDict].filter(d => d.word).sort((a, b) => b.word.length - a.word.length);
  const segments = [];
  let i = 0;
  while (i < text.length) {
    if (isKanjiChar(text[i])) {
      let j = i + 1;
      while (j < text.length && isKanjiChar(text[j])) j++;
      // [i, j)は連続する漢字のかたまり。applySpeechDictと同じ理由で、
      // このかたまり全体を登録済みの単語だけで埋めきれる場合に限って
      // 分割し、埋めきれない場合はかたまり全体を1つの未登録語として扱う
      const tiled = tileKanjiRun(text, i, j, sorted);
      if (tiled) {
        tiled.forEach(d => segments.push({ type: 'dict', word: d.word, reading: d.reading }));
      } else {
        segments.push({ type: 'kanji', word: text.slice(i, j) });
      }
      i = j;
      continue;
    }
    let j = i + 1;
    while (j < text.length && !isKanjiChar(text[j])) j++;
    segments.push({ type: 'plain', text: text.slice(i, j) });
    i = j;
  }
  return segments;
}
function buildFuriganaHtml(text) {
  return buildFuriganaSegments(text).map(seg => {
    if (seg.type === 'dict') {
      return '<span class="speechFuriganaWord" contenteditable="true" data-word="' + escapeHtml(seg.word)
        + '" title="「' + escapeHtml(seg.word) + '」の読み方（編集すると辞書に反映されます）">' + escapeHtml(seg.reading) + '</span>';
    }
    if (seg.type === 'kanji') {
      return '<span class="speechFuriganaWord speechFuriganaUnregistered" contenteditable="true" data-word="' + escapeHtml(seg.word)
        + '" title="まだ読み方辞書に無い単語です。読み方を入力すると登録されます">' + escapeHtml(seg.word) + '</span>';
    }
    // 見えない文字は、読み仮名カード上で「⚠」として場所が分かるように表示する
    return escapeHtml(seg.text).replace(SPEECH_INVISIBLE_CHAR_RE, '<span class="speechInvisibleChar" title="見えない文字（読み上げでは飛ばします）">⚠</span>').replace(/\n/g, '<br>');
  }).join('');
}
function renderSpeechFuriganaCard(e) {
  const wrap = document.getElementById('speechFuriganaCard');
  if (!wrap) return;
  if (!speechFuriganaVisible || !e) {
    wrap.innerHTML = '';
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = '';
  wrap.innerHTML = '<div class="speechFuriganaNote">💡 読み方が違う単語はタップして直接修正できます。点線の単語はまだ読み方辞書に登録されていない漢字です（読み方を入力すると登録されます）。</div>'
    + '<div class="speechFuriganaText">' + buildFuriganaHtml(e.title) + '</div>'
    + '<div class="speechFuriganaText speechFuriganaBody">' + buildFuriganaHtml(e.body) + '</div>';
}
function saveFuriganaWordEdit(span) {
  const word = span.getAttribute('data-word');
  const newReading = span.textContent.trim();
  if (!word || !newReading) return;
  const wasUnregistered = span.classList.contains('speechFuriganaUnregistered');
  if (wasUnregistered && newReading === word) return; // 未編集のまま外れた場合は何もしない
  const idx = speechDict.findIndex(d => d.word === word);
  if (idx !== -1) {
    if (speechDict[idx].reading === newReading) return;
    speechDict[idx].reading = newReading;
  } else {
    speechDict.push({ word: word, reading: newReading });
  }
  saveSpeechDict();
  status.textContent = '🔤 「' + word + '」の読み方を「' + newReading + '」として読み方辞書に反映しました。';
  renderSpeechDictList();
  // 同じ単語が文章中の別の箇所にも出てくる場合、そちらの表示にも反映されるよう再描画する
  if (speechQueue.length > 0) renderSpeechFuriganaCard(speechQueue[speechIndex]);
}
const speechCurrentCardEl = document.getElementById('speechCurrentCard');
if (speechCurrentCardEl) {
  speechCurrentCardEl.addEventListener('focusout', (evt) => {
    const span = evt.target.closest ? evt.target.closest('.speechFuriganaWord') : null;
    if (span) saveFuriganaWordEdit(span);
  });
  speechCurrentCardEl.addEventListener('keydown', (evt) => {
    if (evt.key !== 'Enter') return;
    const span = evt.target.closest ? evt.target.closest('.speechFuriganaWord') : null;
    if (!span) return;
    evt.preventDefault();
    span.blur();
  });
  speechCurrentCardEl.addEventListener('click', (evt) => {
    const btn = evt.target.closest ? evt.target.closest('#speechFuriganaToggleBtn') : null;
    if (!btn) return;
    speechFuriganaVisible = !speechFuriganaVisible;
    btn.classList.toggle('active', speechFuriganaVisible);
    renderSpeechFuriganaCard(speechQueue[speechIndex]);
  });
}
// ▲▲▲ 読み仮名カード ここまで ▲▲▲
function renderSpeechCurrentCard() {
  if (speechDarkOpen) {
    // 真っ黒の間は見えないので描き直さない（電池を使わないように）。戻ったときに描き直す
    speechDarkCardStale = true;
    return;
  }
  const el = document.getElementById('speechCurrentCard');
  if (!el) return;
  if (speechQueue.length === 0) {
    el.innerHTML = '<div class="speechEmpty">対象の論証がありません。科目や「暗記済みも含める」の設定を見直してください。</div>';
    return;
  }
  const e = speechQueue[speechIndex];
  el.innerHTML = '<div class="speechProgress">' + (speechIndex + 1) + ' / ' + speechQueue.length + '問</div>'
    + '<div class="speechMeta">' + escapeHtml(e.subject || '') + ' ｜ ' + escapeHtml(e.category || '') + '</div>'
    + '<div class="speechTitleRow">'
    + '<div class="speechTitle">' + escapeHtml(e.title) + '</div>'
    + '<span class="speechFuriganaToggleBtn' + (speechFuriganaVisible ? ' active' : '') + '" id="speechFuriganaToggleBtn" title="読み仮名を表示・編集">🔤 読み仮名</span>'
    + '</div>'
    + '<div class="speechBody">' + linkifyLawRefs((e.bodyHtml || escapeHtml(e.body || '')), e.subject) + '</div>'
    + '<div id="speechFuriganaCard" class="speechFuriganaCard"></div>';
  renderSpeechFuriganaCard(e);
}
function advanceSpeechAfterEntry() {
  if (!speechIsPlaying) return;
  speechStallRetries = 0;
  speechLateRetries = 0;
  // 次に読むのは（次の・同じ）論証のタイトル。この間に一時停止したら、▶でタイトルから読む
  speechPart = 'title';
  speechBodyCharIndex = -1;
  const loopSel = document.getElementById('speechLoopSelect');
  const loopMode = loopSel ? loopSel.value : 'none';
  if (loopMode === 'one') {
    scheduleSpeechGap(() => { if (speechIsPlaying) speakCurrentEntry(); }, SPEECH_ENTRY_PAUSE_MS);
  } else if (speechIndex < speechQueue.length - 1) {
    speechIndex++;
    scheduleSpeechGap(() => { if (speechIsPlaying) speakCurrentEntry(); }, SPEECH_ENTRY_PAUSE_MS);
  } else if (loopMode === 'all') {
    speechIndex = 0;
    scheduleSpeechGap(() => { if (speechIsPlaying) speakCurrentEntry(); }, SPEECH_ENTRY_PAUSE_MS);
  } else {
    speechIsPlaying = false;
    stopSpeechKeepAlive();
    releaseSpeechWakeLock();
    stopSpeechBackgroundAudio();
    renderSpeechStatus('🎉 すべて読み上げが終了しました。');
  }
}
// 声が切られたとき：▶の直後（音の切り替えのせい）ならすぐ読み直す（'retry'）。それ以外は、
// 少し待ってから、ほかのアプリに切り替わったのかを見分ける（'check'）
function speechInterruptAction(now, startedAt, retries) {
  if (now - startedAt <= SPEECH_START_WINDOW_MS && retries < SPEECH_MAX_INTERRUPT_RETRIES) return 'retry';
  return 'check';
}
// しばらく読んだ後に声が切られて、少し待った後の判断。無音の音声が止められていれば、ほかの
// アプリ（作業用BGMなど）に切り替わったので止める（'pause'）。無音の音声が流れたままなら、
// ほかのアプリではなく、この画面の無音の音声が流れ直したときに声が切られただけなので、
// 切られた部分から読み直す（'retry'。1つの論証で3回まで）。無音の音声を使っていない
// （「画面オフでも続ける」を外している）ときは見分けられないので止める
function speechLateInterruptVerdict(tookOver, silentPlaying, retries) {
  if (tookOver) return 'pause';
  if (silentPlaying && retries < SPEECH_MAX_LATE_RETRIES) return 'retry';
  return 'pause';
}
function speechSilentAudioPlayingNow() {
  return !!(speechBackgroundEnabled() && speechSilentAudio && speechSilentAudio.paused === false);
}
function stopSpeechWithError() {
  speechIsPlaying = false;
  speechPreparing = false;
  stopSpeechKeepAlive();
  releaseSpeechWakeLock();
  stopSpeechBackgroundAudio();
  renderSpeechStatus('読み上げ中にエラーが発生しました。');
}
// 声が切られたとき（'interrupted'・'canceled'）。自分で止めたり次へ進んだりした場合は
// 発話の組の番号が変わっているので何もしない
function handleSpeechUtteranceError(evt, runId, part) {
  if (runId !== speechRunId || !speechIsPlaying) return;
  const err = evt && evt.error;
  speechLogAdd('声が切られた（' + speechPartLabel(part) + '・' + String(err) + '・▶から' + Math.round((Date.now() - speechStartedAt) / 1000) + '秒・' + speechAudioStateText() + '）');
  if (err !== 'interrupted' && err !== 'canceled') {
    stopSpeechWithError();
    return;
  }
  if (speechOtherAudioTookOver()) {
    pauseSpeechByOtherAudio(part);
    return;
  }
  if (speechInterruptAction(Date.now(), speechStartedAt, speechInterruptRetries) === 'retry') {
    speechInterruptRetries++;
    speechLogAdd('▶の直後なので' + speechPartLabel(part) + 'から読み直す');
    const offset = speechCurrentOffset(part);
    scheduleSpeechGap(() => {
      if (speechIsPlaying && runId === speechRunId) speakCurrentEntry(part, offset);
    }, SPEECH_INTERRUPT_RETRY_MS);
    return;
  }
  // 少し待ってから見分ける（この間は「間を置いている」扱いなので、見張り役は読み直さない）
  scheduleSpeechGap(() => {
    if (!speechIsPlaying || runId !== speechRunId) return;
    const v = speechLateInterruptVerdict(speechOtherAudioTookOver(), speechSilentAudioPlayingNow(), speechLateRetries);
    if (v === 'retry') {
      speechLateRetries++;
      speechLogAdd('無音の音声は流れたまま（ほかのアプリではない）ので、' + speechPartLabel(part) + 'から読み直す');
      speakCurrentEntry(part, speechCurrentOffset(part));
      return;
    }
    speechLogAdd('ほかのアプリに切り替わったと見なす（' + speechAudioStateText() + '）');
    pauseSpeechByOtherAudio(part);
  }, SPEECH_LATE_INTERRUPT_CHECK_MS);
}
// ほかのアプリ（作業用BGMなど）が音を使い始めたので、読み上げを止める。▶を押すと、
// 止めたときに読んでいた部分（タイトル・本文）の頭から読む
function pauseSpeechByOtherAudio(part) {
  if (!speechIsPlaying) return;
  speechLogAdd('⏸ 読み上げを止めた（ほかのアプリの音に切り替わったと見なした）');
  rememberSpeechResumePoint(part || speechPart);
  speechIsPlaying = false;
  speechPreparing = false;
  speechRunId++;
  clearSpeechGapTimer();
  stopSpeechKeepAlive();
  try { window.speechSynthesis.cancel(); } catch (e) {}
  releaseSpeechWakeLock();
  stopSpeechBackgroundAudio();
  renderSpeechStatus('⏸ ほかのアプリの音（作業用BGMなど）に切り替わったので、読み上げを止めました。「▶ 再生」を押すと、この論証の' + speechResumeLabel() + 'から読みます。');
}
// startPart が 'body' なら、タイトルをとばして本文から読む（bodyOffset があれば本文のその位置から）
function speakCurrentEntry(startPart, bodyOffset) {
  if (!speechSupported()) {
    renderSpeechStatus('お使いのブラウザは読み上げ機能に対応していません。');
    return;
  }
  if (speechQueue.length === 0) return;
  const e = speechQueue[speechIndex];
  speechPreparing = false;
  const runId = ++speechRunId;
  renderSpeechCurrentCard();
  clearSpeechGapTimer();
  const synth = window.speechSynthesis;
  synth.cancel();
  // 一時停止のまま新しく話しかけても声が出ない端末があるため、一時停止を解いておく
  try { if (synth.paused) synth.resume(); } catch (err) {}
  const rateSel = document.getElementById('speechRateSelect');
  const rate = rateSel ? Number(rateSel.value) || 1 : 1;
  const speakBody = (offset) => {
    if (!speechIsPlaying || runId !== speechRunId) return;
    speechPart = 'body';
    const text = speechTextFor(e.body);
    // 読み方辞書を直した等で本文が短くなっていたら頭から
    const from = offset > 0 && offset < text.length ? offset : 0;
    speechBodyText = text;
    speechBodyCharIndex = from;
    const bodyUtterance = new SpeechSynthesisUtterance(from > 0 ? text.slice(from) : text);
    // 読み上げ中に声を選び直したときも、本文から新しい声になるよう、ここで当てる
    applySpeechVoice(bodyUtterance);
    bodyUtterance.rate = rate;
    bodyUtterance.onstart = () => {
      if (runId !== speechRunId) return;
      markSpeechOwnSoundStart();
      speechLogAdd('話し始めた（本文' + (from > 0 ? '・続きから' : '') + '）');
    };
    bodyUtterance.onboundary = (evt) => {
      if (runId !== speechRunId || !evt || typeof evt.charIndex !== 'number') return;
      speechBodyCharIndex = from + evt.charIndex;
    };
    bodyUtterance.onend = () => {
      if (runId !== speechRunId) return;
      speechLogAdd('読み終わった（本文）');
      advanceSpeechAfterEntry();
    };
    bodyUtterance.onerror = (evt) => handleSpeechUtteranceError(evt, runId, 'body');
    markSpeechOwnSoundStart();
    synth.speak(bodyUtterance);
  };
  renderSpeechStatus('🔊 読み上げ中… (' + (speechIndex + 1) + ' / ' + speechQueue.length + ')');
  startSpeechKeepAlive();
  setupSpeechMediaSession();
  if (startPart === 'body') {
    speakBody(bodyOffset || 0);
    return;
  }
  speechPart = 'title';
  speechBodyCharIndex = -1;
  const titleUtterance = new SpeechSynthesisUtterance(speechTitleTextFor(e.title));
  applySpeechVoice(titleUtterance);
  titleUtterance.rate = rate;
  titleUtterance.onstart = () => {
    if (runId !== speechRunId) return;
    markSpeechOwnSoundStart();
    speechLogAdd('話し始めた（タイトル）');
  };
  titleUtterance.onend = () => {
    if (!speechIsPlaying || runId !== speechRunId) return;
    speechLogAdd('読み終わった（タイトル）');
    scheduleSpeechGap(() => speakBody(0), SPEECH_TITLE_BODY_PAUSE_MS);
  };
  titleUtterance.onerror = (evt) => handleSpeechUtteranceError(evt, runId, 'title');
  markSpeechOwnSoundStart();
  synth.speak(titleUtterance);
}
// iPhone・iPadでは、ページで最初の読み上げは画面を押した瞬間に始めないと声が出ない。
// 無音の音声を待ってから話し始めるときのために、押した瞬間に無音の発話を1つ入れておく
// （話し始めるときに取り消すので、声には出ない）
function unlockSpeechSynthesis() {
  try {
    const u = new SpeechSynthesisUtterance('');
    u.volume = 0;
    window.speechSynthesis.speak(u);
  } catch (e) {}
}
// source が 'system' なら、ロック画面・イヤホンなどシステムからの指示（記録に書き分けるため。
// ボタンから呼ばれたときはクリックの知らせが渡る）
function startSpeech(source) {
  if (!speechSupported()) {
    renderSpeechStatus('お使いのブラウザは読み上げ機能に対応していません。');
    return;
  }
  acquireSpeechWakeLock();
  speechStallRetries = 0;
  speechInterruptRetries = 0;
  speechLateRetries = 0;
  speechResumeTried = false;
  speechStartedAt = Date.now();
  speechSilentPauseCheckId++;
  markSpeechOwnSoundStart();
  speechLogAdd((source === 'system' ? '▶ システムから再生した' : '▶ 再生を押した') + '（' + speechAudioStateText() + '）');
  // 読み上げ中（声が出ずに固まっているなど）に▶を押したら、今読んでいる文の頭から読み直す
  if (speechIsPlaying && !speechPreparing && speechQueue.length > 0) rememberSpeechResumePoint(speechPart);
  if (speechQueue.length === 0) {
    speechQueue = buildSpeechQueue();
    speechIndex = 0;
    speechResumePart = null;
    speechResumeOffset = 0;
  } else {
    speechIndex = Math.min(speechIndex, speechQueue.length - 1);
  }
  speechIsPlaying = true;
  // 一時停止の続きも、止めた文の頭から新しく話しかける（pause()/resume() は使わない。v34.5）
  const go = () => {
    if (speechQueue.length === 0) {
      // 読む論証が無い（科目・分野などの絞り込みで0件）。カードに案内が出る
      speechIsPlaying = false;
      stopSpeechKeepAlive();
      releaseSpeechWakeLock();
      stopSpeechBackgroundAudio();
      renderSpeechCurrentCard();
      renderSpeechStatus('');
      return;
    }
    const part = speechResumePart || 'title';
    const offset = part === 'body' ? speechResumeOffset : 0;
    speechResumePart = null;
    speechResumeOffset = 0;
    renderSpeechCurrentCard();
    speakCurrentEntry(part, offset);
  };
  const ready = startSpeechBackgroundAudio();
  if (!ready) {
    go();
    return;
  }
  // 無音の音声が流れ始め、音の切り替えが落ち着いてから話し始める（作業用BGMなどを
  // 止める切り替えの最中に話し始めると、声が切られて黙ってしまうため）
  unlockSpeechSynthesis();
  speechPreparing = true;
  const prepareId = ++speechPrepareId;
  renderSpeechStatus('🔊 読み上げの準備中…');
  renderSpeechCurrentCard();
  ready.then(() => {
    setTimeout(() => {
      if (prepareId !== speechPrepareId || !speechPreparing || !speechIsPlaying) return;
      speechLogAdd('準備ができた（' + speechAudioStateText() + '）');
      speechPreparing = false;
      go();
    }, SPEECH_AUDIO_SETTLE_MS);
  });
}
// 一時停止：iPadでは speechSynthesis の pause()/resume() が当てにならない（再開しても黙ったまま、
// 一時停止のまま固まる）ため、声は止めて（cancel）、読んでいた文の頭を覚えておき、▶でそこから読む（v34.5）
function pauseSpeech(source) {
  if (!speechSupported()) return;
  if (speechIsPlaying) {
    speechLogAdd(source === 'system' ? '⏸ システムからの一時停止で止めた' : '⏸ 一時停止を押した');
    // 準備中（まだ話し始めていない）なら、▶で読む予定の部分をそのまま残す
    if (!speechPreparing) rememberSpeechResumePoint(speechPart);
  }
  speechIsPlaying = false;
  speechPreparing = false;
  speechRunId++;
  clearSpeechGapTimer();
  stopSpeechKeepAlive();
  const synth = window.speechSynthesis;
  try { synth.cancel(); } catch (e) {}
  try { if (synth.paused) synth.resume(); } catch (e) {}
  releaseSpeechWakeLock();
  stopSpeechBackgroundAudio();
  renderSpeechStatus('⏸ 一時停止中（▶ 再生で' + speechResumeLabel() + 'から読みます）');
}
function stopSpeech() {
  if (!speechSupported()) return;
  if (speechIsPlaying) speechLogAdd('⏹ 停止した');
  speechIsPlaying = false;
  speechPreparing = false;
  speechResumePart = null;
  speechResumeOffset = 0;
  speechRunId++;
  clearSpeechGapTimer();
  stopSpeechKeepAlive();
  const synth = window.speechSynthesis;
  synth.cancel();
  // 一時停止のまま止めると、次の▶で声が出ないことがあるため解いておく
  try { if (synth.paused) synth.resume(); } catch (e) {}
  releaseSpeechWakeLock();
  stopSpeechBackgroundAudio();
  renderSpeechStatus('⏹ 停止しました');
}
function speechStep(delta) {
  if (speechQueue.length === 0) return;
  const wasPlaying = speechIsPlaying;
  speechIsPlaying = false;
  speechPreparing = false;
  speechResumePart = null;
  speechResumeOffset = 0;
  speechRunId++;
  clearSpeechGapTimer();
  window.speechSynthesis.cancel();
  speechIndex = Math.min(Math.max(speechIndex + delta, 0), speechQueue.length - 1);
  renderSpeechCurrentCard();
  if (wasPlaying) {
    speechIsPlaying = true;
    speakCurrentEntry();
  }
}
(function setupSpeechLogBox() {
  const box = document.getElementById('speechLogBox');
  if (!box || !box.addEventListener) return;
  box.addEventListener('toggle', renderSpeechLog);
  const copyBtn = document.getElementById('speechLogCopyBtn');
  if (copyBtn && copyBtn.addEventListener) {
    copyBtn.addEventListener('click', () => {
      const text = speechLogText(speechLog);
      const done = () => { copyBtn.textContent = '✅ コピーしました'; setTimeout(() => { copyBtn.textContent = '📋 コピー'; }, 2000); };
      try {
        navigator.clipboard.writeText(text).then(done, () => { copyBtn.textContent = '⚠ コピーできませんでした'; });
      } catch (e) { copyBtn.textContent = '⚠ コピーできませんでした'; }
    });
  }
})();
document.getElementById('speechPlayBtn').addEventListener('click', startSpeech);
document.getElementById('speechPauseBtn').addEventListener('click', pauseSpeech);
document.getElementById('speechStopBtn').addEventListener('click', stopSpeech);
document.getElementById('speechNextBtn').addEventListener('click', () => speechStep(1));
document.getElementById('speechPrevBtn').addEventListener('click', () => speechStep(-1));
document.getElementById('speechSubjectSelect').addEventListener('change', () => {
  stopSpeech();
  renderSpeechCategorySelect();
  speechQueue = buildSpeechQueue();
  speechIndex = 0;
  renderSpeechCurrentCard();
  renderSpeechStatus('');
});
document.getElementById('speechCategorySelect').addEventListener('change', () => {
  stopSpeech();
  speechQueue = buildSpeechQueue();
  speechIndex = 0;
  renderSpeechCurrentCard();
  renderSpeechStatus('');
});
document.getElementById('speechImportanceSelect').addEventListener('change', () => {
  stopSpeech();
  speechQueue = buildSpeechQueue();
  speechIndex = 0;
  renderSpeechCurrentCard();
  renderSpeechStatus('');
});
document.getElementById('speechIncludeMemorizedChk').addEventListener('change', () => {
  stopSpeech();
  speechQueue = buildSpeechQueue();
  speechIndex = 0;
  renderSpeechCurrentCard();
  renderSpeechStatus('');
});
/* ▲▲▲ 新規追加：論証の読み上げ機能 ここまで ▲▲▲ */

