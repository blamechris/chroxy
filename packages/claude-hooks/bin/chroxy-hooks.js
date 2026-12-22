#!/usr/bin/env node
/**
 * chroxy-hooks — CLI entry (#5413 Phase 4).
 *
 *   chroxy-hooks install     register hook emitters in ~/.claude/settings.json
 *                            (idempotent; CHROXY_HOOKS_SETTINGS_PATH overrides)
 *   chroxy-hooks uninstall   remove ONLY chroxy-hooks entries
 *   chroxy-hooks install|uninstall --codex
 *                            the same for Codex's hooks.json
 *                            ($CODEX_HOME/hooks.json, else ~/.codex/hooks.json;
 *                            CHROXY_HOOKS_CODEX_PATH overrides)
 *   chroxy-hooks emit <t> [--source claude-hooks|codex-hooks]
 *                            hook mode: read stdin payload, POST to the
 *                            daemon's /api/events, ALWAYS exit 0 silently
 *
 * `emit` is what Claude Code invokes on every hook fire — it must never
 * exit non-zero, never print to stdout, and stay under the ~100ms budget
 * (no npx, short fetch timeout, fail-silent when the daemon is down).
 */

import { runEmit } from '../src/emit.js'
import { installHooks, uninstallHooks, installIndyHook, uninstallIndyHook, defaultSettingsPath, defaultCodexHooksPath, CODEX_TARGET, HOOK_EVENTS } from '../src/installer.js'

const MAX_STDIN_BYTES = 1024 * 1024
const STDIN_TIMEOUT_MS = 1000

function readStdin() {
  return new Promise((resolvePromise) => {
    let buf = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolvePromise(buf)
    }
    // Hooks always close stdin promptly; the timer is a backstop so a
    // misbehaving parent can't wedge the emitter past its budget.
    const timer = setTimeout(finish, STDIN_TIMEOUT_MS)
    timer.unref?.()
    process.stdin.setEncoding('utf-8')
    process.stdin.on('data', (chunk) => {
      buf += chunk
      if (buf.length > MAX_STDIN_BYTES) finish()
    })
    process.stdin.on('end', finish)
    process.stdin.on('error', finish)
  })
}

function usage() {
  process.stderr.write(
    'Usage: chroxy-hooks <install|uninstall> [--codex|--codex-indy] | emit <type> [--source <src>]\n' +
    '  install     register Claude Code hooks (idempotent); --codex targets Codex hooks.json\n' +
    '  uninstall   remove chroxy-hooks entries only; --codex targets Codex hooks.json\n' +
    '  --codex-indy manages the Codex Indy startup reader only\n' +
    '  emit <t>    hook mode (reads stdin, POSTs to chroxy, always exits 0)\n'
  )
}

/** Split `emit` args into the event name and the optional `--source` value. */
function parseEmitArgs(args) {
  let hookEventArg = null
  let source = null
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--source') {
      source = args[i + 1] ?? null
      i++
    } else if (args[i].startsWith('--source=')) {
      source = args[i].slice('--source='.length)
    } else if (hookEventArg === null && !args[i].startsWith('--')) {
      hookEventArg = args[i]
    }
  }
  return { hookEventArg, source }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)

  if (command === 'emit') {
    // Hook context: every failure is silent, exit code is ALWAYS 0, and
    // NOTHING is ever written to stdout (for Codex PermissionRequest a stdout
    // JSON could be read as a decision).
    try {
      const stdinText = await readStdin()
      const { hookEventArg, source } = parseEmitArgs(rest)
      await runEmit({ hookEventArg, source: source ?? undefined, stdinText })
    } catch {
      // swallow — never break the host agent
    }
    process.exit(0)
  }

  const codex = rest.includes('--codex')
  const indy = rest.includes('--codex-indy')

  if (command === 'install' || command === 'uninstall') {
    const unknown = rest.filter((a) => a !== '--codex' && a !== '--codex-indy')
    if (unknown.length > 0) {
      process.stderr.write(`chroxy-hooks: unknown argument(s): ${unknown.join(' ')}\n`)
      usage()
      process.exit(1)
    }
    if (codex && indy) {
      usage()
      process.exit(1)
    }
    if (indy) {
      try {
        if (command === 'install') {
          const { settingsPath, backupPath } = installIndyHook()
          process.stdout.write(`chroxy-hooks: Indy startup reader registered in ${settingsPath}\n`)
          if (backupPath) process.stdout.write(`Original hooks backed up to ${backupPath}\n`)
          process.stdout.write('Review the startup reader in Codex Settings > Hooks or /hooks.\n')
        } else {
          process.stdout.write(`chroxy-hooks: Indy startup reader removed from ${uninstallIndyHook()}\n`)
        }
        process.exit(0)
      } catch (err) {
        process.stderr.write(`chroxy-hooks: ${command} failed: ${err.message}\n`)
        process.exit(1)
      }
    }
  }

  if (command === 'install') {
    try {
      if (codex) {
        const path = installHooks({ settingsPath: defaultCodexHooksPath(), target: CODEX_TARGET })
        process.stdout.write(`chroxy-hooks: hooks registered in ${path}\n`)
        process.stdout.write(`Events: ${CODEX_TARGET.events.join(', ')}\n`)
        process.stdout.write('Codex runs only hooks you have trusted: open Settings > Hooks in the Codex desktop app (or /hooks in the CLI) and trust the chroxy-hooks entries.\n')
        process.stdout.write('Re-run any time (idempotent). Remove with: chroxy-hooks uninstall --codex\n')
        process.exit(0)
      }
      const path = installHooks({ settingsPath: defaultSettingsPath() })
      process.stdout.write(`chroxy-hooks: hooks registered in ${path}\n`)
      process.stdout.write(`Events: ${HOOK_EVENTS.join(', ')}\n`)
      process.stdout.write('Re-run any time (idempotent). Remove with: chroxy-hooks uninstall\n')
      process.exit(0)
    } catch (err) {
      process.stderr.write(`chroxy-hooks: install failed: ${err.message}\n`)
      process.exit(1)
    }
  }

  if (command === 'uninstall') {
    try {
      const path = codex
        ? uninstallHooks({ settingsPath: defaultCodexHooksPath() })
        : uninstallHooks({ settingsPath: defaultSettingsPath() })
      process.stdout.write(`chroxy-hooks: chroxy-hooks entries removed from ${path}\n`)
      process.exit(0)
    } catch (err) {
      process.stderr.write(`chroxy-hooks: uninstall failed: ${err.message}\n`)
      process.exit(1)
    }
  }

  usage()
  process.exit(command ? 1 : 0)
}

main()
