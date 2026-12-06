// #9583: app.config.js wires google-services.json into Android builds without
// the file ever being committed. EAS provides it as the GOOGLE_SERVICES_JSON
// file environment variable; a local build may use an untracked copy.
import fs from 'fs';
import os from 'os';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const appConfig = require('../app.config.js');
const { resolveGoogleServicesFile, withGoogleServicesFile } = appConfig;

const baseConfig = { name: 'Chroxy', android: { package: 'com.blamechris.chroxy' }, updates: { enabled: true } };
const savedEnv = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('google-services.json resolution', () => {
  let emptyDir: string;
  let withFileDir: string;
  beforeAll(() => {
    emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsf-empty-'));
    withFileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsf-local-'));
    fs.writeFileSync(path.join(withFileDir, 'google-services.json'), '{}');
  });
  afterAll(() => {
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(withFileDir, { recursive: true, force: true });
  });

  it('uses the EAS file variable when set, even with a local copy present', () => {
    expect(resolveGoogleServicesFile({ GOOGLE_SERVICES_JSON: '/eas/secret/gs.json' }, withFileDir)).toBe('/eas/secret/gs.json');
  });

  it('falls back to an untracked local copy', () => {
    expect(resolveGoogleServicesFile({}, withFileDir)).toBe('./google-services.json');
  });

  it('treats an empty variable as unset', () => {
    expect(resolveGoogleServicesFile({ GOOGLE_SERVICES_JSON: '' }, emptyDir)).toBeUndefined();
  });

  it('leaves the file unset when neither exists, so builds without Firebase still work', () => {
    expect(resolveGoogleServicesFile({}, emptyDir)).toBeUndefined();
  });
});

describe('app.config.js export', () => {
  it('refuses an Android EAS build that has no google-services.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsf-eas-'));
    try {
      const env = { EAS_BUILD: 'true', EAS_BUILD_PLATFORM: 'android' };
      expect(() => withGoogleServicesFile(baseConfig, env, dir)).toThrow(/GOOGLE_SERVICES_JSON/);
      expect(withGoogleServicesFile(baseConfig, { ...env, GOOGLE_SERVICES_JSON: '/eas/gs.json' }, dir).android.googleServicesFile).toBe('/eas/gs.json');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets an iOS EAS build and a local build go ahead without the file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsf-noeas-'));
    try {
      expect(withGoogleServicesFile(baseConfig, { EAS_BUILD: 'true', EAS_BUILD_PLATFORM: 'ios' }, dir)).toBe(baseConfig);
      expect(withGoogleServicesFile(baseConfig, {}, dir)).toBe(baseConfig);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sets android.googleServicesFile from GOOGLE_SERVICES_JSON and keeps the rest of android', () => {
    delete process.env.CHROXY_MAESTRO_BUILD_MODE;
    process.env.GOOGLE_SERVICES_JSON = '/eas/secret/gs.json';
    const out = appConfig({ config: baseConfig });
    expect(out.android).toEqual({ package: 'com.blamechris.chroxy', googleServicesFile: '/eas/secret/gs.json' });
    expect(baseConfig.android).toEqual({ package: 'com.blamechris.chroxy' });
  });

  it('keeps the google services file in the bundled Maestro variant', () => {
    process.env.GOOGLE_SERVICES_JSON = '/eas/secret/gs.json';
    process.env.CHROXY_MAESTRO_BUILD_MODE = 'bundled';
    process.env.CI = 'true';
    const out = appConfig({ config: baseConfig });
    expect(out.android.googleServicesFile).toBe('/eas/secret/gs.json');
    expect(out.updates.checkAutomatically).toBe('NEVER');
  });
});

describe('no Firebase config is tracked', () => {
  it('no Firebase config or service-account key is tracked anywhere in the repo', () => {
    // Repository-wide: a key force-added at the root must fail this too. The
    // ignore rule keeps a local copy out of ordinary commits.
    const { execFileSync } = require('child_process');
    const appDir = path.join(__dirname, '..');
    const tracked = execFileSync('git', ['ls-files', '--', ':(top,glob)**/google-services.json', ':(top,glob)**/*firebase-adminsdk*.json'], { cwd: appDir, encoding: 'utf8' });
    expect(tracked.trim()).toBe('');
    // check-ignore exits 0 when the path is ignored.
    expect(() => execFileSync('git', ['check-ignore', '-q', 'google-services.json'], { cwd: appDir })).not.toThrow();
  });
});

describe('fingerprint ignores the Firebase config (#9583)', () => {
  // EAS builds compute the runtime fingerprint on the builder (with the secret
  // file) and compare it with the local one (without it). If the file were
  // hashed, the two would differ and the build would fail.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { isIgnoredPath } = require('@expo/fingerprint/build/utils/Path');
  const patterns = fs
    .readFileSync(path.join(__dirname, '..', '.fingerprintignore'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));

  it('ignores the EAS secret-file path the builder hands to app.config.js', () => {
    expect(isIgnoredPath('../../../eas-environment-secrets/87fdae616546', patterns)).toBe(true);
  });

  it('ignores an untracked local google-services.json', () => {
    expect(isIgnoredPath('google-services.json', patterns)).toBe(true);
  });

  it('still hashes ordinary app sources', () => {
    expect(isIgnoredPath('app.json', patterns)).toBe(false);
    expect(isIgnoredPath('plugins/withAndroidDevMenu.js', patterns)).toBe(false);
  });
});
