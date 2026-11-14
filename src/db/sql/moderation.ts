import type { PromptStatus } from '../../contract/catalog'
import type { Queryable } from '../types'

export async function insertReport(
  q: Queryable,
  report: { promptId: string; visitorId: string; ipHash: string; reason: string; note: string; now: Date },
): Promise<boolean> {
  const { rowCount } = await q.query(
    `INSERT INTO reports (prompt_id, visitor_id, ip_hash, reason, note, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (prompt_id, visitor_id) DO NOTHING`,
    [report.promptId, report.visitorId, report.ipHash, report.reason, report.note, report.now],
  )
  return rowCount > 0
}

export interface OpenReportRow {
  id: string
  reason: string
  note: string
  created_at: Date
  open_on_prompt: number
  prompt_id: string
  slug: string
  title: string
  status: PromptStatus
  handle: string
  display_name: string
  banned: boolean
}

export async function openReports(q: Queryable, limit: number): Promise<OpenReportRow[]> {
  const { rows } = await q.query<OpenReportRow>(
    `SELECT r.id::text AS id, r.reason, r.note, r.created_at,
            (SELECT count(*)::int FROM reports o WHERE o.prompt_id = r.prompt_id AND o.status = 'open') AS open_on_prompt,
            p.id AS prompt_id, p.slug, p.title, p.status,
            u.handle, u.display_name, (u.banned_at IS NOT NULL) AS banned
     FROM reports r
     JOIN prompts p ON p.id = r.prompt_id
     JOIN users u ON u.id = p.author_id
     WHERE r.status = 'open'
     ORDER BY r.created_at
     LIMIT $1`,
    [limit],
  )
  return rows
}

export async function resolveReport(
  q: Queryable,
  id: string,
  status: 'dismissed' | 'actioned',
  now: Date,
): Promise<boolean> {
  if (!/^\d+$/.test(id)) return false
  const { rowCount } = await q.query(
    `UPDATE reports SET status = $2, resolved_at = $3 WHERE id = $1::bigint AND status = 'open'`,
    [id, status, now],
  )
  return rowCount > 0
}

export async function resolveReportsForPrompt(q: Queryable, promptId: string, now: Date): Promise<void> {
  await q.query(`UPDATE reports SET status = 'actioned', resolved_at = $2 WHERE prompt_id = $1 AND status = 'open'`, [
    promptId,
    now,
  ])
}

export async function logAdminAction(
  q: Queryable,
  entry: { actorSub: string; action: string; targetType: string; targetId: string; detail?: unknown; now: Date },
): Promise<void> {
  await q.query(
    `INSERT INTO admin_log (actor_sub, action, target_type, target_id, detail, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [entry.actorSub, entry.action, entry.targetType, entry.targetId, JSON.stringify(entry.detail ?? {}), entry.now],
  )
}
