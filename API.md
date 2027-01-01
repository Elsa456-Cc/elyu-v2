> 本文记录 B04 兼容调用方式。B07 新协议、事件顺序和测试步骤见 [开发者指南](ELYU-B07-Developer-Guide.md)。

# ELYU B04 本机接入

供一名开发者在 Linux 本机用临时账户联调。无需前端页面、npm 安装或模型密钥。Node 24.24.0 已验证。实际使用本机 SQLite 账户、设备凭据和窗口授权。消息交给本机模拟生成器，按 Unicode 码点计数并分三段返回。不能据此验证模型质量、真实模型流、预算、历史记忆或断线续传。不会调用模型服务，不会写入聊天记录。

## 两个终端

解压后在根目录执行。使用同一个普通系统用户。已有 B03 测试账户时跳过 init，先用 check 核对，确保已确认保存恢复码。仅用测试账户，设备登记会写入账户数据库。

```sh
sha256sum -c SHA256SUMS
node backend/owner.mjs init
node backend/owner.mjs check
node examples/client.mjs key
```

最后一条生成客户端设备密钥并仅打印公钥。私钥留在客户端的 ~/.elyu-example-device.pem，权限 0600。核对输出，确认允许该设备访问默认角色的 first-chat 测试窗口，再将下面的 PUBLIC_KEY 替换为该公钥。不要从未知来源复制公钥。

```sh
node backend/dev-api.mjs PUBLIC_KEY first-chat
```

这个命令明确批准该公钥在该测试窗口完成登记、租约和模拟文本聊天。只监听 127.0.0.1:8787。默认 backend.mjs 不启用它。另开终端回到解压根目录执行下列命令，按提示输入账户口令。

```sh
node examples/client.mjs
```

首次会看到 enroll OK、lease OK、模拟服务已收到7 个字符、SSE complete。再次连接只需 lease。示例结束自动注销。服务用 Ctrl+C 停止。不要开放公网、转发到其他机器或把私钥写进前端代码。本机明文 HTTP 仅适用于隔离开发，服务端与示例客户端在本机同一系统账户下运行，无法隔离同用户进程。

## 对接协议

基址为 http://127.0.0.1:8787 。浏览器开发源固定为 http://127.0.0.1:5173 ，不能混用 localhost。浏览器自动附加 Origin。非浏览器请求也需发送上述 Origin。代理需将 Host 改写到后端，保留 Origin、Authorization，关闭 SSE 缓冲。健康检查 GET /_healthz。业务全部 POST，Content-Type 为 application/json。除登录外均发送 Authorization 头，值为 Bearer 加空格和 sessionToken。客户端仅在内存中保留会话令牌；服务端仍有绑定当前账户的会话记录。此联调入口保持单活动登录，重新登录会替代旧登录。遇登录限速时等待，不要自动循环尝试。

| 顺序 | 路径 | JSON 请求 | 成功条件 |
| --- | --- | --- | --- |
| 1 | /api/owner-local/sign-in | {"password":"输入的口令"} | 保存 sessionToken，并读取 action、challengeId、challenge |
| 2 | /api/device/prove | {"challengeId":"本次编号","signature":"签名"} | 若仍有 challenge 则重复步骤 2，直到 status 等于 READY |
| 3 | /api/chat | {"message":"你好"} | 逐帧读取 text/event-stream，直到 done |
| 4 | /api/owner-local/logout | {} | status 等于 SESSION_CLOSED |

设备公钥为 Ed25519 SPKI DER 的无填充 base64url。验证挑战的协议标签、操作、设备公钥和随机编号后，对 challenge 解码后的原始字节签名，签名也用无填充 base64url。首次先 enroll 再 lease。浏览器实现可独立管理自己的设备密钥并让操作者批准对应公钥。不要把 Node 示例中的私钥复制给浏览器。服务端只接受已批准的单个设备公钥，不提供通用签名服务。

每次只允许一个请求，正文最多 8192 字节，message 为 1 至 1000 个码点的非空白文本。客户端用 fetch POST 与 ReadableStream 消费事件，跨块增量解码 UTF-8。示例帧如下。

```text
event: delta
data: {"text":"模拟服务已收到","source":"mock"}

event: done
data: {"source":"mock"}

```

只有收到 done 才是完整回复。主动停止使用 AbortController。断线或中途注销收到不完整流时，不自动重发。本兼容模拟示例不包含持久请求回执；独立付费文本入口的持久回执见 DeepSeek 联调文档。HTTP 错误读 error.code。400 检查请求体，401 重新登录，403 检查开发源、签名和窗口授权，404 检查启动入口，409 检查恢复码确认、设备状态或并发，429 稍后再试。

## 复测

停止其他占用 8787 和 5173 的服务。从解压根目录运行 python3 api-test.py，需安装 pexpect。脚本在临时 HOME 初始化账户，启动独立服务和客户端，然后重启并通过本机代理再跑一次。测试包含手动 OPTIONS、账户登录后未验设备时拒绝聊天、签名登记和租约、完整流、主动取消与中途注销。测试使用 Node fetch，不包含真实浏览器 CORS 执行、移动设备或真实模型。其余测试见 README.md。
