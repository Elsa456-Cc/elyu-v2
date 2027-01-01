# ELYU 功能演示 / Feature demonstrations

[中文首页](../README.md) · [English README](../README.en.md) · [部署教程 / Deployment](DEPLOYMENT.md) · [English below](#english)

**B12 / 3.8.0 | 本机实跑，不需要模型 API 密钥。** 这里使用真实后端入口与合成测试数据，不是动画模拟界面，也不调用付费模型。

![本机测试输出回放 / Local test-output replay](assets/local-demo.gif)

上图按实际本机测试节选做动画回放，不是实时录屏。

## 1. 一张图看懂核心对话链路

```mermaid
flowchart LR
    A["本机客户端"] --> B["账户 / 设备 / 窗口授权"]
    B --> C["明确选择的聊天入口"]
    C --> D["模拟或显式模型调用"]
    D --> E["流式回复"]
    D --> F["独立 DeepSeek 路径: 预算 / 回执"]
    F --> G["原编号查询 / 去重"]
```

健康服务、传统 HTTP 兼容、模拟聊天及有限 DeepSeek 联调入口是独立模式，数据和权限不得混用。图中的预算回执仅描述独立 DeepSeek 路径。

## 2. 直接跑功能

从仓库根目录开始；环境准备见[部署教程](DEPLOYMENT.md)。端口 8787、5173 应空闲。Python 脚本依赖 pexpect，接口文档检查依赖 jsonschema。

| 想看什么 | 执行命令 | 会验证什么 |
|---|---|---|
| 登录与恢复 | `python3 terminal-test.py` | 临时账户认领、恢复码确认、恢复、重新登录 |
| 文本流与撤权 | `python3 api-test.py` | 模拟文本流、设备证明、续期、取消、注销、代理重启 |
| 费用回执与重复拦截 | `python3 deepseek-test.py` | 合成上游一次派发、估算结算、重启后原编号查询、不重复调用 |
| 记忆归档 | `node examples/archive.mjs` | 合成消息与记忆的离线导出、导入及合并 |
| 接口自检 | `python3 check-docs.py` | OpenAPI 7 条路径、25 个 schema 组件与引用 |
| 主测试 | `(cd backend && npm test)` | 本地后端专项测试集合 |
| 认知专项 | `(cd backend && node --require ./test/local-only.cjs --test server/cognition/test/*.test.mjs)` | 认知服务与互动观察 |

这些测试不读取你的真实数据，Python 联调脚本用临时 HOME、测试凭据和回环连接；DeepSeek 脚本带测试上游。不要把测试脚本改指向真实服务。

## 3. 本次实跑输出（节选）

Linux / Node.js v24.24.0，2026-12-28。以下来自公开 B12 源码中现有脚本的实际执行，省略重复行：

**模拟文本流与设备权限**

```text
init and confirmation OK
direct client
five preflights OK
account only: no chat OK
lease OK
renew OK
v1 SSE OK
SSE complete
client abort OK
logout during stream OK
proxy after restart
...
```

**费用回执、重启与防重复派发（模拟供应商）**

```text
init and confirmation OK
setup to default config OK
signed client to local provider fixture, usage and estimate OK
receipt and duplicate suppression OK 0
receipt and duplicate suppression OK 1
```

**离线归档**
`examples/archive.mjs` 输出合成 JSON，包括消息“记住我喜欢阴天”和带来源标记的记忆“喜欢阴天”。不写业务数据库。

**历史演示基线（2026-12-28）**：当时主测试与认知专项分别为 100/100 和 44/44，失败均为 0。最新候选的验收结果见下方。

**2027-01-01 安全加固候选复测（Linux / Node.js 24.24.0）**：后端 124/124（包含原有看门狗）、认知 44/44；终端账户维护、模拟客户端与设备验证、模拟供应商回执及配置脚本均通过；看门狗实测健康就绪和人工停止。未使用真实账号、设备、模型 API 或生产数据。

**接口检查**

```text
JSON Schema 2020-12 and archive example OK
7 OpenAPI paths, internal references and 25 schema components OK
```

## 4. 自己体验，而不只是看日志

按照[部署教程中的模拟聊天步骤](DEPLOYMENT.md)，在两个终端完成账户、设备、模拟文本流和注销。需要验证真实模型时再查阅 [DeepSeek 独立入口](../ELYU-B10-DeepSeek.md)；真实请求可能产生费用。语音、工具、长期陪伴及其他模块的源码合同和局部测试不等于已提供可直接使用的完整客户端或生产服务。

---

<a id="english"></a>

## English

**B12 / 3.8.0 | Local executable demonstrations, no paid API key.** These examples exercise the actual backend with synthetic data, rather than a UI mockup. The diagram above shows local client authorization, the selected chat entry, streaming output and the dedicated DeepSeek receipt path. The separate modes must not share identity or data directories.

Prepare the environment using the [deployment guide](DEPLOYMENT.md#english); keep ports 8787 and 5173 free.

| Demo | Command from the repository root | What it demonstrates |
|---|---|---|
| Owner and recovery | `python3 terminal-test.py` | Temporary account claim, recovery code, recovery and login |
| Streaming and authorization | `python3 api-test.py` | Mock SSE, device proofs, lease renewal, cancellation, logout and proxy restart |
| Local receipt and deduplication | `python3 deepseek-test.py` | One synthetic upstream dispatch, estimated settlement, lookup after restart and duplicate suppression |
| Offline memory archive | `node examples/archive.mjs` | Export, import and merge a synthetic scoped message and memory |
| API schema | `python3 check-docs.py` | Seven OpenAPI paths, 25 schema components and their references |
| Backend tests | `(cd backend && npm test)` | Local backend test suite |
| Cognition tests | `(cd backend && node --require ./test/local-only.cjs --test server/cognition/test/*.test.mjs)` | Cognition service and interaction observation |

Python integration scripts use temporary home directories and synthetic credentials; the DeepSeek test replaces the upstream with a local fixture. The terminal output above was collected on Linux with Node.js v24.24.0 on 28 December 2026. The offline archive contains a synthetic user message, “Remember that I like cloudy days,” and a memory referring to its source. It does not modify a business database.

**January 1, 2027 hardening candidate:** backend 124/124 (including watchdog), cognition 44/44; local account, mock streaming/device proof, synthetic provider receipts and setup integration scripts passed. The watchdog reached readiness and stopped cleanly. No live account, devices, model API or production data were used.

For hands-on mock chat, follow the [local deployment walkthrough](DEPLOYMENT.md#english). For a real provider, consult the [dedicated DeepSeek guide (Chinese)](../ELYU-B10-DeepSeek.md); a real call can incur fees. Local tests are not proof of production deployment, live media/tool integration, or long-term endurance.
