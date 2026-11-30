import { createFileRoute } from '@tanstack/react-router'
import { BoardPage, type BoardView } from '@/features/board/board-page'
import { SHOWS, type Show } from '@/features/board/board-show'

const VIEWS: BoardView[] = ['list', 'pipeline', 'work']

export const Route = createFileRoute('/_app/p/$slug/')({
  validateSearch: (search: Record<string, unknown>): { view?: BoardView; show?: Show } => ({
    view: VIEWS.find((v) => v === search.view),
    show: SHOWS.find((s) => s === search.show),
  }),
  component: BoardRoute,
})

function BoardRoute() {
  const { slug } = Route.useParams()
  const { view = 'list', show } = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <BoardPage
      slug={slug}
      view={view}
      onViewChange={(v) => navigate({ search: { view: v } })}
      show={show}
      // a tile filters the list, so it opens the list view
      onShowChange={(s) => navigate({ search: { show: s }, replace: true })}
    />
  )
}
