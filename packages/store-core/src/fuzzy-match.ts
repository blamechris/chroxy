/**
 * Fuzzy text matching shared by the dashboard's file and symbol pickers (#6758),
 * and available to the mobile `@` picker.
 *
 * A candidate matches when every character of the query appears in it, in order
 * (case-insensitive). Matches are scored so the closest one lists first:
 *
 *   - an exact substring match adds SUBSTRING_BONUS, so it outranks any scattered match.
 *     A candidate that contains the query as a substring is scored on that contiguous
 *     occurrence only (the best one if there are several); scattered alignments of the
 *     same letters elsewhere in the path are not considered for it
 *   - each matched character scores CHAR_SCORE
 *   - a character at a word boundary (start of the text, after `/` `-` `_` `.` or
 *     a space, or a lower-to-upper case change) adds BOUNDARY_BONUS
 *   - a character inside the file name (after the last `/`) adds NAME_BONUS
 *   - each pair of query characters matched next to each other adds ADJACENT_BONUS,
 *     so a longer contiguous run outranks the same letters scattered
 *
 * Otherwise the score is the best scattered alignment of the query. Equal scores are
 * ordered shorter candidate first, then original list order. The query is never
 * compiled to a regular expression, so `.`, `(`, `[`, `\` and `+` are plain characters.
 */

export const CHAR_SCORE = 1
export const BOUNDARY_BONUS = 8
export const NAME_BONUS = 3
export const ADJACENT_BONUS = 5
export const SUBSTRING_BONUS = 1000

const BOUNDARY_CHARS = '/-_. '

/** Lower-case one UTF-16 unit at a time so indexes stay aligned with the original. */
function foldCase(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const lower = ch.toLowerCase()
    out += lower.length === 1 ? lower : ch
  }
  return out
}

function isBoundary(text: string, j: number): boolean {
  if (j === 0) return true
  const prev = text[j - 1]!
  if (BOUNDARY_CHARS.includes(prev)) return true
  const cur = text[j]!
  return prev !== prev.toUpperCase() && cur !== cur.toLowerCase() && cur === cur.toUpperCase()
}

function nameStartOf(candidate: string): number {
  return candidate.lastIndexOf('/') + 1
}

/** What matching the character at `j` is worth, before any adjacency bonus. */
function charGain(candidate: string, j: number, nameStart: number): number {
  return CHAR_SCORE + (isBoundary(candidate, j) ? BOUNDARY_BONUS : 0) + (j >= nameStart ? NAME_BONUS : 0)
}

/**
 * Score `candidate` against `query`. Higher is better; null when the query is not a
 * subsequence of the candidate. An empty query scores 0 against anything.
 */
export function fuzzyScore(query: string, candidate: string): number | null {
  const m = query.length
  const n = candidate.length
  if (m === 0) return 0
  if (m > n) return null

  const q = foldCase(query)
  const c = foldCase(candidate)

  // A plain substring is scored on its best contiguous occurrence, never on a
  // scattered alignment that happens to pick up more word-start bonuses elsewhere.
  const nameStart = nameStartOf(candidate)
  if (c.includes(q)) {
    let bestRun = -Infinity
    for (let at = c.indexOf(q); at !== -1; at = c.indexOf(q, at + 1)) {
      let run = ADJACENT_BONUS * (m - 1)
      for (let k = 0; k < m; k++) run += charGain(candidate, at + k, nameStart)
      if (run > bestRun) bestRun = run
    }
    return bestRun + SUBSTRING_BONUS
  }

  // Cheap subsequence precheck: most candidates fail here and skip the alignment.
  let qi = 0
  for (let j = 0; j < n && qi < m; j++) {
    if (c[j] === q[qi]) qi++
  }
  if (qi < m) return null

  const gain: number[] = new Array(n)
  for (let j = 0; j < n; j++) gain[j] = charGain(candidate, j, nameStart)

  // prev[j]: best score with the previous query character matched at candidate[j].
  let prev: number[] = new Array(n).fill(-Infinity)
  for (let i = 0; i < m; i++) {
    const cur: number[] = new Array(n).fill(-Infinity)
    let bestBefore = -Infinity // max prev[k] for k < j
    for (let j = 0; j < n; j++) {
      if (c[j] === q[i]) {
        if (i === 0) {
          cur[j] = gain[j]!
        } else {
          let from = bestBefore
          if (j > 0 && prev[j - 1]! + ADJACENT_BONUS > from) from = prev[j - 1]! + ADJACENT_BONUS
          if (from > -Infinity) cur[j] = from + gain[j]!
        }
      }
      if (prev[j]! > bestBefore) bestBefore = prev[j]!
    }
    prev = cur
  }

  let best = -Infinity
  for (let j = 0; j < n; j++) if (prev[j]! > best) best = prev[j]!
  if (best === -Infinity) return null
  return best
}

/**
 * Return the items that match `query`, best first. `getText` supplies the text to
 * match; give an array to match on the best of several fields (for example a name
 * and a URI). An empty query returns the items in their original order.
 */
export function fuzzyRank<T>(
  query: string,
  items: readonly T[],
  getText: (item: T) => string | readonly string[],
): T[] {
  if (!query) return items.slice()
  const scored: { item: T; score: number; len: number; index: number }[] = []
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!
    const texts = getText(item)
    const list = typeof texts === 'string' ? [texts] : texts
    let score: number | null = null
    let len = 0
    for (const text of list) {
      const s = fuzzyScore(query, text)
      if (s !== null && (score === null || s > score || (s === score && text.length < len))) {
        score = s
        len = text.length
      }
    }
    if (score !== null) scored.push({ item, score, len, index })
  }
  scored.sort((a, b) => b.score - a.score || a.len - b.len || a.index - b.index)
  return scored.map(s => s.item)
}
