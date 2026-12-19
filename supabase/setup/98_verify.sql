-- Проверка установки. Ничего не меняет — только читает.
-- Вставить в SQL Editor → Run. В колонке «Статус» всё должно быть ✅.
--
-- Список таблиц ниже пополняется руками вместе с новой миграцией: этот файл,
-- в отличие от 00_full_setup.sql, НЕ генерируется из migrations/ — проверки
-- здесь про смысл схемы, а не про её текст.

with pawtx_tables(name) as (
  values ('profiles'), ('events'), ('rsvps'), ('gallery_items'),
         ('shifts'), ('shift_signups'), ('donations'), ('contact_messages'),
         ('service_log'), ('legal_documents'), ('legal_document_versions'),
         ('volunteer_applications'), ('document_signatures'), ('volunteer_certificates'),
         ('rate_limit_hits'), ('event_volunteers'),
         ('email_contacts'), ('email_campaigns'), ('email_campaign_recipients'),
         ('email_lists'), ('email_list_members'),
         ('ramadan_settings'), ('ramadan_days'), ('ramadan_calendar_events'),
         ('ramadan_reservations'), ('ramadan_unlocked')
),
-- Таблицы с персональными данными: заявки, подписи, часы, сертификаты, RSVP,
-- донаты, обращения. Ни у одной не должно быть политики для роли anon —
-- anon-ключ лежит в бандле и есть у каждого посетителя сайта.
--
-- rate_limit_hits здесь же: IP-адрес — тоже персональные данные, и у этой
-- таблицы политик нет вообще. Пишет и читает её только Edge Function с
-- service-role ключом, который RLS обходит, так что включённый RLS без
-- политик — это и есть «никому, кроме сервера».
--
-- Три таблицы рассылки — самый чувствительный случай из всех. email_contacts
-- это адреса и имена всех, кто вообще когда-либо связывался с организацией, в
-- одном месте и без привязки к событию; политика для anon выгрузила бы весь
-- список целиком одним запросом. В email_campaigns и email_campaign_recipients
-- лежит, кому и что было отправлено.
--
-- Списки — туда же, и email_lists в этом списке не по инерции. В
-- email_list_members лежат ссылки на строки с именами и адресами, а в самих
-- названиях списков («Трудные родители», «Бывшие жертвователи») про людей
-- сказано иногда больше, чем в адресах.
private_tables(name) as (
  values ('profiles'), ('rsvps'), ('donations'), ('contact_messages'),
         ('shift_signups'), ('service_log'), ('volunteer_applications'),
         ('document_signatures'), ('volunteer_certificates'),
         ('rate_limit_hits'), ('event_volunteers'),
         ('email_contacts'), ('email_campaigns'), ('email_campaign_recipients'),
         ('email_lists'), ('email_list_members'),
         -- Календарь Рамадана закрыт целиком: его видят только браузеры,
         -- которые ввели общий пароль, и админы. В бронях — имена и телефоны
         -- волонтёров, в ramadan_unlocked — какие браузеры вошли. Настройки, дни и события сами
         -- по себе не секрет, но календарь обещан закрытым, и anon-политика
         -- на любой из них это обещание нарушила бы.
         ('ramadan_settings'), ('ramadan_days'), ('ramadan_calendar_events'),
         ('ramadan_reservations'), ('ramadan_unlocked')
),
expected(ord, name, want, got) as (
  select 1, 'Таблиц создано', '26',
    (select count(*) from pg_tables
      where schemaname = 'public'
        and tablename in (select name from pawtx_tables))
  union all
  select 2, 'RLS включён на всех таблицах', '26',
    (select count(*) from pg_tables
      where schemaname = 'public' and rowsecurity
        and tablename in (select name from pawtx_tables))
  union all
  -- Ключевая проверка: у таблиц с личными данными НЕ должно быть политик для
  -- роли anon. Появится хоть одна — данные участников станут публичными.
  select 3, 'Нет публичного доступа к личным данным', '0',
    (select count(*) from pg_policies
      where schemaname = 'public'
        and tablename in (select name from private_tables)
        and 'anon' = any(roles))
  union all
  -- Обратная сторона той же проверки: публично читаться должны ровно пять
  -- таблиц — контент сайта (events, gallery_items, shifts) и тексты документов
  -- (legal_documents, legal_document_versions), которые волонтёр должен мочь
  -- прочитать до того, как заведёт аккаунт.
  select 4, 'Публично читаются только контент и документы', '5',
    (select count(distinct tablename) from pg_policies
      where schemaname = 'public' and 'anon' = any(roles))
  union all
  select 5, 'Функция create_rsvp', '1',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'create_rsvp')
  union all
  -- Нужна версия с 8 аргументами — та, что спрашивает про фото и видео и запоминает
  -- язык. Предыдущие версии миграции удаляют: останутся несколько — PostgREST
  -- будет выбирать между ними по именам аргументов, и вызов может попасть в старую.
  select 6, 'create_rsvp спрашивает про медиасогласие и язык', '1',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'create_rsvp' and p.pronargs = 8)
  union all
  select 7, 'Функция is_admin', '1',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'is_admin')
  union all
  -- Публичная проверка сертификата по номеру. Именно функция, а не политика:
  -- политика превратила бы проверку одного номера в выгрузку всех сертификатов.
  select 8, 'Функция verify_certificate', '1',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'verify_certificate')
  union all
  -- Защита от самоповышения: authenticated не должен иметь права
  -- писать в колонку role.
  select 9, 'Колонка role защищена от записи', '0',
    (select count(*) from information_schema.column_privileges
      where table_schema = 'public' and table_name = 'profiles'
        and column_name = 'role' and privilege_type = 'UPDATE'
        and grantee = 'authenticated')
  union all
  select 10, 'Счётчик reserved_spots защищён', '0',
    (select count(*) from information_schema.column_privileges
      where table_schema = 'public' and table_name = 'events'
        and column_name = 'reserved_spots' and privilege_type = 'UPDATE'
        and grantee = 'authenticated')
  union all
  -- Подпись под документом нельзя ни изменить, ни удалить — администратору
  -- тоже. Запись, которую можно поправить задним числом, ничего не доказывает.
  select 11, 'Подписи нельзя изменить или удалить', '0',
    ((select count(*) from information_schema.column_privileges
       where table_schema = 'public' and table_name = 'document_signatures'
         and privilege_type = 'UPDATE' and grantee in ('anon', 'authenticated'))
     +
     (select count(*) from information_schema.table_privileges
       where table_schema = 'public' and table_name = 'document_signatures'
         and privilege_type = 'DELETE' and grantee in ('anon', 'authenticated')))
  union all
  -- В выданном сертификате правятся ровно два поля — отметка об отзыве и его
  -- причина. Часы, период и состав записей заморожены на момент выдачи.
  select 12, 'В сертификате правится только отзыв', '2',
    (select count(*) from information_schema.column_privileges
      where table_schema = 'public' and table_name = 'volunteer_certificates'
        and privilege_type = 'UPDATE' and grantee = 'authenticated')
  union all
  select 13, 'Хранилище media', '1',
    (select count(*) from storage.buckets where id = 'media')
  union all
  select 14, 'Событий загружено', '5', (select count(*) from public.events)
  union all
  select 15, 'Фото в галерее', '16', (select count(*) from public.gallery_items)
  union all
  select 16, 'Смен волонтёров', '5', (select count(*) from public.shifts)
  union all
  -- Шесть документов волонтёрского пакета из legal/*.md.
  select 17, 'Документов для волонтёров', '6',
    (select count(*) from public.legal_documents)
  union all
  select 18, 'Действующих версий документов', '6',
    (select count(*) from public.legal_document_versions where is_current)
  union all
  -- Хэш текста считает триггер. Пустой хэш означает, что триггер не создался,
  -- а без хэша подпись перестаёт доказывать, какой именно текст человек видел.
  select 19, 'У всех версий посчитан хэш текста', '0',
    (select count(*) from public.legal_document_versions
      where body_hash is null or btrim(body_hash) = '')
  union all
  -- Событие «Heritage Parade» специально засеяно заполненным (150/150),
  -- чтобы можно было проверить сценарий «мест нет».
  select 20, 'Есть заполненное событие для теста', '1',
    (select count(*) from public.events where reserved_spots >= total_spots)
  union all
  -- Предоплата билетов: флаг на событии и статус оплаты на брони.
  -- Без них сайт соберётся, но платная регистрация упадёт на первом же госте.
  select 21, 'Колонки предоплаты на месте', '2',
    ((select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'events'
         and column_name = 'payment_required')
     +
     (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'rsvps'
         and column_name = 'payment_status'))
  union all
  -- Пять функций, которые ведут деньги и счётчик мест вместе:
  -- подтверждение оплаты, два вида возврата места, возврат денег и
  -- ручная отметка наличных админом.
  select 22, 'Функции оплаты брони', '4',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('mark_rsvp_paid', 'release_rsvp_hold', 'mark_rsvp_refunded',
                          'release_expired_rsvp_holds'))
  union all
  -- Главная проверка безопасности платежей: посетитель не должен мочь
  -- вызвать ни одну из них — иначе любой сможет пометить свою броню
  -- оплаченной, не заплатив. В PostgreSQL новая функция по умолчанию доступна
  -- PUBLIC, так что право надо снимать явно, и именно такой пропуск
  -- нигде больше не виден.
  select 23, 'anon не может подтверждать оплату', '0',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('mark_rsvp_paid', 'release_rsvp_hold', 'mark_rsvp_refunded',
                          'release_expired_rsvp_holds')
        and has_function_privilege('anon', p.oid, 'EXECUTE'))
  union all
  -- Письмо уходит двумя путями: сразу — если платить не надо, и после
  -- оплаты — если надо. Остался только первый — тот, кто заплатил, не
  -- получит ничего.
  select 24, 'Триггеры подтверждения RSVP', '2',
    (select count(*) from pg_trigger
      where tgrelid = 'public.rsvps'::regclass
        and tgname in ('send_rsvp_confirmation', 'send_rsvp_confirmation_on_payment'))
  union all
  -- Запись волонтёров без аккаунта. Функция — единственный путь в таблицу:
  -- она берёт блокировку смены и сверяет места, поэтому два человека не
  -- займут одно последнее место.
  select 25, 'Функция signup_event_volunteer', '1',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'signup_event_volunteer')
  union all
  -- Прямая вставка должна быть снята с обеих ролей. Останется — и место можно
  -- будет занять, минуя проверку вместимости.
  select 26, 'Записаться можно только через функцию', '0',
    (select count(*) from information_schema.table_privileges
      where table_schema = 'public' and table_name = 'event_volunteers'
        and privilege_type = 'INSERT' and grantee in ('anon', 'authenticated'))
  union all
  -- В записи волонтёра правится ровно одно поле — отметка о явке. Имя, почту и
  -- телефон, как человек их написал, задним числом менять нельзя.
  select 27, 'В записи волонтёра правится только явка', '1',
    (select count(*) from information_schema.column_privileges
      where table_schema = 'public' and table_name = 'event_volunteers'
        and privilege_type = 'UPDATE' and grantee = 'authenticated')
  union all
  -- Счётчик мест на смене один для обоих путей записи: и портал, и форма без
  -- аккаунта двигают shifts.spots_filled одним и тем же триггером. Останется
  -- один — вместимость начнёт считаться двумя разными способами.
  select 28, 'Счётчик мест на смене ведут оба пути', '2',
    (select count(*) from pg_trigger
      where tgname in ('shift_signups_sync_count', 'event_volunteers_sync_count')
        and not tgisinternal)
  union all
  -- Единый список адресов. Пишет в него только email_contact_upsert — именно
  -- она не трогает отписку при повторной встрече адреса, так что без неё
  -- список собирается, но человек, попросивший больше не писать, возвращается
  -- в рассылку следующей же бронью.
  select 29, 'Функция email_contact_upsert', '1',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'email_contact_upsert')
  union all
  -- Ни посетителю, ни вошедшему пользователю нельзя вызывать ни запись в
  -- список, ни отписку по токену: первая позволила бы с anon-ключом подменить
  -- имя и язык любому адресу, вторая — отписывать чужие адреса, перебирая
  -- токены. Обе вызываются только с service-role ключом из Edge Function. В
  -- PostgreSQL новая функция по умолчанию доступна PUBLIC, так что право надо
  -- снимать явно, и именно такой пропуск нигде больше не виден.
  select 30, 'Список адресов недоступен из браузера', '0',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('email_contact_upsert', 'unsubscribe_email_contact')
        and (has_function_privilege('anon', p.oid, 'EXECUTE')
          or has_function_privilege('authenticated', p.oid, 'EXECUTE')))
  union all
  -- Семь источников адресов: аккаунты, брони, донаты, обращения, заявки,
  -- записи волонтёров и подписи. Пропавший триггер не ломает ничего видимого —
  -- адреса просто перестают попадать в список, и это обнаружится через месяц,
  -- когда рассылка уйдёт половине. Считаем по функции, а не по именам
  -- триггеров: проверки 24 и 28 выше смотрят именно на имена, и эти триггеры
  -- их чисел не задевают.
  select 31, 'Триггеры сбора адресов на всех источниках', '7',
    (select count(distinct t.tgrelid) from pg_trigger t
       join pg_proc p on p.oid = t.tgfoid
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'email_contacts_capture'
        and not t.tgisinternal)
  union all
  -- Адрес и токен отписки в списке нельзя переписать из браузера. Токен —
  -- единственный пропуск в уже разосланных письмах, а на неизменности адреса
  -- держится проверка в send-broadcast: отправить одному адресу можно только
  -- если он уже есть в списке. Разреши правку email — и этой проверке начнёт
  -- удовлетворять любой адрес в мире, то есть сайт станет чужим ретранслятором
  -- с подтверждённого домена организации.
  select 32, 'Адрес и токен отписки защищены от записи', '0',
    (select count(*) from information_schema.column_privileges
      where table_schema = 'public' and table_name = 'email_contacts'
        and column_name in ('email', 'unsubscribe_token')
        and privilege_type = 'UPDATE'
        and grantee in ('anon', 'authenticated'))
  union all
  -- Единственный адрес в списке, пришедший не из формы: тот, что человек дал на
  -- бумаге, сотрудник вбивает руками. Функция сама спрашивает is_admin(), потому
  -- что SECURITY DEFINER политику на таблице обходит, а вызвать её может только
  -- вошедший: с anon-ключом в список можно было бы дописывать чужие адреса, а
  -- потом рассылать по ним с подтверждённого домена организации.
  select 33, 'Адрес вручную добавляет только вошедший админ', '1',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'admin_add_email_contact'
        and has_function_privilege('authenticated', p.oid, 'EXECUTE')
        and not has_function_privilege('anon', p.oid, 'EXECUTE'))
  union all
  -- Прямая вставка в список закрыта обеим ролям. Проверка не про защиту от
  -- постороннего — у anon нет ни одной политики, — а про то, что адрес
  -- попадает в список только через триггер или admin_add_email_contact.
  -- Открытая вставка означала бы, что админ может завести строку с любым
  -- адресом мира, а send-broadcast пускает рассылку на один адрес ровно
  -- потому, что тот уже в списке: проверка «уже в списке» стоит ровно
  -- столько, сколько стоит список способов туда попасть.
  select 34, 'Вставка в список адресов закрыта', '0',
    (select count(*) from information_schema.table_privileges
      where table_schema = 'public' and table_name = 'email_contacts'
        and privilege_type = 'INSERT'
        and grantee in ('anon', 'authenticated'))
  union all
  -- Свои списки — единственное в рассылке, что браузер пишет сам: создать
  -- список и есть сама функция. Поэтому права тут не сняты целиком, а выданы
  -- по колонкам, и проверка про те две, которых в этом перечне быть не
  -- должно: created_by и added_by по умолчанию равны auth.uid(). Разреши их
  -- запись — и «кто это сделал» перестанет быть словами базы о сессии и
  -- станет тем, что запрос пожелал сообщить; это единственный след, по
  -- которому потом разбирают, откуда в списке взялся адрес.
  select 35, 'Автора списка подделать нельзя', '0',
    (select count(*) from information_schema.column_privileges
      where table_schema = 'public'
        and table_name in ('email_lists', 'email_list_members')
        and column_name in ('created_by', 'added_by')
        and privilege_type in ('INSERT', 'UPDATE')
        and grantee in ('anon', 'authenticated'))
  union all
  -- Колонка, которой держится обещание «никто не получит письмо дважды».
  -- send-broadcast пишет в неё ключ идемпотентности партии ДО того, как
  -- отправит её, и на следующем проходе собирает партию по этой колонке, а не
  -- заново по очереди. Без колонки ключ считается от того, кто подписан
  -- сейчас, — а отписка приходит как раз из подвала этого самого письма, и
  -- сотня уже получивших получает его второй раз.
  select 36, 'Партия рассылки фиксируется в базе', '1',
    (select count(*) from information_schema.columns
      where table_schema = 'public'
        and table_name = 'email_campaign_recipients'
        and column_name = 'batch_key')
  union all
  -- Календарь Рамадана: бронь и отмена идут только через две функции. Они
  -- берут блокировку вечера и проверяют доступ, даты, закрытые дни, события и
  -- правило «один слот в день» вместе с записью.
  select 37, 'Функции брони Рамадана', '2',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('reserve_ramadan_slot', 'cancel_ramadan_reservation'))
  union all
  -- Прямая запись в брони закрыта обеим ролям. Останется — и слот можно будет
  -- занять мимо всех проверок, в том числе на чужое имя.
  select 38, 'Брони Рамадана пишутся только функцией', '0',
    (select count(*) from information_schema.table_privileges
      where table_schema = 'public' and table_name = 'ramadan_reservations'
        and privilege_type in ('INSERT', 'UPDATE', 'DELETE')
        and grantee in ('anon', 'authenticated'))
  union all
  -- В брони админ правит ровно одно поле — кого пригласить. День, слот и
  -- число гостей задним числом не меняются: иначе бронь обходит проверки.
  select 42, 'В брони правится только «кого пригласить»', '1',
    (select count(*) from information_schema.column_privileges
      where table_schema = 'public' and table_name = 'ramadan_reservations'
        and privilege_type = 'UPDATE' and grantee = 'authenticated')
  union all
  -- Посетитель без входа не должен мочь вызвать ни одну из функций календаря.
  -- В PostgreSQL новая функция по умолчанию доступна PUBLIC, так что право
  -- снимается явно.
  select 39, 'Календарь Рамадана закрыт для anon', '0',
    (select count(*) from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname in ('has_ramadan_access', 'ramadan_reservation_map',
                          'reserve_ramadan_slot', 'cancel_ramadan_reservation',
                          'unlock_ramadan_calendar', 'admin_set_ramadan_password',
                          'ramadan_password_status', 'claim_ramadan_reservations')
        and has_function_privilege('anon', p.oid, 'EXECUTE'))
  union all
  -- Два уникальных ограничения — последняя защита от двойной брони: один
  -- волонтёр на слот и один слот на волонтёра в день.
  select 40, 'Двойная бронь невозможна', '2',
    (select count(*) from pg_constraint
      where conrelid = 'public.ramadan_reservations'::regclass
        and conname in ('ramadan_reservations_slot_once', 'ramadan_reservations_one_per_day'))
  union all
  -- Строка с датами сезона. Без неё календарь пустой, а бронь отвечает
  -- «календарь не настроен».
  select 41, 'Даты Рамадана заданы', '1',
    (select count(*) from public.ramadan_settings)
  union all
  -- Хэш общего пароля не читается из браузера: SELECT на настройки выдан по
  -- колонкам, без этой. Иначе пароль можно было бы подбирать у себя дома, без
  -- ограничения попыток.
  select 43, 'Хэш общего пароля не читается из браузера', '0',
    (select count(*) from information_schema.column_privileges
      where table_schema = 'public' and table_name = 'ramadan_settings'
        and column_name = 'shared_password_hash'
        and privilege_type in ('SELECT', 'UPDATE')
        and grantee in ('anon', 'authenticated'))
)
select
  name    as "Проверка",
  want    as "Ожидается",
  got::text as "Факт",
  case when want = got::text then '✅' else '❌ РАСХОЖДЕНИЕ' end as "Статус"
from expected
order by ord;
