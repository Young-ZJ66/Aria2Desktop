/**
 * 读取并解析 JSON 请求体（带大小上限）。
 *
 * 超限时**不立即 destroy 连接**：那样客户端会在还没读到响应前先遭遇 socket 错误，
 * 拿不到 400。改为继续把请求体读完（只丢弃、不累积，内存有界）后再回复错误；
 * 只有当超限流量本身超过丢弃上限（视为异常/恶意）才断开连接。
 */
import type http from 'node:http'

/** 请求体大小上限：接口只接受一个 URL 与文件名，超过此值直接拒绝 */
const BODY_LIMIT_BYTES = 16 * 1024
/** 超限后仍继续丢弃读取的上限：让客户端能把请求写完并正常收到 400（超过则只能断开） */
const BODY_DRAIN_LIMIT_BYTES = 1024 * 1024

export function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let oversize = false

    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > BODY_LIMIT_BYTES) {
        oversize = true
        chunks.length = 0
        if (size > BODY_DRAIN_LIMIT_BYTES) {
          reject(new Error('Payload too large'))
          req.destroy()
        }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (oversize) {
        reject(new Error('Payload too large'))
        return
      }
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(new Error('Invalid JSON'))
      }
    })
    req.on('error', (error) => reject(error))
  })
}
