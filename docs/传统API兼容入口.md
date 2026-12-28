# 传统 HTTP API 兼容入口

本候选只有一套 `backend/src` 和 `backend/server` 核心。传统 JSON HTTP API 与较新的本机独立身份、设备租约和持久回执入口共享代码，但处于各自明确的运行模式。不要让同一个客户端把两种授权当成等价身份。

## 先运行无需密钥的健康服务

Node 24，Linux。进入 backend，以临时数据目录运行 `DATA_DIR="$(mktemp -d)" npm start`，查看本机 /_healthz。Ctrl+C 停止。

## 本机传统 API

该入口专供开发者验证传统后端接口；只监听 127.0.0.1，禁用后台调度，不挂载任何界面或静态资源。必须显式提供独立的 0700 私有数据目录，首次须为空，不得复用产品主人身份数据目录。已经初始化的兼容数据目录可重启使用。

使用自己的配置文件（不要提交到版本库），设置：

- `ELYU_COMPAT_DATA_DIR`：独立绝对目录；不是 `~/.elyu-selfhost`。
- `PRIVATE_TEST=true`、`FEATURE_ACCESS_TOKEN`、`RATE_SALT`：启用既有访问控制，自行生成独立随机凭据。
- `BUDGET_ENABLED=true`、`BUDGET_CONFIG_JSON` 或 `ELYU_BUDGET_CONFIG_FILE`：沿用原预算合同；`backend/server/node/budget-config.example.json` 是默认零预算模板，不能替代真实计价。
- `HOST=127.0.0.1`（或不填），`PORT`（默认 8787）。不开公网、不配置公开站点源或受信代理。

### DeepSeek 官方默认线路与预算

- 本机传统入口选择 `DEFAULT_CHAT_PROVIDER=deepseek` 时，未填写 `DEEPSEEK_MODEL` 默认采用 `deepseek-flash`。内置官方 Flash 线路显式关闭思考，普通聊天、语音文字生成、认知和记忆整理沿用此行为。独立文本验证入口不变。显式选择其他模型或自定义兼容地址不自动改写。
- 旧配置手动填过 `deepseek-chat` 时，请清空它使用新默认，或明确填写现行模型名；该旧名称已于 2026-07-24 停用。预算 JSON 必须设置实际地址与模型对应的计价键，例如 `https://api.deepseek.com|deepseek-flash`；只存在旧键时本次调用仍会因没有对应计价而停止。不要复制过时费用，不会自动降低预算或绕过保护。
- 截至 2026-12-28，官方 Flash 峰时每百万输入（未命中缓存）/输入（命中缓存）/输出 token 为 0.30 / 0.006 / 1.20 美元。作为保守的本地估算示例，对应预算 rate 中的 `inputMicroUsdPerMillion: 300000`、`cachedInputMicroUsdPerMillion: 6000`、`outputMicroUsdPerMillion: 1200000`（`unit: "tokens"`）；低谷实际价格可能更低。部署者应按 [最新官方费率](https://api-docs.deepseek.com/quick_start/pricing/) 与实际线路填写，预算上限仍自行决定；估算不等同于供应商账单。
- 隔离容器配置校验器中 `MODEL_PROVIDER=deepseek` 且 `MODEL_NAME` 留空也采用相同默认值，并按选定模型及手填费率生成计价键。自己提供的完整预算 JSON 原样保留，需要自行同步实际模型计价。本机开发预览不启用正式容器部署。

进入 backend 执行 `npm run start:compat`。配置从显式 `ELYU_CONFIG_FILE`（优先）或 backend/.env 读取，进程环境值优先。配置无效直接拒绝启动，不自动松开预算或权限保护。

访问 / 可获取服务摘要，/api/version 返回版本，/_healthz 仅表示进程与存储就绪。传统聊天、记忆、语音、预算等 API 仍采用新核心实际处理器与守卫，不恢复旧版较弱契约。缺少供应商配置时外部模型不可用。不得将兼容访问口令等同于产品账户、独立设备或角色权限。

现代独立账户和设备验证入口仍使用原 [开发者指南](../ELYU-B07-Developer-Guide.md)，有限文本真实模型入口参见 [DeepSeek 联调](../ELYU-B10-DeepSeek.md)。禁止把这两个入口的身份数据相互复制或混用。

## 容器与正式部署边界

保留新版容器配置校验器，仅供开发者在隔离环境检查变量与预算。直接执行正式容器入口会拒绝启动。正式 HTTPS、容器持久化、安装与恢复、独立宿主授权、真实设备和真实供应商均须独立验收。此候选不包含生产容器安装脚本，不对外暴露服务。

## 复测

`npm test` 包含兼容入口专项：配置优先级、首页与版本、无静态页面、本机重启、访问和预算保护、容器配置预检。所有测试使用临时目录及测试凭据，真实 API 调用为零。
