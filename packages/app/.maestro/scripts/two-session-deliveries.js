// #9948: Maestro runs this on the host after the reply arrived. The mock records
// the session each user message was delivered to; the message the flow sent
// (ROUTE_TOKEN) must have reached session B exactly once and session A never.
const expectedB = 'mock-sess-2'
const forbiddenA = 'mock-sess-1'
if (typeof ROUTE_TOKEN === 'undefined' || !ROUTE_TOKEN) {
  throw new Error('ROUTE_TOKEN must name the message the flow sent')
}
const response = http.get('http://127.0.0.1:9876/maestro/two-session/deliveries')
let result
try {
  result = JSON.parse(response.body)
} catch {
  throw new Error(`Mock two-session deliveries returned invalid JSON (HTTP ${response.status})`)
}
if (response.status !== 200 || !Array.isArray(result.deliveries)) {
  throw new Error(`Mock two-session deliveries failed (HTTP ${response.status})`)
}
let inB = 0
let inA = 0
for (const delivery of result.deliveries) {
  // The client's composer text arrives with a trailing line break; compare the message itself.
  if (typeof delivery.text !== 'string' || delivery.text.trim() !== ROUTE_TOKEN) continue
  if (delivery.sessionId === expectedB) inB++
  else if (delivery.sessionId === forbiddenA) inA++
}
if (inB !== 1 || inA !== 0) {
  throw new Error(`Expected "${ROUTE_TOKEN}" once in Beta and never in Alpha; saw ${inB} in Beta and ${inA} in Alpha (${JSON.stringify(result.deliveries)})`)
}
output.routeDeliveries = `${inB} in Beta, ${inA} in Alpha`
