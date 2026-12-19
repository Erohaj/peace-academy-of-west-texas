import type { PostgrestError } from '@supabase/supabase-js';
import type { ActionError } from '../../types';
import { SupabaseNotConfiguredError } from '../supabaseClient';

/**
 * Custom SQLSTATEs raised by `create_rsvp()` in the RLS migration. PostgREST
 * passes the SQLSTATE straight through as `error.code`, which is how the UI
 * tells "this event is full" apart from "you already registered" without
 * string-matching an error message that could be reworded later.
 */
const SQLSTATE_TO_ACTION_ERROR: Record<string, ActionError> = {
  PA001: 'event_full',
  PA002: 'already_registered',
  PA003: 'event_not_found',
  PA004: 'invalid_guest_count',
  PA005: 'media_consent_required',
  PA006: 'event_over',
  // An event marked prepaid with no usable price. Unreachable while the
  // events_payment_requires_fee constraint stands; mapped anyway, because the
  // alternative is showing "something went wrong" for a condition only the
  // organisation can fix.
  PA007: 'payment_unavailable',
  // PA008 (no such booking) is raised only by mark_rsvp_paid, which nothing in
  // the browser can call. It is deliberately absent, along with the codes that
  // went with the manual-payment function when that was removed.
  // Raised by signup_event_volunteer() — the no-account path onto a shift.
  // PA010 and PA011 are the two fields a form can get wrong and collapse into
  // one code, because the form shows the same "check these details" either
  // way; PA014 and PA015 reuse the codes the portal already has, since a full
  // shift and a duplicate signup read the same to whoever hit them.
  PA010: 'invalid_volunteer_details',
  PA011: 'invalid_volunteer_details',
  PA012: 'shift_not_found',
  PA013: 'shift_over',
  PA014: 'shift_full',
  PA015: 'already_registered',
  // Raised by the Ramadan volunteer calendar's two functions,
  // reserve_ramadan_slot() and cancel_ramadan_reservation(), and by the guard
  // trigger on the admin tables. Each has its own message on the calendar.
  PA020: 'ramadan_no_access',
  PA021: 'ramadan_not_configured',
  PA022: 'ramadan_not_a_ramadan_day',
  PA023: 'ramadan_day_passed',
  PA024: 'ramadan_day_unavailable',
  PA025: 'ramadan_event_day',
  PA026: 'ramadan_invalid_slot',
  PA027: 'ramadan_already_reserved_day',
  PA028: 'ramadan_slot_taken',
  PA029: 'ramadan_cancel_closed',
  PA030: 'ramadan_reservations_in_the_way',
  PA031: 'ramadan_reservation_not_found',
  PA032: 'ramadan_invalid_guest_count',
  PA033: 'ramadan_not_open',
  // Ten wrong passwords in fifteen minutes: the same "wait and try again" as
  // Supabase Auth's own throttling.
  PA034: 'rate_limited',
  PA035: 'ramadan_invalid_name',
  PA036: 'ramadan_invalid_password',
  // A shift signup that would exceed spots_total trips the
  // shifts_not_overbooked CHECK constraint inside the sync trigger.
  '23514': 'shift_full',
  // Unique violation on shift_signups — already signed up for this shift.
  '23505': 'already_registered',
  // RLS rejected the write: the caller isn't who they need to be.
  '42501': 'unauthenticated',
  // Supabase Auth throttles outbound email. Worth its own code: telling
  // someone to "check the address" when the address is fine sends them
  // hunting for a typo that does not exist.
  over_email_send_rate_limit: 'rate_limited',
  over_request_rate_limit: 'rate_limited'
};

export function toActionError(error: unknown): ActionError {
  if (error instanceof SupabaseNotConfiguredError) return 'not_configured';

  if (error && typeof error === 'object') {
    const candidate = error as PostgrestError & { status?: number };

    if (candidate.code && String(candidate.code) in SQLSTATE_TO_ACTION_ERROR) {
      return SQLSTATE_TO_ACTION_ERROR[String(candidate.code)];
    }

    // Older SDK versions report throttling only as an HTTP status.
    if (candidate.status === 429) return 'rate_limited';
  }

  return 'network';
}

/**
 * Logs the underlying failure while returning the coarse code the UI shows.
 * Read failures are never surfaced verbatim — a Postgres message can leak
 * column and policy names to anyone with a console open.
 */
export function reportError(context: string, error: unknown): ActionError {
  console.error(`[PAWTX] ${context}`, error);
  return toActionError(error);
}
