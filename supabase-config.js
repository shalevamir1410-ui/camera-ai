/**
 * supabase-config.js
 * Shared Supabase project credentials — loaded as a plain script tag in
 * index.html and admin.html so both pages share the same values.
 *
 * ANON KEY: this is the publishable/anon key. It is safe to expose in
 * client-side code.  Row-Level Security (RLS) on your Supabase tables is
 * the actual access gate — never put the service_role key here.
 */

/* global SUPABASE_URL, SUPABASE_ANON_KEY */  // consumed by app.js and admin.html

const SUPABASE_URL      = 'https://hdcjpdjhihorpdtawykg.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_QMzzr8IjCeC-ZZX1EgQ9Mg_JO621JEm';
