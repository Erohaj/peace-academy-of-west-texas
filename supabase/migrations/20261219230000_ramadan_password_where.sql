-- =============================================================================
-- Ramadan calendar: setting the shared password failed on Supabase.
--
-- admin_set_ramadan_password() updated the one ramadan_settings row with no
-- WHERE clause. Supabase loads pg-safeupdate for API sessions, which refuses
-- any UPDATE or DELETE without one ("UPDATE requires a WHERE clause"), so the
-- admin screen only said the change was not saved. Same function, now naming
-- the row. Safe to run more than once; privileges carry over.
-- =============================================================================

create or replace function public.admin_set_ramadan_password(p_password text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not public.is_admin() then
    raise exception 'admins_only' using errcode = '42501';
  end if;

  if p_password is null or length(p_password) < 6 or length(p_password) > 72 then
    raise exception 'invalid_password' using errcode = 'PA036';
  end if;

  update public.ramadan_settings
     set shared_password_hash = extensions.crypt(p_password, extensions.gen_salt('bf')),
         password_version = password_version + 1
   where id;

  if not found then
    raise exception 'not_configured' using errcode = 'PA021';
  end if;
end;
$$;

comment on function public.admin_set_ramadan_password(text) is
  'Admin only: sets the shared Ramadan password (6-72 characters, stored as a bcrypt hash) and locks out every browser that entered the previous one. PA036 for a bad length, PA021 when the settings row is missing.';
