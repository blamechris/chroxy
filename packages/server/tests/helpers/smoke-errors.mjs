// Subscribe before any pages are opened so navigation errors and popups are
// included. Contexts share one log to preserve arrival order across both channels.
export function collectSmokeErrors(context, errors) {
  context.on('page', page => {
    page.on('console', message => {
      if (message.type() === 'error') errors.push({ channel: 'console', message: message.text() })
    })
    page.on('pageerror', error => {
      errors.push({ channel: 'pageerror', message: String((error && error.message) || error) })
    })
  })
}
