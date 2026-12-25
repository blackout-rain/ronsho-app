#!/usr/bin/env node
// 同期以外のロジックの自動テスト（Word解析・条文参照・書籍・localStorageキーの同期登録漏れ）。
// アプリの実ファイルをそのまま Node の vm に読み込み、DOM・localStorage をスタブに
// 差し替えて検証する。実行: node tools/unit-test/run.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let failures = 0;
function check(label, cond, detail) {
  console.log((cond ? '  ✅ ' : '  ❌ ') + label + (detail != null && !cond ? ' — ' + detail : ''));
  if (!cond) failures++;
}
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  check(label, a === e, '期待値 ' + e + ' / 実際 ' + a);
}

// ---- スタブ ----
// どんなプロパティ参照・呼び出し・代入も受け流す「何でも要素」。
// アプリのスクリプトは読み込み時にDOM要素を取得してイベントを登録するため、
// テスト対象の純粋な関数を使えるところまで読み込みを通すためだけに使う
function makeAnything() {
  const target = function () {};
  const handler = {
    get(t, prop) {
      if (prop === Symbol.iterator) return function* () {};
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'length') return 0;
      if (prop === 'then') return undefined; // Promiseと誤認されないように
      if (prop in t && typeof prop === 'string' && t[prop] !== undefined && prop !== 'prototype') return t[prop];
      return anything;
    },
    set(t, prop, value) { t[prop] = value; return true; },
    apply() { return anything; },
    construct() { return anything; },
    has() { return true; }
  };
  const anything = new Proxy(target, handler);
  return anything;
}
function makeStorage() {
  const m = new Map();
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: k => { m.delete(k); },
    clear: () => { m.clear(); },
    key: i => [...m.keys()][i] || null,
    get length() { return m.size; }
  };
}
function loadApp(files) {
  const anything = makeAnything();
  const documentStub = new Proxy({}, {
    get(t, prop) {
      if (prop === 'getElementById' || prop === 'querySelector' || prop === 'createElement') return () => anything;
      if (prop === 'querySelectorAll' || prop === 'getElementsByClassName' || prop === 'getElementsByTagName') return () => [];
      return anything;
    }
  });
  const ctx = {
    console, Math, Date, JSON, Promise, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    localStorage: makeStorage(), sessionStorage: makeStorage(),
    document: documentStub, navigator: { onLine: true, userAgent: 'node' },
    location: { href: 'https://example.invalid/', search: '', hash: '', pathname: '/' },
    history: anything, alert: () => {}, confirm: () => false, prompt: () => null,
    fetch: () => Promise.reject(new Error('fetch disabled in tests')),
    requestAnimationFrame: () => 0, matchMedia: () => anything, getComputedStyle: () => anything,
    URL, Blob: function () {}, Image: function () {}, speechSynthesis: anything, SpeechSynthesisUtterance: function () {}
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // 読み込み順は index.html と同じにする
  files.forEach(f => {
    try {
      vm.runInContext(read(f), ctx, { filename: f });
    } catch (e) {
      check(f + ' を読み込める', false, e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e));
    }
  });
  return (expr) => vm.runInContext(expr, ctx);
}

// 本番と同じ読み込み順（index.html）で、テスト対象を含むファイルだけを読み込む
const app = loadApp(['js/core.js', 'js/study-table.js', 'js/book.js', 'js/lawref.js']);
const R = (runs) => runs.map(([text, color]) => ({ text: text, color: color || null, bold: false }));

console.log('\n■ Word解析：色の検証（セキュリティ）');
{
  const sanitize = app('sanitizeHexColor');
  const toHex = app('docxColorValToHex');
  eq('正しい色はそのまま', sanitize('#F92269'), '#F92269');
  eq('「#」＋16進6桁以外は捨てる', [sanitize('red'), sanitize('#12345'), sanitize('#1234567'), sanitize(null)], [null, null, null, null]);
  eq('Wordの色値を変換する', toHex('F92269'), '#F92269');
  eq('黒・自動は色なし', [toHex('000000'), toHex('auto'), toHex('')], [null, null, null]);
  const evil = '000;"><img src=x onerror=alert(1)>';
  eq('細工した色値は色なし扱い', toHex(evil), null);
  const html = app('buildBodyHtml')([[{ text: '本文', color: '#000"><img src=x onerror=alert(1)>', bold: true }]]);
  check('本文HTMLに不正な色が埋め込まれない', !/onerror|<img/.test(html), html);
  const yearHtml = app('buildYearHtml')('R5|#2fff2e;H30|red"><script>x</script>');
  check('年度HTMLに不正な色が埋め込まれない', !/<script|red"/.test(yearHtml), yearHtml);
  check('年度HTMLの正しい色は残る', yearHtml.includes('color:#2fff2e'), yearHtml);
  const textHtml = app('buildBodyHtml')([[{ text: '<b>タグ</b>', color: null, bold: false }]]);
  check('本文の文字はエスケープされる', textHtml.includes('&lt;b&gt;'), textHtml);
}

console.log('\n■ Word解析：見出し行（重要度・年度・出典）');
{
  const parse = app('parseTitleLineRuns');
  const r = parse(R([['★★ 債権譲渡の対抗要件'], ['　'], ['趣旨182,合格173', '#F92269'], ['　'], ['R5,H30', '#2fff2e']]));
  eq('タイトルから★を除く', r.title, '債権譲渡の対抗要件');
  eq('★の数が重要度になる', r.importance, 2);
  eq('出典色(#f92269)の文字を出典にする', app('buildSourceFromTokens')(r.yearTokensColored), '趣旨182,合格173');
  eq('出典は年度欄に入れない', app('buildFilteredYearStr')(r.yearTokensColored), 'R5|#2fff2e;H30|#2fff2e');
  const old = parse(R([['★ 旧試の論点'], ['　'], ['H10', '#ff9900'], [','], ['R1', '#2fff2e']]));
  eq('旧司法試験の色の年度は除く', app('buildFilteredYearStr')(old.yearTokensColored), 'R1|#2fff2e');
  const su = parse(R([['☆ ス付き'], ['　'], ['ス R2,R3']]));
  eq('「ス」で始まる区切りは年度に数えない', app('buildFilteredYearStr')(su.yearTokensColored), '');
}

console.log('\n■ Word解析：段落の並びから論証を取り出す');
{
  const entries = app('extractEntries')([
    R([['民法']]),
    R([['★★ 債権譲渡の対抗要件　'], ['趣旨182', '#f92269']]),
    R([['本文1行目']]),
    R([['本文2行目']]),
    R([['★ 詐害行為取消権　'], ['R3', '#2fff2e']]),
    R([['受益者に対する取消し。']])
  ]);
  eq('論証の件数', entries.length, 2);
  eq('タイトル', entries.map(e => e.title), ['債権譲渡の対抗要件', '詐害行為取消権']);
  eq('科目', entries.map(e => e.subject), ['民法', '民法']);
  eq('本文', entries[0].body, '本文1行目\n本文2行目');
  eq('出典', entries.map(e => e.source || ''), ['趣旨182', '']);
  eq('年度', entries.map(e => e.year), ['', 'R3|#2fff2e']);
}

console.log('\n■ 条文参照の検出');
{
  const find = (text, subject) => app('lawrefFindRefs')(text, subject).map(r => r.label);
  eq('法律名つきの条文', find('民法90条に反する'), ['民法90条']);
  eq('枝番号・項', find('民法121条の2第1項'), ['民法121条の2第1項']);
  eq('漢数字', find('刑法第百九十九条'), ['刑法199条']);
  eq('全角数字', find('憲法２１条'), ['憲法21条']);
  eq('略称（民訴）', find('民訴246条'), ['民訴246条']);
  eq('法律名なしは科目から推測', find('709条の要件', '民法'), ['民法709条']);
  eq('科目が分からなければ拾わない', find('709条の要件', ''), []);
  eq('範囲外の条番号は拾わない', find('民法5000条'), []);
  eq('漢数字の変換', [app('lawrefParseNum')('九十'), app('lawrefParseNum')('百二十一'), app('lawrefParseNum')('千')], [90, 121, 1000]);
}

console.log('\n■ 条文参照の「同法」（v34.10）');
{
  const find = (text, subject, state) => app('lawrefFindRefs')(text, subject, state).map(r => r.label);
  eq('「同法」は直前に条番号つきで出た法律', find('刑事訴訟法第２１８条第５項を準用し…身体検査（同法第２１８条第１項）'), ['刑事訴訟法218条第5項', '刑事訴訟法218条第1項']);
  eq('「同法」が続いても同じ法律', find('民法第４６５条第１項において準用する同法第４４２条、同法第４４３条'), ['民法465条第1項', '民法442条', '民法443条']);
  eq('条番号なしで出た法律名も指せる', find('労働組合法の規定によれば、同法第７条'), ['労働組合法7条']);
  eq('「日本国憲法」は憲法', find('日本国憲法の下で、同法第２１条'), ['憲法21条']);
  eq('ほかの法律（老人福祉法）の「同法」は拾わない', find('入所措置の老人福祉法上の根拠規定である同法第１１条が'), []);
  eq('旧法の「同法」は拾わない', find('旧民法の規定では、同法第１条'), []);
  eq('直前の法律名に条番号が無く、その前に別の法律が条番号つきで出ていれば迷うので拾わない',
    find('老人福祉法第１１条の措置。同条には手がかりはないが、同法第１２条の２で、措置解除に対する行政手続法の適用除外が定められ…同法第１１条第１項'), []);
  eq('「違法」「方法」「法的」は法律名とみない', find('刑法第３５条の正当行為は違法でない。法的な評価の方法として、同法第３６条'), ['刑法35条', '刑法36条']);
  eq('「労働組合法」は「合法」で終わっても法律名', find('労働組合法上の、同法第１５条'), ['労働組合法15条']);
  const st = {};
  find('刑法第１０４条の罪、', null, st);
  eq('前の段落の法律名を持ち回る（state）', find('同法第１９０条の罪', null, st), ['刑法190条']);
  find('児童福祉法の定め。', null, st);
  eq('前の段落が別の法律なら、それで読む（拾わない）', find('同法第２８条', null, st), []);
  eq('法律名が前に無い「同法」は、科目があっても拾わない', find('同法第７０９条', '民法'), []);
  eq('ほかの法律名のすぐ後の条番号は、科目から推さない', find('老人福祉法第１１条と第７０９条', '民法'), ['民法709条']);
  eq('読点・「及び」などで続く条番号は、前の条文の法律',
    find('刑事訴訟法第２２５条第１項、第１６８条第１項。刑法第２０４条，第２０８条及び第２２２条'),
    ['刑事訴訟法225条第1項', '刑事訴訟法168条第1項', '刑法204条', '刑法208条', '刑法222条']);
  eq('科目があっても、続く条番号は前の条文の法律', find('民事執行法第１８８条、第９３条', '民法'), ['民事執行法188条', '民事執行法93条']);
  eq('ほかの法律（拾わなかった条番号）に続く条番号も拾わない', find('老人福祉法第１０条の４第１項若しくは第１１条第１項', '民法'), []);
  eq('区切りの語でなければ続きとみない', find('民法第１条の趣旨から第２条', null), ['民法1条']);
  eq('旧法に続く条番号にも旧法の印', app('lawrefFindRefs')('旧民法第１条、第２条', null).map(r => r.old), [true, true]);
}

console.log('\n■ 条文参照の会社法施行規則（v34.16）');
{
  const refs = (text, subject) => app('lawrefFindRefs')(text, subject).map(r => r.lid + ':' + r.label);
  eq('「会社法施行規則」は会社法ではなく施行規則', refs('会社法施行規則第９８条の５', null), ['kaishakisoku:会社法施行規則98条の5']);
  eq('略称（会施規・会社則）', refs('会施規63条、会社則21条1号', '商法'), ['kaishakisoku:会施規63条', 'kaishakisoku:会社則21条']);
  eq('会社法はこれまでどおり', refs('会社法第２９８条第１項', null), ['kaishahou:会社法298条第1項']);
  eq('施行規則の後の「同法」は元の法律（会社法）',
    refs('（会社法第２９８条第１項，会社法施行規則第６３条第７号ホ）。…取消事由があること（同法第８３１条第１項第１号）', null),
    ['kaishahou:会社法298条第1項', 'kaishakisoku:会社法施行規則63条', 'kaishahou:会社法831条第1項']);
  eq('読点で続く条番号は施行規則のまま', refs('会社法施行規則第２条，第３条', null), ['kaishakisoku:会社法施行規則2条', 'kaishakisoku:会社法施行規則3条']);
  eq('ほかの法律の施行規則の条番号は、科目から推さない', refs('森林法施行規則第４条第２項', '行政法'), []);
  eq('「施行規則」だけでは拾わない（科目があれば法律名なしと同じ扱いにもしない）', refs('森林法施行規則（以下「施行規則」という。）第４条', null), []);
  eq('施行規則は商法の科目・会社法の次に並ぶ', [app('lawrefSubjectOf')('kaishakisoku'), app('LAWREF_LID_ORDER').indexOf('kaishakisoku') - app('LAWREF_LID_ORDER').indexOf('kaishahou')], ['商法', 1]);
  check('施行規則の条文URL（法務省令の番号で引く）', app('lawrefBuildArticleUrl')('kaishakisoku', 98, 5).includes('lawNum=' + encodeURIComponent('平成十八年法務省令第十二号') + ';article=' + encodeURIComponent('98条の5')));
}

console.log('\n■ 条文の表示（項の番号が原文に無い法律）');
{
  const body = app('lawrefArticleBodyHtml');
  const art = { title: '第二百十八条', paras: [1, 2, 3, 4, 5].map(n => ({ num: n, label: '', text: '第' + n + '項の文。', items: [] })) };
  const html = body(art, 5);
  check('第2項から丸数字を付ける（第1項には付けない）', html.includes('lawRefParaNumAuto" title="第2項') && html.includes('>②<') && html.includes('>⑤<') && !html.includes('>①<'), html);
  check('指定した項に「第5項」の札を付けて強調する', /lawRefParaHit" data-para="5"><span class="lawRefParaNum lawRefParaNumAuto"[^>]*>⑤<\/span><span class="lawRefParaHitTag">第5項<\/span>/.test(html), html);
  check('原文に番号があれば丸数字は付けない', !body({ paras: [{ num: 1, label: '', text: 'あ', items: [] }, { num: 2, label: '２', text: 'い', items: [] }] }, null).includes('lawRefParaNumAuto'));
  check('1項だけの条には付けない', !body({ paras: [{ num: 1, label: '', text: 'あ', items: [] }] }, 1).includes('lawRefParaNumAuto'));
  check('21項以上は（21）', app('lawrefAutoParaLabel')(21) === '（21）' && app('lawrefAutoParaLabel')(20) === '⑳');
  check('指定の項が無ければ、そう書く', body(art, 9).includes('この条に第9項はありません（今の条文は第5項まで'), body(art, 9));
  check('指定の項があれば、その注意は出さない', !html.includes('lawRefParaMissing'));
}

console.log('\n■ 条文の表示（項・号）');
{
  const html = app('lawrefArticleBodyHtml')({
    caption: '（債権の譲渡性）', title: '第四百六十六条',
    paras: [
      { num: 1, label: '', text: '債権は、譲り渡すことができる。', items: [] },
      { num: 2, label: '２', text: '次に掲げる場合には', items: [{ label: '一', text: '甲<b>', children: [{ label: 'イ', text: '乙', children: [] }] }] }
    ]
  }, 2);
  check('指定した項を強調する', /lawRefParaHit" data-para="2"/.test(html), html);
  check('号を字下げして表示する', html.includes('lawRefItemDepth1') && html.includes('lawRefItemDepth2'), html);
  check('条文の文字はエスケープされる', html.includes('甲&lt;b&gt;'), html);
}

// e-Govの法令XMLを読むための、テスト用の小さなXML読み取り器。
// アプリの解析処理が使う firstChild / nextSibling / nodeType / tagName / nodeValue / getAttribute だけを用意する
function parseXmlLite(xml) {
  const decode = t => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const mk = (tagName, attrs) => ({ nodeType: 1, tagName, attrs, children: [], getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; } });
  const root = { nodeType: 9, children: [] };
  const stack = [root];
  const re = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<\/([A-Za-z0-9_]+)\s*>|<([A-Za-z0-9_]+)((?:\s+[A-Za-z0-9_:]+="[^"]*")*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const top = stack[stack.length - 1];
    if (m[1]) { stack.pop(); continue; }
    if (m[2]) {
      const attrs = {};
      for (const a of (m[3] || '').matchAll(/([A-Za-z0-9_:]+)="([^"]*)"/g)) attrs[a[1]] = decode(a[2]);
      const el = mk(m[2], attrs);
      top.children.push(el);
      if (!m[4]) stack.push(el);
      continue;
    }
    if (m[5] !== undefined) top.children.push({ nodeType: 3, nodeValue: decode(m[5]) });
  }
  const link = (n) => {
    (n.children || []).forEach((c, i, arr) => { c.nextSibling = arr[i + 1] || null; link(c); });
    n.firstChild = (n.children && n.children[0]) || null;
  };
  link(root);
  root.documentElement = root.children.find(c => c.nodeType === 1);
  return root;
}
const SAMPLE_LAW_XML = `<?xml version="1.0" encoding="UTF-8"?>
<DataRoot>
  <Result><Code>0</Code><Message/></Result>
  <ApplData>
    <LawFullText>
      <Law Era="Meiji" Num="089">
        <LawNum>明治二十九年法律第八十九号</LawNum>
        <LawBody>
          <LawTitle>見本法</LawTitle>
          <Preamble>
            <Paragraph Num="1"><ParagraphNum/><ParagraphSentence><Sentence>前文の文。</Sentence></ParagraphSentence></Paragraph>
          </Preamble>
          <MainProvision>
            <Part Num="1">
              <PartTitle>第一編　総則</PartTitle>
              <Chapter Num="1">
                <ChapterTitle>第一章　通則</ChapterTitle>
                <Article Num="1">
                  <ArticleCaption>（失<Ruby>踪<Rt>そう</Rt></Ruby>の宣告）</ArticleCaption>
                  <ArticleTitle>第一条</ArticleTitle>
                  <Paragraph Num="1">
                    <ParagraphNum/>
                    <ParagraphSentence>
                      <Sentence Num="1">第一文。</Sentence>
                      <Sentence Num="2">第二文&amp;。</Sentence>
                    </ParagraphSentence>
                    <Item Num="1">
                      <ItemTitle>一</ItemTitle>
                      <ItemSentence>
                        <Column Num="1"><Sentence>法人</Sentence></Column>
                        <Column Num="2"><Sentence>法律上の人をいう。</Sentence></Column>
                      </ItemSentence>
                    </Item>
                  </Paragraph>
                  <Paragraph Num="2">
                    <ParagraphNum>２</ParagraphNum>
                    <ParagraphSentence><Sentence>読み替える。</Sentence></ParagraphSentence>
                    <TableStruct><Table><TableRow><TableColumn><Sentence>上欄</Sentence></TableColumn><TableColumn><Sentence>下欄</Sentence></TableColumn></TableRow></Table></TableStruct>
                  </Paragraph>
                </Article>
                <Article Num="2_2">
                  <ArticleTitle>第二条の二</ArticleTitle>
                  <Paragraph Num="1"><ParagraphNum/><ParagraphSentence><Sentence>枝番号の条。</Sentence></ParagraphSentence></Paragraph>
                </Article>
              </Chapter>
              <Chapter Num="2">
                <ChapterTitle>第二章　人</ChapterTitle>
                <Section Num="1">
                  <SectionTitle>第一節　権利能力</SectionTitle>
                  <Article Num="3">
                    <ArticleTitle>第三条</ArticleTitle>
                    <Paragraph Num="1"><ParagraphNum/><ParagraphSentence><Sentence>私権の享有は、出生に始まる。</Sentence></ParagraphSentence></Paragraph>
                  </Article>
                </Section>
                <Section Num="2">
                  <SectionTitle>第二節　削除</SectionTitle>
                  <Article Num="38:84">
                    <ArticleTitle>第三十八条から第八十四条まで</ArticleTitle>
                    <Paragraph Num="1"><ParagraphNum/><ParagraphSentence><Sentence>削除</Sentence></ParagraphSentence></Paragraph>
                  </Article>
                </Section>
              </Chapter>
            </Part>
          </MainProvision>
          <SupplProvision>
            <Article Num="1"><ArticleTitle>第一条</ArticleTitle><Paragraph Num="1"><ParagraphNum/><ParagraphSentence><Sentence>附則の文。</Sentence></ParagraphSentence></Paragraph></Article>
          </SupplProvision>
        </LawBody>
      </Law>
    </LawFullText>
  </ApplData>
</DataRoot>`;

console.log('\n■ 全条ダウンロード：法令XMLの読み取り');
{
  const rec = app('lawfullParseDoc')(parseXmlLite(SAMPLE_LAW_XML), 'minpou');
  check('読み取れる', !!rec);
  eq('法律名・法令番号', [rec.lawTitle, rec.lawNum], ['見本法', '明治二十九年法律第八十九号']);
  eq('条の数（前文・附則は数えない）', rec.count, 4);
  eq('並び（見出しと条）', rec.items.map(it => it.h ? 'H' + it.h + ':' + it.t : it.k),
    ['preamble', 'H1:第一編　総則', 'H2:第一章　通則', '1', '2-2', 'H2:第二章　人', 'H3:第一節　権利能力', '3', 'H3:第二節　削除', '38:84']);
  const a1 = rec.items[3];
  eq('ルビの読みを本文に混ぜない', a1.caption, '（失踪の宣告）');
  eq('複数の文は整形用の改行・空白を入れずにつなぐ', a1.paras[0].text, '第一文。第二文&。');
  eq('号の欄は全角空白で区切る', [a1.paras[0].items[0].label, a1.paras[0].items[0].text], ['一', '法人　法律上の人をいう。']);
  eq('表を読む', a1.paras[1].tables, [[['上欄', '下欄']]]);
  eq('範囲削除の条は範囲を持つ', [rec.items[9].num, rec.items[9].to], [38, 84]);
  const bad = SAMPLE_LAW_XML.replace('<Code>0</Code>', '<Code>1</Code>');
  eq('エラー応答は読み取らない', app('lawfullParseDoc')(parseXmlLite(bad), 'minpou'), null);
  eq('条番号の属性', ['90', '121_2', '32_3_2', '618:620', 'x'].map(n => app('lawfullParseArticleNum')(n)),
    [{ k: '90', num: 90 }, { k: '121-2', num: 121 }, { k: '32-3-2', num: 32 }, { k: '618:620', num: 618, to: 620 }, null]);

  const find = app('lawfullFindIn');
  eq('条番号で探す', [find(rec, 1, null), find(rec, 2, 2), find(rec, 3, null)], [3, 4, 7]);
  eq('範囲削除の条にも当たる', [find(rec, 38, null), find(rec, 50, null), find(rec, 84, null)], [9, 9, 9]);
  eq('無い条は null', [find(rec, 2, null), find(rec, 85, null), find(rec, 3, 2)], [null, null, null]);

  const sectionOf = app('lawfullSectionOf');
  eq('条を含むいちばん細かい区切り', sectionOf(rec, 7), { start: 6, end: 8 });
  eq('前文は最初の見出しの手前まで', sectionOf(rec, 0), { start: 0, end: 1 });
  eq('編の見出しからは編の終わりまで', app('lawfullSectionRange')(rec, 1), { start: 1, end: 10 });
  eq('次の区切り', app('lawfullNextSection')(rec, { start: 2, end: 5 }), { start: 6, end: 8 });
  eq('前の区切り', app('lawfullPrevSection')(rec, { start: 6, end: 8 }), { start: 2, end: 5 });
  eq('最後の次は無い', app('lawfullNextSection')(rec, { start: 8, end: 10 }), null);
  eq('見出しの道筋', app('lawfullBreadcrumb')(rec, 6), ['第一編　総則', '第二章　人', '第一節　権利能力']);
  eq('条文内検索（空白区切りはすべて含む）', [app('lawfullSearch')(rec, '出生'), app('lawfullSearch')(rec, '法人 第一文'), app('lawfullSearch')(rec, '附則')], [[7], [3], []]);
  eq('条番号の入力', ['709', '709条', '第七百九条', '121の2', '121条の2', '１２１の２', 'あ'].map(t => app('lawfullParseJump')(t)),
    [{ num: 709, branch: null }, { num: 709, branch: null }, { num: 709, branch: null }, { num: 121, branch: 2 }, { num: 121, branch: 2 }, { num: 121, branch: 2 }, null]);
  const html = app('lawrefArticleBodyHtml')(a1, null);
  check('表を表示する', html.includes('<table class="lawRefTable"><tr><td>上欄</td><td>下欄</td></tr></table>'), html);
  check('検索語の強調はタグの中を壊さない', app('lawReadHighlight')('<div class="lawRefPara">法人</div>', ['法人', 'class']) === '<div class="lawRefPara"><mark>法人</mark></div>');
  // v34.16 で会社法施行規則を足したので18法（それまでは17法）
  eq('全条ダウンロードの対象（民事再生法・破産法を除く18法）', [app('LAWFULL_LIDS.length'), app('LAWFULL_LIDS.includes("hasan")'), app('LAWFULL_LIDS.includes("minsaisei")'), app('LAWFULL_LIDS.includes("kaishakisoku")')], [18, false, false, true]);
}

console.log('\n■ 条文タブの並び順');
{
  const cmp = app('lawrefStockCompare');
  const items = [['keiho', '199'], ['minpou', '121', '2'], ['constitution', '21'], ['minpou', '9'], ['minpou', '121'], ['kaishahou', '1']]
    .map(([lid, num, branch]) => ({ lid, num, branch: branch || null, subject: app('lawrefSubjectOf')(lid) }));
  eq('科目順→法律順→条番号→枝番号', items.sort(cmp).map(x => x.lid + x.num + (x.branch ? '-' + x.branch : '')),
    ['constitution21', 'minpou9', 'minpou121', 'minpou121-2', 'keiho199', 'kaishahou1']);
}

console.log('\n■ 書籍の進捗率');
{
  const pct = app('bookEffectiveProgress');
  eq('ページ数から算出', pct({ currentPage: 207, totalPages: 414 }), 50);
  eq('100%で頭打ち', pct({ currentPage: 500, totalPages: 414 }), 100);
  eq('ページ数が無ければスライダーの値', pct({ currentPage: '', totalPages: '', progress: 30 }), 30);
  eq('値が無ければ0', pct({}), 0);
}

console.log('\n■ localStorageキーの同期登録漏れ');
{
  // 他端末と揃える意味が無いため、意図的に同期対象から外しているキー（理由つき）
  const DEVICE_LOCAL_KEYS = {
    ronshoLastImportDiffV1: '直前のWord読み込みの差分表示（端末内の一時表示）',
    ronshoLawCacheV1: 'e-Govから取得した条文のキャッシュ（再取得できる。開いた回数・☆は ronshoLawHistoryV1 で同期する）',
    ronshoLawHistoryDeviceV1: '開いた回数を端末ごとに数えるための、この端末の名札（端末ごとに違うことに意味がある）',
    ronshoLawHistoryMigratedV1: 'v34.0までの「開いた条文」（この端末のキャッシュ）を記録に移したかの印（端末ごとの内部管理）',
    ronshoLawFullDB: '全条ダウンロードの保存先（IndexedDBの名前。約10MBあり、各端末で再ダウンロードできる）',
    ronshoPastMatrixEraV1: '過去問マトリクスの令和/平成の表示切替（見た目だけ）',
    ronshoSpeechVoiceV1: '読み上げの声（端末に入っている声の一覧が端末ごとに違い、他の端末では同じ声が無いことが多い）',
    ronshoXpMigratedFromLegacyV1: 'XPの移行処理済みフラグ（端末ごとの内部管理）',
    ronshoXpPastExamMigratedV1: 'XPの移行処理済みフラグ（端末ごとの内部管理）',
    ronshoExamDocsDB: '過去問の資料（問題・出題趣旨・採点実感）の控えの保存先（IndexedDBの名前。約4MBあり、各端末で取り直せる）',
    ronshoExamPracticeV1: '「時間を計って解く」の解答中の状態（その端末で解いている最中だけのもの）',
    ronshoWriteFontSizeV1: '「✍️ 書く」の字の大きさ（画面の広さ・見やすさは端末ごとに違う。ユーザーの選択：端末ごと）',
    ronshoWriteHistWidthV1: '「✍️ 書く」の本文と履歴の欄の幅（画面の広さは端末ごとに違う。字の大きさと同じく端末ごと）',
    ronshoExamDocsViewV1: '過去問の資料の並べ方・色分け・マーカーの色と「文をタップで引く」の表示の好み（3列表示は画面の広さで選ぶもの。引いたマーカーそのものは ronshoExamMarksV1 で同期する）'
  };
  const syncCode = read('drive-sync.js');
  const backupCode = read(path.join('js', 'backup.js'));
  const jsDir = path.join(ROOT, 'js');
  const used = new Set();
  fs.readdirSync(jsDir).filter(f => f.endsWith('.js')).forEach(f => {
    for (const m of fs.readFileSync(path.join(jsDir, f), 'utf8').matchAll(/['"`](ronsho[A-Za-z0-9_]+)['"`]/g)) used.add(m[1]);
  });
  const missing = [...used].filter(k => !syncCode.includes("'" + k + "'") && !DEVICE_LOCAL_KEYS[k]);
  eq('js/*.js で使うキーはすべて drive-sync.js に登録済み（または端末固有として明記）', missing, []);
  const staleExceptions = Object.keys(DEVICE_LOCAL_KEYS).filter(k => !used.has(k));
  eq('端末固有キーの一覧に、もう使われていないキーが残っていない', staleExceptions, []);

  // snapshot() の各項目が、applyRemoteData()・競合表示ラベル・バックアップ復元にも揃っているか
  const snapBody = (syncCode.match(/const snapshot = \(\) => \(\{([\s\S]*?)\n  \}\);/) || [])[1] || '';
  const fields = [...snapBody.matchAll(/^\s{4}([A-Za-z]+):/gm)].map(m => m[1]);
  check('snapshot() の項目を読み取れる', fields.length > 20, fields.length + '件');
  const labelsBody = (syncCode.match(/OTHER_FIELD_LABELS = \{([\s\S]*?)\};/) || [])[1] || '';
  // 論証本体・学習記録は専用の競合表示があり、dailyStatsは比較対象外、schemaVersionは形式の印
  const NO_LABEL = ['schemaVersion', 'entries', 'studyLog', 'dailyStats'];
  const NOT_APPLIED = ['schemaVersion'];
  const has = (re, code) => re.test(code);
  eq('applyRemoteData() で全項目を書き戻している',
    fields.filter(f => !NOT_APPLIED.includes(f) && !has(new RegExp('data\\.' + f + '\\b'), syncCode)), []);
  eq('OTHER_FIELD_LABELS に全項目のラベルがある',
    fields.filter(f => !NO_LABEL.includes(f) && !has(new RegExp('^\\s*' + f + ':', 'm'), labelsBody)), []);
  eq('js/backup.js の復元で全項目を扱っている',
    fields.filter(f => !NOT_APPLIED.includes(f) && !has(new RegExp('data\\.' + f + '\\b|^\\s*' + f + ": 'ronsho", 'm'), backupCode)), []);
}

console.log('\n■ バックアップ：端末への保存のしかた');
{
  const bk = loadApp(['js/core.js', 'js/backup.js']);
  const prefers = bk('backupPrefersShareSheet');
  const share = { share: () => {}, canShare: () => true };
  const WIN_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36';
  eq('WindowsのChromeは共有シートを使わない（v31.0までの不具合）', prefers(Object.assign({ userAgent: WIN_CHROME, maxTouchPoints: 0 }, share)), false);
  eq('Androidも普通のダウンロード', prefers(Object.assign({ userAgent: ANDROID, maxTouchPoints: 5 }, share)), false);
  eq('Macは普通のダウンロード', prefers(Object.assign({ userAgent: MAC_UA, maxTouchPoints: 0 }, share)), false);
  eq('iPhoneは共有シート', prefers(Object.assign({ userAgent: IPHONE, maxTouchPoints: 5 }, share)), true);
  eq('iPad（Macと同じUA・タッチ対応）は共有シート', prefers(Object.assign({ userAgent: MAC_UA, maxTouchPoints: 5 }, share)), true);
  eq('共有に対応していないiPhoneは普通のダウンロード', prefers({ userAgent: IPHONE, maxTouchPoints: 5 }), false);
}

console.log('\n■ 読み上げ：声の選択・画面オフ対策');
{
  const sp = loadApp(['js/core.js', 'js/speech.js']);
  const IPAD = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15', maxTouchPoints: 5 };
  const IPHONE = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1', maxTouchPoints: 5 };
  const MAC = { userAgent: IPAD.userAgent, maxTouchPoints: 0 };
  const WIN = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36', maxTouchPoints: 0 };
  const needs = sp('speechNeedsKeepAlive');
  eq('iPad（Macと同じUA＋タッチ）では一時停止→再開の延命をしない', needs(IPAD), false);
  eq('iPhoneでも延命をしない', needs(IPHONE), false);
  eq('MacのSafariは今までどおり', needs(MAC), true);
  eq('パソコンのChromeは今までどおり延命する（約15秒で止まる不具合への対策）', needs(WIN), true);

  const voices = [
    { name: 'Kyoko', lang: 'ja-JP', voiceURI: 'com.apple.voice.compact.ja-JP.Kyoko', default: false },
    { name: 'O-Ren', lang: 'ja_JP', voiceURI: 'com.apple.voice.enhanced.ja-JP.O-ren', default: true },
    { name: 'Samantha', lang: 'en-US', voiceURI: 'com.apple.voice.compact.en-US.Samantha', default: false }
  ];
  eq('日本語の声だけを選択肢にする（ja-JP・ja_JP）', sp('speechJapaneseVoices')(voices).map(v => v.name), ['Kyoko', 'O-Ren']);
  const find = sp('findSpeechVoice');
  eq('保存した声をvoiceURIで見つける', (find(voices, 'com.apple.voice.compact.ja-JP.Kyoko') || {}).name, 'Kyoko');
  eq('名前でも見つける', (find(voices, 'O-Ren') || {}).name, 'O-Ren');
  eq('日本語以外の声は選ばない', find(voices, 'Samantha'), null);
  eq('おまかせ（空）なら声を決めない', find(voices, ''), null);

  sp('speechSynthesis').getVoices = () => voices;
  sp("saveSpeechVoiceUri('com.apple.voice.compact.ja-JP.Kyoko')");
  const u1 = {};
  sp('applySpeechVoice')(u1);
  eq('選んだ声を読み上げに当てる', [u1.voice && u1.voice.name, u1.lang], ['Kyoko', 'ja-JP']);
  sp("saveSpeechVoiceUri('com.apple.voice.removed')");
  const u2 = {};
  sp('applySpeechVoice')(u2);
  eq('選んだ声が端末から無くなっていたら標準の日本語の声で読む', [u2.voice, u2.lang], [undefined, 'ja-JP']);
  eq('無くなった声でも選択は消さない（声が戻れば使える）', sp('loadSpeechVoiceUri()'), 'com.apple.voice.removed');
  sp("saveSpeechVoiceUri('')");
  eq('おまかせに戻すと保存を消す', sp("localStorage.getItem('ronshoSpeechVoiceV1')"), null);

  // 画面を点け直したときの「止まっているか」の判定
  const stalled = sp('speechLooksStalled');
  sp('speechIsPlaying = true; speechGapTimer = null;');
  eq('読み上げ中なのに何も話していなければ止まっている', stalled({ speaking: false, pending: false, paused: false }), true);
  eq('一時停止状態のまま固まっていても止まっている', stalled({ speaking: true, pending: false, paused: true }), true);
  eq('話している最中なら止まっていない', stalled({ speaking: true, pending: false, paused: false }), false);
  eq('順番待ちがあれば止まっていない', stalled({ speaking: false, pending: true, paused: false }), false);
  sp('speechGapTimer = 5;');
  eq('タイトルと本文の間（ま）を置いている最中は止まっていない', stalled({ speaking: false, pending: false, paused: false }), false);
  sp('speechIsPlaying = false; speechGapTimer = null;');
  eq('一時停止・停止した後は読み直さない', stalled({ speaking: false, pending: false, paused: true }), false);

  // 間（ま）の待ち時間が終わったら「待っている最中」の印を消す
  sp('setTimeout = (fn) => { globalThis.__gapFn = fn; return 9; }; clearTimeout = () => {}; globalThis.__ran = 0;');
  sp('scheduleSpeechGap(() => { globalThis.__ran++; }, 700)');
  eq('間を置いている間は印が付く', sp('speechGapTimer'), 9);
  sp('globalThis.__gapFn()');
  eq('待ち終わったら印を消して次を読む', [sp('speechGapTimer'), sp('globalThis.__ran')], [null, 1]);

  // 読み上げ中だけ、音の種類を「再生（playback）」にする（iPadOS 17以降）
  sp('navigator.audioSession = { type: "auto" };');
  sp('document.getElementById("speechBackgroundChk").checked = false; startSpeechBackgroundAudio();');
  eq('「画面オフでも続ける」を外していれば音の種類は変えない', sp('navigator.audioSession.type'), 'auto');
  sp('document.getElementById("speechBackgroundChk").checked = true;');
  sp('startSpeechBackgroundAudio()');
  eq('読み上げを始めると音の種類を「再生」にする', sp('navigator.audioSession.type'), 'playback');
  sp('stopSpeechBackgroundAudio()');
  eq('止めたら標準（auto）に戻す（ほかのアプリの音楽を止めっぱなしにしない）', sp('navigator.audioSession.type'), 'auto');
  sp('delete navigator.audioSession;');
  sp('startSpeechBackgroundAudio(); stopSpeechBackgroundAudio();');
  check('audioSession が無い端末でもエラーにならない', true);

  // 見張り役：止まっていたら再開・読み直し（1つの論証につき2回まで）
  sp('globalThis.__speak = 0; speakCurrentEntry = () => { globalThis.__speak++; };');
  sp('globalThis.__synth = { speaking: false, pending: false, paused: false, resumed: 0, resume() { this.resumed++; } }; speechSynthesis = globalThis.__synth;');
  sp('speechIsPlaying = true; speechGapTimer = null; speechStallRetries = 0;');
  sp('speechWatchdogTick()');
  eq('止まっていたら今の論証を読み直す', sp('globalThis.__speak'), 1);
  sp('speechWatchdogTick(); speechWatchdogTick(); speechWatchdogTick();');
  eq('読み直しは1つの論証につき2回まで（冒頭を何度も繰り返さない）', sp('globalThis.__speak'), 2);
  sp('__synth.paused = true; speechWatchdogTick();');
  eq('一時停止状態で固まっていたら再開する', [sp('__synth.resumed'), sp('globalThis.__speak')], [1, 2]);
  sp('__synth.paused = false; __synth.speaking = true; speechWatchdogTick();');
  eq('話している最中は何もしない', [sp('__synth.resumed'), sp('globalThis.__speak')], [1, 2]);
  sp('__synth.speaking = false; speechGapTimer = 5; speechWatchdogTick(); speechGapTimer = null;');
  eq('間（ま）を置いている最中は何もしない', sp('globalThis.__speak'), 2);
  sp('document.getElementById = () => ({ value: "none" }); speechQueue = [{}, {}]; speechIndex = 0; advanceSpeechAfterEntry(); speechGapTimer = null;');
  eq('論証を最後まで読んだら読み直しの回数を戻す', sp('speechStallRetries'), 0);
  sp('speechIsPlaying = false; speechWatchdogTick();');
  eq('停止・一時停止の後は読み直さない', sp('globalThis.__speak'), 2);
}

console.log('\n■ 読み上げ：声の重複・作業用BGMからの切り替え（v34.3）');
{
  const sp = loadApp(['js/core.js', 'js/speech.js']);
  // iPadでは同じ「Kyoko」が音質違い・書き方違いのvoiceURIで何度も届き、選択肢に同じ名前が並んでいた
  const voices = [
    { name: 'Kyoko', lang: 'ja-JP', voiceURI: 'com.apple.voice.compact.ja-JP.Kyoko', default: false },
    { name: 'Kyoko', lang: 'ja-JP', voiceURI: 'com.apple.voice.enhanced.ja-JP.Kyoko', default: false },
    { name: 'Kyoko', lang: 'ja-JP', voiceURI: 'com.apple.ttsbundle.Kyoko-compact', default: false },
    { name: 'Kyoko', lang: 'ja-JP', voiceURI: 'com.apple.voice.compact.ja-JP.Kyoko', default: false },
    { name: 'O-Ren', lang: 'ja-JP', voiceURI: 'com.apple.voice.compact.ja-JP.O-ren', default: true },
    { name: 'Hattori', lang: 'ja-JP', voiceURI: 'com.apple.voice.compact.ja-JP.Hattori', default: false },
    { name: 'Samantha', lang: 'en-US', voiceURI: 'com.apple.voice.compact.en-US.Samantha', default: false }
  ];
  const opts = sp('speechVoiceOptions');
  const o1 = opts(voices, '');
  eq('同じ名前・同じ音質の声は1つにまとめ、音質違いは書き分ける', o1.map(o => o.label), ['Kyoko（軽量）', 'Kyoko（高音質）', 'O-Ren（標準）', 'Hattori']);
  eq('音質と標準の両方があれば並べて書く', opts([Object.assign({}, voices[0], { default: true }), voices[1]], '').map(o => o.label), ['Kyoko（軽量・標準）', 'Kyoko（高音質）']);
  eq('選択肢の値は、まとめた声の最初のvoiceURI', o1[0].uri, 'com.apple.voice.compact.ja-JP.Kyoko');
  const o2 = opts(voices, 'com.apple.ttsbundle.Kyoko-compact');
  eq('まとめた声のうち選んであった方を選択肢の値にする（選択欄がその声を指せる）', o2[0].uri, 'com.apple.ttsbundle.Kyoko-compact');
  eq('名前が1つしかない声には音質を付けない', opts([voices[1]], '').map(o => o.label), ['Kyoko']);
  eq('音質', [sp('speechVoiceQuality')({ voiceURI: 'com.apple.voice.premium.ja-JP.Kyoko' }), sp('speechVoiceQuality')({ voiceURI: 'Google 日本語' })], ['プレミアム', '']);

  // ▶を押した直後に声が切られたのは音の切り替えのせい → すぐ読み直す。それ以降はBGMに切り替えたと見なす
  const act = sp('speechInterruptAction');
  eq('▶の直後に切られたらすぐ読み直す', act(10000 + 1200, 10000, 0), 'retry');
  // v34.4：すぐには止めず、少し待ってからBGMに切り替わったかを見分ける（'check'）。v34.3 はすぐ止めて（'pause'）いたため、
  // iPadで読み上げの声と無音の音声が音を取り合っただけでも止まっていた
  eq('直後でも読み直しは3回まで（その後は見分ける）', act(10000 + 1200, 10000, 3), 'check');
  eq('しばらく読んだ後に切られたら、すぐ読み直さずに見分ける（BGMを止め返さない）', act(10000 + 60000, 10000, 0), 'check');

  sp(`
    globalThis.__status = '';
    renderSpeechStatus = (t) => { globalThis.__status = t; };
    renderSpeechCurrentCard = () => {};
    globalThis.__speakArgs = [];
    globalThis.__realSpeak = speakCurrentEntry;
    speakCurrentEntry = (part) => { __speakArgs.push(part === undefined ? 'title' : part); };
    globalThis.__timers = [];
    setTimeout = (fn) => { __timers.push(fn); return __timers.length; };
    clearTimeout = () => {};
    globalThis.__synth = { speaking: false, pending: false, paused: false, canceled: 0, resumed: 0, spoken: [],
      speak(u) { this.spoken.push(u); }, cancel() { this.canceled++; }, resume() { this.resumed++; }, pause() {} };
    speechSynthesis = __synth;
    navigator.audioSession = { type: 'playback' };
    speechQueue = [{ title: 'T', body: 'B' }, { title: 'T2', body: 'B2' }];
    speechIndex = 0;
  `);
  // 切られた知らせ：自分で止めた・次へ進んだ後の古い発話の知らせは無視する
  sp('speechIsPlaying = true; speechRunId = 5; speechStartedAt = Date.now(); speechInterruptRetries = 0; speechGapTimer = null;');
  sp('handleSpeechUtteranceError({ error: "interrupted" }, 4, "title")');
  eq('古い発話の「切られた」は無視する', [sp('__timers.length'), sp('speechIsPlaying')], [0, true]);
  sp('handleSpeechUtteranceError({ error: "interrupted" }, 5, "body")');
  sp('speechGapTimer = null; __timers.shift()()');
  eq('▶の直後に切られたら、切られた部分（本文）からすぐ読み直す', [sp('__speakArgs'), sp('speechInterruptRetries'), sp('speechIsPlaying')], [['body'], 1, true]);
  sp('speechStartedAt = Date.now() - 60000;');
  sp('handleSpeechUtteranceError({ error: "interrupted" }, 5, "body")');
  eq('読んでいる途中で切られたら、すぐには止めず少し待つ', [sp('speechIsPlaying'), sp('__timers.length'), sp('speechGapTimer !== null')], [true, 1, true]);
  sp('__timers.shift()()');
  eq('読んでいる途中で切られ、無音の音声も無ければ（BGMを流し始めた）読み直さずに止める', [sp('speechIsPlaying'), sp('__timers.length'), sp('speechResumePart')], [false, 0, 'body']);
  eq('止めたら音の種類を標準に戻す（BGMを止めっぱなしにしない）', sp('navigator.audioSession.type'), 'auto');
  check('止めた理由を出す', /作業用BGM/.test(sp('__status')) && /本文から/.test(sp('__status')), sp('__status'));
  eq('止めた後に古い発話の知らせが来ても何もしない', (sp('handleSpeechUtteranceError({ error: "interrupted" }, 5, "body")'), sp('speechIsPlaying')), false);

  // 無音の音声が流れていたのに止まった＝ほかのアプリ（作業用BGMなど）が音を使い始めた
  sp('speechSilentAudio = { paused: false, play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; } };');
  sp('speechIsPlaying = true; speechResumePart = null; speechPart = "title"; speechSilentAudioConfirmed = false; speechSilentAudio.paused = true; onSpeechSilentAudioPaused();');
  eq('無音の音声が一度も流れていなければ（再生を断られた等）止めない', sp('speechIsPlaying'), true);
  sp('__timers.length = 0; speechSilentAudioConfirmed = true; __synth.speaking = false; onSpeechSilentAudioPaused();');
  eq('無音の音声が止められても、すぐには止めない', [sp('speechIsPlaying'), sp('__timers.length')], [true, 1]);
  sp('__timers.shift()()');
  eq('流れていた無音の音声が止められ、声も止まっていたら、読み上げも止める', [sp('speechIsPlaying'), sp('speechResumePart')], [false, 'title']);
  sp('speechIsPlaying = true; speechResumePart = null; speechSilentAudio.paused = false; speechSilentAudioConfirmed = true; onSpeechSilentAudioPaused();');
  eq('自分で止めた直後に▶を押した（もう流れている）なら止めない', [sp('speechIsPlaying'), sp('__timers.length')], [true, 0]);

  // 見張り役：BGMに切り替わっていたら、読み直して（BGMを止めて）しまわない
  sp('__speakArgs.length = 0; speechIsPlaying = true; speechGapTimer = null; speechPreparing = false; speechStallRetries = 0; speechPart = "body";');
  sp('speechSilentAudio.paused = true; speechSilentAudioConfirmed = true; speechWatchdogTick();');
  eq('見張り役もBGMに切り替わっていたら読み直さずに止める', [sp('__speakArgs.length'), sp('speechIsPlaying'), sp('speechResumePart')], [0, false, 'body']);
  sp('speechIsPlaying = true; speechSilentAudioConfirmed = false; speechStallRetries = 0; speechWatchdogTick();');
  eq('見張り役が読み直すときは、今の部分（本文）の頭から', sp('__speakArgs'), ['body']);
  // 一時停止のまま固まっていたら、まず再開、だめなら読み直す
  sp('__speakArgs.length = 0; speechStallRetries = 0; speechResumeTried = false; __synth.paused = true; __synth.speaking = true;');
  sp('speechWatchdogTick()');
  eq('一時停止で固まっていたら、まず再開を試す', [sp('__synth.resumed'), sp('__speakArgs.length')], [1, 0]);
  sp('speechWatchdogTick()');
  eq('再開しても固まったままなら、今の部分から読み直す', [sp('__synth.resumed'), sp('__speakArgs')], [1, ['body']]);
  sp('__synth.paused = false; __synth.speaking = false;');
  // 準備中（無音の音声を待っている間）は止まっていると見なさない
  sp('speechPreparing = true;');
  eq('準備中は止まっていると見なさない', sp('speechLooksStalled(__synth)'), false);
  sp('speechPreparing = false; speechIsPlaying = false;');

  // 止めた後の▶は、止めた部分から読む
  sp('__speakArgs.length = 0; speechResumePart = "body"; startSpeechBackgroundAudio = () => null; acquireSpeechWakeLock = () => Promise.resolve(false); startSpeech();');
  eq('BGMで止めた後の▶は、止めた部分（本文）から読む', [sp('__speakArgs'), sp('speechResumePart'), sp('speechIsPlaying')], [['body'], null, true]);
  sp('stopSpeech(); __speakArgs.length = 0; startSpeech();');
  eq('停止した後の▶はタイトルから', sp('__speakArgs'), ['title']);
  sp('speechIsPlaying = false; speechResumePart = "body"; speechStep(1);');
  eq('次の論証へ移ったら、続きの印は消す', [sp('speechResumePart'), sp('speechIndex')], [null, 1]);

  // 本物の speakCurrentEntry：本文から読む・古い発話の「終わった」を無視する
  sp(`
    speakCurrentEntry = __realSpeak;
    SpeechSynthesisUtterance = function (t) { this.text = t; };
    speechTextFor = (t) => t;
    applySpeechVoice = () => {};
    startSpeechKeepAlive = () => {}; setupSpeechMediaSession = () => {};
    __synth.spoken.length = 0; __timers.length = 0;
    speechIndex = 0; speechIsPlaying = true;
    __synth.paused = true;
    speakCurrentEntry('body');
  `);
  eq('本文から読むときはタイトルをとばす', sp('__synth.spoken.map(u => u.text)'), ['B']);
  check('一時停止のままなら解いてから話す（声が出ないのを防ぐ）', sp('__synth.resumed') >= 2);
  sp('__synth.paused = false; __synth.spoken.length = 0; speakCurrentEntry();');
  sp('globalThis.__oldTitle = __synth.spoken[0]; speakCurrentEntry(); __synth.spoken.length = 0; __timers.length = 0; __oldTitle.onend();');
  eq('取り消した古いタイトルの「終わった」では本文を読まない（二重に読まない）', [sp('__timers.length'), sp('__synth.spoken.length')], [0, 0]);
  sp('speechIsPlaying = false;');
}

console.log('\n■ 読み上げ：声と無音の音声がぶつかっても止めない・読み上げの記録（v34.4）');
{
  const sp = loadApp(['js/core.js', 'js/speech.js']);
  // ユーザーの報告：BGMを止めて読み上げに切り替えても、読み上げがすぐ止まる。
  // iPadでは、話し始めた読み上げの声が無音の音声を止める（またはその逆）ことがあり、v34.3 はそれを
  // 「ほかのアプリに切り替わった」と見なして止めていた
  const verdict = sp('speechSilentPauseVerdict');
  eq('無音の音声が止められても、声が出続けていれば続ける', verdict({ speaking: true, paused: false, pending: false }, false), 'keep');
  eq('声も止まっていれば止める（BGMに切り替わった）', verdict({ speaking: false, paused: false, pending: false }, false), 'pause');
  eq('声が一時停止にされていれば止める', verdict({ speaking: true, paused: true, pending: false }, false), 'pause');
  eq('間を置いている・準備中はもう少し見る', verdict({ speaking: false, paused: false, pending: false }, true), 'wait');
  eq('話し始める直前（待ち）はもう少し見る', verdict({ speaking: false, paused: false, pending: true }, false), 'wait');
  const late = sp('speechLateInterruptVerdict');
  eq('無音の音声が止められていれば止める', late(true, false, 0), 'pause');
  eq('無音の音声が流れたまま声だけ切られたら（自分の音のせい）読み直す', late(false, true, 0), 'retry');
  eq('読み直しは1つの論証で3回まで', late(false, true, 3), 'pause');
  eq('無音の音声を使っていなければ見分けられないので止める', late(false, false, 0), 'pause');

  sp(`
    globalThis.__status = '';
    renderSpeechStatus = (t) => { globalThis.__status = t; };
    renderSpeechCurrentCard = () => {};
    globalThis.__speakArgs = [];
    speakCurrentEntry = (part) => { __speakArgs.push(part === undefined ? 'title' : part); };
    globalThis.__timers = [];
    setTimeout = (fn) => { __timers.push(fn); return __timers.length; };
    clearTimeout = () => {};
    globalThis.__synth = { speaking: true, pending: false, paused: false, resumed: 0,
      speak() {}, cancel() {}, resume() { this.resumed++; }, pause() {} };
    speechSynthesis = __synth;
    navigator.audioSession = { type: 'playback' };
    speechQueue = [{ title: 'T', body: 'B' }];
    speechIndex = 0;
    speechSilentAudio = { paused: true, play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; } };
    document.getElementById('speechBackgroundChk').checked = true; // 「画面オフでも続ける」オン（既定）
  `);
  // 話し始めた声が無音の音声を止めた → 声は出続けている → 読み上げを続ける
  sp('speechIsPlaying = true; speechGapTimer = null; speechPreparing = false; speechPart = "title"; speechSilentAudioConfirmed = true; onSpeechSilentAudioPaused(); __timers.shift()();');
  eq('読み上げの声が無音の音声を止めただけなら、読み上げを続ける', [sp('speechIsPlaying'), sp('navigator.audioSession.type')], [true, 'playback']);
  eq('止まった無音の音声は、もうBGMのしるしとして使わない', sp('speechOtherAudioTookOver()'), false);
  // その後に見張り役が声の止まりを見つけても、「BGMに切り替わった」とは見なさず読み直す
  sp('__synth.speaking = false; speechStallRetries = 0; speechResumeTried = false; speechWatchdogTick();');
  eq('見張り役は今の部分から読み直す', [sp('__speakArgs'), sp('speechIsPlaying')], [['title'], true]);
  // タイトルと本文の間（間を置いている）に止められたら、本文を話し始めるまで待って見分ける
  sp('__speakArgs.length = 0; __timers.length = 0; speechSilentAudio.paused = true; speechSilentAudioConfirmed = true; speechGapTimer = 7; onSpeechSilentAudioPaused(); __timers.shift()();');
  eq('間を置いている間は、もう少し見る', [sp('speechIsPlaying'), sp('__timers.length')], [true, 1]);
  sp('speechGapTimer = null; __synth.speaking = true; __timers.shift()();');
  eq('本文を話し始めていれば続ける', [sp('speechIsPlaying'), sp('__timers.length')], [true, 0]);
  // ▶をもう一度押したら、前の見分けは取り消す
  sp('speechSilentAudioConfirmed = true; __synth.speaking = false; onSpeechSilentAudioPaused(); speechSilentPauseCheckId++; __timers.shift()();');
  eq('▶を押し直した後の古い見分けでは止めない', sp('speechIsPlaying'), true);

  // しばらく読んだ後に声が切られた：無音の音声が流れたままなら読み直す
  sp('__speakArgs.length = 0; __timers.length = 0; speechRunId = 9; speechStartedAt = Date.now() - 60000; speechInterruptRetries = 0; speechLateRetries = 0; speechSilentAudio.paused = false; speechSilentAudioConfirmed = true;');
  sp('handleSpeechUtteranceError({ error: "interrupted" }, 9, "body"); __timers.shift()();');
  eq('無音の音声が流れたまま声だけ切られたら、切られた部分（本文）から読み直す', [sp('__speakArgs'), sp('speechIsPlaying'), sp('speechLateRetries')], [['body'], true, 1]);
  sp('speechLateRetries = 0;');
  // 無音の音声も止められていたら止める（BGMを止め返さない）
  sp('__speakArgs.length = 0; __timers.length = 0; speechSilentAudio.paused = true; speechSilentAudioConfirmed = true;');
  sp('handleSpeechUtteranceError({ error: "interrupted" }, 9, "body");');
  eq('無音の音声も止められていたら、すぐ止める', [sp('__speakArgs.length'), sp('speechIsPlaying'), sp('speechResumePart')], [0, false, 'body']);
  check('止めた理由を出す', /作業用BGM/.test(sp('__status')), sp('__status'));

  // 読み上げの記録：止まったわけを実機で確かめられる（保存はしない）
  const log = sp('speechLog');
  check('記録に止まったわけが残る', log.some(r => /声が切られた/.test(r.msg)) && log.some(r => /読み上げを止めた/.test(r.msg)), JSON.stringify(log.map(r => r.msg)));
  sp('for (let i = 0; i < 100; i++) speechLogAdd("x" + i);');
  eq('記録は新しい60件まで', [sp('speechLog.length'), sp('speechLog[speechLog.length - 1].msg')], [60, 'x99']);
  eq('記録の時刻の書き方（日付に依らない）', sp('speechLogText([{ at: new Date(2026, 0, 2, 3, 4, 5, 678).getTime(), msg: "m" }])'), '03:04:05.6 m');
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  check('読み上げタブに記録の欄がある', /id="speechLogBox"/.test(html) && /id="speechLogList"/.test(html) && /id="speechLogCopyBtn"/.test(html));
  sp('speechIsPlaying = false;');
}

console.log('\n■ 読み上げ：システムからの一時停止で止めない・一時停止は文の頭から続ける（v34.5）');
{
  const sp = loadApp(['js/core.js', 'js/speech.js']);
  // ユーザーの報告（v34.4、iPad）：▶を押しても止まり、再生→一時停止を繰り返す。読み上げの記録では、
  // だれも押していないのに▶の0.1〜1.2秒後に「一時停止」が届いていた（システム＝Media Session からの指示）。
  // また、一時停止→▶（pause()/resume()）の後に「声=一時停止」のまま・黙ったままになっていた
  const st = sp('speechSentenceStart');
  const T = '一文目。二文目です。三文目';
  eq('読んでいた文の頭（途中）', st(T, 7), 4);
  eq('文の頭ちょうどならそこから', st(T, 4), 4);
  eq('最初の文なら頭から', [st(T, 2), st(T, 0), st(T, -1)], [0, 0, 0]);
  eq('改行・空白で始まる文は空白をとばす', st('あ。\n  いう', 6), 5);
  eq('最後の文を読み終えたところなら最後の文の頭から', [st('あ。い。', 4), st('あい。', 3)], [2, 0]);
  eq('本文より先の位置でも壊れない', st(T, 999), 10);
  eq('空の本文', st('', 3), 0);

  // タイトルの百選の番号・事件名の後ろの番号は読まない（v35.6）
  const tt = sp('speechTitleWithoutNumbers');
  [
    ['留学費用の返還合意(長谷工コーポレーション事件;百選12,野村證券事件(83))', '留学費用の返還合意(長谷工コーポレーション事件、野村證券事件)'],
    ['留学費用の返還合意（長谷工コーポレーション事件；百選１２，野村證券事件（８３））', '留学費用の返還合意（長谷工コーポレーション事件、野村證券事件）'],
    ['論点(甲事件;百選12)', '論点(甲事件)'],
    ['論点(百選12;甲事件)', '論点(甲事件)'],
    ['論点(百選12)', '論点'],
    ['論点 百選12', '論点'],
    ['論点(甲事件;百選12(83),乙事件)', '論点(甲事件、乙事件)'],
    ['論点(甲事件;百選12,13,乙事件(83,84))', '論点(甲事件、乙事件)'],
    ['論点(甲事件;民法判例百選Ⅰ（第9版）12事件)', '論点(甲事件)'],
    ['論点・甲事件(83)', '論点・甲事件'],
    // 論点の区別になる番号・ふつうのかっこは残す
    ['(1)総論', '(1)総論'],
    ['権利濫用の意義(2)', '権利濫用の意義(2)'],
    ['19条1項(甲事件,乙事件)', '19条1項(甲事件,乙事件)'],
    ['論点(甲事件;百選12,3段階審査)', '論点(甲事件、3段階審査)'],
    ['百選12', '百選12'],
    ['', '']
  ].forEach(([src, want]) => eq('読み上げのタイトル：' + (src || '（空）'), tt(src), want));

  const cmd = sp('speechSystemCommandVerdict');
  eq('音を鳴らし始めた直後に届いた一時停止は聞かない（iPadが自分で送ってくる）', [cmd('pause', 10000 + 100, 10000, true), cmd('pause', 10000 + 1200, 10000, true)], ['ignore', 'ignore']);
  eq('しばらく読んだ後の一時停止（ロック画面・イヤホン）には従う', cmd('pause', 10000 + 5000, 10000, true), 'run');
  eq('止まっているときの一時停止は何もしない', cmd('pause', 10000 + 100, 10000, false), 'ignore');
  eq('直後の停止も聞かない・止まっているときの停止は従う', [cmd('stop', 10000 + 500, 10000, true), cmd('stop', 10000 + 500, 10000, false)], ['ignore', 'run']);
  eq('読み上げ中の再生の指示は聞かない（読み直さない）・止まっていれば再生する', [cmd('play', 10000, 0, true), cmd('play', 10000, 0, false)], ['ignore', 'run']);

  sp(`
    globalThis.__status = '';
    renderSpeechStatus = (t) => { globalThis.__status = t; };
    renderSpeechCurrentCard = () => {};
    globalThis.__timers = [];
    setTimeout = (fn) => { __timers.push(fn); return __timers.length; };
    clearTimeout = () => {};
    SpeechSynthesisUtterance = function (t) { this.text = t; };
    speechTextFor = (t) => t;
    applySpeechVoice = () => {};
    startSpeechKeepAlive = () => {};
    acquireSpeechWakeLock = () => Promise.resolve(false);
    globalThis.__synth = { speaking: false, pending: false, paused: false, canceled: 0, paused_calls: 0, spoken: [],
      speak(u) { this.spoken.push(u); }, cancel() { this.canceled++; }, resume() {}, pause() { this.paused_calls++; this.paused = true; } };
    speechSynthesis = __synth;
    globalThis.__handlers = {};
    MediaMetadata = function (m) { Object.assign(this, m); };
    navigator.mediaSession = { playbackState: '', metadata: null, setActionHandler(a, f) { __handlers[a] = f; } };
    navigator.audioSession = { type: 'auto' };
    speechBackgroundEnabled = () => false; // 無音の音声を待たずにすぐ話す（ここでは一時停止の扱いだけを見る）
    speechQueue = [{ title: 'T', body: '一文目。二文目です。三文目' }, { title: 'T2', body: 'B2' }];
    speechIndex = 0;
  `);
  sp('globalThis.__q = speechQueue; speechQueue = [{ title: "論点(甲事件;百選12,乙事件(83))", body: "本文(甲事件;百選12)" }]; speechIsPlaying = true; speakCurrentEntry(); speakCurrentEntry("body");');
  eq('実際に話す文：タイトルは番号を外し、本文はそのまま', sp('__synth.spoken.map(u => u.text)'), ['論点(甲事件、乙事件)', '本文(甲事件;百選12)']);
  sp('speechIsPlaying = false; speechQueue = __q; __synth.spoken.length = 0; __synth.canceled = 0; __timers.length = 0;');
  sp('startSpeech()');
  eq('▶でタイトルを話す', sp('__synth.spoken.map(u => u.text)'), ['T']);
  check('ロック画面・イヤホンの操作を受ける', typeof sp('__handlers.pause') === 'function' && typeof sp('__handlers.play') === 'function');
  // 記録と同じ：話し始めた直後にシステムから一時停止が届く
  sp('__synth.spoken[0].onstart(); __handlers.pause();');
  eq('話し始めた直後にシステムから一時停止が届いても、読み上げを続ける', [sp('speechIsPlaying'), sp('__synth.paused_calls'), sp('__synth.canceled')], [true, 0, 1]);
  check('聞かなかったことを記録に残す', sp('speechLog').some(r => /一時停止の指示が来たが/.test(r.msg)), JSON.stringify(sp('speechLog').map(r => r.msg)));
  sp('__handlers.play();');
  eq('読み上げ中に再生の指示が来ても読み直さない', [sp('__synth.spoken.length'), sp('__synth.canceled')], [1, 1]);
  // タイトル→本文。本文の2文目を読んでいるところで一時停止
  sp('__synth.spoken[0].onend(); __timers.shift()();');
  eq('本文を話す', sp('__synth.spoken.map(u => u.text)'), ['T', '一文目。二文目です。三文目']);
  sp('__synth.spoken[1].onboundary({ charIndex: 6 }); pauseSpeech();');
  eq('一時停止は pause() を使わず声を止める（iPadで再開できず固まるため）', [sp('__synth.paused_calls'), sp('__synth.canceled'), sp('speechIsPlaying')], [0, 2, false]);
  eq('読んでいた文の頭を覚える', [sp('speechResumePart'), sp('speechResumeOffset')], ['body', 4]);
  check('どこから読むかを出す', /本文の続き/.test(sp('__status')), sp('__status'));
  sp('__synth.spoken.length = 0; startSpeech();');
  eq('▶で、読んでいた文の頭から読む', sp('__synth.spoken.map(u => u.text)'), ['二文目です。三文目']);
  eq('続きの印は使ったら消す', [sp('speechResumePart'), sp('speechResumeOffset')], [null, 0]);
  sp('__synth.spoken[0].onboundary({ charIndex: 6 });');
  eq('続きから読んだ本文の区切りの位置も、本文全体の位置で数える', sp('speechBodyCharIndex'), 10);
  // しばらく読んだ後（ロック画面・イヤホンで押した）の一時停止には従う
  sp('speechOwnSoundStartAt = Date.now() - 10000; __handlers.pause();');
  eq('しばらく読んだ後のシステムからの一時停止には従う', [sp('speechIsPlaying'), sp('speechResumePart'), sp('speechResumeOffset')], [false, 'body', 10]);
  check('システムからの一時停止だと記録する', sp('speechLog').some(r => /システムからの一時停止で止めた/.test(r.msg)));
  sp('__synth.spoken.length = 0; __handlers.play();');
  eq('止まっているときのシステムからの再生では続きから読む', [sp('speechIsPlaying'), sp('__synth.spoken.map(u => u.text)')], [true, ['三文目']]);
  // 本文を読み終えて次の論証へ移る間に一時停止したら、次の論証のタイトルから
  sp('__synth.spoken[0].onend(); pauseSpeech(); __synth.spoken.length = 0; __timers.length = 0; startSpeech();');
  eq('論証の切れ目で一時停止したら、次の論証のタイトルから', [sp('speechIndex'), sp('__synth.spoken.map(u => u.text)')], [1, ['T2']]);
  // 準備中（まだ話していない）に一時停止したら、読む予定の部分はそのまま
  sp('pauseSpeech(); speechResumePart = "body"; speechResumeOffset = 3; speechIsPlaying = true; speechPreparing = true; pauseSpeech();');
  eq('準備中の一時停止では、読む予定の部分を変えない', [sp('speechResumePart'), sp('speechResumeOffset')], ['body', 3]);
  // 停止・次へでは続きの印を消す
  sp('stopSpeech();');
  eq('停止したら続きの印を消す', [sp('speechResumePart'), sp('speechResumeOffset')], [null, 0]);
  sp('speechResumePart = "body"; speechResumeOffset = 3; speechStep(-1);');
  eq('前へ・次へでも続きの印を消す', [sp('speechResumePart'), sp('speechResumeOffset'), sp('speechIndex')], [null, 0, 0]);
  // 読み方辞書を直して本文が短くなっても、壊れずに頭から読む
  sp('speechResumePart = "body"; speechResumeOffset = 999; __synth.spoken.length = 0; startSpeech();');
  eq('覚えた位置が本文より先なら本文の頭から', sp('__synth.spoken.map(u => u.text)'), ['一文目。二文目です。三文目']);
  // 声が出ずに固まっているときに▶を押したら、今の文の頭から読み直す
  sp('__synth.spoken[0].onboundary({ charIndex: 5 }); __synth.spoken.length = 0; startSpeech();');
  eq('読み上げ中に▶を押したら、今の文の頭から読み直す', sp('__synth.spoken.map(u => u.text)'), ['二文目です。三文目']);
  sp('stopSpeech();');
}

console.log('\n■ 読み上げ：画面を真っ黒にするモード');
{
  const sp = loadApp(['js/core.js', 'js/speech.js']);
  const tap = sp('speechDarkTapAction');
  eq('1回目のタップでは戻らず案内を出す', tap(10000, 0), 'hint');
  eq('3秒以内にもう一度タップすると戻る', tap(12500, 10000), 'close');
  eq('3秒を過ぎてからのタップは1回目として数える（うっかり触っても戻らない）', tap(13500, 10000), 'hint');

  // 液晶のiPadは黒を映してもライトが点いたままなので、明るさを下げる方法を案内する
  const hint = sp('speechDarkHintText');
  const IPAD = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15', maxTouchPoints: 5 };
  const WIN = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0', maxTouchPoints: 0 };
  const okIpad = hint(true, IPAD);
  check('iPadではコントロールセンターで明るさを下げる案内を出す', /コントロールセンター/.test(okIpad) && /明るさ/.test(okIpad) && /2回タップ/.test(okIpad), okIpad);
  const okWin = hint(true, WIN);
  check('パソコンではコントロールセンターの話をせず、明るさだけ案内する', !/コントロールセンター/.test(okWin) && /明るさ/.test(okWin), okWin);
  const ng = hint(false, IPAD);
  check('自動ロックを止められなかったときも、明るさの案内を出す', /自動ロック/.test(ng) && /明るさ/.test(ng) && /2回タップ/.test(ng), ng);
  check('端末が分からなくても案内を作れる', /明るさ/.test(hint(true, null)));
}

console.log('\n■ 読み上げ：真っ黒の間は電池を使う仕事を止める');
{
  const sp = loadApp(['js/core.js', 'js/speech.js']);
  // 真っ黒の画面の出し入れを確かめるための小さな画面
  sp(`
    globalThis.__els = {};
    globalThis.__getEl = (id) => {
      if (!__els[id]) {
        const cls = new Set();
        __els[id] = { id, innerHTML: '', textContent: '', checked: true, style: {}, addEventListener: () => {},
          classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c), toggle: () => {} } };
      }
      return __els[id];
    };
    globalThis.__htmlCls = new Set();
    globalThis.__meta = { attrs: { content: '#0057e7' }, getAttribute(k) { return this.attrs[k]; }, setAttribute(k, v) { this.attrs[k] = v; } };
    globalThis.__events = [];
    globalThis.Event = function (type) { this.type = type; };
    globalThis.document = {
      getElementById: __getEl,
      querySelector: (sel) => sel === 'meta[name="theme-color"]' ? __meta : null,
      documentElement: { classList: { add: c => __htmlCls.add(c), remove: c => __htmlCls.delete(c), contains: c => __htmlCls.has(c) } },
      dispatchEvent: (e) => { __events.push(e.type); },
      addEventListener: () => {}
    };
    globalThis.__play = 0; globalThis.__pause = 0;
    speechSilentAudio = { play: () => { __play++; return Promise.resolve(); }, pause: () => { __pause++; } };
    delete navigator.wakeLock;
    navigator.audioSession = { type: 'playback' };
    speechQueue = [];
    speechIsPlaying = true;
  `);
  sp('openSpeechDarkScreen()');
  eq('真っ黒にしても音の種類（audioSession）は「再生」のまま', sp('navigator.audioSession.type'), 'playback');
  eq('真っ黒の間は Safari の上の帯の色（theme-color）も黒にする', sp('__meta.attrs.content'), '#000000');
  check('真っ黒の間はページ全体に印を付ける（背景も黒・同期チェックを止める目印）', sp('__htmlCls.has("speechDarkActive")'));
  // v31.5 で真っ黒にするときに無音の音声を止めたら、iPadで読み上げが止まった。触らないこと
  eq('真っ黒にしても無音の音声は止めない（読み上げが止まるため）', sp('__pause'), 0);
  sp('__getEl("speechCurrentCard").innerHTML = "前の表示"; renderSpeechCurrentCard();');
  eq('真っ黒の間は見えない画面を描き直さない', sp('__getEl("speechCurrentCard").innerHTML'), '前の表示');
  sp('closeSpeechDarkScreen()');
  eq('戻ったら theme-color を元の色に戻す', sp('__meta.attrs.content'), '#0057e7');
  check('戻ったらページの印を外す', !sp('__htmlCls.has("speechDarkActive")'));
  eq('戻っても無音の音声を流し直さない（音の種類を変えない）', [sp('__play'), sp('__pause'), sp('navigator.audioSession.type')], [0, 0, 'playback']);
  check('戻ったら止めていた画面を1回描き直す', /speechEmpty/.test(sp('__getEl("speechCurrentCard").innerHTML')), sp('__getEl("speechCurrentCard").innerHTML'));
  eq('戻ったら同期チェックを1回行うよう知らせる', sp('__events'), ['ronsho:speechDarkClosed']);
  sp('__getEl("speechCurrentCard").innerHTML = "x"; closeSpeechDarkScreen();');
  eq('もう一度戻す操作をしても、描き直しは重ねない', sp('__getEl("speechCurrentCard").innerHTML'), 'x');
}

console.log('\n■ オフライン動作（外部スクリプトに頼らない）');
{
  const html = read('index.html');
  const sw = read('sw.js');
  const srcs = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map(m => m[1]);
  // Googleのログイン等、オンライン前提の機能のために読む外部スクリプトがあればここに理由つきで書く
  const ALLOWED_EXTERNAL = {};
  eq('外部サイトのスクリプトを読み込んでいない', srcs.filter(s => /^https?:/.test(s) && !ALLOWED_EXTERNAL[s]), []);
  const precache = new Set([...(sw.match(/PRECACHE_URLS = \[([\s\S]*?)\];/) || [])[1].matchAll(/'([^']+)'/g)].map(m => m[1].replace(/^\.\//, '')));
  eq('読み込むスクリプトはすべて Service Worker で事前キャッシュしている',
    srcs.filter(s => !/^https?:/.test(s) && !precache.has(s.replace(/^\.\//, ''))), []);
  eq('事前キャッシュするファイルがすべて実在する',
    [...precache].filter(p => p && !fs.existsSync(path.join(ROOT, p))), []);
}


console.log('\n■ 過去問の資料：データ（data/exam/*.json）');
{
  const crypto = require('crypto');
  const index = JSON.parse(read(path.join('data', 'exam', 'index.json')));
  check('一覧に年度がある', Array.isArray(index.years) && index.years.length >= 16, (index.years || []).length + '件');
  const bad = [];
  const files = {};
  index.years.forEach(y => {
    const rel = path.join('data', 'exam', y.file);
    if (!fs.existsSync(path.join(ROOT, rel))) { bad.push(y.file + ' が無い'); return; }
    const body = read(rel);
    files[y.file] = JSON.parse(body);
    const rev = crypto.createHash('sha1').update(body, 'utf8').digest('hex').slice(0, 12);
    if (rev !== y.rev) bad.push(y.file + ' の rev が中身と合わない（build.py で作り直す）');
  });
  eq('一覧のファイルが全部あり、rev が中身と合う', bad, []);
  const problems = [];
  Object.keys(files).forEach(f => {
    const d = files[f];
    Object.keys(d.subjects).forEach(subj => {
      Object.keys(d.subjects[subj]).forEach(kind => {
        const doc = d.subjects[subj][kind];
        const where = f + ' ' + subj + ' ' + kind;
        if (!Array.isArray(doc.paras) || doc.paras.length === 0) problems.push(where + '：文が空');
        if (!/^https:\/\/www\.moj\.go\.jp\//.test(doc.page || '') || !/^https:\/\/www\.moj\.go\.jp\/content\/\d+\.pdf$/.test(doc.pdf || '')) problems.push(where + '：出典のURLが無い');
        (doc.paras || []).forEach(p => {
          if (/^[-－]\s*[0-9０-９]+\s*[-－]$/.test(p)) problems.push(where + '：ページ番号が残っている「' + p + '」');
          if (/司法試験の採点実感（/.test(p)) problems.push(where + '：別の科目の採点実感の見出しが混ざっている');
        });
      });
    });
  });
  eq('どの資料にも文と出典があり、ページ番号・別の科目の見出しが混ざっていない', problems.slice(0, 5), []);
  // 表（v34.6〜）：形が正しく、マスが重ならない
  const tableBad = [];
  let tableCount = 0;
  Object.keys(files).forEach(f => Object.keys(files[f].subjects).forEach(subj => Object.keys(files[f].subjects[subj]).forEach(kind => {
    const doc = files[f].subjects[subj][kind];
    (doc.tables || []).forEach(t => {
      tableCount++;
      const where = f + ' ' + subj + ' ' + kind + ' 段落' + t.at;
      if (!Number.isInteger(t.at) || !Array.isArray(t.cells) || t.at + t.cells.length > doc.paras.length) { tableBad.push(where + '：マスの段落の範囲が正しくない'); return; }
      const used = new Set();
      t.cells.forEach(([r, c, rs, cs]) => {
        if (r + rs > t.rows || c + cs > t.cols) tableBad.push(where + '：マスが表の外に出ている');
        for (let i = r; i < r + rs; i++) for (let j = c; j < c + cs; j++) {
          if (used.has(i + ',' + j)) tableBad.push(where + '：マスが重なっている');
          used.add(i + ',' + j);
        }
      });
    });
  })));
  eq('資料の表の形が正しい（マスが表の外に出ない・重ならない）', tableBad.slice(0, 5), []);
  const r8Table = (files['shiho-R8.json'].subjects['刑事訴訟法'].mondai.tables || [])[0];
  check('令和8年 刑事訴訟法【資料１】が3列の表になっている（日時・音声・映像）', !!r8Table && r8Table.cols === 3
    && files['shiho-R8.json'].subjects['刑事訴訟法'].mondai.paras.slice(r8Table.at, r8Table.at + 3).join('|') === '日時\n（令和８年１月２２日）|音声|映像', tableCount + '件');
  // 司法試験の令和元〜7年は、8科目すべてに問題・出題趣旨・採点実感がそろう
  const missing = [];
  for (let y = 1; y <= 7; y++) {
    const d = files['shiho-R' + y + '.json'];
    ['憲法', '行政法', '民法', '商法', '民事訴訟法', '刑法', '刑事訴訟法', '労働法'].forEach(s => {
      ['mondai', 'shushi', 'jikkan'].forEach(k => { if (!(d && d.subjects[s] && d.subjects[s][k])) missing.push('R' + y + s + k); });
    });
  }
  eq('司法試験 令和元〜7年：8科目×3種類がそろう', missing, []);
  const yobiMissing = [];
  for (let y = 1; y <= 7; y++) {
    const d = files['yobi-R' + y + '.json'];
    const subs = ['憲法', '行政法', '民法', '商法', '民事訴訟法', '刑法', '刑事訴訟法', '実務基礎民事', '実務基礎刑事'].concat(y >= 4 ? ['労働法'] : []);
    subs.forEach(s => ['mondai', 'shushi'].forEach(k => { if (!(d && d.subjects[s] && d.subjects[s][k])) yobiMissing.push('R' + y + s + k); }));
  }
  eq('予備試験 令和元〜7年：問題・出題趣旨がそろう（労働法は令和4年から）', yobiMissing, []);
  const yobiJikkan = Object.keys(files).filter(f => f.startsWith('yobi')).filter(f => Object.values(files[f].subjects).some(x => x.jikkan));
  eq('予備試験には採点実感が無い（公表されていない）', yobiJikkan, []);
  // 段落が行の途中の断片で切れていない（v32.3。PDFの1行が「 」【 などの前後で別の行として抜き出され、段落が切れていた）
  const broken = [];
  Object.keys(files).forEach(f => Object.keys(files[f].subjects).forEach(subj => Object.keys(files[f].subjects[subj]).forEach(kind => {
    files[f].subjects[subj][kind].paras.forEach((p, i, a) => {
      if (/[、，]$/.test(p)) broken.push(f + ' ' + subj + ' ' + kind + '：読点で終わる段落「…' + p.slice(-12) + '」');
      if (/^[）」』】〕］〉》、。，．)]/.test(p)) broken.push(f + ' ' + subj + ' ' + kind + '：閉じ括弧・句読点で始まる段落「' + p.slice(0, 12) + '…」');
    });
  })));
  eq('読点で終わる段落・閉じ括弧で始まる段落が無い（文の途中で段落が切れていない）', broken.slice(0, 5), []);
  const jikou = files['shiho-R8.json'].subjects['民法'].shushi.paras;
  check('令和8年 民法 出題趣旨の「時効取得と登記」の文が切れずにつながる',
    jikou.some(p => p.includes('この点は、「時効取得と登記」として古くから論じられている問題であり')) && jikou.some(p => p.includes('という。）であるかによって問題を区別する')));
  const r7 = files['shiho-R7.json'];
  check('問題文の段落が文の途中で切れていない（令和7年 憲法の1段落目）', /。$/.test(r7.subjects['憲法'].mondai.paras[1]), r7.subjects['憲法'].mondai.paras[1]);
  check('ぶら下げの箇条書き（○…）を1段落にまとめる', r7.subjects['行政法'].jikkan.paras.some(p => /^○　行政事件訴訟法.*判断した。$/.test(p)));
}

console.log('\n■ 過去問の資料：表示・色分け・読んだ印・論証とのつながり・解答');
{
  const ex = loadApp(['js/core.js', 'js/past-exam.js', 'js/lawref.js', 'js/exam-docs.js']);
  const cls = ex('examDocsClassifySentence');
  eq('注意点の文を赤にする', [cls('判例の理解が不十分な答案が散見された。'), cls('結論のみを示す答案が少なくなかった。'), cls('事実を書き写しただけの答案もあった。')], ['bad', 'bad', 'bad']);
  eq('良い例の文を緑にする', [cls('判断枠組みを正確に示した答案は高く評価できた。'), cls('多くの答案がよく書けていた。')], ['good', 'good']);
  eq('どちらでもない文は色なし', cls('以下は、考査委員の意見をまとめたものである。'), '');
  eq('採点方針の説明（「的確に行うことができるかを問う」）は緑にしない', cls('基礎的な理解を確認し、その応用を的確に行うことができるか否かを問うこととした。'), '');
  eq('「的確に」でも答案の話なら緑', cls('事案を的確に分析している答案が多かった。'), 'good');
  eq('良い点と注意点が両方ある文は注意点を優先', cls('一般論はよく書けていたが、あてはめは不十分であった。'), 'bad');
  eq('「。」で文に分ける', ex('examDocsSplitSentences')('一つ目。二つ目。三つ目'), ['一つ目。', '二つ目。', '三つ目']);
  const isH = ex('examDocsIsHeading');
  eq('見出しを見分ける', [isH('〔第１問〕（配点：１００）'), isH('［労働法］'), isH('１　出題の趣旨'), isH('⑵　設問１⑵'), isH('本問は、表現の自由を問うものである。')], [true, true, true, true, false]);
  const body = ex('examDocsBodyHtml');
  const paras = ['〔設問１〕', '答案はよく書けていた。', '検討が不十分な答案が多かった。', '<script>alert(1)</script>'];
  const hlHtml = body(paras, { hl: true, filter: 'all' });
  check('文の中のタグはエスケープする', !/<script/.test(hlHtml) && /&lt;script&gt;/.test(hlHtml), hlHtml);
  check('色分けすると良い例・注意点に印が付く', /class="examHlGood"/.test(hlHtml) && /class="examHlBad"/.test(hlHtml), hlHtml);
  const badOnly = body(paras, { hl: true, filter: 'bad' });
  check('「注意点だけ」でも見出しは残し、良い例は隠す', /設問１/.test(badOnly) && /不十分/.test(badOnly) && !/よく書けて/.test(badOnly), badOnly);
  eq('色分けの数を数える', ex('examDocsCountMarks')(paras), { good: 1, bad: 1 });
  // 資料の表（v34.6〜）：マスの段落を表にし、結合したマスは rowspan・colspan にする
  const tParas = ['【資料】', '日時', '音声', '午後７時', 'Ｗ「よく書けていた。」\n乙「<b>」', '後の文。'];
  const tbl = { at: 1, rows: 2, cols: 2, cells: [[0, 0, 1, 1], [0, 1, 1, 1], [1, 0, 1, 1], [1, 1, 1, 1]] };
  const tHtml = body(tParas, { hl: false, filter: 'all', tables: [tbl] });
  check('表のマスを1つの表にし、前後の段落はそのまま', (tHtml.match(/<table/g) || []).length === 1 && (tHtml.match(/<td/g) || []).length === 4
    && /<p class="examDocH" data-pi="0">【資料】<\/p>/.test(tHtml) && /data-pi="5">後の文。/.test(tHtml), tHtml);
  check('マスの段落にも段落の番号（マーカー用）が付き、文はエスケープする', /<td><p data-pi="4">Ｗ「よく書けていた。」\n乙「&lt;b&gt;」<\/p><\/td>/.test(tHtml), tHtml);
  const spanHtml = body(['見出し', '左', '右上', '右下'], { tables: [{ at: 0, rows: 2, cols: 2, cells: [[0, 0, 1, 2], [1, 0, 1, 1], [1, 1, 1, 1]] }] });
  check('結合したマスは colspan にする', /<td colspan="2"><p data-pi="0">見出し/.test(spanHtml) && /data-pi="3">右下/.test(spanHtml), spanHtml);
  const brokenHtml = body(['あ', 'い'], { tables: [{ at: 0, rows: 1, cols: 2, cells: [[0, 0, 1, 1], [0, 1, 1, 1], [0, 2, 1, 1]] }] });
  check('形の正しくない表は、ふつうの段落として並べる', !/<table/.test(brokenHtml) && /data-pi="1">い/.test(brokenHtml), brokenHtml);
  check('絞り込むときは、当てはまるマスのある表を表ごと出す', /<table/.test(body(tParas, { hl: true, filter: 'good', tables: [tbl] })) && !/<table/.test(body(tParas, { hl: true, filter: 'bad', tables: [tbl] })));
  // 条文リンクは法律名つきだけ（科目を渡さない）。「本件条例第３２条」のような架空の法令に付けないため
  const refs = ex('lawrefFindRefs')('民法第４１５条の請求と、本件条例第３２条の勧告。行訴法第９条第１項', null);
  eq('法律名つきの参照だけをリンクにする', refs.map(r => r.label), ['民法415条', '行訴法9条第1項']);

  // 読んだ印
  const setRead = ex('examDocsSetRead');
  let map = {};
  map = setRead(map, '新司法試験', 7, '民法', 'mondai', true, '2026-01-02');
  map = setRead(map, '新司法試験', 7, '民法', 'jikkan', true, '2026-01-03');
  eq('読んだ印は種類ごとに日付で持つ', map, { '新司法試験|7|民法': { m: '2026-01-02', j: '2026-01-03' } });
  const isRead = ex('examDocsIsRead');
  eq('読んだかどうかを引ける', [isRead(map, '新司法試験', 7, '民法', 'mondai'), isRead(map, '新司法試験', 7, '民法', 'shushi'), isRead(map, '予備試験', 7, '民法', 'mondai')], [true, false, false]);
  const before = JSON.stringify(map);
  const map2 = setRead(map, '新司法試験', 7, '民法', 'mondai', false);
  const map3 = setRead(map2, '新司法試験', 7, '民法', 'jikkan', false);
  eq('印を外すと消え、全部外すと項目ごと消える（元の map は変えない）', [map3, JSON.stringify(map) === before], [{}, true]);
  eq('年度の進み具合（公表されている資料のうち読んだ数）', ex('examDocsYearProgress')(map, '新司法試験', 7, { subjects: { 民法: ['mondai', 'shushi', 'jikkan'], 憲法: ['mondai'] } }), { total: 4, done: 2 });
  ex('saveExamRead')(map);
  eq('読んだ印を保存して読み戻せる', ex('loadExamRead()'), map);
  ex('localStorage.setItem("ronshoExamReadV1", "[壊れた")');
  eq('壊れた値でも空として読む', ex('loadExamRead()'), {});

  // 論証の「出題年」
  const tok = ex('examDocsParseYearToken');
  eq('出題年の区切りから令和の年と試験を読む', [tok('R5|#2fff2e'), tok('R元|#00ccff'), tok('Ｒ７|'), tok('H30|#2fff2e')].map(t => t && [t.year, t.examType]), [[5, '新司法試験'], [1, '予備試験'], [7, null], null]);
  const list = [
    { title: 'A', subject: '民法', year: 'R5|#2fff2e;H30|#2fff2e' },
    { title: 'B', subject: '民法', year: 'R5|#00ccff' },
    { title: 'C', subject: '民法', year: 'R5|' },
    { title: 'D', subject: '刑法', year: 'R5|#2fff2e' },
    { title: 'E', subject: '民法', year: 'R15|#2fff2e' }
  ];
  eq('同じ年度・科目の論証（色の無い年度はどちらの試験にも出す）', ex('examDocsRelatedEntries')(list, '新司法試験', 5, '民法').map(e => e.title), ['A', 'C']);
  eq('予備試験なら水色と色なし', ex('examDocsRelatedEntries')(list, '予備試験', 5, '民法').map(e => e.title), ['B', 'C']);
  const links = ex('examDocsYearLinksHtml')({ subject: '民法', year: 'R5|#2fff2e;H30|#2fff2e;R6|red"><b>' }, '新司法試験');
  check('令和の年度だけ資料へのリンクにする', (links.match(/examYearLink/g) || []).length === 2 && /data-year="5"/.test(links) && !/data-year="30"/.test(links), links);
  check('年度のリンクに不正な色・タグを埋め込まない', !/<b>|red"/.test(links), links);

  // 解答の時間
  const fmt = ex('examDocsFormatRemaining');
  eq('残り時間の表示', [fmt(3909000), fmt(59000), fmt(-180000)], ['1:05:09', '0:00:59', '-0:03:00']);
  const mins = ex('examDocsDefaultMinutes');
  eq('試験時間の目安', [mins('新司法試験', '民法'), mins('新司法試験', '労働法'), mins('予備試験', '刑法'), mins('予備試験', '実務基礎民事')], [120, 180, 70, 90]);
  // 書き終えたら：解答ログに次の回数で1件足し、問題を読んだ印にし、解答中を終える
  ex('localStorage.setItem("ronshoPastExamLogs_v1", JSON.stringify([{ examType: "新司法試験", subject: "民法", year: "令和7年", round: 1, date: "2025-01-01", memo: "" }]))');
  ex('localStorage.setItem("ronshoExamReadV1", "{}")');
  ex('saveExamPractice({ examType: "新司法試験", year: 7, subject: "民法", startedAt: Date.now() - 30 * 60000, minutes: 120 })');
  const msg = ex('examDocsFinishPractice()');
  const logs = ex('loadPastExamLogs()');
  const added = logs.filter(l => l.subject === '民法' && l.year === '令和7年' && l.round === 2);
  check('書き終えたら解答ログに2回目を足す', added.length === 1 && /^\d{4}-\d{2}-\d{2}$/.test(added[0].date), JSON.stringify(logs));
  check('記録した回数と時間を知らせる', /2回目/.test(msg) && /30分/.test(msg), msg);
  eq('書き終えたら問題を読んだ印にする', ex('examDocsIsRead(loadExamRead(), "新司法試験", 7, "民法", "mondai")'), true);
  eq('書き終えたら解答中を終える', ex('loadExamPractice()'), null);
  eq('解答中でなければ何もしない', ex('examDocsFinishPractice()'), '');
  ex('localStorage.setItem("ronshoExamPracticeV1", "{壊れた")');
  eq('壊れた解答中の値は無視する', ex('loadExamPractice()'), null);
  {
    // 解答の一時停止（v34.14）。時刻は固定の数で渡す（今の時刻に左右されない）
    const T = 1000000000000;
    ex('saveExamPractice({ examType: "新司法試験", year: 7, subject: "民法", startedAt: ' + T + ', minutes: 60 })');
    const rem = (now) => ex('examDocsPracticeRemaining(loadExamPractice(), ' + now + ')');
    eq('止めていなければ残り時間は進む', rem(T + 10 * 60000), 50 * 60000);
    eq('一時停止できる', ex('examDocsPausePractice(' + (T + 10 * 60000) + ')'), true);
    eq('止めている間は残り時間が進まない', [rem(T + 10 * 60000), rem(T + 40 * 60000)], [50 * 60000, 50 * 60000]);
    eq('止めているときにもう一度止めても何もしない（止めた時刻を変えない）', [ex('examDocsPausePractice(' + (T + 20 * 60000) + ')'), ex('loadExamPractice()').pausedAt], [false, T + 10 * 60000]);
    const bar = ex('examDocsPracticeBarHtml')({ examType: '新司法試験', year: 7, subject: '民法' }, true);
    check('止めている間は「一時停止中」と「▶ 再開」を出し、書き終えた・中止も残す', /⏸ 一時停止中/.test(bar) && /data-act="practiceResume"/.test(bar) && !/data-act="practicePause"/.test(bar) && /data-act="practiceDone"/.test(bar) && /data-act="practiceQuit"/.test(bar), bar);
    const other = ex('examDocsPracticeBarHtml')({ examType: '新司法試験', year: 6, subject: '民法' }, true);
    check('ほかの資料を開いているときも、止めていると分かる', /一時停止中/.test(other) && /practiceGo/.test(other), other);
    eq('再開できる（止めていた30分は数えない）', [ex('examDocsResumePractice(' + (T + 40 * 60000) + ')'), ex('loadExamPractice()').pausedAt, rem(T + 40 * 60000), rem(T + 45 * 60000)], [true, undefined, 50 * 60000, 45 * 60000]);
    eq('止めていなければ再開は何もしない', ex('examDocsResumePractice(' + (T + 50 * 60000) + ')'), false);
    const run = ex('examDocsPracticeBarHtml')({ examType: '新司法試験', year: 7, subject: '民法' }, true);
    check('動いている間は「⏸ 一時停止」を出す', /data-act="practicePause"/.test(run) && !/data-act="practiceResume"/.test(run) && /✍ 解答中/.test(run), run);
    // 止めたまま書き終えた：止めた時刻までの時間を記録する
    ex('saveExamPractice({ examType: "新司法試験", year: 7, subject: "民法", startedAt: Date.now() - 90 * 60000, pausedAt: Date.now() - 65 * 60000, minutes: 120 })');
    const pmsg = ex('examDocsFinishPractice()');
    check('止めたまま書き終えたら、止めた時刻までの時間を知らせる', /25分/.test(pmsg), pmsg);
    eq('一時停止中でもない・解答中でもないときは何もしない', [ex('examDocsPausePractice()'), ex('examDocsResumePractice()')], [false, false]);
    check('一時停止・再開のボタンを受ける', /act === 'practicePause' \|\| act === 'practiceResume'/.test(read('js/exam-docs.js')));
  }
  // v34.0 でマーカーの色（黄）と「文をタップで引く」（オフ）を表示の好みに足した
  // v34.8 で hlUnit（色分けを直すときに文を押して選ぶ単位。既定は読点（、）まで）を足した
  eq('表示の好みの既定値（解く時間は40分・マーカーは黄・文タップはオフ・色分けの手直しは読点まで）', ex('loadExamDocsView()'), { layout: 'tabs', hl: true, filter: 'all', minutes: 40, mkColor: 'y', mkTap: false, hlUnit: 'clause' });
  // 解く時間：40分・45分・その他（入力する）（v32.2）
  eq('解く時間の選択肢は40分と45分', ex('EXAM_DOCS_MINUTE_PRESETS'), [40, 45]);
  eq('まだ選んでいなければ40分', ex('examDocsPracticeMinutes()'), 40);
  const parseMin = ex('examDocsParseMinutes');
  eq('入力した時間の読み取り（全角の数字も可）', [parseMin('50'), parseMin('５５'), parseMin(' 90分 '), parseMin('600')], [50, 55, 90, 600]);
  eq('時間として使えない入力は null（0・空・文字・601以上）', [parseMin('0'), parseMin(''), parseMin('あ'), parseMin('601'), parseMin(null)], [null, null, null, null, null]);
  ex('examDocsSaveMinutes(55)');
  eq('「その他」で入れた時間を次回も使う', ex('examDocsPracticeMinutes()'), 55);
  ex('localStorage.setItem("ronshoExamDocsViewV1", JSON.stringify({ minutes: 9999 }))');
  eq('範囲外の保存値は40分に戻す', ex('examDocsPracticeMinutes()'), 40);
  ex('localStorage.setItem("ronshoExamDocsViewV1", JSON.stringify({ minutes: 1.5 }))');
  eq('小数の保存値は40分に戻す', ex('examDocsPracticeMinutes()'), 40);
  ex('localStorage.removeItem("ronshoExamDocsViewV1")');
  {
    const css = read('style.css');
    check('1列で読むときは幅をおさえて中央に置く', /\.examDocReadCol \{[^}]*max-width: 700px[^}]*margin: 0 auto/.test(css));
    check('3列で並べるときは幅をおさえない（読む列の中に入れない）', /if \(!side\) html = '<div class="examDocReadCol">'/.test(read('js/exam-docs.js')));
  }
  {
    // 横のスワイプで資料を切り替える（v34.13）
    const sw = ex('examDocsSwipeKind');
    const all = ['mondai', 'shushi', 'jikkan'];
    eq('左へなぞると次の資料（問題→出題趣旨→採点実感）', [sw('mondai', -80, 5, 200, all), sw('shushi', -80, 5, 200, all)], ['shushi', 'jikkan']);
    eq('右へなぞると前の資料', [sw('jikkan', 80, -5, 200, all), sw('shushi', 80, 0, 200, all)], ['shushi', 'mondai']);
    eq('端では止まる（ぐるっと回らない）', [sw('jikkan', -80, 0, 200, all), sw('mondai', 80, 0, 200, all)], [null, null]);
    eq('短い・縦に長い・ゆっくりの動きは切り替えない', [sw('mondai', -40, 0, 200, all), sw('mondai', -80, 60, 200, all), sw('mondai', -80, 0, 1500, all)], [null, null, null]);
    eq('資料の入っていないタブは飛ばす（予備試験の採点実感・未公表の出題趣旨）', [sw('shushi', -80, 0, 200, ['mondai', 'shushi']), sw('mondai', -80, 0, 200, ['mondai', 'jikkan']), sw('jikkan', 80, 0, 200, ['mondai', 'jikkan'])], [null, 'jikkan', 'mondai']);
    eq('タブが無い（3つ並べて読む）ときは切り替えない', sw('mondai', -80, 0, 200, []), null);
    // スワイプで切り替えても、ページの位置はそのまま（v34.21。v34.13 はタブが見えるところまで上へ戻していた）
    ex('globalThis.__scrolls = []; window.scrollX = 0; window.scrollY = 1200; window.scrollTo = (x, y) => { __scrolls.push([x, y]); window.scrollY = y; }; window.scrollBy = (x, y) => { __scrolls.push(["by", x, y]); };');
    ex('globalThis.__panel = { classList: { list: [], add(c) { this.list.push(c); } } }; globalThis.__fakeView = { querySelector: (q) => q === ".examDocPanel" ? __panel : { getBoundingClientRect: () => ({ top: -900, bottom: -860 }) } };');
    ex('examDocsAfterSwipe(__fakeView, "next", 1200)');
    eq('位置が変わっていなければ動かさない（上へ戻さない）', ex('JSON.stringify(__scrolls)'), '[]');
    eq('横から入ってくる動きは付ける', ex('__panel.classList.list.slice()'), ['examDocSwipeNext']);
    ex('window.scrollY = 300; examDocsAfterSwipe(__fakeView, "prev", 1200)');
    eq('描き直しで位置がずれたら、スワイプした時の位置へ戻す', ex('JSON.stringify(__scrolls)'), '[[0,1200]]');
    ex('__scrolls.length = 0; window.scrollY = 300; examDocsAfterSwipe(__fakeView, null, 1200)');
    eq('スワイプでない描き直しでは位置にさわらない', ex('JSON.stringify(__scrolls)'), '[]');
    ex('delete window.scrollTo; delete window.scrollBy; delete window.scrollY; delete window.scrollX;');
    check('スワイプした時に位置を覚えておく', /st\.swipeScrollY = examDocsPageScrollY\(\);\s*renderExamDocs\(\);/.test(read('js/exam-docs.js')));
    const ign = ex('EXAM_DOCS_SWIPE_IGNORE');
    check('ボタン・入力欄・リンク・横に送れる表の上から始めたスワイプは切り替えない', ['button', 'select', 'input', '.lawRef', '.examDocTableWrap'].every(x => ign.split(/,\s*/).includes(x)));
  }
  eq('ファイル名', [ex('examDocsFileName("新司法試験", 7)'), ex('examDocsFileName("予備試験", 1)')], ['shiho-R7.json', 'yobi-R1.json']);
  eq('科目があるか（予備試験の労働法は令和4年から、実務基礎は予備試験だけ）',
    [ex('examDocsSubjectApplies("予備試験", "労働法", 3)'), ex('examDocsSubjectApplies("予備試験", "労働法", 4)'), ex('examDocsSubjectApplies("新司法試験", "実務基礎民事", 7)')], [false, true, false]);
}

async function runAsyncChecks() {
  console.log('\n■ 読み上げ：画面が自動で消えないようにする（Wake Lock）');
  {
    const sp = loadApp(['js/core.js', 'js/speech.js']);
    sp('globalThis.__req = 0; globalThis.__rel = 0; navigator.wakeLock = { request: () => { globalThis.__req++; return Promise.resolve({ release: () => { globalThis.__rel++; return Promise.resolve(); }, addEventListener: () => {} }); } };');
    sp('speechIsPlaying = true;');
    const both = await Promise.all([sp('acquireSpeechWakeLock()'), sp('acquireSpeechWakeLock()')]);
    eq('取れたら true を返す', both, [true, true]);
    eq('取得中に重ねて呼ばれても1回しか取らない', sp('globalThis.__req'), 1);
    eq('取れた後に呼ばれても取り直さない', [await sp('acquireSpeechWakeLock()'), sp('globalThis.__req')], [true, 1]);
    sp('releaseSpeechWakeLock(); speechIsPlaying = false; speechDarkOpen = false;');
    const pending = sp('acquireSpeechWakeLock()');
    eq('取得を待つ間に止められていたら、すぐ手放す', [await pending, sp('globalThis.__rel'), sp('speechWakeLock')], [false, 2, null]);
    sp('navigator.wakeLock = { request: () => Promise.reject(new Error("NotAllowedError")) }; speechIsPlaying = true;');
    eq('取れなかったら false を返す（真っ黒の画面に自動ロックの設定を案内する）', await sp('acquireSpeechWakeLock()'), false);
    sp('delete navigator.wakeLock;');
    eq('Wake Lock に対応していない端末でも false を返す', await sp('acquireSpeechWakeLock()'), false);
  }

  console.log('\n■ 読み上げ：無音の音声が流れ始めてから話し始める（v34.3）');
  {
    const sp = loadApp(['js/core.js', 'js/speech.js']);
    sp(`
      globalThis.__status = '';
      renderSpeechStatus = (t) => { globalThis.__status = t; };
      renderSpeechCurrentCard = () => {};
      globalThis.__speakArgs = [];
      speakCurrentEntry = (part) => { __speakArgs.push(part === undefined ? 'title' : part); speechPreparing = false; };
      globalThis.__timers = [];
      setTimeout = (fn) => { __timers.push(fn); return __timers.length; };
      clearTimeout = () => {};
      SpeechSynthesisUtterance = function (t) { this.text = t; };
      globalThis.__synth = { speaking: false, pending: false, paused: false, spoken: [], speak(u) { this.spoken.push(u); }, cancel() {}, resume() {}, pause() {} };
      speechSynthesis = __synth;
      acquireSpeechWakeLock = () => Promise.resolve(false);
      setupSpeechMediaSession = () => {};
      speechBackgroundEnabled = () => true;
      navigator.audioSession = { type: 'auto' };
      globalThis.__resolvePlay = null;
      speechSilentAudio = { paused: true, play() { this.paused = false; return new Promise(r => { globalThis.__resolvePlay = r; }); }, pause() { this.paused = true; } };
      speechQueue = [{ title: 'T', body: 'B' }, { title: 'T2', body: 'B2' }];
      speechIndex = 0;
    `);
    sp('startSpeech()');
    eq('無音の音声が流れ始めるまでは話し始めない', sp('__speakArgs.length'), 0);
    eq('音の種類は先に「再生」にする', sp('navigator.audioSession.type'), 'playback');
    check('準備中と出す', /準備中/.test(sp('__status')), sp('__status'));
    eq('押した瞬間に無音の発話を1つ入れる（iPadで声が出るように）', sp('__synth.spoken.map(u => [u.text, u.volume])'), [['', 0]]);
    eq('準備中は見張り役が読み直さない', sp('speechLooksStalled(__synth)'), false);
    sp('__resolvePlay()');
    await new Promise(r => setImmediate(r));
    eq('流れ始めてから、少し間を置いて話し始める', [sp('__timers.length'), sp('__speakArgs.length')], [2, 0]);
    sp('__timers[1]()');
    eq('間を置いた後にタイトルから話し始める', sp('__speakArgs'), ['title']);
    // 準備中に「次へ」を押したら、準備が終わっても二重に話さない
    sp('stopSpeech(); __speakArgs.length = 0; __timers.length = 0; startSpeech();');
    sp('speechStep(1)');
    eq('準備中に次へ進んだら、すぐ次の論証を読む', sp('__speakArgs'), ['title']);
    sp('__resolvePlay()');
    await new Promise(r => setImmediate(r));
    sp('__timers.forEach(fn => fn())');
    eq('準備が終わっても二重に話さない', sp('__speakArgs'), ['title']);
    // 準備中に一時停止したら、準備が終わっても話さない
    sp('stopSpeech(); __speakArgs.length = 0; __timers.length = 0; startSpeech(); pauseSpeech();');
    sp('__resolvePlay()');
    await new Promise(r => setImmediate(r));
    sp('__timers.forEach(fn => fn())');
    eq('準備中に一時停止したら話さない', [sp('__speakArgs.length'), sp('speechIsPlaying')], [0, false]);
    // 無音の音声が流れなくても（再生を断られた等）、長く待たずに話し始める
    sp('stopSpeech(); __speakArgs.length = 0; __timers.length = 0; speechSilentAudio.play = function () { return Promise.reject(new Error("NotAllowedError")); }; startSpeech();');
    await new Promise(r => setImmediate(r));
    sp('__timers.slice().forEach(fn => fn())');
    eq('無音の音声を断られても話し始める', sp('__speakArgs'), ['title']);
    // 「画面オフでも続ける」を外していれば、待たずにすぐ話す
    sp('stopSpeech(); __speakArgs.length = 0; speechBackgroundEnabled = () => false; startSpeech();');
    eq('「画面オフでも続ける」を外していれば待たずにすぐ話す', sp('__speakArgs'), ['title']);
    // 読む論証が0件なら「準備中」のまま残さない
    sp('stopSpeech(); __speakArgs.length = 0; speechQueue = []; buildSpeechQueue = () => []; startSpeech();');
    eq('読む論証が0件なら読み上げ中にしない', [sp('__speakArgs.length'), sp('speechIsPlaying'), sp('__status')], [0, false, '']);
  }

  console.log('\n■ バックアップ：端末への保存の結果');
  const bk = loadApp(['js/core.js', 'js/backup.js']);
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  bk('File = function () {}; Blob = function () {}; URL = { createObjectURL: () => { globalThis.__downloads = (globalThis.__downloads || 0) + 1; return "blob:x"; }, revokeObjectURL: () => {} };');
  const save = bk('saveBackupFileLocally');
  const downloads = () => bk('globalThis.__downloads || 0');
  let shared = 0;
  // Windows：共有シートが使えても、普通のダウンロードで保存する
  bk('navigator.userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0"; navigator.maxTouchPoints = 0;');
  bk('navigator').share = () => { shared++; return Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })); };
  bk('navigator').canShare = () => true;
  eq('Windowsでは保存できる', await save('{}', 'a.json'), 'saved');
  eq('Windowsでは共有シートを呼ばない', shared, 0);
  eq('Windowsではダウンロードを始める', downloads(), 1);
  // iPhone：共有シート
  bk('navigator.userAgent = ' + JSON.stringify(IPHONE) + '; navigator.maxTouchPoints = 5;');
  bk('navigator').share = () => { shared++; return Promise.resolve(); };
  eq('iPhoneで共有できたら保存', await save('{}', 'a.json'), 'saved');
  bk('navigator').share = () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' }));
  eq('iPhoneで共有シートを閉じたらキャンセル', await save('{}', 'a.json'), 'cancelled');
  bk('navigator').share = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
  eq('iPhoneで共有が拒否されたら失敗（再試行ボタンを出す）', await save('{}', 'a.json'), 'failed');
  eq('iPhoneでは画面が遷移するダウンロードに切り替えない', downloads(), 1);
}

console.log('\n■ iPad：マスの長押し・過去問ログのはみ出し（v32.1）');
{
  const css = read('style.css'), js = read('js/exam-docs.js');
  // 実機のiPadでは pointercancel が長押しの途中で出て長押しが途切れたため、指は touch イベントで見る
  check('指の長押しは touchstart で測る', /wrap\.addEventListener\('touchstart'/.test(js));
  check('指の長押しは touchcancel では取り消さない（iPadが出すことがある）', !/addEventListener\('touchcancel'/.test(js) && !/'touchcancel'/.test(js));
  check('指の pointer イベントは長押しに使わない（二重に動かさない）', (js.match(/pointerType === 'touch'\) return;/g) || []).length >= 3);
  check('スクロールしたら長押しを取り消す', /addEventListener\('scroll', cancel, true\)/.test(js));
  check('マスは Safari 用の -webkit-user-select: none（文字選択・拡大鏡が出ない）', /\.pastMatrixCell \{[^}]*-webkit-user-select: none/.test(css));
  // 一覧(約550px)とログ(約480px)を左右に並べるのは幅が足りるときだけ。iPadの縦向きではログがはみ出していた
  const m = css.match(/@media \(max-width: (\d+)px\) \{ \.pastCombinedGrid \{ grid-template-columns: 1fr; \} \}/);
  check('過去問ログは1100px以下で縦に積む（iPadの縦向き・小さめの横向き）', !!m && Number(m[1]) >= 1100, m ? m[1] + 'px' : '見つからない');
  check('ログ欄は幅が足りなくても画面の外に出さず、その中で横にスクロールする', /\.pastLogCol \{[^}]*overflow-x: auto/.test(css));
}

console.log('\n■ 過去問の資料：段落の頭の字下げ・マーカー（v34.0）');
{
  const mk = loadApp(['js/core.js', 'js/past-exam.js', 'js/lawref.js', 'js/exam-docs.js', 'js/exam-refs.js', 'js/exam-marks.js']);
  const ind = mk('examDocsParaIndent');
  eq('ふつうの文で始まる段落は1字下げる', [ind('本問は，表現の自由を問うものである。'), ind('「優秀」に該当する答案は，出題趣旨を理解していた。'), ind('Ａは，Ｂに対し，代金の支払を求めた。'), ind('一応の水準の答案は少なかった。'), ind('フェイク・ニュース規制法（案）')], [true, true, true, true, true]);
  eq('番号・記号・括弧・話し手で始まる段落は下げない', [
    ind('（１）　設問１について'), ind('(ｱ)　原告適格'), ind('ア　設問１の全体的な採点実感'), ind('イ　答案の例'), ind('１　出題の趣旨と採点の方針について述べる。'), ind('1.　総論'),
    ind('⑴　違法性の承継について'), ind('②について検討する。'), ind('・　本件事業認定の違法を主張できるか。'), ind('○　総論'), ind('〇　農地法（抜粋）'), ind('※　配点は別紙'),
    ind('一　虚偽表現　虚偽の事実をいう。'), ind('二～六　（略）'), ind('ロ～ホ　（略）'), ind('第１　設問１'), ind('【事例】'), ind('〔設問１〕について'),
    ind('弁護士Ｄ：Ａさんは，違法であると考えている。'), ind('甲：規制①が検討された背景には'), ind('Ｘ：そうです。'), ind('　すでに空白で始まる段落'), ind('')
  ], new Array(23).fill(false));
  check('見出しは下げない', !ind('〔第１問〕（配点：１００）'));
  const ph = mk('examDocsParaHtml');
  check('下げる段落に examDocIndent を付ける', /^<p class="examDocIndent" data-pi="3">/.test(ph('本問は易しい。', false, 3)));
  check('番号で始まる段落には付けない', /^<p data-pi="0">/.test(ph('１　総論について述べる。', false, 0)));
  const css = read('style.css');
  check('字下げは1字（text-indent: 1em）', /\.examDocBody p\.examDocIndent \{ text-indent: 1em; \}/.test(css));

  // マーカーの範囲の計算
  const paras = ['本問は易しい。答案は不十分であった。　', '二つ目の段落です。', '三つ目。'];
  const apply = (list, p, s, e, c) => JSON.parse(JSON.stringify(mk('examMarksApply')(paras, list, p, s, e, c)));
  let L = apply([], 0, 0, 7, 'y');
  eq('引くと、段落・位置・色・文を持つ', L, [{ p: 0, s: 0, e: 7, c: 'y', t: '本問は易しい。' }]);
  eq('前後の空白は含めない', apply([], 0, 7, 19, 'b'), [{ p: 0, s: 7, e: 18, c: 'b', t: '答案は不十分であった。' }]);
  eq('同じ色で重なる・隣り合うものは1つにまとめる', apply(apply(L, 0, 5, 10, 'y'), 0, 10, 12, 'y'), [{ p: 0, s: 0, e: 12, c: 'y', t: '本問は易しい。答案は不十' }]);
  eq('違う色を重ねると、重なったところだけ新しい色にする', apply(L, 0, 2, 4, 'p'), [{ p: 0, s: 0, e: 2, c: 'y', t: '本問' }, { p: 0, s: 2, e: 4, c: 'p', t: 'は易' }, { p: 0, s: 4, e: 7, c: 'y', t: 'しい。' }]);
  eq('消すと、その範囲だけ消える（両側は残る）', apply(L, 0, 2, 4, null), [{ p: 0, s: 0, e: 2, c: 'y', t: '本問' }, { p: 0, s: 4, e: 7, c: 'y', t: 'しい。' }]);
  eq('全部消すと空になる', apply(L, 0, 0, 7, null), []);
  eq('ほかの段落のマーカーには触れない', apply(apply(L, 1, 0, 3, 'b'), 1, 0, 9, null), L);
  check('元の配列は変えない', JSON.stringify(L) === JSON.stringify([{ p: 0, s: 0, e: 7, c: 'y', t: '本問は易しい。' }]));
  // 資料を作り直して文がずれたとき
  const res = mk('examMarksResolve');
  const moved = JSON.parse(JSON.stringify(res(['はじめに。本問は易しい。', 'x'], [{ p: 0, s: 0, e: 7, c: 'y', t: '本問は易しい。' }])));
  eq('位置がずれても、同じ段落で文を探し直す', moved, [{ i: 0, c: 'y', t: '本問は易しい。', p: 0, s: 5, e: 12 }]);
  eq('段落の番号がずれても、ほかの段落から探す', JSON.parse(JSON.stringify(res(['前書き', '本問は易しい。'], [{ p: 0, s: 0, e: 7, c: 'y', t: '本問は易しい。' }])))[0].p, 1);
  eq('見つからない・壊れた値は p: null（描かない）', JSON.parse(JSON.stringify(res(paras, [{ p: 0, s: 0, e: 3, c: 'y', t: '無い文' }, { p: 0, s: 3, e: 1, c: 'y', t: '' }, { p: 0, s: 0, e: 2, c: 'z', t: '本問' }]))).map(r => r.p), [null, null, null]);
  eq('見失ったマーカーは、ほかを引いても消さずに残す', apply([{ p: 0, s: 0, e: 3, c: 'y', t: '無い文' }], 2, 0, 4, 'b'), [{ p: 0, s: 0, e: 3, c: 'y', t: '無い文' }, { p: 2, s: 0, e: 4, c: 'b', t: '三つ目。' }]);
  // 文をタップ
  const at = mk('examMarksSentenceAt');
  eq('タップした字を含む文（。まで）', [at(paras[0], 0), at(paras[0], 6), at(paras[0], 7), at(paras[0], 17)].map(r => r && [r.s, r.e]), [[0, 7], [0, 7], [7, 18], [7, 18]]);
  const tog = (list, p, off, c) => JSON.parse(JSON.stringify(mk('examMarksToggleSentence')(paras, list, p, off, c)));
  const t1 = tog([], 0, 9, 'p');
  eq('文をタップすると、その文全体に引く', t1.list, [{ p: 0, s: 7, e: 18, c: 'p', t: '答案は不十分であった。' }]);
  eq('同じ色の文をもう一度タップすると消す', tog(t1.list, 0, 12, 'p').list, []);
  eq('違う色の文をタップすると、今の色に塗り替える', tog(t1.list, 0, 12, 'b').list, [{ p: 0, s: 7, e: 18, c: 'b', t: '答案は不十分であった。' }]);
  eq('文の一部だけ引いてあれば、文全体に広げる', tog(apply([], 0, 1, 3, 'y'), 0, 0, 'y').list, [{ p: 0, s: 0, e: 7, c: 'y', t: '本問は易しい。' }]);
  // 描く
  const by = mk('examMarksByPara')(res(paras, apply(apply([], 0, 0, 7, 'y'), 0, 10, 12, 'b')));
  const html = ph(paras[0], true, 0, by[0]);
  check('マーカーを mark で描き、番号（data-mi）を付ける', /<mark class="examMark examMark-y" data-mi="0">本問は易しい。<\/mark>/.test(html) && /<mark class="examMark examMark-b" data-mi="1">不十<\/mark>/.test(html), html);
  check('採点実感の色分けの中にマーカーを入れても、文はそのまま', /<span class="examHlBad">答案は<mark[^>]*>不十<\/mark>分であった。<\/span>　<\/p>/.test(html), html);
  const esc = ph('<b>強調</b>です。', false, 0, [{ s: 0, e: 3, c: 'p', i: 0 }]);
  check('マーカーの中の文もエスケープする', /<mark class="examMark examMark-p" data-mi="0">&lt;b&gt;<\/mark>強調&lt;\/b&gt;です。/.test(esc), esc);
  eq('重なった値は描くときに切り詰める', JSON.parse(JSON.stringify(mk('examMarksByPara')([{ i: 0, p: 0, s: 0, e: 5, c: 'y' }, { i: 1, p: 0, s: 3, e: 8, c: 'b' }]))), { 0: [{ s: 0, e: 5, c: 'y', i: 0 }, { s: 5, e: 8, c: 'b', i: 1 }] });
  // 保存と、資料ごとの取り出し
  mk('saveExamMarks')({ '新司法試験|7|民法|shushi': [{ p: 0, s: 0, e: 7, c: 'y', t: '本問は易しい。' }] });
  eq('保存して資料ごとに取り出せる', JSON.parse(JSON.stringify(mk('examMarksForDoc("新司法試験", 7, "民法", "shushi", ' + JSON.stringify(paras) + ')'))), { 0: [{ s: 0, e: 7, c: 'y', i: 0 }] });
  eq('ほかの資料には出ない', mk('examMarksForDoc("新司法試験", 7, "民法", "jikkan", ' + JSON.stringify(paras) + ')'), null);
  mk('localStorage.setItem("ronshoExamMarksV1", "[壊れた")');
  eq('壊れた値でも空として読む', JSON.parse(JSON.stringify(mk('loadExamMarks()'))), {});
  check('本文の文字の位置は、判例の印（百選○・⚖️）を数えない', /querySelectorAll\('\.examCaseBadge'\)/.test(read('js/exam-marks.js')));
  // 同期・バックアップ
  const sync = read('drive-sync.js'), bk = read('js/backup.js'), idx = read('index.html'), sw = read('sw.js');
  check('マーカーは同期の対象（snapshot・applyRemoteData・競合の表示）', /examMarks: read\(EXAM_MARKS_KEY, \{\}\)/.test(sync) && /write\(EXAM_MARKS_KEY,/.test(sync) && /examMarks: '🖍/.test(sync));
  check('マーカーは手動バックアップから戻せる', /data\.examMarks[\s\S]{0,120}ronshoExamMarksV1/.test(bk));
  check('index.html で exam-marks.js を exam-docs.js の後に読み、オフライン用にも入れる', idx.indexOf('js/exam-marks.js') > idx.indexOf('js/exam-docs.js') && sw.includes("'./js/exam-marks.js'"));
  // 一覧
  mk('saveExamMarks')({ '新司法試験|7|民法|shushi': [{ p: 0, s: 0, e: 7, c: 'y', t: '本問は易しい。' }], '新司法試験|7|民法|mondai': [{ p: 1, s: 0, e: 3, c: 'b', t: '二つ目' }] });
  mk('examDocsState.examType = "新司法試験"; examDocsState.year = 7; examDocsState.subject = "民法"; examDocsState.mkListOpen = true;');
  const subj = { mondai: { paras: paras }, shushi: { paras: paras } };
  const listHtml = mk('examMarksListHtml')(mk('examDocsState'), subj, false);
  check('引いたところの一覧に件数と文を出す', /引いたところ（2件）/.test(listHtml) && /二つ目/.test(listHtml) && /本問は易しい。/.test(listHtml) && listHtml.indexOf('二つ目') < listHtml.indexOf('本問は易しい'), listHtml);
  const lockedHtml = mk('examMarksListHtml')(mk('examDocsState'), subj, true);
  check('解いている間は、出題趣旨・採点実感のマーカーの文を一覧に出さない', /二つ目/.test(lockedHtml) && !/本問は易しい/.test(lockedHtml) && /解き終えるまで隠しています/.test(lockedHtml), lockedHtml);

  // 加点のマーカー（v34.24〜）：採点実感だけで引ける4色目（黄緑、保存の色は k）。前の加点事由（紫、g）の代わり（ユーザーの指定）
  // 注意点（w。v34.23 までの名は「自分の注意点」）は出題趣旨・採点実感に入る
  eq('加点は採点実感だけで選べる色', ['mondai', 'shushi', 'jikkan'].map(k => mk('examMarksColorsFor')(k).map(c => c.id).join('')), ['ybp', 'ybpw', 'ybpkw']);
  eq('加点を選んでいても、採点実感のほかでは黄で引く', ['jikkan', 'mondai', 'shushi'].map(k => mk('examMarksColorIn')('k', k)).concat(mk('examMarksColorIn')('b', 'mondai')), ['k', 'y', 'y', 'b']);
  eq('加点で引ける（保存の色は k）', apply([], 0, 0, 7, 'k'), [{ p: 0, s: 0, e: 7, c: 'k', t: '本問は易しい。' }]);
  eq('加点のマーカーも、作り直しで場所がずれたら探し直して描く', JSON.parse(JSON.stringify(res(['はじめに。本問は易しい。'], [{ p: 0, s: 0, e: 7, c: 'k', t: '本問は易しい。' }])))[0], { i: 0, c: 'k', t: '本問は易しい。', p: 0, s: 5, e: 12 });
  eq('文をタップして加点に塗り替える', tog(t1.list, 0, 12, 'k').list, [{ p: 0, s: 7, e: 18, c: 'k', t: '答案は不十分であった。' }]);
  const kHtml = ph(paras[0], false, 0, [{ s: 0, e: 7, c: 'k', i: 0 }]);
  check('加点のマーカーは examMark-k で描く', /<mark class="examMark examMark-k" data-mi="0">本問は易しい。<\/mark>/.test(kHtml), kHtml);
  const tv = (c, kinds) => mk('examMarksToolsHtml')({ mkColor: c, mkTap: true }, kinds);
  check('採点実感のタブでは、マーカーの色に「加点」のボタンを出し、「加点事由」は出さない', /data-c="k"[^>]*>加点<\/button>/.test(tv('y', ['jikkan'])) && !/data-c="g"/.test(tv('y', ['jikkan'])) && !/加点事由/.test(tv('y', ['jikkan'])), tv('y', ['jikkan']));
  check('問題・出題趣旨のタブでは「加点」のボタンを出さない', !/data-c="k"/.test(tv('y', ['mondai'])) && !/data-c="k"/.test(tv('y', ['shushi'])));
  check('問題のタブで加点を選んでいたら、黄を選んでいるように見せる（引くのも黄）', /examMark-y active/.test(tv('k', ['mondai'])) && /その文に黄のマーカー/.test(tv('k', ['mondai'])), tv('k', ['mondai']));
  check('出題趣旨のタブで加点を選んでいたら、黄を選んでいるように見せる', /examMark-y active/.test(tv('k', ['shushi'])) && /その文に黄のマーカー/.test(tv('k', ['shushi'])), tv('k', ['shushi']));
  check('採点実感のタブで加点を選んでいれば、加点で引く', /examMark-k active/.test(tv('k', ['jikkan'])) && /その文に加点のマーカー/.test(tv('k', ['jikkan'])), tv('k', ['jikkan']));
  check('3つ並べるときは「加点（採点実感）」と出し、採点実感だけ・ほかの資料では黄と書く', /加点（採点実感）<\/button>/.test(tv('k', ['mondai', 'shushi', 'jikkan'])) && /加点は採点実感だけで、ほかの資料では黄/.test(tv('k', ['mondai', 'shushi', 'jikkan'])), tv('k', ['mondai', 'shushi', 'jikkan']));
  check('前の加点事由（g）を選んでいたままでも、3つ並べるときは黄に見せる', /examMark-y active/.test(tv('g', ['mondai', 'shushi', 'jikkan'])) && /その文に黄のマーカー/.test(tv('g', ['mondai', 'shushi', 'jikkan'])), tv('g', ['mondai', 'shushi', 'jikkan']));
  mk('localStorage.setItem("ronshoExamDocsViewV1", JSON.stringify({ mkColor: "k" }))');
  eq('表示の好みに加点（k）を覚えられる', mk('loadExamDocsView()').mkColor, 'k');
  mk('localStorage.setItem("ronshoExamDocsViewV1", JSON.stringify({ mkColor: "g" }))');
  eq('前の加点事由（g）を選んでいたら黄に戻す', mk('loadExamDocsView()').mkColor, 'y');
  mk('localStorage.setItem("ronshoExamDocsViewV1", JSON.stringify({ mkColor: "z" }))');
  eq('知らない色は黄に戻す', mk('loadExamDocsView()').mkColor, 'y');
  mk('localStorage.removeItem("ronshoExamDocsViewV1")');
  mk('saveExamMarks')({ '新司法試験|7|民法|jikkan': [{ p: 0, s: 0, e: 7, c: 'k', t: '本問は易しい。' }, { p: 0, s: 7, e: 18, c: 'y', t: '答案は不十分であった。' }] });
  const gSubj = { mondai: { paras: paras }, shushi: { paras: paras }, jikkan: { paras: paras } };
  const kList = mk('examMarksListHtml')(mk('examDocsState'), gSubj, false);
  check('引いたところの一覧で、加点の数と札を出す', /採点実感（2件・うち加点 1件）/.test(kList) && /<span class="examMarkTag examMarkTag-k">加点<\/span><mark class="examMark examMark-k">本問は易しい。/.test(kList), kList);
  const kLocked = mk('examMarksListHtml')(mk('examDocsState'), gSubj, true);
  check('解いている間は、加点の数も出さない', !/加点/.test(kLocked), kLocked);
  // 前の加点事由（g）は、v34.24 でいったんやめた（ユーザーの指定）：描かない・一覧に出さない・引けないが、保存からは消さない
  const gMarks = [{ p: 0, s: 0, e: 7, c: 'g', t: '本問は易しい。' }, { p: 1, s: 0, e: 3, c: 'g', t: '二つ目' }, { p: 0, s: 7, e: 18, c: 'y', t: '答案は不十分であった。' }];
  mk('saveExamMarks')({ '新司法試験|7|民法|jikkan': gMarks, '新司法試験|7|民法|shushi': [{ p: 0, s: 0, e: 7, c: 'g', t: '本問は易しい。' }] });
  const gList = mk('examMarksListHtml')(mk('examDocsState'), gSubj, false);
  check('前の加点事由は、引いたところの一覧に出さない', /採点実感（1件）/.test(gList) && !/出題趣旨（/.test(gList) && !/examMark-g|加点事由/.test(gList), gList);
  eq('前の加点事由は描かない（ほかの色は描く）', JSON.parse(JSON.stringify(mk('examMarksForDoc("新司法試験", 7, "民法", "jikkan", ' + JSON.stringify(paras) + ')'))), { 0: [{ s: 7, e: 18, c: 'y', i: 2 }] });
  eq('前の加点事由しか無い資料は、何も描かない', JSON.parse(JSON.stringify(mk('examMarksForDoc("新司法試験", 7, "民法", "shushi", ' + JSON.stringify(paras) + ')'))), {});
  check('前の加点事由は引けない（色のボタン・帯に出さない）', !['mondai', 'shushi', 'jikkan'].some(k => mk('examMarksColorsFor')(k).some(c => c.id === 'g')));
  const gKeep = apply(gMarks, 0, 7, 18, 'k');
  check('同じ資料にほかの色を引いても、前の加点事由は保存から消えない', gKeep.filter(m => m.c === 'g').length === 2 && gKeep.some(m => m.c === 'k' && m.t === '答案は不十分であった。'), JSON.stringify(gKeep));
  eq('前の加点事由も、壊れた値としては扱わない', mk('examMarksValid')({ p: 0, s: 0, e: 7, c: 'g', t: '本問は易しい。' }), true);
  // v34.24：採点実感の自動の色分け（良い例・注意点）と、その帯（色分け・絞り込み・✏️ 色分けを直す）をやめた（ユーザーの指定）
  mk('saveExamMarks')({});
  const jk = mk('EXAM_DOCS_KINDS').find(k => k.id === 'jikkan');
  const pnl = mk('examDocsPanelHtml')({ examType: '新司法試験', year: 7, subject: '民法', hlEdit: true }, { subjects: { '民法': { jikkan: { paras: paras } } } }, jk, { hl: true, filter: 'bad', mkTap: false, mkColor: 'y' }, {}, false);
  check('採点実感に色分けの帯を出さない', !/examHlBar|toggleHl|hlFilter|data-act="hlEdit"|色分けを直す/.test(pnl), pnl);
  check('採点実感の文に、自動の色分け（良い例・注意点）を付けない（前の好みが「色分けあり・注意点だけ」でも全文を出す）', !/examHlBad|examHlGood/.test(pnl) && /本問は易しい。/.test(pnl) && /答案は不十分であった。/.test(pnl), pnl);

  // 注意点のマーカー（v34.22〜。v34.23 までの名は「自分の注意点」）：出題趣旨・採点実感で引ける5色目。全年度の一覧にまとめる
  eq('自分の注意点は出題趣旨・採点実感で引け、問題では黄で引く', ['mondai', 'shushi', 'jikkan'].map(k => mk('examMarksColorIn')('w', k)), ['y', 'w', 'w']);
  eq('自分の注意点で引ける（保存の色は w）', apply([], 0, 7, 18, 'w'), [{ p: 0, s: 7, e: 18, c: 'w', t: '答案は不十分であった。' }]);
  eq('文をタップして自分の注意点に塗り替える', tog(t1.list, 0, 12, 'w').list, [{ p: 0, s: 7, e: 18, c: 'w', t: '答案は不十分であった。' }]);
  const wHtml = ph(paras[0], true, 0, [{ s: 7, e: 18, c: 'w', i: 0 }]);
  check('自分の注意点のマーカーは examMark-w で描き、採点実感の色分け（注意点）の中にも入る', /<span class="examHlBad"><mark class="examMark examMark-w" data-mi="0">答案は不十分であった。<\/mark><\/span>/.test(wHtml), wHtml);
  check('出題趣旨・採点実感のタブでは「注意点」のボタンを出す', /data-c="w"[^>]*>注意点<\/button>/.test(tv('y', ['shushi'])) && /data-c="w"[^>]*>注意点<\/button>/.test(tv('y', ['jikkan'])) && !/自分の注意点/.test(tv('y', ['jikkan'])));
  check('問題のタブでは「自分の注意点」のボタンを出さず、選んでいたら黄に見せる', !/data-c="w"/.test(tv('w', ['mondai'])) && /examMark-y active/.test(tv('w', ['mondai'])), tv('w', ['mondai']));
  check('3つ並べるときは「注意点（出題趣旨・採点実感）」と出す', />注意点（出題趣旨・採点実感）<\/button>/.test(tv('w', ['mondai', 'shushi', 'jikkan'])) && /。注意点は出題趣旨・採点実感だけで、ほかの資料では黄/.test(tv('w', ['mondai', 'shushi', 'jikkan'])), tv('w', ['mondai', 'shushi', 'jikkan']));
  mk('localStorage.setItem("ronshoExamDocsViewV1", JSON.stringify({ mkColor: "w" }))');
  eq('表示の好みに自分の注意点（w）を覚えられる', mk('loadExamDocsView()').mkColor, 'w');
  mk('localStorage.removeItem("ronshoExamDocsViewV1")');
  const css2 = read('style.css');
  // v34.24：色分けの赤い地が無くなったので、注意点の下線はやめた（地の色だけ）
  check('注意点はオレンジの地だけで描く（下線は付けない）', /\.examMark-w \{ background: var\(--exam-mark-w\); \}/.test(css2) && (css2.match(/--exam-mark-w:/g) || []).length === 3);
  check('加点は黄緑（前の色分けの良い例の色）で描き、明るい・暗い画面の両方に色がある', /\.examMark-k \{ background: var\(--exam-mark-k\); \}/.test(css2) && /\.examMarkTag-k \{ background: var\(--exam-mark-k\); \}/.test(css2) && /--exam-mark-k: #c9f0d9;/.test(css2) && (css2.match(/--exam-mark-k:/g) || []).length === 3);
  mk('saveExamMarks')({ '新司法試験|7|民法|jikkan': [{ p: 0, s: 0, e: 7, c: 'k', t: '本問は易しい。' }, { p: 0, s: 7, e: 18, c: 'w', t: '答案は不十分であった。' }] });
  const wList = mk('examMarksListHtml')(mk('examDocsState'), gSubj, false);
  check('引いたところの一覧で、注意点の数と札を出し、全年度の一覧へのボタンを置く', /採点実感（2件・うち加点 1件・注意点 1件）/.test(wList) && /<span class="examMarkTag examMarkTag-w">注意点<\/span><mark class="examMark examMark-w">答案は不十分/.test(wList) && /data-act="mkWarnAll"[^>]*>⚠️ 全年度の注意点を見る/.test(wList), wList);
  check('解いている間は、注意点の数も出さない', !/注意点 1件/.test(mk('examMarksListHtml')(mk('examDocsState'), gSubj, true)));

  // 全年度の一覧：科目の順→司法・予備→新しい年度→出題趣旨・採点実感→場所の順。ほかの色・壊れた値は入れない
  const allMarks = {
    '新司法試験|5|民法|jikkan': [{ p: 1, s: 0, e: 3, c: 'w', t: '民法R5実感' }],
    '新司法試験|7|民法|shushi': [{ p: 2, s: 0, e: 3, c: 'w', t: '民法R7趣旨後' }, { p: 0, s: 0, e: 3, c: 'w', t: '民法R7趣旨前' }, { p: 0, s: 5, e: 8, c: 'y', t: '黄色' }],
    '新司法試験|7|民法|jikkan': [{ p: 0, s: 0, e: 3, c: 'w', t: '民法R7実感' }],
    '予備試験|8|民法|shushi': [{ p: 0, s: 0, e: 3, c: 'w', t: '予備民法' }],
    '新司法試験|6|憲法|shushi': [{ p: 0, s: 0, e: 3, c: 'w', t: '憲法R6' }, { p: 0, s: 3, e: 1, c: 'w', t: '壊れた' }],
    '壊れた鍵': [{ p: 0, s: 0, e: 3, c: 'w', t: 'x' }]
  };
  const col = JSON.parse(JSON.stringify(mk('examMarksCollect')(allMarks, 'w')));
  eq('全年度の自分の注意点を、科目→試験→新しい年度→資料→場所の順に集める', col.map(x => x.t), ['憲法R6', '民法R7趣旨前', '民法R7趣旨後', '民法R7実感', '民法R5実感', '予備民法']);
  eq('集めたものは、保存の鍵と並びの番号を持つ', [col[2].key, col[2].i, col[2].year, col[2].kind], ['新司法試験|7|民法|shushi', 0, 7, 'shushi']);
  mk('saveExamMarks')(allMarks);
  mk('examDocsState.mkWarnOpen = false;');
  check('年度の一覧の画面の、全年度の注意点（閉じているときは件数だけ）', /⚠️ 注意点（全年度・6件）/.test(mk('examMarksWarnListHtml')(mk('examDocsState'), null)) && !/民法R5実感/.test(mk('examMarksWarnListHtml')(mk('examDocsState'), null)));
  mk('examDocsState.mkWarnOpen = true;');
  const wAll = mk('examMarksWarnListHtml')(mk('examDocsState'), null);
  check('開くと、科目ごとに件数・年度・資料・文を出し、押すとその場所へ（mkWarnGo）', /憲法（1件）/.test(wAll) && /民法（5件）/.test(wAll) && /司法 令和7年 🎯出題趣旨/.test(wAll) && /予備 令和8年/.test(wAll) && /data-act="mkWarnGo" data-key="新司法試験\|7\|民法\|jikkan" data-mi="0"/.test(wAll) && wAll.indexOf('憲法R6') < wAll.indexOf('民法R7趣旨前'), wAll);
  const wLock = mk('examMarksWarnListHtml')(mk('examDocsState'), { examType: '新司法試験', year: 7, subject: '民法' });
  check('解いている年度・科目の自分の注意点は、文を隠す（ほかの年度は出す）', !/民法R7趣旨前/.test(wLock) && !/民法R7実感/.test(wLock) && /民法R5実感/.test(wLock) && /解き終えるまで隠しています/.test(wLock), wLock);
  mk('saveExamMarks')({});
  check('自分の注意点がまだ無いときは、引き方を書く', /まだありません/.test(mk('examMarksWarnListHtml')(mk('examDocsState'), null)));
  // 一覧から開いたとき：資料を作り直して段落がずれていても、文を探してその場所に目印を付ける
  mk('saveExamMarks')({ '新司法試験|7|民法|shushi': [{ p: 0, s: 0, e: 3, c: 'y', t: '黄色' }, { p: 0, s: 0, e: 7, c: 'w', t: '本問は易しい。' }] });
  mk('examDocsState.examType = "新司法試験"; examDocsState.year = 7; examDocsState.subject = "民法"; examDocsState.kind = "shushi"; examDocsState.docParas = { shushi: ["前書き", "はじめに。本問は易しい。"] }; examDocsState.focusMarkFind = 1; examDocsState.focusPara = null;');
  mk('examMarksFindFocus(examDocsState)');
  eq('全年度の一覧から開くと、そのマーカーの段落・番号に目印を付ける', [mk('examDocsState.focusPara'), mk('examDocsState.focusMark'), mk('examDocsState.focusMarkFind')], [1, 1, null]);
  const ed = read('js/exam-docs.js');
  check('資料を開くとき、段落を覚えた後で一覧から選んだマーカーの場所を探す', ed.indexOf('examMarksFindFocus(st)') > ed.indexOf('st.docParas = {}') && ed.indexOf('examMarksFindFocus(st)') < ed.indexOf('let focus = null'));
  check('年度の一覧の画面に、全年度の自分の注意点を出す', /examMarksWarnListHtml\(st, loadExamPractice\(\)\)/.test(ed));
  mk('saveExamMarks')({});
}

console.log('\n■ 採点実感の色分けの手直しと学習（v34.7）');
{
  const hl = loadApp(['js/core.js', 'js/past-exam.js', 'js/lawref.js', 'js/exam-docs.js', 'js/exam-refs.js', 'js/exam-marks.js', 'js/exam-hl.js']);
  const J = v => JSON.parse(JSON.stringify(v));
  eq('数字は0・英字はＡ・空白は除いてそろえる', hl('examHlNorm')('設問１で Ａ社は　２つ'), '設問0でＡ社は0つ');
  eq('二項分布：2回のうち2回（割合0.1）', Math.round(Math.exp(hl('examHlLogBinomTail')(2, 2, 0.1)) * 1e6) / 1e6, 0.01);
  // 手直しの保存
  const set = hl('examHlSetFix');
  const m0 = { d: {}, ign: {} };
  const m1 = J(set(m0, '新司法試験|7|民法', '　結論だけの答案であった。', 'bad', 100));
  // v34.8 で、候補から確定した言い回し（ok）を足したので、保存の形に ok: {} が入る
  eq('文そのもの（前後の空白を除く）と色・時刻で覚える', m1, { d: { '新司法試験|7|民法': { '結論だけの答案であった。': { c: 'bad', at: 100 } } }, ign: {}, ok: {} });
  eq('元の値は変えない', J(m0), { d: {}, ign: {} });
  eq('自動に戻すと消え、空になった資料も消える', J(set(m1, '新司法試験|7|民法', '結論だけの答案であった。', null)), { d: {}, ign: {}, ok: {} });
  eq('v34.7 の保存（ok が無い）も読める', J(set({ d: {}, ign: { 'あいう': 1 } }, 'x', '文。', 'good', 2)), { d: { x: { '文。': { c: 'good', at: 2 } } }, ign: { 'あいう': 1 }, ok: {} });
  eq('知らない色は自動に戻すのと同じ', J(set(m1, '新司法試験|7|民法', '結論だけの答案であった。', 'red')).d, {});
  hl('localStorage.setItem("ronshoExamHlFixV1", "[壊れた")');
  eq('壊れた値でも空として読む', J(hl('loadExamHlFix()')), { d: {}, ign: {}, ok: {} });
  // 文の色の決め方：手で直した文 ＞ 学んだ言い回し ＞ 自動
  const kind = hl('examDocsSentenceKind');
  const fixes = { '検討が不十分な答案が多かった。': { c: 'none', at: 1 }, '結論だけの答案であった。': { c: 'bad', at: 1 }, 'よく書けていた答案もあった。': { c: 'bad', at: 1 } };
  const model = { good: [{ g: '丁寧な論述', k: 2, r: 0.0001 }], bad: [], none: [] };
  const ctx = { fixes: fixes, model: model, edit: false };
  eq('手で直した色を使う（自動の注意点を色なしに）', J(kind('検討が不十分な答案が多かった。', ctx)), { c: '', src: 'fix', fix: 'none' });
  eq('手で直した色を使う（自動の良い例を注意点に）', kind('よく書けていた答案もあった。', ctx).c, 'bad');
  eq('学んだ言い回しで決める', J(kind('丁寧な論述をした答案があった。', ctx)), { c: 'good', src: 'learn', learn: 'good' });
  eq('どちらにも無ければ自動', J(kind('検討が不十分であった。', ctx)), { c: 'bad', src: 'auto' });
  eq('ctx が無ければ今までどおり自動だけ', J(kind('検討が不十分な答案が多かった。')), { c: 'bad', src: 'auto' });
  // 描く
  const body = hl('examDocsBodyHtml');
  const paras = ['〔設問１〕', '検討が不十分な答案が多かった。結論だけの答案であった。', 'よく書けていた答案もあった。丁寧な論述をした答案があった。', '以上である。'];
  const h1 = body(paras, { hl: true, filter: 'all', hlCtx: ctx });
  check('自動の注意点を色なしに直した文は、色を付けない', !/examHlBad[^>]*>検討が不十分/.test(h1) && /検討が不十分な答案が多かった。/.test(h1), h1);
  check('手で直した文には examHlFix（実線の下線）', /<span class="examHlBad examHlFix">結論だけの答案であった。<\/span>/.test(h1), h1);
  check('学んだ言い回しで決めた文には examHlLearn（破線の下線）', /<span class="examHlGood examHlLearn">丁寧な論述をした答案があった。<\/span>/.test(h1), h1);
  check('手直しの最中でなければ、色の無い文に印を付けない', !/data-si/.test(h1) && /data-pi="3">以上である。<\/p>/.test(h1), h1);
  const h2 = body(paras, { hl: true, filter: 'all', hlCtx: Object.assign({}, ctx, { edit: true }) });
  check('手直しの最中は、色の無い文も含めて文ごとに押せる印（data-si）を付ける', /<span class="examHlS" data-si="0">以上である。<\/span>/.test(h2) && /<span class="examHlS" data-si="0">検討が不十分/.test(h2) && /<span class="examHlGood examHlLearn examHlS" data-si="1">丁寧な/.test(h2), h2);
  // v34.12：色なしに直した文は、手直しの最中も下線（examHlFix）を付けない（仕様の変更。v34.11 までは最中だけ付けていた）
  check('色なしに直した文は、手直しの最中も下線を付けない', !/examHlFix[^>]*>検討が不十分/.test(h2) && !/examHlFix[^>]*>検討が不十分/.test(h1), h2);
  check('「良い例だけ」は直した色で絞り込む', !/検討が不十分/.test(body(paras, { hl: true, filter: 'good', hlCtx: ctx })) && /よく書けていた/.test(body(paras, { hl: true, filter: 'bad', hlCtx: ctx })));
  eq('数も直した色で数える', J(hl('examDocsCountMarks')(paras, ctx)), { good: 1, bad: 2 });
  eq('数（直しが無いときは今までどおり）', J(hl('examDocsCountMarks')(paras)), { good: 1, bad: 1 });
  const tbl = { at: 1, rows: 1, cols: 1, cells: [[0, 0, 1, 1]] };
  check('表のマスの文にも直した色を使う', /<td><p data-pi="1">[^]*<span class="examHlBad examHlFix">結論だけの答案であった。<\/span>/.test(body(paras, { hl: true, filter: 'all', hlCtx: ctx, tables: [tbl] })));

  // 学習：本物の採点実感と言い回しの表で確かめる
  const stats = JSON.parse(read('data/exam/hl-stats.json'));
  const files = fs.readdirSync(path.join(ROOT, 'data', 'exam')).filter(f => /^shiho-R\d+\.json$/.test(f)).sort();
  const docs = [];
  files.forEach(f => {
    const d = JSON.parse(read('data/exam/' + f));
    Object.keys(d.subjects).forEach(s => {
      const j = d.subjects[s].jikkan;
      if (!j) return;
      const sents = [];
      j.paras.forEach(p => { if (!hl('examDocsIsHeading')(p)) hl('examDocsSplitSentences')(p).forEach(t => sents.push(t)); });
      docs.push({ key: '新司法試験|' + f.match(/R(\d+)/)[1] + '|' + s, sents: sents });
    });
  });
  const allSents = docs.flatMap(d => d.sents);
  // 「〜にとどまった」（自動の色分けには無い言い回し）を、3つの科目・年度で1文ずつ注意点に直す
  const picks = [];
  docs.forEach(d => { if (picks.length >= 3) return; const t = d.sents.find(s => /にとどまった/.test(s)); if (t) picks.push({ doc: d.key, t: t }); });
  check('「にとどまった」の文が3つの科目・年度にある', picks.length === 3);
  let fm = { d: {}, ign: {} };
  const learn = hl('examHlLearn'), predict = hl('examHlPredict');
  fm = set(fm, picks[0].doc, picks[0].t, 'bad', 1);
  eq('1文直しただけでは学ばない', J(learn(fm, stats)).bad, []);
  picks.slice(1).forEach(p => { fm = set(fm, p.doc, p.t, 'bad', 1); });
  const lm = learn(fm, stats);
  check('3文直すと「にとどまった」を注意点の言い回しとして学ぶ', lm.bad.some(x => x.g.indexOf('とどまった') >= 0), JSON.stringify(J(lm.bad)));
  const picked = new Set(picks.map(p => p.t.trim()));
  const others = allSents.filter(s => !picked.has(s.trim()));
  const hit = others.filter(s => /にとどまった/.test(s));
  const hitBad = hit.filter(s => predict(lm, s) === 'bad').length;
  check('直していない「にとどまった」の文の多くが注意点になる', hitBad >= hit.length * 0.3, hitBad + '/' + hit.length);
  const stray = others.filter(s => !/にとどま/.test(s) && predict(lm, s) === 'bad' && hl('examDocsClassifySentence')(s) !== 'bad').length;
  check('関係のない文はほとんど変わらない（全体の0.5%以下）', stray <= allSents.length * 0.005, stray + '/' + allSents.length);
  eq('注意点に直しただけでは、良い例の言い回しは学ばない', J(lm.good), []);
  // 同じ言い回しを別の色にも直していれば、その言い回しは使わない
  const conflict = set(fm, docs[0].key, 'この点の検討にとどまった答案は高く評価できた。', 'good', 1);
  check('ほかの色に直した文にもある言い回しは使わない', !learn(conflict, stats).bad.some(x => x.g === 'にとどまった'));
  // 外した言い回し
  const g0 = lm.bad[0].g;
  check('✕で外した言い回しは学習に使わない', !learn(hl('examHlSetIgnore')(fm, g0, true, 5), stats).bad.some(x => x.g === g0));
  eq('外した言い回しを全部戻す', J(hl('examHlSetIgnore')(hl('examHlSetIgnore')(fm, g0, true, 5), null).ign), {});
  // 同じ文を2か所で直しても1つと数える
  let dup = { d: {}, ign: {} };
  dup = set(dup, '新司法試験|1|民法', picks[0].t, 'bad', 1);
  dup = set(dup, '新司法試験|2|民法', picks[0].t, 'bad', 1);
  eq('同じ文を2か所で直しても、1文として数える（それだけでは学ばない）', J(learn(dup, stats)).bad, []);
  eq('言い回しの表が無ければ学ばない', learn(fm, null), null);

  // 候補と確定（v34.8）：種類のちがう文を2文ずつ直しても自動では学ばないので、共通する言い回しを候補に出し、✓ で確定したものを使う
  let mix = { d: {}, ign: {}, ok: {} };
  const mixPicked = new Set();
  [['にとどまった', 'bad'], ['少なかった。', 'bad'], ['検討が不十分', 'bad'], ['説得的に論じ', 'good']].forEach(([ph, c]) => {
    let n = 0;
    docs.forEach(d => { if (n >= 2) return; const t = d.sents.find(s => s.indexOf(ph) >= 0 && !mixPicked.has(s.trim())); if (t) { mixPicked.add(t.trim()); mix = set(mix, d.key, t, c, 1); n++; } });
  });
  const mm = learn(mix, stats);
  check('共通する言い回しを候補に出す（にとどまった）', mm.cand.bad.some(x => x.g === 'にとどまった'), JSON.stringify(J(mm.cand)));
  check('候補は色ごとに12まで・どれも2文以上に共通', ['good', 'bad', 'none'].every(c => mm.cand[c].length <= 12 && mm.cand[c].every(x => x.k >= 2)));
  check('候補は、自動で使っている言い回しと重ならない', ['good', 'bad', 'none'].every(c => mm.cand[c].every(x => !mm[c].some(y => y.g.indexOf(x.g) >= 0 || x.g.indexOf(y.g) >= 0))));
  const ok1 = hl('examHlSetOk')(mix, 'にとどまった', 'bad', 9);
  eq('✓ で確定すると ok に色と時刻を残す', J(ok1.ok), { 'にとどまった': { c: 'bad', at: 9 } });
  const om = learn(ok1, stats);
  check('確定した言い回しは使う一覧に入り、候補から消える', om.bad.some(x => x.g === 'にとどまった' && x.ok) && !om.cand.bad.some(x => x.g === 'にとどまった'));
  const hitOk = others.filter(s => !mixPicked.has(s.trim()) && hl('examHlNorm')(s).indexOf('にとどまった') >= 0);
  const hitOkBad = hitOk.filter(s => predict(om, s) === 'bad').length;
  check('確定した言い回しは、それだけで文の色を決める（ほぼすべて注意点に）', hitOkBad >= hitOk.length * 0.9, hitOkBad + '/' + hitOk.length);
  const strayOk = others.filter(s => !mixPicked.has(s.trim()) && hl('examHlNorm')(s).indexOf('にとどまった') < 0 && predict(om, s) && predict(om, s) !== (hl('examDocsClassifySentence')(s) || 'none')).length;
  check('確定しても、その言い回しの無い文はほとんど変わらない（全体の0.5%以下）', strayOk <= allSents.length * 0.005, strayOk + '/' + allSents.length);
  const ign1 = hl('examHlSetIgnore')(ok1, 'にとどまった', true, 10);
  check('✕ を押すと確定も取り消し、使わない', !ign1.ok['にとどまった'] && !learn(ign1, stats).bad.some(x => x.g === 'にとどまった') && !learn(ign1, stats).cand.bad.some(x => x.g === 'にとどまった'));
  check('外した言い回しを ✓ で確定し直すと、外した印は消える', !hl('examHlSetOk')(ign1, 'にとどまった', 'bad', 11).ign['にとどまった']);
  eq('確定をやめる', J(hl('examHlSetOk')(ok1, 'にとどまった', null).ok), {});
  if (hl('typeof examHlSetPart') === 'function') eq('文の一部を直しても、確定した言い回しは残る', J(hl('examHlSetPart')(ok1, 'x', '結論は妥当であるが、理由付けが不十分な答案が多かった。', 10, 22, 'bad', 5).ok), { 'にとどまった': { c: 'bad', at: 9 } });
  check('読点をまたぐ切れ端（「て，そ」「など，」）は、使う言い回しにも候補にも入れない', ['good', 'bad', 'none'].every(c => mm[c].concat(mm.cand[c]).every(x => !/[，、,]/.test(x.g))));
  // 言い回しの表は最新か
  const rebuiltHl = require(path.join(ROOT, 'tools', 'exam-fetch', 'build-refs.js')).buildHlStats();
  eq('data/exam/hl-stats.json は最新（資料を作り直したら node tools/exam-fetch/build-refs.js）', JSON.stringify(stats) === JSON.stringify(rebuiltHl), true);
  check('言い回しの表に、その年の論点の言葉（15科目・年度未満）を入れない', !Object.prototype.hasOwnProperty.call(stats.g, '違法性の承継'));

  // 画面の部品
  hl('localStorage.removeItem("ronshoExamHlFixV1")');
  hl('examDocsState.examType = "新司法試験"; examDocsState.year = 7; examDocsState.subject = "民法"; examDocsState.hlEdit = false;');
  const tools = hl('examHlToolsHtml');
  check('「色分けを直す」のボタン', /data-act="hlEdit"[^>]*>✏️ 色分けを直す/.test(tools(hl('examDocsState'))) && !/examHlEditPanel/.test(tools(hl('examDocsState'))));
  hl('examDocsState.hlEdit = true; examDocsState.hlLearnOpen = true; examHlStatsData = ' + JSON.stringify({ n: stats.n, g: stats.g }) + ';');
  hl('saveExamHlFix')(fm);
  const toolsOn = tools(hl('examDocsState'));
  hl('saveExamHlFix')(mix);
  const toolsMix = tools(hl('examDocsState'));
  check('候補の数を見出しに出し、候補に ✓（色つき）と ✕ を出す', /候補 \d+/.test(toolsMix) && /data-act="hlOk" data-g="にとどまった" data-c="bad"/.test(toolsMix) && /examHlPhraseCand/.test(toolsMix), toolsMix);
  check('「✓」の操作を exam-docs.js から exam-hl.js に渡す', /hl\(Edit\|LearnList\|Ignore\|Unignore\|Ok\)/.test(read('js/exam-docs.js')));
  hl('saveExamHlFix')(fm);
  check('直している最中は説明・直した数・学んだ言い回し（✕つき）を出す', /examHlEditPanel/.test(toolsOn) && /この資料 0件・全部で 3件/.test(toolsOn) && /data-act="hlIgnore" data-g="[^"]*とどまった/.test(toolsOn), toolsOn);
  const ctxNow = J(hl('examHlContext("新司法試験", 7, "民法", true)'));
  check('今の手直しと学んだ結果で ctx を作る', ctxNow.edit === true && ctxNow.model && ctxNow.model.bad.length > 0);
  // 同期・バックアップ・読み込み
  const sync = read('drive-sync.js'), bk = read('js/backup.js'), idx = read('index.html'), sw = read('sw.js');
  check('手直しは同期の対象（snapshot・applyRemoteData・競合の表示）', /examHlFix: read\(EXAM_HL_FIX_KEY, \{\}\)/.test(sync) && /write\(EXAM_HL_FIX_KEY,/.test(sync) && /examHlFix: '🎨/.test(sync));
  check('手直しは手動バックアップから戻せる', /data\.examHlFix[\s\S]{0,120}ronshoExamHlFixV1/.test(bk));
  check('index.html で exam-hl.js を exam-docs.js・exam-marks.js の後に読み、オフライン用にも入れる', idx.indexOf('js/exam-hl.js') > idx.indexOf('js/exam-marks.js') && sw.includes("'./js/exam-hl.js'") && sw.includes("'./data/exam/hl-stats.json'"));
  check('色分けを直している最中の文の押下は、マーカーより先に見る', (() => { const ed = read('js/exam-docs.js'); return ed.indexOf('examHlHandleBodyClick(e)') > 0 && ed.indexOf('examHlHandleBodyClick(e)') < ed.indexOf('examMarksHandleBodyClick(e)'); })());
}

console.log('\n■ 採点実感の色分け：文の一部・なぞった範囲・読点までの区切りで直す（v34.8）');
{
  const hl = loadApp(['js/core.js', 'js/past-exam.js', 'js/lawref.js', 'js/exam-docs.js', 'js/exam-refs.js', 'js/exam-marks.js', 'js/exam-hl.js']);
  const J = v => JSON.parse(JSON.stringify(v));
  const part = hl('examHlSetPart'), set = hl('examHlSetFix');
  const DK = '新司法試験|7|民法';
  const S = '結論は妥当であるが、理由付けが不十分な答案が多かった。';
  // 保存の形
  const m1 = J(part({ d: {}, ign: {} }, DK, '　' + S, 10, 22, 'bad', 100));
  // v34.9 で、候補から確定した言い回し（ok）を足したので、保存の形に ok: {} が入る
  eq('文の一部だけ直すと、文（前後の空白を除く）の中の位置で覚える', m1, { d: { [DK]: { [S]: { at: 100, parts: [{ s: 10, e: 22, c: 'bad' }] } } }, ign: {}, ok: {} });
  const SP = '結論は妥当である。　なお、理由付けが不十分な答案が多かった。';
  eq('選んだところの前後の空白は含めない', J(part({ d: {}, ign: {} }, DK, SP, 9, 13, 'bad', 1)).d[DK][SP].parts, [{ s: 10, e: 13, c: 'bad' }]);
  eq('文のほぼ全体（終わりの「。」は無くてもよい）なら、文全体を直す', J(part({ d: {}, ign: {} }, DK, S, 0, S.length - 1, 'good', 5)).d[DK][S], { c: 'good', at: 5 });
  const m2 = J(part(m1, DK, S, 0, 10, 'good', 200));
  eq('別のところを直すと足していく（並べて覚える）', m2.d[DK][S].parts, [{ s: 0, e: 10, c: 'good' }, { s: 10, e: 22, c: 'bad' }]);
  eq('重なったところは新しい色で上書きする', J(part(m2, DK, S, 5, 15, 'none', 300)).d[DK][S].parts, [{ s: 0, e: 5, c: 'good' }, { s: 5, e: 15, c: 'none' }, { s: 15, e: 22, c: 'bad' }]);
  eq('同じ色で重なる・隣り合うところは1つにまとめる', J(part(m1, DK, S, 20, 26, 'bad', 300)).d[DK][S].parts, [{ s: 10, e: 26, c: 'bad' }]);
  eq('自動に戻すと、そこの直しを消す（何も残らなければ文ごと消える）', J(part(m1, DK, S, 0, 30, null, 400)).d, {});
  // 文全体を直した文の一部を自動に戻す → そこだけ 'auto'
  const mw = set({ d: {}, ign: {} }, DK, S, 'bad', 10);
  const mwa = J(part(mw, DK, S, 0, 10, null, 20));
  eq('文全体を直した文の一部を自動に戻すと、そこだけ auto', mwa.d[DK][S], { at: 20, c: 'bad', parts: [{ s: 0, e: 10, c: 'auto' }] });
  eq('文全体と同じ色の一部の直しは覚えない', J(part(mw, DK, S, 0, 10, 'bad', 30)).d[DK][S], { at: 30, c: 'bad' });
  eq('文全体を直すと、一部の直しは消える', J(set(m2, DK, S, 'none', 50)).d[DK][S], { c: 'none', at: 50 });
  eq('元の値は変えない', J(m1).d[DK][S].parts.length, 1);

  // 描く：切れ目ごとに印を付ける
  const ctxOf = (map, edit) => ({ fixes: map.d[DK] || {}, model: null, edit: !!edit });
  const body = hl('examDocsBodyHtml');
  const paras = ['〔設問１〕', S + 'よく書けていた答案もあった。'];
  const h1 = body(paras, { hl: true, filter: 'all', hlCtx: ctxOf(m2) });
  check('一部だけ直したところに色と実線の下線を付け、残りは自動の色', h1.includes('<span class="examHlGood examHlFix">結論は妥当であるが、</span>') && h1.includes('<span class="examHlBad examHlFix">理由付けが不十分な答案が</span>') && h1.includes('<span class="examHlBad">多かった。</span>'), h1);
  const h2 = body(paras, { hl: true, filter: 'all', hlCtx: ctxOf(m2, true) });
  check('直している最中は、切れ目ごとに同じ文の番号（data-si）を付ける', (h2.match(/data-si="0"/g) || []).length === 3 && /data-si="1"/.test(h2), h2);
  const hw = body(paras, { hl: true, filter: 'all', hlCtx: Object.assign(ctxOf(mwa), { fixes: mwa.d[DK] }) });
  check('文全体を直した文の auto のところは、学習・自動の色に戻す', hw.includes('<span class="examHlBad">結論は妥当であるが、</span>') && hw.includes('examHlBad examHlFix">理由付け'), hw);
  check('一部の直しが無い文は今までどおり1つの印', h1.includes('<span class="examHlGood">よく書けていた答案もあった。</span>'), h1);
  // 数・絞り込み：一部だけ良い例の文は、良い例にも注意点にも数える
  eq('一部だけ色を変えた文は、その色にも数える', J(hl('examDocsCountMarks')(paras, ctxOf(m2))), { good: 2, bad: 1 });
  check('「良い例だけ」に、一部だけ良い例の段落も出す', /結論は妥当/.test(body(paras, { hl: true, filter: 'good', hlCtx: ctxOf(m2) })));
  const mn = J(part({ d: {}, ign: {} }, DK, S, 10, 22, 'none', 1));
  const hn = body([S], { hl: true, filter: 'all', hlCtx: ctxOf(mn) }), hne = body([S], { hl: true, filter: 'all', hlCtx: ctxOf(mn, true) });
  check('一部を色なしに直したところには、下線を付けない（手直しの最中も。v34.12）', !hn.includes('examHlFix') && !hne.includes('examHlFix') && /<span class="examHlS" data-si="0">[^<]+<\/span>/.test(hne) && hne.includes('examHlBad examHlS'), hn + '\n' + hne);
  eq('自動の注意点の一部を色なしにしても、残りが注意点なら注意点に数える', J(hl('examDocsCountMarks')([S], ctxOf(mn))), { good: 0, bad: 1 });

  // 読点（、）までの区切り・押したところ
  const clause = hl('examHlClauseRange');
  eq('読点までの区切り（前の区切り）', J(clause(S, 3)), { s: 0, e: 10 });
  eq('読点までの区切り（後ろの区切り）', J(clause(S, 12)), { s: 10, e: S.length });
  eq('読点の無い文は文全体', J(clause('よく書けていた。', 2)), { s: 0, e: 8 });
  const tap = hl('examHlTapRange');
  const P = '　' + S + 'よく書けていた。';
  eq('段落の中の押した位置から、読点までの区切りを選ぶ', J(tap(P, 14, 'clause')), { s: 11, e: 1 + S.length, sentence: { s: 1, e: 1 + S.length }, clause: true });
  eq('「文全体」なら文全体（頭の空白は除く）', J(tap(P, 3, 'sent')), { s: 1, e: 1 + S.length, sentence: { s: 1, e: 1 + S.length }, clause: true });
  eq('読点の無い文では区切りの切り替えを出さない', J(tap(P, P.length - 2, 'clause')).clause, false);
  // なぞった範囲（いくつかの文・段落にまたがる）を文ごとに分ける
  const pieces = hl('examHlPiecesFromRanges');
  const ps2 = ['〔設問１〕', P, '以上である。'];
  eq('なぞった範囲を文ごとに分ける（見出しは除く）', J(pieces(ps2, [{ p: 0, s: 2, e: 6 }, { p: 1, s: 11, e: P.length }, { p: 2, s: 0, e: 2 }])),
    [{ p: 1, sentence: S, s: 10, e: S.length }, { p: 1, sentence: 'よく書けていた。', s: 0, e: 8 }, { p: 2, sentence: '以上である。', s: 0, e: 2 }]);
  const applied = J(hl('examHlApplyPieces')({ d: {}, ign: {} }, DK, pieces(ps2, [{ p: 1, s: 11, e: P.length }]), 'bad', 7));
  eq('なぞった範囲に色を付けると、文の一部・文全体をそれぞれ直す', applied.d[DK], { [S]: { at: 7, parts: [{ s: 10, e: S.length, c: 'bad' }] }, 'よく書けていた。': { c: 'bad', at: 7 } });
  // 学習・数
  const ex = J(hl('examHlFixExamples')(m2));
  eq('一部だけ直したところも、その部分の文を学習に使う', ex.map(x => [x.t, x.c]), [['結論は妥当であるが、', 'good'], ['理由付けが不十分な答案が', 'bad']]);
  eq('直した文の数は、一部だけ直した文も1文と数える', hl('examHlFixCount')(applied), 2);
  check('文全体の c が無い記録でも、文全体の色は学習・自動のまま', J(hl('examDocsSentenceKind')(S, ctxOf(m1))).src === 'auto');
  // 画面のつながり（ソースの確認）
  const mkJs = read('js/exam-marks.js');
  check('色分けを直している最中のなぞった範囲は、マーカーの帯より先に色分けの帯で受ける', mkJs.indexOf('examHlTakeSelection(r)') > 0 && mkJs.indexOf('examHlTakeSelection(r)') < mkJs.indexOf("examMarksShowBar('sel')"));
  hl('localStorage.setItem("ronshoExamDocsViewV1", JSON.stringify({ hlUnit: "sent" }))');
  eq('押して選ぶ単位を覚える（文全体）', hl('loadExamDocsView()').hlUnit, 'sent');
  hl('localStorage.setItem("ronshoExamDocsViewV1", JSON.stringify({ hlUnit: "x" }))');
  eq('知らない単位は読点まで', hl('loadExamDocsView()').hlUnit, 'clause');
}

console.log('\n■ 過去問ログ：短い書き方・予・復習の欄・削除の出し方（v34.8）');
{
  const pe = loadApp(['js/core.js', 'js/past-exam.js']);
  eq('種別は「新」「予」', [pe('pastExamTypeShort')('新司法試験'), pe('pastExamTypeShort')('予備試験'), pe('pastExamTypeShort')(undefined)], ['新', '予', '予']);
  eq('科目は「民訴法」「刑訴法」「民実」「刑実」、ほかはそのまま', ['民事訴訟法', '刑事訴訟法', '実務基礎民事', '実務基礎刑事', '民法', '行政法', 'その他の科目'].map(x => pe('pastExamSubjectShort')(x)), ['民訴法', '刑訴法', '民実', '刑実', '民法', '行政法', 'その他の科目']);
  eq('年度は「R8」「H30」「R1」、読めなければそのまま', ['令和8年', '平成30年', '令和元年', 'R5', '２０２５年'].map(x => pe('pastExamYearShort')(x)), ['R8', 'H30', 'R1', 'R5', '２０２５年']);
  eq('回数は①②…（21回目からは数字）', [1, 2, 10, 20, 21, undefined].map(x => pe('pastExamRoundShort')(x)), ['①', '②', '⑩', '⑳', '21回', '①']);
  eq('メモから予・復習を読む', ['予習', ' 復習 ', '予習・復習', '予習／復習', '予復習', '予習と復習', '予習した', '復習2回目', ''].map(x => pe('pastExamPrepFromMemo')(x)), ['予習', '復習', '予復習', '予復習', '予復習', '予復習', '', '', '']);
  // 今あるログ：メモが予習・復習だけのものを移す
  pe('localStorage.clear()');
  const old = [
    { key: '新司法試験|民法|令和8年|1|2026-12-01', examType: '新司法試験', subject: '民法', year: '令和8年', round: 1, date: '2026-12-01', memo: '予習・復習', at: 500 },
    { key: '新司法試験|刑法|令和8年|1|2026-12-02', examType: '新司法試験', subject: '刑法', year: '令和8年', round: 1, date: '2026-12-02', memo: '予習' },
    { key: '新司法試験|商法|令和8年|1|2026-12-03', examType: '新司法試験', subject: '商法', year: '令和8年', round: 1, date: '2026-12-03', memo: '予習が足りない', at: 7 }
  ];
  pe('localStorage.setItem("ronshoPastExamLogs_v1", ' + JSON.stringify(JSON.stringify(old)) + ')');
  const moved = JSON.parse(JSON.stringify(pe('loadPastExamLogs()')));
  eq('メモが予習・復習だけなら予・復習の欄へ移し、メモを空にする', moved.map(l => [l.prep, l.memo]), [['予復習', ''], ['予習', ''], [undefined, '予習が足りない']]);
  eq('移したログの時刻は1ミリ秒だけ進める（同期で移した方を採る・消したログを生き返らせない）', moved.map(l => l.at), [501, 1, 7]);
  eq('移したことを保存する（2回目は変えない）', JSON.parse(pe('localStorage.getItem("ronshoPastExamLogs_v1")')).map(l => l.at), [501, 1, 7]);
  pe('loadPastExamLogs()');
  eq('2回読んでも時刻は進まない', JSON.parse(pe('localStorage.getItem("ronshoPastExamLogs_v1")')).map(l => l.at), [501, 1, 7]);
  // 予・復習を選ぶ
  const k = moved[2].key;
  eq('予・復習を選べる', [pe('setPastExamLogPrep')(k, '復習', 900), pe('loadPastExamLogs()')[2].prep, pe('loadPastExamLogs()')[2].at], [true, '復習', 900]);
  // v34.11：表はプルダウン。同じ値を選び直しても外さない（外すのは「—」＝''）
  eq('同じものを選び直しても変えない', [pe('setPastExamLogPrep')(k, '復習', 901), pe('loadPastExamLogs()')[2].prep, pe('loadPastExamLogs()')[2].at], [false, '復習', 900]);
  eq('ほかの値に替えられる', [pe('setPastExamLogPrep')(k, '予復習', 902), pe('loadPastExamLogs()')[2].prep], [true, '予復習']);
  eq('「—」（空）を選ぶと外す', [pe('setPastExamLogPrep')(k, '', 903), pe('loadPastExamLogs()')[2].prep, pe('loadPastExamLogs()')[2].at], [true, undefined, 903]);
  eq('外したものをもう一度外しても変えない', pe('setPastExamLogPrep')(k, '', 904), false);
  eq('知らない値・無いログでは何もしない', [pe('setPastExamLogPrep')('無い', '予習', 1), pe('setPastExamLogPrep')(k, 'x', 1)], [false, false]);
  // 記録フォーム・マスのクリック
  pe('upsertPastExamLogEntry("予備試験", "刑事訴訟法", "令和7年", 2, "2026-12-05", "予習")');
  const added = pe('loadPastExamLogs()').find(l => l.subject === '刑事訴訟法');
  eq('記録するときに予・復習も入れられる', added.prep, '予習');
  pe('upsertPastExamLogEntry("予備試験", "刑事訴訟法", "令和7年", 2, "2026-12-05")');
  eq('同じログを付け直しても（マスを押したなど）予・復習は残す', pe('loadPastExamLogs()').find(l => l.subject === '刑事訴訟法').prep, '予習');
  // 表の1行
  const row = pe('pastLogRowHtml')(Object.assign({}, added, { memo: 'メモ' }));
  check('表には短く書き、元の書き方は title に出す', /title="予備試験">予</.test(row) && /title="刑事訴訟法">刑訴法</.test(row) && /title="令和7年">R7</.test(row) && /title="2回目">②</.test(row), row);
  // v34.11：ボタンをやめてプルダウンにした（ユーザーの指定）
  check('予・復習はプルダウン（—・予習・復習・予復習）で、選んだものを selected にする', /<select class="pastPrepSelect chosen" data-key="[^"]+"[^>]*><option value="">—<\/option><option value="予習" selected>予習<\/option><option value="復習">復習<\/option><option value="予復習">予復習<\/option><\/select>/.test(row) && !/pastPrepBtn/.test(row), row);
  const rowNone = pe('pastLogRowHtml')(Object.assign({}, added, { prep: undefined }));
  check('未選択なら「—」を selected にし、chosen を付けない', /<select class="pastPrepSelect" [^>]*><option value="" selected>—/.test(rowNone), rowNone);
  check('削除ボタンは削除の列（pastDelCol）に入れる', /<td class="pastDelCol"><button[^>]*class="pastDelBtn">削除/.test(row), row);
  const css = read('style.css'), idx = read('index.html'), pastJs = read('js/past-exam.js'), studyJs = read('js/study-table.js');
  check('削除の列はふだん隠し、「🗑 削除」を押している間だけ出す', /\.past-log-table \.pastDelCol \{ display: none; \}/.test(css) && /\.past-log-table\.pastLogDeleting \.pastDelCol \{ display: table-cell; \}/.test(css) && /id="pastDelToggleBtn"/.test(idx) && /classList\.toggle\('pastLogDeleting', pastLogDeleting\)/.test(pastJs));
  // v34.23：「メモ」の列を「感想」に改めた（ユーザーの指定。中身は同じ memo）ので、見出しの名前を合わせた
  check('表の見出しに予・復習の列', /<th>予・復習<\/th><th>感想<\/th><th class="pastDelCol">削除<\/th>/.test(idx));
  check('記録フォームに予・復習の選択', /id="pastPrepSelect"[\s\S]{0,200}予復習/.test(idx));
  check('表のプルダウンを替えたら（change）保存する', /addEventListener\('change'[\s\S]{0,200}\.pastPrepSelect[\s\S]{0,200}setPastExamLogPrep\(prepSel\.dataset\.key, prepSel\.value\)/.test(pastJs));
  {
    // 復習の下書き（v34.14）
    pe('localStorage.clear()');
    const L = (subject, year, round, date, prep, extra) => Object.assign({ key: '新司法試験|' + subject + '|' + year + '|' + round + '|' + date, examType: '新司法試験', subject, year, round, date, memo: '', at: 1 }, prep ? { prep } : {}, extra || {});
    const logs = [
      L('民法', '令和8年', 1, '2026-12-01', '予習'),
      L('刑法', '令和8年', 1, '2026-12-02', '予習'),
      L('刑法', 'R8', 1, '2026-12-05', '復習'),
      L('商法', '令和8年', 1, '2026-12-03', '予習', { noReview: true }),
      L('憲法', '令和8年', 1, '2026-12-04', '予復習'),
      L('行政法', '令和8年', 2, '2026-12-06', '予習'),
      L('行政法', '令和8年', 1, '2026-11-06', '復習')
    ];
    pe('localStorage.setItem("ronshoPastExamLogs_v1", ' + JSON.stringify(JSON.stringify(logs)) + ')');
    const drafts = () => pe('pastExamReviewDrafts(loadPastExamLogs())').map(l => l.subject + l.round);
    eq('予習だけのログに下書き（復習済み・予復習・✕で消したもの・別の回の復習は数えない）', drafts(), ['行政法2', '民法1']);
    const row = pe('pastDraftRowHtml')(pe('loadPastExamLogs()')[0]);
    check('下書きの行は解答日の入力欄・「復習」・✕を持ち、削除の列は空', /<input type="date" class="pastDraftDate" data-key="新司法試験\|民法\|令和8年\|1\|2026-12-01"/.test(row) && /pastDraftPrep">復習</.test(row) && /class="pastDraftDismiss"/.test(row) && /<td class="pastDelCol"><\/td>$/.test(row), row);
    eq('日付でない値では記録しない', [pe('recordPastExamReviewDraft')(logs[0].key, ''), pe('recordPastExamReviewDraft')(logs[0].key, '12/8'), pe('loadPastExamLogs()').length], [false, false, 7]);
    eq('解答日を入れると、同じ種別・科目・年度・回数の復習のログになる', pe('recordPastExamReviewDraft')(logs[0].key, '2026-12-08'), true);
    const rev = pe('loadPastExamLogs()').find(l => l.subject === '民法' && l.date === '2026-12-08');
    eq('足した復習のログ', rev && [rev.examType, rev.year, rev.round, rev.prep], ['新司法試験', '令和8年', 1, '復習']);
    eq('復習を記録したら下書きは消える', drafts(), ['行政法2']);
    eq('予習と同じ日を入れたら、予習のログを予復習にする（ログは増やさない）', [pe('recordPastExamReviewDraft')(logs[5].key, '2026-12-06'), pe('loadPastExamLogs()').length, pe('loadPastExamLogs()')[5].prep, drafts()], [true, 8, '予復習', []]);
    eq('下書きが無いログでは記録しない', pe('recordPastExamReviewDraft')(logs[3].key, '2026-12-09'), false);
    // ✕ で消す
    pe('setPastExamLogPrep')(logs[5].key, '予習', 50);
    eq('予・復習を「予習」に戻すと下書きがまた出る', drafts(), ['行政法2']);
    eq('✕ で消せる', [pe('dismissPastExamReviewDraft')(logs[5].key, 60), drafts(), pe('loadPastExamLogs()')[5].noReview, pe('loadPastExamLogs()')[5].at], [true, [], true, 60]);
    eq('消したものをもう一度消しても何もしない', pe('dismissPastExamReviewDraft')(logs[5].key, 70), false);
    pe('setPastExamLogPrep')(logs[5].key, '', 80);
    pe('setPastExamLogPrep')(logs[5].key, '予習', 90);
    eq('予・復習を選び直したら、消した印を外して下書きを出す', [pe('loadPastExamLogs()')[5].noReview, drafts()], [undefined, ['行政法2']]);
    // v34.18：iPad は日付の欄を押しただけで今日の日付が入り、そのまま記録されていた（ユーザーの報告）。
    // 日付を選んだだけでは記録せず、「記録」を押して記録する（v34.14 の「入れたら記録」から仕様を変えた）
    check('下書きの行に「記録」のボタン（はじめは押せない）', /<button type="button" class="pastDraftSave" data-key="新司法試験\|民法\|令和8年\|1\|2026-12-01"[^>]*disabled>記録<\/button>/.test(row), row);
    const changeHandler = (pastJs.match(/table\.addEventListener\('change'[\s\S]*?\n  \}\);/) || [''])[0];
    check('解答日を選んだだけ（change）では記録しない（「記録」を押せるようにするだけ）', /\.pastDraftDate[\s\S]{0,300}btn\.disabled = /.test(changeHandler) && !/recordPastExamReviewDraft/.test(changeHandler), changeHandler);
    check('「記録」（click）で選んだ解答日を記録し、✕（click）で消す', /\.pastDraftSave[\s\S]{0,300}querySelector\('\.pastDraftDate'\)[\s\S]{0,200}recordPastExamReviewDraft\(saveBtn\.dataset\.key, input\.value\)/.test(pastJs) && /\.pastDraftDismiss[\s\S]{0,200}dismissPastExamReviewDraft\(dismissBtn\.dataset\.key\)/.test(pastJs));
    check('下書きは件数の制限に数えず、いちばん上に出す', /pastExamReviewDrafts\(logs\)\.forEach[\s\S]{0,300}visibleLogs\.forEach/.test(pastJs));
  }
  {
    // 解答日を直す（v34.18）
    pe('localStorage.clear()');
    const K = d => '新司法試験|民法|令和8年|1|' + d;
    const L = (date, extra) => Object.assign({ key: K(date), examType: '新司法試験', subject: '民法', year: '令和8年', round: 1, date, memo: '', at: 1 }, extra || {});
    pe('localStorage.setItem("ronshoPastExamLogs_v1", ' + JSON.stringify(JSON.stringify([L('2026-12-10', { memo: 'メモ', prep: '復習' }), L('2026-12-01', { prep: '予習' })])) + ')');
    pe('localStorage.setItem("ronshoPastExamDeletedV1", ' + JSON.stringify(JSON.stringify({ [K('2026-12-08')]: 500 })) + ')');
    const row = pe('pastLogRowHtml')(pe('loadPastExamLogs()')[0]);
    check('表の解答日に、今の日付を入れた日付の欄を重ねる', /<td class="pastLogShort pastLogDateCell"><span class="pastLogDateText">令和8年12月10日<\/span><input type="date" class="pastLogDateInput" data-key="新司法試験\|民法\|令和8年\|1\|2026-12-10" value="2026-12-10"/.test(row), row);
    eq('日付でない値・同じ日・無いログでは直さない', [pe('changePastExamLogDate')(K('2026-12-10'), ''), pe('changePastExamLogDate')(K('2026-12-10'), '2026-12-10'), pe('changePastExamLogDate')(K('2026-01-01'), '2026-12-09')], [false, false, false]);
    eq('同じ問題・同じ解答日のログがもうあれば直さない', [pe('changePastExamLogDate')(K('2026-12-10'), '2026-12-01'), pe('loadPastExamLogs()').map(l => l.date)], ['dup', ['2026-12-10', '2026-12-01']]);
    eq('解答日を直す', pe('changePastExamLogDate')(K('2026-12-10'), '2026-12-08', 100), true);
    const after = pe('loadPastExamLogs()');
    eq('直したログは key・解答日が変わり、メモ・予・復習はそのまま（件数も同じ）', [after.length, after[0].key, after[0].date, after[0].memo, after[0].prep], [2, K('2026-12-08'), '2026-12-08', 'メモ', '復習']);
    const del = JSON.parse(pe('localStorage.getItem("ronshoPastExamDeletedV1")'));
    eq('前の日付のログには消した印を付ける（同期でほかの端末から戻らないように）', del[K('2026-12-10')], 100);
    eq('直した日付を前に消していても、直したログの時刻はそれより新しい', after[0].at, 501);
    eq('直した後も復習のログとして数える（同じ問題の予習に下書きを出さない）', pe('pastExamReviewDrafts(loadPastExamLogs())').length, 0);
    const pastJs = read('js/past-exam.js');
    check('解答日は選び終えて欄を離れたとき（focusout）に直す', /addEventListener\('focusout'[\s\S]{0,200}\.pastLogDateInput[\s\S]{0,100}commitPastLogDate/.test(pastJs) && /function commitPastLogDate[\s\S]{0,200}changePastExamLogDate\(input\.dataset\.key, input\.value\)/.test(pastJs));
    check('日付の欄は透明にして和暦の字に重ね、iPad で拡大しない大きさ（16px）', /\.pastLogDateInput \{[^}]*position: absolute[^}]*opacity: 0[^}]*font-size: 16px/.test(read('style.css')));
  }
  check('学習カレンダーにも予・復習を出す', /it\.prep \? ' ｜ ' \+ escapeHtml\(it\.prep\)/.test(studyJs));
}

console.log('\n■ 過去問ログ：感想（前の「メモ」）と学習カレンダー（v34.23）');
{
  const pe = loadApp(['js/core.js', 'js/study-table.js', 'js/past-exam.js']);
  pe('localStorage.clear()');
  const K = d => '予備試験|民法|令和8年|1|' + d;
  const L = (date, extra) => Object.assign({ key: K(date), examType: '予備試験', subject: '民法', year: '令和8年', round: 1, date, memo: '', at: 1 }, extra || {});
  pe('localStorage.setItem("ronshoPastExamLogs_v1", ' + JSON.stringify(JSON.stringify([L('2026-12-10', { memo: '前からのメモ', prep: '復習' }), L('2026-12-11')])) + ')');
  eq('書きそろえ：改行を揃え、行末の空白・3行以上の空行・前後の空白を取る', pe('pastExamNormalizeMemo')('  一行目　 \r\n\r\n\r\n\r\n二行目  \r三行目\n '), '一行目\n\n二行目\n三行目');
  eq('長すぎる感想は 4000字で切る', pe('pastExamNormalizeMemo')('あ'.repeat(4100)).length, 4000);
  eq('表には行をつないで1行で出す', pe('pastExamMemoPreview')('論点を落とした\n\n時間が足りない'), '論点を落とした ／ 時間が足りない');
  eq('感想を書く（時刻 at を進める：同期で新しい方を採る）', [pe('setPastExamLogMemo')(K('2026-12-11'), '要件の当てはめが薄い\n次は事実を拾う', 700), pe('loadPastExamLogs()')[1].memo, pe('loadPastExamLogs()')[1].at], [true, '要件の当てはめが薄い\n次は事実を拾う', 700]);
  eq('同じ感想（空白だけ違う）なら変えない', [pe('setPastExamLogMemo')(K('2026-12-11'), ' 要件の当てはめが薄い \n次は事実を拾う\n', 800), pe('loadPastExamLogs()')[1].at], [false, 700]);
  eq('無いログでは何もしない', pe('setPastExamLogMemo')(K('2026-01-01'), 'x', 1), false);
  eq('今までのメモはそのまま感想として残る（予・復習も）', [pe('loadPastExamLogs()')[0].memo, pe('loadPastExamLogs()')[0].prep], ['前からのメモ', '復習']);
  eq('消す（空にする）こともできる', [pe('setPastExamLogMemo')(K('2026-12-10'), '  ', 900), pe('loadPastExamLogs()')[0].memo], [true, '']);
  eq('見出し：どの問題・いつ・予・復習', pe('pastExamLogLabel')(L('2026-12-10', { prep: '復習' })), '予 民法 R8 ①（令和8年12月10日・復習）');
  const row = pe('pastLogRowHtml')(pe('loadPastExamLogs()')[1]);
  check('表の感想は押すと書く画面を開くボタン（1行目を出し、全文は title）', /<td class="pastMemoCell"><button type="button" class="pastMemoBtn" data-key="予備試験\|民法\|令和8年\|1\|2026-12-11" title="要件の当てはめが薄い\n次は事実を拾う">要件の当てはめが薄い ／ 次は事実を拾う<\/button><\/td>/.test(row) && !/contenteditable/.test(row), row);
  const rowEmpty = pe('pastLogRowHtml')(pe('loadPastExamLogs()')[0]);
  check('感想が無ければ ✏️ を薄く出す', /class="pastMemoBtn empty"[^>]*>✏️<\/button>/.test(rowEmpty), rowEmpty);
  check('感想の HTML は書き出さない（文字として出す）', /&lt;b&gt;/.test(pe('pastLogRowHtml')(L('2026-12-12', { memo: '<b>x</b>' }))));
  // 学習カレンダー
  const day = pe('buildDayDetailHtml')('2026-12-11');
  check('カレンダーの日の詳細：過去問の行に感想を出し、「感想を直す」で書ける', /class="editExamMemoBtn" data-key="予備試験\|民法\|令和8年\|1\|2026-12-11">💬 感想を直す<\/button>/.test(day) && /<div class="calExamMemo">要件の当てはめが薄い\n次は事実を拾う<\/div>/.test(day), day);
  const day2 = pe('buildDayDetailHtml')('2026-12-10');
  check('感想が無ければ「感想を書く」だけ（感想の枠は出さない）', /💬 感想を書く<\/button>/.test(day2) && !/calExamMemo/.test(day2), day2);
  const pastJs = read('js/past-exam.js'), studyJs = read('js/study-table.js'), css = read('style.css');
  check('カレンダーのマス：過去問の感想がある日は 💬', /summary\.examItems\.some\(it => it\.memo\) \? ' <span class="calMemoMark"/.test(studyJs));
  check('カレンダーの「感想を書く・直す」は表と同じ画面を開き、保存したら表・カレンダーを描き直す', /\.editExamMemoBtn[\s\S]{0,200}openPastExamMemoEditor\(editExamMemoBtn\.dataset\.key, pastExamRenderAfterMemo\)/.test(studyJs) && /function pastExamRenderAfterMemo\(\) \{\s*renderPastLogs\(\);\s*if \(typeof renderCalendar === 'function'\) renderCalendar\(\);/.test(pastJs));
  check('表の感想（click）で書く画面を開く', /\.pastMemoBtn[\s\S]{0,100}openPastExamMemoEditor\(memoBtn\.dataset\.key, pastExamRenderAfterMemo\)/.test(pastJs));
  check('書く画面：保存で setPastExamLogMemo・書きかけで閉じるときは確かめる・外側を押しても閉じない', /pastMemoSave[\s\S]{0,120}setPastExamLogMemo\(key/.test(pastJs) && /!== original && !confirm\(/.test(pastJs) && !/pastMemoOverlay[^']*'\)\.addEventListener/.test(pastJs));
  check('感想の入力欄は iPad で拡大しない大きさ（16px）', /\.pastMemoTextarea \{[^}]*font-size: 16px/.test(css));
  check('カレンダーの感想は改行をそのまま出す', /\.calExamMemo \{[^}]*white-space: pre-wrap/.test(css));
}

console.log('\n■ 出題趣旨の条文・判例：読み取り・索引・照合（v33.0）');
{
  const rf = loadApp(['js/core.js', 'js/past-exam.js', 'js/precedent.js', 'js/lawref.js', 'js/exam-docs.js', 'js/exam-refs.js']);
  const find = t => rf('examRefsFindCases')(t).map(c => [c.text, c.key, c.rep]);
  eq('略称（最大判）と判例集', find('薬事法事件判決（最大判昭和５０年４月３０日民集２９巻４号５７２頁）が参考になる'),
    [['最大判昭和５０年４月３０日民集２９巻４号５７２頁', '最|1975-04-30', '民集29-4-572']]);
  eq('「最高裁判所…第二小法廷決定・民集」の書き方', find('判例（最高裁判所平成１１年１１月１２日第二小法廷決定・民集５３巻８号１７８７頁ほか）'),
    [['最高裁判所平成１１年１１月１２日第二小法廷決定・民集５３巻８号１７８７頁', '最|1999-11-12', '民集53-8-1787']]);
  eq('判決日が先の書き方（「昭和４４年１２月１８日最高裁判決」）', find('前掲昭和４４年１２月１８日最高裁判決参照'), [['昭和４４年１２月１８日最高裁判決', '最|1969-12-18', '']]);
  eq('大審院・民録（輯）', find('大判明治３７年６月２２日民録１０輯８６１頁'), [['大判明治３７年６月２２日民録１０輯８６１頁', '大|1904-06-22', '民録10-861']]);
  eq('「前掲」は裁判所名に入れない・高裁', find('前掲東京高決平成１７年３月２３日を踏まえ'), [['東京高決平成１７年３月２３日', '高|2005-03-23', '']]);
  eq('支部の地裁・判例時報の言い換え', find('千葉地佐倉支決昭和５６年９月１日判例時報１０２１号１３４頁').map(x => [x[1], x[2]]), [['地|1981-09-01', '判時1021-134']]);
  eq('半角・「・」区切り・元年', find('最判平元・3・7').map(x => x[1]), ['最|1989-03-07']);
  eq('判例でない日付（令和２年４月１日に施行）は拾わない', find('令和２年４月１日に施行された民法（債権関係）'), []);
  const compat = rf('examRefsRepCompatible');
  eq('判例集の食い違いだけを別の判例とみなす', [compat('民集29-4-572', ''), compat('民集29-4-572', '民集29-4-572'), compat('民集31-2-234', '民集31-2-280'), compat('民集23-11-2150', '刑集23-11-1490')], [true, true, false, true]);
  const arts = rf('examRefsFindArticles')('民法第４２４条の５と、同法第１７８条。会社法第８３１条第１項、旧民法第１条、法第３条、本件条例第３２条')
    .map(a => a.lid + a.num + (a.branch ? '-' + a.branch : ''));
  eq('条文：法律名つき・「同法」は直前の法律、旧法・法律名なし・条例は数えない', arts, ['minpou424-5', 'minpou178', 'kaishahou831']);
  const arts2 = rf('examRefsFindArticles')('老人福祉法第１１条の措置。同法第１２条の２で、行政手続法の適用除外が定められ…同法第１１条第１項。刑法第１０４条、同法第１９０条')
    .map(a => a.lid + a.num);
  eq('条文：ほかの法律・迷う「同法」は数えない（リンクと同じ読み方）', arts2, ['keiho104', 'keiho190']);
  const arts3 = rf('examRefsFindArticles')('民法第１９２条，第１９３条。旧民法第１条、第２条').map(a => a.lid + a.num);
  eq('条文：続けて並んだ条番号も数え、旧法の分は数えない', arts3, ['minpou192', 'minpou193']);
  // 索引づくり：出題趣旨だけを数え、同じ段落の重なりは1回
  const idx = rf('examRefsBuildIndex')([{ code: 'shiho', year: 5, data: { subjects: { 民法: {
    shushi: { paras: ['民法第７０９条と民法第７０９条。最判昭和４４年９月１２日判例時報５７２号２５頁', '同じ判例（最判昭和４４年９月１２日）'] },
    jikkan: { paras: ['民法第１条（最判平成元年１月１日）'] } } } } }]);
  eq('索引：条文は段落ごとに1回・採点実感は数えない', idx.articles, { 'minpou|709': [['shiho', 5, '民法', 0]] });
  eq('索引：判例の指摘に判例集を添える', idx.cases['最|1969-09-12'].m, [['shiho', 5, '民法', 0, '判時572-25'], ['shiho', 5, '民法', 1, '']]);
  check('索引：採点実感だけの判例は入れない', !idx.cases['最|1989-01-01']);
  // 入っている data/exam/refs.json が、今の資料・今の読み取り方で作り直したものと一致するか
  const rebuilt = require(path.join(ROOT, 'tools', 'exam-fetch', 'build-refs.js')).buildRefs();
  const stored = JSON.parse(read('data/exam/refs.json'));
  eq('data/exam/refs.json は最新（資料を作り直したら node tools/exam-fetch/build-refs.js）', JSON.stringify(stored) === JSON.stringify(rebuilt), true);
  check('索引に主な条文・判例が入っている', stored.articles['minpou|95'] && stored.articles['kaishahou|831'] && stored.cases['最|1975-04-30'],
    Object.keys(stored.articles).length + '条・' + Object.keys(stored.cases).length + '件');
  // 百選の目次の取り込み（例は架空の書名・判例名）
  const parsed = rf('parseHyakusenToc')('テスト判例百選Ⅰ（第9版）\n1　テスト一事件（最大判昭和50年4月30日民集29巻4号572頁）\n2 テスト二事件（最判平成元年3月7日）\n3　判決日のない行\n\nもう一冊の判例百選（第2版）\n10-2　テスト三事件（東京高判平成17年3月23日）', '');
  eq('目次：書名ごとに分け、番号・判例名・判決日を読む', parsed.books.map(b => [b.title, b.items.map(i => [i.no, i.name, i.date])]),
    [['テスト判例百選Ⅰ（第9版）', [['1', 'テスト一事件', '最大判昭和50年4月30日民集29巻4号572頁'], ['2', 'テスト二事件', '最判平成元年3月7日']]],
     ['もう一冊の判例百選（第2版）', [['10-2', 'テスト三事件', '東京高判平成17年3月23日']]]]);
  eq('目次：判決日が読めない行は数えて知らせる', parsed.skipped, 1);
  eq('目次：書名の行が無ければ書名の欄の値を使う', rf('parseHyakusenToc')('5　テスト事件（最判昭和44年9月12日）', '手入力の書名').books.map(b => b.title), ['手入力の書名']);
  const merged = rf('mergeHyakusenToc')([{ id: 'a', title: 'テスト判例百選Ⅰ（第9版）', items: [] }, { id: 'b', title: '別の本', items: [] }], parsed.books, '2026-11-22');
  eq('目次：同じ書名は入れ替え、新しい書名は足す', merged.map(b => [b.id === 'a' || b.id === 'b' ? b.id : 'new', b.title, b.items.length]),
    [['a', 'テスト判例百選Ⅰ（第9版）', 2], ['b', '別の本', 0], ['new', 'もう一冊の判例百選（第2版）', 1]]);
  eq('書名から科目', ['憲法判例百選Ⅰ', '会社法判例百選', '民事訴訟法判例百選', '刑法判例百選Ⅱ', '行政判例百選Ⅰ', '労働判例百選', '家族法判例百選'].map(rf('hyakusenSubjectOf')),
    ['憲法', '商法', '民事訴訟法', '刑法', '行政法', '労働法', '民法']);
  // 照合：判例タブの判例（判決日の欄）と、取り込んだ目次
  rf('localStorage').setItem('ronshoHyakusenTocV1', JSON.stringify(parsed.books.map((b, i) => Object.assign({ id: 't' + i }, b))));
  rf('precedents = [{ id: "p1", name: "登録した判例", date: "最高裁昭和50年4月30日大法廷判決", subject: "憲法" }, { id: "p2", name: "別の日", date: "最判昭和51年1月1日" }]');
  const m1 = rf('examRefsMatchCase')('最|1975-04-30', '民集29-4-572');
  eq('照合：判決日で判例タブと目次の両方に当たる', [m1.precedents.map(p => p.id), m1.toc.map(t => t.book + ' ' + t.no)], [['p1'], ['テスト判例百選Ⅰ（第9版） 1']]);
  eq('照合：判例集が食い違えば当てない', rf('examRefsMatchCase')('最|1975-04-30', '民集30-1-1').toc.length, 0);
  eq('照合：判例タブの判例を変えたら照合も変わる', (rf('precedents.push({ id: "p3", date: "最決平成元年3月7日" })'), rf('examRefsMatchCase')('最|1989-03-07', '').precedents.map(p => p.id)), ['p3']);
  // 資料の本文：判例の引用に下線と「百選○」、タグの中は触らない
  const linked = rf('examRefsLinkifyCasesHtml')('<p data-pi="3">判例（最大判昭和５０年４月３０日民集２９巻４号５７２頁）と最判平成２年１月１日。</p>');
  check('資料：百選にある判例は下線＋「百選1」', /<span class="examCaseRef hit" data-act="caseRef" data-ck="最\|1975-04-30" data-rep="民集29-4-572"[^>]*>最大判昭和５０年４月３０日民集２９巻４号５７２頁<span class="examCaseBadge">百選1<\/span><\/span>/.test(linked), linked);
  check('資料：どこにも無い判例は下線だけ（印なし）', /<span class="examCaseRef" data-act="caseRef" data-ck="最\|1990-01-01"/.test(linked) && /data-pi="3"/.test(linked), linked);
  const body = rf('examDocsBodyHtml')(['最判平成２年１月１日', '〔設問１〕'], { hl: false, filter: 'all', cases: true });
  // v34.0 から、ふつうの文で始まる段落には字下げの印（examDocIndent）が付く
  check('資料：段落に番号（data-pi）を付ける', /<p class="examDocIndent" data-pi="0">/.test(body) && /<p class="examDocH" data-pi="1">/.test(body), body);
  check('資料：問題文には判例の下線を付けない（cases を渡さない）', !/examCaseRef/.test(rf('examDocsBodyHtml')(['最判平成２年１月１日'], { hl: false, filter: 'all' })));
  check('資料：絞り込んでも段落の番号は元のまま', /data-pi="2"/.test(rf('examDocsBodyHtml')(['〔設問〕', 'よく書けていた答案があった。', '検討が不十分な答案が多かった。'], { hl: true, filter: 'bad' })));
  // 指摘のボタン：年度・科目ごとにまとめ、新しい年度から
  const chips = rf('examRefsMentionChipsHtml')([['shiho', 3, '民法', 4], ['yobi', 5, '民法', 2], ['shiho', 3, '民法', 9], ['shiho', 5, '民法', 1]]);
  eq('指摘のボタン：年度・科目ごと（同じ資料の2回目は×2）', [...chips.matchAll(/🎯 ([^<]+)/g)].map(x => x[1]), ['司法R5 民法', '予備R5 民法', '司法R3 民法']);
  check('指摘のボタン：最初の段落へ飛ぶ・×2', /data-exam="新司法試験" data-year="3" data-subj="民法" data-pi="4"/.test(chips) && /×2/.test(chips), chips);
  eq('指摘の数は資料の数で数える', rf('examRefsDocCount')([['shiho', 3, '民法', 4], ['shiho', 3, '民法', 9], ['yobi', 3, '民法', 1]]), 2);
  // 一覧：既定は百選の目次・判例タブにあるものだけ
  const refsSample = { cases: {
    '最|1975-04-30': { t: '最大判昭和５０年４月３０日', m: [['shiho', 2, '憲法', 1, ''], ['yobi', 4, '憲法', 3, '民集29-4-572']] },
    '最|1980-01-01': { t: '最判昭和５５年１月１日', m: [['shiho', 2, '民法', 1, '']] } }, articles: { 'minpou|709': [['shiho', 1, '民法', 0], ['shiho', 2, '民法', 0]], 'keiho|199': [['shiho', 1, '刑法', 0]] } };
  const rows = rf('examRefsCaseRows')(refsSample, false);
  // 科目は目次の書名 → 判例タブの科目 → 指摘の多い科目の順（ここでは書名に科目が無いので判例タブの「憲法」）
  eq('判例の一覧：百選・判例タブにあるものだけ', rows.map(r => [r.key, r.count, r.subject]), [['最|1975-04-30', 2, '憲法']]);
  eq('判例の一覧：「無い判例も出す」で全部', rf('examRefsCaseRows')(refsSample, true).length, 2);
  eq('条文の一覧：指摘の多い順', rf('examRefsArticleRows')(refsSample).map(r => [r.label, r.count, r.subject]), [['民法709条', 2, '民法'], ['刑法199条', 1, '刑法']]);
  // 画面のつながり（ソースの確認）
  const lawJs = read('js/lawref.js'), html = read('index.html'), sw = read('sw.js'), prJs = read('js/precedent.js'), edJs = read('js/exam-docs.js');
  check('条文タブに「🎯 出題趣旨の条文」', /data-mode="exam">🎯 出題趣旨の条文/.test(html) && /id="lawExamArea"/.test(html));
  check('判例タブに「🎯 出題趣旨の判例」', /id="precedentExamToggleBtn"/.test(html) && /id="precedentExamPane"/.test(html));
  check('条文ポップアップ・その場に展開・全条を読むに指摘を出す', (lawJs.match(/lawrefAppendExamMentions\(/g) || []).length >= 3 && /examRefsMentionsDetailsHtml\(examRefsArticleMentions\(lawReadExamRefs/.test(lawJs));
  check('判例のカードに出題趣旨での指摘', /renderPrecedentExamRefs\(p\)/.test(prJs));
  check('出題趣旨の一覧から開くと、その段落へ送る', /p\[data-pi="' \+ focus\.pi \+ '"\]/.test(edJs) && /focusPara: Number\(chip\.dataset\.pi\)/.test(read('js/exam-refs.js')));
  check('索引とスクリプトをオフライン用に先に取っておく', /'\.\/js\/exam-refs\.js'/.test(sw) && /'\.\/data\/exam\/refs\.json'/.test(sw));
  check('index.html で exam-refs.js を exam-docs.js の後に読む', html.indexOf('js/exam-refs.js') > html.indexOf('js/exam-docs.js'));
  check('百選の目次はアプリに入れない（取り込んだものだけ使う）', !fs.existsSync(path.join(ROOT, 'data', 'hyakusen')) && !/百選[^\n]{0,30}\d+事件/.test(read('data/exam/refs.json')));

  // v34.20：この年度・科目の出題趣旨・採点実感の判例（両方に出たものは1つにまとめる）
  const subjData = {
    mondai: { paras: ['最判平成９年９月９日（問題文の判例は数えない）'] },
    shushi: { paras: ['判例（最大判昭和５０年４月３０日）を踏まえる。', '最判平成２年１月１日も参照。', '再び最大判昭和５０年４月３０日民集２９巻４号５７２頁。最大判昭和５０年４月３０日。'] },
    jikkan: { paras: ['最大判昭和50年4月30日民集29巻4号572頁を挙げる答案が多かった。', '最判平成３年２月２日民集４５巻２号１頁と、同じ日の最判平成３年２月２日民集４６巻１号１頁。', 'なお最大判昭和50年4月30日にも触れたい。'] }
  };
  const dc = rf('examRefsDocCases')(subjData);
  eq('判例：両方に出たものは1つにまとめ、出題趣旨に出た順→採点実感だけのもの（判例集の違う同じ日の判決は分ける）',
    dc.map(c => [c.key, c.rep, c.shushi, c.jikkan]),
    [['最|1975-04-30', '民集29-4-572', [0, 2], [0, 2]], ['最|1990-01-01', '', [1], []], ['最|1991-02-02', '民集45-2-1', [], [1]], ['最|1991-02-02', '民集46-1-1', [], [1]]]);
  eq('判例：見出しは判例集まで書いてある引用', dc[0].text, '最大判昭和５０年４月３０日民集２９巻４号５７２頁');
  eq('判例：資料が無ければ空', [rf('examRefsDocCases')(null).length, rf('examRefsDocCases')({ mondai: { paras: ['最判平成９年９月９日'] } }).length], [0, 0]);
  const dch = rf('examRefsDocCasesHtml')(dc);
  check('判例の一覧：件数と「両方で指摘」の数', /⚖️ 出題趣旨・採点実感の判例（4件・うち両方で指摘 1件）/.test(dch), dch);
  check('判例の一覧：両方の判例は1行に「出題趣旨×2」「採点実感×2」、百選の印', /<div class="examDocCaseRow both"><button type="button" class="examDocCaseName hit" data-act="caseRef" data-ck="最\|1975-04-30" data-rep="民集29-4-572"[^>]*>[^<]*<span class="examCaseBadge">百選1<\/span><\/button><span class="examDocCaseWhere"><button type="button" class="examDocCaseJump shushi" data-act="caseJump" data-kind="shushi" data-pi="0"[^>]*>🎯 出題趣旨<span class="examRefChipCount">×2<\/span><\/button><button type="button" class="examDocCaseJump jikkan" data-act="caseJump" data-kind="jikkan" data-pi="0"/.test(dch), dch);
  eq('判例の一覧：行の数・両方の行の数', [(dch.match(/class="examDocCaseRow/g) || []).length, (dch.match(/class="examDocCaseRow both"/g) || []).length], [4, 1]);
  check('判例の一覧：無ければその旨', /判決日の書かれた判例は見つかりませんでした/.test(rf('examRefsDocCasesHtml')([])));
  const st = { examType: '新司法試験', year: 5, subject: '民法' };
  const rel = rf('examDocsRelatedHtml');
  check('この年度・科目の欄に判例の一覧を出す', /📚 この年度・科目の論証[\s\S]*⚖️ 出題趣旨・採点実感の判例（4件/.test(rel(st, subjData, false)));
  check('解答中は判例を隠す（段落へのボタンも出さない）', /解答中は隠しています/.test(rel(st, subjData, true)) && !/caseJump|examDocCaseRow/.test(rel(st, subjData, true)));
  check('出題趣旨・採点実感が入っていない科目には判例の欄を出さない', !/出題趣旨・採点実感の判例/.test(rel(st, { mondai: { paras: ['x'] } }, false)) && !/出題趣旨・採点実感の判例/.test(rel(st, null, false)));
  check('「出題趣旨」「採点実感」を押すと、その資料のその段落へ送る', /act === 'caseJump'[\s\S]{0,80}st\.kind = el\.dataset\.kind;\s*st\.focusPara = Number\(el\.dataset\.pi\)/.test(edJs));
  check('描くときに開いている科目の資料と解答中かを渡す（出すかは examDocsShowRelated で決める）', /if \(examDocsShowRelated\(st\.kind, side\)\) html \+= examDocsRelatedHtml\(st, subjData, locked\)/.test(edJs));
  // v35.3：論証・判例の欄は、問題文のタブでは出さない（出題趣旨・採点実感のタブと、3つ並べて読むときだけ）
  const showRel = rf('examDocsShowRelated');
  eq('論証・判例の欄：問題文のタブでは出さない・出題趣旨・採点実感では出す・3つ並べるときは出す',
    [showRel('mondai', false), showRel('shushi', false), showRel('jikkan', false), showRel('mondai', true)], [false, true, true, true]);
  // 採点実感を初めて開くと色分けの学習の表が届いて描き直す → 段落の目印が消えていた（v34.20 で直した）
  check('目印を付けた直後に描き直しても、少しのあいだは目印を付け直す（見えていなければ送る）', /st\.lastFocus\.key === examDocsRenderKey\(\) && Date\.now\(\) - st\.lastFocus\.at < EXAM_DOCS_REFOCUS_MS/.test(edJs) && /!focus\.again \|\| !examDocsInView\(target\)/.test(edJs));
  check('画面を押したら目印は付け直さない', /addEventListener\('click', \(e\) => \{\s*\/\/[^\n]*\n\s*examDocsState\.lastFocus = null;/.test(edJs));
}

console.log('\n■ 開いた条文の回数・お気に入り（v34.1）');
{
  // 時刻はすべて引数で固定する（どの日に実行しても同じ結果になるように）
  const T = 1700000000000;
  const lw = loadApp(['js/core.js', 'js/lawref.js']);
  lw('localStorage.clear()');
  let notified = 0;
  lw('window').ronshoSyncNotifyChange = () => { notified++; };
  const hist = () => JSON.parse(lw("localStorage.getItem('ronshoLawHistoryV1')") || '{}');
  const dev = lw('lawHistoryDeviceId()');
  check('端末の名札を作り、次も同じものを使う', /^[a-z0-9]{6,32}$/.test(dev) && lw('lawHistoryDeviceId()') === dev);
  lw('lawHistoryRecordOpen("minpou", 709, null, ' + T + ')');
  lw('lawHistoryRecordOpen("minpou", 709, null, ' + (T + 1000) + ')');
  lw('lawHistoryRecordOpen("keiho", 199, null, ' + (T + 2000) + ')');
  lw('lawHistoryRecordOpen("minpou", 121, 2, ' + (T + 3000) + ')');
  const h1 = hist();
  eq('開いた回数を端末ごとに数える', h1['minpou|709'].c[dev], { n: 2, at: T + 1000 });
  eq('枝番号つきの条文も記録する', Object.keys(h1).sort(), ['keiho|199', 'minpou|121-2', 'minpou|709']);
  check('記録が変わるたびに同期に知らせる', notified === 4, notified + '回');
  check('条文の文は記録に入れない（番号と回数だけ）', !/paras|caption|text/.test(JSON.stringify(h1)));
  eq('ほかの端末の回数も足す', lw('lawHistoryCount')({ c: { a: { n: 2, at: T }, b: { n: 3, at: T + 5 } } }), 5);
  eq('最後に開いた時刻は全端末の中でいちばん新しいもの', lw('lawHistoryLastAt')({ c: { a: { n: 2, at: T }, b: { n: 3, at: T + 5 } } }), T + 5);
  eq('消した時刻より前に開いた回数は数えない', lw('lawHistoryCount')({ c: { a: { n: 2, at: T }, b: { n: 3, at: T + 5 } }, del: T + 1 }), 3);
  // 一覧（条番号順のまま。文はこの端末の控えにあれば添える）
  lw('localStorage.setItem("ronshoLawCacheV1", JSON.stringify({ "minpou|709": { at: 1, caption: "（不法行為による損害賠償）", paras: [{ text: "故意又は過失によって…" }] } }))');
  const list = lw('lawrefStockList()');
  eq('一覧は科目→法律→条番号の順', list.map(x => x.key), ['minpou|121-2', 'minpou|709', 'keiho|199']);
  const m709 = list.find(x => x.key === 'minpou|709');
  check('一覧に回数と最後に開いた時刻がつく', m709.count === 2 && m709.lastAt === T + 1000);
  check('文の控えがあれば見出しを添え、無ければ「文がない」とわかる', m709.hasText && m709.caption === '（不法行為による損害賠償）' && list.find(x => x.key === 'keiho|199').hasText === false);
  // ☆
  check('☆を付ける', lw('lawHistoryToggleFav("keiho|199", ' + (T + 4000) + ')') === true && hist()['keiho|199'].fav === true);
  check('☆の変えた時刻を残す（同期で新しい方を採るため）', hist()['keiho|199'].favAt === T + 4000);
  check('☆を外す', lw('lawHistoryToggleFav("keiho|199", ' + (T + 5000) + ')') === false && !hist()['keiho|199'].fav && hist()['keiho|199'].favAt === T + 5000);
  lw('lawHistoryToggleFav("keiho|199", ' + (T + 6000) + ')');
  // 削除
  lw('lawHistoryDelete("minpou|709", ' + (T + 7000) + ')');
  check('削除すると一覧から消え、印（del）だけ残る', !lw('lawrefStockList()').some(x => x.key === 'minpou|709') && hist()['minpou|709'].del === T + 7000 && !!hist()['minpou|709'].c);
  lw('lawHistoryRecordOpen("minpou", 709, null, ' + (T + 8000) + ')');
  eq('削除した後にまた開くと、1回目から数え直す', lw('lawHistoryCount')(hist()['minpou|709']), 1);
  lw('lawHistoryRecordOpen("minpou", 90, null, ' + (T + 8200) + ')');
  lw('lawHistoryDelete("minpou|90", ' + (T + 8500) + ')');
  check('削除の前提：消えている', lw('lawHistoryCount')(hist()['minpou|90']) === 0);
  lw('lawHistoryRecordOpen("minpou", 90, null, ' + (T + 100) + ')');
  check('時計が戻っていても、削除の後に開いた分は数える', lw('lawHistoryCount')(hist()['minpou|90']) === 1 && hist()['minpou|90'].c[dev].at > T + 8500);
  // すべて削除（☆は残す）
  const removed = lw('lawHistoryClearUnfav(' + (T + 9000) + ')');
  eq('すべて削除は☆以外を消す', [...removed].sort(), ['minpou|121-2', 'minpou|709', 'minpou|90']);
  eq('☆の条文は残る（開いた回数が0でも出る）', lw('lawrefStockList()').map(x => x.key + ':' + x.fav), ['keiho|199:true']);
  const favDel = lw('lawHistoryLoad()');
  lw('lawHistoryRemove')(favDel, 'keiho|199', T + 9500);
  check('☆の条文を一覧から削除すると☆も外れる', !favDel['keiho|199'].fav && favDel['keiho|199'].favAt === T + 9500);

  // v34.0までの「開いた条文」（この端末のキャッシュ）を、1回だけ記録に移す
  const mg = loadApp(['js/core.js', 'js/lawref.js']);
  mg('localStorage.clear()');
  mg('localStorage.setItem("ronshoLawCacheV1", JSON.stringify({ "minpou|1": { at: 100 }, "keiho|38": { at: 200 }, "kaishahou|429": { at: 300 } }))');
  mg('localStorage.setItem("ronshoLawHistoryV1", JSON.stringify({ "keiho|38": { del: 500 } }))');
  check('移すのは1回目だけ', mg('lawHistoryMigrateFromCache()') === true && mg('lawHistoryMigrateFromCache()') === false);
  const mh = JSON.parse(mg("localStorage.getItem('ronshoLawHistoryV1')"));
  const mdev = mg('lawHistoryDeviceId()');
  eq('キャッシュの条文を「1回開いた」として記録する', [mh['minpou|1'].c[mdev], mh['kaishahou|429'].c[mdev]], [{ n: 1, at: 100 }, { n: 1, at: 300 }]);
  check('ほかの端末で削除された条文は戻さない', !mh['keiho|38'].c);
  check('移した印は端末ごと（同期しない）', mg("localStorage.getItem('ronshoLawHistoryMigratedV1')") === '1');

  // 画面のつながり（ソースの確認）
  const lawJs = read('js/lawref.js');
  const html = read('index.html');
  check('ポップアップで条文が出たら数える', /body\.innerHTML = lawrefArticleBodyHtml\(data, para\);[\s\S]{0,80}lawHistoryNoteOpened\(lid, num, branch\)/.test(lawJs));
  check('その場に展開で条文が出たら数える', /lawRefInlineBody'\)\.innerHTML = lawrefArticleBodyHtml\(data, para\);\s*lawHistoryNoteOpened\(lid, num, branch\)/.test(lawJs));
  check('取得に失敗したときは数えない', !/catch\(err => \{[^}]*lawHistoryNoteOpened/.test(lawJs));
  check('開いた条文の画面に「お気に入りだけ」のボタン', /id="lawStockFavOnlyBtn"/.test(html));
  check('一覧のカードに☆のボタン', /lawStockFavBtn/.test(lawJs) && /aria-pressed/.test(lawJs));
  check('同期で記録が変わったら一覧だけ描き直す（全条を読むは描き直さない）', /function renderLawHistoryIfShown\(\) \{\s*if \(lawStockMode === 'stock'\) renderLawStockPage\(\);/.test(lawJs)
    && /renderLawHistoryIfShown/.test(read('drive-sync.js')));
}

console.log('\n■ 過去問ログ：消した印・付けた時刻（v34.2）');
{
  const pe = loadApp(['js/core.js', 'js/past-exam.js']);
  const T = 1700000000000;
  pe('localStorage.clear()');
  pe('upsertPastExamLogEntry("司法試験", "民法", "令和7年", 1, "2026-11-20")');
  const logs1 = pe('loadPastExamLogs()');
  check('付けたログに時刻（at）が入る', logs1.length === 1 && typeof logs1[0].at === 'number' && logs1[0].at > 0, JSON.stringify(logs1));
  const key = logs1[0].key;
  check('ログを消せる', pe('deletePastExamLog')(key, T + 100) === true && pe('loadPastExamLogs()').length === 0);
  eq('消した印に、消したログのkeyと時刻が残る', JSON.parse(pe("localStorage.getItem('ronshoPastExamDeletedV1')")), { [key]: T + 100 });
  eq('無いログを消しても何もしない', pe('deletePastExamLog')('無い|ログ', T + 200), false);
  eq('印は新しい方の時刻にする（時刻が戻らない）', (pe('deletePastExamLog')(key, T + 50), JSON.parse(pe("localStorage.getItem('ronshoPastExamDeletedV1')"))[key]), T + 100);
  // バックアップから戻す：消した印のあるログは、付け直した扱いにする
  pe('restorePastExamLogsFromBackup')([{ key, examType: '司法試験', subject: '民法', year: '令和7年', round: 1, date: '2026-11-20', memo: 'x' }, { examType: '予備試験', subject: '刑法', year: '令和6年', round: 1, date: '2026-11-01', memo: '' }], { 'a|b': T + 5 }, T + 1000);
  const restored = pe('loadPastExamLogs()');
  check('戻したログのうち、消した印のあるものは時刻を消した時より新しくする', restored.find(l => l.key === key).at === T + 1000, JSON.stringify(restored));
  check('消した印の無いログは時刻を変えない', restored.find(l => l.subject === '刑法').at === undefined);
  check('バックアップの消した印も合わせて残す', JSON.parse(pe("localStorage.getItem('ronshoPastExamDeletedV1')"))['a|b'] === T + 5);
  // 画面のつながり（ソースの確認）
  const studyJs = read('js/study-table.js'), pastJs = read('js/past-exam.js');
  check('学習カレンダーから消すときも、消した印を残す', /deletePastExamLog\(key\)/.test(studyJs) && !/logs\.splice\(idx, 1\);\s*savePastExamLogs/.test(studyJs));
  check('過去問ログの表から消すときも、消した印を残す', /deletePastExamLog\(delBtn\.dataset\.key\)/.test(pastJs));
  // v34.23：感想（前のメモ）は setPastExamLogMemo() で書くようにしたので、そちらを見る（動きは「感想」のテストでも確かめる）
  check('メモ（感想）を変えたら時刻を新しくする', /function setPastExamLogMemo[\s\S]{0,400}logs\[idx\] = \{ \.\.\.logs\[idx\], memo: next, at: now \|\| Date\.now\(\) \};/.test(pastJs));
}

console.log('\n■ 取り込み：【項目】の行・年度の欄・背景の色（v35.0）');
{
  const ents = app('extractEntries')([
    R([['民法']]), R([['<総則>']]), R([['【法律行為】']]),
    R([['★★ 94条2項の｢第三者｣の意義　'], ['S48,58,', '#ff9900'], ['新H28,R4,', '#2fff2e'], ['予H23', '#00dcff'], ['　'], ['ス3,21', '#00dcff'], ['　'], ['趣旨15,合格8', '#f92269']]),
    R([['　本文A']]),
    R([['【代理】']]),
    R([['★ 表見代理']]),
    R([['本文B']]),
    R([['<物権>']]),
    R([['★ 占有']]),
    R([['本文C']])
  ]);
  eq('【項目】の行を本文に入れない', ents.map(e => e.body), ['本文A', '本文B', '本文C']);
  eq('論証に項目が付く（分野が変わると外れる）', ents.map(e => e.section), ['法律行為', '代理', '']);
  eq('年度の欄を書いてあったとおりに残す（旧司・ス も。出典は除く）', ents[0].yearLine, 'S48,58,新H28,R4,予H23\u3000ス3,21');
  eq('年度の回数の欄は今までどおり（旧司・ス は数えない）', ents[0].year, '新H28|#2fff2e;R4|#2fff2e;予H23|#00dcff');
  eq('出典は今までどおり', ents[0].source, '趣旨15,合格8');
  check('長い【】の行は項目にしない', !app('isSectionLine')('【' + 'あ'.repeat(31) + '】') && app('isSectionLine')('【無効・取消し】'));
  const html = app('buildBodyHtml')([[{ text: '無過失', color: '#ff00ff', bold: true, bg: '#ffff00' }, { text: 'は不要', color: null, bold: true, bg: '#ffff00' }]]);
  eq('背景の色を本文に残す', html, '<span style="color:#ff00ff;background-color:#ffff00;"><b>無過失</b></span><span style="background-color:#ffff00;">は不要</span>');
  const evil = app('buildBodyHtml')([[{ text: 'x', color: null, bold: false, bg: 'red"><img src=x onerror=alert(1)>' }]]);
  check('不正な背景の色は埋め込まない', !/onerror|<img/.test(evil), evil);
  eq('Wordの蛍光ペンの色名', [app('docxHighlightToHex')('yellow'), app('docxHighlightToHex')('none'), app('docxHighlightToHex')('constructor')], ['#ffff00', null, null]);
}

console.log('\n■ 「✍️ 書く」：年度の色・本文の形・並び・書き出し（v35.0）');
{
  const w = loadApp(['js/core.js', 'js/duplicate-check.js', 'js/entry-edit.js', 'js/write.js', 'js/write-history.js']);
  const segs = w('writeYearSegments')('S48,58,新H28,R4,予H29\u3000ス3,21');
  eq('年度の色：旧司→「新」から緑→「予」から水色、「ス」は水色', segs.map(s => s.map(t => t.text + ':' + t.color)),
    [['S48:#ff9900', '58:#ff9900', '新H28:#2fff2e', 'R4:#2fff2e', '予H29:#00dcff'], ['ス3:#00dcff', '21:#00dcff']]);
  eq('年度の欄から年度の回数の欄を作る（旧司・ス は数えない）', w('writeYearStrFromLine')('S48,58,新H28,R4,予H29\u3000ス3,21'), '新H28|#2fff2e;R4|#2fff2e;予H29|#00dcff');
  eq('前の版の論証は、数える年度から年度の欄を出す', w('writeEntryYearLine')({ year: '新H28|#2fff2e;予H23|#00ccff' }), '新H28,予H23');
  // 本文の形
  const runs = w('writeHtmlToRuns')('動機は<span style="color:#FF00FF;"><b>契約の要素</b></span>から、<br>&lt;原則&gt;&amp;有効<span style="background-color:#ffff00;">である</span>');
  eq('本文のHTMLを色つきの字に分ける', runs.map(r => [r.t, r.fg, r.bg, r.b]),
    [['動機は', '', '', false], ['契約の要素', '#ff00ff', '', true], ['から、\n<原則>&有効', '', '', false], ['である', '', '#ffff00', false]]);
  eq('色の付いた字は太字に・改行は span の外', w('writeRunsToHtml')([{ t: '無過失\nは', fg: 'rgb(255, 0, 255)', bg: '', b: false }]),
    '<span style="color:#ff00ff;"><b>無過失</b></span><br><span style="color:#ff00ff;"><b>は</b></span>');
  check('色の値は #＋16進6桁だけを通す', !/onerror/.test(w('writeRunsToHtml')([{ t: 'x', fg: 'red"><img onerror=1>', bg: 'url(javascript:1)', b: false }])));
  eq('字は必ずエスケープする', w('writeRunsToHtml')(w('writeHtmlToRuns')('&lt;script&gt;')), '&lt;script&gt;');
  eq('黒は色なし・同じ書式はまとめる', w('writeRunsToHtml')([{ t: 'あ', fg: '#000000', bg: '', b: false }, { t: 'い', fg: '', bg: '', b: false }]), 'あい');
  // 並び
  const E = (title, category, section, extra) => Object.assign({ title, body: title, bodyHtml: title, year: '', yearLine: '', category, section, subject: '民法', importance: 1 }, extra || {});
  const setEntries = list => w('entries = ' + JSON.stringify(list));
  const titles = () => w('entries.map(e => e.title)');
  setEntries([
    E('憲A', '人権', '', { subject: '憲法' }),
    E('96条3項', '総則', '法律行為'), E('動機の不法', '総則', '法律行為'), E('94条2項', '総則', '法律行為'),
    E('占有', '物権', ''),
    E('代理権授与', '総則', '代理'),
    E('刑A', '総論', '', { subject: '刑法' })
  ]);
  w('writeNormalizeOrder("民法")');
  eq('分野→項目のまとまりに並べる（ほかの科目の位置は変えない）', titles(), ['憲A', '96条3項', '動機の不法', '94条2項', '代理権授与', '占有', '刑A']);
  eq('条文の順に並べる（条文の無い論証は直前の論証についていく）', w('writeSortByArticle("民法")'), 3);
  eq('並べ替えたあとの順', titles(), ['憲A', '94条2項', '96条3項', '動機の不法', '代理権授与', '占有', '刑A']);
  eq('もう並んでいれば動かさない', w('writeSortByArticle("民法")'), 0);
  w('writePushUndo = writePushUndo; writeSubject = "民法"; writePushUndo()');
  w('writeInsertAfter(entries[1], writeNewEntry("民法", "総則", "法律行為"))');
  eq('論証のすぐ下に足す・新しい論点名は重ならない', titles(), ['憲A', '94条2項', '新しい論証', '96条3項', '動機の不法', '代理権授与', '占有', '刑A']);
  w('writeInsertAfter(entries[1], writeNewEntry("民法", "総則", "法律行為"))');
  eq('2つ目の新しい論証', titles()[2], '新しい論証2');
  w('writeAppendTo(writeNewEntry("民法", "総則", "代理"))');
  eq('項目の最後に足す', titles().slice(6, 8), ['代理権授与', '新しい論証3']);
  eq('同じ項目の中で上へ', w('writeMoveWithinGroup(entries.find(e => e.title === "96条3項"), -1)'), true);
  eq('上へ動いた', titles().slice(1, 5), ['94条2項', '新しい論証2', '96条3項', '新しい論証']);
  eq('項目の外へは上下で出ない', w('writeMoveWithinGroup(entries.find(e => e.title === "94条2項"), -1)'), false);
  w('writeMoveToSection(entries.find(e => e.title === "動機の不法"), "総則", "代理")');
  eq('ほかの項目の最後へ移す', w('entries.filter(e => e.section === "代理").map(e => e.title)'), ['代理権授与', '新しい論証3', '動機の不法']);
  w('writeRenameSection("民法", "総則", "代理", "代理（表見代理）")');
  eq('項目の名前を変える', w('[...new Set(entries.filter(e => e.subject === "民法").map(e => e.section))]'), ['法律行為', '代理（表見代理）', '']);
  check('元に戻す', w('writePopUndo()') === true && JSON.stringify(titles()) === JSON.stringify(['憲A', '94条2項', '96条3項', '動機の不法', '代理権授与', '占有', '刑A']));
  eq('条文の番号の読み取り（全角・枝番号・項）', [w('writeArticleKey')('９４条２項'), w('writeArticleKey')('121条の2第1項の意義'), w('writeArticleKey')('動機の不法')], [940002, 1210201, null]);
  // 論点名を変えたら学習記録が付いてくる
  w('studyLog = { "古い名": { history: ["2026-12-01"], memorized: true }, "新しい名": { history: ["2026-12-02"] } }');
  w('moveStudyLogToNewTitle("古い名", "新しい名")');
  eq('論点名を変えると学習記録を付け替える（足し合わせる）', w('[Object.keys(studyLog), studyLog["新しい名"].history, studyLog["新しい名"].memorized]'), [['新しい名'], ['2026-12-01', '2026-12-02'], true]);
  // 書き出し → 取り込み で同じになる
  const list = [
    E('94条2項の｢第三者｣の意義', '総則', '法律行為', { importance: 2, yearLine: 'S48,新H28,R4,予H23\u3000ス3', year: '', source: '趣旨15,合格8',
      bodyHtml: '94条2項の趣旨は、<span style="color:#ff00ff;"><b>本人の犠牲の下</b></span>、<br><span style="background-color:#ffff00;">新たに</span>利害関係に入った者をいう。' }),
    E('動機の不法', '総則', '法律行為', { bodyHtml: '動機は契約の要素ではない。' }),
    E('時効の援用', '総則', '', { bodyHtml: '援用は相対的。' }),
    E('占有', '物権', '物権法総則', { bodyHtml: '占有は相続される。' })
  ];
  setEntries(list);
  const back = w('extractEntries(writeBuildParaRuns("民法", entries))');
  eq('書き出して取り込むと同じ論点名・重要度', back.map(e => [e.title, e.importance]), [['94条2項の｢第三者｣の意義', 2], ['動機の不法', 1], ['時効の援用', 1], ['占有', 1]]);
  eq('分野・項目も同じ（項目の無い論証は項目が付かない）', back.map(e => [e.category, e.section, e.subject]), [['総則', '法律行為', '民法'], ['総則', '法律行為', '民法'], ['総則', '', '民法'], ['物権', '物権法総則', '民法']]);
  eq('年度の欄・出典も同じ', [back[0].yearLine, back[0].source, back[0].year], ['S48,新H28,R4,予H23\u3000ス3', '趣旨15,合格8', '新H28|#2fff2e;R4|#2fff2e;予H23|#00dcff']);
  eq('本文の色・背景・改行も同じ', w('writeRunsToHtml(writeHtmlToRuns(' + JSON.stringify(back[0].bodyHtml) + '))'), list[0].bodyHtml);
  const xml = w('writeDocumentXml(writeBuildParaRuns("民法", entries))');
  check('.docx は A4横・2段・中央に線（今の文書と同じ形。線を消したのは画面と印刷だけ）', /w:orient="landscape"/.test(xml) && /<w:cols w:num="2" w:sep="1"/.test(xml));
  {
    // v35.1：見本と印刷は中央の線なし。見本は「🖨 印刷の見本」を押したときだけ出し、書く欄は全幅
    const css = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');
    const cols = (css.match(/\.wpCols \{[^}]*\}/) || [''])[0];
    check('印刷・見本：中央に線を引かない', cols && !/column-rule/.test(cols), cols);
    check('「書く」：見本は押したときだけ（書く欄と横に並べない）', /\.writeWrap:not\(\.writeShowPreview\) \.writePreviewPane \{ display: none; \}/.test(css) && !/\.writeWrap \{[^}]*grid-template-columns/.test(css));
  }
  check('論点名は次の段落と分離しない・本文は段落を分割しない', /<w:keepNext\/>/.test(xml) && /<w:keepLines\/>/.test(xml));
  check('背景の色（網かけ）を書き出す', /<w:shd w:val="clear" w:color="auto" w:fill="FFFF00"\/>/.test(xml));
  check('字は XML でエスケープする', w('writeDocumentXml([[{ text: "a<b>&", color: null, bold: true }]])').includes('a&lt;b&gt;&amp;'));
  // 印刷の見出し
  const chunks = w('writePrintChunks("民法", entries)');
  check('印刷：最初の論証に科目・分野・項目の見出しが付く', /民法[\s\S]*&lt;総則&gt;[\s\S]*【法律行為】/.test(chunks[0]));
  check('印刷：項目の無い論証の前に分野の見出しをもう一度', /&lt;総則&gt;/.test(chunks[2]) && !/【/.test(chunks[2]));
  check('印刷：年度・参照・★に今の文書の色', /#9900ff[\s\S]*#ff9900[\s\S]*#2fff2e[\s\S]*#00dcff[\s\S]*#f92269/.test(chunks[0]));
}

console.log('\n■ 「✍️ 書く」：論証の履歴・字の大きさ（v35.4）');
{
  const w = loadApp(['js/core.js', 'js/duplicate-check.js', 'js/entry-edit.js', 'js/write.js', 'js/write-history.js']);
  // 日付に左右されないよう、時刻は決めて渡す（その土地の正午から）
  const T = new Date(2026, 0, 10, 12, 0, 0).getTime();
  const DAY = 86400000;
  const E = (title, extra) => Object.assign({ title, body: title, bodyHtml: title, year: '', yearLine: '', category: '総則', section: '法律行為', subject: '民法', importance: 1 }, extra || {});
  w('entries = ' + JSON.stringify([E('94条2項', { editedAt: new Date(T - 5 * DAY).toISOString() }), E('動機の不法'), E('憲A', { subject: '憲法' })]));
  w('localStorage.removeItem(WRITE_HISTORY_KEY)');
  const hist = () => w('writeHistLoad()');
  eq('名札は科目・論点名・作成日から決まる（2台で同じ）', w('writeHistIdOf({ subject: "民法", title: "x" }) === writeHistIdOf({ subject: "民法", title: "x" })'), true);
  check('名札は論証ごとに違う', w('writeHistIdOf({ subject: "民法", title: "x" }) !== writeHistIdOf({ subject: "民法", title: "y" })'));
  // 初めて変える：変える前の内容を「記録を始める前」として残す
  w('var a = entries[0]; writeHistBefore(a, ' + T + '); a.bodyHtml = "本文を書き換えた"; writeHistRecord(a, "edit", ' + T + ')');
  const hid = w('a.hid');
  check('論証に名札が付く', /^h/.test(hid), hid);
  eq('変える前の内容と、変えたあとの版', hist()[hid].map(v => [v.op, v.b]), [['base', '94条2項'], ['edit', '本文を書き換えた']]);
  eq('変える前の版の時刻は、最後に変えた日（editedAt）', hist()[hid][0].at, T - 5 * DAY);
  w('writeHistBefore(a, ' + (T + 60000) + '); a.bodyHtml = "同じ日にもう一度"; writeHistRecord(a, "edit", ' + (T + 60000) + ')');
  eq('同じ日の書き換えは1つの版にまとめる（その日の最後の内容）', hist()[hid].map(v => [v.op, v.b, v.at]), [['base', '94条2項', T - 5 * DAY], ['edit', '同じ日にもう一度', T + 60000]]);
  eq('中身が同じなら版を作らない', w('writeHistRecord(a, "edit", ' + (T + DAY) + ')'), false);
  w('a.section = "代理"; writeHistRecord(a, "edit", ' + (T + DAY) + ')');
  eq('項目を移しただけでは版を作らない', hist()[hid].length, 2);
  w('a.importance = 2; writeHistRecord(a, "edit", ' + (T + DAY) + ')');
  eq('次の日は新しい版', hist()[hid].map(v => v.op), ['base', 'edit', 'edit']);
  eq('前の版から何が変わったか', w('writeHistChangeWords(writeHistLoad()[a.hid][1], writeHistLoad()[a.hid][2])'), ['★']);
  eq('本文の色だけ変えたとき', w('writeHistChangeWords({ t: "x", i: 1, y: "", s: "", b: "あい" }, { t: "x", i: 1, y: "", s: "", b: "あ<span style=\\"color:#ff00ff;\\"><b>い</b></span>" })'), ['本文の色']);
  // ほかの画面・取り込みで変わっていたら、変える前に「ほかで変わった」版を残す
  w('a.bodyHtml = "一覧の編集画面で変えた"; writeHistBefore(a, ' + (T + 2 * DAY) + '); a.bodyHtml = "書くで変えた"; writeHistRecord(a, "edit", ' + (T + 2 * DAY) + ')');
  eq('ほかで変わった内容も残る', hist()[hid].slice(-2).map(v => [v.op, v.b]), [['outside', '一覧の編集画面で変えた'], ['edit', '書くで変えた']]);
  // 違い
  eq('字ごとの違い', w('writeHistDiff("権利の性質上、保障される", "権利の性質上、保障されない")'), [['=', '権利の性質上、保障され'], ['-', 'る'], ['+', 'ない']]);
  eq('違いの所だけを前後の字と見せる', w('writeHistDiffHtml(writeHistDiff("あいうえおかきくけこさしすせそ", "あいうえおかきXけこさしすせそ"), 3)'), '…おかき<del>く</del><ins>X</ins>けこさ…');
  eq('違いの字はエスケープする', w('writeHistDiffHtml(writeHistDiff("a", "<b>"), 3)'), '<del>a</del><ins>&lt;b&gt;</ins>');
  // 元に戻す：作っただけの論証が消えたら履歴ごと消す・書いた論証が消えたら「削除した」
  w('writeSubject = "民法"; var before = writeSubjectEntries("民法").map(e => JSON.parse(JSON.stringify(e)))');
  w('var n = writeNewEntry("民法", "総則", "法律行為"); entries.push(n); var before2 = writeSubjectEntries("民法").map(e => JSON.parse(JSON.stringify(e)))');
  check('作った論証に「作った」の版', w('writeHistLoad()[n.hid][0].op') === 'new');
  w('entries = entries.filter(e => e !== n); writeHistAfterUndo(before2, "民法")');
  eq('作っただけで消えた論証は、履歴ごと消す', w('!!writeHistLoad()[n.hid]'), false);
  w('var b = entries[1]; writeHistBefore(b, ' + T + '); b.bodyHtml = "動機は書き換えた"; writeHistRecord(b, "edit", ' + T + '); var before3 = writeSubjectEntries("民法").map(e => JSON.parse(JSON.stringify(e))); entries = entries.filter(e => e !== b); writeHistAfterUndo(before3, "民法")');
  eq('書いた論証が消えたら「削除した」', w('writeHistLoad()[b.hid].slice(-1)[0].op'), 'del');
  const recent = w('writeHistRecent("民法").map(r => [r.title, r.deleted])');
  check('最近変えた論証：消した論証も出る（新しい順）', JSON.stringify(recent[0]) === JSON.stringify(['動機の不法', true]) && recent.some(r => r[0] === '94条2項' && !r[1]), JSON.stringify(recent));
  check('最近変えた論証：ほかの科目は出ない', !recent.some(r => r[0] === '憲A'));
  // 版に戻す（消した論証は作り直す）
  w('writeHistSelHid = b.hid; writeHistRestore(b.hid, writeHistLoad()[b.hid][0].id)');
  const back = w('entries.find(e => e.hid === b.hid)');
  check('消した論証を、選んだ版で戻す（同じ名札・項目の最後）', back && back.title === '動機の不法' && back.bodyHtml === '動機の不法' && back.section === '法律行為', JSON.stringify(back));
  eq('戻した版が残る', w('writeHistLoad()[b.hid].slice(-1)[0].op'), 'restore');
  // v35.9：同じミリ秒に続けて残しても、残した順のまま（前は id の乱数で入れ替わり、上のテストが時々落ちた）
  eq('同じ時刻に続けて残した版は、残した順に並ぶ', w(`(() => {
    for (let k = 0; k < 30; k++) {
      const e = { hid: 'same' + k, title: '同時刻', subject: '同時刻の科目', bodyHtml: 'x' };
      ['new', 'del', 'restore', 'del', 'back'].forEach(op => writeHistRecord(e, op, ${T}));
      const got = writeHistLoad()[e.hid].map(v => v.op).join();
      const all = writeHistLoad(); delete all[e.hid]; writeHistSave(all);
      if (got !== 'new,del,restore,del,back') return got;
    }
    return 'ok';
  })()`), 'ok');
  w('writeHistRestore(a.hid, writeHistLoad()[a.hid][0].id)');
  eq('今ある論証を前の版に戻す（★・本文）', w('[a.importance, a.bodyHtml]'), [1, '94条2項']);
  eq('戻す前の内容も版に残る', w('writeHistLoad()[a.hid].slice(-2).map(v => [v.op, v.b])'), [['edit', '書くで変えた'], ['restore', '94条2項']]);
  check('版の数には上限がある', w('(() => { const e = { subject: "民法", title: "上限", bodyHtml: "" }; for (let k = 0; k < 70; k++) { e.bodyHtml = "版" + k; writeHistRecord(e, "restore", ' + T + ' + k); } return writeHistLoad()[e.hid].length; })()') === 50);
  // 字の大きさ（端末ごと）
  eq('字の大きさ：はじめは14px', w('writeFontSize()'), 14);
  w('writeStepFontSize(-1); writeStepFontSize(-1)');
  eq('字の大きさ：小さく', w('writeFontSize()'), 12);
  w('for (let k = 0; k < 20; k++) writeStepFontSize(1)');
  eq('字の大きさ：いちばん大きいところで止まる', w('writeFontSize()'), 22);
  // 本文と履歴の幅（端末ごと。v35.5）
  eq('履歴の幅：はじめは320px', w('writeHistWidth()'), 320);
  eq('履歴の幅：なぞった幅を保存する', w('writeSetHistWidth(455.4, 1200); writeHistWidth()'), 455);
  eq('履歴の幅：書く欄を320pxより狭くしない', w('writeHistWidthClamp(2000, 1000)'), 1000 - 320 - 16);
  eq('履歴の幅：200pxより狭くしない', w('writeHistWidthClamp(50, 1200)'), 200);
  eq('履歴の幅：狭い画面でも200pxは残す', w('writeHistWidthClamp(400, 300)'), 200);
  eq('履歴の幅：おかしな値ははじめの幅', w('writeHistWidthClamp(NaN, 1200)'), 320);
  eq('履歴の幅：保存がおかしな値なら、はじめの幅', w('localStorage.setItem("ronshoWriteHistWidthV1", "abc"); writeHistWidth()'), 320);
  eq('履歴の幅：元の幅に戻す', w('writeSetHistWidth(500, 1200); writeResetHistWidth(); [writeHistWidth(), localStorage.getItem("ronshoWriteHistWidthV1")]'), [320, null]);
  const css = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');
  check('書く欄：★論点名・年度・参照を1行に（印刷の並び）', /\.writeHl \{ display: block;/.test(css) && /\.writeYear, \.writeSrc \{ margin-left: 1em; \}/.test(css));
  // v35.5：本文・幅を変えるつまみ・履歴（はじめ320px）の3列に変えた
  check('書く欄の右に履歴（間に幅を変えるつまみ）', /\.writeEditWrap \{ display: grid; grid-template-columns: minmax\(0, 1fr\) 16px clamp\(200px, var\(--write-hist-w, 320px\), calc\(100% - 336px\)\);/.test(css)
    && /id="writeSplit"/.test(read('index.html')));
  // v35.5：タブの帯は上に貼り付き、ほかの貼り付く部分はその下（--tabs-h）に止める
  check('タブの帯を画面の上に貼り付ける', /\.tabs \{\n  position: sticky; top: var\(--tabs-edge\);/.test(css) && /--tabs-h/.test(read(path.join('js', 'init.js'))));
  // v35.8：止める位置を 0 から --tabs-edge に変えた（iPad の時計の帯の下のぼかしがタブの1段目に重なるため）
  // v35.9：iPad のホーム画面アプリでは env(safe-area-inset-top) が 0 で効かなかったので、ホーム画面アプリかを見分けて決める
  check('タブの帯は、iPad のホーム画面アプリのときだけ、ぼかしの分下に止める', /:root \{ --tabs-edge: 0px; \}/.test(css) && /:root\.iosHomeApp \{ --tabs-edge: 36px; \}/.test(css));
  check('タブの帯の上の空いた所と時計の帯の後ろを地の色で埋める', /\.tabs\.tabsStuck::before \{[^}]*bottom: 100%; height: calc\(var\(--tabs-edge\) \+ 60px\); background: var\(--bg\)/.test(css));
  const homeApp = vm.runInNewContext('(' + /function isIosHomeApp[\s\S]*?\n\}/.exec(read(path.join('js', 'init.js')))[0] + ')');
  eq('ホーム画面アプリ：iPad・iPhone のホーム画面から開いた', homeApp({ standalone: true, maxTouchPoints: 5 }, false), true);
  eq('ホーム画面アプリ：standalone の値が違っても、表示がアプリの形なら', homeApp({ standalone: false, maxTouchPoints: 5 }, true), true);
  eq('ホーム画面アプリ：iPad の Safari の中は違う', homeApp({ standalone: false, maxTouchPoints: 5 }, false), false);
  eq('ホーム画面アプリ：パソコンの Chrome のアプリは違う', homeApp({ maxTouchPoints: 0 }, true), false);
  eq('ホーム画面アプリ：Mac のアプリは違う', homeApp({ standalone: false, maxTouchPoints: 0 }, true), false);
  check('ほかの上に貼り付く部分はタブの帯の下に止める', /\.writeTools \{[^}]*top: var\(--tabs-h, 0px\)/.test(css) && /precedentRichToolbar \{[^}]*top: var\(--tabs-h, 0px\)/.test(css)
    && /\.examDocPracticeRun, \.examDocPracticeOther \{[^}]*top: calc\(var\(--tabs-h, 0px\) \+ 8px\)/.test(css) && /\.writeHistory \{[^}]*top: calc\(var\(--tabs-h, 0px\)/.test(css));
  const coreSrc = read('js/core.js');
  check('取り込みで履歴の名札を引き継ぐ', /ne\.hid = prev\.hid/.test(coreSrc));
  check('一覧の編集・削除も履歴に残す', /writeHistBefore\(ent\)/.test(read('js/entry-edit.js')) && /writeHistRecord\(ent, 'del'\)/.test(read('js/entry-edit.js')));
}

console.log('\n■ シェルの道具：Mac の古い bash でも動く書き方');
{
  // Mac の bash 3.2 は「$n）」の全角文字を変数の名前の一部とみなして止まる。手元の新しい bash では気づけない（iPad シミュレータのテストが、測れていないのに成功になった）
  const bad = (src) => src.split('\n').filter(l => !/^\s*#/.test(l) && /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7f]/.test(l));
  eq('見つけ方：「$n）」は見つけ、「${n}）」は見つけない', [bad('echo "$n）"').length, bad('echo "${n}）"').length], [1, 0]);
  const dir = path.join(ROOT, 'tools', 'ios-sim');
  fs.readdirSync(dir).filter(n => n.endsWith('.sh')).forEach(n => eq('変数のすぐ後ろに全角文字が無い：' + n, bad(fs.readFileSync(path.join(dir, n), 'utf8')), []));
  const run = fs.readFileSync(path.join(dir, 'run.sh'), 'utf8');
  check('途中で止まったら成功にしない', /trap finish EXIT/.test(run) && /\[ "\$DONE" = 1 \] \|\| \{[^}]*exit 1; \}/.test(run) && /\nDONE=1\n$/.test(run));
}

console.log('\n■ 引き継がれなかった学習記録：候補・前の本文・見比べ（v35.7）');
{
  const o = loadApp(['js/core.js', 'js/duplicate-check.js', 'js/entry-edit.js', 'js/write.js', 'js/write-history.js', 'js/orphan-log.js']);
  o(`entries = [
    { title: '死者名義訴訟（訴訟係属前の死亡）', subject: '民事訴訟法', body: '当事者の確定の基準が問題となる。' },
    { title: '訴訟係属後の死亡と当然承継', subject: '民事訴訟法', body: '訴訟は中断する。' },
    { title: '訴えの利益', subject: '民事訴訟法', body: '確認の利益が問題となる。' },
    { title: '共犯の錯誤', subject: '刑法', body: '間接正犯と教唆犯は、共犯形式相互間の錯誤として、構成要件の重なり合う限度で故意が認められる。' },
    { title: '416条の損害の範囲', subject: '民法', body: '特別の事情によって生じた損害は、予見すべきであったときに賠償を請求できる。' },
    { title: '正当防衛', subject: '刑法', body: '急迫不正の侵害に対する行為をいう。' },
    { title: '死者名義訴訟（別科目）', subject: '商法', body: 'x' }
  ];
  studyLog = {
    '死者名義訴訟(訴訟係属前に死亡)': { history: ['2026-01-02', '2026-01-05'], subject: '民事訴訟法' },
    '共犯形式相互間の錯誤': { history: ['2026-01-02'], subject: '刑法' },
    '損害賠償の範囲の基準': { history: ['2026-02-01'], subject: '民法' },
    '<img src=x onerror=1>': { history: [], memorized: true },
    '訴えの利益': { history: ['2026-03-01'] }
  }; orphanEntryArchive = {}; dupArchiveList = [];`);
  const cands = t => o('(t => orphanFindCandidates(orphanBuildOldContents([t])[t], orphanBuildIndex(entries)))')(t);
  const c1 = cands('死者名義訴訟(訴訟係属前に死亡)');
  eq('論点名が少し違うだけの論証が一番上の候補（かっこの全角・半角は見ない）', c1[0] && c1[0].entry.title, '死者名義訴訟（訴訟係属前の死亡）');
  check('「かなり似ている」になる', c1[0].score >= o('ORPHAN_CAND_STRONG'), String(c1[0].score));
  check('「訴訟」だけが同じ論証は候補に出さない', !c1.some(c => c.entry.title === '訴えの利益'));
  check('科目が違う論証は、同じ科目の論証より下', c1.findIndex(c => c.entry.subject === '商法') !== 0);
  check('論点名が変わっていても、前の論点名の言葉が本文にあれば候補に出す', cands('共犯形式相互間の錯誤').some(c => c.entry.title === '共犯の錯誤'));
  eq('似ているものが無ければ候補を出さない', cands('<img src=x onerror=1>').length, 0);
  // 前の本文
  const olds = () => o('orphanBuildOldContents(findOrphanedStudyLogTitles())');
  eq('今ある論証の学習記録は対象にしない', Object.keys(olds()).includes('訴えの利益'), false);
  eq('残っていなければ本文は空・科目は学習記録から', [olds()['損害賠償の範囲の基準'].body, olds()['損害賠償の範囲の基準'].subject], ['', '民法']);
  const before = o('JSON.stringify([entries, studyLog])');
  const n = o('orphanFillFromEntries')([
    { title: '損害賠償の範囲の基準', subject: '民法', body: '特別の事情によって生じた損害は、予見できたときに賠償を請求できる。', bodyHtml: '<img src=x onerror=1>' },
    { title: '訴えの利益', body: '上書きしない' }, { title: '関係のない論証', body: 'y' }, null, { title: 3 }
  ]);
  eq('昔のファイルから、同じ論点名の本文だけを足す', [n, o('Object.keys(orphanEntryArchive)')], [1, ['損害賠償の範囲の基準']]);
  check('今の論証・学習記録は変わらない', o('JSON.stringify([entries, studyLog])') === before);
  check('ファイルの HTML は控えに入れない', !/onerror/.test(o('JSON.stringify(orphanEntryArchive)')));
  eq('一度分かった本文は、別のファイルで上書きしない', o('orphanFillFromEntries')([{ title: '損害賠償の範囲の基準', body: '別の本文' }]), 0);
  eq('本文が似ていれば、論点名が違っても候補の一番上', cands('損害賠償の範囲の基準')[0].entry.title, '416条の損害の範囲');
  o("dupArchiveList = [{ entry: { title: '共犯形式相互間の錯誤', body: '前の本文' }, deletedAt: '2026-01-01' }]");
  eq('重複チェックで消した論証からも本文を出す', olds()['共犯形式相互間の錯誤'].body, '前の本文');
  // 見比べる画面
  o("orphanTargetTitle = '死者名義訴訟（訴訟係属前の死亡）'; studyLog[orphanTargetTitle] = { history: ['2026-04-01'] }");
  const html = o("orphanCompareHtml(orphanBuildOldContents(['死者名義訴訟(訴訟係属前に死亡)'])['死者名義訴訟(訴訟係属前に死亡)'], [])");
  check('引き継いだあとの学習の回数を先に見せる', html.includes('学習 1回 → 3回'), html);
  check('今の論証の本文が出る・前の本文が無いときはそう書く', html.includes('当事者の確定の基準') && html.includes('本文はアプリに残っていません'));
  check('論点名の HTML は字として出す', !/<img/.test(o("orphanCompareHtml(orphanBuildOldContents(['<img src=x onerror=1>'])['<img src=x onerror=1>'], [])")));
  o("orphanOpenTitle = '共犯形式相互間の錯誤'; orphanSearchQuery = '急迫　侵害'");
  check('検索は本文の言葉でも見つかる（空白で区切った全部を含む）', /正当防衛/.test(o('orphanSearchResultsHtml()')) && !/共犯の錯誤/.test(o('orphanSearchResultsHtml()')));
  check('引き継ぐと回数が足され、一覧から消える', o("manualCarryOverStudyLog('死者名義訴訟(訴訟係属前に死亡)', orphanTargetTitle)") && o('studyLog[orphanTargetTitle].history.length') === 3 && !olds()['死者名義訴訟(訴訟係属前に死亡)']);
  check('sw.js・index.html に orphan-log.js がある', /js\/orphan-log\.js/.test(read('sw.js')) && /js\/orphan-log\.js/.test(read('index.html')));
}

// 新しいセッションが最初に読む文書を、軽いままに保つ（2026-12-02 ユーザーの指示。Hub と同じ決まり）
// 引き継ぎメモは「今」だけ（済んだことは docs/history/ へ）・設計は CLAUDE.md の目次から要る節だけ読む
console.log('\n■ 最初に読む文書の字数（CLAUDE.md・引き継ぎメモ）');
{
  const chars = rel => Array.from(read(rel)).length;
  const claudeMd = read('CLAUDE.md'), design = read('docs/DESIGN.md');
  check('CLAUDE.md は 3,000字まで（今 ' + chars('CLAUDE.md') + '字）', chars('CLAUDE.md') <= 3000);
  check('引き継ぎメモは 8,000字まで（今 ' + chars('docs/HANDOFF.md') + '字。済んだことは docs/history/ へ）', chars('docs/HANDOFF.md') <= 8000);
  check('CLAUDE.md は、設計を @ で取り込まない', !/^@/m.test(claudeMd));
  const nums = (design.match(/^## (\d+)\. /gm) || []).map(h => h.match(/\d+/)[0]);
  check('設計に節の番号がある', nums.length > 0);
  for (const n of nums) check('CLAUDE.md の設計の目次に ' + n + ' 節がある', new RegExp('^- ' + n + '\\. ', 'm').test(claudeMd));
}

runAsyncChecks().catch(e => check('非同期のチェックを実行できる', false, e && e.stack)).then(() => {
  console.log('');
  if (failures > 0) {
    console.log('❌ ' + failures + '件のチェックが失敗しました');
    process.exit(1);
  }
  console.log('🎉 全チェック合格');
});
