// #9948: reply-after-reconnect.yaml runs this from onFlowComplete, pass or fail.
// It drops the two-session scenario, including an arm that no reconnect
// consumed, so the next flow's login gets the mock's ordinary session.
const response = http.post('http://127.0.0.1:9876/maestro/two-session/reset', { body: '' })
if (response.status !== 200) {
  throw new Error(`Mock two-session reset failed (HTTP ${response.status})`)
}
