# CMS-01. Модель данных

Гибрид. Реляционные сущности обеспечивают FK, порядок, область заведения и индексируемый каталог. JSONB подходит для типизированных блоков разной формы, версии схемы, дельт и неизменяемого плана. Полностью реляционные блоки требуют миграций на каждое поле. Один JSONB на сайт усложняет поиск использований медиа, точные конфликты и ограничения. Файловый снимок — производная публикации, оптимизированная для автономного чтения.

## Предложение по таблицам

Базовые 19 таблиц уточнены ниже. Предложение после ревью — 22 новые таблицы и расширение Staff для общего выхода. Ключи новых объектов UUID, время timestamptz, версии bigint. Автор ссылается на существующего сотрудника, FK не должен удалять историю при отзыве доступа. Индексы по области и порядку, внешним ключам, очередям по состоянию и дедлайну, журналу и публикациям по времени и области. Оперативные настройки и брони остаются в текущей схеме.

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

## CMS-FIX-02. Ограничения и дополнительные записи

Ниже NN означает NOT NULL; поля обязательны, кроме явно помеченных «?». Все FK по умолчанию RESTRICT при удалении и обновлении. Архив либо управляемое удаление в транзакции вместо каскадов. Staff FK — bigint → staff.telegram_id, заведение — varchar(24) → venues.id. Для FK через область добавлять UNIQUE (site_id,id) на цель и составной FK; для каталога аналогично (section_id,id). UUID генерируется один раз на сущность. CHECK покрывает простые домены и диапазоны. Сервис проверяет схемы JSONB и права, транзакция с блокировкой — межстрочные инварианты, refs и CAS. Mutable записи, меняемые человеком, получают bigint revision > 0; рабочие состояния меняются условным update по state/fence.

| Таблица | PK, NN-поля и ограничения PostgreSQL | Индекс, транзакции и жизненный цикл |
|---|---|---|
| cms_site | UUID id PK, slug text UNIQUE, kind enum, venue_id?, active_generation bigint ≥0, next_generation bigint > active, fence bigint ≥0; partial UNIQUE venue_id и chooser; CHECK согласованности kind/venue | Строка сериализации выпусков. Архивировать сайт; slug стабилен |
| cms_section | UUID id, site FK, key text, position int ≥0, enabled bool, revision bigint, schema_version int >0, data jsonb, updated_by Staff FK, updated_at timestamptz; UNIQUE (site,key) | (site,position,id); CAS, проверка крайних блоков и порядка |
| cms_section_revision | PK (section,revision), base_revision bigint?, canonical jsonb, actor FK, saved_at, edit_session_id UUID, kind enum и copy_label text? | (section,saved_at); immutable; именованная защитная копия закрепляет версии и refs до явного удаления. Обычные базы по TTL после согласования |
| cms_category | UUID id PK, section FK, parent_id? scoped FK, title text, enabled bool, rank int ≥0, revision; CHECK parent≠id | (section,parent,rank,id); глубина и цикл под блокировкой, удаление только пустой либо после переноса |
| cms_item | UUID id PK, section FK, category scoped FK, title text, description/composition text?, photo UUID? same-site FK, calories numeric? ≥0, flags JSONB, visible/available bool, rank int ≥0, revision | (category,rank,id); типы флагов сервисом, перенос обеих категорий в одной транзакции |
| cms_variant | UUID id PK, item FK, title text, minor_price bigint? ≥0, measures jsonb, visible/available bool, rank int ≥0, revision | (item,rank,id); отсутствие цены допустимо в незавершённом черновике, продаваемый вариант проверяется при публикации |
| cms_media | UUID id PK, site FK, name text, mime enum?, width/height int? >0, bytes bigint? ≥0, state enum, actor FK, created_at, revision | (site,state,created_at,id), поиск имени по нормализованному полю; тип и размеры обязательны для обработанного результата |
| cms_media_object | UUID id PK, site FK, media scoped FK, rendition enum, digest char(64), bytes bigint >0, storage_key text; UNIQUE (media,rendition), UNIQUE (site,storage_key) | (site,digest); объекты immutable, ключи удаляет GC после повторной сверки; dedup при совпадении байтов опционален |
| cms_media_ref | UUID id PK, site FK, media scoped FK, holder_kind enum, holder_id UUID, holder_revision bigint?, field_path text; UNIQUE NULLS NOT DISTINCT на области, держателе, версии и пути | (site,media); полиморфный держатель проверяется сервисом и транзакцией под lock, вместе с изменением владельца; pins и журналы сверяются дополнительно |
| cms_upload_job | UUID PK, media FK, state enum, attempts int ≥0, due_at, lease_until?, owner UUID?, error_code text?, received_bytes bigint ≥0 | partial (due_at,id) для активных; backoff, лимит попыток и TTL карантина после калибровки |
| cms_publish_plan | UUID PK, site FK, actor FK, base_generation bigint ≥0, revisions jsonb, manifest_digest char(64), diff jsonb, state enum, expires_at | (site,expires_at); immutable payload, consumed plan сохраняется пока нужен истории или операции |
| cms_publication | UUID PK, site FK, scoped plan FK UNIQUE, generation bigint >0, state enum, actor FK, expected_generation bigint, attempt int ≥0, fence bigint?, lease_until?, owner UUID?, manifest_key/digest?, prepared_at?, published_at?, summary text?, error_code?; UNIQUE (site,generation) | (site,state), (site,published_at desc); PREPARED требует digest/key, COMMITTED дату. 30 успешных, плюс фактически защищённые указатели, незавершённые intents не чистить |
| cms_audit | UUID PK, site FK?, actor Staff FK?, action/object_type text, object_id UUID?, operation_id UUID?, diff jsonb, first_at/last_at и CHECK first≤last; partial UNIQUE (operation_id,action) для событий выпуска | (site,last_at,id); служебные действия допускают null actor, TTL 180 дней, запись через сервис |
| cms_idempotency | PK (actor,scope,operation,key), actor FK, scope/operation/key text, payload_digest char(64), result_ref text, expires_at | (expires_at); транзакция с мутацией, для публикации дополнительно уникальный план, TTL по окну ретраев |
| cms_notification_pref | PK (scope,event), scope text, event enum, enabled bool, revision; scope валидируется как сайт или инфраструктура | Политика применяется при создании/доставке; удаляется администратором только по правилам настройки |
| cms_incident | UUID PK, site FK?, fingerprint text, state enum, opened_at, closed_at?; unique открытого инцидента по (site,fingerprint) с NULLS NOT DISTINCT | (state,opened_at); debounce и закрытие под транзакционной блокировкой, TTL закрытых согласовать |
| staff_oidc_identity | PK (issuer,client_id,subject) text, staff bigint FK, linked_at; UNIQUE (issuer,client_id,staff) | Отвязка отдельным аудитируемым действием после отзыва, автоматического создания Staff нет |
| staff_desktop_session | UUID PK, staff FK, token_digest char(64) UNIQUE, epoch bigint ≥0, created_at, last_interaction_at, expires_at, revoked_at?; CHECK последовательности времён | (staff,revoked_at,expires_at); 12 ч/60 мин, очистка после срока хранения метаданных |
| staff_oidc_attempt | state_digest char(64) PK, browser_binding bytea, verifier bytea, nonce text, expires_at, consumed_at?, initiated_at | (expires_at), условное consume; короткий TTL, verifier защищён и удаляется с попыткой |

Предлагаемое расширение до **22 новых таблиц, 1 существующая таблица изменяется**. Три записи нельзя безопасно подменить общим JSON без потери очереди, pins и восстановления.

| Добавление | Контракт и обоснование |
|---|---|
| cms_outbox | UUID PK, event_key text UNIQUE, site FK?, operation_id? FK либо incident_id? FK, recipient bigint FK, event enum, payload jsonb, status enum, due_at, attempts int ≥0, lease_until?, error_code?; индекс активных сообщений (due_at,id). Запись в транзакции события, независимые ретраи, проверка активного администратора перед отправкой. TTL доставленных согласовать |
| cms_backup_set | UUID PK, state enum, created_at, generations jsonb, inventory_digest?, db_dump_digest?, storage_locator?, finished_at?; индекс (state,created_at). Три поколения и pins проверяются транзакционно, refs вида backup ссылаются на UUID комплекта. Pins снимаются после проверки автономной копии либо управляемой отмены. Срок внешнего хранения согласовать |
| cms_gc_operation | UUID PK, site FK, object_id FK, digest char(64), state enum, marked_at, not_before, attempts int ≥0, lease_until?, error_code?; один активный intent на object_id через partial UNIQUE, индекс (state,not_before). Сохраняет намерение и ретраи до завершения либо отмены. Метаданные объекта остаются tombstone до уборки завершённых записей |
| staff | Добавить session_epoch bigint NN DEFAULT 0 CHECK ≥0 и auth_not_before timestamptz? для отсечения старых initData/попыток. Оба меняются атомарно под lock строки при общем выходе |

Названные дополнения таблиц и физические индексы согласовать до CMS-04. Авторов сохранять через действующий режим деактивации staff. ER выше показывает основные связи, новые таблицы и точные FK определяет этот раздел.

## CMS-FIX-04. Миграция форматов и каталога

Текущий format 2 журнала и schema v1 контента рассчитаны на bar/italia. Ввести новый проверяемый формат журнала v3 с generation и operation ID и schema v2 с discriminated kind venue/chooser. Chooser имеет собственный site UUID, контент и медиа, карточки с системными ключами заведений; URL берутся из действующих BAR_URL/ITALIA_URL. Импортировать только активные пригодные версии bar/italia, сформировать seed развилки со стабильным порядком, перенести опубликованные обложки, логотипы и производные с проверкой digest в её namespace, сохранить ссылки старых опубликованных URL и маршруты через совместимую выдачу. Кандидат не содержит ссылок на чужие черновики или доступность соседних SSR. При сбое соседнего сайта рендерится собственный снимок развилки; переход по ссылке ведёт на прежний системный адрес.

Проверить и заархивировать оба исходных журнала и медиа. Развернуть reader, который понимает оба формата, на всех потребителях, включая проверку бэкапа. Подготовить новые деревья параллельно, сверить все маршруты и asset URL, включить новое чтение по одному сайту, chooser переключить после автономного smoke с выключенным соседним SSR. Старый reader читает старое дерево, никогда v3 журнал. Переходный fallback — проверенный предыдущий v3, затем отдельный оставленный legacy reader/дерево по контролируемому откату; перед откатом проверить, какие новые публикации не представимы в старом формате, и сохранить их. GC старых файлов и отключение legacy только после прохождения окна отката, проверки восстановления и отсутствия ссылок. Сохранять историю исходного формата отдельно, если невозможно семантически перенести версию.

Каталог импортируется с сохранением исходной позиции и исходной строки в отчёте. Скалярные значения дают один вариант. Массивы паруются по индексу только при согласованной длине и понятном смысле, иначе ручное сопоставление. Дробные размеры приводятся к decimal с распознанной единицей, дробные рубли — точное decimal ×100, только при точном представлении в копейках. «—», пустые и неоднозначные значения цены остаются неизвестными, не превращаются в ноль и блокируют публикацию продаваемого варианта до решения. Комбинированный размер вроде диаметра и веса даёт несколько параметров одного варианта. Проверить на исходных данных обратное сравнение карточек, порядка, цены, видимости и PDF.

## CMS-FIX-05. Согласованный backup

Комплект CMS имеет UUID, список (site ID, active generation/digest, reserve generation/digest) трёх сайтов, версии схем, checksum inventory, checksum дампа RB-05 и манифестов/объектов. Штатные PostgreSQL и файловые копии остаются базовыми средствами; независимые успешные архивы сами по себе не считаются согласованным комплектом.

Координатор в порядке site ID берёт блокировки сайтов, затем .publishing, проверяет отсутствие незавершённых переключений, фиксирует метаданные и pins всех трёх сайтов и необходимых объектов черновиков/защищённых копий. Снять короткий согласованный DB snapshot для pg_dump, экспортировать inventory и immutable копии указателей под тем же барьером. Редакционные и upload commit, меняющие refs, должны брать site row; blob читается после снятия барьера по durable pins. Использовать продуманный DB snapshot handoff после фиксации pins, сохраняя блокирующий барьер до захвата snapshot, например внешние session-level advisory locks перед site row для backup и всех затрагиваемых writer paths. Все операции берут этот верхний lock в том же порядке сайтов. Полное копирование байтов и проверка могут идти без долгого удержания блокировок. Чистка исключает pinned объекты. Завершение комплекта только после сверки digest, соответствия архива inventory и изолированного trial restore. Неполный комплект маркируется failed, не выбирается автоматически.

В изоляции остановить все очереди, восстановить БД и файлы одного UUID, проверить поколения в обе стороны, checksum и схему, прочитать три SSR, контрольные черновики, все retained версии и их media refs. Если DB старее FS, сохранить новый FS и его журналы, не заменять их автоматически. Если DB новее FS, сохранить DB и потребовать полный комплект или контролируемую реконструкцию из проверенных immutable данных. В обоих случаях запретить автоматический switch/GC и переотправку outbox. Перед возвратом в онлайн сверить intents, новые данные и recipient/dedupe checkpoints, включить workers постепенно, уведомления сначала в режиме без реальной доставки. Успех — согласованные поколения, проверенные байты, чтение истории и черновика, отсутствие повторной доставки восстановленных задач. Подтверждённый выпуск переживает единичный сбой процесса по durable intent и sync-протоколу, независимо от периодичности копий.

Варианты для владельца: ежедневный согласованный комплект на отдельной защищённой цели проще, но теряет изменения между окнами; более частые комплекты и PostgreSQL WAL с равнозначными immutable файловыми поколениями сокращают окно ценой нагрузки и сложной проверки; локальная копия удобна для операционной ошибки, но не закрывает потерю VPS. Рекомендация — сначала проверить полный согласованный комплект и замерить фактическое восстановление, затем утвердить RPO/RTO и внешнюю цель.

## CMS-FIX-06. Очистка медиа

Состояния: RECEIVING → QUARANTINED → PROCESSING → READY либо REJECTED; READY → MARKED → DELETING → DELETED. READY можно архивировать для новых ссылок независимо от существующих обращений. GC собирает union refs активного и резервного журналов, последних 30 успешных публикаций, черновиков и редакционных баз, планов, незавершённых задач, защищённых копий и backup pins. Chooser владеет собственной копией и pin на исходник только на время переноса. Сокращение истории должно учитывать фактическое объединение published.json и previous.json из storage.mjs. Пока старый журнал всё ещё ссылается на объект, удаление запрещено даже за пределами 30.

Фаза 1 под блокировками сайта фиксирует MARKED, digest и срок ожидания. Новая ссылка на MARKED отменяет намерение в той же транзакции. Фаза 2 берёт те же блокировки, сверяет ссылки DB и обоих журналов, проверяет digest и переводит intent в durable DELETING. DELETING запрещает новые ссылки; публикация или upload выбирает другой готовый объект либо ждёт завершения. Удалить неизменяемый файл идемпотентно, синхронизировать каталог и записать DELETED. При сбое reconciler проверяет intent, отсутствие ссылок и байтов и завершает или повторяет шаг. Отсутствие файла без intent считается инцидентом. Повторная загрузка того же содержания после удаления создаёт новый ключ и поколение. Если невозможно подтвердить ссылки из повреждённого журнала или комплекта, GC блокируется. Тесты: ссылка между фазами, параллельная публикация/backup, истечение lease, сбой до/после unlink, потерянный ACK и две версии журнала.
