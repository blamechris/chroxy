import { useEffect, useState } from 'react'
import { STANDARD_PERMISSION_MODES } from '@chroxy/store-core'
import { getDefaultPermissionMode, setDefaultPermissionMode } from '../hooks/useTauriIPC'

interface DefaultPermissionsSettingProps {
  allowAuto: boolean
  runningAutoAllowed?: boolean
}

export function DefaultPermissionsSetting({ allowAuto, runningAutoAllowed }: DefaultPermissionsSettingProps) {
  const [mode, setMode] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const canSelectAuto = allowAuto && runningAutoAllowed === true

  useEffect(() => {
    let open = true
    getDefaultPermissionMode().then(saved => {
      if (!open) return
      if (!STANDARD_PERMISSION_MODES.some(({ id }) => id === saved)) {
        throw new Error('The desktop app returned an unknown default permissions mode.')
      }
      setMode(saved)
    }).catch(err => {
      if (!open) return
      const message = err instanceof Error ? err.message : String(err)
      setError(/not found|not allowed/i.test(message)
        ? 'Open Settings in an updated Chroxy desktop app to change default permissions.'
        : message)
    })
    return () => { open = false }
  }, [])

  async function changeMode(next: string) {
    if (saving || mode === null || next === mode || (next === 'auto' && !canSelectAuto)) return
    setSaving(true)
    setError(null)
    try {
      if (await setDefaultPermissionMode(next)) setMode(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="settings-field">
      <label htmlFor="default-permissions">Default permissions</label>
      <select
        id="default-permissions"
        value={mode ?? 'approve'}
        onChange={event => { void changeMode(event.target.value) }}
        disabled={mode === null || saving}
        aria-describedby="default-permissions-hint"
      >
        {STANDARD_PERMISSION_MODES.map(({ id, label }) => (
          <option key={id} value={id} disabled={id === 'auto' && !canSelectAuto}>{label}</option>
        ))}
      </select>
      <p className="settings-hint" id="default-permissions-hint">
        Applies to new sessions on this computer. Providers use Approve when the selected mode is unavailable.
        {!allowAuto && ' Enable Auto in Security to make it available.'}
        {allowAuto && runningAutoAllowed === false && ' The running daemon needs to restart before Auto is available.'}
      </p>
      {error && <p className="settings-hint" role="alert">{error}</p>}
    </div>
  )
}
