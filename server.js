#!/usr/bin/env node
/**
 * openai-retry-proxy — OpenAI 兼容 API 的限流重试代理
 * 任何客户端都适用: 代理夹在客户端与上游模型 API 之间,
 * 正常时只是透传; 上游限流(429)时代理自己指数退避重试,
 * 客户端永远只看到最终的成功响应, 任务不中断。
 * 典型场景: 配合 CodeBuddy, 避免写代码中途因上游限流被停。
 *
 * 用法:
 *   cp config.example.json config.json  # 填入真实 upstream_url
 *   ./start.sh
 *   然后把客户端的请求 url 指向 http://127.0.0.1:8787/v1/chat/completions
 *
 * 配置优先级: 环境变量 > config.json > 内置默认值
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// ---- 读配置文件 ----
const cfgPath = path.join(__dirname, 'config.json');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) { /* 无 config.json, 走环境变量/默认值 */ }

// 优先级: 环境变量 > config.json > 内置默认值
const pick = (envKey, cfgKey, def) => {
  if (process.env[envKey] !== undefined) return process.env[envKey];
  if (cfg[cfgKey] !== undefined) return cfg[cfgKey];
  return def;
};

const UPSTREAM = pick('UPSTREAM_URL', 'upstream_url', '');
if (!UPSTREAM) {
  console.error('[openai-retry-proxy] 未配置 upstream_url。请 cp config.example.json config.json 并填入真实上游 endpoint, 或设 UPSTREAM_URL 环境变量。');
  process.exit(1);
}

const PORT = parseInt(pick('PORT', 'port', '8787'), 10);
const HOST = pick('HOST', 'host', '127.0.0.1');
const MAX_RETRY_MS = parseInt(pick('MAX_RETRY_MS', 'max_retry_ms', 30 * 60 * 1000), 10);
const BASE_BACKOFF = parseInt(pick('BASE_BACKOFF_MS', 'base_backoff_ms', 1000), 10);
const MAX_BACKOFF = parseInt(pick('MAX_BACKOFF_MS', 'max_backoff_ms', 5000), 10);
const FIRST_BYTE_TIMEOUT = parseInt(pick('FIRST_BYTE_TIMEOUT_MS', 'first_byte_timeout_ms', 10 * 60 * 1000), 10);

const upstream = new URL(UPSTREAM);
const upMod = upstream.protocol === 'https:' ? https : http;
const upPort = upstream.port || (upstream.protocol === 'https:' ? 443 : 80);

// 连接复用: 省掉每次 TLS 握手, 降低首字节延迟
const upAgent = new upMod.Agent({ keepAlive: true, maxSockets: 16 });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const backoff = n => Math.min(BASE_BACKOFF * 2 ** n, MAX_BACKOFF) + Math.random() * 1000;

// 只重试 429 限流。超时/5xx/其他错误直接透传给客户端, 不重试
const retryable = s => s === 429;

function requestUpstream(headers, body) {
  return new Promise((resolve, reject) => {
    const req = upMod.request(
      {
        method: 'POST',
        hostname: upstream.hostname,
        port: upPort,
        path: upstream.pathname + upstream.search,
        headers,
        agent: upAgent,
      },
      resp => {
        req.setTimeout(0); // 拿到响应头后清掉 timeout, 让流式数据慢慢来
        req.setNoDelay(true); // 关 Nagle, SSE 小包立即发送不攒包
        resolve(resp);
      },
    );
    req.on('error', reject);
    req.setTimeout(FIRST_BYTE_TIMEOUT, () => req.destroy(new Error(`上游首字节超时 ${FIRST_BYTE_TIMEOUT / 1000}s`)));
    req.end(body);
  });
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', c => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function pickHeaders(src) {
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    const lk = k.toLowerCase();
    // 跳过 hop-by-hop / 让 Node 自己算的
    if (lk === 'transfer-encoding' || lk === 'connection' || lk === 'keep-alive') continue;
    out[k] = v;
  }
  return out;
}

async function handleChat(req, res) {
  // 关 Nagle: 流式 token 都是小包, 攒包会让 CodeBuddy 体感一卡一卡
  req.socket.setNoDelay(true);
  res.socket.setNoDelay(true);

  const body = await readAll(req);

  // 转发所有原始 header, 只排除 hop-by-hop 和让 Node 自己算的
  const upHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'content-length' || lk === 'connection' ||
        lk === 'keep-alive' || lk === 'transfer-encoding' || lk === 'upgrade' ||
        lk === 'proxy-connection' || lk === 'proxy-authorization' || lk === 'proxy-authenticate' ||
        lk === 'te' || lk === 'trailers') continue;
    upHeaders[k] = v;
  }
  upHeaders['Content-Length'] = Buffer.byteLength(body);
  upHeaders['Host'] = upstream.host; // 指向上游域名, 不是 127.0.0.1

  const startedAt = Date.now();
  let attempt = 0;

  while (true) {
    if (Date.now() - startedAt > MAX_RETRY_MS) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `openai-retry-proxy: 上游持续限流 ${Math.round(MAX_RETRY_MS / 1000)}s 仍未成功, 已放弃。手动重试一次。`,
              type: 'proxy_give_up',
            },
          }),
        );
      }
      return;
    }

    let upRes;
    try {
      upRes = await requestUpstream(upHeaders, body);
    } catch (e) {
      // 超时/连接错误 — 不重试, 直接放真实错误给 CodeBuddy
      console.error(`[openai-retry-proxy] 上游连接失败: ${e.message} → 透传给 CodeBuddy`);
      if (!res.headersSent) {
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            message: `openai-retry-proxy: 上游连接失败 (${e.message}), 不重试`,
            type: 'upstream_connect_error',
          },
        }));
      }
      return;
    }

    const status = upRes.statusCode;

    if (status === 200) {
      // 成功 — 原样转发流式响应
      res.writeHead(200, pickHeaders(upRes.headers));
      upRes.pipe(res);
      upRes.on('end', () => console.log(`[openai-retry-proxy] 流式转发完成 (attempt ${attempt}, ${Date.now() - startedAt}ms)`));
      return;
    }

    if (retryable(status)) {
      // 限流 — 不向 CodeBuddy 写任何东西, 自己退避重试
      const wait = Math.round(backoff(attempt) / 1000);
      console.error(`[openai-retry-proxy] attempt ${attempt} 上游 ${status} 限流, ${wait}s 后重试`);
      upRes.resume(); // 读完丢弃响应体, 释放连接
      await sleep(backoff(attempt++));
      continue;
    }

    // 401/400/404 等 — 重试无意义, 透传给 CodeBuddy
    const errBody = await readAll(upRes);
    res.writeHead(status, pickHeaders(upRes.headers));
    res.end(errBody);
    console.error(`[openai-retry-proxy] 上游 ${status} 非限流错误, 已透传`);
    return;
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    handleChat(req, res).catch(e => {
      console.error('[openai-retry-proxy] 未捕获:', e);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'proxy internal error: ' + e.message } }));
      }
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(PORT, HOST, () => {
  console.log(`[openai-retry-proxy] listening http://${HOST}:${PORT}`);
  console.log(`[openai-retry-proxy] upstream: ${UPSTREAM}`);
  console.log(`[openai-retry-proxy] models.json url -> http://${HOST}:${PORT}/v1/chat/completions`);
  console.log(`[openai-retry-proxy] 限流兜底上限 ${MAX_RETRY_MS / 1000}s, 退避 ${BASE_BACKOFF}ms~${MAX_BACKOFF}ms, 首字节超时 ${FIRST_BYTE_TIMEOUT / 1000}s`);
  console.log('[openai-retry-proxy] Ctrl+C 退出');
});