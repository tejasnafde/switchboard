import { lazyScreen, preloadScreens } from '../lazy-screen'

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

test('a screen loads once and keeps its identity', () => {
  const load = jest.fn(() => () => null)
  const get = lazyScreen(load)
  expect(load).not.toHaveBeenCalled()
  expect(get()).toBe(get())
  expect(load).toHaveBeenCalledTimes(1)
})

test('preload waits for launch, then loads one screen at a time', () => {
  const a = jest.fn()
  const b = jest.fn()
  const stop = preloadScreens([a, b])
  expect(a).not.toHaveBeenCalled()
  jest.advanceTimersByTime(1_500)
  expect(a).toHaveBeenCalledTimes(1)
  expect(b).not.toHaveBeenCalled()
  stop()
  jest.advanceTimersByTime(5_000)
  expect(b).not.toHaveBeenCalled()
})
