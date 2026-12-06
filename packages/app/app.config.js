const fs = require('fs')
const path = require('path')

// Android push needs Firebase Cloud Messaging, and an Android build reaches
// FCM only through google-services.json. The file is not committed: it carries
// a Google API key, and this repo keeps API keys out of the tree. EAS builds
// get it from the `GOOGLE_SERVICES_JSON` file environment variable (EAS sets
// the variable to the path of the uploaded file). A local Android build reads
// an untracked `packages/app/google-services.json` when one is present. With
// neither, a local build still succeeds; it just cannot receive pushes.
//
// The file is kept out of the runtime fingerprint (.fingerprintignore), because
// the local resolution cannot read the EAS secret. So the fingerprint cannot tell
// an Android binary with FCM from one without it. An Android build on EAS
// therefore refuses to start without the file: every EAS Android binary, the
// only ones that receive OTA updates, carries FCM.
function resolveGoogleServicesFile(env, appDir) {
  const fromEnv = env.GOOGLE_SERVICES_JSON
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  const local = path.join(appDir, 'google-services.json')
  return fs.existsSync(local) ? './google-services.json' : undefined
}

function withGoogleServicesFile(config, env, appDir) {
  const googleServicesFile = resolveGoogleServicesFile(env, appDir)
  if (googleServicesFile === undefined) {
    if (env.EAS_BUILD === 'true' && env.EAS_BUILD_PLATFORM === 'android') {
      throw new Error('Android EAS builds need google-services.json: set the GOOGLE_SERVICES_JSON file variable for this environment')
    }
    return config
  }
  return { ...config, android: { ...config.android, googleServicesFile } }
}

// Ordinary builds and updates retain automatic native compatibility detection.
// The isolated bundled CI variant must execute its embedded, reviewed JavaScript.
module.exports = ({ config }) => {
  if (process.env.CHROXY_MAESTRO_RUNTIME_CACHE !== undefined ||
      process.env.CHROXY_MAESTRO_RUNTIME_VERSION !== undefined) {
    throw new Error('Maestro runtime reuse is retired; remove the old runtime inputs')
  }
  const withPush = withGoogleServicesFile(config, process.env, __dirname)
  const mode = process.env.CHROXY_MAESTRO_BUILD_MODE
  if (mode === undefined) return withPush
  if (mode !== 'bundled' || !['1', 'true'].includes(process.env.CI)) {
    throw new Error('Bundled Maestro builds require explicit bundled mode and CI')
  }
  return { ...withPush, updates: { ...withPush.updates, checkAutomatically: 'NEVER' } }
}

module.exports.resolveGoogleServicesFile = resolveGoogleServicesFile
module.exports.withGoogleServicesFile = withGoogleServicesFile
