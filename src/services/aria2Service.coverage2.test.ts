import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ calls: [] as Array<{ method: string, params: unknown[] }> }))

vi.mock('./aria2Client', () => ({
  Aria2Client: class {
    async call(method: string, params: unknown[]): Promise<unknown> {
      h.calls.push({ method, params })
      return ['gid-1']
    }
    connectWebSocket(): Promise<void> { return Promise.resolve() }
    disconnect(): void {}
    isConnected(): boolean { return true }
    updateConfig(): void {}
    on(): void {}
    off(): void {}
  }
}))

import { Aria2Service } from './aria2Service'
import { Aria2Methods } from '@/types/aria2'

const config = { host: 'localhost', port: 6800, protocol: 'http' as const, secret: '', path: '/jsonrpc' }

describe('aria2Service coverage2：可选参数缺省', () => {
  it('addTorrent 在 uris/options/position 全缺省时只传种子与空数组', async () => {
    const service = new Aria2Service(config)
    h.calls = []
    await service.addTorrent('base64-torrent')
    expect(h.calls).toEqual([{ method: Aria2Methods.ADD_TORRENT, params: ['base64-torrent', []] }])
  })

  it('addTorrent 传入 uris/options/position 时按顺序追加', async () => {
    const service = new Aria2Service(config)
    h.calls = []
    await service.addTorrent('t', ['https://u'], { dir: 'D:/d' }, 2)
    expect(h.calls[0].params).toEqual(['t', ['https://u'], { dir: 'D:/d' }, 2])
  })

  it('addMetalink 在 options/position 缺省时不追加参数', async () => {
    const service = new Aria2Service(config)
    h.calls = []
    await service.addMetalink('metalink')
    expect(h.calls).toEqual([{ method: Aria2Methods.ADD_METALINK, params: ['metalink'] }])
  })

  it('addMetalink 传入 options/position 时追加', async () => {
    const service = new Aria2Service(config)
    h.calls = []
    await service.addMetalink('metalink', { dir: 'D:/d' }, 1)
    expect(h.calls[0].params).toEqual(['metalink', { dir: 'D:/d' }, 1])
  })
})
