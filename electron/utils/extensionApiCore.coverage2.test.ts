import { describe, expect, it, vi } from 'vitest'

const dnsMock = vi.hoisted(() => ({
  records: [] as Array<{ address: string; family: number }>,
  calls: [] as string[]
}))

vi.mock('dns', () => ({
  promises: {
    lookup: async (hostname: string) => {
      dnsMock.calls.push(hostname)
      return dnsMock.records
    }
  }
}))

import {
  isAuthorizedExtensionRequestWithToken,
  isBlockedIpLiteral,
  isProbeAllowed,
  resolveProbeAllowed,
  type ExtensionTokenRecord
} from './extensionApiCore'

describe('isBlockedIpLiteral：IPv4 inet_aton 非点分十进制写法', () => {
  it('拒绝段数超过 4 的输入', () => {
    expect(isBlockedIpLiteral('1.2.3.4.5')).toBe(false)
  })

  it('拒绝空段与空字符串', () => {
    expect(isBlockedIpLiteral('1..2.3')).toBe(false)
    expect(isBlockedIpLiteral('')).toBe(false)
  })

  it('识别十六进制写法（整段与单整数形式）', () => {
    expect(isBlockedIpLiteral('0x7f.0.0.1')).toBe(true)
    expect(isBlockedIpLiteral('0x7f000001')).toBe(true)
    expect(isBlockedIpLiteral('0x08080808')).toBe(false)
  })

  it('识别八进制写法', () => {
    expect(isBlockedIpLiteral('0177.0.0.1')).toBe(true)
    expect(isBlockedIpLiteral('010.0.0.1')).toBe(false)
  })

  it('拒绝十六进制前缀后没有数字的段', () => {
    expect(isBlockedIpLiteral('0x.0.0.1')).toBe(false)
  })

  it('拒绝会被 parseInt 解析成非有限数的超长数字段', () => {
    expect(isBlockedIpLiteral('1'.repeat(400))).toBe(false)
  })

  it('拒绝前段大于 255 的输入', () => {
    expect(isBlockedIpLiteral('256.0.0.1')).toBe(false)
  })

  it('拒绝最后一段超出剩余字节范围的输入', () => {
    expect(isBlockedIpLiteral('1.2.3.256')).toBe(false)
  })

  it('单段十进制整数按 32 位地址解析', () => {
    expect(isBlockedIpLiteral('2130706433')).toBe(true)
    expect(isBlockedIpLiteral('134744072')).toBe(false)
  })

  it('非字符串输入归一化为空串后放行', () => {
    expect(isBlockedIpLiteral(undefined as unknown as string)).toBe(false)
    expect(isBlockedIpLiteral(null as unknown as string)).toBe(false)
  })
})

describe('isBlockedIpLiteral：IPv6 解析与禁止段', () => {
  it('IPv4-mapped / compatible 形态沿用 IPv4 判定', () => {
    expect(isBlockedIpLiteral('::ffff:127.0.0.1')).toBe(true)
    expect(isBlockedIpLiteral('::ffff:10.0.0.1')).toBe(false)
    expect(isBlockedIpLiteral('::127.0.0.1')).toBe(true)
    expect(isBlockedIpLiteral('::10.0.0.1')).toBe(false)
  })

  it('内嵌 IPv4 非法时返回 false', () => {
    expect(isBlockedIpLiteral('::ffff:1.2.3.999')).toBe(false)
  })

  it('多个 :: 压缩非法', () => {
    expect(isBlockedIpLiteral('1::2::3')).toBe(false)
  })

  it('没有 :: 时分组必须正好 8 组', () => {
    expect(isBlockedIpLiteral('1:2:3')).toBe(false)
    expect(isBlockedIpLiteral('1:2:3:4:5:6:7:8')).toBe(false)
    expect(isBlockedIpLiteral('1:2:3:4:5:6:7:8:9')).toBe(false)
  })

  it('含非十六进制分组非法', () => {
    expect(isBlockedIpLiteral('gggg::1')).toBe(false)
  })

  it('带 zone id 的链路本地地址仍判定为禁止', () => {
    expect(isBlockedIpLiteral('fe80::1%25eth0')).toBe(true)
  })

  it('ULA 放行、组播拒绝、未指定/回环拒绝', () => {
    expect(isBlockedIpLiteral('fc00::1')).toBe(false)
    expect(isBlockedIpLiteral('ff02::1')).toBe(true)
    expect(isBlockedIpLiteral('::')).toBe(true)
    expect(isBlockedIpLiteral('::1')).toBe(true)
    expect(isBlockedIpLiteral('::2')).toBe(false)
  })
})

describe('isProbeAllowed：URL 字面量判定', () => {
  it('只允许 http/https', () => {
    expect(isProbeAllowed('ftp://example.com/file')).toBe(false)
    expect(isProbeAllowed('not a url')).toBe(false)
  })

  it('拒绝 localhost 及其子域', () => {
    expect(isProbeAllowed('http://localhost/file')).toBe(false)
    expect(isProbeAllowed('http://a.localhost/file')).toBe(false)
  })

  it('拒绝禁止段字面量，放行私网与公网 http(s)', () => {
    expect(isProbeAllowed('http://127.0.0.1/file')).toBe(false)
    expect(isProbeAllowed('http://[::ffff:127.0.0.1]/file')).toBe(false)
    expect(isProbeAllowed('http://10.0.0.5/file')).toBe(true)
    expect(isProbeAllowed('http://example.com/file')).toBe(true)
  })
})

describe('resolveProbeAllowed：DNS 全地址校验', () => {
  it('IP 字面量直接判定，不触发 DNS', async () => {
    const lookup = vi.fn(async () => ['93.184.216.34'])
    await expect(resolveProbeAllowed('http://10.1.2.3/file', lookup)).resolves.toBe(true)
    await expect(resolveProbeAllowed('http://127.0.0.1/file', lookup)).resolves.toBe(false)
    expect(lookup).not.toHaveBeenCalled()
  })

  it('域名解析出的全部地址均通过才放行', async () => {
    const lookup = vi.fn(async () => ['93.184.216.34', '10.0.0.5'])
    await expect(resolveProbeAllowed('http://example.com/file', lookup)).resolves.toBe(true)
    expect(lookup).toHaveBeenCalledWith('example.com')
  })

  it('多地址中任意一条落在禁止段就拒绝', async () => {
    const lookup = vi.fn(async () => ['93.184.216.34', '127.0.0.1'])
    await expect(resolveProbeAllowed('http://example.com/file', lookup)).resolves.toBe(false)
  })

  it('空地址列表按拒绝处理', async () => {
    const lookup = vi.fn(async () => [])
    await expect(resolveProbeAllowed('http://example.com/file', lookup)).resolves.toBe(false)
  })

  it('lookup 返回非数组按拒绝处理', async () => {
    const lookup = (async () => '93.184.216.34') as unknown as (hostname: string) => Promise<string[]>
    await expect(resolveProbeAllowed('http://example.com/file', lookup)).resolves.toBe(false)
  })

  it('DNS 解析异常按拒绝处理', async () => {
    const lookup = vi.fn(async () => {
      throw new Error('DNS down')
    })
    await expect(resolveProbeAllowed('http://example.com/file', lookup)).resolves.toBe(false)
  })

  it('默认 lookup 使用 dns.promises.lookup 并映射 address', async () => {
    dnsMock.calls = []
    dnsMock.records = [{ address: '93.184.216.34', family: 4 }]
    await expect(resolveProbeAllowed('http://example.com/file')).resolves.toBe(true)
    expect(dnsMock.calls).toEqual(['example.com'])

    dnsMock.calls = []
    dnsMock.records = [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }]
    await expect(resolveProbeAllowed('http://example.com/file')).resolves.toBe(false)
    expect(dnsMock.calls).toEqual(['example.com'])
  })
})

describe('token 鉴权对缺失 scopes 的防御', () => {
  it('记录缺少 scopes 时按空 scope 列表处理，不隐式放行', () => {
    const token = 'ext_' + 'a'.repeat(43)
    const record = {
      token,
      scopes: undefined,
      extensionId: 'ndikflbmajhflfndbjblihkifnfbmdon',
      extensionName: 'Helper',
      origin: 'chrome-extension://ndikflbmajhflfndbjblihkifnfbmdon',
      createdAt: 1_700_000_000_000
    } as unknown as ExtensionTokenRecord
    const auth = isAuthorizedExtensionRequestWithToken({
      authorization: 'Bearer ' + token,
      origin: 'chrome-extension://ndikflbmajhflfndbjblihkifnfbmdon',
      secret: '',
      tokens: [record]
    })
    expect(auth).toMatchObject({ ok: true, via: 'token', scopes: [] })
  })
})
