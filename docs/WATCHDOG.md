# ELYU | 可选看门狗 / Optional watchdog

适用 B12 本机开发预览，Linux / Node.js 24；不支持正式部署或真实用户数据。原启动命令保持不变。无需新增依赖、联网监控或模型密钥。

## 本机试用 / Local test

从仓库根目录执行：

```sh
cd backend
DATA_DIR="$(mktemp -d)" npm run start:watchdog
```

另一个终端执行 `curl http://127.0.0.1:8787/_healthz`，预期健康状态为 ok。使用 Ctrl+C 停止整个守护进程。默认只启用已有健康检查入口，不启用业务路由。建议仅使用专为试验创建的空临时数据目录。

若已按 [本机开发测试教程](DEPLOYMENT.md) 配置独立的传统兼容入口和合成数据，可以使用 `npm run start:compat:watchdog` 代替原兼容启动命令；必须使用固定的本机端口，既有访问权限及预算限制不变。不需要时仍可按原命令直接启动。

## 行为 / Behavior

- 独立本机守护进程管理其自己启动的子进程，不监控或终止其他进程。
- 健康检查和进程响应相互核对；暂时繁忙或无法明确判断的状态不等于崩溃。
- 已启动的子进程退出或连续不可响应时，尝试有限恢复，先等待旧进程退出；重复故障达到上限后停止。
- 初始化失败、已有服务占用端口、人工停止时不得无休止重试。
- 不自动重放聊天、语音、工具操作或付费请求，不改变原有授权、记忆、数据锁或预算逻辑。守护重启不是解除账户认证保护的方式，遇访问限制仍须按服务端提示等待。服务恢复不等于上一项请求成功；如果连接中断，对已有回执查询能力的入口先按原请求编号读取状态，结果未知时不要换新编号自动重发。
- 启动失败提供通用诊断类别（配置、端口不可用、存储或权限、数据目录占用或不可用、未知），不打印原始异常、路径、聊天内容、凭据或配置。状态显示为真实观察，不等于所有业务功能健康。

## 验证范围 / Limits

`npm test` 与 `node --require ./test/local-only.cjs --test test/watchdog.test.mjs` 使用本机隔离测试与合成数据。

独立守护不是系统级高可用：守护进程自身被杀死、机器断电、网络或上游服务故障、存储损坏、真实业务中断恢复和长时间运行另需验证。进程强制终止可能中断现场操作；重启不是恢复所有任务，也不能保证数据或费用状态已完成结算。需要人工核查后再继续。当前未验证真实模型、Windows/macOS、生产部署及 72 小时耐久；不得承载真实用户数据。

Original entry points remain available. The optional supervisor monitors only its own local development child, limits recovery attempts, and never replays requests. Health does not prove business readiness. The supervisor does not disable existing access or budget controls, and restarting it is not an authentication-recovery procedure. A system-level supervisor, production disaster recovery, real-provider testing and endurance remain outside this preview.
