export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

// A 401 means the session is gone (expired, or signed out in another tab). Leave for the sign-in
// page at once rather than leaving a page whose every request fails; a full load drops all cached
// data. Every API response passes through json() or send(), so this is the one place to check.
function leaveIfSignedOut(res: Response) {
  if (res.status === 401 && window.location.pathname !== '/sign-in') window.location.replace('/sign-in')
}

export async function json<T>(res: Response): Promise<T> {
  leaveIfSignedOut(res)
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new ApiError(res.status, body?.error ?? res.statusText)
  }
  return (await res.json()) as T
}

// Same-origin JSON request; the browser adds Origin, which the hub checks on mutations.
export async function send(method: string, url: string, body?: unknown): Promise<Response> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  leaveIfSignedOut(res)
  return res
}

export async function getJson<T>(url: string): Promise<T> {
  return json<T>(await fetch(url, { credentials: 'same-origin' }))
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong'
}
