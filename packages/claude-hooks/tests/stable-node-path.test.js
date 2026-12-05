// #9529: hooks must not embed a versioned Homebrew Cellar node path.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stableNodePath, defaultNodePath, installHooks, HOOK_EVENTS } from '../src/installer.js'

const BIN = '/opt/somewhere/chroxy/packages/claude-hooks/bin/chroxy-hooks.js'
const CELLAR = '/opt/homebrew/Cellar/node@22/22.23.2_1/bin/node'
const OPT = '/opt/homebrew/opt/node@22/bin/node'

function seams(map, present = Object.keys(map)) {
  return {
    existsSync: (p) => present.includes(p),
    realpathSync: (p) => {
      if (!(p in map)) throw new Error(`ENOENT ${p}`)
      return map[p]
    },
  }
}

describe('stableNodePath', () => {
  it('maps a Cellar path to the opt path when both resolve to the same binary', () => {
    assert.equal(stableNodePath(CELLAR, seams({ [OPT]: CELLAR, [CELLAR]: CELLAR })), OPT)
  })

  it('handles /usr/local and Linuxbrew prefixes', () => {
    for (const prefix of ['/usr/local', '/home/linuxbrew/.linuxbrew']) {
      const cellar = `${prefix}/Cellar/node/23.1.0/bin/node`
      const opt = `${prefix}/opt/node/bin/node`
      assert.equal(stableNodePath(cellar, seams({ [opt]: cellar, [cellar]: cellar })), opt)
    }
  })

  it('keeps execPath when the opt path is missing', () => {
    assert.equal(stableNodePath(CELLAR, seams({ [OPT]: CELLAR, [CELLAR]: CELLAR }, [CELLAR])), CELLAR)
  })

  it('keeps execPath when the opt path points at a different binary', () => {
    const other = '/opt/homebrew/Cellar/node@22/22.99.0/bin/node'
    assert.equal(stableNodePath(CELLAR, seams({ [OPT]: other, [CELLAR]: CELLAR })), CELLAR)
  })

  it('leaves a non-Homebrew path unchanged', () => {
    const s = seams({})
    assert.equal(stableNodePath('/usr/local/bin/node', s), '/usr/local/bin/node')
    assert.equal(stableNodePath('/Users/x/.nvm/versions/node/v22/bin/node', s), '/Users/x/.nvm/versions/node/v22/bin/node')
  })

  it('returns execPath on any fs error', () => {
    const boom = () => { throw new Error('EACCES') }
    assert.equal(stableNodePath(CELLAR, { existsSync: () => true, realpathSync: boom }), CELLAR)
    assert.equal(stableNodePath(CELLAR, { existsSync: boom, realpathSync: boom }), CELLAR)
  })
})

describe('defaultNodePath', () => {
  it('uses CHROXY_HOOKS_NODE as-is when set and non-empty', () => {
    const s = seams({ [OPT]: CELLAR, [CELLAR]: CELLAR })
    assert.equal(defaultNodePath({ CHROXY_HOOKS_NODE: '/custom/node' }, CELLAR, s), '/custom/node')
  })

  it('ignores an empty override and falls back to the stable path', () => {
    const s = seams({ [OPT]: CELLAR, [CELLAR]: CELLAR })
    assert.equal(defaultNodePath({ CHROXY_HOOKS_NODE: '' }, CELLAR, s), OPT)
    assert.equal(defaultNodePath({}, CELLAR, s), OPT)
  })
})

describe('installHooks node path', () => {
  function settingsPath() {
    return join(mkdtempSync(join(tmpdir(), 'hooks-node-')), 'settings.json')
  }

  it('installHooks embeds the CHROXY_HOOKS_NODE override by default', () => {
    const path = settingsPath()
    const prev = process.env.CHROXY_HOOKS_NODE
    process.env.CHROXY_HOOKS_NODE = '/override/bin/node'
    try {
      installHooks({ settingsPath: path, binPath: BIN })
    } finally {
      if (prev === undefined) delete process.env.CHROXY_HOOKS_NODE
      else process.env.CHROXY_HOOKS_NODE = prev
    }
    const cmds = JSON.stringify(JSON.parse(readFileSync(path, 'utf-8')).hooks)
    assert.ok(cmds.includes("'/override/bin/node' "), 'override node path embedded')
  })

  it('re-install with a different node path converges, leaving only the new node path', () => {
    const path = settingsPath()
    installHooks({ settingsPath: path, binPath: BIN, nodePath: CELLAR })
    const countOurs = () => {
      const hooks = JSON.parse(readFileSync(path, 'utf-8')).hooks
      return Object.fromEntries(HOOK_EVENTS.map((event) => [
        event,
        (hooks[event] || []).flatMap((g) => g.hooks || []).filter((h) => h.command.includes('chroxy-hooks.js')),
      ]))
    }
    const first = Object.fromEntries(Object.entries(countOurs()).map(([e, v]) => [e, v.length]))
    installHooks({ settingsPath: path, binPath: BIN, nodePath: OPT })
    for (const [event, ours] of Object.entries(countOurs())) {
      assert.equal(ours.length, first[event], `${event}: same entry count, no accumulation`)
      assert.ok(ours.length >= 1, `${event}: registered`)
      for (const h of ours) assert.ok(h.command.startsWith(`'${OPT}' `), `${event}: uses the new node path`)
    }
  })
})
