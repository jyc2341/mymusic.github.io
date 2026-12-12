/**
 * 云仓 OAuth 中转服务（Node.js）
 *
 * 作用：把 App 传来的 code 加上 client_secret 去云仓换 token，
 *      再把 token 返回给 App。client_secret 只存在这个文件所在的环境里。
 *
 * 部署到 workbuddy 云沙箱 / 任意 Node 平台即可。
 * 启动：node server.js
 */

const http = require('http');
const https = require('https');

/* ===== 配置：优先读环境变量，没有就用下面的默认值 ===== */
const PORT = process.env.PORT || 3000;

const YC_BASE = 'https://a8c25b8d11c95fd1e.app.workbuddy.host';
const YC_SHARECODE = 'FKGGNLYUEZ';

// ⚠️ 这两个不要写死在代码里，请在部署平台的环境变量里配置：
//    YC_CLIENT_ID      = ycli_xxx
//    YC_CLIENT_SECRET  = ycsec_xxx
const CLIENT_ID = process.env.YC_CLIENT_ID || '';
const CLIENT_SECRET = process.env.YC_CLIENT_SECRET || '';

/* ===== 工具：发 HTTPS 请求 ===== */
function postJSON(url, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const u = new URL(url);

    const req = https.request(
      {
        hostname: u.hostname,
        port: 443,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data)
        }
      },
      (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(buf); } catch (e) {}
          resolve({ status: res.statusCode, body: json, raw: buf });
        });
      }
    );

    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

/* ===== HTTP 服务 ===== */
const server = http.createServer(async (req, res) => {
  // 允许 App 跨域调用
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // 健康检查
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true,
      configured: !!(CLIENT_ID && CLIENT_SECRET)
    }));
  }

  // 换 token
  if (req.method === 'POST' && req.url === '/oauth/token') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) {}

      const code = body.code;
      const redirectUri = body.redirect_uri || '';

      if (!code) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'missing code' }));
      }

      if (!CLIENT_ID || !CLIENT_SECRET) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: 'server_not_configured',
          message: '请在环境变量里配置 YC_CLIENT_ID 和 YC_CLIENT_SECRET'
        }));
      }

      try {
        const r = await postJSON(
          `${YC_BASE}/oauth/token?sharecode=${encodeURIComponent(YC_SHARECODE)}`,
          {
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
            client_id: CLIENT_ID,
            client_secret: CLIENT_SECRET
          }
        );

        if (r.status !== 200 || !r.body || !r.body.access_token) {
          res.writeHead(r.status || 500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(r.body || { error: 'exchange_failed' }));
        }

        // 只回传 App 需要的字段
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          access_token: r.body.access_token,
          token_type: r.body.token_type || 'Bearer',
          expires_in: r.body.expires_in,
          user: r.body.user
        }));
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: 'upstream_error',
          message: String(err && err.message || err)
        }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});

server.listen(PORT, () => {
  console.log('云仓 OAuth 中转服务已启动：http://localhost:' + PORT);
  console.log('  GET  /health       健康检查');
  console.log('  POST /oauth/token  用 code 换 token');
  if (!CLIENT_ID || !CLIENT_SECRET) {
    console.log('⚠️  尚未配置 YC_CLIENT_ID / YC_CLIENT_SECRET 环境变量');
  }
});
