import { describe, expect, it } from 'vitest'
import { storageTotalLabel } from '../../src/renderer/components/settings/storage-panel-model'

describe('storage panel total', () => {
  it('reads "N in total", counting an unmeasured row as nothing', () => {
    const usage = {
      userDataPath: '/tmp/demo',
      measuredAt: 0,
      items: [
        { id: 'logs' as const, bytes: 2048, paths: [] },
        { id: 'appCache' as const, bytes: null, paths: [] },
      ],
    }
    expect(storageTotalLabel(usage)).toBe('2 KB in total')
  })
})
