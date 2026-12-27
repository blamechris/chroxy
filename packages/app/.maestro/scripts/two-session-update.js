// #9948: Maestro runs this on the host while the session overview is open. It
// asks the mock for the update that session B must show before it is chosen.
// The mock answers the same way under its no-update fault; only the screen can
// tell whether the update arrived.
const response = http.post('http://127.0.0.1:9876/maestro/two-session/update', { body: '' })
let result
try {
  result = JSON.parse(response.body)
} catch {
  throw new Error(`Mock two-session update returned invalid JSON (HTTP ${response.status})`)
}
if (response.status !== 200 || result.ok !== true) {
  throw new Error(`Mock two-session update failed (HTTP ${response.status})`)
}
