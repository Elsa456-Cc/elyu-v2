# B02 · 受信任宿主的启动接口

B02 在 B01 基础上增加 server/node/installed-owner.mjs 及 test/installed-owner.test.mjs，路径相对于 backend。保留 B01 的命令行入口。只在受信任的同一 Node 进程内调用 startInstalledOwner。不得将参数对象、返回的 binding 或 server.runtime 映射为客户端可写字段或对外接口。

## 调用顺序

1. 宿主先从独立来源固定发行公钥并建立 releaseVerifier。release 包含 manifest、signature 和实际制品字节流 artifact。安装器负责确认执行目录来自该制品。此模块只核验传入字节流，无法证明当前运行文件与制品一致。不要从待验包、请求或环境开关中选择信任根。
2. 创建两个不互相包含的私有目录，权限 0700，归当前用户所有。dataDir 指向业务目录的规范绝对路径。file 指向另一个目录中的安装记录文件。业务备份不应覆盖安装记录。
3. 首次显式选 initialize，独立安装批准动作为 bindInstallation。重启显式选 resume，动作为 resumeInstallation。每次提供新 frame 和重新可读的 release。校验通过后才尝试挂载。记录若已创建而后续监听失败，先核对原记录再重新批准 resume。禁止自动删除记录重试。发行版本发生变化尚需独立迁移流程。
4. approvals 提供 isOpen、resolveInstallerApproval、requestOwnerApproval、resolveOwnerApproval、resolveDeviceApproval、resolveDeviceCredentialApproval。scopeHost 提供 isOpen、resolveScopeApproval、hasCurrentScope、onAuthorityChange。由宿主处理作用域选择和撤权，站点密码只控制本机 HTTP 访问。安装、认领、设备与会话批准彼此独立。
5. config 必须启用站点门禁。port 默认为随机本机端口。返回对象包含 binding 与 server。宿主单独批准 start 后才可发起账户认领。结束时 await server.close()。批准失效影响授权操作，健康检查仅反映进程和存储状态。

## 复核范围

在 backend 执行 node --require ./test/local-only.cjs --test test/installed-owner.test.mjs。六项测试使用临时测试签名、独立 SQLite 安装记录、本机 HTTP、临时设备和模拟模型。首聊复用 OSS04 原有隔离聊天处理器，未开放 /api/chat。撤回安装授权后检查当前租约。核对重启时用量仍为 40 个模拟 token、派发次数仍为 1。目录属性只在启动及授权检查时复核，不提供持续文件监视。

正式宿主、发行根、运行文件与签名制品对应关系、用户实际批准通道仍待接入。语音、工具与后台任务尚未共用这条启动路径。包内没有正式密钥或签发结果。
