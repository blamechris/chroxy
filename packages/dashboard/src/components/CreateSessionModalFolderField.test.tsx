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

function open(onCreate = vi.fn(), knownCwds: string[] = []) {
  let commits = 0
  render(
    <Profiler id="modal" onRender={() => { commits++ }}>
      <CreateSessionModal open onClose={vi.fn()} onCreate={onCreate} knownCwds={knownCwds} existingNames={[]} />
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
    // every step: the controlled field holds exactly what has been typed so far
    if (field().value !== value) throw new Error(`after ${value.length} characters the field holds ${field().value.length}`)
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

  it('types 300 characters one event at a time and the field holds all of them after each', () => {
    open()
    typeOneByOne(longPath(300))
    expect(field().value).toBe(longPath(300))
  })

  // A 5,000-character value is accepted and shown whole. A lost KEYSTROKE cannot fail
  // this (the value is set in one event); that is covered by the browser suite
  // (packages/server/tests/smoke-test.mjs) with real key events.
  it('accepts a 5,000-character value and shows it whole', async () => {
    open()
    fireEvent.change(field(), { target: { value: longPath(5000) } })
    await settle()
    expect(field().value).toBe(longPath(5000))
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

  it('ties the disabled Create button to the reason on screen', () => {
    open()
    fireEvent.change(field(), { target: { value: longPath(LIMIT + 1) } })
    const create = screen.getByRole('button', { name: 'Create' })
    expect(create.getAttribute('aria-describedby')).toBe('cwd-too-long')
    expect(document.getElementById('cwd-too-long')).not.toBeNull()
  })

  it('keeps the reason on screen, once, while the folder browser replaces the field', () => {
    open()
    fireEvent.change(field(), { target: { value: longPath(LIMIT + 1) } })
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    expect(screen.queryByLabelText('Working directory')).toBeNull()
    expect(document.querySelectorAll('#cwd-too-long')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()
  })

  it('sends nothing longer than the limit when the untrimmed path is over it but the trimmed one is not', async () => {
    open()
    const trimmed = '/' + 'a'.repeat(LIMIT - 9) + '/b' // 4090 characters
    fireEvent.change(field(), { target: { value: ' '.repeat(10) + trimmed } })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Browse directories' }))
    await settle()
    const sent = [
      ...requestDirectoryListing.mock.calls.map(c => c[0]),
      ...requestDirectoryListingFor.mock.calls.map(c => (c as unknown as string[])[0]),
      ...requestGitRepoCheck.mock.calls.map(c => c[0]),
      ...requestSessionPreset.mock.calls.map(c => (c as unknown as string[])[0]),
    ] as string[]
    expect(sent.length).toBeGreaterThan(0)
    expect(Math.max(...sent.map(p => p.length))).toBeLessThanOrEqual(LIMIT)
  })

  it('creates normally for a path that fits', () => {
    const { onCreate } = open()
    fireEvent.change(screen.getByLabelText('Session name'), { target: { value: 'my session' } })
    fireEvent.change(field(), { target: { value: longPath(LIMIT) } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(onCreate).toHaveBeenCalledTimes(1)
  })
})

describe('spaces around the typed path change nothing the person sees (#9792)', () => {
  const KNOWN = ['/home/me/repo', '/home/me/other']
  const options = () => Array.from(document.querySelectorAll('.cwd-suggestion-path')).map(o => o.textContent)
  const HINT = /new directory/i

  it.each([
    ['leading', '          /home/me/repo'],
    ['trailing', '/home/me/repo          '],
    ['both', '   /home/me/repo   '],
  ])('an existing folder with %s spaces shows no hint and the same suggestions as without', (_name, typed) => {
    open(vi.fn(), KNOWN)
    fireEvent.change(field(), { target: { value: '/home/me/repo' } })
    const plain = options()
    expect(plain).toEqual(['/home/me/repo'])
    expect(screen.queryByText(HINT)).toBeNull()
    fireEvent.change(field(), { target: { value: typed } })
    expect(options()).toEqual(plain)
    expect(screen.queryByText(HINT)).toBeNull()
  })

  it('a missing folder with spaces around it still shows the hint', () => {
    open(vi.fn(), KNOWN)
    fireEvent.change(field(), { target: { value: '   /home/me/nope  ' } })
    expect(screen.queryByText(HINT)).not.toBeNull()
  })

  it('a field of only spaces shows no hint', () => {
    open(vi.fn(), KNOWN)
    fireEvent.change(field(), { target: { value: '     ' } })
    expect(screen.queryByText(HINT)).toBeNull()
  })
})

describe('the preset preview and a reopened dialog (#9792)', () => {
  it('starts collapsed after the dialog is closed and reopened on the same path', () => {
    presetSnapshots = { '/repo': { active: true, trustState: 'trusted', preambleLength: 3, seedLength: 0, preamble: 'hey', seed: '' } }
    const view = render(<CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} knownCwds={[]} existingNames={[]} />)
    fireEvent.change(field(), { target: { value: '/repo' } })
    fireEvent.click(screen.getByTestId('repo-preset-summary'))
    expect(screen.getByTestId('repo-preset-detail')).toBeInTheDocument()
    view.rerender(<CreateSessionModal open={false} onClose={vi.fn()} onCreate={vi.fn()} knownCwds={[]} existingNames={[]} />)
    view.rerender(<CreateSessionModal open onClose={vi.fn()} onCreate={vi.fn()} knownCwds={[]} existingNames={[]} />)
    fireEvent.change(field(), { target: { value: '/repo' } })
    expect(screen.getByTestId('repo-preset-summary')).toBeInTheDocument()
    expect(screen.queryByTestId('repo-preset-detail')).toBeNull()
  })
})

describe('the autocomplete hook and the shared listing slot (#9792)', () => {
  it('does not write the slot for text it never registered in', () => {
    open()
    const before = setDirectoryListingCallback.mock.calls.length
    typeOneByOne('abcdefghij') // no separator: nothing to look up, nothing of ours to clear
    expect(setDirectoryListingCallback.mock.calls.length - before).toBe(0)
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
