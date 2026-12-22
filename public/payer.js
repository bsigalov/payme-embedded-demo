// Values the payer never types. Shared by the browser (Hosted Fields tokenize) and the server (prefill of PayMe's hosted page).
// They are demo placeholders: PayMe's docs do not say whether production accepts placeholders for name or phone.
export const FALLBACK_NAME = ['Donor', 'Online'];
export const PLACEHOLDER_PHONE = '0500000000';

const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);

// "anna.lee@example.com" -> ['Anna', 'Lee']. A local part that does not split into two words of letters gives the fallback.
export function nameFromEmail(email) {
  const local = String(email || '').split('@')[0];
  const words = local.split(/[._+\-\s]+/).map((w) => w.replace(/[^\p{L}]/gu, '')).filter((w) => w.length >= 2);
  if (words.length < 2) return [...FALLBACK_NAME];
  return [cap(words[0]), words.slice(1).map(cap).join(' ')];
}
