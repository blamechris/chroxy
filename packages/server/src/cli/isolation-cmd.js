import { listIsolatedRoots, releaseIsolatedRoot } from '../session-isolation.js'

export function registerIsolationCommand(program) {
  const isolation = program.command('isolation').description('Manage persistent isolated repository registrations')
  isolation.command('list').description('List registered repository roots').action(() => {
    try {
      const roots = listIsolatedRoots()
      console.log(roots.length ? roots.map(root => root.path).join('\n') : 'No isolated repository roots registered.')
    } catch (err) {
      console.error(`isolation list failed: ${err.message}`)
      process.exitCode = 1
    }
  })
  isolation.command('release <path>')
    .description('Trust a folder again and release registrations at or beneath it by default')
    .option('--only', 'Release only this folder, leaving descendants registered')
    .action((path, options) => {
      try {
        const { removed, ancestorPath } = releaseIsolatedRoot(path, { descendants: !options.only })
        console.log(`Released ${removed} isolated repository registration${removed === 1 ? '' : 's'} for ${path}`)
        if (ancestorPath) console.log(`An ancestor registration still covers this path: ${ancestorPath}`)
      } catch (err) {
        console.error(`isolation release failed: ${err.message}`)
        process.exitCode = 1
      }
    })
}
