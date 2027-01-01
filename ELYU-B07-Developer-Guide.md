# ELYU B12 开发者接入指南

> **社区交流 · QQ 群：479722109**
> 欢迎交流 ELYU 的使用、开发与问题反馈。反馈请注明版本及复现步骤，并遮挡个人信息与 API 密钥。

B12 本机开发预览 · 协议 v1 · Linux / Node.js 24.24.0

**目标**　在两个终端里跑通登录、设备验证、窗口授权、接收模拟文本流和注销。没有图形界面。使用临时测试账户，不接公网。后端实际读写本机账户与设备记录。模拟生成器只统计输入字符数，不调用付费模型、不写聊天历史。

服务商预设、环境变量、模拟流回放与限制见 [服务商指南](ELYU-B07-Providers.md)。从零准备环境、各入口边界见[本机开发测试教程](docs/DEPLOYMENT.md)。

## 1　从零跑通

在解压后的根目录执行。使用普通 Linux 用户和私人终端。无需安装 npm 包。已有测试账户的用户跳过 init。

```sh
sha256sum -c SHA256SUMS
node backend/owner.mjs init
node backend/owner.mjs check
node examples/client.mjs key
```

按提示输入一次性认领码，设置 15–128 字符口令，私下保存并确认恢复码。check 验证口令后立即注销。键入内容不回显，认领码和恢复码会在终端显示。账户位于 ~/.elyu-selfhost。检查恢复码状态后再启动服务，服务运行时不要同时打开同一数据库做账户维护。

最后一条命令只打印设备公钥，示例私钥保存在客户端 ~/.elyu-example-device.pem。核对公钥后，替换下方的 PUBLIC_KEY。批准仅覆盖该设备、默认角色和 first-chat 测试窗口。

```sh
node backend/dev-api.mjs PUBLIC_KEY first-chat
```

第二个终端使用同一用户，在解压根目录执行下面两条命令。

```sh
curl -fsS http://127.0.0.1:8787/_healthz
node examples/client.mjs
```

健康响应应含 "source":"mock"。输入账户口令后，首次连接应看到 enroll OK、lease OK、模拟服务已收到7 个字符和 SSE complete。后续登录会复用登记记录。示例默认演示旧请求，附加 --test 会同时验证 v1 请求和中断流程。用 Ctrl+C 停服。

### 可选：健康服务的看门狗

在**独立临时数据目录**中，从仓库根目录执行：

```sh
cd backend
DATA_DIR="$(mktemp -d)" npm run start:watchdog
```

另开终端以 `curl -fsS http://127.0.0.1:8787/_healthz` 核对健康响应。使用 Ctrl+C 停止守护进程及其管理的子进程。以上是健康入口，不是模拟聊天入口，不能替代下面的账户、设备及聊天联调。

已经另外配置传统兼容入口的开发者，可以在其独立目录中按[兼容入口指南](docs/传统API兼容入口.md)使用 `npm run start:compat:watchdog`。不启用守护时，原启动命令保持有效。看门狗仅尝试有限恢复；异常退出或重启不等于业务操作完成。结果未知时有回执的入口应查询原编号，禁止盲目重发。配置、端口、存储等诊断只报告类别。更多说明见[看门狗](docs/WATCHDOG.md)。

## 2　开发自己的客户端

服务地址为 http://127.0.0.1:8787 。浏览器开发源固定为 http://127.0.0.1:5173 。请勿混用 localhost。浏览器自动附加 Origin，非浏览器客户端需设置相同来源。本机代理保留 Origin 和 Authorization，改写 Host 到后端，并关闭流缓冲。示例用 Node fetch 复现预检，尚未进行真实浏览器验收。

| 调用顺序 | 方法与路径 | 请求及判断 |
|---|---|---|
| 检查 | GET /_healthz | 检查 status 与 source 两项 |
| 登录 | POST /api/owner-local/sign-in | 提交 {"password":"用户输入"}，保留 sessionToken 和挑战 |
| 设备验证 | POST /api/device/prove | 提交 challengeId、signature，重复直到 READY |
| 续期 | POST /api/device/renew | 提交 {}，收到 lease 挑战后经 prove 重新签名 |
| 聊天 | POST /api/chat | 提交文本，按 SSE 事件消费 |
| 注销 | POST /api/owner-local/logout | 请求体为 {}，检查 SESSION_CLOSED |

所有 POST 使用 application/json。登录以外的 POST 需携带 Authorization 头，格式为 Bearer 加空格再加 sessionToken。只在内存持有令牌，禁止记入日志。此联调入口保持单活动会话，重新登录替换前一个会话。遇登录限速时等待，不要自动循环尝试。

**设备验证**　客户端创建 Ed25519 密钥对，向操作者提供 SPKI DER 公钥的无填充 base64url。只批准自己的公钥。登录返回 action、challengeId、challenge。解码 challenge，检查协议标签、当前操作、公钥和随机编号。签名对象是解码后的原始字节，禁止重新序列化。signature 也使用无填充 base64url。每次挑战有效期 60 秒。首次执行 enroll，随后 lease。已登记设备只需 lease。收到 READY 才能聊天。完整代码见 examples/client.mjs。浏览器需独立管理自己的私钥，不要将示例私钥打进前端包。

**持续连接**　设备与窗口授权各有效 300 秒。长时间运行的客户端在空闲时提前续期，例如第 230 秒。Bearer 会话须有效，授权仍须在期内且属于同一登记设备。只取挑战不会延长权限。检查 action 为 lease，60 秒内且在原授权到期前用同一把设备私钥完成 prove。收到 READY 再继续。续期请求间隔至少 10 秒，聊天占用时返回 409。已失效时重新登录并验证设备。示例 --test 演示一次续期。长时间运行的客户端应自行安排续期；本开发预览包未附独立耐久探针，72 小时耐久尚待验证。不要在续期失败后重放未确认的消息。

**异常停机**　如需清理遗留会话，先停服，在私人终端执行 node backend/owner.mjs logout-all，输入口令并明确确认。此操作注销全部账户会话，保留设备登记。请勿作为自动重启步骤。
 
## 3　B04 升级到 v1

URL 和登录顺序保持不变。旧请求 {"message":"你好"} 继续返回 delta 与 done。新请求采用下方结构。未知版本返回 400，禁止附加自选账户、角色或窗口。正文最大 8192 字节，文本最多 1000 个 Unicode 码点，一次只处理一条。

```json
{"v":1,"message":{"type":"text","text":"你好"}}
```

以 fetch POST 读取响应。使用增量 UTF-8 解码器并按空行切帧，网络块可能只含半帧或包含多帧。以下为一条增量示意。

```text
event: delta
data: {"v":1,"requestId":"demo","seq":1,"at":"2026-12-27T01:00:00.000Z","source":"mock","type":"delta","text":"模拟服务已收到"}

```

start 从 seq 0 开始，后续逐帧加一。同一次回复需校验 requestId 一致。只在 done 到达时标为完成。done.receipt 指 data 内的 receipt，包含同一 requestId。error 表示出错。tool_call 和 interrupted 目前仅有格式及测试。客户端用 AbortController 主动取消。断线或撤权时可能直接结束，未收到 done 一律保留未完成状态，不自动重发。requestId 用于关联事件，不提供持久回执、断点续传或费用去重。

## 4　格式与业务边界

| 类型 | 规范与可用范围 |
|---|---|
| 消息 | Message 的 parts 支持 text、image、voice、file、quote。媒体使用 assetId 引用。retracted 记录不带原内容。HTTP 当前只收纯文本。 |
| 记忆 | Memory 包含来源、部署、账户、角色、窗口、时间和修订号。deleted 只带元数据。未开放记忆 HTTP 写入。 |
| 时间 | utc() 接收带 Z 或数字偏移的完整时间，统一输出 UTC 毫秒时间戳。缺时区、无效日期拒绝。 |
| 用量与费用 | usage 含输入、输出、总量及可选缓存和推理统计。cost.micros 为百万分之一货币单位，currency 区分 USD、CNY，basis 区分 estimate 与 reported。不自动换汇。模拟回执 usage 和 cost 均为 null。 |
| 模型 | formatRequest 与 formatReply 支持 Responses、Chat Completions、Anthropic Messages、Gemini 四类完整文本格式。DeepSeek 走 Chat Completions 适配。只用本地样本验证，支持四种文本流样本解析，未接真实模型流。 |
| 导入导出 | Archive v1 仅处理离线 JSON 快照。无媒体原件、凭据或签发材料。单文件最多 8 MiB，消息和记忆分别最多一万条。 |

在根目录执行下面的命令，查看配置检查和离线往返示例。

```sh
node backend/check-format.mjs backend/.env.example
node examples/archive.mjs
```

.env.example 的四个字段分别选择格式、模型名、输出上限、密钥环境变量名。仅用于离线检查，dev-api.mjs 不读取该文件。真实密钥不得写入模板或客户端。配置检查退出码 0 表示格式检查通过，1 表示无效，2 表示引用的密钥变量缺失。检查不验证远端余额或密钥有效性。

导入时由调用方从已批准的上下文提供预期 scope。importArchive 校验版本与作用域，mergeArchive 同步同范围记录，拒绝回退、冲突和恢复已删除条目。它不会直接改生产库。不得把外部 JSON 当成授权或恢复证明。缺少独立删除见证、撤权和费用核对时不得用于实际灾难恢复。

## 5　常见问题

| 现象 | 检查方法 |
|---|---|
| 健康检查正常，登录 404 | 确认启动了 dev-api.mjs。backend.mjs 默认只提供健康检查。 |
| 400 MESSAGE_REQUIRED | 检查 v、字段层级、空白内容及长度。 |
| 401 LOGIN_REQUIRED | 登录已被替换、已注销或已失效。重新完成登录和挑战。 |
| 403 ORIGIN / DEVICE_REQUIRED | 检查来源、已批准公钥和 READY 状态。 |
| 409 CHECK_RECOVERY | 停服后执行 node backend/owner.mjs confirm。恢复码遗失但保有口令时可用 replace-code。 |
| 409 IN_PROGRESS | 等待前一个请求关闭，避免并发提交。 |
| 413 / 415 / 429 | 依次检查请求字节数、JSON 类型；遇 429 暂停自动重试，按服务端反馈等待。 |
| 只收到最后一块 | 检查代理缓冲并逐帧解码。不要对 SSE 调用 response.json()。 |

## 6　认证、异常与本机安全边界

- 身份与资源范围由服务端和可信授权确认。请求里的昵称、角色名称、页面资料或自报身份不能代替授权。
- 网络认证遭遇限速时按服务端提示等待，不要自动反复尝试、换连接或重启服务来清除失败状态。合法主人应在受保护的私人终端通过原有账户维护流程处理恢复，不应关闭保护。
- 遇到无法分类的服务异常，客户端展示安全错误提示。反馈时请提供可公开的错误码与复现环境，勿附密钥、口令、恢复码、聊天原文或内部诊断。
- 本机兼容入口仅供单用户开发，不是多租户接口。未进行真实前端安全验收、正式代理部署或真实用户数据验收；不得直接开放到公网。

## 7　复测与维护

在空闲端口 8787、5173 下执行。Python 的联调脚本使用 pexpect，文档检查使用 jsonschema。Node 测试无第三方 npm 依赖。

```sh
python3 api-test.py
python3 check-docs.py
(cd backend && node --require ./test/local-only.cjs --test test/*.test.mjs)
```

docs/openapi.json 列出七条路径。docs/contracts.schema.json 的 $defs 提供二十五种结构。docs/routes.md 为接口速查表。维护者修改 backend/protocol/contracts.mjs 后执行 node backend/protocol/generate.mjs 重新生成。文档检查覆盖 JSON Schema、样例和内部引用，未使用完整 OpenAPI 规范校验器。测试脚本可直接复跑，原始历史日志不属于源码包。

2027-01-01 安全加固候选：后端 124/124、认知 44/44，原有看门狗和独立联调脚本已复测；接口文档仍是七条路径与二十五种结构。运行范围和复现实例见[功能演示](docs/DEMO.md)。

当前是公开源码的本机开发验证包。尚未正式签发或进行真机浏览器验收、真实模型耐久测试。许可见 LICENSE。
