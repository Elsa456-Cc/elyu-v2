# ELYU B07 · 模型服务商配置指南

适用范围为本机开发联调。已有 14 个预设与 1 个自定义模板。测试用合成回复验证配置、请求构造、文本回复、账本与流格式。没有调用任何真实服务商。默认 dev-api.mjs 继续输出模拟回复。

## 先试一次，无需密钥

在解压根目录运行。Linux 与 Node.js 24.24.0 已验证。首次使用请按 ELYU-B07-Developer-Guide.md 初始化测试账户并确认恢复码。

```sh
node backend/check-format.mjs examples/providers/deepseek.env.example
node examples/client.mjs key
```

缺少密钥时第一条会报告 missing 并以 2 退出，仍能离线回放。第二条打印公钥。核对后将下方 PUBLIC_KEY 替换成该设备公钥。

```sh
ELYU_REPLAY_FILE=examples/providers/deepseek.env.example node backend/dev-api.mjs PUBLIC_KEY first-chat
```

第二个终端在根目录执行以下命令。

```sh
node examples/client.mjs --test
```

看到 v1 SSE OK 表示 v1 协议完成。回放把合成文本按指定格式拆为上游事件，再解码到统一 SSE。source 始终为 mock，费用为 null。B04 旧请求仍走原有模拟器。切换服务商时停服后换模板重启，不改账户、角色或窗口。不要同时运行两个占用同一账户数据目录的服务。

## 预设

模板位于 examples/providers/，文件名为下表第一列加 .env.example。除 DeepSeek 外，模型名是占位值，实际接线前请替换为服务商已开通的模型名或接入点 ID。下表的密钥字段是环境变量的名称。不要把密钥值放进模板、客户端或源码库。

| 标识 | 服务商 | 协议 | 密钥变量 |
|---|---|---|---|
| openai | OpenAI | Responses | OPENAI_API_KEY |
| claude | Anthropic | Messages | ANTHROPIC_API_KEY |
| gemini | Google | Gemini | GEMINI_API_KEY |
| deepseek | DeepSeek | Chat Completions | GROUP_DEEPSEEK_KEY |
| grok | Grok | Responses | XAI_API_KEY |
| kimi | Kimi 中国 | Chat Completions | MOONSHOT_API_KEY |
| qwen | 阿里云百炼中国 | Chat Completions | DASHSCOPE_API_KEY |
| doubao | 火山方舟北京 | Chat Completions | ARK_API_KEY |
| glm | 智谱中国 | Chat Completions | GLM_API_KEY |
| minimax | MiniMax 中国 | Chat Completions | MINIMAX_API_KEY |
| openrouter | OpenRouter | Chat Completions | OPENROUTER_API_KEY |
| siliconflow | 硅基流动中国 | Chat Completions | SILICONFLOW_API_KEY |
| ollama | Ollama 本机端口 11434 | Chat Completions | OLLAMA_API_KEY，可选 |
| lmstudio | LM Studio 本机端口 1234 | Chat Completions | LMSTUDIO_API_KEY，可选 |
| custom | 自定义 HTTPS | 四种协议任选 | ELYU_CUSTOM_KEY |

## 如何选择地址和模型

- ELYU_PROVIDER 选择预设，ELYU_FORMAT 必须匹配。完整地址表见 backend/protocol/providers.mjs。预设不允许另填 ELYU_ENDPOINT。Ollama 与 LM Studio 固定连接后端所在机器的回环地址。容器内的回环地址指向容器本身。
- ELYU_MODEL 填实际模型名。ELYU_MAX_OUTPUT 为 1 至 8192 的整数，模板为 256。服务商及模型可能另有限制。DeepSeek 示例用 deepseek-flash，并设置 ELYU_THINKING=disabled。此开关只对 DeepSeek 预设开放。
- 使用 custom 时先确认目标服务可信。ELYU_ENDPOINT 为完整 HTTPS 接口地址，Gemini 填不带 /models 的版本根路径。禁止 URL 账户、密码、查询参数和片段。配置由部署者控制，不开放给客户端。仅校验 URL 结构，部署者仍需控制允许的出站目标。不要复用其他供应商的密钥。
- ELYU_FORMAT 取 chat-completions、responses、anthropic-messages 或 gemini。只填写 ELYU_KEY_ENV 指向的变量名。检查命令返回 0 表示参数通过且密钥已提供或可选，1 表示配置不合法，2 表示缺少必需密钥。该命令不验证远端权限、余额或模型可用性。

## 宿主调用边界

backend/protocol/transport.mjs 的 prepareRequest 生成服务器端请求，返回值包含认证头，禁止记录或发送给客户端。complete 只处理非流式纯文本，需要宿主传入已启用预算的 runtime、可信授权复核函数、requestId 和受控 transport。使用已有预算预留和归一化用量结算，服务商费率须由宿主单独配置。缺少正式审批、价格或运行环境时不要启用真实请求。开发入口没有挂载付费调用。

backend/protocol/stream.mjs 的 decodeStream 支持四类文本 SSE 的分块解码。它不发起请求，不结算流式费用。真实流的费用核对、断线回执和取消后费用归属仍待接线。工具调用、图片输入、语音、模型专属扩展未逐家适配。无法确认结束的流返回 error 或中止，不应自动重发。显式推理字段不作为正文输出，未覆盖厂商自行混入普通正文的标签。

## 复核

```sh
(cd backend && node --require ./test/local-only.cjs --test test/providers.test.mjs)
REPLAY_TEST=1 python3 api-test.py
python3 check-docs.py
```

首项覆盖 15 套配置及异常处理。第二项使用 pexpect，在本机分别直连 DeepSeek 格式和重启后经代理回放 Gemini 格式。第三项使用 jsonschema。当前源码包不附带历史日志，可复跑上述测试。开发包没有附带真实密钥。

B07 的 complete 默认向支持 AbortSignal 的传输传递 180 秒总时限。decodeStream 默认单次读空闲 30 秒、总时限 180 秒。发生超时不自动重发，不把未知费用标为零。
