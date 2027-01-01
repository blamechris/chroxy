export function splitShWords(line) {
  const words = []
  let i = 0
  while (i < line.length) {
    if (/\s/.test(line[i])) { i++; continue }
    let word = ''
    while (i < line.length && !/\s/.test(line[i])) {
      if (line[i] === "'") {
        const end = line.indexOf("'", i + 1)
        if (end === -1) return null
        word += line.slice(i + 1, end)
        i = end + 1
      } else if (line[i] === '"') {
        i++
        let closed = false
        while (i < line.length) {
          const c = line[i++]
          if (c === '"') { closed = true; break }
          if (c === '$' || c === '`') return null
          if (c === '\\' && i < line.length && /["\\$`]/.test(line[i])) word += line[i++]
          else word += c
        }
        if (!closed) return null
      } else if (line[i] === '\\') {
        if (++i >= line.length) return null
        word += line[i++]
      } else {
        if (/[;$`|&<>()]/.test(line[i])) return null
        word += line[i++]
      }
    }
    words.push(word)
  }
  return words
}

const unreadableOptions = () => ({ ok: false, code: 'node-options-unreadable' })

export function parseNodeLaunch(words, nodeOptions) {
  const start = words?.indexOf('start') ?? -1
  if (start < 2 || !words[0].startsWith('/') || !words[start - 1].startsWith('/')) return null
  const nodeArgs = words.slice(1, start - 1)
  return { nodePath: words[0], chroxyBin: words[start - 1],
    ...(nodeArgs.length ? { nodeArgs } : {}), ...(nodeOptions !== undefined ? { nodeOptions } : {}) }
}

// Only NODE_OPTIONS affects this probe. Never evaluate shell or secret exports.
export function wrapperLaunch(content, inheritedOptions) {
  let nodeOptions = inheritedOptions
  let depth = 0
  const lines = String(content).split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (/^(?:fi|done|esac)\b/.test(line)) depth = Math.max(0, depth - 1)
    if (/^(?:if|for|while|until|case)\b/.test(line)) depth++
    if (/^(?:export\s+)?NODE_OPTIONS(?:=|\s|$)/.test(line)) {
      if (depth > 0) return unreadableOptions()
      const words = splitShWords(line.replace(/^export\s+/, ''))
      if (!words || words.length !== 1 || !words[0].startsWith('NODE_OPTIONS=')) return unreadableOptions()
      nodeOptions = words[0].slice('NODE_OPTIONS='.length)
    } else if (/\bNODE_OPTIONS\b/.test(line) && !line.startsWith('#') && !/^export\s+(?!NODE_OPTIONS\b)/.test(line)) {
      return unreadableOptions()
    }
    if (/^(?:source\s|\.\s)/.test(line)) return unreadableOptions()
    if (/^exec\s/.test(line)) {
      const target = parseNodeLaunch(splitShWords(line.replace(/^exec\s+/, '')), nodeOptions)
      return target ? { ok: true, ...target } : { ok: false, code: 'wrapper-unparseable' }
    }
  }
  return { ok: false, code: 'wrapper-unparseable' }
}

const xml = s => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[key])

export function serviceDefinitionLaunch(content, plat) {
  let args, nodeOptions
  if (plat === 'darwin') {
    const block = content.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1]
    args = block ? [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(m => xml(m[1])) : null
    const env = content.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)?.[1] || ''
    if (/<key>NODE_OPTIONS<\/key>/.test(env)) {
      const value = env.match(/<key>NODE_OPTIONS<\/key>\s*<string>([\s\S]*?)<\/string>/)
      if (!value) return unreadableOptions()
      nodeOptions = xml(value[1])
    }
  } else {
    for (const line of content.split(/\r?\n/).map(s => s.trim())) {
      if (/^(?:EnvironmentFile|PassEnvironment)=/.test(line)) return unreadableOptions()
      if (line.startsWith('Environment=')) {
        const words = splitShWords(line.slice('Environment='.length))
        if (!words) return unreadableOptions()
        for (const word of words) if (word.startsWith('NODE_OPTIONS=')) nodeOptions = word.slice('NODE_OPTIONS='.length)
      }
      if (line.startsWith('ExecStart=')) args = splitShWords(line.slice('ExecStart='.length))
    }
  }
  return args?.length ? { ok: true, args, nodeOptions } : { ok: false, code: 'service-unresolved' }
}

export function launchctlDefinitionLaunch(content) {
  const program = content.match(/^\s*program = (.+)$/m)?.[1]?.trim()
  if (!program?.startsWith('/')) return { ok: false, code: 'service-unresolved' }
  const block = content.match(/^\s*arguments = \{\r?\n([\s\S]*?)^\s*\}/m)?.[1]
  const args = block?.split(/\r?\n/).map(s => s.trim()).filter(Boolean) || [program]
  if (args[0] !== program) args.unshift(program)
  const values = [...content.matchAll(/^\s*NODE_OPTIONS\s*=>[ \t]*(.*)$/gm)]
  return { ok: true, args, nodeOptions: values.at(-1)?.[1] }
}
