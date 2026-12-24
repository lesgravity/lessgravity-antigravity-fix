<div align="center">

<a href="https://github.com/lesgravity/antigravity-fix">
  <img src="assets/icon.png" alt="antigravity-fix" width="112" />
</a>

# antigravity-fix

<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/Language-English-7C3AED?style=for-the-badge" alt="English" /></a>
  <a href="./README.ru.md"><img src="https://img.shields.io/badge/Язык-Русский-1F2937?style=for-the-badge" alt="Русский" /></a>
</p>

**Required Lessgravity plugin for Google Antigravity**

Routes **all** Antigravity model requests, account sign-ins, and quota checks through the official `agy` client — exactly the way the original Antigravity does. The official VSIX is downloaded unmodified from the VS Code Marketplace, kept up to date automatically, and rolled back to the last known working version if an upstream release breaks.

[![CI Tests](https://img.shields.io/github/actions/workflow/status/lesgravity/antigravity-fix/test.yml?style=flat-square&label=tests&labelColor=0e0e12&color=27272e)](https://github.com/lesgravity/antigravity-fix/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/lesgravity/antigravity-fix?style=flat-square&labelColor=0e0e12&color=27272e)](https://github.com/lesgravity/antigravity-fix/releases)
[![Lessgravity Plugin v2](https://img.shields.io/badge/Lessgravity-Plugin%20Platform%20v2-27272e?style=flat-square&labelColor=0e0e12)](https://github.com/lesgravity/Lessgravity)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-27272e?style=flat-square&labelColor=0e0e12&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-27272e?style=flat-square&labelColor=0e0e12)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-27272e?style=flat-square&labelColor=0e0e12)](./LICENSE)

</div>

---

## Why It Exists

Google Antigravity is designed to be accessed through Google's official client. Sending requests directly from a third-party app introduces three major problems:

1. **Account ban risk.** Direct requests differ from the official client (TLS fingerprint, headers, call sequence), which can cause Google to flag or suspend your account.
2. **Regional restrictions.** Local eligibility checks (`ineligible_tiers`) reject accounts before a request even leaves the machine. The plugin cleanly and reversibly bypasses this check inside its own isolated copy of `agy` without touching system files.
3. **Breaking protocol updates.** Google frequently updates the upstream protocol. The plugin fetches the latest official VSIX, verifies that it boots and passes health checks, and rolls back to the last confirmed working version if anything breaks.

That is why this plugin is **required**: Lessgravity installs it automatically on first Engine startup and displays a warning before allowing it to be disabled or removed.

> [!WARNING]
> **Do not disable or remove this plugin if you use Google Antigravity.**
> Without it, requests bypass the official client: sign-in, quota tracking, and regional restriction handling stop working reliably, and your Google accounts are placed at risk of suspension. Disabling the plugin requires explicit confirmation.

---

## Features

- **Zero forks or patches to upstream code** — the official `.vsix` is unpacked verbatim into `versions/<ver>/unpacked/extension/` and executed using its unmodified JavaScript bundle.
- **Direct API re-export** — [`server/lib/wrapper.mjs`](./server/lib/wrapper.mjs) and [`server/lib/wrapper.cjs`](./server/lib/wrapper.cjs) re-export `activate(context)` and `deactivate()` from the original extension (`{ csrfToken, get port() }`).
- **All model requests via `agy --hub` (fail-closed)** — a local loopback bridge (`127.0.0.1:0`) intercepts Lessgravity requests to `cloudcode-pa.googleapis.com/v1internal:*` via `provider.beforeRequest` (`replaceHeaders: true`, completely stripping Lessgravity's `Authorization` and `User-Agent` headers; if `agy --hub` is not ready, direct traffic is blocked rather than leaked straight to Google):
  - Automatically resolves model IDs (including `gemini-4-neon`, `gemini-4-neon-high`, `claude-*`) to the exact `.exa.codeium_common_pb.Model` protobuf enum via `GetCascadeModelConfigData` and exact `GET_MODEL_RESPONSE_THINKING_LEVEL_*` levels;
  - `StreamModelResponse` (`application/connect+json`, 5-byte framing with `deltaText` / `deltaThinking`) for streaming text responses;
  - `GetModelResponse` for tool-calling requests (`toolCalls`, `thinkingSignature`, `ModelUsageStats`) and unary calls.
- **Seamless account management in Lessgravity's native Accounts UI** — while the plugin is active, Lessgravity automatically delegates sign-in (`Login` / `SwitchLoginToAuthCode` / `SubmitLoginAuthCode`), model & quota sync (`GetLoadCodeAssist`, `GetAvailableModels`, `RetrieveUserQuotaSummary`), and sign-out/removal (`AuthLogout`) to `agy --hub`. No duplicate login buttons in plugin settings and zero direct Lessgravity requests to `cloudcode-pa.googleapis.com`.
- **Two account-switching modes (A / B)** — switchable in plugin settings without losing sessions.
- **Auto-updates & offline rollback** — periodic VS Code Marketplace checks, live health probes (`activate()` → `/healthz` + `GetAuthStatus`), automatic fallback across older versions when a release breaks, and a disk cache of verified working versions in `state.json` for instant offline rollback.
- **Headless-ready (Linux Docker / macOS / Node 22+)** — includes a minimal built-in `vscode` shim (`server/lib/vscode-shim.mjs`) with zero external npm dependencies.

---

## Architecture

```mermaid
flowchart LR
    LG["Lessgravity Engine\n(adapters.ts)"] -->|"provider.beforeRequest\n(replaceHeaders: true)"| Bridge["Loopback Bridge\n127.0.0.1:0\n(hub-protocol.mjs)"]
    LG -->|"/api/providers/antigravity/auth/*"| Auth["Auth Manager\n(auth-manager.mjs)"]
    Bridge -->|"ConnectRPC\nStreamModelResponse / GetModelResponse"| Hub["Official agy --hub\n(127.0.0.1:&lt;port&gt;)"]
    Auth -->|"Login / AuthLogout /\nGetAuthStatus / GetUserStatus"| Hub
    Loader["VSIX Loader & Version Manager\n(vsix-store + vscode-shim + loader)"] -->|"require(extension.js)\nunmodified VSIX"| Hub
    Hub -->|"Native TLS / OAuth / Protobuf"| Google["Google Antigravity\nCloud Backend"]
```

---

## Installation

**No manual installation is needed.** Lessgravity Engine automatically installs `antigravity-fix` as a global server plugin on startup and updates it in the background. If you previously had the legacy `lessgravity-antigravity-fix` plugin, it is automatically migrated along with its settings.

Simply open **Accounts → Add Account → Google Antigravity** and sign in with your Google accounts — authentication, model lists, and quotas will route through `agy --hub`.

Manual installation (if the plugin was removed):

1. Open **Plugins → Install Plugin** and paste `https://github.com/lesgravity/antigravity-fix`.
2. Or clone the repository and select the folder via **From Folder** (Desktop):

```bash
git clone https://github.com/lesgravity/antigravity-fix.git
```

---

## Account Switching Modes (`accountMode`)

| Mode | Value | How It Works | VS Code Parity |
| :--- | :--- | :--- | :--- |
| **B (Default)** | `per_account_hub` | Dedicated `agy --hub` process, isolated `HOME`, and `--app_data_dir=antigravity-<accountId>` per account in Accounts (sharing the `agy` binary and VSIX cache). | Full simultaneous isolation across multiple accounts |
| **A (Single Hub)** | `single_hub` | Single `agy --hub` process. Account switching runs `AuthLogout` → `Login`. | **100% identical to VS Code** |

---

## Plugin Settings (`settingsSchema`)

| Key | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `accountMode` | `select` | `per_account_hub` | Account isolation mode: `per_account_hub` (B) or `single_hub` (A). |
| `pinnedVersion` | `string` | `""` | Pin a specific VSIX version (e.g. `1.14.0`); leave empty for automatic updates. |
| `checkIntervalHours` | `number` | `6` | Background VS Code Marketplace update check interval (`1–168` hours). |
| `maxCachedWorking` | `number` | `5` | Number of verified working versions kept on disk for offline rollback (`1–20`). |
| `channel` | `select` | `production` | Antigravity release channel: `production` or `dogfood`. |

---

## HTTP Routes & UI Actions

### Plugin HTTP Routes (`/api/plugins/ext/<pluginId>/*` and `/api/providers/antigravity/auth/*`)

| Method | Path | Auth | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/status` | `user` | Active VSIX version, account mode, working version cache, and `agy --hub` status |
| `GET` | `/account/sync` | `user` | Full account sync (`GetAuthStatus`, `GetUserStatus`, `GetLoadCodeAssist`, `GetAvailableModels`, `RetrieveUserQuotaSummary`, `GetCascadeModelConfigData`) |
| `GET` | `/auth/status` | `user` | Native sign-in status (`GetAuthStatus` + `GetUserStatus`) |
| `POST` | `/auth/login` | `user` | Start official Google OAuth sign-in inside `agy --hub` |
| `POST` | `/auth/submit-code` | `user` | Complete sign-in with an OAuth authorization code / redirect URL |
| `POST` | `/auth/cancel` | `user` | Cancel an in-progress sign-in attempt |
| `POST` | `/auth/logout` | `user` | Sign out of the account (`AuthLogout`) |
| `POST` | `/auth/switch-account` | `user` | Switch accounts according to the configured `accountMode` (A / B) |
| `ALL` | `/hub/*` | `user` | Safe loopback proxy to the original `agy --hub` port |

### UI Actions in the Plugin Settings Card

- **Check for VSIX Update** (`check_update`)
- **Roll Back to Previous Working Version** (`rollback`)

*(Account sign-in, sign-out, account listing, and quota refreshes are managed directly in Lessgravity's main **Accounts** view.)*

---

## Programmatic Usage (ESM / CJS)

You can also import the plugin directly as a zero-dependency Node.js module (Node 22+):

```js
import { activate, deactivate } from "antigravity-fix"

const api = await activate()
console.log("agy --hub port:", api.port, "csrf:", Boolean(api.csrfToken))
// ...
await deactivate()
```

---

## Security

- **Zip-Slip protection** during VSIX extraction (pure-Node ZIP parser validates normalized entry paths).
- **Strict loopback isolation** (`127.0.0.1` only): the bridge accepts loopback traffic exclusively and requires a one-time `X-Lessgravity-Bridge-Token`; SSRF to external hosts is impossible.
- **Lessgravity header stripping** (`replaceHeaders: true`): external tokens and User-Agent strings never leak into `agy --hub`; all outbound traffic to Google is signed solely by the official `agy` binary.
- **Serialized atomic updates**: checks, upgrades, and rollbacks are serialized with a mutex to prevent race conditions during version switches.

---

## Repository Structure

```text
antigravity-fix/
├── lessgravity-plugin.json      # Lessgravity Plugin Platform v2 manifest
├── package.json                 # ESM / CJS entry points (0 dependencies)
├── .github/workflows/test.yml   # Node 22 CI test workflow
├── server/
│   ├── index.mjs                # Lessgravity Engine worker (lifecycle, actions, routes, provider)
│   └── lib/
│       ├── vsix-store.mjs       # Marketplace API, pure-Node ZIP/VSIX extractor (Zip-Slip guard), cache
│       ├── vscode-shim.mjs      # Minimal headless vscode API shim
│       ├── loader.mjs           # require() of original extension.js and health probe (/healthz + ConnectRPC)
│       ├── version-manager.mjs  # Auto-update, mutex, notifications, and offline rollback
│       ├── hub-protocol.mjs     # Gemini <-> agy --hub translation (StreamModelResponse / GetModelResponse)
│       ├── auth-manager.mjs     # Sign-in/sign-out in agy --hub and account modes A / B
│       ├── boundary.mjs         # Safe loopback boundary proxy to agy --hub
│       ├── wrapper.mjs          # ESM re-export of activate() / deactivate()
│       └── wrapper.cjs          # CJS re-export of activate() / deactivate()
└── tests/
    └── wrapper.test.mjs         # Unit & integration tests (ZIP, rollback, SSRF, protocol, auth A/B)
```

---

## Development & Tests

```bash
npm test
```

See our community guidelines: [CONTRIBUTING.md](./CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · [Security Policy](https://github.com/lesgravity/.github/blob/main/SECURITY.md).

---

## License

Licensed under the [MIT](./LICENSE) License.
