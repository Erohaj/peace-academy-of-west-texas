/**
 * Types for the PAWTX Supabase schema.
 *
 * Hand-written to mirror supabase/migrations/*.sql. Once the Supabase CLI is
 * installed locally, regenerate instead of editing by hand:
 *
 *   npx supabase gen types typescript --linked > src/lib/database.types.ts
 *
 * These describe the raw snake_case database shape. The camelCase types the
 * components use live in src/types/index.ts; src/lib/api/* maps between them.
 */

export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type EventCategoryRow = 'cooking' | 'cultural' | 'seminars' | 'relief';
export type EventStatusRow = 'upcoming' | 'ongoing' | 'past';
export type VolunteerRoleRow =
  | 'Food Prep'
  | 'Event Setup'
  | 'Greeter'
  | 'Translator'
  | 'Distribution'
  | 'General Support';
export type DonationFrequencyRow = 'one_time' | 'monthly';
export type DonationStatusRow = 'pending' | 'paid' | 'failed' | 'refunded';
export type RsvpPaymentStatusRow =
  | 'not_required'
  | 'pending'
  | 'paid'
  | 'failed'
  | 'refunded';
// Only one value: Stripe is the single way this site takes money for a seat.
export type RsvpPaymentMethodRow = 'card';
export type ProfileRoleRow = 'volunteer' | 'admin';
export type AttendanceRow = 'attended' | 'no_show';
export type ServiceSourceRow = 'shift' | 'manual';
export type LegalDocumentKindRow =
  | 'application'
  | 'agreement'
  | 'release'
  | 'media_consent'
  | 'guardian_consent'
  | 'code_of_conduct';
export type ApplicationStatusRow =
  | 'submitted'
  | 'in_review'
  | 'approved'
  | 'declined'
  | 'withdrawn';
export type SignerRoleRow = 'volunteer' | 'guardian';
/**
 * Photo/video permission. Shared by `document_signatures.choice` (volunteers,
 * answered when signing the media-consent document) and `rsvps.media_consent`
 * (attendees, answered on the RSVP form) so the two can be read together.
 */
export type MediaConsentRow = 'yes' | 'photos_only' | 'no';

/**
 * How an address reached `email_contacts.sources`. Mirrors the CHECK there,
 * and an address carries every one of these it has ever arrived by.
 */
export type EmailContactSourceRow =
  | 'rsvp'
  | 'ticket'
  | 'donation'
  | 'contact'
  | 'application'
  | 'event_volunteer'
  | 'signature'
  | 'account'
  | 'manual';
export type EmailCampaignAudienceRow =
  | 'all'
  | 'rsvp'
  | 'donors'
  | 'volunteers'
  | 'contacts'
  | 'single'
  // A named list somebody made in the panel, which is the one audience that
  // is not a question the database could answer by itself.
  | 'list';
export type EmailCampaignStatusRow = 'sending' | 'sent' | 'failed';
export type EmailRecipientStatusRow = 'pending' | 'sent' | 'failed';

export interface Database {
  public: {
    Tables: {
      profiles: {
        Row: {
          id: string;
          email: string;
          full_name: string | null;
          phone: string | null;
          avatar_url: string | null;
          role: ProfileRoleRow;
          badges: string[];
          joined_at: string;
        };
        Insert: {
          id: string;
          email: string;
          full_name?: string | null;
          phone?: string | null;
          avatar_url?: string | null;
          badges?: string[];
          joined_at?: string;
        };
        // `role` is deliberately absent: the column is revoked from the
        // `authenticated` role so clients cannot promote themselves to admin.
        Update: {
          full_name?: string | null;
          phone?: string | null;
          avatar_url?: string | null;
        };
        Relationships: [];
      };

      events: {
        Row: {
          id: string;
          title: string;
          title_es: string;
          description: string;
          description_es: string;
          starts_at: string;
          ends_at: string | null;
          location: string;
          category: EventCategoryRow;
          total_spots: number;
          reserved_spots: number;
          fee: number | null;
          payment_required: boolean;
          image_key: string | null;
          image_url: string | null;
          status: EventStatusRow;
          featured: boolean;
          published: boolean;
          collect_media_consent: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          title: string;
          title_es: string;
          description: string;
          description_es: string;
          starts_at: string;
          ends_at?: string | null;
          location: string;
          category: EventCategoryRow;
          total_spots: number;
          fee?: number | null;
          payment_required?: boolean;
          image_key?: string | null;
          image_url?: string | null;
          status?: EventStatusRow;
          featured?: boolean;
          published?: boolean;
          collect_media_consent?: boolean;
        };
        // `reserved_spots` is revoked from `authenticated` — only create_rsvp()
        // may change it — so it is not updatable from the admin panel either.
        Update: {
          title?: string;
          title_es?: string;
          description?: string;
          description_es?: string;
          starts_at?: string;
          ends_at?: string | null;
          location?: string;
          category?: EventCategoryRow;
          total_spots?: number;
          fee?: number | null;
          payment_required?: boolean;
          image_key?: string | null;
          image_url?: string | null;
          status?: EventStatusRow;
          featured?: boolean;
          published?: boolean;
          collect_media_consent?: boolean;
        };
        Relationships: [];
      };

      rsvps: {
        Row: {
          id: string;
          event_id: string;
          full_name: string;
          email: string;
          phone: string | null;
          guest_count: number;
          optional_donation: number;
          // Null means the question was never put to this attendee — the event
          // had the toggle off, or the row predates the column. Not a "no", and
          // emphatically not a yes.
          media_consent: MediaConsentRow | null;
          // Which side of the bilingual site this booking came from. Drives the
          // language of the confirmation email; never null, since rows written
          // before the column existed did get an English one.
          language: 'en' | 'es';
          // Where this booking stands on the money. 'not_required' is the
          // default and describes every free event, plus every event whose fee
          // is settled at the door rather than collected here.
          payment_status: RsvpPaymentStatusRow;
          // What was owed, in cents: the event fee times the party size. Null
          // on a booking that was never priced — not 0, which would read as an
          // issued $0 ticket.
          amount_cents: number | null;
          stripe_session_id: string | null;
          stripe_payment_intent: string | null;
          payment_method: RsvpPaymentMethodRow | null;
          paid_at: string | null;
          // When a pending booking gives its seats back. Null on every other
          // status — a CHECK constraint requires one only while pending.
          hold_expires_at: string | null;
          created_at: string;
        };
        // Direct inserts are revoked; RSVPs are created through create_rsvp().
        // Updates too: the payment columns move only through the SECURITY
        // DEFINER functions below, which keep events.reserved_spots in step.
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: 'rsvps_event_id_fkey';
            columns: ['event_id'];
            referencedRelation: 'events';
            referencedColumns: ['id'];
          }
        ];
      };

      gallery_items: {
        Row: {
          id: string;
          title: string;
          title_es: string;
          caption: string;
          caption_es: string;
          category: EventCategoryRow;
          image_key: string | null;
          image_url: string | null;
          taken_on: string;
          location: string;
          published: boolean;
          sort_order: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          title: string;
          title_es: string;
          caption: string;
          caption_es: string;
          category: EventCategoryRow;
          image_key?: string | null;
          image_url?: string | null;
          taken_on: string;
          location: string;
          published?: boolean;
          sort_order?: number;
        };
        Update: {
          title?: string;
          title_es?: string;
          caption?: string;
          caption_es?: string;
          category?: EventCategoryRow;
          image_key?: string | null;
          image_url?: string | null;
          taken_on?: string;
          location?: string;
          published?: boolean;
          sort_order?: number;
        };
        Relationships: [];
      };

      shifts: {
        Row: {
          id: string;
          event_id: string | null;
          title: string;
          title_es: string;
          description: string;
          description_es: string;
          role: VolunteerRoleRow;
          role_es: string;
          starts_at: string;
          ends_at: string;
          /** Generated column: (ends_at - starts_at) in hours. Read-only. */
          duration_hours: number;
          spots_total: number;
          spots_filled: number;
          published: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          event_id?: string | null;
          title: string;
          title_es: string;
          description: string;
          description_es: string;
          role: VolunteerRoleRow;
          role_es: string;
          starts_at: string;
          ends_at: string;
          spots_total: number;
          published?: boolean;
        };
        // `spots_filled` is maintained by the shift_signups trigger.
        Update: {
          event_id?: string | null;
          title?: string;
          title_es?: string;
          description?: string;
          description_es?: string;
          role?: VolunteerRoleRow;
          role_es?: string;
          starts_at?: string;
          ends_at?: string;
          spots_total?: number;
          published?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: 'shifts_event_id_fkey';
            columns: ['event_id'];
            referencedRelation: 'events';
            referencedColumns: ['id'];
          }
        ];
      };

      shift_signups: {
        Row: {
          id: string;
          shift_id: string;
          user_id: string;
          attendance: AttendanceRow | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          shift_id: string;
          user_id: string;
        };
        // Admins only — closing a roster. Volunteers have no update policy on
        // this table, so an update from one is refused by RLS.
        Update: {
          attendance?: AttendanceRow | null;
        };
        Relationships: [
          {
            foreignKeyName: 'shift_signups_shift_id_fkey';
            columns: ['shift_id'];
            referencedRelation: 'shifts';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'shift_signups_user_id_fkey';
            columns: ['user_id'];
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          }
        ];
      };

      /**
       * Sign-ups for a shift that carry no account.
       *
       * No `user_id`, and that absence is the point: hours are credited to a
       * profile id, so nothing here can reach service_log or a certificate.
       */
      event_volunteers: {
        Row: {
          id: string;
          shift_id: string;
          full_name: string;
          email: string;
          phone: string | null;
          note: string | null;
          attendance: AttendanceRow | null;
          language: 'en' | 'es';
          created_at: string;
        };
        // Direct inserts are revoked; sign-ups are created through
        // signup_event_volunteer(), which checks the shift's capacity under a
        // row lock. Same arrangement as rsvps above.
        Insert: never;
        // Admins only, and one column: what staff observed. The name, email
        // and phone stay as the volunteer wrote them — the table-wide UPDATE
        // is revoked and only `attendance` granted back.
        Update: {
          attendance?: AttendanceRow | null;
        };
        Relationships: [
          {
            foreignKeyName: 'event_volunteers_shift_id_fkey';
            columns: ['shift_id'];
            referencedRelation: 'shifts';
            referencedColumns: ['id'];
          }
        ];
      };

      // Ramadan volunteer calendar — 20261219120000_ramadan_calendar.sql.
      // Every table is readable only by a signed-in account with calendar
      // access (has_ramadan_access) and writable only by admins, except
      // reservations, which only the two functions below write.
      ramadan_settings: {
        // shared_password_hash is deliberately absent: SELECT on this table is
        // granted column by column without it, so `select('*')` is refused.
        // Read with RAMADAN_SETTINGS_COLUMNS (src/lib/api/ramadan.ts).
        Row: {
          id: boolean;
          first_fasting_day: string;
          last_fasting_day: string;
          eid_date: string;
          default_slot_guests: number[];
          allow_volunteer_cancel: boolean;
          cancel_cutoff_hours: number;
          password_version: number;
          updated_at: string;
          updated_by: string | null;
        };
        // One row, created by the migration; insert and delete are revoked.
        Insert: never;
        Update: {
          first_fasting_day?: string;
          last_fasting_day?: string;
          eid_date?: string;
          default_slot_guests?: number[];
          allow_volunteer_cancel?: boolean;
          cancel_cutoff_hours?: number;
        };
        Relationships: [];
      };

      ramadan_days: {
        Row: {
          day: string;
          slot_guests: number[] | null;
          unavailable: boolean;
          note: string | null;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          day: string;
          slot_guests?: number[] | null;
          unavailable?: boolean;
          note?: string | null;
        };
        Update: {
          slot_guests?: number[] | null;
          unavailable?: boolean;
          note?: string | null;
        };
        Relationships: [];
      };

      ramadan_calendar_events: {
        Row: {
          id: string;
          event_date: string;
          title: string;
          description: string | null;
          color: string;
          created_at: string;
          updated_at: string;
          created_by: string | null;
        };
        // created_by is the session's, not the request's: not granted.
        Insert: {
          event_date: string;
          title: string;
          description?: string | null;
          color?: string;
        };
        Update: {
          event_date?: string;
          title?: string;
          description?: string | null;
          color?: string;
        };
        Relationships: [];
      };

      ramadan_reservations: {
        Row: {
          id: string;
          day: string;
          slot: number;
          /** The browser's auth user (usually anonymous), not a profile. */
          user_id: string;
          volunteer_name: string;
          volunteer_phone: string | null;
          guests: number;
          invite_note: string | null;
          created_at: string;
          updated_at: string;
        };
        // Created only by reserve_ramadan_slot, removed only by
        // cancel_ramadan_reservation. Admins may write invite_note, nothing else.
        Insert: never;
        Update: {
          invite_note?: string | null;
        };
        Relationships: [];
      };

      service_log: {
        Row: {
          id: string;
          user_id: string;
          shift_id: string | null;
          source: ServiceSourceRow;
          hours: number;
          served_on: string;
          note: string | null;
          verified_by: string;
          verified_at: string;
          created_at: string;
        };
        // Admins only. `verified_by` is required by the WITH CHECK, which also
        // demands it equal auth.uid() — an admin credits anyone, but only ever
        // under their own name.
        Insert: {
          id?: string;
          user_id: string;
          shift_id?: string | null;
          source: ServiceSourceRow;
          hours: number;
          served_on: string;
          note?: string | null;
          verified_by: string;
        };
        Update: {
          hours?: number;
          served_on?: string;
          note?: string | null;
          verified_by?: string;
        };
        Relationships: [
          {
            foreignKeyName: 'service_log_user_id_fkey';
            columns: ['user_id'];
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'service_log_shift_id_fkey';
            columns: ['shift_id'];
            referencedRelation: 'shifts';
            referencedColumns: ['id'];
          }
        ];
      };

      legal_documents: {
        Row: {
          id: string;
          slug: string;
          title: string;
          title_es: string;
          kind: LegalDocumentKindRow;
          required: boolean;
          minors_only: boolean;
          sort_order: number;
          created_at: string;
        };
        // Public read-only from the client; admins write, but the editor UI
        // for these is out of scope for now — seeded via
        // scripts/generate-legal-seed.mjs instead.
        Insert: never;
        Update: never;
        Relationships: [];
      };

      legal_document_versions: {
        Row: {
          id: string;
          document_id: string;
          version: string;
          effective_from: string;
          body_md: string;
          body_md_es: string;
          body_hash: string;
          is_current: boolean;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: 'legal_document_versions_document_id_fkey';
            columns: ['document_id'];
            referencedRelation: 'legal_documents';
            referencedColumns: ['id'];
          }
        ];
      };

      volunteer_applications: {
        Row: {
          id: string;
          user_id: string | null;
          full_name: string;
          email: string;
          phone: string | null;
          date_of_birth: string;
          was_minor_at_submission: boolean;
          address_line: string | null;
          city: string | null;
          state: string | null;
          postal_code: string | null;
          emergency_name: string;
          emergency_phone: string;
          emergency_relation: string | null;
          skills: string | null;
          availability: string | null;
          languages: string | null;
          interested_in_youth_programs: boolean;
          motivation: string | null;
          status: ApplicationStatusRow;
          reviewed_by: string | null;
          reviewed_at: string | null;
          review_note: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          full_name: string;
          email: string;
          phone?: string | null;
          date_of_birth: string;
          was_minor_at_submission: boolean;
          address_line?: string | null;
          city?: string | null;
          state?: string | null;
          postal_code?: string | null;
          emergency_name: string;
          emergency_phone: string;
          emergency_relation?: string | null;
          skills?: string | null;
          availability?: string | null;
          languages?: string | null;
          interested_in_youth_programs?: boolean;
          motivation?: string | null;
        };
        // Two shapes share this table's grant: an applicant editing their own
        // contact details, and an admin moving `status`. Both are modelled
        // here since RLS — not this type — is what actually keeps them apart
        // (see the column GRANTs in the migration).
        Update: {
          phone?: string | null;
          address_line?: string | null;
          city?: string | null;
          state?: string | null;
          postal_code?: string | null;
          emergency_name?: string;
          emergency_phone?: string;
          emergency_relation?: string | null;
          skills?: string | null;
          availability?: string | null;
          languages?: string | null;
          motivation?: string | null;
          status?: ApplicationStatusRow;
          reviewed_by?: string | null;
          reviewed_at?: string | null;
          review_note?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'volunteer_applications_user_id_fkey';
            columns: ['user_id'];
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          }
        ];
      };

      document_signatures: {
        Row: {
          id: string;
          version_id: string;
          user_id: string | null;
          application_id: string | null;
          signer_name: string;
          signer_email: string;
          signer_role: SignerRoleRow;
          minor_name: string | null;
          relationship: string | null;
          /** Only meaningful for the media-consent document — see the column comment. */
          choice: 'yes' | 'photos_only' | 'no' | null;
          body_hash: string;
          signed_at: string;
          ip_address: string | null;
          user_agent: string | null;
        };
        Insert: {
          id?: string;
          version_id: string;
          user_id: string;
          application_id?: string | null;
          signer_name: string;
          signer_email: string;
          signer_role: SignerRoleRow;
          minor_name?: string | null;
          relationship?: string | null;
          choice?: 'yes' | 'photos_only' | 'no' | null;
          body_hash: string;
          user_agent?: string | null;
        };
        // Nobody may update or delete a signature — see the migration.
        Update: never;
        Relationships: [
          {
            foreignKeyName: 'document_signatures_version_id_fkey';
            columns: ['version_id'];
            referencedRelation: 'legal_document_versions';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'document_signatures_application_id_fkey';
            columns: ['application_id'];
            referencedRelation: 'volunteer_applications';
            referencedColumns: ['id'];
          }
        ];
      };

      volunteer_certificates: {
        Row: {
          id: string;
          user_id: string;
          certificate_no: string;
          recipient_name: string;
          period_start: string;
          period_end: string;
          total_hours: number;
          entry_count: number;
          entries: Json;
          issued_by: string;
          issued_by_name: string;
          issued_by_title: string | null;
          issued_at: string;
          revoked_at: string | null;
          revoked_reason: string | null;
        };
        // Admins only, and `issued_by` must equal auth.uid() per the WITH CHECK.
        Insert: {
          id?: string;
          user_id: string;
          certificate_no: string;
          recipient_name: string;
          period_start: string;
          period_end: string;
          total_hours: number;
          entry_count?: number;
          entries?: Json;
          issued_by: string;
          issued_by_name: string;
          issued_by_title?: string | null;
        };
        // Issued figures are frozen; only revocation is granted at column level.
        Update: {
          revoked_at?: string | null;
          revoked_reason?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'volunteer_certificates_user_id_fkey';
            columns: ['user_id'];
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          }
        ];
      };

      donations: {
        Row: {
          id: string;
          stripe_session_id: string | null;
          stripe_payment_intent: string | null;
          stripe_subscription: string | null;
          amount_cents: number;
          currency: string;
          frequency: DonationFrequencyRow;
          donor_name: string | null;
          donor_email: string | null;
          status: DonationStatusRow;
          receipt_sent_at: string | null;
          created_at: string;
          updated_at: string;
        };
        // Written exclusively by the Stripe webhook using the service role key.
        Insert: never;
        Update: never;
        Relationships: [];
      };

      contact_messages: {
        Row: {
          id: string;
          full_name: string;
          email: string;
          message: string;
          source_ip: string | null;
          handled: boolean;
          created_at: string;
        };
        // Written exclusively by the send-contact-message Edge Function.
        Insert: never;
        Update: {
          handled?: boolean;
        };
        Relationships: [];
      };

      /**
       * Every email address the organisation holds, in one table.
       *
       * Filled by `email_contacts_capture()` triggers on the seven tables that
       * collect an address — profiles, rsvps, donations, contact_messages,
       * volunteer_applications, event_volunteers, document_signatures — so a
       * broadcast reaches everybody who has ever been in touch without anyone
       * maintaining a second list by hand. `sources` records which of those
       * paths an address arrived by, and is what an audience selects on.
       *
       * PII, and the single worst table here to expose: it is every address
       * the organisation has, in one request. There is no `anon` policy on it
       * at all, because the anon key ships in the public bundle.
       */
      email_contacts: {
        Row: {
          id: string;
          email: string;
          full_name: string | null;
          // Which side of the bilingual site this address came from. Decides
          // the language of a broadcast and of the unsubscribe page; never
          // null, since an address that arrived without an answer did get
          // English.
          language: 'en' | 'es';
          /**
           * Every path this address has arrived by, unique and sorted.
           *
           * An array rather than one column because an address is routinely
           * several things at once — a donor who also books events and has
           * signed the media release — and an audience asking for donors has
           * to find them anyway.
           */
          sources: EmailContactSourceRow[];
          subscribed: boolean;
          // Moves with `subscribed` and never on its own: a CHECK constraint
          // requires it to be set exactly when `subscribed` is false, so an
          // update that touches one and not the other is rejected rather than
          // quietly leaving the row inconsistent.
          unsubscribed_at: string | null;
          /**
           * The secret behind the one-click unsubscribe link.
           *
           * Never fetched by src/lib/api/emailContacts.ts and never shown in
           * the panel — holding one is enough to unsubscribe that address. It
           * is also absent from the UPDATE grant: a rotated token would
           * silently break the footer of every message already sitting in
           * somebody's inbox.
           */
          unsubscribe_token: string;
          // When the provider last reported this address as undeliverable.
          // Every audience excludes it — going on mailing an address that hard
          // bounces is what costs a sending domain its reputation.
          bounced_at: string | null;
          note: string | null;
          first_seen_at: string;
          // Bumped every time the address arrives again, and what the admin
          // list is ordered by: the person who wrote in this morning belongs
          // at the top even if they first appeared a year ago.
          last_seen_at: string;
          created_at: string;
          updated_at: string;
        };
        // Direct inserts are revoked. Addresses arrive through
        // email_contact_upsert(), which the triggers on the source tables
        // call with the service role, or through admin_add_email_contact()
        // for one an admin types in by hand.
        Insert: never;
        /**
         * The six columns granted back at column level after the table-wide
         * UPDATE was revoked — the same arrangement `event_volunteers` uses,
         * and for the same reason: a policy can say who may update a row, but
         * only a column privilege can say which parts of it.
         *
         * `email` is absent because rewriting it would move one person's whole
         * history onto another's address, and `unsubscribe_token` because it
         * is the secret above.
         */
        Update: {
          full_name?: string | null;
          language?: 'en' | 'es';
          subscribed?: boolean;
          unsubscribed_at?: string | null;
          note?: string | null;
          bounced_at?: string | null;
        };
        Relationships: [];
      };

      /**
       * One broadcast, and what became of it.
       *
       * Written exclusively by the send-broadcast Edge Function with the
       * service role key; admins read their own history and nothing more.
       * Nothing in the browser may invent a campaign row or rewrite the counts
       * on one that has already gone out, because this is the organisation's
       * only record of what it actually sent to whom.
       */
      email_campaigns: {
        Row: {
          id: string;
          subject: string;
          // The body as the admin typed it: plain text, not markdown and not
          // HTML. Stored verbatim so a campaign can be read back as it was
          // written; send-broadcast is what turns it into paragraphs, links
          // and an unsubscribe footer.
          body: string;
          // The audience as it was decided at send time. Stored rather than
          // re-derived because the list behind it moves — "everyone who had
          // donated on 4 December" is not a query that can be run again.
          audience: EmailCampaignAudienceRow;
          // Only set for audience 'single', where a CHECK requires it. The
          // function still refuses an address that is not already on the list.
          audience_email: string | null;
          // Which named list this went to, for audience 'list'. Null after
          // that list is deleted, which is why the name sits beside it.
          audience_list_id: string | null;
          // The list's name as it was at send time. A CHECK requires it for
          // audience 'list', and nothing ever clears it: the history has to
          // stay readable after the list itself is gone.
          audience_list_name: string | null;
          // 'sending' is the default and the state a campaign is resumed from:
          // an Edge Function runs out of wall clock long before a few thousand
          // addresses are done, so it stops and the browser calls back.
          // 'failed' means nothing at all went out — a campaign that sent some
          // and failed some finishes as 'sent' with a non-zero failed_count.
          status: EmailCampaignStatusRow;
          recipient_count: number;
          sent_count: number;
          failed_count: number;
          // A send an admin aimed at their own address to see what it looks
          // like. Kept so the history can tell a rehearsal apart from the
          // thing that reached two thousand people.
          is_test: boolean;
          created_by: string | null;
          created_at: string;
          started_at: string | null;
          finished_at: string | null;
          last_error: string | null;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: 'email_campaigns_created_by_fkey';
            columns: ['created_by'];
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          }
        ];
      };

      /**
       * One row per address a campaign was addressed to.
       *
       * This is what makes resuming a campaign safe rather than a second
       * delivery: a pass only ever picks up rows still 'pending', so a
       * function that stopped at its wall-clock limit halfway through — or a
       * browser that called again after a dropped connection — cannot email
       * anybody twice. The unique (campaign_id, email) is the same guarantee
       * approached from the other side.
       */
      email_campaign_recipients: {
        Row: {
          id: string;
          campaign_id: string;
          // Null once that contact is deleted (`on delete set null`): the
          // record of having written to an address outlives the address
          // leaving the list, which is what "we did email them" has to mean.
          contact_id: string | null;
          email: string;
          status: EmailRecipientStatusRow;
          // Resend's id for the message, so a "did it arrive" question can be
          // traced in their dashboard instead of guessed at.
          provider_id: string | null;
          error: string | null;
          sent_at: string | null;
          created_at: string;
          // The Idempotency-Key of the Resend request this row was posted in,
          // written before the request goes out. A later pass groups the rows
          // still pending by it and rebuilds that exact batch, so a retry is a
          // replay rather than a second delivery.
          batch_key: string | null;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: 'email_campaign_recipients_campaign_id_fkey';
            columns: ['campaign_id'];
            referencedRelation: 'email_campaigns';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'email_campaign_recipients_contact_id_fkey';
            columns: ['contact_id'];
            referencedRelation: 'email_contacts';
            referencedColumns: ['id'];
          }
        ];
      };

      /**
       * A grouping of contacts that staff made by hand.
       *
       * The one table in the mailing feature the browser genuinely writes to:
       * making a list *is* the feature, so `Insert` and `Update` are real here
       * rather than `never`. They name only the two fields a column grant
       * allows — `created_by` defaults to auth.uid() and is not insertable, so
       * who made a list is something the database records rather than
       * something the request gets to claim.
       */
      email_lists: {
        Row: {
          id: string;
          name: string;
          description: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          name: string;
          description?: string | null;
        };
        Update: {
          name?: string;
          description?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: 'email_lists_created_by_fkey';
            columns: ['created_by'];
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          }
        ];
      };

      /**
       * Who is in a list: a pair of ids and two stamps, nothing else.
       *
       * No copy of the address and no copy of `subscribed` — both are read
       * from email_contacts every time a send resolves this list, which is
       * what stops membership becoming a second, staler answer to "may we
       * write to this person". `Update` is `never` because changing either id
       * would be one membership leaving and another arriving while keeping the
       * original `added_at`; delete and insert instead.
       */
      email_list_members: {
        Row: {
          list_id: string;
          contact_id: string;
          added_by: string | null;
          added_at: string;
        };
        Insert: {
          list_id: string;
          contact_id: string;
        };
        Update: never;
        Relationships: [
          {
            foreignKeyName: 'email_list_members_list_id_fkey';
            columns: ['list_id'];
            referencedRelation: 'email_lists';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'email_list_members_contact_id_fkey';
            columns: ['contact_id'];
            referencedRelation: 'email_contacts';
            referencedColumns: ['id'];
          },
          {
            foreignKeyName: 'email_list_members_added_by_fkey';
            columns: ['added_by'];
            referencedRelation: 'profiles';
            referencedColumns: ['id'];
          }
        ];
      };
    };

    Views: Record<never, never>;

    Functions: {
      create_rsvp: {
        Args: {
          p_event_id: string;
          p_full_name: string;
          p_email: string;
          p_phone?: string | null;
          p_guest_count?: number;
          p_optional_donation?: number;
          // Required by the function when the event has collect_media_consent
          // on; ignored when it does not.
          p_media_consent?: MediaConsentRow | null;
          // Which side of the bilingual site the booking came from, so the
          // confirmation email is written in it. Falls back to 'en' inside the
          // function rather than being rejected.
          p_language?: 'en' | 'es';
        };
        Returns: Database['public']['Tables']['rsvps']['Row'];
      };
      /**
       * The payment functions — mark_rsvp_paid, release_rsvp_hold,
       * mark_rsvp_refunded, release_expired_rsvp_holds — are deliberately
       * absent from this file. EXECUTE on them is revoked from anon and
       * authenticated, so the browser could not call them if it tried; they
       * belong to the Edge Functions and to create_rsvp.
       */
      /**
       * The no-account path onto a shift. Like create_rsvp it holds a
       * `FOR UPDATE` lock on the row that carries the capacity while it
       * checks it, which is what stops two people taking one last place.
       */
      has_ramadan_access: {
        Args: Record<string, never>;
        Returns: boolean;
      };
      ramadan_reservation_map: {
        Args: { p_from: string; p_to: string };
        Returns: { day: string; slot: number; mine: boolean }[];
      };
      reserve_ramadan_slot: {
        Args: { p_day: string; p_slot: number; p_guests: number; p_name: string; p_phone?: string | null };
        Returns: Database['public']['Tables']['ramadan_reservations']['Row'];
      };
      cancel_ramadan_reservation: {
        Args: { p_id: string };
        Returns: undefined;
      };
      claim_ramadan_reservations: {
        Args: { p_name: string; p_phone: string };
        Returns: number;
      };
      unlock_ramadan_calendar: {
        Args: { p_password: string };
        Returns: boolean;
      };
      admin_set_ramadan_password: {
        Args: { p_password: string };
        Returns: undefined;
      };
      ramadan_password_status: {
        Args: Record<string, never>;
        Returns: { is_set: boolean; password_version: number; browsers_in: number }[];
      };
      signup_event_volunteer: {
        Args: {
          p_shift_id: string;
          p_full_name: string;
          p_email: string;
          p_phone?: string | null;
          p_note?: string | null;
          p_language?: 'en' | 'es';
        };
        Returns: Database['public']['Tables']['event_volunteers']['Row'];
      };
      is_admin: {
        Args: Record<string, never>;
        Returns: boolean;
      };
      /**
       * Public certificate lookup. Callable by anon on purpose — it takes one
       * unguessable number and returns only what a verifier needs to see.
       */
      verify_certificate: {
        Args: { p_certificate_no: string };
        Returns: {
          certificate_no: string;
          recipient_name: string;
          total_hours: number;
          period_start: string;
          period_end: string;
          issued_at: string;
          issued_by_name: string;
          issued_by_title: string | null;
          is_valid: boolean;
          revoked_at: string | null;
        }[];
      };
      /**
       * Adds one address an admin typed in by hand, with source 'manual'.
       *
       * A function rather than an insert because INSERT on `email_contacts` is
       * revoked from both roles — every other address on the list was written
       * by a trigger holding the service role, and this is the one path a
       * person can take. It raises 42501 unless is_admin(), so the privilege
       * check does not rest on the policy set alone.
       *
       * Returns the contact's id. An address already on the list is merged
       * into rather than rejected, so adding somebody twice is harmless — and
       * notably does not resubscribe them.
       */
      admin_add_email_contact: {
        Args: {
          p_email: string;
          p_full_name?: string | null;
          // Nullable, and the import depends on it being so. The function
          // coalesces anything it does not recognise to null, and on conflict
          // writes `language = coalesce(<that>, existing)` — so null means
          // "this source did not say" and leaves a Spanish speaker Spanish.
          // Sending 'en' because the caller had nothing better would reset
          // every one of them, which is exactly what a pasted column of
          // addresses has nothing to say about.
          p_language?: 'en' | 'es' | null;
        };
        Returns: string;
      };
      /**
       * email_contact_upsert and unsubscribe_email_contact are deliberately
       * absent, for the same reason as the payment functions above: EXECUTE on
       * both is revoked from anon and authenticated. The first belongs to the
       * triggers on the source tables, the second to the email-unsubscribe
       * Edge Function, which holds the service role key — a browser that could
       * call it could unsubscribe anybody whose token it got hold of.
       */
    };

    Enums: Record<never, never>;
    CompositeTypes: Record<never, never>;
  };
}

/** Convenience aliases so call sites don't repeat the index gymnastics. */
export type Tables<T extends keyof Database['public']['Tables']> =
  Database['public']['Tables'][T]['Row'];
export type TablesInsert<T extends keyof Database['public']['Tables']> =
  Database['public']['Tables'][T]['Insert'];
export type TablesUpdate<T extends keyof Database['public']['Tables']> =
  Database['public']['Tables'][T]['Update'];
