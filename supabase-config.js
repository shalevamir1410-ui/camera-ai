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
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhkY2pwZGpoaWhvcnBkdGF3eWtnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc5NzE3MzcsImV4cCI6MjExMzU0NzczN30.oZDyPFggp72t_OY2ii2jjMc1S0qzrcRBYWaWP0pi6bI';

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
