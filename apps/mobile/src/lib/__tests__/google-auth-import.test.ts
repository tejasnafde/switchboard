/** Importing a Google login: a rejected one leaves the login that works alone. */
import { getAccessToken, getSignedInEmail, importCredentials } from '../google-auth'

const mockStore = new Map<string, string>()
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => void mockStore.set(key, value)),
  deleteItemAsync: jest.fn(async (key: string) => void mockStore.delete(key)),
}))

const answer = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
})

it('keeps the working login when Google rejects the pasted one', async () => {
  const fetchMock = jest.fn()
  globalThis.fetch = fetchMock
  // Expires at once, so the next token read has to refresh with the stored login.
  fetchMock.mockResolvedValueOnce(answer(200, { access_token: 'first', expires_in: 1 }))
  await importCredentials({ clientId: 'good-client', refreshToken: 'good-refresh' })
  const before = new Map(mockStore)

  fetchMock.mockResolvedValueOnce(answer(400, { error: 'invalid_grant' }))
  await expect(importCredentials({ clientId: 'bad-client', refreshToken: 'bad-refresh' })).rejects.toThrow()
  expect(mockStore).toEqual(before)

  fetchMock.mockResolvedValueOnce(answer(200, { access_token: 'second', expires_in: 3600 }))
  expect(await getAccessToken()).toBe('second')
  expect(fetchMock.mock.lastCall[1].body).toContain('good-refresh')
  expect(await getSignedInEmail()).toBeNull()
})

it('still signs out when Google rejects the stored login itself', async () => {
  const fetchMock = jest.fn()
  globalThis.fetch = fetchMock
  fetchMock.mockResolvedValueOnce(answer(200, { access_token: 'first', expires_in: 1 }))
  await importCredentials({ clientId: 'good-client', refreshToken: 'good-refresh' })
  fetchMock.mockResolvedValueOnce(answer(400, { error: 'invalid_grant' }))
  expect(await getAccessToken()).toBeNull()
  expect(mockStore.size).toBe(0)
})
