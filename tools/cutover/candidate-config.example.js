// Explicit candidate public-only activation TEMPLATE (not loaded, not deployable as-is).
// At approved cutover replace placeholder with candidate publishable key, never a secret.
// Copy reviewed content to Assets/js/supabase-config.js only after successful SQL projection verification.
window.SUPABASE_URL = 'https://kkohnouumrfyurrsgluv.supabase.co';
window.SUPABASE_ANON_KEY = 'REPLACE_WITH_VERIFIED_CANDIDATE_PUBLISHABLE_KEY';
window.MAINRA_CATALOG_MODE = 'candidate-public-v1';

// Enable each independently only after its separately approved/deployed verification.
// window.MAINRA_ADMIN_MODE = 'candidate-readonly-v1';
// window.MAINRA_CONTACT_MODE = 'candidate-inbox-v1';
