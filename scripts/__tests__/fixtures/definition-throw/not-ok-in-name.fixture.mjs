// Fixture (#7739): test names and diagnostics that merely contain "not ok".
import { it } from 'node:test'
it('not ok 1 - a name that looks like a result line', () => {})
it('prints a lookalike', () => { console.log('not ok 9 - printed by a test body') })
