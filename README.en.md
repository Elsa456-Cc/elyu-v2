# ELYU

[简体中文](README.md) · **English**

AI companionship and interaction backend | 3.8.0 / B12

[Try the demos](docs/DEMO.md#english) · [Local development and testing guide](docs/DEPLOYMENT.md#english) · [Developer guide (Chinese)](ELYU-B07-Developer-Guide.md) · [API reference (Chinese)](API.md)

> **Community · QQ group: 479722109**
> Discuss ELYU, development and usage here, or report reproducible problems via [GitHub Issues](https://github.com/Elsa456-Cc/elyu-v2/issues). Please include the version and reproduction steps; redact credentials and personal data.
> **Contribute:** [Guide](CONTRIBUTING.md#english) · [Report an issue](https://github.com/Elsa456-Cc/elyu-v2/issues/new/choose) · [Security reporting](SECURITY.md#english) · [Contributors](https://github.com/Elsa456-Cc/elyu-v2/graphs/contributors). No response or merge schedule is guaranteed.

## About

ELYU is a developer-oriented backend for AI companions. It focuses on character behavior, contextual interaction, memory continuity, message receipts, authorization boundaries and cost control. This repository contains backend source, development examples, tests and documentation, not an official client or frontend.

**Development preview.** Local health checks, mock text integration and the legacy HTTP compatibility entry are available for local verification. An explicitly selected DeepSeek text entry can call a real provider using your own credentials and budget. Its release tests use a simulated upstream, not a live paid provider. Production authorization, real model/device/voice/tool end-to-end integration, backup restoration, public deployment and 72-hour endurance on a 2-core/2-GB host remain unverified.

**Deployment limitation:** This release is for development previews and local testing only. Neither local nor public production deployment is supported; do not use it to process real user data. A successful local startup or mock conversation does not establish production readiness.

## Feature map

| Area | Backend capability in the public source |
|---|---|
| Character and cognition | Context processing, interaction observation, behavioral rules and local cognition tests |
| Conversation and receipts | Streaming text, context handling, request IDs and receipt lookup on the dedicated DeepSeek path |
| Memory and data | Scoped memory, temporary conversations, revisions, offline archives and deletion records |
| Identity and authorization | Local owner claim, recovery codes, device proofs, scoped authorization and revocation |
| Model adapters | 14 provider presets plus custom configuration; four text protocol formats |
| Cost and reliability | Budget reservations, estimated settlement, duplicate suppression, limits, timeouts and failure states |
| Voice and music | Voice messages, transcription/synthesis adapters, playback receipts, music data and command contracts |
| Tools and tasks | Tool permissions, weather and other connector modules, draft tasks and pause/cancellation boundaries |
| Proactive companionship | Check-ins, care and interaction boundaries |
| Host and storage | SQLite data, installation/identity records, recovery contracts and isolation |

These are source-level capabilities, not a promise that every module is exposed through a public HTTP API. See the [reproducible demonstrations](docs/DEMO.md#english) for the runnable scope and test evidence.

## Quick start (no API key)

Verified environment: Linux, Node.js 24. From the repository root:

```sh
sha256sum -c SHA256SUMS
cd backend
npm test
DATA_DIR="$(mktemp -d)" node backend.mjs
```

In another terminal, run `curl http://127.0.0.1:8787/_healthz`. A successful response indicates local process/storage readiness, not a verified model connection. Press Ctrl+C in the startup terminal to stop. No npm dependencies or paid API key are needed for this path.

For a fresh checkout, mock conversation setup, and optional provider configuration, follow the [deployment guide](docs/DEPLOYMENT.md#english).

## Authentication and diagnostics (development preview)

Authentication failure handling and error responses have been hardened while retaining the existing account, device and business boundaries. On a rate-limit response, wait as directed rather than retrying repeatedly, restarting the server or disabling protection. The local preview is not a multi-tenant account service or a production security guarantee. See the [developer integration guide](ELYU-B07-Developer-Guide.md).

## Local demo

![Local test-output replay: streaming, receipts and deduplication](docs/assets/local-demo.gif)

*Replay of selected actual local test output, not a live screen recording. Synthetic data; no paid model calls.* [Reproduce it](docs/DEMO.md#english).

## Developer resources

- [Hands-on function demonstrations (bilingual)](docs/DEMO.md)
- [Local deployment walkthrough (bilingual)](docs/DEPLOYMENT.md)
- [Developer integration guide (Chinese)](ELYU-B07-Developer-Guide.md)
- [HTTP route index](docs/routes.md), [API notes](API.md), [OpenAPI document](docs/openapi.json)
- [Provider configuration (Chinese)](ELYU-B07-Providers.md), [DeepSeek text integration (Chinese)](ELYU-B10-DeepSeek.md)
- [Legacy HTTP entry (Chinese)](docs/传统API兼容入口.md), [Trusted host startup boundary (Chinese)](INSTALLER.md)
- [Public character behavior specification v1.6 (Chinese)](docs/角色行为规范-v1.6.md): a design/acceptance specification; this release retains the locally verified runtime v1.5 rules, not a complete v1.6 implementation.

## License and author's statement

[ELYU Backend Community License 1.0](LICENSE): source available, not an OSI-approved open-source license. Commercial integration, independent products and paid services are permitted; resale of ELYU source code itself, including modified copies, is not. The license text governs.

ELYU source is published free of charge. Its author has not sold the source on any platform or authorized individuals or organizations to act as source-code sales agents. Beware of paid downloads, “official” resale, or paid group access to obtain the source. Third-party service providers are responsible for their own paid products and services; they do not represent an official ELYU source sale or agency.

Please use the [official repository](https://github.com/Elsa456-Cc/elyu-v2) and its published information.

Project author: **Elsa**.

## Optional watchdog (development preview)

The original startup commands remain unchanged. The separate local supervisor optionally detects an unresponsive or exited child and attempts bounded recovery. It does not replay business requests or authorize production deployment. See [local watchdog validation](docs/WATCHDOG.md).
