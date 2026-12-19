import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.47.10';
import { errorResponse, handleCors, jsonResponse } from '../_shared/cors.ts';

/**
 * Password accounts for the Ramadan volunteer calendar, made by an admin.
 *
 * The calendar signs volunteers in with a login and a password, no email
 * involved: an admin creates the account here, hands the login and password to
 * the volunteer, and can set a new password later. Creating an auth user, and
 * setting somebody else's password, both need the service role, which cannot
 * be in the browser — hence a function.
 *
 * A login without an @ is a username, stored in Supabase Auth as
 * <username>@volunteers.pawtx.org. That address is never written to: the
 * account is created already confirmed, so Supabase sends nothing, and
 * pawtx.org's DNS (in Wix) means nobody else can ever receive mail there. A
 * login with an @ is used as the address it is. src/lib/ramadan.ts holds the
 * same rule for the sign-in form; the two must agree.
 *
 * Every account made here is put on ramadan_access, which is what lets it
 * open the calendar. Being able to sign in proves nothing on its own.
 *
 * Authenticated exactly like send-broadcast: the caller's own token, replayed
 * through an anon-key client, must belong to an admin. Deployed with JWT
 * verification on.
 */

const LOGIN_DOMAIN = 'volunteers.pawtx.org';
const USERNAME = /^[a-z0-9][a-z0-9._-]{2,29}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

interface Payload {
  action?: 'create' | 'set_password';
  login?: string;
  password?: string;
  fullName?: string;
  phone?: string;
}

function toAuthEmail(login: string): string | null {
  const value = login.trim().toLowerCase();
  if (value.includes('@')) return EMAIL.test(value) && value.length <= 200 ? value : null;
  return USERNAME.test(value) ? `${value}@${LOGIN_DOMAIN}` : null;
}

Deno.serve(async (req) => {
  const preflight = handleCors(req);
  if (preflight) return preflight;
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  let payload: Payload;
  try {
    payload = await req.json();
  } catch {
    return errorResponse('Invalid JSON body');
  }

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return errorResponse('Forbidden', 403);

  const callerClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    auth: { persistSession: false },
    global: { headers: { Authorization: authHeader } }
  });

  const { data: userData, error: userError } = await callerClient.auth.getUser();
  const caller = userData?.user;
  if (userError || !caller) return errorResponse('Forbidden', 403);

  const { data: isAdmin, error: adminError } = await callerClient.rpc('is_admin');
  // Compared against true: a null from a lookup that did not run is not permission.
  if (adminError || isAdmin !== true) {
    console.warn('[PAWTX] Ramadan account change rejected: the caller is not an admin');
    return errorResponse('Forbidden', 403);
  }

  const email = toAuthEmail(payload.login ?? '');
  if (!email) {
    return errorResponse('Use a username of 3-30 letters, digits, dots, dashes or underscores, or an email address.', 422);
  }

  const password = payload.password ?? '';
  if (password.length < 8 || password.length > 72) {
    return errorResponse('The password must be 8 to 72 characters.', 422);
  }

  const service = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false }
  });

  if (payload.action === 'create') {
    const fullName = (payload.fullName ?? '').trim().slice(0, 120);
    if (fullName.length < 2) return errorResponse('Enter the volunteer’s name.', 422);

    const { data: created, error: createError } = await service.auth.admin.createUser({
      email,
      password,
      // Confirmed from the start: nothing is emailed, and the username form of
      // address has no mailbox to confirm anyway.
      email_confirm: true,
      user_metadata: { full_name: fullName }
    });

    if (createError || !created?.user) {
      const exists = /already/i.test(createError?.message ?? '');
      console.warn('[PAWTX] Ramadan account not created', createError?.message);
      return exists
        ? errorResponse('An account with this login already exists. Set a new password for it instead.', 409)
        : errorResponse('The account could not be created.', 500);
    }

    const { error: accessError } = await service
      .from('ramadan_access')
      .upsert({ email, allowed: true, note: `Password account for ${fullName}` });

    if (accessError) {
      // The account exists but cannot open the calendar yet. Said plainly, so
      // the admin adds it on the access list rather than handing out a login
      // that leads to "no access".
      console.error('[PAWTX] Ramadan account created but not added to the access list', accessError);
      return errorResponse('The account was created, but adding it to the access list failed. Add it there by hand.', 500);
    }

    // The name and phone the admin typed, on the profile the volunteer sees
    // and can correct themselves. handle_new_user() has already written the
    // name from the metadata; this sets it again in case that trigger is an
    // older one, and adds the phone, which the trigger never reads.
    const phone = (payload.phone ?? '').trim().slice(0, 40);
    const { error: profileError } = await service
      .from('profiles')
      .update({ full_name: fullName, phone: phone || null })
      .eq('id', created.user.id);
    if (profileError) {
      // Not worth failing the whole account over: the volunteer can add it.
      console.error('[PAWTX] Ramadan account profile not updated', profileError);
    }

    return jsonResponse({ ok: true, email, userId: created.user.id });
  }

  if (payload.action === 'set_password') {
    const { data: profile, error: profileError } = await service
      .from('profiles')
      .select('id, role')
      .eq('email', email)
      .maybeSingle();

    if (profileError) return errorResponse('The account could not be looked up.', 500);
    if (!profile) return errorResponse('There is no account with this login.', 404);

    // One admin must not be able to take over another admin's account by
    // setting its password. Their own is fine.
    if (profile.role === 'admin' && profile.id !== caller.id) {
      return errorResponse('Another admin’s password can only be changed by that admin.', 403);
    }

    const { error: updateError } = await service.auth.admin.updateUserById(profile.id, { password });
    if (updateError) {
      console.error('[PAWTX] Ramadan password not set', updateError.message);
      return errorResponse('The password could not be set.', 500);
    }

    return jsonResponse({ ok: true, email });
  }

  return errorResponse('Unknown action', 400);
});
