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
5. **Минимальная граница**:
   - Запросы через `/api/plugins/ext/<pluginId>/hub/*` пробрасываются напрямую в локальный `agy --hub` с `x-codeium-csrf-token` и строгой защитой от SSRF/подмены хоста.
   - В `provider.beforeRequest` не добавляются никакие сторонние заголовки, которых нет в оригинальном клиенте.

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
