# Руководство по участию в разработке (Contributing)

Спасибо за интерес к **lessgravity-antigravity-fix**! Перед началом работы ознакомьтесь с [Кодексом поведения](./CODE_OF_CONDUCT.md).

## Принципы проекта

- **Ноль внешних npm-зависимостей** (`dependencies: 0`) — плагин работает на чистом Node.js 22+ и легко переносится в любой Docker-контейнер Lessgravity Engine.
- **Без форков оригинального VSIX** — расширение загружается из официального Marketplace и подключается через JS-обёртку и `vscode`-shim (`server/lib/vscode-shim.mjs`).
- **Fail-closed безопасность** — при неготовности `agy --hub` запросы не должны молча утекать напрямую в Google.

## Локальная проверка

```bash
npm test
```

## Правила для Pull Request

1. Создавайте ветку от `main` и добавляйте тесты в `tests/` для всех новых сценариев.
2. Не коммитьте скачанные `.vsix`, кэш `versions/`, `state.json`, OAuth-токены или личные пути (`/Users/...`).
3. Проверьте корректность манифеста `lessgravity-plugin.json` и прохождение `npm test`.
4. О критических уязвимостях сообщайте приватно через **Security → Advisories → Report a vulnerability**.
