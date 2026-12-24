<div align="center">

<a href="https://github.com/lesgravity/antigravity-fix">
  <img src="assets/icon.png" alt="antigravity-fix" width="112" />
</a>

# antigravity-fix

<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/Language-English-1F2937?style=for-the-badge" alt="English" /></a>
  <a href="./README.ru.md"><img src="https://img.shields.io/badge/Язык-Русский-7C3AED?style=for-the-badge" alt="Русский" /></a>
</p>

**Обязательный плагин Lessgravity для работы с Google Antigravity**

Прогоняет **все** запросы к моделям Antigravity, вход в аккаунты и проверку квот через официальный клиент `agy` — так же, как это делает оригинальный Antigravity. Официальный VSIX скачивается из VS Code Marketplace без модификаций, а плагин сам обновляет его и умеет откатываться на последнюю рабочую версию.

[![CI Tests](https://img.shields.io/github/actions/workflow/status/lesgravity/antigravity-fix/test.yml?style=flat-square&label=tests&labelColor=0e0e12&color=27272e)](https://github.com/lesgravity/antigravity-fix/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/lesgravity/antigravity-fix?style=flat-square&labelColor=0e0e12&color=27272e)](https://github.com/lesgravity/antigravity-fix/releases)
[![Lessgravity Plugin v2](https://img.shields.io/badge/Lessgravity-Plugin%20Platform%20v2-27272e?style=flat-square&labelColor=0e0e12)](https://github.com/lesgravity/Lessgravity)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-27272e?style=flat-square&labelColor=0e0e12&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-27272e?style=flat-square&labelColor=0e0e12)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-27272e?style=flat-square&labelColor=0e0e12)](./LICENSE)

</div>

---

## Зачем он нужен

Antigravity рассчитан на работу через официальный клиент Google. Если отправлять запросы напрямую из стороннего приложения, получаются сразу три проблемы:

1. **Риск блокировки аккаунтов.** Запросы выглядят не так, как у настоящего клиента (TLS-отпечаток, заголовки, порядок вызовов), и Google может пометить или заблокировать аккаунт.
2. **Региональные ограничения.** Локальная проверка доступности (`ineligible_tiers`) отклоняет аккаунты ещё до запроса. Плагин аккуратно и обратимо обходит её в своей изолированной копии `agy`, не трогая системные файлы.
3. **Ломающиеся обновления.** Google регулярно меняет протокол. Плагин тянет свежий официальный VSIX, проверяет, что он запускается, и при поломке откатывается на последнюю рабочую версию.

Поэтому плагин **обязательный**: Lessgravity устанавливает его автоматически при первом запуске движка, а при попытке отключить или удалить показывает предупреждение.

> [!WARNING]
> **Не отключайте и не удаляйте этот плагин, если вы используете Google Antigravity.**
> Без него запросы идут не через официальный клиент: вход, квоты и обход региональных ограничений перестают работать корректно, а аккаунты оказываются под риском блокировки. Отключение возможно только после явного подтверждения.

---

## Возможности

- **Ноль форков и патчей оригинала** — официальный `.vsix` распаковывается как есть в `versions/<ver>/unpacked/extension/` и исполняется оригинальным JS-кодом без единой правки.
- **Прямой ре-экспорт API** — [`server/lib/wrapper.mjs`](./server/lib/wrapper.mjs) и [`server/lib/wrapper.cjs`](./server/lib/wrapper.cjs) ре-экспортируют `activate(context)` и `deactivate()` оригинального расширения (`{ csrfToken, get port() }`).
- **Все запросы к моделям через `agy --hub` (fail-closed)** — локальный loopback-мост (`127.0.0.1:0`) перехватывает запросы Lessgravity к `cloudcode-pa.googleapis.com/v1internal:*` через `provider.beforeRequest` (`replaceHeaders: true`, полностью сбрасывая `Authorization` и `User-Agent` Lessgravity; при неготовности `agy --hub` прямой запрос блокируется, а не уходит напрямую в Google):
  - Автоматически резолвит ID моделей (включая `gemini-4-neon`, `gemini-4-neon-high`, `claude-*`) в точный protobuf-enum `.exa.codeium_common_pb.Model` через `GetCascadeModelConfigData` и точные уровни `GET_MODEL_RESPONSE_THINKING_LEVEL_*`;
  - `StreamModelResponse` (`application/connect+json`, 5-байтное фреймирование `deltaText` / `deltaThinking`) для потоковых текстовых ответов;
  - `GetModelResponse` для запросов с инструментами (`toolCalls`, `thinkingSignature`, `ModelUsageStats`) и unary-вызовов.
- **Прозрачное управление аккаунтами через стандартный UI «Аккаунты» Lessgravity** — при активном плагине Lessgravity автоматически делегирует в `agy --hub` вход (`Login` / `SwitchLoginToAuthCode` / `SubmitLoginAuthCode`), обновление моделей и квот (`GetLoadCodeAssist`, `GetAvailableModels`, `RetrieveUserQuotaSummary`) и удаление/выход (`AuthLogout`). Никаких дублирующих кнопок входа в настройках плагина и никаких прямых запросов Lessgravity к `cloudcode-pa.googleapis.com`.
- **Два режима смены аккаунтов (A / B)** — переключение в настройках плагина без потери сессии.
- **Автообновление и оффлайн-откат** — регулярная проверка Marketplace, health-проба (`activate()` → `/healthz` + `GetAuthStatus`), перебор более ранних версий при поломке и кэш подтверждённых рабочих версий в `state.json` для мгновенного оффлайн-отката.
- **Headless-совместимость (Linux Docker / macOS / Node 22+)** — встроенный минимальный `vscode`-shim (`server/lib/vscode-shim.mjs`) без единой внешней npm-зависимости.

---

## Архитектура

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

## Установка

**Ничего устанавливать вручную не нужно.** Движок Lessgravity при запуске сам ставит `antigravity-fix` как глобальный плагин сервера и обновляет его в фоне. Если у вас был старый плагин `lessgravity-antigravity-fix`, он автоматически переносится сюда вместе с настройками.

Достаточно открыть **Аккаунты → Добавить аккаунт → Google Antigravity** и войти в Google-аккаунты — вход, модели и квоты пройдут через `agy --hub`.

Ручная установка (если плагин был удалён):

1. Откройте **Плагины → Установить плагин** и вставьте `https://github.com/lesgravity/antigravity-fix`.
2. Либо клонируйте репозиторий и выберите папку кнопкой **Из папки** (Desktop):

```bash
git clone https://github.com/lesgravity/antigravity-fix.git
```

---

## Режимы смены аккаунтов (`accountMode`)

| Режим | Значение | Как работает | Соответствие VS Code |
| :--- | :--- | :--- | :--- |
| **B (по умолчанию)** | `per_account_hub` | Отдельный процесс `agy --hub`, изолированный `HOME` и `--app_data_dir=antigravity-<accountId>` на каждый аккаунт из раздела «Аккаунты» (общий бинарь `agy` и VSIX-кэш). | Полная изоляция нескольких аккаунтов одновременно |
| **A (один хаб)** | `single_hub` | Один процесс `agy --hub`. Смена аккаунта выполняется через `AuthLogout` → `Login`. | **Полностью идентично VS Code** |

---

## Настройки плагина (`settingsSchema`)

| Ключ | Тип | По умолчанию | Описание |
| :--- | :--- | :--- | :--- |
| `accountMode` | `select` | `per_account_hub` | Режим изоляции аккаунтов: `per_account_hub` (B) или `single_hub` (A). |
| `pinnedVersion` | `string` | `""` | Зафиксировать конкретную версию VSIX (например `1.14.0`); пусто = автообновление. |
| `checkIntervalHours` | `number` | `6` | Интервал фоновой проверки обновлений в VS Code Marketplace (`1–168` ч). |
| `maxCachedWorking` | `number` | `5` | Сколько подтверждённых рабочих версий хранить на диске для оффлайн-отката (`1–20`). |
| `channel` | `select` | `production` | Канал релизов Antigravity: `production` или `dogfood`. |

---

## HTTP-маршруты и UI-действия

### HTTP-маршруты плагина (`/api/plugins/ext/<pluginId>/*` и `/api/providers/antigravity/auth/*`)

| Метод | Путь | Авторизация | Назначение |
| :--- | :--- | :--- | :--- |
| `GET` | `/status` | `user` | Активная версия VSIX, режим аккаунтов, кэш рабочих версий и состояние `agy --hub` |
| `GET` | `/account/sync` | `user` | Полная синхронизация аккаунта (`GetAuthStatus`, `GetUserStatus`, `GetLoadCodeAssist`, `GetAvailableModels`, `RetrieveUserQuotaSummary`, `GetCascadeModelConfigData`) |
| `GET` | `/auth/status` | `user` | Нативный статус входа (`GetAuthStatus` + `GetUserStatus`) |
| `POST` | `/auth/login` | `user` | Запуск официального Google OAuth-входа внутри `agy --hub` |
| `POST` | `/auth/submit-code` | `user` | Завершение входа по OAuth-коду / URL |
| `POST` | `/auth/cancel` | `user` | Отмена активной попытки входа |
| `POST` | `/auth/logout` | `user` | Выход из аккаунта (`AuthLogout`) |
| `POST` | `/auth/switch-account` | `user` | Смена аккаунта согласно выбранному `accountMode` (A / B) |
| `ALL` | `/hub/*` | `user` | Безопасный проброс на loopback-порт оригинального `agy --hub` |

### UI-кнопки в карточке настроек плагина

- **Проверить обновление VSIX** (`check_update`)
- **Откатиться на предыдущую рабочую версию** (`rollback`)

*(Вход, выход, список аккаунтов и обновление квот управляются напрямую через основной интерфейс «Аккаунты» Lessgravity.)*

---

## Программное использование (ESM / CJS)

Плагин можно подключать напрямую как Node.js-модуль (Node 22+, 0 зависимостей):

```js
import { activate, deactivate } from "antigravity-fix"

const api = await activate()
console.log("agy --hub port:", api.port, "csrf:", Boolean(api.csrfToken))
// ...
await deactivate()
```

---

## Безопасность

- **Zip-Slip защита** при распаковке VSIX (pure-Node ZIP-парсер проверяет нормализованные пути).
- **Строгая loopback-изоляция** (`127.0.0.1` only): мост принимает запросы только с loopback и защищён одноразовым токеном `X-Lessgravity-Bridge-Token`; SSRF на внешние хосты невозможен.
- **Сброс заголовков Lessgravity** (`replaceHeaders: true`): внешние токены/User-Agent не протекают в `agy --hub`, все исходящие запросы к Google подписываются исключительно официальным бинарём `agy`.
- **Атомарная сериализация обновлений**: обновление, проверка и откат сериализуются мьютексом, исключая гонки при переключении версий.

---

## Структура репозитория

```text
antigravity-fix/
├── lessgravity-plugin.json      # Манифест Lessgravity Plugin Platform v2
├── package.json                 # Точки входа ESM / CJS (0 зависимостей)
├── .github/workflows/test.yml   # CI-прогон тестов на Node 22
├── server/
│   ├── index.mjs                # Воркер Lessgravity Engine (lifecycle, actions, routes, provider)
│   └── lib/
│       ├── vsix-store.mjs       # Marketplace API, pure-Node ZIP/VSIX распаковщик (Zip-Slip guard), кэш
│       ├── vscode-shim.mjs      # Минимальный headless vscode API shim
│       ├── loader.mjs           # require() оригинального extension.js и health-проба (/healthz + ConnectRPC)
│       ├── version-manager.mjs  # Автообновление, мьютекс, уведомления и оффлайн-откат
│       ├── hub-protocol.mjs     # Трансляция Gemini <-> agy --hub (StreamModelResponse / GetModelResponse)
│       ├── auth-manager.mjs     # Вход/выход в agy --hub и режимы смены аккаунтов A / B
│       ├── boundary.mjs         # Безопасный loopback-проброс в agy --hub
│       ├── wrapper.mjs          # ESM ре-экспорт activate() / deactivate()
│       └── wrapper.cjs          # CJS ре-экспорт activate() / deactivate()
└── tests/
    └── wrapper.test.mjs         # Unit- и интеграционные тесты (ZIP, откат, SSRF, protocol, auth A/B)
```

---

## Разработка и тесты

```bash
npm test
```

Подробнее о правилах участия: [CONTRIBUTING.md](./CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · [Security Policy](https://github.com/lesgravity/.github/blob/main/SECURITY.md).

---

## Лицензия

Распространяется под лицензией [MIT](./LICENSE).
