/**
 * #6763 — the dashboard's document contract must equal the server's and the
 * mobile app's, in BOTH directions.
 *
 * The dashboard keeps its own constants (the server is plain JS behind a built
 * protocol dist), so this test reads the other two sources' text and compares
 * sets: a type or limit added or removed on any side goes red. Each extraction
 * asserts it found something, so a renamed constant fails instead of comparing
 * two empty sets.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  ALLOWED_DOCUMENT_TYPES,
  DOCUMENT_EXTENSION_TYPES,
  MAX_ATTACHMENT_COUNT,
  MAX_DOCUMENT_SIZE,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from './document-utils'
import { ALLOWED_IMAGE_TYPES, MAX_IMAGE_SIZE } from './image-utils'

const REPO = resolve(__dirname, '../../../..')
const read = (rel: string) => readFileSync(resolve(REPO, rel), 'utf8')

/** The quoted strings inside the `[...]` or `new Set([...])` that follows `name =`. */
function stringList(src: string, name: string): string[] {
  const m = new RegExp(`${name}\\s*=\\s*(?:new Set\\()?\\[([^\\]]*)\\]`).exec(src)
  const body = m?.[1]
  if (body === undefined) throw new Error(`could not find ${name}`)
  const out = [...body.matchAll(/'([^']+)'/g)].map(x => x[1] as string)
  if (out.length === 0) throw new Error(`${name} is empty`)
  return out
}

/** `name = 5 * 1024 * 1024` → bytes (digits and `*` only). */
function numberExpr(src: string, name: string): number {
  const m = new RegExp(`${name}\\s*=\\s*([0-9 *]+?)\\s*;?\\s*(?://|$)`, 'm').exec(src)
  const expr = m?.[1]
  if (expr === undefined || !/^\d+( \* \d+)*$/.test(expr.trim())) throw new Error(`could not read ${name}`)
  return expr.trim().split('*').reduce((a, b) => a * Number(b), 1)
}

function sameSet(a: readonly string[], b: readonly string[]) {
  return {
    onlyA: a.filter(x => !b.includes(x)),
    onlyB: b.filter(x => !a.includes(x)),
  }
}

describe('document contract parity', () => {
  const server = read('packages/server/src/handler-utils.js')
  const mobile = read('packages/app/src/utils/attachments.ts')

  it('accepts exactly the server document types (both directions)', () => {
    const diff = sameSet(ALLOWED_DOCUMENT_TYPES, stringList(server, 'ALLOWED_DOC_TYPES'))
    expect(diff).toEqual({ onlyA: [], onlyB: [] })
  })

  it('accepts exactly the mobile app document types (both directions)', () => {
    const diff = sameSet(ALLOWED_DOCUMENT_TYPES, stringList(mobile, 'SUPPORTED_DOC_TYPES'))
    expect(diff).toEqual({ onlyA: [], onlyB: [] })
  })

  it('accepts exactly the server image types (both directions)', () => {
    const diff = sameSet(ALLOWED_IMAGE_TYPES, stringList(server, 'ALLOWED_IMAGE_TYPES'))
    expect(diff).toEqual({ onlyA: [], onlyB: [] })
  })

  it('has an extension for every accepted type and none for a type the server refuses', () => {
    const mapped = Object.values(DOCUMENT_EXTENSION_TYPES)
    expect(sameSet(mapped, ALLOWED_DOCUMENT_TYPES)).toEqual({ onlyA: [], onlyB: [] })
  })

  it('uses the server size and count limits', () => {
    expect(MAX_DOCUMENT_SIZE).toBe(numberExpr(server, 'MAX_DOCUMENT_SIZE'))
    expect(MAX_IMAGE_SIZE).toBe(numberExpr(server, 'MAX_IMAGE_SIZE'))
    expect(MAX_ATTACHMENT_COUNT).toBe(numberExpr(server, 'MAX_ATTACHMENT_COUNT'))
    expect(MAX_DOCUMENT_SIZE).toBe(numberExpr(mobile, 'MAX_DOCUMENT_SIZE'))
  })

  it('keeps the total attachment budget inside the default WebSocket frame, encrypted', () => {
    const payload = numberExpr(read('packages/server/src/config.js'), 'DEFAULT_MAX_PAYLOAD_BYTES')
    // decoded → base64 in the JSON (4/3) → base64 again in the secretbox envelope (4/3).
    const worstFrame = Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES * 4 / 3 * 4 / 3)
    expect(worstFrame).toBeLessThan(payload)
  })
})
