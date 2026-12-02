#!/usr/bin/env node
// ローカル確認用の静的サーバー（GitHub Pages と同じ /ronsho-app/ の下で配信する）
//
//   node tools/dev-server/serve.js            → http://localhost:8080/ronsho-app/
//   PORT=9000 node tools/dev-server/serve.js  → ポートを変える
//
// - localhost は「安全な場所」扱いなので、Service Worker（オフライン動作）も本番と同じく動く。
// - 本番と同じ /ronsho-app/ の下に置くことで、sw.js の範囲・相対パス・manifest の start_url が本番と揃う。
// - 変更がすぐ見えるよう、ブラウザのキャッシュは使わせない（no-cache）。Service Worker のキャッシュは本番どおり効く。
// - 外部のパッケージは使わない（Node だけで動く）。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const BASE = '/ronsho-app/';
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
};

function send(res, status, body, headers) {
  res.writeHead(status, Object.assign({ 'Cache-Control': 'no-cache' }, headers || {}));
  res.end(body);
}

function createServer() {
  return http.createServer((req, res) => {
    let urlPath;
    try {
      urlPath = decodeURIComponent((req.url || '/').split('?')[0].split('#')[0]);
    } catch (e) {
      return send(res, 400, 'Bad Request');
    }
    if (urlPath === '/' || urlPath === '/ronsho-app') {
      return send(res, 302, '', { Location: BASE });
    }
    if (!urlPath.startsWith(BASE)) return send(res, 404, 'Not Found');

    let rel = urlPath.slice(BASE.length);
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(ROOT, rel);
    // リポジトリの外・隠しファイル（.git など）は出さない
    if (!file.startsWith(ROOT + path.sep) || rel.split('/').some((p) => p.startsWith('.'))) {
      return send(res, 404, 'Not Found');
    }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, 'Not Found');
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  });
}

if (require.main === module) {
  createServer().listen(PORT, HOST, () => {
    console.log(`論証集アプリ: http://localhost:${PORT}${BASE}  （止めるには Ctrl+C）`);
  });
}

module.exports = { createServer, BASE };
