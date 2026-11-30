import { describe, expect, it } from 'vitest'
import { parseFeed } from './feedParser'

describe('feedParser 分支补测', () => {
  it('Atom alternate 链接缺少 href 时回退为空串', () => {
    const feed = parseFeed('<feed><entry><title>x</title><link rel="alternate" /></entry></feed>')
    expect(feed.items).toHaveLength(1)
    expect(feed.items[0].link).toBe('')
  })

  it('Atom 第二个 enclosure 缺 href/type 时保留首次解析值', () => {
    const xml = '<feed><entry><title>x</title>' +
      '<link rel="enclosure" href="https://e.com/a.torrent" type="application/x-bittorrent" />' +
      '<link rel="enclosure" /></entry></feed>'
    const item = parseFeed(xml).items[0]
    expect(item.enclosureUrl).toBe('https://e.com/a.torrent')
    expect(item.enclosureType).toBe('application/x-bittorrent')
  })

  it('Atom enclosure 没有任何附件属性时不写附件键', () => {
    const item = parseFeed('<feed><entry><title>x</title><link rel="enclosure" /></entry></feed>').items[0]
    expect(item.enclosureUrl).toBeUndefined()
    expect(item.enclosureType).toBeUndefined()
  })

  it('RSS enclosure 缺少 url/type 时不写附件键', () => {
    const xml = '<rss><channel><item><title>x</title><link>https://e.com/1</link><enclosure length="1" /></item></channel></rss>'
    const item = parseFeed(xml).items[0]
    expect(item.enclosureUrl).toBeUndefined()
    expect(item.enclosureType).toBeUndefined()
  })

  it('同一标签内重复属性保留第一个值', () => {
    const xml = '<feed><entry><title>x</title><link rel="alternate" href="https://first.example/" href="https://second.example/" /></entry></feed>'
    expect(parseFeed(xml).items[0].link).toBe('https://first.example/')
  })
})
