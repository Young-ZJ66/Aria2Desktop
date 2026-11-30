/**
 * CLI 冒烟测试：remove 的显式确认与 pause/resume 的参数形态。
 *
 * 这里用真实子进程跑 CLI（而不是 import），因为要覆盖的正是 process.argv 解析与
 * process.exit(1) 的退出码；接口侧用本地 http 服务替代 /api/mcp，记录收到的 JSON-RPC。
 * 早先 remove 直接下发 remove_task 而没有 confirm，MCP 侧会拒绝，用户却只看到
 * "工具执行失败"；现在 CLI 必须先拿到 --yes 才发请求。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'aria2-desktop-cli.mjs')

/** 每个用例起一个本地假 MCP 服务，记录收到的 JSON-RPC 请求 */
let server
let requests = []

function startServer() {
  requests = []
  server = http.createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', chunk => {
      raw += chunk
    })
    request.on('end', () => {
      let body = null
      try {
        body = JSON.parse(raw)
      } catch {
        body = null
      }
      requests.push({ url: request.url, authorization: request.headers.authorization, body })
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body && body.id !== undefined ? body.id : 1,
        result: { content: [{ type: 'text', text: '{"ok":true}' }] }
      }))
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve('http://127.0.0.1:' + address.port)
    })
  })
}

/**
 * 用真实子进程跑 CLI，才能覆盖参数解析顺序与退出码。
 *
 * 输出重定向到临时文件而不是管道：测试运行在受限沙箱里，带 pipe 的 stdio 会被
 * 拒绝（spawn EPERM），文件描述符是普通文件，不涉及命名管道。
 */
function runCli(cliArgs) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aria2-cli-test-'))
  const stdoutPath = path.join(workDir, 'stdout.txt')
  const stderrPath = path.join(workDir, 'stderr.txt')
  const stdoutFd = fs.openSync(stdoutPath, 'w')
  const stderrFd = fs.openSync(stderrPath, 'w')

  return new Promise(resolve => {
    let settled = false
    const finish = (code, spawnError) => {
      if (settled) return
      settled = true
      fs.closeSync(stdoutFd)
      fs.closeSync(stderrFd)
      const stdout = fs.readFileSync(stdoutPath, 'utf8')
      const stderr = fs.readFileSync(stderrPath, 'utf8') || (spawnError ? String(spawnError) : '')
      fs.rmSync(workDir, { recursive: true, force: true })
      resolve({ code, stdout, stderr })
    }

    const child = spawn(process.execPath, [cliPath, ...cliArgs], {
      env: { ...process.env, ARIA2_DESKTOP_SECRET: 'test-secret' },
      stdio: ['ignore', stdoutFd, stderrFd]
    })
    child.on('close', code => finish(code))
    child.on('error', error => finish(-1, error))
  })
}

afterEach(() => new Promise(resolve => {
  if (!server) {
    resolve()
    return
  }
  const closing = server
  server = undefined
  closing.close(() => resolve())
}))

describe('CLI remove 的显式确认（中6）', () => {
  it('不带 --yes 时本地报错退出，且不向接口发请求', async () => {
    const baseUrl = await startServer()
    const result = await runCli(['remove', 'g1', '--url', baseUrl, '--secret', 'test-secret'])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('--yes')
    expect(requests).toHaveLength(0)
  })

  it('带 --yes 时向 remove_task 传 confirm:true', async () => {
    const baseUrl = await startServer()
    const result = await runCli(['remove', 'g1', '--yes', '--url', baseUrl, '--secret', 'test-secret'])

    expect(result.code).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('/api/mcp')
    expect(requests[0].authorization).toBe('Bearer test-secret')
    expect(requests[0].body.method).toBe('tools/call')
    expect(requests[0].body.params).toEqual({ name: 'remove_task', arguments: { gid: 'g1', confirm: true } })
  })

  it('pause/resume 不需要确认参数', async () => {
    const baseUrl = await startServer()
    const paused = await runCli(['pause', 'g1', '--url', baseUrl, '--secret', 'test-secret'])
    const resumed = await runCli(['resume', 'g2', '--url', baseUrl, '--secret', 'test-secret'])

    expect(paused.code).toBe(0)
    expect(resumed.code).toBe(0)
    expect(requests.map(item => item.body.params)).toEqual([
      { name: 'pause_task', arguments: { gid: 'g1' } },
      { name: 'resume_task', arguments: { gid: 'g2' } }
    ])
  })
})
