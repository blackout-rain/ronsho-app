#!/usr/bin/env node
// iPad シミュレータのテスト用サーバー。ふつうの dev-server に、次の2つを足す（配信するときだけ。元のファイルは変えない）。
//   1. ページに小さな見張りを入れ、タブの位置・スクロール・開いている画面を 0.5 秒ごとに知らせてもらい、<out>/page.json に書く
//      （Apple の操作テストは、ホーム画面アプリの中のボタンを見つけられない回があるため、ページ自身に聞く）
//   2. 画面を歩くペットを隠す（タブに重なると、押すのも測るのもじゃまになる）
//   node tools/ios-sim/site.js <配信するフォルダ> <out>
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(process.argv[2] || '.');
const out = path.resolve(process.argv[3] || 'out');
const { createServer, BASE } = require(path.join(root, 'tools', 'dev-server', 'serve.js'));
const inner = createServer();

const PROBE = `<style>#deskPet, .deskPetHeart, .deskPetBubble { display: none !important; }</style>
<script>
if (navigator.standalone) setInterval(() => {
  const rect = (p) => { const r = document.querySelector('.tabBtn[data-page="' + p + '"]').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; };
  const active = document.querySelector('.page.active');
  fetch('${BASE}__sim', { method: 'POST', body: JSON.stringify({ scroll: window.scrollY, page: active ? active.id : '', offset: screen.height - innerHeight,
    row1: rect('entryListPage'), row2: rect('pastExamPage'), other: rect('settingsPage') }) }).catch(() => {});
}, 500);
</script>
</body>`;

http.createServer((req, res) => {
  const p = (req.url || '').split('?')[0];
  if (req.method === 'POST' && p === BASE + '__sim') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      // 読む側が書きかけを読まないよう、別の名前で書いてから置きかえる
      fs.writeFileSync(path.join(out, 'page.json.tmp'), body);
      fs.renameSync(path.join(out, 'page.json.tmp'), path.join(out, 'page.json'));
      res.writeHead(204); res.end();
    });
    return;
  }
  if (req.method === 'GET' && (p === BASE || p === BASE + 'index.html')) {
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const at = html.lastIndexOf('</body>');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(html.slice(0, at) + PROBE + html.slice(at + '</body>'.length));
    return;
  }
  inner.emit('request', req, res);
}).listen(Number(process.env.PORT) || 8080, '127.0.0.1');
