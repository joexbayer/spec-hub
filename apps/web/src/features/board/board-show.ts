import type { BoardEntry } from '@spec-hub/core'
import { isNotPushed } from '@/components/feature-card'

// The stat tiles over the board double as filters for the feature list (`?show=` on the board
// route); a tile's number is the count of rows its filter shows.
export const SHOWS = ['implementing', 'unclear', 'not-pushed', 'blocked', 'collisions'] as const
export type Show = (typeof SHOWS)[number]

export const SHOW_LABEL: Record<Show, string> = {
  implementing: 'Implementing',
  unclear: 'Needs clarification',
  'not-pushed': 'Not pushed',
  blocked: 'Blocked',
  collisions: 'Collisions',
}

/** `blockedBy` is the dependency graph's map (dir → open dependencies); only blocked dirs are in it. */
export function showTest(show: Show, blockedBy: Map<string, string[]>): (e: BoardEntry) => boolean {
  switch (show) {
    case 'implementing':
      // the features whose tasks the Implementing tile adds up
      return (e) => e.phase.kind === 'implement' || e.phase.kind === 'implemented'
    case 'unclear':
      return (e) => e.openClarifications > 0
    case 'not-pushed':
      return isNotPushed
    case 'blocked':
      return (e) => blockedBy.has(e.dir)
    case 'collisions':
      return (e) => e.collisions.length > 0
  }
}
