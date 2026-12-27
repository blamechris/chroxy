// #10065: providers-blocked-create.yaml runs this from onFlowComplete, pass or
// fail, so the next flow's New Session sees the mock's default ready providers.
const response = http.post('http://127.0.0.1:9876/maestro/providers-blocked/reset', { body: '' })
if (response.status !== 200) {
  throw new Error(`Mock providers-blocked reset failed (HTTP ${response.status})`)
}
