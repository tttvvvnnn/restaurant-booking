# CMS-03.1. Совместимость Telegram OIDC

**Вердикт — CONDITIONAL GO.** Серверный Code Flow и модель локального сотрудника совместимы на уровне контракта и синтетического прототипа. Допуск CMS-03.2 к desktop-подключению зависит от реальной проверки подписанного `id` и `nonce` на отдельном тестовом клиенте. Автоматический вход по `sub`, имени и username исключён.

База — `ef3bbd00e843c7b6fe0ca342d1e0e0d9ed32634c`, merge PR №22. В [прогоне после merge](https://github.com/tttvvvnnn/restaurant-booking/actions/runs/51042492546) проверены результаты verify, release, publish и staging: все success. Архитектурная основа — [архитектура](CMS-01-architecture.md), [данные](CMS-01-data-model.md), [API](CMS-01-api.md), [безопасность](CMS-01-security.md) и [этапы](CMS-01-implementation-plan.md).

## Аудит действующего входа

- [main.py](../../backend/app/main.py) на `POST /api/v1/auth/telegram` проверяет initData через aiogram и BOT_TOKEN, требует user, принимает возраст от −30 секунд до 5 минут, проверяет существующего активного Staff и обновляет профиль. Успех возвращает 204 и HttpOnly cookie `booking_session` на 3600 секунд с Path=/api и SameSite=Lax. Secure зависит от HTTPS в PUBLIC_URL. Клиент Mini App сначала пробует текущую сессию, затем вход с initData. [Клиент](../../frontend/src/api.ts)
- [access.py](../../backend/app/access.py) извлекает числовой Telegram ID из подписанной ограниченной по возрасту cookie и проверяет роль по PostgreSQL на каждом защищённом запросе. [db.py](../../backend/app/db.py) хранит `staff.telegram_id` как bigint PK без auto-increment, роль admin/waiter, active, requested и изменяемый профиль. Модель не связывает Staff с одним заведением. Доступ сохраняется к обоим в пределах действующей роли.
- [admin.py](../../backend/app/admin.py) деактивирует Staff, сохраняя правило последнего активного администратора. Отзыв прекращает доступ при следующей проверке роли. Подписанная cookie без epoch потенциально снова пригодна при повторной активации до истечения TTL. Идентификатора сессии, одноразового учёта initData, общего отзыва и idle timeout сейчас нет.
- Переиспользовать проверку сотрудника, policy ролей и существующие доменные guards. В будущем добавить отдельный OIDC adapter и desktop session store, объединяя только доверенный actor. Один успешный OIDC вход не создаёт Staff, не меняет роль и не инициирует запрос доступа через бота.

## Матрица совместимости

Проверены [официальный Telegram Login](https://core.telegram.org/bots/telegram-login), [discovery](https://oauth.telegram.org/.well-known/openid-configuration) и [JWKS](https://oauth.telegram.org/.well-known/jwks.json). Реальная авторизация в этом этапе не выполнялась для всех строк.

| Свойство | Подтверждение Telegram | Автоматическая проверка / открытый вопрос |
|---|---|---|
| Code Flow + PKCE S256 | Discovery объявляет code, authorization_code и S256; обмен кода server-side с client authentication | Authlib строит запрос с S256 и передаёт verifier синтетическому token endpoint. Реальный обмен и отклонение неверного verifier — smoke |
| State | Официальный Code Flow передаёт state; проверка и привязка к браузеру лежат на приложении | Неверный, истёкший и повторный callback не обменивают код |
| Nonce | Описан для Login library, отсутствует в claims_supported discovery и в примере серверного запроса | Синтетически требует точный nonce и отклоняет отсутствующий. Подтвердить передачу и возврат именно в Code Flow; отсутствие блокирует утверждённый профиль |
| Issuer, audience, JWKS, подпись, TTL | Issuer `https://oauth.telegram.org`, audience — Client ID, JWKS опубликован. RS256 — default, discovery предлагает и другие алгоритмы | Проверяются через joserfc с RS256 allowlist и ключом синтетического провайдера. Неверный ключ, issuer, audience, azp и истёкший токен отклоняются |
| Redirect URI | BotFather регистрирует точные Allowed URLs | Callback на другом origin и URI с лишним slash отвергаются до обмена. Публичная регистрация остаётся smoke |
| Scopes и ID | `openid` обязателен. `profile` документирует `id`, хотя discovery не перечисляет его в claims_supported. Отдельного UserInfo нет | Минимум для сопоставления — `openid profile`. Подтвердить наличный числовой `id` на реальном клиенте |
| Недоступность провайдера | Discovery объявляет адреса, эксплуатационная доступность тестом не гарантируется | Синтетическая сетевая ошибка и отказ token endpoint не предоставляют идентичность и не допускают повтор того же callback |

| Идентификатор | Источник и назначение |
|---|---|
| `initData.user.id` | Подтверждённое aiogram доказательство Mini App, текущий ключ для Staff |
| OIDC `id` | Числовой Telegram user ID из подписанного ID token при profile. Кандидат для сравнения со Staff после реального smoke |
| OIDC `sub` | Строковый subject. Идентичность хранится как (issuer, client_id, subject) → существующий Staff. Значения id и sub могут отличаться, это допустимо |
| Имя, username и телефон | Атрибуты профиля. Ни сопоставление, ни вычисление прав по ним не выполняются |

После smoke привязку разрешать только при однозначном совпадении проверенного id с активным Staff. При дальнейших входах сравнивать также сохранённую связь subject со Staff; изменившийся, дублирующийся или конфликтующий subject отклонять и расследовать. При недоступном ID предложить владельцу отдельную двухканальную привязку из уже авторизованной Mini App, без эвристик.

```mermaid
sequenceDiagram
  participant B as Браузер
  participant A as Серверный клиент
  participant T as OIDC
  participant S as Staff
  B->>A: Начать вход
  A-->>B: Redirect со state, nonce и PKCE
  B->>T: Авторизация
  T-->>B: Callback code и state
  B->>A: Callback
  A->>A: Проверить и потребить попытку
  A->>T: Обмен кода с verifier
  T-->>A: ID token
  A->>A: Проверить ключ, claims и nonce
  A->>S: Найти активного сотрудника по id
  S-->>A: Локальная роль либо отказ
```

## Изолированный прототип

[spike.py](../../experiments/telegram_oidc/spike.py) принимает только HTTPX MockTransport и fixture Staff, не запускает HTTP-сервер и не импортирует приложение. Синтетические ключи создаются при запуске тестов и не сохраняются. In-memory попытка рассчитана на один процесс. В реальном приложении нужны привязанный к браузеру серверный state, durable одноразовое потребление и TTL.

```powershell
uv run --no-project --python 3.12 --with 'Authlib==1.10.0' --with 'joserfc==1.8.0' --with 'httpx==0.29.0' --with 'pytest==9.2.0' python -m pytest -q experiments/telegram_oidc
```

Рекомендуется **Authlib 1.10.0** для OAuth2 client и **joserfc 1.8.0** для JOSE/claims. Authlib требует Python ≥3.11, cryptography ≥45.0.1 и joserfc ≥1.6.8. Базовый контейнер проекта использует Python 3.12. FastAPI 0.165.1 и aiogram 3.34.0 не используются API OAuth-клиента. HTTPX 0.29.0 совпадает с backend dev lock, для серверной интеграции через Authlib его статус runtime нужно отдельно согласовать. Синхронный клиент годится для эксперимента; в async handler использовать AsyncOAuth2Client либо синхронный endpoint с bounded timeout. Риски — обновления JOSE/cryptography и wheel-совместимость, устаревающий authlib.jose, безопасная ротация JWKS и отсутствие UserInfo. Альтернатива — поддерживаемый OAuth-клиент плюс отдельный JOSE-валидатор, с большим объёмом интеграции. Не вводить ручную реализацию подписи или PKCE. Runtime lock проекта не изменён. [Метаданные Authlib](https://pypi.org/project/Authlib/) · [Метаданные joserfc](https://pypi.org/project/joserfc/)

## Действия владельца для реального smoke

1. Согласовать отдельный тестовый бот и тестовый OIDC client, вне production. Подготовить два подконтрольных тестовых аккаунта с локальными ролями admin/waiter и отдельный неизвестный или отключённый аккаунт. Использовать Mini App того же тестового окружения для доказательства Telegram ID.
2. Согласовать отдельный HTTPS origin для изолированного smoke-клиента без маршрутизации в действующую админку. Для целевого staging потребуется A-запись `test.admin.tvpngate.cc` на подтверждённый staging ingress или CNAME на выделенное имя ingress. AAAA только при рабочем IPv6 и TLS. Для будущего production то же для `admin.tvpngate.cc` с отдельным production ingress и сертификатом. Целевые callback — `https://test.admin.tvpngate.cc/api/v1/auth/desktop/callback` и `https://admin.tvpngate.cc/api/v1/auth/desktop/callback`. Если изолированный smoke использует другой origin, регистрируется именно его точный URI. Здесь DNS и прокси не менялись.
3. В BotFather для тестового бота открыть Login Widget, добавить разрешённый origin и точный HTTPS callback, оставить профиль RS256. Владелец передаёт Client ID и Client Secret напрямую в закрытое хранилище среды или локальный защищённый файл вне Git. Имя переменных можно согласовать как `TELEGRAM_OIDC_CLIENT_ID` и `TELEGRAM_OIDC_CLIENT_SECRET`. BOT_TOKEN Mini App и секрет приложения/сессии остаются отдельными. Никаких токенов, секретов, callback query или персональных данных в чат, отчёт и логи.
4. Выполнить Code Flow дважды с PKCE S256 и свежими state/nonce. На сервере проверить точный callback, issuer/audience/JWKS/TTL и nonce. Сравнить in-memory проверенный claim id с результатом валидированного initData и ссылкой на тестовый Staff. В отчёт записать только булевы результаты: claim присутствует, тип корректен, совпадение да/нет, subject стабилен, nonce совпал, роль получена из Staff. Сами ID, токены и initData не сохранять.
5. Проверить другой redirect URI, старый callback, неизвестный и неактивный Staff, невозможность повышения роли. Если provider не возвращает id или nonce, остановить подключение и вынести совместимый вариант на согласование.

## Результаты локальных тестов

Python 3.12.16: 23 синтетических теста OIDC прошли. Существующий backend suite: 29 passed, 65 skipped; пропущены проверки с мигрированной PostgreSQL, включая полноценный маршрут входа и чтение заведений. Локально доступны и пройдены проверки отсутствующей сессии, просроченного и изменённого initData. Authlib 1.10.0 выдаёт предупреждение о deprecated HTTPX-адаптере при httpx 0.29.0. Перед runtime-решением проверить рекомендованный адаптер httpx2 и совместимость зависимостей проекта. Синтетический тест проверяет разделение токенов: JWKS запрашивается отдельным клиентом без Authorization.

## Рекомендации CMS-03.2 и риски

- `staff_oidc_attempt`: browser binding, state digest, защищённый verifier, nonce, TTL, атомарное потребление до обмена. Ограничить повторы и время ожидания. Кешировать JWKS только доверенного issuer, ограничить обновление на неизвестный kid.
- `staff_oidc_identity`: уникальная тройка issuer/client/subject и один сотрудник на клиента. Хранить каноническую связь без ролевых claims.
- `staff_desktop_session`: случайный непрозрачный идентификатор, digest в PostgreSQL, host-only secure cookie, CSRF для мутаций, абсолютные 12 часов и 60 минут idle. Фоновое чтение не продлевает сессию. Проверять актуальные epoch, active и роль каждый запрос.
- Общий выход атомарно увеличивает Staff.session_epoch и auth_not_before, отзывает desktop и Mini App. Сначала развернуть совместимое чтение, затем отвергать старые cookie без epoch при включении общего отзыва. Одноразово потреблять проверенное каноническое initData в транзакции Staff, сохранить секундную проверку и обе очередности гонки из [CMS-01 Security](CMS-01-security.md). Повтор после отзыва не выдаёт действующую cookie.
- Разнести окружения по ботам, audience, точным redirect URI, ключам подписания сессий, БД и клиентам. Rollback должен сохранять проверку epoch после активации нового режима.

| Приоритет | Риск и граница |
|---|---|
| P0 | Реальный Code Flow не подтвердил id, nonce и сопоставление. Блокер desktop-входа до smoke |
| P0 | Повтор callback, старые initData и cookie после logout-all. Требуются транзакционные тесты в CMS-03.2 |
| P1 | Смешение окружений, неизвестный kid, недоступность Telegram. Пропуск проверки недопустим, сессии booking продолжают работать через действующий механизм |
| P2 | Зависимости и поведение JWKS при ротации. Проверить pins, wheel и поддерживаемые версии на целевом образе |
| P3 | Диагностика smoke должна быть воспроизводимой по boolean-результатам без персональных данных |

Блокер живой проверки — отдельный разрешённый Telegram client с тестовыми аккаунтами и настроенным изолированным HTTPS callback. Эксперимент не подключён к роутам, не выдаёт рабочую сессию и не изменяет Mini App, booking, DNS, Nginx и инфраструктуру.
