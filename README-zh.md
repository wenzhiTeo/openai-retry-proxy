<div align="center">

# openai-retry-proxy

**零依赖本地 HTTP/SSE 限流重试代理（OpenAI 兼容 API）** —— 夹在客户端与上游模型接口之间，正常请求原样透传，上游返回 `429` 限流时自动执行带抖动的指数退避重试，**客户端始终只看到最终的 `200` 成功流**，避免 AI 编程任务中途因限流被中断。

[English](README.md) · [中文文档](README-zh.md)

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square&logo=node.js&logoColor=white)](#快速开始)
[![Dependencies](https://img.shields.io/badge/dependencies-0-15803d?style=flat-square)](#设计亮点)
[![Protocol](https://img.shields.io/badge/HTTP%20%2F%20SSE-Streaming-2563eb?style=flat-square)](#工作原理)
[![License](https://img.shields.io/github/license/wenzhiTeo/openai-retry-proxy?style=flat-square)](LICENSE)

</div>

---

## 设计亮点

- **零第三方依赖**：仅使用 Node.js 标准库（约 210 行代码），可直接审计运行。
- **静默吸收 `429` 限流**：在首字节发出前于代理侧自动按 `min(base * 2^n, max) + rand(0..1000ms)` 退避重试，客户端任务不中断。
- **低延迟流式体验**：上下游连接均关闭 Nagle 算法（`setNoDelay(true)`）避免 SSE 小包卡顿，并启用 `keepAlive` 连接池复用 TLS 握手。
- **非限流错误快速透传**：`400`/`401`/`404`/`5xx` 不做无效重试直接原样返回；上游连接或首字节超时返回 `504`，超过 `max_retry_ms` 兜底上限返回 `502`。
- **不存储 API Key**：原样透传客户端传入的 `Authorization: Bearer ...` 请求头。

---

## 工作原理

```mermaid
sequenceDiagram
    participant C as 客户端 (CodeBuddy / CLI / IDE)
    participant P as openai-retry-proxy (127.0.0.1:8787)
    participant U as 上游 OpenAI 兼容模型 API

    C->>P: POST /v1/chat/completions
    loop 上游返回 429（未超 max_retry_ms）
        P->>U: 透传请求与 Authorization 头
        U-->>P: HTTP 429 限流
        Note over P: 释放响应体，带随机抖动指数退避等待
    end
    P->>U: 自动重试
    alt 上游返回 200 OK
        U-->>P: 200 + SSE 流式响应
        P-->>C: 原样实时转发 SSE（TCP_NODELAY）
    else 非 429 错误 (400 / 401 / 404 / 5xx)
        U-->>P: 真实错误状态与内容
        P-->>C: 不重试，原样透传给客户端
    end
```

### 运行日志示例

```text
[openai-retry-proxy] listening http://127.0.0.1:8787
[openai-retry-proxy] upstream: https://api.example.com/v1/chat/completions
[openai-retry-proxy] attempt 0 上游 429 限流, 2s 后重试
[openai-retry-proxy] attempt 1 上游 429 限流, 3s 后重试
[openai-retry-proxy] 流式转发完成 (attempt 2, 6420ms)
```

---

## 快速开始

### 1. 克隆并配置

```bash
git clone https://github.com/wenzhiTeo/openai-retry-proxy.git ~/openai-retry-proxy
cd ~/openai-retry-proxy
cp config.example.json config.json
```

编辑 `config.json`，将 `upstream_url` 替换为真实的上游模型 endpoint（以 `/chat/completions` 结尾，`config.json` 已在 `.gitignore` 中忽略）。

### 2. 启动代理

```bash
./start.sh
# 也可用环境变量临时覆盖单个字段：
PORT=9999 ./start.sh
```

### 3. 配置客户端（以 CodeBuddy 为例）

编辑 `~/.codebuddy/models.json`（没有就新建），将模型 `url` 指向本地代理：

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

其他任何 OpenAI 兼容客户端（Cursor、CLI 工具、`curl` 等）同理，只需把请求地址改为 `http://127.0.0.1:8787/v1/chat/completions`。

---

## 配置参数

优先级：**环境变量 > `config.json` > 内置默认值**。

| `config.json` 字段 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `upstream_url` | `UPSTREAM_URL` | 必填 | 上游真实 `/chat/completions` endpoint |
| `port` | `PORT` | `8787` | 代理监听端口 |
| `host` | `HOST` | `127.0.0.1` | 代理监听地址 |
| `max_retry_ms` | `MAX_RETRY_MS` | `1800000`（30 分钟） | 单请求限流兜底上限，超时后返回 `502` |
| `base_backoff_ms` | `BASE_BACKOFF_MS` | `1000`（1 秒） | 首次退避时间 |
| `max_backoff_ms` | `MAX_BACKOFF_MS` | `5000`（5 秒） | 单次退避上限（另叠加 0~1s 随机抖动） |
| `first_byte_timeout_ms` | `FIRST_BYTE_TIMEOUT_MS` | `600000`（10 分钟） | 等待上游首字节超时（超时返回 `504`） |

---

## 重要限制

- **流式中途断流不可重试**：重试仅发生在首个 SSE chunk 下发之前；一旦开始转发流，中途上游断流只能按流式协议断开（好在限流几乎都发生在首字节前）。
- **总等待上限 30 分钟（`max_retry_ms`）**：避免代理无限等待触发客户端自身超时，超过上限后返回 `502` 提示手动重试。

---

## 后台常驻

```bash
nohup node ~/openai-retry-proxy/server.js \
  > ~/openai-retry-proxy.log 2>&1 &
```

查看日志：`tail -f ~/openai-retry-proxy.log`。

---

## 开源协议

[MIT](LICENSE)
