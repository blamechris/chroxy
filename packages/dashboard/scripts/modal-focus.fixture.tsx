import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { Modal } from '../src/components/Modal'

// #9766: one real Modal with a spread of control kinds, and controls behind it,
// for modal-focus.test.mjs to drive with a real keyboard and mouse. Nothing here
// reaches a daemon; every handler only changes local state.
function Page() {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button id="behind-before" type="button">Behind before</button>
      <button id="opener" type="button" onClick={() => setOpen(true)}>Open dialog</button>
      <button id="behind-after" type="button">Behind after</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Focus test">
        <input id="stop-name" type="text" aria-label="Name" />
        <button id="stop-button" type="button">Plain button</button>
        <label><input id="stop-check" type="checkbox" /> Check</label>
        <select id="stop-select" aria-label="Choice">
          <option>One</option>
          <option>Two</option>
        </select>
        <button id="skipped-disabled" type="button" disabled>Disabled</button>
        <button id="skipped-negative" type="button" tabIndex={-1}>Not in the Tab order</button>
        <div id="stop-region" tabIndex={0} role="region" aria-label="Scrollable text" style={{ maxHeight: 40, overflow: 'auto' }}>
          <p>Line one</p><p>Line two</p><p>Line three</p><p>Line four</p><p>Line five</p>
        </div>
        <button id="stop-close" type="button" onClick={() => setOpen(false)}>Close</button>
      </Modal>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Page />)
