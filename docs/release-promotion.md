# Продвижение официальных релизов

| Триггер | Действия |
|---|---|
| Pull request | Серверные, клиентские и браузерные проверки, миграции, сверка OpenAPI и тесты продвижения |
| Обычный push в main | CI, Release Please, сборка и проверка образов, GHCR, staging при `STAGING_ENABLED=true` |
| Merge Release PR | CI, опубликованный GitHub Release и тег на точном SHA, сборка и staging |
| Успешный staging официального релиза | Production ждёт Approve и использует digest из `verified-isolated-staging-release` |
| Ручной production | Actions → **Deploy verified release to production** → **Run workflow** на main с ID staging-прогона текущего официального релиза |

На повторном прогоне или ручном запуске основного CI на main можно продолжить уже опубликованный релиз. Для этого точный SHA прогона должен совпасть с официальным тегом. Повтор только упавшего production использует существующий успешный staging и его артефакт. При полном повторе CI повторяется staging с опубликованными для новой попытки digest. После явного Reject новый запрос оформляется новым ручным прогоном.

Автоматический и ручной пути используют очередь `production-deploy`. После Approve, перед удалённым запуском и на сервере под блокировкой сверяется новейший стабильный релиз. Под блокировкой действует дополнительная проверка против установленной версии. При недоступности GitHub API выкладка останавливается. Для старого артефакта без метаданных ручной путь сверяет SHA исходного прогона с актуальным официальным тегом и использует те же digest с текущими скриптами отката.

## GitHub Environment

1. Откройте **Settings → Environments → production → Deployment protection rules**.
2. Включите **Required reviewers**, добавьте хотя бы одного пользователя или команду с доступом к репозиторию и сохраните. Для запрета собственного одобрения включите **Prevent self-review** и добавьте второго доступного ревьюера.
3. Снимите **Allow administrators to bypass configured protection rules**.
4. В **Deployment branches and tags** выберите **Selected branches and tags** и добавьте правило типа **Branch** для `main`. Задача использует прогон `main` при выпуске официального тега.
5. Проверьте секреты окружения `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS`. Staging использует отдельное окружение, секреты и базу.
6. На будущем официальном релизе убедитесь, что задача ждёт **Review deployments**. Проверьте SHA, затем нажмите **Approve and deploy** либо отклоните операцию. Workflow сверяет наличие обязательных ревьюеров, запрет обхода и запись Approve перед SSH.

В приватном репозитории доступность Required reviewers зависит от плана. Если переключателя нет, согласуйте подходящий план GitHub. Оба пути production остановятся перед SSH. [Правила GitHub для окружений](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

## Миграция и безопасный откат

Перед дампом и миграциями скрипт останавливает `notifications`. После запуска новых контейнеров проверяет фактические ссылки образов, публичные `/api/health/live` и `/api/health/ready`. После успешных проверок включает Telegram и выводит внутреннюю диагностику API, PostgreSQL, воркера и очереди. Сбой Telegram сопровождается предупреждением, бронирования продолжают работать.

При ошибке миграции остаётся прежний API. При отказе готовности прежние API и web запускаются с текущей базой. В обоих случаях доставка остаётся остановленной. Дамп проверяется через `pg_restore -l`. Восстановление дампа оформляется отдельной операцией.

На сервере из-под пользователя выкладки проверьте текущий выпуск и состояние очереди. Для staging используйте `$HOME/rest-bot-staging`.

```bash
root="$HOME/rest-bot"
active="$(readlink -f "$root/current")"
compose_booking() {
  docker compose --env-file "$root/.env" -f "$active/compose.yml" --profile telegram "$@"
}
compose_booking stop --timeout 25 notifications
compose_booking ps -a api db bot notifications
compose_booking exec -T api python -m app.notification_diagnostics
compose_booking logs --since 30m notifications
```

Если предыдущий API не содержит команды диагностики, проверьте очередь с помощью совместимого образа из проверенного staging и его утверждённых параметров подключения. Сверьте ревизию базы, ожидающие задания и частично отправленные сводки. Для восстановления доставки повторите выкладку актуального проверенного релиза. Старый воркер может повторить часть сводки или завершить незнакомое задание без отправки.

Если совместимость воркера в текущем выпуске подтверждена отдельно, его можно возобновить по digest из этого выпуска. После запуска проверьте новый heartbeat и очередь.

```bash
source "$active/images.env"
export API_IMAGE WEB_IMAGE
compose_booking up -d --no-deps notifications
compose_booking exec -T api python -m app.notification_diagnostics
```
