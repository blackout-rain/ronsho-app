// --- 初期化：保存データの復元（すべての関数・定数が定義された後に実行） ---
loadStudyLog();
loadManualLog();
loadEntries();
if (typeof migrateLegacyXpIfNeeded === 'function') migrateLegacyXpIfNeeded();
if (typeof migratePastExamXpIfNeeded === 'function') migratePastExamXpIfNeeded();
if (entries.length > 0) {
  downloadBtn.style.display = 'inline-block';
  downloadLogBtn.style.display = 'inline-block';
  renderAll();
  // ペットの吹き出し（画面上のオーバーレイなので、消えてもレイアウトの高さに影響しない）で知らせる。
  // ペット自体や吹き出しを非表示にしている場合は、従来どおりステータス欄に表示する。
  const restoreMsg = '📂 前回読み込んだ ' + entries.length + '件のデータを復元しました。';
  if (window.ronshoPetControl && window.ronshoPetControl.isEnabled() && window.ronshoPetControl.isBubbleEnabled()) {
    window.ronshoPetControl.say(restoreMsg);
  } else {
    status.textContent = restoreMsg;
  }
}
renderPastLogs();
if (typeof renderBookPage === 'function') renderBookPage();
if (typeof renderLawStockPage === 'function') renderLawStockPage();
const dupArchiveToggleBtn = document.getElementById('dupArchiveToggleBtn');
if (dupArchiveToggleBtn) dupArchiveToggleBtn.addEventListener('click', () => {
  dupArchiveListVisible = !dupArchiveListVisible;
  renderDupArchive();
});
renderDupArchive();
renderSyncConflictBanner();
if (typeof renderBackupReminderBanner === 'function') renderBackupReminderBanner();
if (typeof renderBackupLastInfo === 'function') renderBackupLastInfo();
if (typeof renderGamificationPanel === 'function') renderGamificationPanel();
if (typeof renderBadgesSection === 'function') renderBadgesSection();
if (typeof renderSummarySection === 'function') renderSummarySection();
if (typeof renderQuoteCard === 'function') renderQuoteCard();

// v35.9：iPad・iPhone の「ホーム画面に追加」で開いたアプリか（Safari の中・パソコンは false）
function isIosHomeApp(nav, standaloneDisplay) {
  if (!nav || !('standalone' in nav)) return false; // navigator.standalone は Apple の端末だけにある
  return nav.standalone === true || (!!standaloneDisplay && Number(nav.maxTouchPoints) > 1);
}

// v35.5：タブの帯は画面の上に貼り付く（style.css の .tabs）。その高さを --tabs-h にして、ほかの上に貼り付く部分をその下に止める。
// 貼り付いている間は帯の下に影を付ける。
// v35.8：帯は画面の上端から --tabs-edge（iPad のホーム画面アプリで、時計の帯の下にかかるぼかしの分）だけ下に止まるので、--tabs-h にはその分も足す。
(function stickTabs() {
  const tabs = document.querySelector('.tabs');
  if (!tabs || !tabs.getBoundingClientRect || typeof window.addEventListener !== 'function') return;
  const root = document.documentElement;
  const standaloneDisplay = typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches;
  if (isIosHomeApp(navigator, standaloneDisplay)) root.classList.add('iosHomeApp');
  const edge = () => parseFloat(getComputedStyle(tabs).top) || 0;
  const fit = () => { if (tabs.offsetHeight) root.style.setProperty('--tabs-h', (tabs.offsetHeight + edge()) + 'px'); };
  let queued = false;
  const shade = () => {
    queued = false;
    tabs.classList.toggle('tabsStuck', (window.scrollY || 0) > 0 && tabs.getBoundingClientRect().top <= edge() + 1);
  };
  fit();
  shade();
  if (typeof ResizeObserver === 'function') new ResizeObserver(fit).observe(tabs);
  window.addEventListener('resize', fit);
  window.addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(shade); } }, { passive: true });
})();
