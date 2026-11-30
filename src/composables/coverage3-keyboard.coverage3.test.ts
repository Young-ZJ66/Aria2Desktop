import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ui = vi.hoisted(() => ({
  openNewTask: vi.fn(),
  openSettings: vi.fn(),
  requestCloseSettings: vi.fn(),
  closeNewTask: vi.fn(),
  closeTaskDetail: vi.fn(),
  closeUpdateDialog: vi.fn(),
  showNewTask: false,
  showSettings: false,
  showTaskDetail: false,
  showUpdateDialog: false
}))
const pauseAllTasks = vi.hoisted(() => vi.fn())
const unpauseAllTasks = vi.hoisted(() => vi.fn())
const streamPauseAll = vi.hoisted(() => vi.fn())
const streamResumeAll = vi.hoisted(() => vi.fn())

vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ui }))
vi.mock('@/stores/taskStore', () => ({ useTaskStore: () => ({ pauseAllTasks, unpauseAllTasks }) }))
vi.mock('@/stores/streamTaskStore', () => ({
  useStreamTaskStore: () => ({ pauseAllTasks: streamPauseAll, resumeAllTasks: streamResumeAll })
}))

import { useKeyboardShortcuts } from './useKeyboardShortcuts'

class FakeElement {
  tagName: string
  isContentEditable = false
  nInput = false
  nSelect = false
  constructor(tagName: string) { this.tagName = tagName }
  closest(selector: string): FakeElement | null {
    if (selector === '.n-input' && this.nInput) return this
    if (selector === '.n-select' && this.nSelect) return this
    return null
  }
}

interface FakeDoc {
  handlers: Map<string, (event: KeyboardEvent) => void>
  addEventListener: (type: string, handler: (event: KeyboardEvent) => void) => void
  removeEventListener: (type: string) => void
  querySelector: (selector: string) => unknown
}

let doc: FakeDoc
let searchInput: { focused: boolean, selected: boolean, focus: () => void, select: () => void }

beforeEach(() => {
  Object.assign(ui, {
    showNewTask: false,
    showSettings: false,
    showTaskDetail: false,
    showUpdateDialog: false
  })
  for (const key of ['openNewTask', 'openSettings', 'requestCloseSettings', 'closeNewTask', 'closeTaskDetail', 'closeUpdateDialog'] as const) {
    ui[key].mockClear()
  }
  pauseAllTasks.mockClear()
  unpauseAllTasks.mockClear()
  streamPauseAll.mockClear()
  streamResumeAll.mockClear()
  searchInput = {
    focused: false,
    selected: false,
    focus() { searchInput.focused = true },
    select() { searchInput.selected = true }
  }
  doc = {
    handlers: new Map(),
    addEventListener(type, handler) { doc.handlers.set(type, handler) },
    removeEventListener(type) { doc.handlers.delete(type) },
    querySelector: () => searchInput
  }
  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { HTMLElement: unknown }).HTMLElement = FakeElement
})

afterEach(() => {
  vi.restoreAllMocks()
  delete (globalThis as unknown as { document?: unknown }).document
  delete (globalThis as unknown as { HTMLElement?: unknown }).HTMLElement
})

type PressInit = Omit<Partial<KeyboardEvent>, 'target'> & { key: string, target?: unknown }

function press(init: PressInit): { prevented: boolean } {
  const shortcuts = useKeyboardShortcuts()
  shortcuts.start()
  let prevented = false
  const event = {
    key: init.key,
    ctrlKey: init.ctrlKey === true,
    metaKey: init.metaKey === true,
    shiftKey: init.shiftKey === true,
    target: (init.target ?? null) as EventTarget | null,
    preventDefault() { prevented = true }
  } as unknown as KeyboardEvent
  doc.handlers.get('keydown')?.(event)
  shortcuts.stop()
  return { prevented }
}

describe('coverage3: keyboard shortcut wrapper elements', () => {
  it('elements inside n-input wrapper are ignored', () => {
    const el = new FakeElement('DIV')
    el.nInput = true
    const { prevented } = press({ key: 'n', ctrlKey: true, target: el })
    expect(prevented).toBe(false)
    expect(ui.openNewTask).not.toHaveBeenCalled()
  })

  it('elements inside n-select wrapper are ignored', () => {
    const el = new FakeElement('DIV')
    el.nSelect = true
    const { prevented } = press({ key: 'n', ctrlKey: true, target: el })
    expect(prevented).toBe(false)
    expect(ui.openNewTask).not.toHaveBeenCalled()
  })

  it('ctrl+f without a search box is a no-op but still prevented', () => {
    doc.querySelector = () => null
    const { prevented } = press({ key: 'f', ctrlKey: true })
    expect(prevented).toBe(true)
    expect(searchInput.focused).toBe(false)
  })

  it('plain keys fall through without preventing default', () => {
    const { prevented } = press({ key: 'a' })
    expect(prevented).toBe(false)
    expect(ui.openNewTask).not.toHaveBeenCalled()
  })
})
