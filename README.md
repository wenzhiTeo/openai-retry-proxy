<div align="center">

# openai-retry-proxy

**Zero-dependency local HTTP/SSE proxy for OpenAI-compatible APIs** that absorbs upstream HTTP `429` rate limits via automatic jittered exponential-backoff retries before streaming begins — keeping long-running AI coding sessions uninterrupted.

[English](README.md) · [中文文档](README-zh.md)

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square&logo=node.js&logoColor=white)](#quick-start)
[![Dependencies](https://img.shields.io/badge/dependencies-0-15803d?style=flat-square)](#why-openai-retry-proxy)
[![Protocol](https://img.shields.io/badge/HTTP%20%2F%20SSE-Streaming-2563eb?style=flat-square)](#how-it-works)
[![License](https://img.shields.io/github/license/wenzhiTeo/openai-retry-proxy?style=flat-square)](LICENSE)

</div>

---

## Why openai-retry-proxy?

Many AI coding assistants (such as CodeBuddy, Cursor, or custom CLI agents) abort an entire multi-step task when the upstream OpenAI-compatible API momentarily returns `429 Too Many Requests`.

`openai-retry-proxy` sits transparently on `127.0.0.1:8787` between your client and the real endpoint:

- **Zero third-party dependencies**: Pure Node.js standard library (`http`, `https`, `fs`, `path`, `url`) in ~210 lines of auditable JavaScript.
- **Transparent `429` absorption**: Retries automatically with jittered exponential backoff (`min(base * 2^n, max) + rand(0..1000ms)`) while holding the client connection cleanly until the first `200` arrives.
- **Stutter-free SSE streaming**: Disables Nagle's algorithm (`setNoDelay(true)`) on both client and upstream sockets and reuses upstream TLS connections via `http.Agent({ keepAlive: true, maxSockets: 16 })`.
- **Fail-fast on non-rate-limit errors**: Immediately passes through `400`/`401`/`404`/`5xx` responses without futile retries; returns `504` on upstream connect/TTFB timeout and `502` if `max_retry_ms` is exhausted.
- **Zero credential storage**: Forwards your client's `Authorization: Bearer ...` header untouched; the proxy never stores API keys.

---

## How It Works

```mermaid
sequenceDiagram
    participant C as Client (CodeBuddy / CLI / IDE)
    participant P as openai-retry-proxy (127.0.0.1:8787)
    participant U as Upstream OpenAI-Compatible API

    C->>P: POST /v1/chat/completions
    loop While upstream returns 429 (up to max_retry_ms)
        P->>U: Forward request + Authorization header
        U-->>P: HTTP 429 Too Many Requests
        Note over P: Discard body, sleep jittered exponential backoff
    end
    P->>U: Retry request
    alt Upstream returns 200 OK
        U-->>P: 200 + SSE token stream
        P-->>C: Pipe 200 + SSE stream directly (TCP_NODELAY)
    else Non-429 error (400 / 401 / 404 / 5xx)
        U-->>P: Error status + body
        P-->>C: Pass through verbatim without retry
    end
```

### Example Proxy Logs

```text
[openai-retry-proxy] listening http://127.0.0.1:8787
[openai-retry-proxy] upstream: https://api.example.com/v1/chat/completions
[openai-retry-proxy] attempt 0 上游 429 限流, 2s 后重试
[openai-retry-proxy] attempt 1 上游 429 限流, 3s 后重试
[openai-retry-proxy] 流式转发完成 (attempt 2, 6420ms)
```

---

## Quick Start

### 1. Clone & Configure

```bash
git clone https://github.com/wenzhiTeo/openai-retry-proxy.git ~/openai-retry-proxy
cd ~/openai-retry-proxy
cp config.example.json config.json
```

Edit `config.json` and set `upstream_url` to your real OpenAI-compatible `/chat/completions` endpoint (`config.json` is gitignored):

```json
{
  "upstream_url": "https://api.example.com/v1/chat/completions",
  "port": 8787,
  "host": "127.0.0.1",
  "max_retry_ms": 1800000,
  "base_backoff_ms": 1000,
  "max_backoff_ms": 5000,
  "first_byte_timeout_ms": 600000
}
```

### 2. Start the Proxy

```bash
./start.sh
# Or override any setting inline via environment variables:
PORT=9999 UPSTREAM_URL="https://api.example.com/v1/chat/completions" ./start.sh
```

### 3. Point Your Client to the Local Proxy

Any OpenAI-compatible client works — simply point its chat completions URL to `http://127.0.0.1:8787/v1/chat/completions`:

**Example — CodeBuddy (`~/.codebuddy/models.json`)**:

```json
{
  "models": [
    {
      "id": "gpt-4o",
      "name": "GPT-4o (via openai-retry-proxy)",
      "vendor": "openai",
      "apiKey": "sk-your-real-key",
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

**Example — `curl` sanity test**:

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-your-real-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","stream":true,"messages":[{"role":"user","content":"Hello"}]}'
```

---

## Configuration

Precedence: **Environment Variable > `config.json` > Built-in Default**.

| `config.json` Key | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `upstream_url` | `UPSTREAM_URL` | *(required)* | Target OpenAI-compatible `/chat/completions` endpoint |
| `port` | `PORT` | `8787` | Local listening port |
| `host` | `HOST` | `127.0.0.1` | Local bind address |
| `max_retry_ms` | `MAX_RETRY_MS` | `1800000` (30 min) | Max cumulative retry duration before returning `502` |
| `base_backoff_ms` | `BASE_BACKOFF_MS` | `1000` (1 s) | Initial exponential backoff delay |
| `max_backoff_ms` | `MAX_BACKOFF_MS` | `5000` (5 s) | Per-attempt backoff ceiling (+ up to 1s random jitter) |
| `first_byte_timeout_ms` | `FIRST_BYTE_TIMEOUT_MS` | `600000` (10 min) | Timeout waiting for upstream response headers (`504` on expiry) |

---

## Known Limitations

- **No mid-stream retries**: Retries happen only before the first SSE chunk is forwarded. Once HTTP `200` streaming starts, an upstream mid-stream drop cannot be seamlessly resumed (inherent to SSE). In practice, rate limits occur before the first byte.
- **30-minute retry budget (`max_retry_ms`)**: Prevents hanging indefinitely past client-side HTTP timeouts; returns a clear `502` JSON error when exceeded.

---

## Running in the Background

```bash
nohup node ~/openai-retry-proxy/server.js \
  > ~/openai-retry-proxy.log 2>&1 &
```

Tail logs with `tail -f ~/openai-retry-proxy.log`.

---

## License

[MIT](LICENSE)
