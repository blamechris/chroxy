/**
 * #9792: typing or pasting a long path into the New Session folder field.
 *
 * The field used to do per-keystroke work that grew with the typing: three effects
 * keyed on the typed path each tore down and re-registered themselves on every
 * character, the git-check one writing the shared store twice (`null`, then a
 * fresh callback) and a fourth effect (`setPresetExpanded(false)`) queueing a second
 * render of the whole form. And once the path passed the daemon's 4096-character
 * limit every lookup was still sent, rejected, and toasted. jsdom does not reproduce
 * React's update-depth limit, so these tests pin the cause (bounded renders and
 * store writes per character, no lookup for a too-long path); the browser check in
 * packages/server/tests/smoke-test.mjs pins the symptom.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { Profiler } from 'react'

const requestDirectoryListing = vi.fn()
const setDirectoryListingCallback = vi.fn()
const requestDirectoryListingFor = vi.fn(() => () => {})
const requestGitRepoCheck = vi.fn()
const setGitRepoCheckCallback = vi.fn()
const requestSessionPreset = vi.fn(() => true)
let presetSnapshots: Record<string, unknown> = {}

// Stable values, as the real store's are: a fresh array per read would itself
// re-run the form's provider effects on every render.
const NO_PROVIDERS: never[] = []

vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      defaultProvider: 'claude-sdk',
      availableProviders: NO_PROVIDERS,
      requestDirectoryListing,
      setDirectoryListingCallback,
      requestDirectoryListingFor,
      requestGitRepoCheck,
      setGitRepoCheckCallback,
      requestSessionPreset,
      sessionPresetSnapshots: presetSnapshots,
      defaultCwd: null,
    }),
}))

import { CreateSessionModal } from './CreateSessionModal'

const LIMIT = 4096

beforeEach(() => {
  vi.useFakeTimers()
  presetSnapshots = {}
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  for (const fn of [requestDirectoryListing, setDirectoryListingCallback, requestDirectoryListingFor, requestGitRepoCheck, setGitRepoCheckCallback, requestSessionPreset]) fn.mockClear()
})

function open(onCreate = vi.fn()) {
  let commits = 0
  render(
    <Profiler id="modal" onRender={() => { commits++ }}>
      <CreateSessionModal open onClose={vi.fn()} onCreate={onCreate} knownCwds={[]} existingNames={[]} />
    </Profiler>,
  )
  return { onCreate, commits: () => commits }
}

const field = () => screen.getByLabelText('Working directory') as HTMLInputElement
const longPath = (n: number) => '/' + 'a'.repeat(n - 1)

function typeOneByOne(path: string) {
  let value = ''
  for (const ch of path) {
    value += ch
    fireEvent.change(field(), { target: { value } })
  }
}

async function settle() {
  await act(async () => { vi.advanceTimersByTime(2000) })
}

describe('typing a long path (#9792)', () => {
  it('renders the form once per character and writes the shared store nothing per character', () => {
    const { commits } = open()
    const mountedWrites = setGitRepoCheckCallback.mock.calls.length
    const path = longPath(300)
    fireEvent.change(field(), { target: { value: path.slice(0, 1) } }) // the first one also opens the suggestion list
    const before = commits()
    let value = path.slice(0, 1)
    for (const ch of path.slice(1)) {
      value += ch
      fireEvent.change(field(), { target: { value } })
    }
    expect(field().value).toHaveLength(300)
    // one commit per keystroke: no effect queues a second render of the form
    expect(commits() - before).toBe(299)
    // the git-check reply callback is registered once, not re-registered per character
    expect(setGitRepoCheckCallback.mock.calls.length - mountedWrites).toBe(0)
  })

  it('keeps every character of a 5,000-character path, typed or pasted', async () => {
    open()
    typeOneByOne(longPath(300))
    fireEvent.change(field(), { target: { value: longPath(5000) } })
    await settle()
    expect(field().value).toHaveLength(5000)
  })

  it('sends one lookup of each kind for the settled path, not one per character', async () => {
    open()
    typeOneByOne('/home/me/projects/app')
    await settle()
    expect(requestGitRepoCheck).toHaveBeenCalledTimes(1)
    expect(requestGitRepoCheck.mock.calls[0]![0]).toBe('/home/me/projects/app')
    expect(requestSessionPreset).toHaveBeenCalledTimes(1)
    expect(requestDirectoryListingFor).toHaveBeenCalledTimes(1)
  })
})

describe('a path longer than the daemon accepts (#9792)', () => {
  it('sends no lookup of any kind for it', async () => {
    open()
    fireEvent.change(field(), { target: { value: longPath(LIMIT + 1) } })
    await settle()
    expect(requestGitRepoCheck).not.toHaveBeenCalled()
    expect(requestSessionPreset).not.toHaveBeenCalled()
    expect(requestDirectoryListingFor).not.toHaveBeenCalled()
    expect(requestDirectoryListing).not.toHaveBeenCalled()
  })

  it('says in place that it is too long, and clears the message when it fits', async () => {
    open()
    fireEvent.change(field(), { target: { value: longPath(LIMIT + 1) } })
    const alert = screen.getByText(/path is too long/i)
    expect(alert.getAttribute('role')).toBe('alert')
    expect(field().getAttribute('aria-invalid')).toBe('true')
    expect(field().getAttribute('aria-describedby')).toBe(alert.id)
    fireEvent.change(field(), { target: { value: longPath(LIMIT) } })
    expect(screen.queryByText(/path is too long/i)).toBeNull()
    expect(field().getAttribute('aria-invalid')).toBeNull()
  })

  it('does not count surrounding whitespace, which is trimmed before it is sent', () => {
    open()
    fireEvent.change(field(), { target: { value: `  ${longPath(LIMIT)}  ` } })
    expect(screen.queryByText(/path is too long/i)).toBeNull()
  })

  it('looks the path up once it is exactly at the limit', async () => {
    open()
    fireEvent.change(field(), { target: { value: longPath(LIMIT) } })
    await settle()
    expect(requestGitRepoCheck).toHaveBeenCalledTimes(1)
  })

  it('does not create a session with it: the button is disabled and Enter does nothing', () => {
    const { onCreate } = open()
    fireEvent.change(screen.getByLabelText('Session name'), { target: { value: 'my session' } })
    fireEvent.change(field(), { target: { value: longPath(LIMIT + 1) } })
    const create = screen.getByRole('button', { name: 'Create' })
    expect(create).toBeDisabled()
    expect(create.getAttribute('title')).toMatch(/too long/i)
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('creates normally for a path that fits', () => {
    const { onCreate } = open()
    fireEvent.change(screen.getByLabelText('Session name'), { target: { value: 'my session' } })
    fireEvent.change(field(), { target: { value: longPath(LIMIT) } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(onCreate).toHaveBeenCalledTimes(1)
  })
})

describe('the repo preset preview follows the typed path (#9792)', () => {
  it('collapses when the path changes, with no effect to do it', async () => {
    presetSnapshots = { '/repo': { active: true, trustState: 'trusted', preambleLength: 3, seedLength: 0, preamble: 'hey', seed: '' } }
    open()
    fireEvent.change(field(), { target: { value: '/repo' } })
    fireEvent.click(screen.getByTestId('repo-preset-summary'))
    expect(screen.getByTestId('repo-preset-detail')).toBeInTheDocument()
    fireEvent.change(field(), { target: { value: '/repo2' } })
    expect(screen.queryByTestId('repo-preset-detail')).toBeNull()
  })
})
