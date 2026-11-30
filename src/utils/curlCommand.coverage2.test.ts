import { describe, expect, it } from 'vitest'
import { parseCurlCommand, tokenizeCurlCommand } from './curlCommand'

describe('curlCommand 覆盖率补测', () => {
  it('结尾空白不会产生空 token', () => {
    expect(tokenizeCurlCommand('curl http://example.com/a ')).toEqual(['curl', 'http://example.com/a'])
    expect(tokenizeCurlCommand('curl "a b"   ')).toEqual(['curl', 'a b'])
  })

  it('缺值标志回退为空串且无冒号 header 被忽略', () => {
    expect(parseCurlCommand('curl http://example.com/a -H')).toEqual({
      url: 'http://example.com/a', headers: {}, referer: '', userAgent: '', cookie: '', fileName: ''
    })
    expect(parseCurlCommand('curl http://example.com/a -H "NoColonHeader"')?.headers).toEqual({})
  })

  it('header 名称为空时忽略，冒号在首位也不抛错', () => {
    expect(parseCurlCommand('curl http://example.com/a -H " : x"')?.headers).toEqual({})
    expect(parseCurlCommand('curl http://example.com/a -H ": x"')?.headers).toEqual({})
  })

  it('--url 只接受支持的协议，非法时继续寻找后续 URL', () => {
    const parsed = parseCurlCommand('curl --url "file:///tmp/a" http://example.com/real.bin')
    expect(parsed?.url).toBe('http://example.com/real.bin')
  })

  it('已有 URL 后普通 URL token 不再覆盖', () => {
    const parsed = parseCurlCommand('curl http://first.example/a http://second.example/b')
    expect(parsed?.url).toBe('http://first.example/a')
  })

  it('各类带值标志被跳过，cookie/referer/user-agent/output 正确提取', () => {
    const parsed = parseCurlCommand('curl -d "x=https://inline" -X POST --url https://example.com/f.zip -b "a=1" -e "https://ref" -A "UA/1" -o out.zip')
    expect(parsed).toMatchObject({
      url: 'https://example.com/f.zip',
      cookie: 'a=1',
      referer: 'https://ref',
      userAgent: 'UA/1',
      fileName: 'out.zip'
    })
  })
})
