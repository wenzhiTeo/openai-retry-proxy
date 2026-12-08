# openai-retry-proxy

> **Summary:** Zero-dependency local HTTP/SSE proxy for OpenAI-compatible APIs that absorbs HTTP 429 rate limits via automatic exponential-backoff retries before streaming starts, keeping long-running AI coding sessions uninterrupted.

OpenAI 兼容 API 的限流重试代理。任何客户端都适用——夹在客户端与上游模型 API 之间, 正常时只是透传; 上游限流 (429) 时代理自己指数退避重试, **客户端永远只看到最终的成功响应**, 任务不中断, 等价于无限自动重试。典型场景: 配合 CodeBuddy, 避免写代码中途因上游限流被停。

## 原理

```
客户端(CodeBuddy 等) → openai-retry-proxy(127.0.0.1:8787) → 上游真实模型 API
                          ↑
                   429? 代理自己退避重试, 不返回给客户端
                   200 + 流? 原样 SSE 转发给客户端
```

客户端不参与重试, 只看到 200 + 合法 SSE 流。重试逻辑全在代理里。

## 用法

以下以 CodeBuddy 为例; 其他 OpenAI 兼容客户端同理——只要能把请求 url 指向代理即可。

### 1. 配置

```bash
cd ~/openai-retry-proxy
cp config.example.json config.json
```

编辑 `config.json`, 把 `upstream_url` 换成你真实接入的模型 endpoint (OpenAI 兼容, 以 `/chat/completions` 结尾)。`config.json` 在 `.gitignore` 里, 不会提交。

### 2. 启动代理

```bash
./start.sh
```

### 3. 配置 models.json

编辑 `~/.codebuddy/models.json` (没有就新建):

```json
{
  "models": [
    {
      "id": "gpt-4o",
      "name": "GPT-4o (via openai-retry-proxy)",
      "vendor": "openai",
      "apiKey": "sk-你的真实key",
      "url": "http://127.0.0.1:8787/v1/chat/completions",
      "supportsToolCall": true,
      "supportsImages": true,
      "maxInputTokens": 128000,
      "maxOutputTokens": 8192
    }
  ],
  "availableModels": ["gpt-4o"]
}
```

`apiKey` 写真实 key — CodeBuddy 会以 `Authorization: Bearer xxx` 头传给代理, 代理透传给上游。代理本身不存 key。

### 4. 在 CodeBuddy 选这个模型, 正常用

## 配置

所有参数都在 `config.json` (复制自 `config.example.json`)。也可用环境变量临时覆盖单个字段, 优先级: 环境变量 > config.json > 内置默认值。

| config.json 字段 | 环境变量 | 默认 | 说明 |
|------|------|------|------|
| `upstream_url` | `UPSTREAM_URL` | 必填 | 上游真实 endpoint |
| `port` | `PORT` | 8787 | 代理监听端口 |
| `host` | `HOST` | 127.0.0.1 | 代理监听地址 |
| `max_retry_ms` | `MAX_RETRY_MS` | 1800000 | 单请求限流兜底上限 (30 分钟), 超了放 502 让你手动重试 |
| `base_backoff_ms` | `BASE_BACKOFF_MS` | 1000 | 首次退避 |
| `max_backoff_ms` | `MAX_BACKOFF_MS` | 5000 | 单次退避上限 |
| `first_byte_timeout_ms` | `FIRST_BYTE_TIMEOUT_MS` | 600000 | 等上游首字节超时 (10 分钟) |

## 重要限制

- **流式中途断了不能重试**。重试只在首个 chunk 之前做 — 上游 429 时还没开始给客户端发数据, 代理可以反复重试; 一旦开始转发 SSE, 中途上游断流就只能让流断掉。这是流式协议固有限制, 没法绕。好在限流几乎都挡在首 chunk 之前。
- **总等待上限 30 分钟** (`max_retry_ms`)。超过后放 502 给客户端, 任务中断, 手动点一次重试即可。设这个上限是因为客户端自己有请求超时, 代理无限等会被客户端先超时。

## 后台常驻

```bash
nohup node ~/openai-retry-proxy/server.js \
  > ~/openai-retry-proxy.log 2>&1 &
```

日志看 `~/openai-retry-proxy.log`。