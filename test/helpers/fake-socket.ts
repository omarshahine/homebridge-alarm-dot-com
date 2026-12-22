type Listener = (event: any) => void

export class FakeSocket {
  static instances: FakeSocket[] = []
  static reset(): void {
    FakeSocket.instances = []
  }

  readyState = 0
  closed = false
  private listeners = new Map<string, Listener[]>()

  constructor(readonly url: string) {
    FakeSocket.instances.push(this)
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.readyState = 3
    this.dispatch('close', { code: 1000 })
  }

  serverOpen(): void {
    this.readyState = 1
    this.dispatch('open', {})
  }

  serverMessage(payload: unknown): void {
    this.dispatch('message', { data: typeof payload === 'string' ? payload : JSON.stringify(payload) })
  }

  serverClose(code: number, reason = ''): void {
    this.closed = true
    this.readyState = 3
    this.dispatch('close', { code, reason })
  }

  serverError(event: { message?: string, error?: Error } = {}): void {
    this.dispatch('error', event)
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event)
    }
  }
}
