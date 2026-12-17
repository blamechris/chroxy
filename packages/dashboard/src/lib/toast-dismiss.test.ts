import { describe, it, expect } from 'vitest'
import { toastDismissList } from './toast-dismiss'

describe('toastDismissList', () => {
  const errors = [{ id: 'e1' }, { id: 'w1' }]
  it('an entry in serverErrors (error or warning severity) is dismissed as a server error', () => {
    expect(toastDismissList('e1', errors)).toBe('server-error')
    expect(toastDismissList('w1', errors)).toBe('server-error')
  })
  it('anything else is an info notification', () => {
    expect(toastDismissList('i1', errors)).toBe('info')
    expect(toastDismissList('i1', [])).toBe('info')
  })
})
