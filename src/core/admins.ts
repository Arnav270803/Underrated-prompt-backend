/**
 * The admin list: the email addresses allowed to use the review screen and the admin API, compared
 * case-insensitively. In AWS it lives in SSM (/underrated/<stage>/admin-emails), is set with
 * `npm run deploy -- admin --email <gmail>`, and reaches the API Lambda as ADMIN_EMAILS on each deploy.
 */
const EMAIL = /^[^\s@,"'<>]+@[^\s@,"'<>]+\.[^\s@,"'<>]+$/

const entries = (value: string | undefined) =>
  (value ?? '')
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)

/** The entries of a comma-separated list that aren't email addresses (none: the list is fine). */
export function invalidAdminEmails(value: string | undefined): string[] {
  return entries(value).filter((entry) => !EMAIL.test(entry))
}

/** "Owner@Gmail.com, b@example.com" → ["owner@gmail.com", "b@example.com"]. Throws on anything that isn't an email. */
export function parseAdminEmails(value: string | undefined): string[] {
  const invalid = invalidAdminEmails(value)
  if (invalid.length) throw new Error(`Not an email address: ${invalid.join(', ')}`)
  return [...new Set(entries(value))]
}
