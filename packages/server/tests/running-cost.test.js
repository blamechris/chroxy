import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SdkTurnCosts } from '../src/running-cost.js'

test('a late observation already covered by the next total contributes exactly zero', () => {
  const costs = new SdkTurnCosts()
  for (const seq of [1, 2]) costs.begin(seq, { sessionId: 'x', cost: 0 })
  const contributions = []
  for (const seq of [2, 1]) {
    costs.observe({ turnSeq: seq, sessionId: 'x', cost: seq === 1 ? 0.1 : 0.5 })
    costs.settle(seq, charge => contributions.push(charge.cost))
    costs.end(seq)
  }
  assert.deepEqual(contributions, [0.5, 0])
})

test('three overlapping queries preserve both boundaries in every raw result order', () => {
  for (const order of [[1, 2, 3], [1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]]) {
    const costs = new SdkTurnCosts()
    let spend = 4
    let latest
    for (const seq of [1, 2, 3]) costs.begin(seq, { sessionId: 'x', cost: 4 })
    for (const seq of order) {
      costs.observe({ turnSeq: seq, sessionId: seq === 3 ? 'y' : 'x', cost: [4, 5, 1, 2][seq] })
      costs.settle(seq, (charge, baseline) => {
        spend += charge.cost
        if (baseline) latest = baseline
      })
      costs.end(seq)
    }
    assert.equal(spend, 8, `order ${order} should count 4 + 1 + 1 + 2`)
    assert.equal(latest.sessionId, 'y')
    assert.equal(latest.cost, 2)
  }
})
