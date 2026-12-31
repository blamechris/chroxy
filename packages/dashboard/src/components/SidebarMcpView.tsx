/**
 * SidebarMcpView (#6820) — MCP server list in the sidebar panel slot.
 *
 * The desktop analogue of the mobile app's `SettingsBar.tsx` "MCP Servers (N)"
 * section: it renders the active session's `mcpServers` store field (already
 * carried in `connection.ts`, written by the `mcp_servers` broadcast handler)
 * as a status dot + name + status text per server.
 *
 * Status semantics mirror the mobile pattern: the dot is green only when a
 * server reports `connected` (a live status from an sdk/cli-mode session),
 * muted otherwise. claude-tui-mode sessions report `configured` (the config
 * declares the server but the PTY exposes no live connection status), which
 * renders muted — honest about the difference between "connected" and
 * "declared in config".
 *
 * #6824 — per-server enable/disable toggle. Rendered ONLY when the server
 * reports `canToggle` (the BYOK lane, which runs an in-daemon MCP fleet);
 * sdk/cli/tui servers stay read-only. Toggling sends `set_mcp_server_enabled`;
 * the switch is broadcast-driven (it reflects the server's re-emitted
 * `mcp_servers` state, not an optimistic guess), so a rejected toggle simply
 * never moves rather than flashing a wrong state.
 *
 * #6822 — a remote server that answered 401 reports `status: 'oauth-required'`
 * with an `authUrl`. The row shows an "Authorize" button that opens the URL in a
 * new tab (the browser lives on the user's device) plus a paste-code input for
 * the universal fallback (a remote/tunneled daemon whose loopback callback the
 * browser can't reach): the user pastes the code back and the daemon redeems it.
 * Both routes converge on the daemon-side redemption; the flow is broadcast-driven.
 *
 * #6999 — the "+ Add server" form (AddMcpServerForm) sends `add_mcp_server`;
 * each row gets a "Remove" action that sends `remove_mcp_server` after an
 * inline scope-confirm step (removal is scope-exact — the server reports
 * MCP_SERVER_NOT_FOUND rather than guessing which scope a same-named server
 * lives in). #7028: the `mcp_servers` entry now carries the scope the server is
 * defined in (`McpServer.scope`), so the confirm step pre-selects it — a
 * reported fact, not a guess, and the user still opens the strip and presses
 * Confirm. When the entry reports NO scope (unknown, or defined somewhere not
 * removable such as `<cwd>/.mcp.json`) the strip deliberately starts with NO
 * scope selected and Confirm stays disabled until the user picks one: a
 * pre-selected default there would let a single click delete from a scope
 * nobody chose.
 * Both mutations require the strict-primary token class
 * server-side; `mcpConfigForbiddenNonPrimary` (set the first time either is
 * actually refused with MCP_CONFIG_FORBIDDEN_NON_PRIMARY_CLIENT — see
 * message-handler.ts) disables + annotates both affordances rather than
 * leaving them clickable-but-doomed. Neither mutation has a dedicated result
 * type: success is simply the row appearing/disappearing from this same list
 * on the next `mcp_servers` broadcast.
 */
import { useEffect, useRef, useState } from 'react'
import { useConnectionStore } from '../store/connection'
import type { McpServer } from '@chroxy/store-core'
import type { McpConfigScope, McpServerOpResult } from '../store/types'
import { AddMcpServerForm } from './AddMcpServerForm'

// Module-level stable empty array so the store selector's fallback keeps a
// referentially-stable identity (avoids needless re-renders / render loops).
const EMPTY_MCP_SERVERS: McpServer[] = []

// #6824: a server is "on" when it isn't parked. Prefer the explicit `enabled`
// flag (BYOK emits it); fall back to the status so a pre-#6824 payload (no
// `enabled`) still reads sensibly.
function isServerEnabled(server: McpServer): boolean {
  if (typeof server.enabled === 'boolean') return server.enabled
  return server.status !== 'disabled'
}

export interface SidebarMcpViewProps {
  /**
   * Server list override (defaults to the active session's `mcpServers`). The
   * parent Sidebar already selects this for the collapsed-header metric, so it
   * passes the same array here to avoid a second store subscription; tests pass
   * a fixture directly.
   */
  servers?: McpServer[]
}

export function SidebarMcpView({ servers: serversProp }: SidebarMcpViewProps = {}) {
  const activeSessionId = useConnectionStore((s) => s.activeSessionId)
  const storeServers = useConnectionStore((s) => {
    const id = s.activeSessionId
    return id && s.sessionStates[id] ? s.sessionStates[id].mcpServers : EMPTY_MCP_SERVERS
  })
  const setMcpServerEnabled = useConnectionStore((s) => s.setMcpServerEnabled)
  const submitMcpAuthCode = useConnectionStore((s) => s.submitMcpAuthCode)
  const removeMcpServer = useConnectionStore((s) => s.removeMcpServer)
  const forbiddenNonPrimary = useConnectionStore((s) => s.mcpConfigForbiddenNonPrimary)
  const warning = useConnectionStore((s) => s.activeSessionId ? s.mcpConfigWarnings?.[s.activeSessionId] : null)
  const servers = serversProp ?? storeServers

  return (
    // Remount the rows and add form together on every session change, including
    // when two sessions report the same server name and scope (#10248).
    <div key={activeSessionId} className="sidebar-mcp-view" data-testid="sidebar-mcp-view">
      {warning && <p className="mcp-config-warning" role="status">{warning}</p>}
      {servers.length === 0 ? (
        <div className="sidebar-mcp-view-empty" data-testid="sidebar-mcp-view-empty">
          No MCP servers
        </div>
      ) : (
        <ul className="sidebar-mcp-view-list" data-testid="sidebar-mcp-view-list">
          {servers.map((server) => (
            <McpServerRow
              key={server.name}
              server={server}
              onToggle={setMcpServerEnabled}
              onSubmitAuthCode={submitMcpAuthCode}
              onRemove={removeMcpServer}
              removeDisabled={forbiddenNonPrimary}
            />
          ))}
        </ul>
      )}
      <AddMcpServerForm />
    </div>
  )
}

interface McpServerRowProps {
  server: McpServer
  onToggle: (server: string, enabled: boolean) => void
  onSubmitAuthCode: (server: string, code: string) => void
  onRemove: (name: string, scope: McpConfigScope, callback: (result: McpServerOpResult) => void) => void
  removeDisabled: boolean
}

function McpServerRow({ server, onToggle, onSubmitAuthCode, onRemove, removeDisabled }: McpServerRowProps) {
  const [code, setCode] = useState('')
  const [removeStep, setRemoveStep] = useState<'idle' | 'confirm' | 'removing'>('idle')
  // '' = no choice made yet. Removal is scope-EXACT server-side. #7028: the
  // starting value is the scope the server REPORTS for this entry (see
  // `openRemoveConfirm`); when it reports none there is nothing correct to
  // default to, and pre-selecting a guess would make a click-through delete from
  // a scope the user never picked — so the choice stays explicit and the confirm
  // button stays disabled until it is made (#6999).
  const [removeScope, setRemoveScope] = useState<McpConfigScope | ''>('')
  const [removeError, setRemoveError] = useState<string | null>(null)
  const removeGeneration = useRef(0)
  useEffect(() => {
    // A promotion can be published before the request's stamped ack arrives.
    // Retire the old strip and its callback; reopening uses the current scope.
    removeGeneration.current++
    setRemoveStep('idle')
    setRemoveError(null)
    setRemoveScope(server.scope ?? '')
    return () => { removeGeneration.current++ }
  }, [server.scope])
  const connected = server.status === 'connected'
  const enabled = isServerEnabled(server)
  const needsAuth = server.status === 'oauth-required'

  // Re-derived on every open (not captured once at mount) so a reopen after a
  // cancel starts from the server's current report rather than an abandoned
  // override, and so a row that has since started reporting a scope picks it up.
  const openRemoveConfirm = () => {
    setRemoveScope(server.scope ?? '')
    setRemoveError(null)
    setRemoveStep('confirm')
  }

  const confirmRemove = () => {
    if (removeScope === '') return // guarded by the disabled button; belt-and-braces
    const generation = ++removeGeneration.current
    setRemoveStep('removing')
    setRemoveError(null)
    onRemove(server.name, removeScope, (result) => {
      if (generation !== removeGeneration.current) return
      if (result.ok) {
        // The removal landed. The row may still be listed (#8561: the server
        // promoted a definition from another scope, or the removed definition
        // was the shadowed one), so close the strip here instead of waiting for
        // the row to unmount; a reopen re-derives the scope from the row's
        // CURRENT report. A row that did vanish simply unmounts.
        setRemoveStep('idle')
        setRemoveError(null)
        return
      }
      setRemoveStep('confirm')
      setRemoveError(result.message || 'Failed to remove MCP server.')
    })
  }

  return (
    <li className="sidebar-mcp-view-row" data-testid={`sidebar-mcp-view-row-${server.name}`}>
      <div className="sidebar-mcp-view-row-main">
        <span
          className={`sidebar-mcp-view-dot${connected ? ' connected' : ''}`}
          data-testid={`sidebar-mcp-view-dot-${server.name}`}
          data-status={server.status}
          aria-hidden="true"
        />
        <span className="sidebar-mcp-view-name" data-testid={`sidebar-mcp-view-name-${server.name}`}>
          {server.name}
        </span>
        <span className="sidebar-mcp-view-status" data-testid={`sidebar-mcp-view-status-${server.name}`}>
          {server.status}
        </span>
        {server.canToggle && (
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            className={`sidebar-mcp-view-toggle${enabled ? ' enabled' : ''}`}
            data-testid={`sidebar-mcp-view-toggle-${server.name}`}
            aria-label={`${enabled ? 'Disable' : 'Enable'} MCP server ${server.name}`}
            title={enabled ? 'Disable server' : 'Enable server'}
            onClick={() => onToggle(server.name, !enabled)}
          >
            {enabled ? 'On' : 'Off'}
          </button>
        )}
        {removeStep === 'idle' && (
          <button
            type="button"
            className="sidebar-mcp-view-remove"
            data-testid={`sidebar-mcp-view-remove-${server.name}`}
            disabled={removeDisabled}
            title={
              removeDisabled
                ? 'Removing MCP servers requires the primary API token'
                : `Remove MCP server ${server.name}`
            }
            aria-label={`Remove MCP server ${server.name}`}
            onClick={openRemoveConfirm}
          >
            Remove
          </button>
        )}
      </div>
      {removeStep !== 'idle' && (
        <div className="sidebar-mcp-view-remove-confirm" data-testid={`sidebar-mcp-view-remove-confirm-${server.name}`}>
          <select
            data-testid={`sidebar-mcp-view-remove-scope-${server.name}`}
            value={removeScope}
            disabled={removeStep === 'removing'}
            aria-label={`Scope to remove MCP server ${server.name} from`}
            onChange={(e) => setRemoveScope(e.target.value as McpConfigScope | '')}
          >
            <option value="">Select scope…</option>
            <option value="user">User scope</option>
            <option value="project">Project scope</option>
          </select>
          <button
            type="button"
            data-testid={`sidebar-mcp-view-remove-confirm-btn-${server.name}`}
            disabled={removeStep === 'removing' || removeScope === ''}
            title={
              removeScope === ''
                ? 'Pick which scope to remove this server from'
                : `Remove ${server.name} from ${removeScope} scope`
            }
            onClick={confirmRemove}
          >
            {removeStep === 'removing' ? 'Removing…' : 'Confirm remove'}
          </button>
          <button
            type="button"
            data-testid={`sidebar-mcp-view-remove-cancel-${server.name}`}
            disabled={removeStep === 'removing'}
            onClick={() => {
              setRemoveStep('idle')
              setRemoveError(null)
            }}
          >
            Cancel
          </button>
          <p
            className="sidebar-mcp-view-remove-hint"
            data-testid={`sidebar-mcp-view-remove-hint-${server.name}`}
          >
            {removeScope === ''
              ? "The server list doesn't report which scope this server is configured in, so pick the scope to remove it from — removal affects that scope only."
              : `Removes ${server.name} from ${removeScope} scope only${removeScope === server.scope ? ' (the scope it is configured in)' : ''}.`}
          </p>
          {removeError && (
            <p className="sidebar-mcp-view-remove-error" data-testid={`sidebar-mcp-view-remove-error-${server.name}`} role="alert">
              {removeError}
            </p>
          )}
        </div>
      )}
      {needsAuth && (
        <div className="sidebar-mcp-view-auth" data-testid={`sidebar-mcp-view-auth-${server.name}`}>
          {server.authUrl && (
            <a
              href={server.authUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="sidebar-mcp-view-authorize"
              data-testid={`sidebar-mcp-view-authorize-${server.name}`}
            >
              Authorize
            </a>
          )}
          <form
            className="sidebar-mcp-view-auth-form"
            onSubmit={(e) => {
              e.preventDefault()
              const trimmed = code.trim()
              if (!trimmed) return
              onSubmitAuthCode(server.name, trimmed)
              setCode('')
            }}
          >
            <input
              type="text"
              className="sidebar-mcp-view-auth-input"
              data-testid={`sidebar-mcp-view-auth-input-${server.name}`}
              placeholder="Paste authorization code"
              aria-label={`Authorization code for MCP server ${server.name}`}
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <button
              type="submit"
              className="sidebar-mcp-view-auth-submit"
              data-testid={`sidebar-mcp-view-auth-submit-${server.name}`}
              disabled={!code.trim()}
            >
              Submit
            </button>
          </form>
        </div>
      )}
    </li>
  )
}

/**
 * Collapsed-panel header metric for the MCP view — mirrors
 * `tokenViewCollapsedMetric`. Shows the configured/connected server count so a
 * user with the panel collapsed still sees at-a-glance MCP presence.
 */
export function mcpViewCollapsedMetric(servers: McpServer[]): string {
  if (servers.length === 0) return 'No MCP'
  return `${servers.length} server${servers.length === 1 ? '' : 's'}`
}
