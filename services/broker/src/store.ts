/**
 * Stateless persistence layer for the Switchboard Cloud Run broker.
 *
 * - `MemoryBrokerStore`: in-process map store for unit tests and local dev.
 * - `FirestoreBrokerStore`: zero-dependency Firestore v1 REST client using
 *   Cloud Run's metadata server OAuth2 token so multiple Cloud Run instances
 *   share state cleanly without `--max-instances=1` or heavy native SDKs.
 */

export interface BrokerSessionRecord {
  id: string
  sub: string
  email: string
  name: string
  createdAt: number
  lastSeenAt: number
  expiresAt: number
  revokedAt?: number
}

export interface BrokerOidcStateRecord {
  state: string
  codeVerifier: string
  expiresAt: number
}

export interface BrokerRouteRecord {
  kind: 'tailscale-https'
  url: string
}

export interface BrokerPendingEnrollRecord {
  code: string
  installId: string
  publicKeySpki: string
  fingerprint: string
  label: string
  kind: 'desktop' | 'server'
  alwaysOn: boolean
  expiresAt: number
}

export interface BrokerMachineRecord {
  installId: string
  ownerSub: string
  publicKeySpki: string
  fingerprint: string
  label: string
  kind: 'desktop' | 'server'
  alwaysOn: boolean
  routes: BrokerRouteRecord[]
  enrolledAt: number
  lastSeenAt: number
}

export interface BrokerStore {
  putOidcState(record: BrokerOidcStateRecord): Promise<void>
  takeOidcState(state: string): Promise<BrokerOidcStateRecord | null>

  putSession(record: BrokerSessionRecord): Promise<void>
  getSession(id: string): Promise<BrokerSessionRecord | null>
  revokeSession(id: string, nowMs: number): Promise<void>

  putPendingEnroll(record: BrokerPendingEnrollRecord): Promise<void>
  takePendingEnroll(code: string): Promise<BrokerPendingEnrollRecord | null>

  putMachine(record: BrokerMachineRecord): Promise<void>
  getMachine(installId: string): Promise<BrokerMachineRecord | null>
  listMachinesByOwner(ownerSub: string): Promise<BrokerMachineRecord[]>
  deleteMachine(installId: string): Promise<void>
}

export class MemoryBrokerStore implements BrokerStore {
  private readonly oidcStates = new Map<string, BrokerOidcStateRecord>()
  private readonly sessions = new Map<string, BrokerSessionRecord>()
  private readonly pendingEnrolls = new Map<string, BrokerPendingEnrollRecord>()
  private readonly machines = new Map<string, BrokerMachineRecord>()

  async putOidcState(record: BrokerOidcStateRecord): Promise<void> {
    this.oidcStates.set(record.state, { ...record })
  }

  async takeOidcState(state: string): Promise<BrokerOidcStateRecord | null> {
    const found = this.oidcStates.get(state) ?? null
    this.oidcStates.delete(state)
    return found
  }

  async putSession(record: BrokerSessionRecord): Promise<void> {
    this.sessions.set(record.id, { ...record })
  }

  async getSession(id: string): Promise<BrokerSessionRecord | null> {
    return this.sessions.get(id) ?? null
  }

  async revokeSession(id: string, nowMs: number): Promise<void> {
    const existing = this.sessions.get(id)
    if (existing) this.sessions.set(id, { ...existing, revokedAt: nowMs })
  }

  async putPendingEnroll(record: BrokerPendingEnrollRecord): Promise<void> {
    this.pendingEnrolls.set(record.code, { ...record })
  }

  async takePendingEnroll(code: string): Promise<BrokerPendingEnrollRecord | null> {
    const found = this.pendingEnrolls.get(code) ?? null
    this.pendingEnrolls.delete(code)
    return found
  }

  async putMachine(record: BrokerMachineRecord): Promise<void> {
    this.machines.set(record.installId, { ...record, routes: [...record.routes] })
  }

  async getMachine(installId: string): Promise<BrokerMachineRecord | null> {
    const found = this.machines.get(installId)
    return found ? { ...found, routes: [...found.routes] } : null
  }

  async listMachinesByOwner(ownerSub: string): Promise<BrokerMachineRecord[]> {
    return [...this.machines.values()]
      .filter((m) => m.ownerSub === ownerSub)
      .map((m) => ({ ...m, routes: [...m.routes] }))
  }

  async deleteMachine(installId: string): Promise<void> {
    this.machines.delete(installId)
  }
}

interface FirestoreDoc {
  fields?: {
    json?: { stringValue?: string }
    ownerSub?: { stringValue?: string }
  }
}

/**
 * Firestore v1 REST store backed by Cloud Run's service account metadata token.
 * Stores each record as a single JSON payload field (plus indexed `ownerSub` on
 * machines) inside collections prefixed with `sb_broker_`.
 */
export class FirestoreBrokerStore implements BrokerStore {
  private readonly projectId: string
  private readonly databaseId: string
  private cachedToken: { token: string; expiresAt: number } | null = null

  constructor(projectId: string, databaseId = '(default)') {
    this.projectId = projectId
    this.databaseId = databaseId
  }

  private baseUrl(): string {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents`
  }

  private async accessToken(): Promise<string> {
    const now = Date.now()
    if (this.cachedToken && this.cachedToken.expiresAt - 60_000 > now) {
      return this.cachedToken.token
    }
    if (process.env.FIRESTORE_ACCESS_TOKEN) {
      return process.env.FIRESTORE_ACCESS_TOKEN
    }
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' } },
    )
    if (!res.ok) throw new Error(`Metadata server token fetch failed (${res.status})`)
    const data = (await res.json()) as { access_token: string; expires_in: number }
    this.cachedToken = {
      token: data.access_token,
      expiresAt: now + Math.max(60, data.expires_in) * 1000,
    }
    return data.access_token
  }

  private async writeJson<T>(collection: string, docId: string, value: T, ownerSub?: string): Promise<void> {
    const token = await this.accessToken()
    const fields: Record<string, { stringValue: string }> = {
      json: { stringValue: JSON.stringify(value) },
    }
    if (ownerSub !== undefined) fields.ownerSub = { stringValue: ownerSub }
    const res = await fetch(`${this.baseUrl()}/${collection}/${encodeURIComponent(docId)}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields }),
    })
    if (!res.ok) throw new Error(`Firestore write failed (${collection}/${docId}): HTTP ${res.status}`)
  }

  private async readJson<T>(collection: string, docId: string): Promise<T | null> {
    const token = await this.accessToken()
    const res = await fetch(`${this.baseUrl()}/${collection}/${encodeURIComponent(docId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`Firestore read failed (${collection}/${docId}): HTTP ${res.status}`)
    const doc = (await res.json()) as FirestoreDoc
    const raw = doc.fields?.json?.stringValue
    return raw ? (JSON.parse(raw) as T) : null
  }

  private async deleteDoc(collection: string, docId: string): Promise<void> {
    const token = await this.accessToken()
    const res = await fetch(`${this.baseUrl()}/${collection}/${encodeURIComponent(docId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    })
    if (res.status !== 404 && !res.ok) {
      throw new Error(`Firestore delete failed (${collection}/${docId}): HTTP ${res.status}`)
    }
  }

  async putOidcState(record: BrokerOidcStateRecord): Promise<void> {
    await this.writeJson('sb_broker_oidc_states', record.state, record)
  }

  async takeOidcState(state: string): Promise<BrokerOidcStateRecord | null> {
    const found = await this.readJson<BrokerOidcStateRecord>('sb_broker_oidc_states', state)
    if (found) await this.deleteDoc('sb_broker_oidc_states', state)
    return found
  }

  async putSession(record: BrokerSessionRecord): Promise<void> {
    await this.writeJson('sb_broker_sessions', record.id, record)
  }

  async getSession(id: string): Promise<BrokerSessionRecord | null> {
    return this.readJson<BrokerSessionRecord>('sb_broker_sessions', id)
  }

  async revokeSession(id: string, nowMs: number): Promise<void> {
    const found = await this.getSession(id)
    if (found) await this.putSession({ ...found, revokedAt: nowMs })
  }

  async putPendingEnroll(record: BrokerPendingEnrollRecord): Promise<void> {
    await this.writeJson('sb_broker_pending_enrolls', record.code, record)
  }

  async takePendingEnroll(code: string): Promise<BrokerPendingEnrollRecord | null> {
    const found = await this.readJson<BrokerPendingEnrollRecord>('sb_broker_pending_enrolls', code)
    if (found) await this.deleteDoc('sb_broker_pending_enrolls', code)
    return found
  }

  async putMachine(record: BrokerMachineRecord): Promise<void> {
    await this.writeJson('sb_broker_machines', record.installId, record, record.ownerSub)
  }

  async getMachine(installId: string): Promise<BrokerMachineRecord | null> {
    return this.readJson<BrokerMachineRecord>('sb_broker_machines', installId)
  }

  async listMachinesByOwner(ownerSub: string): Promise<BrokerMachineRecord[]> {
    const token = await this.accessToken()
    const res = await fetch(`${this.baseUrl()}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'sb_broker_machines' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'ownerSub' },
              op: 'EQUAL',
              value: { stringValue: ownerSub },
            },
          },
        },
      }),
    })
    if (!res.ok) throw new Error(`Firestore listMachines failed: HTTP ${res.status}`)
    const rows = (await res.json()) as Array<{ document?: FirestoreDoc }>
    const machines: BrokerMachineRecord[] = []
    for (const row of rows) {
      const raw = row.document?.fields?.json?.stringValue
      if (raw) machines.push(JSON.parse(raw) as BrokerMachineRecord)
    }
    return machines
  }

  async deleteMachine(installId: string): Promise<void> {
    await this.deleteDoc('sb_broker_machines', installId)
  }
}
