# Бронирования ресторана и пивного бара

[Спецификация](SPEC.md) описывает первую версию. [Макеты](mockups/) показывают согласованные экраны. [Прототип](prototype.html) использует демонстрационные данные. React-приложение находится в `frontend/`, API, бот и обработчик уведомлений — в `backend/`.

## Сборка и проверки

GitHub Actions устанавливает зависимости из lock-файлов, применяет миграции на тестовой PostgreSQL, запускает проверки и интеграционные тесты. CI генерирует OpenAPI и TypeScript-типы и сравнивает оба файла с коммитом. При расхождении проверка завершается ошибкой. Проверенные файлы передаются в задание сборки Docker-образов через артефакт `api-contract`.

После изменений API запустите команды из корня репозитория в Bash и включите оба сгенерированных файла в тот же коммит.

```bash
(cd backend && uv sync --locked --python 3.12 && uv run --locked python export_openapi.py > openapi.json)
(cd frontend && npm ci && npm run api:generate)
```

Release Please определяет следующую версию по Conventional Commits в `main`. Используйте `feat:` для нового, `fix:` для исправлений и помечайте несовместимые изменения `!` или `BREAKING CHANGE`. Пока версия ниже `1.0.0`, несовместимые изменения повышают `y`, как в Trenio. После проверок GitHub создаёт или обновляет релизный PR. Слияние этого PR публикует запись в GitHub Releases, changelog и тег `vX.Y.Z`.

GitHub Actions встраивает версию из Git-тега в оба Docker-образа. Сборка между релизами получает суффикс `+sha.<короткий коммит>`. Для тега `vX.Y.Z` опубликованные образы дополнительно получают тег `X.Y.Z` в GHCR. Выкладка использует digest образов. Номер сборки виден в настройках staging.

## Окружения

| | Production | Staging |
|---|---|---|
| Адрес | rest.tvpngate.cc | rest-staging.tvpngate.cc |
| Каталог пользователя деплоя | `~/rest-bot` | `~/rest-bot-staging` |
| `BOOKING_COMPOSE_PROJECT` | `restaurant-booking` | `restaurant-booking-staging` |
| Выкладка | Вручную владельцем из `main` после успешного staging | Автоматически из `main` |

У каждого окружения свои секреты, база, бот и параметры уведомлений. Текущий том `restaurant-booking_postgres` относится к production. Перед изменением параметров работающего production сохраните копию базы.

## Подключение staging

1. Создайте GitHub-репозиторий и сделайте проверку `verify` обязательной для слияния в `main`. После проверок ветка `main` собирает и проверяет образы, затем публикует их в GHCR.

   Для Release Please добавьте секрет Actions `RELEASE_PLEASE_TOKEN`. Выдайте fine-grained токену доступ только к этому репозиторию и права чтения и записи для Contents, Issues и Pull requests. PR от этого токена запускает обычные проверки GitHub Actions. До настройки секрета CI продолжает выкладывать сборки в staging.
2. На сервере установите Docker с Compose, подготовьте пользователя деплоя с доступом к Docker и создайте `~/rest-bot-staging/.env` с правами `0600`. Укажите отдельные надёжные `POSTGRES_PASSWORD` и `SESSION_SECRET`, `OWNER_TELEGRAM_ID`, `PUBLIC_URL=https://домен` и `BOOKING_COMPOSE_PROJECT=restaurant-booking-staging`. Выберите режим HTTPS ниже. GitHub Actions передаёт временный токен чтения GHCR на время выкладки.
3. Создайте GitHub Environment `staging` и задайте секреты `STAGING_HOST`, `STAGING_USER`, `STAGING_SSH_KEY`, `STAGING_KNOWN_HOSTS`. Последний содержит проверенный публичный ключ SSH-сервера в формате known_hosts. Включите деплой переменной репозитория `STAGING_ENABLED=true`. Первый релиз может запустить HTTPS и API с пустым `BOT_TOKEN`.
4. Создайте тестового бота в BotFather и укажите публичный HTTPS URL как Main Mini App. Добавьте токен в серверный `.env` и повторите выкладку. Бот использует polling. Проверьте `/start`, открытие приложения и ссылку на бронь из напоминания. Добавьте бота в рабочую группу и укажите её ID в настройках обоих заведений.
5. Скрипт выкладки скачивает образы по digest, перед последующими миграциями сохраняет дамп и при сбое запуска возвращает предыдущие образы. Для отката миграции должны оставаться совместимыми с предыдущим релизом.

### HTTPS на сервере

**Действующий Nginx.** Укажите `SITE_ADDRESS=:80`, `PUBLISH_ADDRESS=127.0.0.1`, `HTTP_PORT=8080` и `HTTPS_PORT=8443`. Если локальные порты заняты, выберите свободные. Создайте отдельный HTTPS-виртуальный хост для тестового поддомена в Nginx и направьте его на указанный HTTP-порт. Перед сменой конфига проверьте его через `nginx -t`.

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Этот блок относится к HTTPS-виртуальному хосту. TLS и редирект HTTP → HTTPS обслуживает Nginx. Публичный `PUBLIC_URL` всё равно начинается с `https://`.

Если Nginx запущен в Docker, прокси может обращаться к адресу шлюза своей сети. Для этих окружений используется `172.29.0.1`, HTTP-порт production `28086` и HTTP-порт staging `28088`.

**Caddy на отдельном сервере.** Укажите `SITE_ADDRESS=домен`, `PUBLISH_ADDRESS=0.0.0.0`, `HTTP_PORT=80` и `HTTPS_PORT=443`. Проверьте DNS и доступность портов. Caddy получает и продлевает сертификат автоматически. На сервере, где Nginx держит порты 80/443, прямой режим Caddy включают после отдельного переключения.

## Production и копии

**Merge Release PR → успешный staging → Run workflow → production.** Владелец открывает **Actions → Deploy verified release to production → Run workflow**, выбирает `main` и нажимает **Run workflow** без параметров. Это подтверждает выкладку последнего стабильного релиза. Workflow сам находит успешный staging для точного SHA тега и использует оба digest из проверенного артефакта. Если артефакт недоступен, выкладка останавливается.

Секреты `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS` храните в отдельном GitHub Environment `production`. [Настройка, ограничения, повтор и откат](docs/release-promotion.md)

После выбора места для копий подключите ежедневный запуск `bash ~/rest-bot/current/backup.sh /путь/к/копиям` от пользователя деплоя. Скрипт записывает архив атомарно и проверяет его содержание. `bash ~/rest-bot/current/restore.sh /путь/к/копии.dump booking_restore` проверяет восстановление в новую базу. Для переноса остановите записи и уведомления на старом сервере, перенесите финальный архив и восстановите его до переключения DNS. Срок хранения и внешнее хранилище настраиваются отдельно.

Для копий и проверок восстановления staging укажите `REST_BOT_HOME="$HOME/rest-bot-staging"` перед запуском соответствующего скрипта из staging-релиза.
