#!/usr/bin/env node
/**
 * Chroxy CLI entry point.
 *
 * Command implementations live in cli/ modules. This file only
 * sets up Commander, registers commands, and calls parse().
 */
import './version-check.js'
import { Command } from 'commander'
import { createRequire } from 'module'

import { registerIsolationCommand } from './cli/isolation-cmd.js'
import { registerInitCommand } from './cli/init-cmd.js'
import { registerServerCommands } from './cli/server-cmd.js'
import { registerConfigCommand } from './cli/config-cmd.js'
import { registerConfigDirCommand } from './cli/config-dir-cmd.js'
import { registerTunnelCommand } from './cli/tunnel-cmd.js'
import { registerDoctorCommand } from './cli/doctor-cmd.js'
import { registerDeployCommand } from './cli/deploy-cmd.js'
import { registerSessionCommands } from './cli/session-cmd.js'
import { registerServiceCommand } from './cli/service-cmd.js'
import { registerUpdateCommand } from './cli/update-cmd.js'
import { registerStatusCommand } from './cli/status-cmd.js'
import { registerPairCodeCommand } from './cli/pair-code-cmd.js'
import { registerPairDiscordCommand } from './cli/pair-discord-cmd.js'
import { registerWorktreeCommand } from './cli/worktree-gc-cmd.js'
import { registerCredentialsCommand } from './cli/credentials-cmd.js'
import { registerRelayGmailCommand } from './cli/relay-gmail-cmd.js'
import { registerProvidersCommand } from './cli/providers-cmd.js'
import { registerPagesCommands } from './cli/pages-cmd.js'
import { registerShellApprovalCommand } from './cli/shell-cmd.js'
import { registerIdentityCommand } from './cli/identity-cmd.js'
import { registerTokensCommand } from './cli/tokens-cmd.js'
import { registerScheduleCommands } from './cli/schedule-cmd.js'
import { registerAgentControlCommand } from './cli/agent-control-cmd.js'
import { registerFreshnessCommand } from './cli/freshness-cmd.js'
import { registerAgentCommand } from './cli/agent-cmd.js'

const require = createRequire(import.meta.url)
const { version } = require('../package.json')

const program = new Command()

program
  .name('chroxy')
  .description('Remote terminal for Claude Code from your phone')
  .version(version)

registerIsolationCommand(program)
registerInitCommand(program)
registerServerCommands(program)
registerConfigCommand(program)
registerConfigDirCommand(program)
registerTunnelCommand(program)
registerDoctorCommand(program)
registerDeployCommand(program)
registerSessionCommands(program)
registerServiceCommand(program)
registerUpdateCommand(program)
registerStatusCommand(program)
registerPairCodeCommand(program)
registerPairDiscordCommand(program)
registerWorktreeCommand(program)
registerCredentialsCommand(program)
registerRelayGmailCommand(program)
registerProvidersCommand(program)
registerPagesCommands(program)
registerShellApprovalCommand(program)
registerIdentityCommand(program)
registerTokensCommand(program)
registerScheduleCommands(program)
registerAgentControlCommand(program)
registerAgentCommand(program)
registerFreshnessCommand(program)

program.parse()
