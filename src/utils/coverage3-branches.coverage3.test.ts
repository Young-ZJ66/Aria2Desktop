import { describe, expect, it, vi } from 'vitest'
import { parseOnboardingState } from '@/components/onboarding/onboardingState'
import { buildTaskOptions, parseTaskSettings } from '@/components/task/taskSettingsOptions'
import { findDuplicateUris } from '@/utils/duplicateUrl'
import { compareExtensionVersions } from '@/shared/extensionVersion'
import { streamTaskToAria2Task } from '@/utils/streamTaskUtils'
import { detectTaskKind } from '@/utils/taskKind'
import { getTaskName } from '@/utils/taskUtils'
import { parseRpcMaxRequestBytes } from '@/shared/uploadLimit'
import { formatSpeed, getFileName } from '@/utils/taskFormatters'
import { parseMetalinkFiles } from '@/utils/metalinkFileList'
import { parseTorrentFiles } from '@/utils/torrentFileList'
import { removeFromEngine } from '@/services/taskRemovalCore'
import { buildConnectionFailureMessage } from '@/shared/connectionDiagnostics'
import { useSettingSchema } from '@/composables/useSettingSchema'
import { normalizeTrustedPluginPublishers } from '@/services/settingsService'

const enc = (value: string) => String(Buffer.byteLength(value)) + ':' + value
const dict = (entries: Array<[string, string]>) =>
  'd' + entries.map(([key, value]) => enc(key) + value).join('') + 'e'

describe('coverage3 pure branch targets', () => {
  it('onboarding: non-array handledSteps falls back to empty list', () => {
    const state = parseOnboardingState({ status: 'pending', handledSteps: 'bad', updatedAt: 7 } as any, 9)
    expect(state.handledSteps).toEqual([])
    expect(state.updatedAt).toBe(7)
  })

  it('task settings: empty array option and upload limit > 0', () => {
    const parsed = parseTaskSettings({
      'max-download-limit': [],
      'max-upload-limit': ['2048K'],
      'max-connection-per-server': '2'
    } as any)
    expect(parsed.maxDownloadLimitKB).toBe(0)
    expect(parsed.maxUploadLimitKB).toBe(2048)
    const options = buildTaskOptions({
      maxDownloadLimitKB: 10,
      maxUploadLimitKB: 20,
      maxConnectionPerServer: 3,
      allProxy: ' http://proxy '
    })
    expect(options['max-download-limit']).toBe('10K')
    expect(options['max-upload-limit']).toBe('20K')
    expect(options['all-proxy']).toBe('http://proxy')
  })

  it('duplicate: root path falls back to gid as display name', () => {
    const task = {
      gid: 'g-root',
      status: 'active',
      files: [{ path: '/', uris: [{ uri: 'http://example.com/a' }] }]
    } as any
    const matches = findDuplicateUris(['http://example.com/a'], [task])
    expect(matches).toHaveLength(1)
    expect(matches[0]!.name).toBe('g-root')
  })

  it('extension version: missing right-hand segments count as zero', () => {
    expect(compareExtensionVersions('1.2.3', '1.2')).toBe(1)
    expect(compareExtensionVersions('1.2', '1.2.3')).toBe(-1)
  })

  it('stream task: non-finite percent clamps to zero', () => {
    const converted = streamTaskToAria2Task({
      gid: 's1',
      url: 'https://x/v',
      formatId: 'best',
      merge: true,
      outputDir: '/tmp',
      title: 'v',
      status: 'active',
      percent: Number.NaN,
      speedBytes: 1,
      speedText: '1B/s',
      eta: '',
      totalBytes: 100,
      downloadedBytes: 40,
      createdAt: 1000
    } as any)
    expect(converted.completedLength).toBe('0')
  })

  it('task kind: missing files and missing uris both degrade safely', () => {
    expect(detectTaskKind({ gid: 'x' } as any)).toBe('http')
    expect(detectTaskKind({ gid: 'x', files: [{ path: 'a' }] } as any)).toBe('http')
  })

  it('task name: path made only of separators falls back to gid', () => {
    expect(getTaskName({ gid: 'gid-only', files: [{ path: '///' }] } as any)).toBe('gid-only')
  })

  it('upload limit: array value uses first item', () => {
    expect(parseRpcMaxRequestBytes(['1M'])).toBe(1024 * 1024)
  })

  it('formatters: numeric speed and separator-only file name', () => {
    expect(formatSpeed(1024)).toBe('1 KB/s')
    expect(getFileName('///')).toBe('///')
  })

  it('metalink: single-quoted attributes and self-closing file body fallbacks', () => {
    const result = parseMetalinkFiles(
      '<metalink><file name="a.iso" size="1">body</file><file name=\'b.iso\' size=\'2\'/></metalink>'
    )
    expect(result.files).toEqual([
      { name: 'a.iso', size: 1 },
      { name: 'b.iso', size: 2 }
    ])
  })

  it('torrent: missing utf-8 name, non-number file length and missing single length', () => {
    const noUtf8 = parseTorrentFiles(Buffer.from(dict([['info', dict([['name', enc('plain')]])]])))
    expect(noUtf8.name).toBe('plain')
    expect(noUtf8.files[0]!.length).toBe(0)

    const fileEntry = dict([['path', 'l' + enc('file') + 'e']] as Array<[string, string]>)
    const multi = parseTorrentFiles(
      Buffer.from(dict([['info', dict([['name', enc('multi')], ['files', 'l' + fileEntry + 'e']])]]))
    )
    expect(multi.files[0]!.length).toBe(0)
    expect(multi.files[0]!.path).toBe('file')

    const bare = parseTorrentFiles(Buffer.from(dict([['info', dict([])]])))
    expect(bare.name).toBe('torrent')
    expect(bare.files[0]!.length).toBe(0)
  })

  it('removal core: null first error falls back to the second error', async () => {
    const service = {
      removeDownloadResult: vi.fn().mockRejectedValue(null),
      remove: vi.fn().mockRejectedValue('second'),
      tellStatus: vi.fn().mockResolvedValue({})
    }
    await expect(removeFromEngine(service as any, 'g')).resolves.toEqual({ ok: false, error: 'second' })
  })

  it('connection diagnostics: non-Error network failure still gets proxy hint', () => {
    expect(buildConnectionFailureMessage({
      host: '127.0.0.1',
      error: 'Failed to fetch',
      baseMessage: 'base',
      proxyHint: 'hint'
    })).toBe('base\nhint')
  })

  it('setting schema: numeric default fallback and empty string default fallback', () => {
    const form: Record<string, unknown> = {}
    const schema = {
      fields: [
        { key: 'num', aria2Key: 'num', type: 'number' },
        { key: 'text', aria2Key: 'text', type: 'string', default: 'fallback' }
      ]
    }
    const helpers = useSettingSchema(schema as any, form)
    helpers.applyOptions({ num: undefined, text: '' } as any)
    expect(form.num).toBe(0)
    expect(form.text).toBe('fallback')
  })

  it('settings service: undefined publisher list uses built-in defaults', () => {
    const defaults = normalizeTrustedPluginPublishers(undefined)
    expect(defaults.length).toBeGreaterThan(0)
  })
})
