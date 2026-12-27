// #10065: providers-blocked-create.yaml arms the mock's providers-blocked
// scenario before New Session opens, so list_providers answers with an unready
// provider and a BYOK provider with blocked connections.
const response = http.post('http://127.0.0.1:9876/maestro/providers-blocked/arm', { body: '' })
if (response.status !== 200) {
  throw new Error(`Mock providers-blocked arm failed (HTTP ${response.status})`)
}
