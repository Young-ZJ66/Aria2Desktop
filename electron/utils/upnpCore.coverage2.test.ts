import { describe, expect, it } from 'vitest'
import {
  buildSsdpSearchRequest,
  parseSsdpLocation,
  isValidDeviceLocation,
  extractControlUrls,
  joinControlUrl
} from './upnpCore'

/**
 * upnpCore 覆盖率补测：SSRF 主机判定的非法八位组 / 空 host 分支，
 * 以及 SSDP/SOAP 纯函数的异常输入。
 */
describe('isValidDeviceLocation SSRF 边界', () => {
  it('非 http 协议一律拒绝', () => {
    expect(isValidDeviceLocation('https://192.168.1.1/desc.xml')).toBe(false)
    expect(isValidDeviceLocation('ftp://192.168.1.1/desc.xml')).toBe(false)
  })

  it('IPv4 非法八位组拒绝', () => {
    expect(isValidDeviceLocation('http://256.1.1.1/desc.xml')).toBe(false)
    expect(isValidDeviceLocation('http://1.2.3.999/desc.xml')).toBe(false)
  })

  it('回环、链路本地、组播 IPv4 拒绝', () => {
    expect(isValidDeviceLocation('http://127.0.0.1/desc.xml')).toBe(false)
    expect(isValidDeviceLocation('http://0.0.0.0/desc.xml')).toBe(false)
    expect(isValidDeviceLocation('http://169.254.169.254/latest/meta-data')).toBe(false)
    expect(isValidDeviceLocation('http://224.0.0.1/desc.xml')).toBe(false)
  })

  it('IPv6 回环/未指定/链路本地拒绝', () => {
    expect(isValidDeviceLocation('http://[::1]/desc.xml')).toBe(false)
    expect(isValidDeviceLocation('http://[::]/desc.xml')).toBe(false)
    expect(isValidDeviceLocation('http://[fe80::1]/desc.xml')).toBe(false)
  })

  it('普通私网地址允许', () => {
    expect(isValidDeviceLocation('http://192.168.1.1:49152/desc.xml')).toBe(true)
  })

  it('非法 URL 拒绝', () => {
    expect(isValidDeviceLocation('http://')).toBe(false)
  })
})

describe('SSDP / SOAP 纯函数边界', () => {
  it('M-SEARCH 报文包含 ST 与 MX', () => {
    const req = buildSsdpSearchRequest('urn:schemas-upnp-org:device:InternetGatewayDevice:1', 5)
    expect(req).toContain('ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1')
    expect(req).toContain('MX: 5')
    expect(req.startsWith('M-SEARCH * HTTP/1.1\r\n')).toBe(true)
  })

  it('Location 头大小写不敏感且可缺失', () => {
    expect(parseSsdpLocation('HTTP/1.1 200 OK\r\nLOCATION: http://192.168.1.1/desc.xml\r\n'))
      .toBe('http://192.168.1.1/desc.xml')
    expect(parseSsdpLocation('HTTP/1.1 200 OK\r\nSERVER: x')).toBeNull()
  })

  it('提取 WANIPConnection/WANPPPConnection 控制 URL', () => {
    const xml = '<serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl/IPConn</controlURL>'
    expect(extractControlUrls(xml)).toEqual(['/ctl/IPConn'])
    const xml2 = '<serviceType>urn:schemas-upnp-org:service:WANPPPConnection:1</serviceType><controlURL>ctl/PPP</controlURL>'
    expect(extractControlUrls(xml2)).toEqual(['ctl/PPP'])
  })

  it('joinControlUrl 拒绝非 http 与非法 URL，自动补前导斜杠', () => {
    expect(joinControlUrl('ftp://x/', '/ctl')).toBeNull()
    expect(joinControlUrl('not a url', '/ctl')).toBeNull()
    expect(joinControlUrl('http://192.168.1.1:5000/desc.xml', 'ctl/IPConn')).toBe('http://192.168.1.1:5000/ctl/IPConn')
  })
})
