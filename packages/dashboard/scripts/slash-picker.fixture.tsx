import React from 'react'
import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { InputBar } from '../src/components/InputBar'

const many = new URLSearchParams(location.search).has('many')
createRoot(document.getElementById('root')!).render(
  <div style={{ position: 'absolute', bottom: 0, width: '100%' }}>
    <InputBar onSend={() => {}} onInterrupt={() => {}} slashCommands={[{
      name: 'mcp__stub__review', description: 'Review code', source: 'mcp',
      arguments: many
        ? Array.from({ length: 10 }, (_, i) => ({ name: `${i}${'x'.repeat(60)}`, required: i === 0 }))
        : [{ name: 'file', required: true }, { name: 'focus', required: false }],
    }]} />
  </div>,
)
