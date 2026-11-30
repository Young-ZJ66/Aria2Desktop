import { describe, expect, it } from 'vitest'
import { pickTaskName } from './mcpCore'

describe('pickTaskName 防御性输入（覆盖率补测）', () => {
  it('文件路径不是字符串时跳过该文件，继续用后续合法路径', () => {
    const task = {
      gid: 'g1',
      files: [{ path: 123 }, { path: 'D:/Downloads/movie.mkv' }]
    }
    expect(pickTaskName(task as never)).toBe('movie.mkv')
  })

  it('路径以目录分隔符结尾时 basename 为空，不返回空名而回落 gid', () => {
    expect(pickTaskName({ gid: 'g2', files: [{ path: 'D:/Downloads/' }] })).toBe('g2')
  })

  it('uris 不是数组时忽略该文件，回落 gid', () => {
    const task = {
      gid: 'g3',
      files: [{ path: '', uris: 'not-an-array' }]
    }
    expect(pickTaskName(task as never)).toBe('g3')
  })
})
