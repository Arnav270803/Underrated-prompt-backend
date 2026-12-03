/** The admin's view of where visitors come from and who comes back: GET /api/admin/visitor-sources. */
import type { VisitorSourcesResponse } from '../contract/sources'
import { addMs, DAY, istDay } from '../core/time'
import { visitorSourceStats } from '../db/sql/visitor-days'
import { requireAdmin } from './accounts'
import type { Deps, Identity } from './types'

export function createVisitorSourcesService({ db, clock }: Deps) {
  return {
    async report(identity: Identity): Promise<VisitorSourcesResponse> {
      requireAdmin(identity)
      const now = clock()
      const today = istDay(now)
      const stats = await db.tx((q) => visitorSourceStats(q, today), { isolation: 'repeatable read' })
      // The last 14 days, oldest first, with the quiet days as zeros.
      const byDay = new Map(stats.daily.map((d) => [d.day, d]))
      const daily = Array.from({ length: 14 }, (_, i) => {
        const day = istDay(addMs(now, (i - 13) * DAY))
        const row = byDay.get(day)
        return { day, newVisitors: row?.new_visitors ?? 0, returning: row?.returning ?? 0 }
      })
      return {
        today,
        tracked: stats.tracked,
        bySource: stats.bySource.map((r) => ({
          source: r.source,
          allTime: r.all_time,
          last7d: r.last7d,
          new7d: r.new7d,
        })),
        returning: { allTime: stats.returningAll, last7d: stats.returning7d },
        daily,
      }
    },
  }
}
