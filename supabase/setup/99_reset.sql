-- ⚠️ ОЧИСТКА — выполнять ТОЛЬКО если установка прервалась на середине
-- и шаг 1 ругается «relation already exists».
--
-- Удаляет все таблицы PAWTX вместе с данными. На свежем проекте это безопасно.
-- НА БОЕВОЙ БАЗЕ НЕ ЗАПУСКАТЬ: кроме RSVP и донатов здесь сносятся подписанные
-- волонтёрские документы, зачтённые часы и выданные сертификаты. Подпись,
-- часы и сертификат — это то, что организация предъявляет школе или суду;
-- восстановить их из бэкапа сайта нельзя, потому что их там нет. Вместе с
-- ними сносятся записи волонтёров без аккаунта (event_volunteers) — список
-- тех, кто согласился прийти на смену, с телефонами.
--
-- И отдельно про email_contacts. Адреса из него восстановятся сами: триггеры
-- соберут их заново из броней, донатов, обращений и подписей, как это делает
-- бэкфилл в миграции. А вот отписки — нет. Кто именно попросил больше не
-- писать, не хранится больше нигде: ни в бронях, ни в донатах, ни у Resend.
-- Снести эту таблицу на базе с данными — значит вернуть в рассылку всех, кто
-- из неё вышел, и узнать об этом от них же. Остальное в ней соберётся заново;
-- отписки — нет, и это то, что терять нельзя.
--
-- Аккаунты пользователей (auth.users) не трогаются.
--
-- Список ниже пополняется руками вместе с новой миграцией, и единственное,
-- что его сверяет, — `npm run setup:check`. Забыть таблицу здесь — значит
-- получить наполовину очищенную базу, в которой повторная установка снова
-- упадёт на «already exists».

-- Триггер на auth.users нужно снять до удаления функции.
drop trigger if exists on_auth_user_created on auth.users;

-- Порядок — от зависимых к базовым, хотя cascade снял бы и произвольный.
drop table if exists
  -- Календарь Рамадана: брони и вошедшие браузеры ссылаются на auth.users.
  public.ramadan_reservations,
  public.ramadan_calendar_events,
  public.ramadan_days,
  public.ramadan_settings,
  public.ramadan_unlocked,
  public.rate_limit_hits,
  -- Рассылка: получатели ссылаются и на кампанию, и на контакт, кампания — на
  -- profiles, поэтому порядок именно такой.
  public.email_campaign_recipients,
  public.email_campaigns,
  public.email_list_members,
  public.email_lists,
  public.email_contacts,
  public.document_signatures,
  public.volunteer_certificates,
  public.volunteer_applications,
  public.legal_document_versions,
  public.legal_documents,
  public.service_log,
  public.shift_signups,
  public.event_volunteers,
  public.shifts,
  public.rsvps,
  public.events,
  public.gallery_items,
  public.donations,
  public.contact_messages,
  public.profiles
cascade;

-- create_rsvp удаляется во всех трёх сигнатурах: с языком (8 аргументов), с
-- медиасогласием (7) и до него (6). На базе, установленной старым бандлом,
-- живёт одна из прежних, и пропущенная строка оставила бы функцию висеть.
drop function if exists public.create_rsvp(uuid, text, text, text, integer, numeric, text, text);
drop function if exists public.create_rsvp(uuid, text, text, text, integer, numeric, text);
drop function if exists public.create_rsvp(uuid, text, text, text, integer, numeric);
drop function if exists public.notify_rsvp_confirmation() cascade;
-- Функции предоплаты билетов. cascade — из-за триггера stamp_marked_paid_by
-- на rsvps; сама таблица выше уже снесена, но на наполовину
-- установленной базе может быть иначе.
drop function if exists public.mark_rsvp_paid(uuid, text, text);
drop function if exists public.release_rsvp_hold(uuid);
drop function if exists public.mark_rsvp_refunded(text);
drop function if exists public.release_expired_rsvp_holds(uuid);
drop function if exists public.admin_set_rsvp_payment(uuid, boolean, text);
drop function if exists public.rsvps_stamp_marked_paid_by() cascade;
drop function if exists public.verify_certificate(text);
drop function if exists public.record_rate_limit_hit(text, text, integer, integer);
-- Запись волонтёра без аккаунта. Триггер на event_volunteers снимается вместе
-- с таблицей выше, а sync_shift_spots_filled ниже идёт с cascade — он общий
-- для shift_signups и event_volunteers.
drop function if exists public.signup_event_volunteer(uuid, text, text, text, text, text);
-- Функции рассылки. email_contacts_capture идёт с cascade: на ней висят
-- триггеры на семи таблицах-источниках, и хотя сами источники выше уже
-- снесены, на наполовину установленной базе может быть иначе — а без cascade
-- такая строка упала бы и откатила весь файл.
drop function if exists public.email_contacts_capture() cascade;
drop function if exists public.email_contact_upsert(text, text, text, text);
drop function if exists public.admin_add_email_contact(text, text, text);
drop function if exists public.unsubscribe_email_contact(uuid);
-- Календарь Рамадана. Охранная функция идёт с cascade: на ней висят
-- триггеры трёх таблиц.
drop function if exists public.reserve_ramadan_slot(date, integer, integer, text, text);
drop function if exists public.unlock_ramadan_calendar(text);
drop function if exists public.admin_set_ramadan_password(text);
drop function if exists public.ramadan_password_status();
drop function if exists public.cancel_ramadan_reservation(uuid);
drop function if exists public.claim_ramadan_reservations(text, text);
drop function if exists public.ramadan_reservation_map(date, date);
drop function if exists public.ramadan_guard_reservations() cascade;
drop function if exists public.has_ramadan_access();
drop function if exists public.ramadan_valid_slot_guests(integer[]);
drop function if exists public.handle_new_user() cascade;
drop function if exists public.sync_shift_spots_filled() cascade;
drop function if exists public.touch_updated_at() cascade;
drop function if exists public.service_log_reject_future() cascade;
drop function if exists public.legal_document_versions_set_hash() cascade;
drop function if exists public.is_admin() cascade;

-- Политики на storage.objects живут отдельно от таблиц выше.
drop policy if exists "media: public read"   on storage.objects;
drop policy if exists "media: admins upload" on storage.objects;
drop policy if exists "media: admins update" on storage.objects;
drop policy if exists "media: admins delete" on storage.objects;

-- Бакет media. Свежие версии Supabase вешают на storage.* триггер
-- protect_delete, который запрещает удаление напрямую из SQL, — а редактор
-- выполняет весь этот файл одной транзакцией, так что незакрытая ошибка здесь
-- откатила бы и все дропы выше: человек увидел бы «ошибка», а база осталась бы
-- нетронутой. Поэтому попытка удаления обёрнута в обработчик.
--
-- Оставшийся бакет повторной установке не мешает: 00_full_setup.sql вставляет
-- его через `on conflict (id) do nothing`. Если его всё же нужно убрать —
-- Storage → media → Delete bucket в дашборде.
do $$
begin
  delete from storage.buckets where id = 'media';
  raise notice 'Бакет media удалён.';
exception when others then
  raise notice 'Бакет media оставлен (%). Установке это не мешает.', sqlerrm;
end $$;
