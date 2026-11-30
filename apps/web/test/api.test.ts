import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, json, send } from '@/lib/api'

function stubLocation(pathname: string) {
  const replace = vi.fn()
  vi.stubGlobal('location', { ...window.location, pathname, replace })
  return replace
}

const reply = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('an expired session', () => {
  it('sends the person to sign-in as soon as a query gets 401', async () => {
    const replace = stubLocation('/p/demo')
    await expect(json(reply(401, { error: 'Unauthorized' }))).rejects.toBeInstanceOf(ApiError)
    expect(replace).toHaveBeenCalledWith('/sign-in')
  })

  it('sends the person to sign-in when a change gets 401, even if the caller checks the status itself', async () => {
    const replace = stubLocation('/p/demo/admin')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply(401)),
    )
    const res = await send('PATCH', '/api/projects/demo', { name: 'x' })
    expect(res.status).toBe(401)
    expect(replace).toHaveBeenCalledWith('/sign-in')
  })

  it('leaves other errors and the sign-in page itself alone', async () => {
    const replace = stubLocation('/p/demo')
    await expect(json(reply(403))).rejects.toBeInstanceOf(ApiError)
    expect(replace).not.toHaveBeenCalled()
    const onSignIn = stubLocation('/sign-in')
    await expect(json(reply(401))).rejects.toBeInstanceOf(ApiError)
    expect(onSignIn).not.toHaveBeenCalled()
  })
})
