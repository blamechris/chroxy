/**
 * Drop a point's trailing TAP directive or comment: the first `#` that follows
 * whitespace and precedes whitespace, together with the whitespace run before
 * it. A `#` preceded by whitespace cannot be escaped (`\\#`), so no escape check
 * is needed. Linear in the input (#9553): the previous
 * `raw.replace(/\s+(?<!\\)#\s.*$/, '')` retried a `\s+` run from every start
 * position and was quadratic on a long run of whitespace.
 *
 * Exact semantics of that regex are kept, including `.*$`: `.` does not match
 * `\n`, `\r`, `\u2028` or `\u2029`, so a `#\s` is only a directive if no such
 * terminator follows its whitespace character. Every candidate therefore starts
 * at or after the last terminator, less one (the `\s` itself may be it).
 * `trimEnd` and `\s` agree on the whitespace set (WhiteSpace + LineTerminator).
 */
export function stripDirective(raw) {
  let lastTerminator = -1
  for (let i = raw.length - 1; i >= 0; i--) {
    const c = raw.charCodeAt(i)
    if (c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029) { lastTerminator = i; break }
  }
  const candidate = /(?<=\s)#\s/g
  candidate.lastIndex = Math.max(0, lastTerminator - 1)
  const m = candidate.exec(raw)
  return m ? raw.slice(0, m.index).trimEnd() : raw
}
