import { createDebouncedStorage } from '../debounced-storage'

function disk() {
  const rows = new Map<string, string>()
  return {
    rows,
    getItem: async (key: string) => rows.get(key) ?? null,
    setItem: jest.fn(async (key: string, value: string) => void rows.set(key, value)),
    removeItem: async (key: string) => void rows.delete(key),
  }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

test('many saves in one window serialize once, with the newest value', async () => {
  const inner = disk()
  const storage = createDebouncedStorage<{ n: number }>(inner)
  const toJSON = jest.fn(function (this: { n: number }) {
    return { n: this.n }
  })
  for (let n = 0; n < 40; n++) storage.setItem('k', { state: { n, toJSON } as { n: number }, version: 1 })
  expect(toJSON).not.toHaveBeenCalled()

  await jest.advanceTimersByTimeAsync(2_000)

  expect(toJSON).toHaveBeenCalledTimes(1)
  expect(inner.setItem).toHaveBeenCalledTimes(1)
  expect(await storage.getItem('k')).toEqual({ state: { n: 39 }, version: 1 })
})

test('a read before the write lands gets the pending value', async () => {
  const inner = disk()
  inner.rows.set('k', '{"state":{"n":1},"version":1}')
  const storage = createDebouncedStorage<{ n: number }>(inner)
  storage.setItem('k', { state: { n: 2 }, version: 1 })
  expect(await storage.getItem('k')).toEqual({ state: { n: 2 }, version: 1 })
})

test('flush writes at once and leaves nothing for the timer', async () => {
  const inner = disk()
  const storage = createDebouncedStorage<{ n: number }>(inner)
  storage.setItem('k', { state: { n: 3 }, version: 1 })
  await storage.flush()
  expect(inner.rows.get('k')).toBe('{"state":{"n":3},"version":1}')
  await jest.advanceTimersByTimeAsync(5_000)
  expect(inner.setItem).toHaveBeenCalledTimes(1)
})
