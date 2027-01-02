// Inputs leave this lane when sendMessage is called, not when the turn finishes.
export function runInputLane(session, work) {
  const lane = session._inputLane ??= { active: false, pending: [] }
  const start = (task) => {
    lane.active = true
    lane.preparing = true
    let finished = false
    const finish = (resumeDrain = true) => {
      if (finished) return
      finished = true
      lane.active = false
      lane.preparing = false
      const next = lane.pending.shift()
      if (next) {
        try { Promise.resolve(start(next.work)).then(next.resolve, next.reject) }
        catch (err) { next.reject(err) }
      }
      if (resumeDrain) session._resumeInputDrain?.()
    }
    let result
    try { result = task(finish) } catch (err) { finish(); throw err }
    if (result && typeof result.then === 'function') return result.finally(finish)
    finish()
    return result
  }
  if (!lane.active) return start(work)
  return new Promise((resolve, reject) => lane.pending.push({ work, resolve, reject }))
}

export function cancelInputPreparations(session) {
  for (const cancel of [...(session._inputPreparations ?? [])]) cancel()
}
