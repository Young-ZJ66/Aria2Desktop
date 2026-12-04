import { describe, expect, it } from 'vitest'
import {
  hostHeaderHostname,
  ipMatchesRule,
  ipv4ToInt,
  isLoopbackAddress,
  isLoopbackHostname,
  isSameOrigin,
  normalizeIp,
  parseAllowedIps
} from './webConsoleNet'

describe('webConsoleNet coverage2', () => {
  it('normalizeIp 统一 ::1 与 IPv4-mapped IPv6', () => {
    expect(normalizeIp('::1')).toBe('127.0.0.1')
    expect(normalizeIp('::ffff:192.168.0.7')).toBe('192.168.0.7')
    expect(normalizeIp('10.0.0.1')).toBe('10.0.0.1')
  })

  it('ipv4ToInt 拒绝段数/数值越界', () => {
    expect(ipv4ToInt('1.2.3')).toBeNull()
    expect(ipv4ToInt('1.2.3.256')).toBeNull()
    expect(ipv4ToInt('1.2.3.x')).toBeNull()
    expect(ipv4ToInt('255.255.255.255')).toBe(0xffffffff)
  })

  it('parseAllowedIps 接受精确地址、通配符、回环别名与 CIDR', () => {
    expect(parseAllowedIps(['192.168.1.0/24', '10.0.0.1', '*', 'localhost', '::1'])).toEqual({
      rules: ['192.168.1.0/24', '10.0.0.1', '*', '127.0.0.1', '127.0.0.1']
    })
  })

  it('parseAllowedIps 拒绝非 CIDR 的非法 IPv4/主机名（96-99）', () => {
    expect(parseAllowedIps(['example.com']).error).toContain('只支持 IPv4 地址')
    expect(parseAllowedIps(['999.1.1.1']).error).toContain('只支持 IPv4 地址')
  })

  it('parseAllowedIps 拒绝空规则、空位宽、越界位宽与 IPv6', () => {
    expect(parseAllowedIps([null as unknown as string]).error).toContain('不能包含空规则')
    expect(parseAllowedIps(['192.168.1.0/']).error).toContain('CIDR 位宽不能为空')
    expect(parseAllowedIps(['192.168.1.0/24/8']).error).toContain('CIDR 位宽不能为空')
    expect(parseAllowedIps(['192.168.1.1/33']).error).toContain('0-32')
    expect(parseAllowedIps(['fe80::1']).error).toContain('不支持 IPv6')
  })

  it('ipMatchesRule 覆盖通配、精确、localhost、0 位与非法规则', () => {
    expect(ipMatchesRule('10.1.2.3', '*')).toBe(true)
    expect(ipMatchesRule('10.1.2.3', ' 10.1.2.3 ')).toBe(true)
    expect(ipMatchesRule('::1', 'localhost')).toBe(true)
    expect(ipMatchesRule('10.1.2.3', '10.0.0.0/0')).toBe(true)
    expect(ipMatchesRule('10.1.2.3', '10.0.0.0/8')).toBe(true)
    expect(ipMatchesRule('11.1.2.3', '10.0.0.0/8')).toBe(false)
    expect(ipMatchesRule('10.1.2.3', '10.0.0.0/33')).toBe(false)
    expect(ipMatchesRule('10.1.2.3', 'nope/8')).toBe(false)
    expect(ipMatchesRule('10.1.2.3', '')).toBe(false)
  })

  it('isLoopbackHostname 只认三种回环写法', () => {
    expect(isLoopbackHostname('127.0.0.1')).toBe(true)
    expect(isLoopbackHostname('localhost')).toBe(true)
    expect(isLoopbackHostname('::1')).toBe(true)
    expect(isLoopbackHostname('192.168.1.1')).toBe(false)
  })

  it('isLoopbackAddress 只认 127.0.0.0/8 与 ::1（含 IPv4-mapped 写法），不解析主机名', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('127.0.0.2')).toBe(true)
    expect(isLoopbackAddress('192.168.1.20')).toBe(false)
    expect(isLoopbackAddress('localhost')).toBe(false)
    expect(isLoopbackAddress('')).toBe(false)
  })

  it('hostHeaderHostname 去端口/方括号，畸形 Host 返回 null（110/113）', () => {
    expect(hostHeaderHostname('127.0.0.1:6802')).toBe('127.0.0.1')
    expect(hostHeaderHostname('[::1]:6802')).toBe('::1')
    expect(hostHeaderHostname('user@127.0.0.1')).toBeNull()
    expect(hostHeaderHostname('127.0.0.1/path')).toBeNull()
    expect(hostHeaderHostname('127.0.0.1?x=1')).toBeNull()
    expect(hostHeaderHostname('127.0.0.1#frag')).toBeNull()
    expect(hostHeaderHostname('http://127.0.0.1')).toBeNull()
    expect(hostHeaderHostname('bad host')).toBeNull()
    expect(hostHeaderHostname('')).toBeNull()
    expect(hostHeaderHostname('[bad')).toBeNull()
  })

  it('isSameOrigin 默认端口/显式端口/协议与解析失败（139）', () => {
    expect(isSameOrigin('https://example.com', 'example.com')).toBe(true)
    expect(isSameOrigin('http://example.com:8080', 'example.com:8080')).toBe(true)
    expect(isSameOrigin('https://example.com:8443', 'example.com')).toBe(false)
    expect(isSameOrigin('ftp://example.com', 'example.com')).toBe(false)
    expect(isSameOrigin('http://evil.example', 'example.com')).toBe(false)
    expect(isSameOrigin('not a url', 'example.com')).toBe(false)
  })
})
