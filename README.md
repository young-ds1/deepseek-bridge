# DeepSeek Bridge

> Cascade 的前身——DeepSeek → Codex CLI 协议翻译原型

DeepSeek Bridge 是 [Cascade](https://github.com/young-ds1/cascade) 项目的前身原型。一个轻量级的 HTTP + WebSocket 代理服务器，将 OpenAI Responses API 翻译为 DeepSeek Chat Completions API。

**Cascade 已全面取代本项目。** 如需多供应商支持、管理面板、中文文档，请使用 Cascade。

## 历史

2025年5月，为了在 Codex CLI 上使用 DeepSeek V4 Pro，写了一个 382 行的 `ds-proxy.mjs`。它做三件事：
1. WebSocket RFC 6455 帧解码/编码
2. Responses API → Chat Completions 协议翻译
3. 推理过程保活（WebSocket ping 心跳）

跑通之后，加了多供应商支持、Admin API、配置热加载，演进成现在看到的 337 行版本。

再后来，需求超出了单文件的承载范围——需要4个国产模型、4个编程工具、管理面板。于是拆成了 Cascade。

## 运行

```bash
export DEEPSEEK_API_KEY=sk-xxx
node server/proxy.mjs
# → ws://127.0.0.1:8765 | Admin: http://127.0.0.1:8765/admin
```

## 和 Cascade 的区别

| | DeepSeek Bridge | Cascade |
|--|----------------|---------|
| 供应商 | 2 (DeepSeek, OpenAI) | 4 (DeepSeek, Qwen, Kimi, GLM) |
| 管理面板 | 无 | 4 标签页 SPA |
| 架构 | 单文件 | 模块化 (6 个 lib) |
| 文档 | 无 | 中英文 README + 安装 + 工具指南 |
| 测试 | 无 | 22 单元 + 8 烟雾 |
| 状态 | 归档 | 活跃开发 |

## License

MIT
