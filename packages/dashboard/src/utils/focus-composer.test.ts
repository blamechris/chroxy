import { afterEach, describe, expect, it } from 'vitest'
import { focusComposer } from './focus-composer'

afterEach(() => { document.body.innerHTML = '' })

describe('focusComposer', () => {
  it('focuses the input bar textarea', () => {
    document.body.innerHTML = '<div class="input-bar"><textarea></textarea></div><button id="b">x</button>'
    document.getElementById('b')!.focus()
    focusComposer()
    expect(document.activeElement).toBe(document.querySelector('.input-bar textarea'))
  })
  it('does nothing when the composer is not mounted', () => {
    document.body.innerHTML = '<button id="b">x</button>'
    document.getElementById('b')!.focus()
    expect(() => focusComposer()).not.toThrow()
    expect(document.activeElement).toBe(document.getElementById('b'))
  })
})
