#!/usr/bin/env node
// 実機に近い環境での画面テスト（Playwright）
//
//   node tools/device-test/run.js              → iPad・iPhone・パソコンの全部
//   node tools/device-test/run.js ipad         → 名前に「ipad」を含む端末だけ
//   HEADED=1 node tools/device-test/run.js     → 画面を出して動きを見る
//
// - iPad・iPhone は WebKit（Safari と同じエンジン）で、画面サイズ・画素密度・タッチ・Safari の名乗りをまねる。
//   パソコンは Chromium（Chrome と同じエンジン）。
// - tools/dev-server/serve.js を中で立ち上げ、本番と同じ /ronsho-app/ の下で開く（Service Worker も動く）。
// - 本物のクラウド同期（Google Apps Script）・Googleログインには一切つながない（通信を止める）。実データを触らないため。
// - 確かめること：読み込みでエラーが出ない／バージョン表示／全タブが切り替わる／Service Worker が入る／
//   オフライン（サーバーを止めた状態）で開き直しても表示される／開き直しても端末の保存（localStorage）が残る。
//   ※ Playwright の setOffline() は WebKit では Service Worker の応答まで止めてしまい実機と違うため使わず、
//     端末ごとにサーバーを立て、実際に止めて「つながらない」状態を作る。
// - 画面写真は tools/device-test/out/ に保存する（リポジトリには入れない）。
//
// 必要なもの：Playwright と、その WebKit・Chromium。
//   npm i -g playwright && npx playwright install webkit chromium
'use strict';

const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const { createServer, BASE } = require('../dev-server/serve.js');

function loadPlaywright() {
  try { return require('playwright'); } catch (e) { /* 下で全体インストール先を探す */ }
  try {
    const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
    return require(path.join(globalRoot, 'playwright'));
  } catch (e) {
    console.error('Playwright が見つかりません。次を実行してください：\n  npm i -g playwright && npx playwright install webkit chromium');
    process.exit(2);
  }
}

const pw = loadPlaywright();
const OUT = path.join(__dirname, 'out');
const HEADED = !!process.env.HEADED;

const DEVICES = [
  { name: 'iPad（縦）', engine: 'webkit', desc: 'iPad (gen 7)' },
  { name: 'iPad（横）', engine: 'webkit', desc: 'iPad (gen 7) landscape' },
  { name: 'iPad Pro 11（縦）', engine: 'webkit', desc: 'iPad Pro 11' },
  { name: 'iPhone 15', engine: 'webkit', desc: 'iPhone 15' },
  { name: 'パソコン（Chrome）', engine: 'chromium', desc: 'Desktop Chrome' },
];

// 本物のクラウド・ログインにはつながない
const BLOCKED_HOSTS = ['script.google.com', 'script.googleusercontent.com', 'accounts.google.com', 'oauth2.googleapis.com', 'www.googleapis.com'];

let failures = 0;
function check(ok, label, detail) {
  console.log(`  ${ok ? '✅' : '❌'} ${label}${!ok && detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

function slug(s) { return s.replace(/[^\w一-龠ぁ-んァ-ヶー]+/g, '_'); }

async function testDevice(dev) {
  console.log(`\n📱 ${dev.name}（${dev.engine}）`);
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://localhost:${server.address().port}${BASE}`;
  const stopServer = () => new Promise((r) => { if (server.closeAllConnections) server.closeAllConnections(); server.close(() => r()); });
  let serverStopped = false;
  const browser = await pw[dev.engine].launch({ headless: !HEADED });
  const context = await browser.newContext({ ...pw.devices[dev.desc], locale: 'ja-JP', timezoneId: 'Asia/Tokyo', serviceWorkers: 'allow' });
  await context.route('**/*', (route) => {
    const host = new URL(route.request().url()).hostname;
    if (BLOCKED_HOSTS.includes(host)) return route.abort('blockedbyclient');
    return route.continue();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    // 止めた通信（クラウド同期・ログイン）の失敗は想定内
    if (/blocked|Failed to load resource|Load failed|NetworkError|Failed to fetch|access control|CORS/i.test(t)) return;
    errors.push(`console: ${t}`);
  });
  const dir = path.join(OUT, slug(dev.name));
  fs.mkdirSync(dir, { recursive: true });

  try {
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForTimeout(800);

    const h1 = (await page.textContent('#appHomeLink .appTitleText').catch(() => '')) || '';
    const html = fs.readFileSync(path.resolve(__dirname, '..', '..', 'index.html'), 'utf8');
    const expected = (html.match(/appTitleText">([^<]+)</) || [])[1] || '';
    check(h1.trim() === expected.trim() && !!expected, `バージョン表示「${h1.trim()}」`, `期待：${expected}`);
    await page.screenshot({ path: path.join(dir, '00_起動.png') });

    // 全タブを順に押す（タッチ端末はタップで）
    const tabs = await page.$$eval('.tabBtn', (bs) => bs.map((b) => ({ page: b.dataset.page, label: b.textContent.trim() })));
    let tabOk = 0;
    for (let i = 0; i < tabs.length; i++) {
      const t = tabs[i];
      const btn = page.locator(`.tabBtn[data-page="${t.page}"]`);
      await btn.scrollIntoViewIfNeeded();
      if (pw.devices[dev.desc].hasTouch) await btn.tap(); else await btn.click();
      await page.waitForTimeout(250);
      const shown = await page.evaluate((id) => {
        const el = document.getElementById(id);
        return !!el && el.classList.contains('active') && el.getBoundingClientRect().height > 0;
      }, t.page);
      if (shown) tabOk++; else check(false, `タブ「${t.label}」が表示される`);
      await page.screenshot({ path: path.join(dir, `${String(i + 1).padStart(2, '0')}_${slug(t.label)}.png`) });
    }
    check(tabOk === tabs.length, `全${tabs.length}タブが切り替わる（${tabOk}/${tabs.length}）`);

    // 「📝 過去問ログ」（v35.2〜）：資料・年度の一覧を開いていても、タブを押すとトップ（表）へ。
    // ほかの画面から資料を開く（openExamDocs）ときは、タブを切り替えたうえで開いたまま
    {
      const tapP = async (loc) => { if (pw.devices[dev.desc].hasTouch) await loc.tap(); else await loc.click(); };
      const pastTab = page.locator('.tabBtn[data-page="pastExamPage"]');
      const state = () => page.evaluate(() => {
        const pg = document.getElementById('pastExamPage');
        const card = pg.querySelector('.pastMatrixCard');
        return { active: pg.classList.contains('active'), docs: pg.classList.contains('examDocsOpen'), table: card.getBoundingClientRect().height > 0, view: document.getElementById('examDocView').innerHTML.trim() !== '' };
      });
      await page.locator('.tabBtn[data-page="studyPage"]').click();
      await page.evaluate(() => openExamDocs({ examType: '新司法試験', year: null }));
      await page.waitForTimeout(400);
      const opened = await state();
      check(opened.active && opened.docs && !opened.table && opened.view, '過去問ログ：ほかのタブから年度の一覧を開ける（開いたまま）', JSON.stringify(opened));
      await tapP(pastTab);
      await page.waitForTimeout(300);
      const top1 = await state();
      check(top1.active && !top1.docs && top1.table && !top1.view, '過去問ログ：年度の一覧を開いているときタブを押すとトップ（表）へ', JSON.stringify(top1));
      await page.evaluate(() => openExamDocs({ examType: '新司法試験', year: null }));
      await page.waitForTimeout(300);
      await page.locator('.tabBtn[data-page="lawStockPage"]').click();
      await page.waitForTimeout(200);
      await tapP(pastTab);
      await page.waitForTimeout(300);
      const top2 = await state();
      check(top2.active && !top2.docs && top2.table, '過去問ログ：ほかのタブから戻ってタブを押してもトップ（表）へ', JSON.stringify(top2));
    }

    // 資料の下の「📚 この年度・科目の論証」「⚖️ 判例」の欄（v35.3〜）：問題文のタブでは出さず、出題趣旨・採点実感のタブだけ
    {
      const tapP = async (loc) => { if (pw.devices[dev.desc].hasTouch) await loc.tap(); else await loc.click(); };
      await page.evaluate(() => openExamDocs({ examType: '新司法試験', year: 7, subject: '刑法', kind: 'mondai' }));
      await page.waitForSelector('#examDocView .examDocKindTab', { timeout: 10000 });
      await page.waitForTimeout(300);
      const rel = () => page.evaluate(() => ({ related: !!document.querySelector('#examDocView .examDocRelated'), cases: !!document.querySelector('#examDocView .examDocCases') }));
      const onMondai = await rel();
      check(!onMondai.related && !onMondai.cases, '過去問の資料：問題文のタブでは論証・判例の欄を出さない', JSON.stringify(onMondai));
      await tapP(page.locator('#examDocView .examDocKindTab[data-kind="shushi"]'));
      await page.waitForTimeout(400);
      const onShushi = await rel();
      check(onShushi.related && onShushi.cases, '過去問の資料：出題趣旨のタブでは論証・判例の欄を出す', JSON.stringify(onShushi));
      await page.screenshot({ path: path.join(dir, 'exam_related_shushi.png') });
      await tapP(page.locator('#examDocView .examDocKindTab[data-kind="jikkan"]'));
      await page.waitForTimeout(400);
      check((await rel()).related, '過去問の資料：採点実感のタブでも論証の欄を出す');
      await page.evaluate(() => closeExamDocs());
    }

    // 「✍️ 書く」（v35.0〜）：足す・打つ・色を付ける・保存・印刷の見本（WebKit で iPad の編集の動きを確かめる）
    {
      await page.evaluate(() => {
        const e = (title, extra) => Object.assign({ title, body: title + 'の本文', bodyHtml: title + 'の本文', year: '', yearLine: '', category: '総則', section: '法律行為', subject: '民法', importance: 1 }, extra || {});
        localStorage.setItem('ronshoEntries', JSON.stringify([e('動機の不法', { yearLine: 'S48,新H28' }), e('94条2項の｢第三者｣の意義', { importance: 2 })]));
      });
      await page.reload({ waitUntil: 'load' });
      await page.waitForTimeout(600);
      const tap = async (loc) => { if (pw.devices[dev.desc].hasTouch) await loc.tap(); else await loc.click(); };
      await tap(page.locator('.tabBtn[data-page="writePage"]'));
      await page.waitForTimeout(400);
      const blk = page.locator('#writeEditor .writeBlk').first();
      await tap(blk.locator('.writeTitle'));
      await tap(blk.locator('[data-a="add"]'));
      await page.waitForTimeout(300);
      await page.keyboard.type('端末テストの論証');
      await page.keyboard.press('Enter');
      await page.keyboard.type('無過失は不要である。');
      const nb = page.locator('#writeEditor .writeBlk[data-title="端末テストの論証"]');
      await nb.locator('.writeBody').evaluate((el) => {
        const n = el.firstChild && el.firstChild.nodeType === 3 ? el.firstChild : document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
        const r = document.createRange(); r.setStart(n, 0); r.setEnd(n, 3);
        const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      });
      await page.waitForTimeout(150);
      await tap(page.locator('#writeFgColors button[data-c="#ff00ff"]'));
      await tap(page.locator('#writeBgColors button[data-c="#ffff00"]'));
      await page.waitForTimeout(1200);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('ronshoEntries')).map((x) => ({ t: x.title, h: x.bodyHtml })));
      check(JSON.stringify(saved.map((x) => x.t)) === JSON.stringify(['動機の不法', '端末テストの論証', '94条2項の｢第三者｣の意義']), '「書く」：論証のすぐ下に足して論点名を書ける', JSON.stringify(saved.map((x) => x.t)));
      const nh = (saved.find((x) => x.t === '端末テストの論証') || {}).h || '';
      check(/color:#ff00ff;background-color:#ffff00;"><b>無過失<\/b>/.test(nh), '「書く」：選んだ字に文字の色・背景の色が付いて保存される', nh);
      const overflowW = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(overflowW <= 1, '「書く」：画面が横にはみ出さない', `${overflowW}px はみ出し`);
      // v35.1：見本は押したときだけ。v35.4：広い画面は書く欄の右に履歴、狭い画面（900px未満）は書く欄が全幅で履歴はその上
      const before = await page.evaluate(() => {
        const ed = document.getElementById('writeEditor'), pane = document.getElementById('writePreviewPane'), wrap = document.getElementById('writeWrap');
        const hi = document.getElementById('writeHistory');
        const e = ed.getBoundingClientRect(), h = hi.getBoundingClientRect();
        return { paneShown: pane.offsetParent !== null, edW: e.width, wrapW: wrap.getBoundingClientRect().width, histW: h.width, side: h.left >= e.right, above: h.bottom <= e.top + 1, narrow: innerWidth < 900,
          histText: hi.innerText.slice(0, 80) };
      });
      const layoutOk = before.narrow ? (before.edW >= before.wrapW - 1 && before.above) : (before.side && before.edW + before.histW >= before.wrapW - 20);
      check(!before.paneShown && layoutOk, '「書く」：はじめは印刷の見本を出さず、書く欄と履歴の欄が並ぶ（狭い画面は履歴が上）', JSON.stringify(before));
      check(/端末テストの論証/.test(before.histText), '「書く」：右の欄に、書いた論証の履歴が出る', before.histText);
      // v35.5：下にスクロールしてもタブの帯が上に見え、書くの道具の帯・履歴はその下に止まる
      const stick = await page.evaluate(async () => {
        const spacer = document.createElement('div');
        spacer.style.height = '3000px';
        document.getElementById('writeWrap').appendChild(spacer);
        window.scrollTo(0, 1500);
        // スクロールの知らせは遅れて届くことがあるので、貼り付いた印が付くまで待つ（5秒まで。付かなければ下の check で落ちる）
        for (let k = 0; k < 50 && !document.querySelector('.tabs').classList.contains('tabsStuck'); k++) await new Promise((r) => setTimeout(r, 100));
        const t = document.querySelector('.tabs').getBoundingClientRect();
        const btn = document.querySelector('.tabBtn[data-page="calendarPage"]').getBoundingClientRect();
        const hit = document.elementFromPoint(btn.left + btn.width / 2, btn.top + btn.height / 2);
        const tools = document.getElementById('writeTools').getBoundingClientRect();
        const r = { tabsTop: t.top, tabsH: t.height, hitTab: !!(hit && hit.closest && hit.closest('.tabBtn[data-page="calendarPage"]')), toolsTop: tools.top,
          stuck: document.querySelector('.tabs').classList.contains('tabsStuck') };
        window.scrollTo(0, 0);
        spacer.remove();
        return r;
      });
      check(Math.abs(stick.tabsTop) <= 1 && stick.hitTab && stick.stuck, 'タブの帯：下にスクロールしても上に見えて押せる', JSON.stringify(stick));
      check(Math.abs(stick.toolsTop - stick.tabsH) <= 2, '「書く」：道具の帯はタブの帯のすぐ下に止まる', JSON.stringify(stick));
      // v35.9：iPad・iPhone のホーム画面アプリのまね（navigator.standalone を true にして開き直す）。ぼかしの分だけ下に止まり、
      // 空いた所に後ろの文字が見えず、道具の帯はその下。ふつうに開いたとき（上の stick）は 0 のまま
      if (pw.devices[dev.desc].hasTouch) {
        const app = await context.newPage();
        await app.addInitScript(() => Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true, configurable: true }));
        await app.goto(url, { waitUntil: 'load' });
        await app.waitForTimeout(500);
        await app.locator('.tabBtn[data-page="writePage"]').tap();
        const edge = await app.evaluate(async () => {
          const spacer = document.createElement('div');
          spacer.style.height = '3000px';
          document.getElementById('writeWrap').appendChild(spacer);
          window.scrollTo(0, 1500);
          // スクロールの知らせは遅れて届くことがあるので、貼り付いた印が付くまで待つ（5秒まで。付かなければ下の check で落ちる）
          for (let k = 0; k < 50 && !document.querySelector('.tabs').classList.contains('tabsStuck'); k++) await new Promise((r) => setTimeout(r, 100));
          const tabs = document.querySelector('.tabs');
          const t = tabs.getBoundingClientRect();
          const above = document.elementFromPoint(innerWidth / 2, 10);
          const fill = getComputedStyle(tabs, '::before');
          return { top: t.top, bottom: t.bottom, btnTop: tabs.querySelector('.tabBtn').getBoundingClientRect().top, covered: !!(above && above.closest('.tabs')),
            fillH: fill.height, fillBg: fill.backgroundColor, tabsBg: getComputedStyle(tabs).backgroundColor, toolsTop: document.getElementById('writeTools').getBoundingClientRect().top };
        });
        await app.screenshot({ path: path.join(dir, '書く_ホーム画面アプリのタブの帯.png') });
        await app.close();
        check(Math.abs(edge.top - 36) <= 1 && edge.btnTop >= 36 && edge.covered && edge.fillH === '96px' && edge.fillBg === edge.tabsBg && Math.abs(edge.toolsTop - edge.bottom) <= 2,
          'ホーム画面アプリ：タブの帯がぼかしの分だけ下に止まり、空いた所は地の色・道具の帯はその下', JSON.stringify(edge));
      }
      // v35.5：本文と履歴の間のつまみを左になぞると履歴が広がり、開き直しても残る（狭い画面ではつまみを出さない）
      if (!before.narrow) {
        const box = await page.locator('#writeSplit .writeSplitGrip').boundingBox();
        const w0 = await page.evaluate(() => document.getElementById('writeHistory').getBoundingClientRect().width);
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x - 60, y, { steps: 4 });
        await page.mouse.move(x - 120, y, { steps: 4 });
        await page.mouse.up();
        await page.waitForTimeout(200);
        const w1 = await page.evaluate(() => ({ w: document.getElementById('writeHistory').getBoundingClientRect().width, saved: localStorage.getItem('ronshoWriteHistWidthV1'),
          ed: document.getElementById('writeEditor').getBoundingClientRect().width, focus: document.activeElement && document.activeElement.id }));
        check(Math.abs(w1.w - (w0 + 120)) <= 3 && Number(w1.saved) === Math.round(w1.w), '「書く」：つまみを左になぞると履歴の欄が広がり、幅を覚える', JSON.stringify({ w0, ...w1 }));
        await page.reload({ waitUntil: 'load' });
        await page.waitForTimeout(500);
        await tap(page.locator('.tabBtn[data-page="writePage"]'));
        await page.waitForTimeout(300);
        const w2 = await page.evaluate(() => document.getElementById('writeHistory').getBoundingClientRect().width);
        check(Math.abs(w2 - w1.w) <= 2, '「書く」：開き直しても履歴の幅が残る', `${w1.w} → ${w2}`);
        await page.screenshot({ path: path.join(dir, '51_書く_幅を変えた.png') });
        const b2 = await page.locator('#writeSplit .writeSplitGrip').boundingBox();
        await page.mouse.click(b2.x + b2.width / 2, b2.y + b2.height / 2, { clickCount: 1 });
        await page.mouse.click(b2.x + b2.width / 2, b2.y + b2.height / 2, { clickCount: 2 });
        await page.waitForTimeout(200);
        const w3 = await page.evaluate(() => ({ w: document.getElementById('writeHistory').getBoundingClientRect().width, saved: localStorage.getItem('ronshoWriteHistWidthV1') }));
        check(Math.abs(w3.w - 320) <= 2 && w3.saved === null, '「書く」：つまみを2回押すと元の幅に戻る', JSON.stringify(w3));
      } else {
        const shown = await page.evaluate(() => document.getElementById('writeSplit').offsetParent !== null);
        check(!shown, '「書く」：狭い画面では幅を変えるつまみを出さない');
      }
      const sw = page.locator('#writeViewSwitch button[data-view="preview"]');
      await tap(sw);
      await page.waitForTimeout(900);
      const pages = await page.evaluate(() => document.querySelectorAll('#writePreview .wpPageWrap').length);
      check(pages >= 1, '「書く」：印刷の見本が出る', `${pages}ページ`);
      const rule = await page.evaluate(() => { const c = document.querySelector('#writePreview .wpCols'); return c ? getComputedStyle(c).columnRuleStyle : 'none'; });
      check(rule === 'none', '「書く」：見本の中央に線が出ない', rule);
      await page.screenshot({ path: path.join(dir, '50_書く.png') });
      await page.evaluate(() => localStorage.removeItem('ronshoEntries'));
    }

    // 「🔗 引き継がれなかった学習記録」（v35.7〜）：候補→見比べる→別の論証を検索→引き継ぐ
    {
      const tapO = async (loc) => { if (pw.devices[dev.desc].hasTouch) await loc.tap(); else await loc.click(); };
      await page.evaluate(() => {
        const long = '民事訴訟における当事者の確定の基準が問題となる。基準の明確性から、訴状の記載を合理的に解釈して決すべきである。'.repeat(4);
        entries = [
          { title: '死者名義訴訟（訴訟係属前の死亡）', subject: '民事訴訟法', body: long, bodyHtml: long },
          { title: '訴えの利益', subject: '民事訴訟法', body: '確認の利益が問題となる。', bodyHtml: '確認の利益が問題となる。' },
          { title: '正当防衛', subject: '刑法', body: '急迫不正の侵害', bodyHtml: '急迫不正の侵害' },
        ];
        studyLog = { '死者名義訴訟(訴訟係属前に死亡)': { history: ['2026-01-02', '2026-01-05'], subject: '民事訴訟法' }, '防衛の意思': { history: ['2026-01-02'], subject: '刑法' } };
        saveEntries(); saveStudyLog();
      });
      await tapO(page.locator('.tabBtn[data-page="settingsPage"]'));
      await tapO(page.locator('#orphanedStudyLogToggleBtn'));
      const first = page.locator('.orphanedStudyLogRow').first();
      check(/候補：死者名義訴訟（訴訟係属前の死亡）/.test(await first.textContent()), '学習記録の引き継ぎ：似ている論証が候補に出る');
      await page.setInputFiles('.orphanFillInput', { name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ entries: [{ title: '死者名義訴訟(訴訟係属前に死亡)', subject: '民事訴訟法', body: '当事者の確定の基準が問題となる。訴状の記載から決すべきである。' }] })) });
      await page.waitForSelector('.orphanNotice');
      check(/1件の前の本文が見つかりました/.test(await page.textContent('.orphanNotice')), '学習記録の引き継ぎ：昔のバックアップから前の本文を出せる');
      await tapO(first.locator('.orphanCompareBtn'));
      const cols = await page.$$eval('.orphanCompare .dupEntryBody', (els) => els.map((x) => x.textContent.length));
      check(cols.length === 2 && cols.every((n) => n > 10), '学習記録の引き継ぎ：前と今の本文が並ぶ', JSON.stringify(cols));
      await page.locator('.orphanCompare').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(dir, '51_学習記録の引き継ぎ.png') });
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(over <= 1, '学習記録の引き継ぎ：見比べる画面が横にはみ出さない', `${over}px`);
      await page.locator('.orphanedStudyLogTargetInput').fill('急迫');
      await tapO(page.locator('.orphanSearchResults .orphanCandBtn').first());
      check(/正当防衛/.test(await page.textContent('.orphanCompare .dupPairEntries')), '学習記録の引き継ぎ：検索した論証に見比べる相手を変えられる');
      await tapO(page.locator('.orphanCandList .orphanCandBtn').first());
      await tapO(page.locator('.orphanedStudyLogLinkBtn'));
      const after = await page.evaluate(() => ({ n: (JSON.parse(localStorage.getItem('ronshoStudyLog'))['死者名義訴訟（訴訟係属前の死亡）'] || { history: [] }).history.length, rows: document.querySelectorAll('.orphanedStudyLogRow').length }));
      check(after.n === 2 && after.rows === 1, '学習記録の引き継ぎ：引き継ぐと記録が移り、一覧から消える', JSON.stringify(after));
      await page.evaluate(() => { ['ronshoEntries', 'ronshoStudyLog', 'ronshoOrphanEntryArchiveV1'].forEach((k) => localStorage.removeItem(k)); entries = []; studyLog = {}; orphanEntryArchive = {}; });
    }

    // 横にはみ出していないか（スマホ・iPadで横スクロールが出ると操作しにくい）
    await page.locator('.tabBtn[data-page="studyPage"]').click();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 1, '画面が横にはみ出さない', `${overflow}px はみ出し`);

    // Service Worker（オフライン用）
    const swOk = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return 'unsupported';
      const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 10000))]);
      return reg && reg.active ? 'ok' : 'timeout';
    });
    check(swOk === 'ok', 'Service Worker が入る', swOk);

    // localStorage への保存が開き直しても残るか（ローカルが正）
    await page.evaluate(() => localStorage.setItem('__deviceTestProbe', 'ok'));
    await page.reload({ waitUntil: 'load' });
    const probe = await page.evaluate(() => localStorage.getItem('__deviceTestProbe'));
    check(probe === 'ok', '開き直しても端末の保存が残る');
    await page.evaluate(() => localStorage.removeItem('__deviceTestProbe'));

    // オフライン（サーバーを止めた状態）で開き直す
    if (swOk === 'ok') {
      await page.waitForTimeout(500);
      await stopServer();
      serverStopped = true;
      let offlineOk = false;
      try {
        await page.reload({ waitUntil: 'load', timeout: 15000 });
        offlineOk = await page.evaluate(() => document.querySelectorAll('.tabBtn').length > 0);
      } catch (e) { /* 失敗として扱う */ }
      check(offlineOk, 'オフラインでも開ける');
      await page.screenshot({ path: path.join(dir, '99_オフライン.png') });
    }

    check(errors.length === 0, '画面のエラーが出ない', `\n      ${errors.slice(0, 5).join('\n      ')}`);
  } catch (e) {
    check(false, 'テストが最後まで動く', e.message);
  } finally {
    await browser.close();
    if (!serverStopped) await stopServer();
  }
}

(async () => {
  const filter = (process.argv[2] || '').toLowerCase();
  const targets = DEVICES.filter((d) => !filter || d.name.toLowerCase().includes(filter) || d.desc.toLowerCase().includes(filter));
  if (!targets.length) { console.error(`「${filter}」に当たる端末がありません：${DEVICES.map((d) => d.name).join('・')}`); process.exit(2); }
  fs.mkdirSync(OUT, { recursive: true });
  for (const d of targets) await testDevice(d);
  console.log(`\n画面写真：${OUT}`);
  console.log(failures ? `\n❌ ${failures}件の不合格` : '\n🎉 全チェック合格');
  process.exit(failures ? 1 : 0);
})();
