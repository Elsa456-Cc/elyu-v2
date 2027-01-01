# ELYU 本机开发测试教程 / Local development and testing guide

[中文首页](../README.md) · [English README](../README.en.md) · [功能演示 / Demos](DEMO.md) · [English below](#english)

**适用 B12 / 3.8.0 开发预览。** 本指南让新人从零在 Linux 本机启动、测试和体验后端，不要求 API 密钥。**本机运行仅限开发测试；当前版本不支持本地或公网正式部署，不应承载真实用户数据。**请使用普通用户，不要使用 root，不要打开公网端口。

## 第一步 · 准备环境

- Linux（发布前验证使用 Linux / Node.js 24.24.0）；Windows 可以考虑 WSL2 里的 Linux 环境，尚未独立验收。原生 Windows/macOS 未验收。
- 从 [Node.js 官网](https://nodejs.org/) 安装 Node.js 24，另备 Git、curl、sha256sum。
- 可选 Python 3：用于额外的自动联调测试，非启动依赖。

```sh
node -v
git --version
curl --version
```

## 第二步 · 获取并校验源码

```sh
git clone https://github.com/Elsa456-Cc/elyu-v2.git
cd elyu-v2
sha256sum -c SHA256SUMS
```

也可以从 GitHub 下载 ZIP 并进入解压后的根目录。若校验失败，先重新获取对应版本；不要删除校验清单或强行继续。

## 第三步 · 无密钥启动

在仓库根目录：

```sh
cd backend
npm test
DATA_DIR="$(mktemp -d)" node backend.mjs
```

另开终端：

```sh
curl -fsS http://127.0.0.1:8787/_healthz
```

预期 `{"status":"ok"}`。Ctrl+C 停止。默认入口只用于健康验证，不会自动调用模型；Node 自带所需能力，无需 npm install。临时数据仅用于本次开发检查，不要存真实用户数据。

### 可选：使用看门狗

先停止刚才的服务，再在 `backend` 目录内运行：

```sh
DATA_DIR="$(mktemp -d)" npm run start:watchdog
```

仍使用同一健康检查地址和 Ctrl+C 停止。看门狗只监测并有限恢复自己的本机子进程；不替你启动其他业务入口，不自动重放请求。需要兼容入口时，按[看门狗说明](WATCHDOG.md)配置后使用对应命令。进程恢复不能证明此前业务执行或费用结算已完成。

## 第四步 · 体验模拟聊天（可选，无费用）

先停掉第三步的服务，返回仓库根目录。用同一位普通用户操作两个终端。建议在专门的测试账户环境中运行；不要与正式账户或其他入口混用。

终端 A：

```sh
node backend/owner.mjs init
node backend/owner.mjs check
node examples/client.mjs key
```

按提示认领，设置 15–128 字符的口令，私下保存并确认恢复码。已有本机测试账户不要重复 init。第三条命令只打印设备公钥，私钥文件在 `~/.elyu-example-device.pem`，不要上传或分享。将下列 PUBLIC_KEY 替换为刚才打印的完整公钥，再运行：

```sh
node backend/dev-api.mjs PUBLIC_KEY first-chat
```

终端 B（同一仓库根目录）：

```sh
curl -fsS http://127.0.0.1:8787/_healthz
node examples/client.mjs --test
```

健康响应应有 `"source":"mock"`。输入口令后预期看到设备验证、文本流与注销等结果。模拟生成器不会向真实模型发请求。Ctrl+C 停止服务。账户数据位于 `~/.elyu-selfhost`；测试结束可以保留测试账户，不要随意删除数据或恢复码。[完整开发者指南](../ELYU-B07-Developer-Guide.md)。

## 第五步 · 可选自动演示与验证

如果 Python 没有相应包，在仓库外建立独立虚拟环境（安装依赖会访问 Python 包源）：

```sh
python3 -m venv ~/elyu-demo-venv
. ~/elyu-demo-venv/bin/activate
python -m pip install pexpect jsonschema
```

回到仓库根目录并停掉占用 8787/5173 的服务：

```sh
python3 terminal-test.py
python3 api-test.py
python3 deepseek-test.py
python3 check-docs.py
node examples/archive.mjs
```

均为本机合成测试。对应功能、预期结果与实跑节选见[功能演示](DEMO.md)。

## 第六步 · 需要接入真实模型时

请先完成无密钥路径。只有在自愿承担第三方费用且理解计费规则时，才使用[DeepSeek 独立文本联调教程](../ELYU-B10-DeepSeek.md)。它使用自己的密钥、单条文本和本地估算预算；本地预算不是供应商硬限额。配置通过 `node backend/setup.mjs` 隐藏输入，配置文件权限为 0600。不要把密钥放进命令参数、Git、前端、截图或群聊。配置不联网，真实调用必须另外显式启动。用原请求编号查询回执，未确认结算时不要自动重发。其他协议配置见[服务商说明](../ELYU-B07-Providers.md)。

传统 HTTP API 使用独立的数据目录与入口，参见[兼容入口指南](传统API兼容入口.md)。不要将测试口令作为正式产品账户授权。

## 常见问题与部署边界

| 现象 | 处理 |
|---|---|
| Node 版本低于 24 | 安装 24，再执行预检 |
| 健康检查正常，聊天接口 404 | 默认入口仅健康检查；按第四步启动模拟聊天入口 |
| 端口已被占用 | 先停止自己先前启动的服务，不要强行终止陌生进程 |
| 模拟入口提示账户未确认 | 停服后按开发者指南检查恢复码确认状态 |
| 认证尝试受限或暂不可用 | 暂停自动重试，按提示等待或在私人终端核对账户；不要借重启清除认证保护 |
| 模型未响应或费用未知 | 使用同一请求编号查询回执，勿自动生成新编号重发 |

**正式部署前置条件（本地与公网均适用）：** 正式身份/设备授权、签名发行、可信安装、HTTPS、密钥与个人数据管理、备份恢复、真实模型与设备/工具/语音端到端、目标资源环境以及耐久测试均需独立验证。B12 未提供生产容器一键安装方式；不要把本机预览绑定至 0.0.0.0 或直接对外开放。正式部署不能靠关闭权限或预算保护完成。

---

<a id="english"></a>

## English

**Applies to B12 / 3.8.0 development preview.** This walkthrough is for local development and testing only. Neither local nor public production deployment is supported. Do not use this preview to process real user data. Use an ordinary user, not root. Do not expose public ports.

### 1. Prerequisites

Use Linux and Node.js 24 (release checks ran on 24.24.0), Git, curl and sha256sum. Get Node.js from [the official website](https://nodejs.org/). Windows users may consider WSL2 as a Linux environment, but WSL2, native Windows and macOS have not been independently verified. Python 3 is optional for integration tests.

```sh
node -v
git --version
curl --version
git clone https://github.com/Elsa456-Cc/elyu-v2.git
cd elyu-v2
sha256sum -c SHA256SUMS
```

You can also download the repository ZIP and enter its extracted root. Resolve checksum mismatches before continuing.

### 2. Start without credentials

In the repository root:

```sh
cd backend
npm test
DATA_DIR="$(mktemp -d)" node backend.mjs
```

In another terminal:

```sh
curl -fsS http://127.0.0.1:8787/_healthz
```

Expect `{"status":"ok"}`. Ctrl+C stops the server. This entry does not dispatch model calls or expose chat. No npm packages or API key are needed. Do not store real user data in the temporary directory.

#### Optional: local watchdog

Stop the earlier service first, then from `backend`:

```sh
DATA_DIR="$(mktemp -d)" npm run start:watchdog
```

Use the same health check and Ctrl+C to stop. The supervisor attempts bounded recovery only for its own local child; it does not replay requests. For the independently configured compatibility entry, see the [watchdog guide](WATCHDOG.md). Process recovery is not proof of prior task completion or billing settlement.

### 3. Try mock streaming chat

Stop the previous service and return to the repository root. Use the same ordinary user in both terminals, in a dedicated test account environment.

```sh
node backend/owner.mjs init
node backend/owner.mjs check
node examples/client.mjs key
```

Follow the prompts to claim the account, choose a 15–128-character passphrase and privately save and confirm the recovery code. Skip init if that test account already exists. The last command prints the device public key only; the private key remains in `~/.elyu-example-device.pem`. Never publish it. Replace PUBLIC_KEY below with the printed public key:

```sh
node backend/dev-api.mjs PUBLIC_KEY first-chat
```

In terminal B, from the same repository root:

```sh
curl -fsS http://127.0.0.1:8787/_healthz
node examples/client.mjs --test
```

Expect `"source":"mock"`; enter the passphrase when prompted. Check device verification, SSE and logout. Ctrl+C stops the server. Account data is in `~/.elyu-selfhost`; keep recovery material private, and do not share the test identity with other modes. See the [detailed developer guide (Chinese)](../ELYU-B07-Developer-Guide.md).

### 4. Optional automated demos

Create an isolated Python virtual environment outside the repository if needed (installation contacts the Python package index):

```sh
python3 -m venv ~/elyu-demo-venv
. ~/elyu-demo-venv/bin/activate
python -m pip install pexpect jsonschema
```

From the repository root, with ports 8787 and 5173 free:

```sh
python3 terminal-test.py
python3 api-test.py
python3 deepseek-test.py
python3 check-docs.py
node examples/archive.mjs
```

These are synthetic local demonstrations. See [their scope and actual output](DEMO.md#english).

### 5. Optional live provider

Complete the mock path first. If you choose to incur potential third-party charges, follow the [dedicated DeepSeek text guide (Chinese)](../ELYU-B10-DeepSeek.md). The setup command uses hidden input to store local configuration with restricted file permissions. Never paste keys into Git, shell arguments, screenshots, frontend code or chat groups. Setup itself does not contact the provider. The local estimate is not a provider-wide hard cap. Query the original request ID after an interruption, instead of automatically resending. The [provider guide (Chinese)](../ELYU-B07-Providers.md) describes additional protocol configurations.

The [legacy HTTP compatibility entry (Chinese)](传统API兼容入口.md) has a separate identity/configuration/data boundary.

### Troubleshooting and production boundary

A healthy response with a chat 404 normally means you started the health-only entry. For port conflicts, stop your own earlier service before continuing. For device/owner issues, consult the developer guide. When billing is uncertain, query the original receipt and check the provider's records. If authentication is rate limited or temporarily unavailable, stop automatic retries, wait as directed or consult the private account maintenance guide rather than bypassing the protection.

Formal identity/device authorization, signed releases, trusted installation, HTTPS, credential/data protection, backups and restores, live end-to-end integrations, resource constraints and endurance require independent verification before any production use, whether local or public. No production container installer is shipped with B12. Do not bind the local preview to 0.0.0.0 or expose it directly to the internet.
