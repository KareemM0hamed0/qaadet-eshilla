// Local server: node server.js  →  http://localhost:3000
// No dependencies. On Vercel, index.html is served statically and
// api/game.js runs as a serverless function instead of this file.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const gameHandler = require('./api/game.js');

const PORT = process.env.PORT || 3000;
const indexHtml = path.join(__dirname, 'index.html');

http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/api/game') return gameHandler(req, res);
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(indexHtml).pipe(res);
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('مش موجود');
}).listen(PORT, () => console.log('قعدة الشلة شغالة على http://localhost:' + PORT));
