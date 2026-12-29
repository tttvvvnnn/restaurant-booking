# Restaurant Booking

Бронирования, заявки с сайтов и CMS для ресторана и пивного бара.

- `backend/` — API, Telegram-бот, очередь уведомлений и миграции PostgreSQL.
- `frontend/` — Desktop и Telegram Mini App.
- `websites/` — три сборки Astro SSR, CMS preview и Publisher.
- `deploy/` — Compose, выкладка и резервное копирование.

[Архитектура](docs/ARCHITECTURE.md) · [Спецификация бронирования](SPEC.md) · [Локальный запуск сайтов](websites/ASTRO.md) · [Приём заявок](docs/WEB-02.md) · [CMS](docs/cms/CMS-FINAL-02-operations.md)

## Проверки

GitHub Actions собирает обязательный `verify` из проверок приложения и сайтов. При изменении API обновите оба файла контракта из корня репозитория в Bash.

```bash
(cd backend && uv sync --locked --python 3.12 && uv run --locked python export_openapi.py > openapi.json)
(cd frontend && npm ci && npm run api:generate)
```

Release Please формирует релизный PR из Conventional Commits в `main`. После слияния релизного PR публикуется тег `vX.Y.Z`. Образы продвигаются по digest.

## Эксплуатация

[Staging](docs/STAGING-01.md) · [Продвижение в production](docs/release-promotion.md) · [Backup и восстановление](docs/backups.md)

Режим `CMS_FULL_BACKUP=1` сохраняет PostgreSQL и три хранилища опубликованного контента в одном проверяемом архиве. Полные CMS-архивы в этом режиме автоматически не ротируются. Порядок включения и проверки описан в [регламенте CMS](docs/cms/CMS-FINAL-02-operations.md).
