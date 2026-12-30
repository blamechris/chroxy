import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { App } from '../src/App'
import { useConnectionStore, createEmptySessionState } from '../src/store/connection'
import type { SessionState, FileListing, FileContent, GitStatusResult } from '../src/store/types'

// #9733 / #9743: mount the REAL <App /> on the Files view, with the opt-in IDE surface on and a
// file open, on the real store. The store's file requests are answered here (a tree of the
// dashboard's own kinds of rows, a git status with a branch, and a long file with one very long
// line), so the panel, the tree rows, the breadcrumb, the viewer and the surrounding shell are the
// production ones and nothing dials out. files-layout.test.mjs measures them in a real browser.
//
// ?branch=<name> is the git branch the breadcrumb shows.
const params = new URLSearchParams(window.location.search)
const BRANCH = params.get('branch') ?? 'fix/narrow-tree'
const ROOT = '/work/api'

const noop = () => {}
const listing: FileListing = {
  path: ROOT,
  parentPath: null,
  entries: [
    { name: 'src', isDirectory: true, size: null },
    { name: 'docs', isDirectory: true, size: null },
    { name: 'configuration-loader.ts', isDirectory: false, size: 18342 },
    { name: 'README.md', isDirectory: false, size: 4096 },
    { name: 'package.json', isDirectory: false, size: 1288 },
    { name: 'a-rather-long-file-name-that-wants-more-room-than-a-phone-gives.test.ts', isDirectory: false, size: 52113 },
  ],
  error: null,
}
// The open file lives at the root, so its row is in the listing above.
const OPEN_PATH = `${ROOT}/configuration-loader.ts`
const lines: string[] = []
for (let i = 1; i <= 400; i++) lines.push(`export const value${i} = computeSomething(${i}, 'line ${i}')`)
lines[3] = `const long = '${'a-long-line-of-text-'.repeat(40)}'`
const body = lines.join('\n')

let listingCb: ((l: FileListing) => void) | null = null
let contentCb: ((c: FileContent) => void) | null = null
let gitCb: ((g: GitStatusResult) => void) | null = null
const later = (fn: () => void) => { window.setTimeout(fn, 0) }

useConnectionStore.setState({
  connect: noop,
  connectLocal: noop,
  connectToServer: noop,
  retryConnection: noop,
  connectionPhase: 'connected',
  socket: null,
  viewMode: params.get('view') === 'git' ? 'git' : 'files',
  serverCapabilities: { ide: true },
  activeSessionId: 's1',
  sessions: [{ sessionId: 's1', name: 'Test', cwd: ROOT, type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null }],
  sessionStates: {
    s1: { ...createEmptySessionState(), isIdle: true, selectedFilePath: OPEN_PATH } as unknown as SessionState,
  },
  setFileBrowserCallback: (cb: ((l: FileListing) => void) | null) => { listingCb = cb },
  setFileContentCallback: (cb: ((c: FileContent) => void) | null) => { contentCb = cb },
  setGitStatusCallback: (cb: ((g: GitStatusResult) => void) | null) => { gitCb = cb },
  requestFileListing: () => later(() => listingCb?.(listing)),
  requestFileContent: (path: string) => later(() => contentCb?.({ path, content: body, language: 'typescript', size: body.length, truncated: false, error: null, requestId: null })),
  requestGitStatus: () => later(() => gitCb?.({ branch: BRANCH, staged: [], unstaged: [], untracked: [], error: null })),
  requestSymbols: noop,
} as never)

createRoot(document.getElementById('root')!).render(<App />)
