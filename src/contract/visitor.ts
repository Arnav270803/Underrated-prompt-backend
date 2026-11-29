/**
 * The fallback for a browser's anonymous visitor ID, which lives in localStorage: a first-party cookie with the same
 * ID. The server sets it with every heartbeat reply, because browsers that delete what scripts stored (Safari, a week
 * after the last visit) leave alone what a server set. The app reads it back when localStorage has lost the ID, or
 * can't be used at all. Nothing on the server reads it: every request says who it is from by itself.
 */
export const VISITOR_COOKIE = {
  name: 'up_vid',
  /** 400 days, the longest browsers allow. Each heartbeat starts it over. */
  maxAgeSeconds: 400 * 24 * 60 * 60,
} as const
