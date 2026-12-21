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

// v35.5：タブの帯は画面の上に貼り付く（style.css の .tabs）。その高さを --tabs-h にして、ほかの上に貼り付く部分をその下に止める。
// 貼り付いている間は帯の下に影を付ける。
(function stickTabs() {
  const tabs = document.querySelector('.tabs');
  if (!tabs || !tabs.getBoundingClientRect || typeof window.addEventListener !== 'function') return;
  const root = document.documentElement;
  const fit = () => { if (tabs.offsetHeight) root.style.setProperty('--tabs-h', tabs.offsetHeight + 'px'); };
  let queued = false;
  const shade = () => {
    queued = false;
    tabs.classList.toggle('tabsStuck', (window.scrollY || 0) > 0 && tabs.getBoundingClientRect().top <= 1);
  };
  fit();
  shade();
  if (typeof ResizeObserver === 'function') new ResizeObserver(fit).observe(tabs);
  else window.addEventListener('resize', fit);
  window.addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(shade); } }, { passive: true });
})();
