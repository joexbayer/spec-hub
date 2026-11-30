import type { Board, BoardEntry } from '@spec-hub/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function withClient(ui: React.ReactNode) {
  return <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>
}

import { buildDependencyGraph } from '@spec-hub/core'
import { useState } from 'react'
import type { Show } from '@/features/board/board-show'
import { BoardStats } from '@/features/board/board-stats'
import { FeatureList } from '@/features/board/feature-list'
import { SideRail } from '@/features/board/side-rail'

// The list links with the typed router Link; a bare anchor stands in so no router is needed.
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    params,
    search,
  }: {
    children: React.ReactNode
    className?: string
    params?: { slug: string; dir: string }
    search?: { branch: string }
  }) => (
    <a
      href={params ? `/p/${params.slug}/f/${params.dir}${search ? `?branch=${search.branch}` : ''}` : '/'}
      className={className}
    >
      {children}
    </a>
  ),
}))

const base: BoardEntry = {
  dir: '001-a',
  number: '001',
  title: 'Alpha feature',
  owner: { kind: 'handle', handle: 'ana' },
  phase: { kind: 'implement', done: 2, total: 5 },
  openClarifications: 0,
  dependsOn: [],
  branches: [{ branch: '001-a', pushed: true, lastChangeAt: 0, carrierUserId: 'u1' }],
  lastChangeAt: Date.now(),
  changesLandedFeature: false,
  collisions: [],
}

const board: Board = {
  inFlight: [
    base,
    {
      ...base,
      dir: '002-b',
      number: '002',
      title: 'Beta feature',
      phase: { kind: 'plan' },
      dependsOn: ['009-missing'],
      collisions: ['002-c'],
    },
  ],
  stale: [],
  recentlyLanded: [],
  landedDirs: [],
  members: [],
}

// a row badge can carry the same word (Blocked), so find the label inside a tile
function tile(label: string) {
  const el = screen.getAllByText(label).find((e) => e.closest('[data-slot="stat-tile"]'))
  return el?.closest('[data-slot="stat-tile"]') as HTMLElement
}

test('stat strip counts and list titles', () => {
  render(
    withClient(
      <>
        <BoardStats board={board} blockedBy={buildDependencyGraph(board).blockedBy} />
        <FeatureList slug="demo" inFlight={board.inFlight} stale={[]} />
      </>,
    ),
  )
  expect(within(tile('In flight')).getByText('2')).toBeTruthy()
  expect(within(tile('Blocked')).getByText('1')).toBeTruthy()
  expect(within(tile('Collisions')).getByText('1')).toBeTruthy()
  expect(screen.getByText('Alpha feature')).toBeTruthy()
})

function FilteredBoard({ b }: { b: Board }) {
  const [show, setShow] = useState<Show | undefined>()
  const blockedBy = buildDependencyGraph(b).blockedBy
  return withClient(
    <>
      <BoardStats board={b} blockedBy={blockedBy} show={show} onShow={setShow} />
      <FeatureList
        slug="demo"
        inFlight={b.inFlight}
        stale={b.stale}
        blockedBy={blockedBy}
        show={show}
        onShow={setShow}
      />
    </>,
  )
}

test('a stat tile shows only its features in the list; a second click shows all again', () => {
  const unclear: Board = {
    ...board,
    inFlight: [
      ...board.inFlight,
      { ...base, dir: '003-c', number: '003', title: 'Gamma feature', openClarifications: 2 },
    ],
  }
  render(<FilteredBoard b={unclear} />)
  const t = tile('Needs clarification')
  expect(within(t).getByText('1')).toBeTruthy()
  fireEvent.click(t)
  expect(t.getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByText('Gamma feature')).toBeTruthy()
  expect(screen.queryByText('Alpha feature')).toBeNull()
  expect(screen.queryByText('Beta feature')).toBeNull()
  expect(screen.getByText('Showing 1 of 3')).toBeTruthy()
  fireEvent.click(t)
  expect(t.getAttribute('aria-pressed')).toBe('false')
  expect(screen.getByText('Alpha feature')).toBeTruthy()
})

test('each tile filters to the rows it counts, and the chip clears it', () => {
  render(<FilteredBoard b={board} />)
  fireEvent.click(tile('Blocked'))
  expect(screen.getByText('Beta feature')).toBeTruthy()
  expect(screen.queryByText('Alpha feature')).toBeNull()
  fireEvent.click(tile('Implementing'))
  expect(screen.getByText('Alpha feature')).toBeTruthy()
  expect(screen.queryByText('Beta feature')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Stop showing only Implementing' }))
  expect(screen.getByText('Beta feature')).toBeTruthy()
  expect(tile('In flight').getAttribute('aria-pressed')).toBe('true')
})

test('a recently landed row links to its feature page', () => {
  render(
    <SideRail
      slug="demo"
      board={{ ...board, recentlyLanded: [{ dir: '004-delta', firstSeenAt: Date.now(), baseline: false }] }}
      lastReportAt={{}}
    />,
  )
  const link = screen.getByText('Delta').closest('a')
  expect(link?.getAttribute('href')).toBe('/p/demo/f/004-delta')
})

test('a recently landed row opens the default branch version when known', () => {
  render(
    <SideRail
      slug="demo"
      board={{ ...board, recentlyLanded: [{ dir: '004-delta', firstSeenAt: Date.now(), baseline: false }] }}
      lastReportAt={{}}
      defaultBranch="main"
    />,
  )
  expect(screen.getByText('Delta').closest('a')?.getAttribute('href')).toBe('/p/demo/f/004-delta?branch=main')
})

test('the team panel shows who has not connected and who has not signed in yet', () => {
  render(
    <SideRail
      slug="demo"
      board={{ ...board, members: [{ userId: 'u1', githubLogin: 'ana', name: 'Ana', image: null }] }}
      lastReportAt={{}}
      pending={['later']}
    />,
  )
  expect(screen.getByText('Not connected yet')).toBeTruthy()
  expect(screen.getByText('@later')).toBeTruthy()
  expect(screen.getByText("Added, hasn't signed in yet")).toBeTruthy()
})

test('right-clicking a row offers Copy link and Mark as done', async () => {
  const fetchMock = vi.fn(async () => new Response('{}', { status: 201 }))
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  render(withClient(<FeatureList slug="demo" inFlight={board.inFlight} stale={[]} />))

  const row = () => screen.getByText('Alpha feature').closest('tr') as HTMLElement
  fireEvent.contextMenu(row())
  fireEvent.click(await screen.findByText('Copy link'))
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/p/demo/f/001-a`))

  fireEvent.contextMenu(row())
  fireEvent.click(await screen.findByText('Mark as done'))
  await waitFor(() => expect(fetchMock).toHaveBeenCalled())
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toBe('/api/projects/demo/features/001-a/done')
  expect(init.method).toBe('POST')
})
