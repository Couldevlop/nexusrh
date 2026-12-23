/**
 * Client du service interne « finance » (Java) : certification FNE et écritures
 * comptables. Partagé par l'API et le worker.
 *
 * Service INTERNE au cluster, sans adresse publique. Sans `FINANCE_SERVICE_URL`,
 * `financeClientFromEnv` rend `null` et rien ne change dans l'application.
 * Le jeton n'est pas un secret de plus à gérer : il est dérivé de `ENCRYPTION_KEY`,
 * que les deux côtés possèdent déjà, et ne permet pas de la retrouver.
 */
import { createHmac } from 'crypto'

export type FneEnvironment = 'TEST' | 'PRODUCTION'
export type JournalFormat = 'CSV' | 'XLSX'

export interface FneDocumentState {
  required: boolean
  status: string
  reference: string | null
  verificationUrl: string | null
}

export interface FneCertificate { reference: string; verificationUrl: string }

/** Refus du service (`code`) ou panne (`code = 'UNAVAILABLE'`, statut 503). */
export class FinanceServiceError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`finance: ${code}`)
    this.name = 'FinanceServiceError'
  }
}

export function financeInternalToken(encryptionKeyHex: string): string {
  return createHmac('sha256', Buffer.from(encryptionKeyHex, 'hex')).update('nexusrh-finance-internal-v1').digest('hex')
}

export class FinanceClient {
  private readonly base: string
  private readonly token: string

  constructor(url: string, encryptionKeyHex: string, private readonly fetcher: typeof fetch = fetch) {
    this.base = `${url.replace(/\/+$/, '')}/internal/v1`
    this.token = financeInternalToken(encryptionKeyHex)
  }

  private async send(method: string, path: string, body: unknown, timeoutMs: number): Promise<Response> {
    let res: Response
    try {
      res = await this.fetcher(`${this.base}${path}`, {
        method,
        redirect: 'error',
        headers: { 'X-Internal-Token': this.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      throw new FinanceServiceError(503, 'UNAVAILABLE')
    }
    if (res.ok) return res
    const code = await res.json().then((b: unknown) => (b as { code?: unknown } | null)?.code, () => undefined)
    // 401 (clés différentes) et 5xx : panne d'exploitation, jamais une erreur de l'utilisateur.
    if (typeof code === 'string' && [400, 404, 409].includes(res.status)) throw new FinanceServiceError(res.status, code)
    throw new FinanceServiceError(503, 'UNAVAILABLE')
  }

  async json<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
    const res = await this.send(method, path, body, timeoutMs)
    try {
      return await res.json() as T
    } catch {
      throw new FinanceServiceError(503, 'UNAVAILABLE')
    }
  }

  async file(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Buffer> {
    const res = await this.send(method, path, body, 30_000)
    try {
      return Buffer.from(await res.arrayBuffer())
    } catch {
      throw new FinanceServiceError(503, 'UNAVAILABLE')
    }
  }

  documentState(invoiceId: string): Promise<FneDocumentState> {
    return this.json('GET', `/fne/documents/${encodeURIComponent(invoiceId)}`, undefined, 5_000)
  }

  /** Une première activation fait foi, même suivie d’une pause (même règle que le service). */
  async productionActivated(): Promise<boolean> {
    return (await this.json<{ activatedAt: string | null }>('GET', '/fne/platforms/PRODUCTION', undefined, 5_000)).activatedAt !== null
  }
}

export function financeClientFromEnv(env: Record<string, string | undefined> = process.env): FinanceClient | null {
  const url = (env['FINANCE_SERVICE_URL'] ?? '').trim()
  const key = env['ENCRYPTION_KEY'] ?? ''
  if (url === '') return null
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new FinanceServiceError(503, 'UNAVAILABLE')
  return new FinanceClient(url, key)
}
