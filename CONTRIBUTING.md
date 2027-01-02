# 参与 ELYU / Contributing to ELYU

**简体中文** · [English](#english)

感谢你愿意参与 ELYU。这里是公开的后端开发预览仓库，维护者可能不会每天查看消息；欢迎有具体依据、范围清晰的贡献，不承诺回复时间、合并时间或正式部署支持。

## 欢迎什么贡献

- 可稳定复现的 Bug 修复、已有功能的回归测试、文档与示例修正。
- 在不改变既有接口和权限边界的前提下，改进错误处理、可靠性、可维护性。
- 对新功能、协议变化、数据库迁移、认证与权限、角色行为规则或架构重构，先开 Issue 讨论必要性、兼容影响和方案，再决定是否实施。
- 官方客户端、前端界面和私有实现不在本仓库的贡献范围内。请不要为开发预览添加未经讨论的生产部署路径，或削弱认证、资源归属、撤权、记忆删除、预算和回执等保护机制。

## 提交步骤

1. 在 [Issues](https://github.com/Elsa456-Cc/elyu-v2/issues) 和 [Pull Requests](https://github.com/Elsa456-Cc/elyu-v2/pulls) 中查重。已有修复时优先协作、复现或评审，不必重复提交。
2. Fork 本仓库，从最新 `main` 建立独立分支，例如 `fix/123-description` 或 `docs/description`。一个 PR 只解决一个明确的问题。
3. 阅读[本机开发测试教程](docs/DEPLOYMENT.md)和[开发者指南](ELYU-B07-Developer-Guide.md)。使用临时目录、合成数据和模拟上游；不要使用真实用户数据、真实账户或密钥。实际模型调用需要部署者授权与预算，不是 PR 的默认验收条件。
4. 进行与改动相符的检查，写清命令、运行环境、预期与实际结果。新增功能或修复应尽量包含能观察到问题的回归验证；未运行或未通过的检查如实标明。

```sh
# Node.js 24；全仓校验适用于未修改的已发布版本。
sha256sum -c SHA256SUMS
(cd backend && npm test)
# 仅当相关认知逻辑受影响时，运行专项测试：
(cd backend && node --require ./test/local-only.cjs --test server/cognition/test/*.test.mjs)
# 接口、契约或示例改动（需要 Python jsonschema）：
python3 check-docs.py
```

校验清单应对应候选版本。若 PR 修改或新增公开文件，请在最终候选中更新 `SHA256SUMS`，保留未修改文件的哈希，不将清单本身、生成的数据库、日志或本地配置加入清单。不要为了通过校验修改无关文件。

5. 创建 PR，说明解决的问题、范围、验证、兼容性与仍待验证的风险。AI 辅助开发或验证可以使用，请明确说明使用范围、人工核对情况及未验证事项；不要虚构测试、运行结果或个人贡献。
6. 等待维护者评审。未经维护者确认不要直接合并至 `main`。维护者可以要求缩小范围、更改方案，或关闭重复、缺少证据、超出范围的提交。

## 安全、隐私与素材

- 安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要在公开 Issue、PR、评论或 QQ 群中发布可利用细节、凭据或用户信息。
- 不要把 API Key、Token、密码、恢复码、设备凭据、真实聊天记录、数据库、完整日志或个人信息提交到 Git 历史。
- 尊重现有 [ELYU 后端社区许可 1.0](LICENSE)。本仓库属于源码公开（Source Available），不是 OSI 认可的开源许可；仅提交你有权提供并按现有许可分发的内容。引用第三方代码或素材时标明来源、适用许可及必要的版权声明。不要修改许可证或删除原作者署名。
- 请保持讨论尊重、聚焦技术问题。贡献者应如实标明自己的工作；复现、评审、测试和文档同样有价值，不把贡献数量当排名。

## English

Thank you for helping ELYU. This is a public backend development preview. The maintainer may not check it daily; focused, evidence-backed contributions are welcome, but no response time, merge schedule, or production support is promised.

### Contribution scope

- Reproducible bug fixes, regression checks for existing behavior, documentation and examples.
- Reliability, error-handling and maintainability improvements that retain existing interfaces and authorization boundaries.
- Discuss new features, protocol changes, database migrations, authentication and authorization, character-behavior rules, and architecture changes in an Issue before implementing them.
- The official client, frontend and private implementation are outside this repository's scope. Do not introduce an unreviewed production deployment path or weaken authentication, resource ownership, revocation, memory deletion, budget or receipt safeguards.

### Workflow

1. Search existing [Issues](https://github.com/Elsa456-Cc/elyu-v2/issues) and [Pull Requests](https://github.com/Elsa456-Cc/elyu-v2/pulls). Prefer collaborating, reproducing or reviewing an existing fix over duplicating it.
2. Fork the repository and branch from current `main`, e.g. `fix/123-description` or `docs/description`. Keep one clear problem per PR.
3. Read the [local development and testing guide](docs/DEPLOYMENT.md#english) and [developer guide](ELYU-B07-Developer-Guide.md). Use temporary directories, synthetic data and mock upstreams; never use real user data, accounts or credentials. Real-model calls require the deployer's authorization and budget and are not a default PR acceptance test.
4. Run checks appropriate to the change and state the command, environment, expected and observed results. Prefer regression verification that demonstrates the behavior; truthfully record unrun or failed checks. The commands above apply to both languages. When updating public files, refresh `SHA256SUMS` for the final candidate, retain unchanged hashes, and exclude the manifest itself, generated databases, logs and local configuration. Do not alter unrelated files just to pass a check.
5. Open a PR describing the problem, scope, evidence, compatibility and remaining uncertainty. AI-assisted development or verification is welcome; disclose the scope, human review and what was not verified. Do not invent tests, results or authorship.
6. Wait for maintainer review; do not merge directly into `main` without approval. The maintainer may request narrower changes, an alternative approach, or close duplicate, unsupported or out-of-scope submissions.

### Security, privacy and rights

- Follow [SECURITY.md](SECURITY.md) for private reports. Do not publish exploitable details, credentials or personal data in Issues, PRs, comments or public chat.
- Never commit API keys, tokens, passwords, recovery codes, device credentials, real chats, databases, full logs or personal information.
- Respect the existing [ELYU Backend Community License 1.0](LICENSE). This is source available, not an OSI-approved open-source license. Submit only material you have the right to provide and distribute under the existing license, identify third-party sources and licenses, and preserve required notices. Do not change the license or remove existing authorship.
- Keep discussions respectful and technical. Credit work accurately. Reproduction, review, tests and documentation all matter; contribution counts are not a ranking.
