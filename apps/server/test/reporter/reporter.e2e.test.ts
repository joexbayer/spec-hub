import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { and, eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { db } from '../../src/db/client.ts'
import { apikey, cloneBranch, cloneFeature, document, landedFeature, project } from '../../src/db/schema.ts'
import { loadBoard } from '../../src/services/board-query.ts'
import { addMember, createProject, createToken, createUser, truncateAll } from '../helpers.ts'
import { CONFIG, type Hub, Repo, Sandbox, startHub, stopHub, waitFor } from './harness.ts'

let hub: Hub
let seq = 0

beforeAll(async () => {
  await truncateAll()
  hub = await startHub()
})

afterAll(async () => {
  await stopHub(hub)
})

const SPEC = '# Feature Specification: X\n\nSome text.\n'

/** A fresh user, project, token and connected clone (clone-managed hooks). */
async function connectedClone(opts: { initialFiles?: Record<string, string> } = {}) {
  seq++
  const u = await createUser(`dev${seq}`)
  const p = await createProject(`proj${seq}`)
  await addMember(p, u)
  const token = await createToken(u)
  const sb = new Sandbox()
  const repo = sb.repo({ hubPort: hub.port, project: p.slug, ...opts })
  await repo.connect(token.key)
  return { sb, repo, user: u, project: p, token, cloneId: repo.cloneId() }
}

const branchesOf = (cloneId: string) => db.select().from(cloneBranch).where(eq(cloneBranch.cloneId, cloneId))
const featuresOf = (cloneId: string) =>
  db.select().from(cloneFeature).where(eq(cloneFeature.cloneId, cloneId))

const featureRow = async (cloneId: string, branch: string, dir: string) =>
  (
    await db
      .select()
      .from(cloneFeature)
      .where(
        and(eq(cloneFeature.cloneId, cloneId), eq(cloneFeature.branch, branch), eq(cloneFeature.dir, dir)),
      )
  )[0]

const normalize = (s: string) => s.replace(/\b[0-9a-f]{7,64}\b/g, '<oid>')

function localDate(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function hooksSnapshot(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .map((f) => {
      const p = join(dir, f)
      const st = statSync(p)
      const hash = st.isFile() ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'dir'
      return `${f} ${(st.mode & 0o777).toString(8)} ${hash}`
    })
}

describe('reporter end to end (real hub, real git)', () => {
  it('reports a commit on an unpushed branch, prints nothing extra, and the hook returns fast', async () => {
    const { sb, repo, cloneId } = await connectedClone()

    repo.git('checkout', '-q', '-b', '001-x')
    repo.write('specs/001-x/spec.md', SPEC)
    const out = repo.commit(['specs/001-x/spec.md'], 'add spec')

    // control: the same commit in a clone without hooks
    const control = sb.repo({ hubPort: hub.port, project: 'unused', name: 'control' })
    control.git('checkout', '-q', '-b', '001-x')
    control.write('specs/001-x/spec.md', SPEC)
    const ctl = control.commit(['specs/001-x/spec.md'], 'add spec')

    expect(out.stderr).toBe(ctl.stderr)
    expect(normalize(out.stdout)).toBe(normalize(ctl.stdout))
    expect(out.stdout + out.stderr).not.toContain('spec-hub')

    const feature = await waitFor(() => featureRow(cloneId, '001-x', '001-x'), 'feature 001-x')
    expect(feature.specOid).toBe(repo.git('rev-parse', 'HEAD:specs/001-x/spec.md').trim())
    const branch = (await branchesOf(cloneId)).find((b) => b.name === '001-x')
    expect(branch?.pushed).toBe(false)

    const times: number[] = []
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now()
      const r = repo.spechubSync(['hook', 'post-commit'])
      times.push(performance.now() - t0)
      expect(r).toMatchObject({ status: 0, stdout: '', stderr: '' })
    }
    const median = [...times].sort((a, b) => a - b)[2]!
    console.log(
      `spec-hub hook post-commit foreground median: ${median.toFixed(1)} ms (${times.map((t) => t.toFixed(1)).join(', ')})`,
    )
    expect(median).toBeLessThan(150)
  })

  it('stores task progress from a committed tasks.md', async () => {
    const { repo, cloneId } = await connectedClone()
    repo.git('checkout', '-q', '-b', '001-x')
    repo.write('specs/001-x/spec.md', SPEC)
    repo.write(
      'specs/001-x/tasks.md',
      [
        '# Tasks',
        '',
        '- [x] T001 Set up the project',
        '- [x] T002 [P] Write the model',
        '- [ ] T003 Write the route',
        '- [ ] T004 [US1] Write the page',
        '- [ ] T005 Document it',
        '',
      ].join('\n'),
    )
    repo.commit(['specs/001-x'], 'tasks')

    const doc = await waitFor(async () => {
      const f = await featureRow(cloneId, '001-x', '001-x')
      if (!f?.tasksOid) return undefined
      return (await db.select().from(document).where(eq(document.oid, f.tasksOid)))[0]
    }, 'tasks document')
    expect(doc).toMatchObject({ tasksDone: 2, tasksTotal: 5 })
  })

  it('drops a deleted branch on the next report', async () => {
    const { repo, cloneId } = await connectedClone()
    repo.git('checkout', '-q', '-b', '001-x')
    repo.write('specs/001-x/spec.md', SPEC)
    repo.commit(['specs/001-x/spec.md'], 'add spec')
    await waitFor(() => featureRow(cloneId, '001-x', '001-x'), 'feature 001-x')

    repo.git('checkout', '-q', 'main')
    repo.git('branch', '-q', '-D', '001-x')
    expect(await repo.spechub(['report', '--quiet'])).toMatchObject({ status: 0, stdout: '', stderr: '' })

    await waitFor(async () => {
      const gone = !(await branchesOf(cloneId)).some((b) => b.name === '001-x')
      return gone && (await featuresOf(cloneId)).length === 0 ? true : undefined
    }, 'branch 001-x to disappear')
  })

  it('never reports a branch under a private prefix', async () => {
    const { repo, cloneId } = await connectedClone()
    expect((await repo.spechub(['private', 'add', 'scratch/'])).status).toBe(0)
    repo.git('checkout', '-q', '-b', 'scratch/y')
    repo.write('specs/002-y/spec.md', SPEC)
    repo.commit(['specs/002-y/spec.md'], 'private spec')
    // a public branch too, so we know reports are flowing
    repo.git('checkout', '-q', '-b', '003-pub', 'main')
    repo.write('specs/003-pub/spec.md', SPEC)
    repo.commit(['specs/003-pub/spec.md'], 'public spec')
    expect((await repo.spechub(['report', '--quiet'])).status).toBe(0)

    await waitFor(() => featureRow(cloneId, '003-pub', '003-pub'), 'public feature')
    const branches = await branchesOf(cloneId)
    expect(branches.map((b) => b.name)).not.toContain('scratch/y')
    const features = await featuresOf(cloneId)
    expect(features.filter((f) => f.branch === 'scratch/y')).toEqual([])
    expect(features.map((f) => f.dir)).toEqual(['003-pub'])
  })

  it('commits silently while the hub is down and catches up once it is back', async () => {
    const { repo, cloneId } = await connectedClone()
    const port = hub.port
    await stopHub(hub)
    try {
      repo.git('checkout', '-q', '-b', '003-z')
      repo.write('specs/003-z/spec.md', SPEC)
      const down = repo.commit(['specs/003-z/spec.md'], 'spec while hub is down')
      expect(down.stderr).toBe('')
      expect(down.stdout).not.toMatch(/spec-hub|unreachable/i)
      expect(await featuresOf(cloneId)).toEqual([])
    } finally {
      hub = await startHub(port)
    }

    repo.write('specs/003-z/plan.md', '# Plan\n')
    const up = repo.commit(['specs/003-z/plan.md'], 'plan with hub back')
    expect(up.stderr).toBe('')

    const f = await waitFor(async () => {
      const row = await featureRow(cloneId, '003-z', '003-z')
      return row?.planOid ? row : undefined
    }, 'feature 003-z with both commits')
    expect(f.specOid).toBe(repo.git('rev-parse', 'HEAD:specs/003-z/spec.md').trim())
    expect(f.planOid).toBe(repo.git('rev-parse', 'HEAD:specs/003-z/plan.md').trim())
    expect(existsSync(join(repo.commonDir(), 'spec-hub', 'error'))).toBe(false)
  })

  it('shows a revoked token notice once a day', async () => {
    const { repo, token } = await connectedClone()
    await db.delete(apikey).where(eq(apikey.id, token.id))
    const state = join(repo.commonDir(), 'spec-hub')

    expect(repo.spechubSync(['hook', 'post-commit']).stderr).toBe('')
    await waitFor(async () => (existsSync(join(state, 'error')) ? true : undefined), 'recorded error')

    const first = repo.spechubSync(['hook', 'post-commit'])
    const lines = first.stderr.split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^spec-hub: the hub rejected your token/)
    expect(first.stdout).toBe('')

    expect(repo.spechubSync(['hook', 'post-commit']).stderr).toBe('')

    writeFileSync(join(state, 'error-shown'), `${localDate(-1)}\n`)
    const again = repo
      .spechubSync(['hook', 'post-commit'])
      .stderr.split('\n')
      .filter((l) => l !== '')
    expect(again).toHaveLength(1)
    expect(again[0]).toMatch(/^spec-hub: /)
  })

  it('works with team-managed hooks and leaves the team pre-push hook running', async () => {
    seq++
    const u = await createUser(`dev${seq}`)
    const p = await createProject(`proj${seq}`)
    await addMember(p, u)
    const token = await createToken(u)
    const sb = new Sandbox()
    const repo = sb.repo({ hubPort: hub.port, project: p.slug })
    const marker = join(sb.root, 'pre-push-ran')
    repo.git('config', 'core.hooksPath', '.githooks')
    repo.write('.githooks/pre-push', `#!/bin/sh\ntouch '${marker}'\n`)
    sb.run(repo.dir, 'chmod', ['+x', '.githooks/pre-push'])

    expect((await repo.spechub(['hooks', '.githooks'])).status).toBe(0)
    const connect = await repo.connect(token.key)
    expect(connect.stdout).not.toContain('missing the spec-hub line')
    const cloneId = repo.cloneId()

    repo.git('checkout', '-q', '-b', '005-t')
    repo.write('specs/005-t/spec.md', SPEC)
    repo.commit(['specs/005-t/spec.md'], 'team hooks')
    await waitFor(() => featureRow(cloneId, '005-t', '005-t'), 'feature from team hooks')

    repo.git('push', '-q', '-u', 'origin', '005-t')
    expect(existsSync(marker)).toBe(true)
    expect((await repo.spechub(['report', '--quiet'])).status).toBe(0)
    await waitFor(
      async () => ((await branchesOf(cloneId)).find((b) => b.name === '005-t')?.pushed ? true : undefined),
      'pushed branch',
    )
  })

  it('hooks with an unset core.hooksPath says there is nothing to install instead of printing usage', async () => {
    const sb = new Sandbox()
    const repo = sb.repo({ hubPort: hub.port, project: 'unused' })
    const r = await repo.spechub(['hooks', ''])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('does not set core.hooksPath')
    expect(r.stderr).not.toContain('usage:')
    expect(existsSync(join(repo.dir, '.git/hooks/post-commit'))).toBe(false)
  })

  it('installs into .husky (not husky 9 generated .husky/_) and runs before a hook that ends in exec', async () => {
    const { repo, sb, token, cloneId } = await connectedClone()
    // husky 9: core.hooksPath=.husky/_ holds ignored stubs that run .husky/<hook> through h
    repo.git('config', 'core.hooksPath', '.husky/_')
    repo.write('.husky/_/.gitignore', '*\n')
    repo.write(
      '.husky/_/h',
      '#!/bin/sh\ns="$(dirname "$(dirname "$0")")/$(basename "$0")"\n[ -f "$s" ] || exit 0\nsh -e "$s" "$@"\n',
    )
    for (const e of ['post-commit', 'post-checkout', 'post-merge', 'post-rewrite']) {
      repo.write(`.husky/_/${e}`, '#!/bin/sh\n. "$(dirname "$0")/h"\n')
      sb.run(repo.dir, 'chmod', ['+x', `.husky/_/${e}`])
    }
    const marker = join(sb.root, 'team-hook-ran')
    repo.write('.husky/post-commit', `#!/bin/sh\ntouch '${marker}'\nexec true\n`)

    const hooks = await repo.spechub(['hooks', repo.git('config', 'core.hooksPath').trim()])
    expect(hooks.status).toBe(0)
    expect(readFileSync(join(repo.dir, '.husky/post-commit'), 'utf8')).toMatch(
      /^#!\/bin\/sh\n# spec-hub\n.*spec-hub hook post-commit.*\ntouch /,
    )
    expect(readFileSync(join(repo.dir, '.husky/_/post-commit'), 'utf8')).not.toContain('spec-hub')
    expect((await repo.connect(token.key)).stdout).not.toContain('missing the spec-hub line')

    repo.git('checkout', '-q', '-b', '006-h')
    repo.write('specs/006-h/spec.md', SPEC)
    repo.commit(['specs/006-h/spec.md'], 'husky hooks')
    expect(existsSync(marker)).toBe(true)
    await waitFor(() => featureRow(cloneId, '006-h', '006-h'), 'feature from husky hooks')
  })

  it('reports only what the branch changed, not what main changed since (FR-012)', async () => {
    const { repo, cloneId } = await connectedClone({ initialFiles: { 'specs/001-a/spec.md': SPEC } })
    repo.git('branch', '002-b')
    repo.write('specs/001-a/spec.md', `${SPEC}\nChanged on main.\n`)
    repo.commit(['specs/001-a/spec.md'], 'main moves on')
    repo.git('push', '-q', 'origin', 'main')

    repo.git('checkout', '-q', '002-b')
    repo.write('specs/002-b/spec.md', SPEC)
    repo.commit(['specs/002-b/spec.md'], 'feature b')

    await waitFor(() => featureRow(cloneId, '002-b', '002-b'), 'feature 002-b')
    const dirs = (await featuresOf(cloneId)).filter((f) => f.branch === '002-b').map((f) => f.dir)
    expect(dirs).toEqual(['002-b'])

    const manifest = JSON.parse((await repo.spechub(['report', '--print-manifest'])).stdout)
    const b = manifest.branches.find((x: { name: string }) => x.name === '002-b')
    expect(b.features.map((f: { dir: string }) => f.dir)).toEqual(['002-b'])
  })

  it('disconnect restores the clone exactly', async () => {
    seq++
    const u = await createUser(`dev${seq}`)
    const p = await createProject(`proj${seq}`)
    await addMember(p, u)
    const token = await createToken(u)
    const sb = new Sandbox()
    const repo = sb.repo({ hubPort: hub.port, project: p.slug })
    const hooksDir = join(repo.commonDir(), 'hooks')
    const configBefore = repo.git('config', '--list', '--local')
    const hooksBefore = hooksSnapshot(hooksDir)

    await repo.connect(token.key)
    expect((await repo.spechub(['private', 'add', 'scratch/'])).status).toBe(0)
    expect(hooksSnapshot(hooksDir)).not.toEqual(hooksBefore)
    expect((await repo.spechub(['disconnect'])).status).toBe(0)

    expect(repo.git('config', '--list', '--local')).toBe(configBefore)
    expect(hooksSnapshot(hooksDir)).toEqual(hooksBefore)
    expect(existsSync(join(repo.commonDir(), 'spec-hub'))).toBe(false)
  })

  it('mcp writes a .mcp.json whose headersHelper authenticates the agent to the project', async () => {
    const { repo, sb, project } = await connectedClone()

    const created = await repo.spechub(['mcp'])
    expect(created.status).toBe(0)
    const server = JSON.parse(readFileSync(join(repo.dir, '.mcp.json'), 'utf8')).mcpServers['spec-hub']
    expect(server.url).toBe(`http://127.0.0.1:${hub.port}/mcp/${project.slug}`)
    // what someone configuring another agent by hand needs
    expect(created.stdout).toContain(`URL:     ${server.url} (streamable HTTP)`)
    expect(created.stdout).toContain('Authorization: Bearer <your spec-hub token>')
    expect(created.stdout).toContain(`http://127.0.0.1:${hub.port}/tokens`)
    expect(created.stdout).toContain(`CLAUDE_CODE_MCP_SERVER_URL=${server.url} sh `)

    // as Claude Code runs it: through a shell, from the project directory
    const helper = await sb.runAsync(repo.dir, 'sh', ['-c', server.headersHelper], {
      env: { CLAUDE_CODE_MCP_SERVER_URL: server.url },
    })
    expect(helper.status).toBe(0)
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: JSON.parse(helper.stdout) },
      }),
    )
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('board')
    await client.close()

    const again = await repo.spechub(['mcp'])
    expect(again.status).toBe(0)
    expect(again.stdout).toContain('already has')
    expect(again.stdout).toContain(`URL:     ${server.url}`)
  })

  it('status reports the agent setup: no server, other address, no token, ready', async () => {
    const { repo, sb, project } = await connectedClone()
    const agent = async () =>
      (await repo.spechub(['status'])).stdout.split('\n').find((l) => l.startsWith('Agent:')) ?? ''

    expect(await agent()).toContain('no spec-hub server in .mcp.json')

    expect((await repo.spechub(['mcp'])).status).toBe(0)
    expect(await agent()).toContain('ready')

    const path = join(repo.dir, '.mcp.json')
    const good = readFileSync(path, 'utf8')
    writeFileSync(path, good.replace(`/mcp/${project.slug}`, '/mcp/other'))
    expect(await agent()).toContain('another address')
    writeFileSync(path, good)

    rmSync(join(sb.root, 'xdg', 'spec-hub', 'credentials'))
    expect(await agent()).toContain('no token yet')
  })

  it('mcp prints the entry instead of touching an existing .mcp.json', async () => {
    const { repo } = await connectedClone()
    const existing = '{\n  "mcpServers": {\n    "other": { "type": "stdio", "command": "x" }\n  }\n}\n'
    repo.write('.mcp.json', existing)

    const r = await repo.spechub(['mcp'])
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(
      '"headersHelper": "sh .specify/extensions/spec-hub/scripts/spec-hub mcp-headers"',
    )
    expect(r.stderr).toContain('To set up another agent yourself:')
    expect(readFileSync(join(repo.dir, '.mcp.json'), 'utf8')).toBe(existing)
  })

  it('mcp-headers tells the developer to connect when there is no token', async () => {
    seq++
    const p = await createProject(`proj${seq}`)
    const repo = new Sandbox().repo({ hubPort: hub.port, project: p.slug })

    const r = await repo.spechub(['mcp-headers'], {
      env: { CLAUDE_CODE_MCP_SERVER_URL: `http://127.0.0.1:${hub.port}/mcp/${p.slug}` },
    })
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('connect')
  })

  it('mcp-headers never sends the token to a url other than the configured hub', async () => {
    const { repo, token } = await connectedClone()

    for (const env of [
      { CLAUDE_CODE_MCP_SERVER_URL: 'https://evil.example/mcp/x' },
      { CLAUDE_CODE_MCP_SERVER_URL: '' },
    ]) {
      const r = await repo.spechub(['mcp-headers'], { env })
      expect(r.status).toBe(1)
      expect(r.stdout).toBe('')
      expect(r.stderr).not.toContain(token.key)
      expect(r.stderr).toContain('refusing')
    }
  })
})

describe('default branch listing (finished features)', () => {
  const ADDED = Math.floor(Date.now() / 1000) - 20 * 86_400 // the 003-merged branch commit
  const MERGED = ADDED + 10 * 86_400 // its merge into main

  /**
   * main gets 001-full (spec, plan, tasks), 002-spec-only and 003-merged (through a --no-ff merge,
   * back-dated), pushed. Hooks are off while building, so no background report races the push.
   */
  function buildMain(repo: Repo) {
    const git = (args: string[], env?: NodeJS.ProcessEnv) => {
      const r = repo.sb.run(repo.dir, 'git', ['-c', 'core.hooksPath=/dev/null', ...args], env ? { env } : {})
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
    }
    const at = (t: number) => ({ GIT_AUTHOR_DATE: `${t} +0000`, GIT_COMMITTER_DATE: `${t} +0000` })
    repo.write('specs/001-full/spec.md', `${SPEC}\nfull\n`)
    repo.write('specs/001-full/plan.md', '# Plan\n\nfull\n')
    repo.write('specs/001-full/tasks.md', '# Tasks\n\n- [ ] T001 full\n')
    repo.write('specs/002-spec-only/spec.md', `${SPEC}\nspec only\n`)
    git(['add', 'specs'])
    git(['commit', '-q', '-m', 'two features'])
    git(['checkout', '-q', '-b', '003-merged'])
    repo.write('specs/003-merged/spec.md', `${SPEC}\nmerged\n`)
    git(['add', 'specs'])
    git(['commit', '-q', '-m', 'merged feature'], at(ADDED))
    git(['checkout', '-q', 'main'])
    git(['merge', '-q', '--no-ff', '-m', 'merge 003-merged', '003-merged'], at(MERGED))
    git(['branch', '-q', '-D', '003-merged'])
    git(['push', '-q', 'origin', 'main'])
  }

  type DefaultFeature = {
    dir: string
    addedAt: number
    lastChangeAt: number
    author: { name: string; email: string } | null
    docs: Record<'spec' | 'plan' | 'tasks', { oid: string; size: number } | null>
    extra?: { name: string; oid: string; size: number }[]
  }
  const printDefault = async (repo: Repo) => {
    const r = await repo.spechub(['report', '--print-manifest'])
    expect(r).toMatchObject({ status: 0, stderr: '' })
    return JSON.parse(r.stdout).default as { tip: string; dirs: string[]; features?: DefaultFeature[] }
  }
  const blob = (repo: Repo, path: string) => repo.git('rev-parse', `origin/main:${path}`).trim()

  it('lists every feature on the default branch with its docs, owner and merge time', async () => {
    const { repo, project: p } = await connectedClone()
    buildMain(repo)
    await forgetTips(p.id)

    const features = (await printDefault(repo)).features!
    expect(features.map((f) => f.dir)).toEqual(['001-full', '002-spec-only', '003-merged'])
    const [full, specOnly, merged] = features as [DefaultFeature, DefaultFeature, DefaultFeature]
    expect(full.docs).toEqual({
      spec: { oid: blob(repo, 'specs/001-full/spec.md'), size: `${SPEC}\nfull\n`.length },
      plan: { oid: blob(repo, 'specs/001-full/plan.md'), size: '# Plan\n\nfull\n'.length },
      tasks: { oid: blob(repo, 'specs/001-full/tasks.md'), size: '# Tasks\n\n- [ ] T001 full\n'.length },
    })
    expect(specOnly.docs).toEqual({
      spec: { oid: blob(repo, 'specs/002-spec-only/spec.md'), size: expect.any(Number) },
      plan: null,
      tasks: null,
    })
    expect(merged.docs.spec?.oid).toBe(blob(repo, 'specs/003-merged/spec.md'))
    for (const f of features) expect(f.author).toEqual({ name: 'Test Dev', email: 'dev@example.test' })

    // a merge commit is credited with what it brought in: added when it landed on main
    expect(repo.git('log', '-1', '--format=%ct', 'origin/main').trim()).toBe(String(MERGED))
    expect(merged).toMatchObject({ addedAt: MERGED, lastChangeAt: MERGED })
    expect(full.addedAt).toBe(full.lastChangeAt)
    expect(full.addedAt).toBeGreaterThan(MERGED - 86_400 * 10)
  })

  it('uploads the default branch documents with a real report, and the commit stays silent', async () => {
    const { repo, cloneId, project: p } = await connectedClone()
    buildMain(repo)
    await forgetTips(p.id)
    const oids = [
      'specs/001-full/spec.md',
      'specs/001-full/plan.md',
      'specs/001-full/tasks.md',
      'specs/002-spec-only/spec.md',
      'specs/003-merged/spec.md',
    ].map((p) => blob(repo, p))

    repo.git('checkout', '-q', '-b', '004-new')
    repo.write('specs/004-new/spec.md', SPEC)
    const out = repo.commit(['specs/004-new/spec.md'], 'new feature')
    expect(out.stderr).toBe('')
    expect(out.stdout).not.toContain('spec-hub')

    await waitFor(() => featureRow(cloneId, '004-new', '004-new'), 'feature 004-new')
    await waitFor(async () => {
      const rows = await db.select({ oid: document.oid }).from(document).where(inArray(document.oid, oids))
      return new Set(rows.map((r) => r.oid)).size === oids.length ? true : undefined
    }, 'default branch documents')
  })

  it('leaves the listing out while the hub already has the default branch tip', async () => {
    const { repo, project: p } = await connectedClone()
    buildMain(repo)
    await forgetTips(p.id)
    expect((await printDefault(repo)).features).toHaveLength(3)

    const tip = repo.git('rev-parse', 'origin/main').trim()
    await db.update(project).set({ finishedTip: tip, finishedTipAt: new Date() }).where(eq(project.id, p.id))
    const unchanged = await printDefault(repo)
    expect(unchanged.tip).toBe(tip)
    expect(unchanged.dirs).toEqual(['001-full', '002-spec-only', '003-merged'])
    expect(unchanged).not.toHaveProperty('features')
  })

  // ---- main moves, lagging clones, older reporters (quickstart 3, 4, 5)

  const landedOf = (projectId: string) =>
    db.select().from(landedFeature).where(eq(landedFeature.projectId, projectId)).orderBy(landedFeature.dir)
  const projectRow = async (id: string) => (await db.select().from(project).where(eq(project.id, id)))[0]!
  /**
   * connect already reported the initial commit (tip time: now), and buildMain's tip is back-dated,
   * so the hub would ignore its listing as older: forget the tips first.
   */
  const forgetTips = (projectId: string) =>
    db
      .update(project)
      .set({ defaultTip: null, defaultTipAt: null, finishedTip: null, finishedTipAt: null })
      .where(eq(project.id, projectId))
  /** Rows with every fact stored, so a later change to them is visible. */
  const storedListing = (projectId: string) =>
    waitFor(async () => {
      const rows = await landedOf(projectId)
      return rows.length === 3 && rows.every((r) => r.specOid) ? rows : undefined
    }, 'stored listing')
  /** git with the clone's hooks off, so no background report races what the test does next. */
  const quiet = (repo: Repo, args: string[], env?: NodeJS.ProcessEnv) => {
    const r = repo.sb.run(repo.dir, 'git', ['-c', 'core.hooksPath=/dev/null', ...args], env ? { env } : {})
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  }

  it('follows main: an edited spec, a renamed folder and a removed folder reach the hub', async () => {
    const { repo, project: p } = await connectedClone()
    buildMain(repo)
    await forgetTips(p.id)
    expect((await repo.spechub(['report', '--quiet'])).status).toBe(0)
    await storedListing(p.id)

    // commit times have 1 s resolution: put the new tip clearly after the stored one
    const later = String(Math.floor(Date.now() / 1000) + 60)
    const at = { GIT_AUTHOR_DATE: `${later} +0000`, GIT_COMMITTER_DATE: `${later} +0000` }
    repo.write('specs/001-full/spec.md', `${SPEC}\nfull, edited on main\n`)
    quiet(repo, ['add', 'specs'])
    quiet(repo, ['mv', 'specs/002-spec-only', 'specs/005-renamed'])
    quiet(repo, ['rm', '-q', '-r', 'specs/003-merged'])
    quiet(repo, ['commit', '-q', '-m', 'main moves'], at)
    quiet(repo, ['push', '-q', 'origin', 'main'])
    expect((await repo.spechub(['report', '--quiet'])).status).toBe(0)

    const edited = blob(repo, 'specs/001-full/spec.md')
    const rows = await waitFor(async () => {
      const r = await landedOf(p.id)
      return r.find((x) => x.dir === '001-full')?.specOid === edited ? r : undefined
    }, 'main listing')
    expect(rows.map((r) => r.dir)).toEqual(['001-full', '005-renamed'])
    expect(rows.find((r) => r.dir === '005-renamed')?.specOid).toBe(blob(repo, 'specs/005-renamed/spec.md'))
  })

  it('a second commit after a stored listing sends no features and uploads nothing', async () => {
    const { repo, project: p } = await connectedClone()
    buildMain(repo)
    await forgetTips(p.id)
    expect((await repo.spechub(['report', '--quiet'])).status).toBe(0)
    await storedListing(p.id)
    // observed through the document table (the in-process hub's PUT /blobs/ requests are not counted)
    const documents = async () => (await db.select({ oid: document.oid }).from(document)).length
    const before = await documents()

    quiet(repo, ['checkout', '-q', '-b', 'tweak'])
    repo.write('README.md', '# test\n\nchanged\n')
    quiet(repo, ['-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-q', '-am', 'readme'])
    expect(await printDefault(repo)).not.toHaveProperty('features')
    expect((await repo.spechub(['report', '--quiet'])).status).toBe(0)
    expect(await documents()).toBe(before)
  })

  it('GET /config carries finishedTipAt in Unix seconds, null before any listing', async () => {
    const { project: p, token } = await connectedClone()
    const config = async () =>
      (await (
        await fetch(`http://127.0.0.1:${hub.port}/api/r/${p.slug}/config`, {
          headers: { Authorization: `Bearer ${token.key}` },
        })
      ).json()) as { finishedTipAt: number | null }
    await forgetTips(p.id)
    expect((await config()).finishedTipAt).toBeNull()
    await db
      .update(project)
      .set({ finishedTipAt: new Date(1_700_000_000_999) })
      .where(eq(project.id, p.id))
    expect((await config()).finishedTipAt).toBe(1_700_000_000)
  })

  it('a clone that lacks the hub tip commit but is not newer than the hub sends no listing', async () => {
    const { sb, repo, project: p, token } = await connectedClone()
    buildMain(repo)
    await forgetTips(p.id)

    // a second clone of the same origin, as another member would have it
    sb.git(sb.root, 'clone', '-q', join(sb.root, 'clone-origin.git'), 'second')
    const second = new Repo(sb, join(sb.root, 'second'))
    await second.connect(token.key)
    await db
      .update(project)
      .set({ finishedTip: '1'.repeat(40), finishedTipAt: new Date() })
      .where(eq(project.id, p.id))
    expect(await printDefault(second)).not.toHaveProperty('features')
  })

  it('a shallow clone sends no listing even when the hub has none', async () => {
    const { sb, project: p, token } = await connectedClone()
    sb.git(sb.root, 'clone', '-q', '--depth', '1', `file://${join(sb.root, 'clone-origin.git')}`, 'shallow')
    const shallow = new Repo(sb, join(sb.root, 'shallow'))
    expect(shallow.git('rev-parse', '--is-shallow-repository').trim()).toBe('true')
    await shallow.connect(token.key)
    await forgetTips(p.id)
    expect(await printDefault(shallow)).not.toHaveProperty('features')
  })

  it('a manifest without features, as an older reporter sends it, changes no finished feature', async () => {
    const { repo, project: p, token } = await connectedClone()
    buildMain(repo)
    await forgetTips(p.id)
    expect((await repo.spechub(['report', '--quiet'])).status).toBe(0)
    const before = await storedListing(p.id)
    const stored = await projectRow(p.id)

    // the hub has the tip now, so the reporter leaves the listing out
    const manifest = JSON.parse((await repo.spechub(['report', '--print-manifest'])).stdout)
    expect(manifest.default).not.toHaveProperty('features')
    manifest.cloneId = randomUUID()
    manifest.generatedAt = Date.now()
    manifest.default.tipAt += 60
    const res = await fetch(`http://127.0.0.1:${hub.port}/api/r/${p.slug}/reports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(manifest),
    })
    expect(res.status).toBe(200)

    const after = await projectRow(p.id)
    expect(after.defaultTipAt!.getTime()).toBe(stored.defaultTipAt!.getTime() + 60_000) // it was applied
    expect(after.finishedTipAt).toEqual(stored.finishedTipAt)
    expect(await landedOf(p.id)).toEqual(before)
  })

  // ---- extra documents (FR-014–FR-016)

  const PREVIEW = '# Preview\n\nWhat it looks like.\n'
  /** Adds a documents line to the work tree's config (read by every report, hooks included). */
  const setDocuments = (repo: Repo, value: string) =>
    writeFileSync(
      join(repo.dir, CONFIG),
      `${readFileSync(join(repo.dir, CONFIG), 'utf8')}documents: ${value}\n`,
    )
  type Manifest = {
    default: { features?: DefaultFeature[] }
    branches: { name: string; features: { dir: string; extra?: DefaultFeature['extra'] }[] }[]
  }
  const printManifest = async (repo: Repo) => {
    const r = await repo.spechub(['report', '--print-manifest'])
    expect(r).toMatchObject({ status: 0, stderr: '' })
    return { text: r.stdout, manifest: JSON.parse(r.stdout) as Manifest }
  }
  const branchFeature = (m: Manifest, branch: string, dir: string) =>
    m.branches.find((b) => b.name === branch)?.features.find((f) => f.dir === dir)

  it('reports and uploads a configured extra document of a branch feature', async () => {
    const { repo, cloneId } = await connectedClone()
    setDocuments(repo, 'preview.md')
    repo.git('checkout', '-q', '-b', '007-x')
    repo.write('specs/007-x/spec.md', SPEC)
    repo.write('specs/007-x/preview.md', PREVIEW)
    repo.write('specs/007-x/notes.md', 'not configured\n')
    repo.write('specs/007-x/sub/preview.md', 'not top level\n')
    repo.commit(['specs/007-x'], 'feature with a preview')
    const oid = repo.git('rev-parse', 'HEAD:specs/007-x/preview.md').trim()
    const extra = [{ name: 'preview.md', oid, size: PREVIEW.length }]

    expect(branchFeature((await printManifest(repo)).manifest, '007-x', '007-x')?.extra).toEqual(extra)
    expect((await repo.spechub(['report', '--quiet'])).status).toBe(0)
    const row = await waitFor(async () => {
      const f = await featureRow(cloneId, '007-x', '007-x')
      return f?.extraDocs.length ? f : undefined
    }, 'feature 007-x with its extra document')
    expect(row.extraDocs).toEqual(extra)
    await waitFor(
      async () => ((await db.select().from(document).where(eq(document.oid, oid))).length ? true : undefined),
      'uploaded preview.md',
    )
  })

  it('reports a configured extra document of a default branch feature', async () => {
    const { repo, project: p } = await connectedClone()
    setDocuments(repo, 'preview.md')
    repo.write('specs/001-full/preview.md', PREVIEW)
    buildMain(repo)
    await forgetTips(p.id)

    const features = (await printDefault(repo)).features!
    expect(features.find((f) => f.dir === '001-full')?.extra).toEqual([
      { name: 'preview.md', oid: blob(repo, 'specs/001-full/preview.md'), size: PREVIEW.length },
    ])
    for (const f of features.filter((x) => x.dir !== '001-full')) expect(f).not.toHaveProperty('extra')
  })

  it('without the documents key no feature carries extra documents', async () => {
    const { repo, project: p } = await connectedClone()
    repo.write('specs/001-full/preview.md', PREVIEW)
    buildMain(repo)
    await forgetTips(p.id)
    // hooks off: a background report would store the listing and drop it from the next manifest
    quiet(repo, ['checkout', '-q', '-b', '008-y'])
    repo.write('specs/008-y/spec.md', SPEC)
    repo.write('specs/008-y/preview.md', PREVIEW)
    quiet(repo, ['add', 'specs'])
    quiet(repo, ['commit', '-q', '-m', 'feature with a preview'])

    const { text, manifest } = await printManifest(repo)
    expect(manifest.default.features).toHaveLength(3)
    expect(branchFeature(manifest, '008-y', '008-y')).toBeDefined()
    expect(text).not.toContain('"extra"')
  })

  it('ignores invalid and reserved names in the documents key', async () => {
    const { repo } = await connectedClone()
    setDocuments(repo, '../x.md spec.md preview.md')
    repo.git('checkout', '-q', '-b', '009-z')
    repo.write('specs/009-z/spec.md', SPEC)
    repo.write('specs/009-z/preview.md', PREVIEW)
    repo.write('specs/x.md', 'outside the feature folder\n')
    repo.commit(['specs'], 'feature with a preview')

    const extra = branchFeature((await printManifest(repo)).manifest, '009-z', '009-z')?.extra
    expect(extra?.map((e) => e.name)).toEqual(['preview.md'])
  })
})

describe('carry check by content (FR-014 of 004)', () => {
  /** git with hooks off, so no background report races the history being built. */
  const quiet = (repo: Repo, ...args: string[]) => {
    const r = repo.sb.run(repo.dir, 'git', ['-c', 'core.hooksPath=/dev/null', ...args])
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
    return r.stdout
  }
  const commitAll = (repo: Repo, message: string) => {
    quiet(repo, 'add', '-A', 'specs')
    quiet(repo, 'commit', '-q', '-m', message)
  }
  const carried = async (repo: Repo, branch: string) => {
    const r = await repo.spechub(['report', '--print-manifest'])
    expect(r).toMatchObject({ status: 0, stderr: '' })
    const m = JSON.parse(r.stdout) as { branches: { name: string; features: { dir: string }[] }[] }
    return m.branches.find((b) => b.name === branch)?.features.map((f) => f.dir)
  }

  it('a deploy branch that takes an older main tree carries nothing', async () => {
    const { repo } = await connectedClone()
    quiet(repo, 'branch', 'deploy')
    repo.write('specs/001-a/spec.md', `${SPEC}\nv1\n`)
    commitAll(repo, 'add 001')
    repo.write('specs/001-a/spec.md', `${SPEC}\nv2\n`)
    commitAll(repo, 'edit 001')
    const old = quiet(repo, 'rev-parse', 'HEAD').trim()
    repo.write('specs/001-a/spec.md', `${SPEC}\nv3\n`)
    commitAll(repo, 'edit 001 again')
    quiet(repo, 'push', '-q', 'origin', 'main')

    // "take main's tree at <old>": one commit, not a merge, so no main commit has its patch
    quiet(repo, 'checkout', '-q', 'deploy')
    quiet(repo, 'checkout', old, '--', '.')
    quiet(repo, 'commit', '-q', '-m', `take main's tree at ${old}`)
    expect(quiet(repo, 'show', 'deploy:specs/001-a/spec.md')).toBe(`${SPEC}\nv2\n`)
    expect(await carried(repo, 'deploy')).toEqual([])
  })

  it('a branch kept after its squash merge carries nothing, even after main edits the spec', async () => {
    const { repo } = await connectedClone()
    quiet(repo, 'checkout', '-q', '-b', '002-b')
    repo.write('specs/002-b/spec.md', `${SPEC}\nv1\n`)
    commitAll(repo, 'spec')
    repo.write('specs/002-b/spec.md', `${SPEC}\nv1, reviewed\n`)
    commitAll(repo, 'review')
    quiet(repo, 'checkout', '-q', 'main')
    quiet(repo, 'merge', '-q', '--squash', '002-b')
    quiet(repo, 'commit', '-q', '-m', '002-b (#1)')
    repo.write('specs/002-b/spec.md', `${SPEC}\nv1, reviewed\n\n**Status**: Shipped\n`)
    commitAll(repo, 'status')
    quiet(repo, 'push', '-q', 'origin', 'main')
    expect(await carried(repo, '002-b')).toEqual([])
  })

  it('a branch kept after its squash merge carries nothing once main renamed the folder', async () => {
    const { repo } = await connectedClone()
    quiet(repo, 'checkout', '-q', '-b', '060-sq')
    repo.write('specs/060-sq/spec.md', `${SPEC}\nv1\n`)
    commitAll(repo, 'spec')
    repo.write('specs/060-sq/spec.md', `${SPEC}\nv1, reviewed\n`)
    commitAll(repo, 'review')
    quiet(repo, 'checkout', '-q', 'main')
    quiet(repo, 'merge', '-q', '--squash', '060-sq')
    quiet(repo, 'commit', '-q', '-m', '060-sq (#1)')
    quiet(repo, 'mv', 'specs/060-sq', 'specs/061-sq')
    quiet(repo, 'commit', '-q', '-m', 'renumber 060 to 061')
    quiet(repo, 'push', '-q', 'origin', 'main')
    quiet(repo, 'checkout', '-q', '-b', '062-new')
    repo.write('specs/062-new/spec.md', SPEC)
    commitAll(repo, 'brand-new folder')
    expect(await carried(repo, '060-sq')).toEqual([])
    expect(await carried(repo, '062-new')).toEqual(['062-new'])
  })

  it('a branch with new text for a landed feature carries it', async () => {
    const { repo } = await connectedClone({ initialFiles: { 'specs/001-a/spec.md': SPEC } })
    quiet(repo, 'checkout', '-q', '-b', '003-c')
    repo.write('specs/001-a/spec.md', `${SPEC}\nNew requirement.\n`)
    commitAll(repo, 'change landed 001')
    expect(await carried(repo, '003-c')).toEqual(['001-a'])
  })

  it('new text in a configured extra document alone carries a landed feature', async () => {
    const { repo } = await connectedClone({
      initialFiles: { 'specs/001-a/spec.md': SPEC, 'specs/001-a/preview.md': '# Preview\n' },
    })
    writeFileSync(
      join(repo.dir, CONFIG),
      `${readFileSync(join(repo.dir, CONFIG), 'utf8')}documents: preview.md\n`,
    )
    quiet(repo, 'checkout', '-q', '-b', '004-d')
    repo.write('specs/001-a/preview.md', '# Preview\n\nNew screen.\n')
    commitAll(repo, 'preview for 001')
    expect(await carried(repo, '004-d')).toEqual(['001-a'])
  })
})

describe('share pushed branches (004)', () => {
  type Manifest = {
    branches: { name: string; tip: string; pushed: boolean; remote?: true; features: { dir: string }[] }[]
  }
  const print = async (repo: Repo) => {
    const r = await repo.spechub(['report', '--print-manifest'])
    expect(r).toMatchObject({ status: 0, stderr: '' })
    return { text: r.stdout, manifest: JSON.parse(r.stdout) as Manifest }
  }
  const named = (m: Manifest, name: string) => m.branches.filter((b) => b.name === name)
  const share = (projectId: string) =>
    db.update(project).set({ sharePushedBranches: true }).where(eq(project.id, projectId))
  const cacheFile = (repo: Repo) => join(repo.commonDir(), 'spec-hub', 'remote-cache')

  /** A teammate's clone of the same origin (never connected), committing as Anders Mate. */
  function teammate(sb: Sandbox): Repo {
    const dir = join(sb.root, 'mate')
    sb.git(sb.root, 'clone', '-q', join(sb.root, 'clone-origin.git'), dir)
    sb.git(dir, 'config', 'user.name', 'Anders Mate')
    sb.git(dir, 'config', 'user.email', 'anders@example.test')
    return new Repo(sb, dir)
  }

  /** The teammate commits `text` as specs/<dir>/spec.md on `branch` (new from main unless it exists) and pushes. */
  function push(mate: Repo, branch: string, dir: string, text = SPEC, env: NodeJS.ProcessEnv = {}): string {
    const exists =
      mate.sb.run(mate.dir, 'git', ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]).status === 0
    mate.git('checkout', '-q', ...(exists ? [branch] : ['-b', branch, 'origin/main']))
    mate.write(`specs/${dir}/spec.md`, text)
    mate.git('add', 'specs')
    const r = mate.sb.run(mate.dir, 'git', ['commit', '-q', '-m', `spec ${dir}`], { env })
    if (r.status !== 0) throw new Error(`commit failed: ${r.stderr}`)
    mate.git('push', '-q', 'origin', branch)
    return mate.git('rev-parse', 'HEAD').trim()
  }

  /** git in the connected clone with hooks off, so no background report races the test. */
  const quiet = (repo: Repo, ...args: string[]) => {
    const r = repo.sb.run(repo.dir, 'git', ['-c', 'core.hooksPath=/dev/null', ...args])
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
    return r.stdout
  }

  it('with the option off, a teammate’s pushed branch is not reported and no cache is written', async () => {
    const { sb, repo } = await connectedClone()
    push(teammate(sb), '020-mate', '020-mate')
    quiet(repo, 'fetch', '-q')

    const { text, manifest } = await print(repo)
    expect(named(manifest, '020-mate')).toEqual([])
    expect(text).not.toContain('"remote"')
    expect(existsSync(cacheFile(repo))).toBe(false)
  })

  it('with the option on, reports it as remote, silently, owned by its author on the board', async () => {
    const { sb, repo, project: p, cloneId } = await connectedClone()
    await share(p.id)
    const tip = push(teammate(sb), '020-mate', '020-mate')
    quiet(repo, 'fetch', '-q')

    const { manifest } = await print(repo)
    expect(named(manifest, '020-mate')).toMatchObject([
      { tip, pushed: true, remote: true, features: [{ dir: '020-mate', author: { name: 'Anders Mate' } }] },
    ])
    for (const b of manifest.branches.filter((x) => x.name !== '020-mate'))
      expect(b).not.toHaveProperty('remote')

    // a commit in the connected clone: hooks fire, nothing printed, the remote branch is stored
    repo.write('notes.txt', 'x\n')
    const out = repo.commit(['notes.txt'], 'notes')
    expect(out.stdout + out.stderr).not.toContain('spec-hub')
    expect(out.stderr).toBe('')
    const row = await waitFor(
      async () => (await branchesOf(cloneId)).find((b) => b.name === '020-mate'),
      'remote branch 020-mate',
    )
    expect(row).toMatchObject({ remote: true, pushed: true })

    const board = await loadBoard(db, p.id)
    const entry = board.inFlight.find((e) => e.dir === '020-mate')
    // the teammate (not a member) by git name, never the reporting user; the branch is nobody's
    expect(entry?.owner).toEqual({ kind: 'git-name', name: 'Anders Mate' })
    expect(entry?.branches).toMatchObject([{ branch: '020-mate', pushed: true, carrierUserId: null }])
  })

  it('does not report a remote branch whose last commit is 20 days old', async () => {
    const { sb, repo, project: p } = await connectedClone()
    await share(p.id)
    const mate = teammate(sb)
    const old = `${Math.floor(Date.now() / 1000) - 20 * 86_400} +0000`
    push(mate, '021-old', '021-old', SPEC, { GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old })
    push(mate, '022-new', '022-new')
    quiet(repo, 'fetch', '-q')

    const { manifest } = await print(repo)
    expect(named(manifest, '021-old')).toEqual([])
    expect(named(manifest, '022-new')).toHaveLength(1)
  })

  it('reports a remote branch named like a local branch once, as the local one', async () => {
    const { sb, repo, project: p } = await connectedClone()
    await share(p.id)
    push(teammate(sb), '023-both', '023-both', `${SPEC}\nTeammate's text.\n`)
    quiet(repo, 'fetch', '-q')
    quiet(repo, 'checkout', '-q', '-b', '023-both', 'main')
    repo.write('specs/023-both/spec.md', `${SPEC}\nMy text.\n`)
    quiet(repo, 'add', 'specs')
    quiet(repo, 'commit', '-q', '-m', 'my spec')

    const both = named((await print(repo)).manifest, '023-both')
    expect(both).toHaveLength(1)
    expect(both[0]).not.toHaveProperty('remote')
    expect(both[0]?.tip).toBe(quiet(repo, 'rev-parse', 'HEAD').trim())
  })

  it('a merged local branch of the same name does not hide a teammate’s new work on it', async () => {
    const { sb, repo, project: p } = await connectedClone()
    await share(p.id)
    quiet(repo, 'branch', 'reuse') // at main: contained in origin/main, so never reported
    push(teammate(sb), 'reuse', '027-reuse')
    quiet(repo, 'fetch', '-q')

    expect(named((await print(repo)).manifest, 'reuse')).toMatchObject([
      { remote: true, features: [{ dir: '027-reuse' }] },
    ])
  })

  it('a remote branch that a reported local branch tracks under another name is reported once, as the local one', async () => {
    const { sb, repo, project: p } = await connectedClone()
    await share(p.id)
    push(teammate(sb), '025-mcp', '025-mcp')
    quiet(repo, 'fetch', '-q')
    quiet(repo, 'checkout', '-q', '-b', 'my-025', '--track', 'origin/025-mcp')

    const { manifest } = await print(repo)
    expect(named(manifest, '025-mcp')).toEqual([])
    const mine = named(manifest, 'my-025')
    expect(mine).toMatchObject([{ features: [{ dir: '025-mcp' }] }])
    expect(mine[0]).not.toHaveProperty('remote')
  })

  it('a teammate’s branch that changes no feature is not reported', async () => {
    const { sb, repo, project: p } = await connectedClone()
    await share(p.id)
    const mate = teammate(sb)
    mate.git('checkout', '-q', '-b', 'chore/code', 'origin/main')
    mate.write('src/x.ts', 'export {}\n')
    mate.git('add', 'src')
    mate.git('commit', '-q', '-m', 'code only')
    mate.git('push', '-q', 'origin', 'chore/code')
    push(mate, '028-f', '028-f')
    quiet(repo, 'fetch', '-q')

    const { manifest } = await print(repo)
    expect(named(manifest, 'chore/code')).toEqual([])
    expect(named(manifest, '028-f')).toHaveLength(1)
  })

  it('turning the option off removes the cache', async () => {
    const { sb, repo, project: p } = await connectedClone()
    await share(p.id)
    push(teammate(sb), '029-c', '029-c')
    quiet(repo, 'fetch', '-q')
    await print(repo)
    expect(existsSync(cacheFile(repo))).toBe(true)

    await db.update(project).set({ sharePushedBranches: false }).where(eq(project.id, p.id))
    expect(named((await print(repo)).manifest, '029-c')).toEqual([])
    expect(existsSync(cacheFile(repo))).toBe(false)
  })

  it('the report summary counts only the clone’s own branches and features', async () => {
    const { sb, repo, project: p } = await connectedClone()
    await share(p.id)
    push(teammate(sb), '030-mate', '030-mate')
    quiet(repo, 'fetch', '-q')
    quiet(repo, 'checkout', '-q', '-b', '031-own')
    repo.write('specs/031-own/spec.md', SPEC)
    quiet(repo, 'add', 'specs')
    quiet(repo, 'commit', '-q', '-m', 'own spec')

    const r = await repo.spechub(['report'])
    expect(r).toMatchObject({ status: 0, stdout: 'Reported 1 features on 1 branches.\n', stderr: '' })
  })

  it('a private prefix hides a remote branch', async () => {
    const { sb, repo, project: p } = await connectedClone()
    await share(p.id)
    const mate = teammate(sb)
    push(mate, 'wip/024-x', '024-x')
    push(mate, '025-y', '025-y')
    quiet(repo, 'fetch', '-q')
    expect((await repo.spechub(['private', 'add', 'wip/'])).status).toBe(0)

    const { manifest } = await print(repo)
    expect(named(manifest, 'wip/024-x')).toEqual([])
    expect(named(manifest, '025-y')).toHaveLength(1)
  })

  it('reuses the cached remote lines until a fetch moves a remote branch', async () => {
    const { sb, repo, project: p } = await connectedClone()
    await share(p.id)
    const mate = teammate(sb)
    const tip1 = push(mate, '026-c', '026-c')
    quiet(repo, 'fetch', '-q')

    expect(named((await print(repo)).manifest, '026-c')[0]?.tip).toBe(tip1)
    const cache = readFileSync(cacheFile(repo), 'utf8')
    const key = cache.split('\n')[0]
    expect(cache).toContain(`B\t026-c\t${tip1}\t`)

    // same refs: the cached lines are what is reported (a marked copy proves they are not recomputed)
    const marked = cache.replace('B\t026-c\t', 'B\t026-c-cached\t')
    writeFileSync(cacheFile(repo), marked)
    const again = (await print(repo)).manifest
    expect(named(again, '026-c-cached')).toHaveLength(1)
    expect(named(again, '026-c')).toEqual([])
    expect(readFileSync(cacheFile(repo), 'utf8')).toBe(marked)

    // the teammate pushes again; after a fetch the key changes and the new tip is reported
    const tip2 = push(mate, '026-c', '026-c', `${SPEC}\nMore.\n`)
    quiet(repo, 'fetch', '-q')
    const moved = (await print(repo)).manifest
    expect(named(moved, '026-c')[0]?.tip).toBe(tip2)
    expect(named(moved, '026-c-cached')).toEqual([])
    const rebuilt = readFileSync(cacheFile(repo), 'utf8')
    expect(rebuilt.split('\n')[0]).not.toBe(key)
    expect(rebuilt).toContain(`B\t026-c\t${tip2}\t`)
  })
})
