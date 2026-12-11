/**
 * Same-origin HTTP client for the Switchboard Cloud Run broker under `/api/*`.
 * Always sends `X-SB-Requested-With: 1` on mutating requests (CSRF check) and
 * never puts tickets or credentials in URL query strings.
 */
import type { EcPublicKeyJwk, WebAccessRoute } from '@shared/web-auth'

export interface BrokerUser {
  sub: string
  email: string
  name: string
}

export interface BrokerMeResponse {
  authenticated: boolean
  user?: BrokerUser
}

export interface BrokerMachine {
  installId: string
  label: string
  kind: 'desktop' | 'server'
  alwaysOn: boolean
  routes: WebAccessRoute[]
  fingerprint: string
  enrolledAt: number
  lastSeenAt: number
}

export interface BrokerTicketResponse {
  ticket: string
  machineId: string
  browserKeyId: string
  expiresAt: number
}

const CSRF_HEADER = { 'X-SB-Requested-With': '1' }

export function brokerLoginUrl(): string {
  return '/api/auth/login'
}

async function parseError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string }
    if (body.error) return body.error
  } catch {
    // Non-JSON error body; fall back to HTTP status text.
  }
  return `HTTP ${res.status} ${res.statusText}`
}

export async function fetchBrokerMe(): Promise<BrokerMeResponse> {
  const res = await fetch('/api/me', { credentials: 'same-origin' })
  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as BrokerMeResponse
}

export async function brokerLogout(): Promise<void> {
  const res = await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
    headers: CSRF_HEADER,
  })
  if (!res.ok) throw new Error(await parseError(res))
}

export async function fetchBrokerMachines(): Promise<BrokerMachine[]> {
  const res = await fetch('/api/machines', { credentials: 'same-origin' })
  if (!res.ok) throw new Error(await parseError(res))
  const data = (await res.json()) as { machines: BrokerMachine[] }
  return data.machines
}

export async function confirmMachineEnrollCode(code: string): Promise<BrokerMachine> {
  const res = await fetch('/api/machines/enroll/confirm', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...CSRF_HEADER },
    body: JSON.stringify({ code: code.trim().toUpperCase() }),
  })
  if (!res.ok) throw new Error(await parseError(res))
  const data = (await res.json()) as { machine: BrokerMachine }
  return data.machine
}

export async function deleteBrokerMachine(installId: string): Promise<void> {
  const res = await fetch(`/api/machines/${encodeURIComponent(installId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: CSRF_HEADER,
  })
  if (!res.ok) throw new Error(await parseError(res))
}

export async function mintMachineTicket(
  machineId: string,
  browserPublicKeyJwk: EcPublicKeyJwk,
): Promise<BrokerTicketResponse> {
  const res = await fetch('/api/tickets', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...CSRF_HEADER },
    body: JSON.stringify({ machineId, browserPublicKeyJwk }),
  })
  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as BrokerTicketResponse
}
