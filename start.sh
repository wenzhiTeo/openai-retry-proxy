#!/usr/bin/env bash
# 启动 openai-retry-proxy。上游地址等配置在 config.json (cp config.example.json config.json)。
# 临时覆盖单个字段可用环境变量, 如 PORT=9999 ./start.sh
set -e
cd "$(dirname "$0")"

exec node server.js