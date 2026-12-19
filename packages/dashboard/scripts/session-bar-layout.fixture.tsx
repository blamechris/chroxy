import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { Sidebar, type RepoNode } from '../src/components/Sidebar'
import { SessionBar, type SessionTabData } from '../src/components/SessionBar'
import { ViewSwitcher } from '../src/components/ViewSwitcher'
import { FooterBar } from '../src/components/FooterBar'
import { applyTheme } from '../src/theme/theme-engine'
import { BUILT_IN_THEMES, getThemeById } from '../src/theme/themes'

// #9422: the real shell of the dashboard around the session tab bar, with the
// production styles: the `#app.with-sidebar` grid, the real Sidebar at the
// width App.tsx gives it by default (240px), and `.main-wrapper` holding the real
// SessionBar and ViewSwitcher. session-bar-layout.test.mjs measures whether the
// PAGE scrolls sideways at a phone width, and what the active tab does with a
// long name. The `<header>` is a stand-in (header-layout.test.mjs owns the real one).
//
// ?name=<text> is the active session's name; ?sessions=2 adds a second session, which
// is also what makes the bar show a close control (a lone session has none).
const params = new URLSearchParams(window.location.search)
// ?tunnel=warming is the footer's longest status label, "Tunnel warming up… (10/10)" (#9425).
const WARMING = params.get('tunnel') === 'warming'
// ?starting=1 marks the first session as still starting (#8222), on its tab and its sidebar row;
// ?starting=all marks the second one too (with ?sessions=2), so an active and an inactive one show.
const STARTING = params.get('starting') === '1' || params.get('starting') === 'all'
const STARTING_SECOND = params.get('starting') === 'all'
// ?theme=<id> applies a built-in theme the way the Settings panel does (applyTheme sets the
// colour variables on :root); the ids are read back by the test, so no list is kept there.
;(window as unknown as { __themeIds: string[] }).__themeIds = BUILT_IN_THEMES.map(t => t.id)
const THEME = params.get('theme')
if (THEME) applyTheme(getThemeById(THEME))
// ?sidebar=<px> is the sidebar's width (App.tsx's default is 240; the drag-resize minimum is 160).
// ?badges=worktree gives the first session's sidebar row the worktree badge; ?badges=all adds the
// stdin-lost and cost badges too (a container- or worktree-backed session is a slow start).
const SIDEBAR_WIDTH = Number(params.get('sidebar') ?? 240)
const BADGES = params.get('badges')
const NAME = params.get('name') ?? 'A long session name that cannot fit a phone'

const repos: RepoNode[] = [{
  path: '/work/api',
  name: 'api',
  source: 'auto',
  exists: true,
  activeSessions: [{ sessionId: 's1', name: NAME, isBusy: false, provider: 'smoke-acp', starting: STARTING || undefined,
    ...(BADGES ? { worktree: true } : {}),
    ...(BADGES === 'all' ? { stdinForwardingDisabled: true, cumulativeUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 1.23, turnsBilled: 1 } } : {}),
  }],
  resumableSessions: [],
}]
if (params.get('sessions') === '2') {
  repos[0].activeSessions.push({ sessionId: 's2', name: 'Second', isBusy: false, provider: 'codex', starting: STARTING_SECOND || undefined })
}

const noop = () => {}
// The tab's close control reports here, so the test can prove a click on it lands.
const closed: string[] = []
;(window as unknown as { __closed: string[] }).__closed = closed
// ?removable=1: a close takes the session out of the bar at once (no confirmation), the way a
// daemon reply does, so the focus the bar leaves behind can be read (#9794).
const REMOVABLE = params.get('removable') === '1'
// A tab press that switches reports here, and a rename that commits (#9789).
const switched: string[] = []
const renamed: Array<[string, string]> = []
;(window as unknown as { __switched: string[]; __renamed: Array<[string, string]> }).__switched = switched
;(window as unknown as { __renamed: Array<[string, string]> }).__renamed = renamed
const sessions: SessionTabData[] = [{
  sessionId: 's1',
  name: NAME,
  isBusy: false,
  isActive: true,
  cwd: '/work/api-service-with-a-long-name',
  model: 'claude-sonnet-4-5',
  provider: 'smoke-acp',
  starting: STARTING || undefined,
}]
// Two sessions when asked: the second is a plain tab beside the active one.
if (params.get('sessions') === '2') {
  // #9580: it carries a model so the inactive tab's chip (the active tab has none) is measurable.
  sessions.push({ sessionId: 's2', name: 'Second', isBusy: false, isActive: false, model: 'gpt-5.5', provider: 'codex', starting: STARTING_SECOND || undefined })
}

function Fixture() {
  const [tabs, setTabs] = useState(sessions)
  return (
    <div id="app" className="with-sidebar">
      <header style={{ height: 56, boxSizing: 'border-box' }} />
      <Sidebar
        repos={repos}
        activeSessionId="s1"
        isOpen
        width={SIDEBAR_WIDTH}
        filter=""
        serverStatus="connected"
        tunnelUrl={null}
        connectedClients={[]}
        activePrimaryClientId={null}
        onFilterChange={noop}
        onSessionClick={noop}
        onResumeSession={noop}
        onNewSession={noop}
        onToggle={noop}
        onContextMenu={noop}
      />
      <div className="main-wrapper">
        <SessionBar
          sessions={tabs}
          onSwitch={id => { switched.push(id) }}
          onClose={id => {
            closed.push(id)
            if (REMOVABLE) setTabs(prev => prev.filter(t => t.sessionId !== id))
          }}
          onRename={(id, name) => { renamed.push([id, name]) }}
          onNewSession={noop}
          onReorder={noop}
        />
        <ViewSwitcher
          viewMode="chat"
          setViewMode={noop}
          splitMode={null}
          setSplitMode={noop}
          persistSplitMode={noop}
          showChatTab
          showTerminalTab
          showConsoleTab
          unreadSystemCount={0}
          checkpointsOpen={false}
          setCheckpointsOpen={noop}
        />
        <div style={{ flex: 1 }} />
      </div>
      {/* The real footer: a grid item spanning both tracks, with a long cwd. #9580: the
          footer no longer repeats the model, cost or context; the header owns them. */}
      <FooterBar
        connectionPhase="connected"
        serverVersion="0.11.10"
        cwd="/Users/someone/Projects/a-repository-with-a-very-long-working-directory-name/packages/server"
        isBusy={false}
        agentCount={0}
        serverPhase={WARMING ? 'tunnel_warming' : undefined}
        tunnelProgress={WARMING ? { attempt: 10, maxAttempts: 10 } : undefined}
        onShowQr={noop}
        onShareSession={noop}
      />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
