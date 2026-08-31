export interface FakeRequest {
  url: URL
  method: string
  headers: Headers
  body: string
}

export interface FakeReply {
  status?: number
  json?: unknown
  text?: string
  headers?: Record<string, string>
  setCookie?: string[]
}

export interface FakeRoute {
  method?: 'GET' | 'POST'
  path: string | RegExp
  reply: FakeReply | ((req: FakeRequest) => FakeReply | Promise<FakeReply>)
}

export interface FakeCall extends FakeRequest {
  status: number
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

function matches(route: FakeRoute, req: FakeRequest): boolean {
  if (route.method && route.method !== req.method) {
    return false
  }
  const target = req.url.pathname
  return typeof route.path === 'string' ? target === route.path : route.path.test(target)
}

export function createFakeFetch(routes: FakeRoute[]): { fetch: FetchLike, calls: FakeCall[], routes: FakeRoute[] } {
  const calls: FakeCall[] = []
  const fetch: FetchLike = async (input, init = {}) => {
    const req: FakeRequest = {
      url: new URL(input),
      method: (init.method ?? 'GET').toUpperCase(),
      headers: new Headers(init.headers as HeadersInit),
      body: typeof init.body === 'string' ? init.body : init.body ? String(init.body) : '',
    }
    const route = routes.find(r => matches(r, req))
    if (!route) {
      throw new Error(`fake-fetch: no route for ${req.method} ${req.url.pathname}`)
    }
    const reply = typeof route.reply === 'function' ? await route.reply(req) : route.reply
    const status = reply.status ?? 200
    const headers = new Headers(reply.headers ?? {})
    for (const cookie of reply.setCookie ?? []) {
      headers.append('set-cookie', cookie)
    }
    let text = reply.text ?? ''
    if (reply.json !== undefined) {
      text = JSON.stringify(reply.json)
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/vnd.api+json')
      }
    }
    calls.push({ ...req, status })
    return new Response(status === 204 || status === 302 ? null : text, { status, headers })
  }
  return { fetch, calls, routes }
}
