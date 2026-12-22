# CMS-01. Модель данных

Гибрид. Реляционные сущности обеспечивают FK, порядок, область заведения и индексируемый каталог. JSONB подходит для типизированных блоков разной формы, версии схемы, дельт и неизменяемого плана. Полностью реляционные блоки требуют миграций на каждое поле. Один JSONB на сайт усложняет поиск использований медиа, точные конфликты и ограничения. Файловый снимок — производная публикации, оптимизированная для автономного чтения.

## Предложение по таблицам

19 новых таблиц, 0 обязательных изменений существующих таблиц. Ключи новых объектов UUID, время timestamptz, версии bigint. Автор ссылается на существующего сотрудника, FK не должен удалять историю при отзыве доступа. Индексы по области и порядку, внешним ключам, очередям по состоянию и дедлайну, журналу и публикациям по времени и области. Оперативные настройки и брони остаются в текущей схеме.

| Таблица | Поля и ограничения |
|---|---|
| cms_site | id, kind, venue_id, slug, generation. Один сайт на заведение и одна развилка, ограничение venue_id по kind. Адреса только в конфигурации |
| cms_section | site_id, key, revision, enabled, position, schema_version, data jsonb, updated_by/at; уникальный ключ в сайте; обязательные первый экран и контакты не переставляются |
| cms_section_revision | section_id, revision, base_revision, canonical jsonb, actor, saved_at, session_id; уникальная версия. Хранить базу в пределах окна конфликтов и pin кандидатов. Именованная копия черновиков перед восстановлением через тот же журнал с признаком сохранения |
| cms_category | section_id, parent_id, title, enabled, rank; родитель в той же секции и максимум один уровень, без циклов; удаление с restrict |
| cms_item | category_id, section_id, title, description, photo, composition, calories, flags, visible, available, rank; FK категории в пределах секции, flags четыре типизированные метки |
| cms_variant | item_id, title, amount_minor bigint, measures jsonb, rank, visible, available; цена ≥0, обязательна для продаваемого варианта, параметров может быть несколько |
| cms_media | site_id, name, mime, dimensions, bytes, upload_state, created_at/by. Логическое медиаизображение заменяется новой версией ссылки, байты существующего опубликованного пути не подменяются |
| cms_media_object | media_id, rendition, digest, bytes, storage_key. Уникальный immutable ключ в области, оригинал/миниатюра/форматы выдачи, PDF отдельный тип |
| cms_media_ref | site_id, media_id, holder_kind и holder_id, field_path; индекс обратного поиска; проверка владельца при записи; явные ссылки черновика, кандидата, истории и защищённой копии |
| cms_upload_job | media_id, state, attempts, claim_until, error_code, received_bytes, due_at; ретраи и карантин |
| cms_publish_plan | site_id, base_generation, revisions jsonb, manifest_digest, diff jsonb, actor, state, expires_at; неизменяемое тело кандидата |
| cms_publication | site_id, number, plan_id, state, manifest_key/digest, sections jsonb, actor, summary, published_at; уникальные (site,number) и plan_id; индексы по статусу и времени |
| cms_audit | site_id/venue_id, actor, object_type/id, action, safe_diff jsonb, edit_session_id, first/last_at; append-only для значимых действий, окно 180 дней |
| cms_idempotency | actor, scope, operation, key, payload_digest, result_ref, expires_at; уникальный составной ключ, повтор с другим телом запрещён |
| cms_notification_pref | scope, recipient policy, event, enabled; уникальная пара scope/event для выбранной политики, отдельно от booking |
| cms_incident | site_id nullable, fingerprint, status, opened/closed_at, delivery state; один открытый инцидент данного типа в области |
| staff_oidc_identity | issuer, client_id, subject, staff_id; уникальные identity tuple и staff в пределах клиента; зафиксированная привязка без автосоздания |
| staff_desktop_session | staff_id, opaque_token_digest, created_at, last_interaction_at, expires_at, revoked_at; уникальный digest, индекс активных сеансов сотрудника |
| staff_oidc_attempt | state_digest, browser_binding, PKCE verifier, nonce, expires_at, consumed_at; атомарное одноразовое потребление, короткий TTL |

```mermaid
erDiagram
  STAFF ||--o{ STAFF_OIDC_IDENTITY : maps
  STAFF ||--o{ STAFF_DESKTOP_SESSION : holds
  VENUE ||--o| CMS_SITE : owns
  CMS_SITE ||--o{ CMS_SECTION : contains
  CMS_SECTION ||--o{ CMS_SECTION_REVISION : versions
  CMS_SECTION ||--o{ CMS_CATEGORY : contains
  CMS_CATEGORY o|--o{ CMS_CATEGORY : parent
  CMS_CATEGORY ||--o{ CMS_ITEM : groups
  CMS_ITEM ||--o{ CMS_VARIANT : offers
  CMS_SITE ||--o{ CMS_MEDIA : owns
  CMS_MEDIA ||--o{ CMS_MEDIA_OBJECT : stores
  CMS_MEDIA ||--o{ CMS_MEDIA_REF : used
  CMS_MEDIA ||--o{ CMS_UPLOAD_JOB : processes
  CMS_SITE ||--o{ CMS_PUBLISH_PLAN : prepares
  CMS_PUBLISH_PLAN ||--o| CMS_PUBLICATION : produces
  CMS_SITE ||--o{ CMS_AUDIT : records
  CMS_SITE o|--o{ CMS_INCIDENT : observes
  CMS_SITE o|--o{ CMS_NOTIFICATION_PREF : configures
  STAFF ||--o{ CMS_IDEMPOTENCY : retries
  STAFF_OIDC_ATTEMPT {
    string state_digest PK
  }
```

## Редактор и каталоги

Акции, события, галерея, контакты, блоки главной и карточки развилки — шаблонные JSONB-объекты с устойчивыми UUID и схемой. Акции и события содержат краткий и полный текст, обложку, даты и время, условия, настройку кнопки брони, порядок и видимость. У акций дни недели, у событий стоимость в копейках. Галерея хранит связи с медиа и порядок. Каталог кухни и напитков использует категории и варианты. Единицы г, кг, мл, л, шт., см; величины decimal, деньги integer в копейках. У позиции название, категория, описание, фото, состав, калорийность, острое/вегетарианское/новинка/хит. Один вариант может описывать простую позицию. Категорию можно скрыть, переставить, перенести элементы, удалить пустую. Непустую удалять только с явным переносом в одной транзакции. Поддержать drag-and-drop и кнопки в обоих клиентах.

Публичный проектор опускает скрытые ветви целиком, не сбрасывая персональные настройки. Нет видимых вариантов — позиция не отображается, нет доступных среди видимых — позиция видима как отсутствующая, отдельные недоступные варианты помечаются. Пустые категории не выводятся. Отображение цен и вариантов требует проверки совместимости с текущей вёрсткой в CMS-02.

## История, миграции и очистка

Хранить последние 30 успешных публикаций на сайт, включая развилку. Версия содержит автора, дату, номер, описание, разделы, snapshot/digest и список необходимых immutable объектов. Журнал действий 180 дней независимо. Значимые границы (публикация, восстановление, удаление, смена доступности) всегда отдельны. Автосохранения агрегировать по сотруднику, ресурсу и edit session с сохранением первого и последнего значения и времён. Гостевые данные, токены и секреты исключаются по allowlist.

Очистка двухфазная: транзакционно пометить кандидатов, дождаться окна восстановления, ещё раз проверить ссылки под блокировкой сайта, удалить байты и записать результат. Активная/предыдущая валидная версия, история, черновики, планы, карантинные задания, незавершённые операции и backup pins защищены. Сроки временных планов, ключей и обычных редакционных баз согласовать; пока базовая версия очищена, конфликт возвращает необходимость обновить данные вместо слепого merge. История не заменяет ежедневные копии.

Expand → backfill → readers → enable writes → contract. Прочитать существующие snapshot и журнал, сверить копии обоих заведений, стабильными ключами сопоставить разделы, категории и медиа, импортировать цены и варианты с отчётом по неоднозначным строкам, создать исходные опубликованные baseline и развилку из опубликованных производных. Историю импортировать только когда доступны манифест и байты. Повторный импорт детектирует прежний digest. Артефакты и данные синтетически проверить восстановлением. Старые читатели поддерживаются двойным форматом на период перехода, новый формат включается после раздельной проверки каждого SSR. Переход на старый образ допускается только при совместимом указателе и формате. Копии PostgreSQL и контента связываются идентификатором поколения; восстановление сначала изолированное и проверяется целиком.
