# ELYU B10 · 首次 DeepSeek 流式联调

适用环境为 Linux 本机、Node.js 24.24.0、已解压的本机验证候选。仅面向开发者。没有前端、公开地址或远程管理。请用同一普通用户和私人终端，先关闭其他使用同一数据目录的服务。

**状态**　已接入 DeepSeek Flash 的出站请求、增量回复、设备授权复核、估算与回执。测试使用临时账户和合成上游，未向 DeepSeek 发出真实请求。独立入口只发送本次提交的文本，不读取历史、记忆或工具内容。其他厂商和原模拟入口保持原状。

## 1　准备账户和设备

在解压根目录执行。已初始化 B03–B08 自建账户的用户跳过 init。check 显示恢复码已确认后再继续。首次操作详见包内 ELYU-B07-Developer-Guide.md。

```sh
sha256sum -c SHA256SUMS
node backend/owner.mjs init
node backend/owner.mjs check
node examples/client.mjs key
```

最后一条只显示设备公钥。私钥保存在客户端 ~/.elyu-example-device.pem。仅批准自己核对过的公钥。

## 2　粘贴一次密钥

在解压根目录的 Linux 私人终端执行。无需手动编辑环境变量。

```sh
node backend/setup.mjs
```

看到提示后只粘贴 DeepSeek API Key 本身，按回车。输入时看不到字符是正常的。不要把密钥作为命令参数，也不要发到聊天里。空行或 Ctrl+C 取消。配置命令不联网，不验证供应商余额。

配置保存在 ~/.config/elyu/deepseek.env，明文文件权限 0600。模型选 DeepSeek Flash，关闭思考，输出上限 256 tokens。本地累计估算限额默认 1.50 元。再次执行会保留已有文件。B09 使用其他配置路径的用户仍可在启动命令最后传入原配置文件的绝对路径。

## 3　启动并发一条真实请求

把 PUBLIC_KEY 换成第一步打印的完整设备公钥。命令中的 PUBLIC_KEY 是设备公钥，不能填入模型密钥。

```sh
node backend/deepseek-api.mjs PUBLIC_KEY first-chat
```

第二个终端进入同一目录。先查健康状态，预期 source 为 provider。该检查只确认本机服务启动，不能验证密钥和供应商余额。

```sh
curl -fsS http://127.0.0.1:8787/_healthz
node examples/client.mjs --live
```

**最后一条命令会尝试付费调用。** 输入本机账户口令后，示例打印 requestId，发送一次简短中文问候，逐段输出正文并打印本地费用回执。请保留 requestId。Ctrl+C 停止服务。请勿把原来的模拟耐久脚本改指向付费入口。

## 4　断线后只查状态

重启同一入口即可查。把 REQUEST_ID 换成原编号。查询只读本地账本，不会再次调用模型。

```sh
node examples/client.mjs --receipt REQUEST_ID
```

| 结果 | 含义和处理 |
|---|---|
| settled | 已取得正常结束标志和可核对的用量，账本已记本地估算。这里不保存回复正文，也不表示客户端读完了回复。 |
| unknown | 有预留，尚未确认结算。请求可能正在进行，或在断线、超时、截断、用量异常、供应商拒绝时停止。先核对供应商账单，不要自动重发。 |
| absent | 当前授权范围和数据库中没有记录。检查账户、部署、角色和窗口，不能据此认定未扣费。 |
| 409 DUPLICATE_REQUEST | 同范围同编号已登记。不会重新派发，转为查询回执。 |
| 409 BUDGET_LIMIT | 已记估算和未决预留加本次预留会超额，或达到记录容量。停止发起新请求。 |

再次运行 --live 会生成新编号，属于新请求。不要以新编号自动重试。已知原编号时可用 --live REQUEST_ID 保持相同编号，但优先使用只读查询。

## 开发者协议

原来的本机登录、设备证明、授权续期和注销方式保持不变。每个请求只允许已授权设备和 first-chat 窗口。默认 127.0.0.1:8787，Origin 为 http://127.0.0.1:5173。需要 Bearer 会话。真实入口不接收旧版无编号聊天。发送前由客户端生成小写 UUID v4，并在断线时保存。

```json
{"v":1,"requestId":"330184bf-23f7-42e0-9e6a-527a11d47f76","message":{"type":"text","text":"你好"}}
```

POST /api/chat 返回 SSE。按同一 requestId 和连续 seq 接收 start、delta、done 或 error。看到 done 后读取 receipt。未收到 done 就查询原编号。POST /api/chat/receipt 仅提交含 requestId 的 JSON 对象。机器可读结构见 docs/openapi.json。只有独立 DeepSeek 入口支持回执查询。原 node backend/dev-api.mjs 继续使用模拟数据，无法由客户端切成付费调用。

## 费用口径和限制

- 模型固定为 deepseek-flash，关闭思考，输出上限 256 tokens。单次输入最多 1000 个 Unicode 码点。请求不跟随重定向，无自动重试。总时限 120 秒，流读取空闲时限 30 秒。
- 费用单位为百万分之一元，currency 为 CNY，basis 为 estimate。采用 2026-12-27 查阅的高峰价估算，每百万 tokens 的缓存命中输入 0.04 元、其余输入 2 元、输出 8 元。无缓存明细时按未命中估算。实际账单以供应商为准，费率变更需更新估算代码。
- 每次发出前预留 15000 微元，即 0.015 元。仅在正常终止、收到完整用量和 [DONE] 后替换预留。异常保留预留，没有自动释放或人工调账接口。限额是本机累计的估算门槛，不是供应商硬限额。没有覆盖别的 API Key、其他客户端或旧美元账本。单库最多 10000 条，跨重启累计，不自动按天清零。
- 独立测试账本位于 ~/.elyu-selfhost/data/deepseek-cny.sqlite。按部署、账户、角色、窗口和请求编号去重。只保存索引、状态、时间和用量费用信息，不落库消息、回复或密钥。不要删除账本或用旧备份覆盖当前数据。跨整库回滚、跨部署去重与供应商账单自动对账尚未验证。
- 参考 [DeepSeek Chat Completions](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/) 与 [模型价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。

## 不花钱的复测

在包根目录运行 python3 setup-test.py 检查隐藏输入、取消和已有文件保护。再运行 python3 deepseek-test.py，需要 pexpect。它会创建临时账户，使用合成配置并替换出站网络，验证首次调用、重启、原编号回查和重复拦截。另在 backend 下运行 node --require ./test/local-only.cjs --test test/deepseek.test.mjs。本候选的历史测试证据独立存档，以上命令可直接复跑。
