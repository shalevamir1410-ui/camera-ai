/**
 * supabase-config.js
 * Shared Supabase project credentials — loaded as a plain script tag in
 * index.html and admin.html so both pages share the same values.
 *
 * ANON KEY: this is the publishable/anon key. It is safe to expose in
 * client-side code.  Row-Level Security (RLS) on your Supabase tables is
 * the actual access gate — never put the service_role key here.
 */

/* global SUPABASE_URL, SUPABASE_ANON_KEY, sbAuthHeaders */  // consumed by app.js and admin.html

const SUPABASE_URL      = 'https://hdcjpdjhihorpdtawykg.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_QMzzr8IjCeC-ZZX1EgQ9Mg_JO621JEm';

/**
 * Build Supabase request headers.
 *
 * Always sends `apikey` (required by Supabase for every request).
 * Only adds `Authorization: Bearer …` when the key looks like a real
 * JWT (starts with "eyJ"), not for publishable/anon keys that begin with
 * "sb_publishable_" — sending those as a Bearer token causes a 401.
 *
 * @param {Object} [extras]  Additional headers to merge in (e.g. Content-Type, Prefer).
 * @returns {Object}
 */
function sbAuthHeaders(extras = {}) {
  const headers = {
    'apikey': SUPABASE_ANON_KEY,
    ...extras
  };
  // Add Authorization only for real JWT tokens (they always start with "eyJ")
  if (SUPABASE_ANON_KEY.startsWith('eyJ')) {
    headers['Authorization'] = `Bearer ${SUPABASE_ANON_KEY}`;
  }
  return headers;
}
