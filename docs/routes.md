# B09 接口索引

| 方法 | 路径 | 请求 | 返回 | 功能 |
|---|---|---|---|---|
| GET | /_healthz | 无 | Health | 健康检查 |
| POST | /api/owner-local/sign-in | Login | LoginResult | 账户登录 |
| POST | /api/device/renew | RenewalRequest | Renewal | 申请同一设备续期挑战 |
| POST | /api/device/prove | Proof | ProofResult | 设备签名及窗口授权 |
| POST | /api/chat | Chat / Legacy / LiveChat | SSE | 模拟或 DeepSeek 文本流 |
| POST | /api/chat/receipt | ReceiptQuery | ReceiptStatus | 仅真实入口，查询原请求费用状态 |
| POST | /api/owner-local/logout | Logout | Closed | 注销 |
