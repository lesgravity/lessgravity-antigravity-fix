# lessgravity-antigravity-fix

Минимальный плагин-прослойка для [Lessgravity](https://github.com/lesgravity/Lessgravity), который скачивает официальный VSIX `google.google-antigravity` из VS Code Marketplace, распаковывает его без каких-либо модификаций, подключает оригинальный `extension.js` через JS `require()`, поднимает официальный `agy --hub` и управляет версиями с автоматическим оффлайн-откатом.

## Принцип работы

1. **Без форка оригинала**: все файлы официального VSIX хранятся и исполняются неизменёнными (`versions/<ver>/unpacked/extension/`).
2. **Прямой ре-экспорт API**: `server/lib/wrapper.mjs` / `server/lib/wrapper.cjs` ре-экспортируют `activate(context)` и `deactivate()` оригинального расширения (`{ csrfToken, get port() }`).
3. **Headless-совместимость (Linux Docker / Node 22+)**: при запуске вне VS Code подключается минимальный `vscode`-shim (`server/lib/vscode-shim.mjs`), позволяющий `extension.js` скачать и запустить нативный `agy --hub` на `127.0.0.1:<port>`.
4. **Автообновление и оффлайн-откат**:
   - Периодическая проверка новых версий в VS Code Marketplace (`checkIntervalHours`).
   - Проверка работоспособности каждой версии (`activate()` → `csrfToken` + `port` → `/healthz` + ConnectRPC `GetAuthStatus`).
   - Если новая версия несовместима — уведомление в лог/KV и автоматический перебор более ранних версий назад до первой рабочей.
   - До `maxCachedWorking` (по умолчанию 5) подтверждённых рабочих версий сохраняются на диске в `state.json`, поэтому откат работает полностью без сети.
5. **Все запросы к моделям через `agy --hub`**:
   - Плагин поднимает локальный loopback-мост (`127.0.0.1:0`) и в `provider.beforeRequest` перенаправляет запросы Lessgravity с `cloudcode-pa.googleapis.com/v1internal:*` на этот мост (`replaceHeaders: true`, полностью сбрасывая `Authorization` и `User-Agent` Lessgravity).
   - Стриминговые текстовые запросы идут через ConnectRPC `StreamModelResponse` (`application/connect+json`, 5-байтное фреймирование `deltaText`/`deltaThinking`), запросы с инструментами и unary — через `GetModelResponse` (`toolCalls`, `thinkingSignature`, `usage`).
6. **Вход и смена аккаунтов внутри плагина**:
   - Авторизация целиком в `agy --hub`: `GetAuthStatus`, `GetUserStatus`, `Login`, `SwitchLoginToAuthCode`, `SubmitLoginAuthCode`, `CancelLogin`, `AuthLogout`. Lessgravity просто дёргает `/api/providers/antigravity/auth/*` (или `/api/plugins/ext/<id>/auth/*`).
   - Два режима смены аккаунтов (выбор в настройке `accountMode`):
     - **A (`single_hub`, по умолчанию, как в VS Code)**: один процесс `agy --hub`, смена аккаунта через `AuthLogout` → `Login`.
     - **B (`per_account_hub`)**: отдельный `agy --hub` и `--app_data_dir=antigravity-<accountId>` на каждый аккаунт.

## Установка в Lessgravity

В Lessgravity откройте **Плагины → Импорт / Создать → GitHub** и укажите:

```text
https://github.com/lesgravity/lessgravity-antigravity-fix
```

Либо импортируйте клонированную папку локально (вкладка **Импорт папки**).

## Структура

```text
lessgravity-antigravity-fix/
├── lessgravity-plugin.json      # Манифест Lessgravity Plugin Platform v2
├── package.json                 # Точки входа ESM / CJS (0 внешних зависимостей)
├── server/
│   ├── index.mjs                # Воркер Lessgravity Engine (onStart/onStop/onAction/onHttpRequest/provider)
│   └── lib/
│       ├── vsix-store.mjs       # Marketplace API, pure-Node ZIP/VSIX распаковщик (Zip-Slip guard), кэш версий
│       ├── vscode-shim.mjs      # Минимальный headless vscode API shim
│       ├── loader.mjs           # require() оригинального extension.js и проверка /healthz + ConnectRPC
│       ├── version-manager.mjs  # Автообновление, сериализация мьютексом, уведомления и оффлайн-откат
│       ├── hub-protocol.mjs     # Трансляция Gemini <-> agy --hub (GetModelResponse + 5-байт ConnectRPC StreamModelResponse)
│       ├── auth-manager.mjs     # Вход/выход внутри agy --hub и режимы смены аккаунтов A (single_hub) / B (per_account_hub)
│       ├── boundary.mjs         # Безопасный проброс запросов в loopback agy --hub
│       ├── wrapper.mjs          # ESM ре-экспорт activate() / deactivate()
│       └── wrapper.cjs          # CJS ре-экспорт activate() / deactivate()
└── tests/
    └── wrapper.test.mjs         # Автотесты (ZIP, перебор версий, оффлайн-откат, SSRF, live extension.js)
```

## Тесты

```bash
npm test
```

## Лицензия

[MIT](./LICENSE)
