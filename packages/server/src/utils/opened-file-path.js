import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

const PROBE_TIMEOUT_MS = 5000
const PROBE_OUTPUT_MAX_BYTES = 64 * 1024

/*
 * Query the inherited descriptor itself, before and after the caller's read.
 * Review of the path-based design found two blockers: separate leaf/parent
 * observations can all pass during a parent swap while the fd is off-root;
 * and libuv's 64-bit file index is not guaranteed unique on ReFS. Neither
 * repeated path walks nor bigint dev/ino equality can prove fd containment.
 * GetFinalPathNameByHandleW supplies the descriptor's final path instead.
 *
 * Reflection.Emit declares the P/Invoke in memory, with no C# compiler, temp
 * source or cached binary to tamper with. Restricted language modes cannot
 * perform this query and are refused explicitly, without a weaker fallback.
 * A long-lived child cannot inherit later fds through spawn's stdio; sharing
 * it would require DuplicateHandle IPC and extra lifecycle/provenance checks.
 * Keep one child per probe so both checks query exactly the fd being read.
 *
 * The 20 s Windows ceiling allows cold/loaded PowerShell startup; it is not
 * a performance claim. The interop declaration has no compiler startup cost.
 * TEMP/TMP/USERPROFILE support the runtime; PATH contains only system dirs.
 * No server credentials, module search paths or profile settings are passed.
 */
const WINDOWS_PROBE_TIMEOUT_MS = 20000
const WINDOWS_FINAL_PATH_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
  throw 'opened-file query requires FullLanguage; Constrained Language Mode or another restricted language mode blocks Reflection.Emit'
}
try {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false, $true)
  $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
    [Reflection.AssemblyName]::new('OpenedFilePath'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
  $module = $assembly.DefineDynamicModule('Native')
  $type = $module.DefineType('OpenedFilePath.Native', [Reflection.TypeAttributes]'Public, Abstract, Sealed')
  function Define-NativeMethod($name, $returnType, $parameterTypes) {
    $method = $type.DefinePInvokeMethod($name, 'kernel32.dll', $name,
      [Reflection.MethodAttributes]'Public, Static, PinvokeImpl',
      [Reflection.CallingConventions]::Standard, $returnType, [Type[]]$parameterTypes,
      [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
    $attribute = [Runtime.InteropServices.DllImportAttribute]
    $builder = [Reflection.Emit.CustomAttributeBuilder]::new(
      $attribute.GetConstructor([Type[]]@([string])), [object[]]@('kernel32.dll'),
      [Reflection.FieldInfo[]]@($attribute.GetField('SetLastError'), $attribute.GetField('CharSet'), $attribute.GetField('ExactSpelling')),
      [object[]]@($true, [Runtime.InteropServices.CharSet]::Unicode, $true))
    $method.SetCustomAttribute($builder)
    $method.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
  }
  Define-NativeMethod 'GetStdHandle' ([IntPtr]) @([int])
  Define-NativeMethod 'GetFinalPathNameByHandleW' ([uint32]) @([IntPtr], [Text.StringBuilder], [uint32], [uint32])
  $native = $type.CreateType()
  $handle = $native.GetMethod('GetStdHandle').Invoke($null, [object[]]@([int]-10))
  if ($handle -eq [IntPtr]::Zero -or $handle -eq [IntPtr]::new(-1)) {
    throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $path = [Text.StringBuilder]::new(32768)
  $length = $native.GetMethod('GetFinalPathNameByHandleW').Invoke($null,
    [object[]]@($handle, $path, [uint32]$path.Capacity, [uint32]0))
  if ($length -eq 0) {
    throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  if ($length -ge $path.Capacity) { throw 'opened-file path exceeds helper bound' }
  [Console]::Out.Write($path.ToString())
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`

function probeError(message, code = 'EOPENEDPATH') {
  return Object.assign(new Error(`opened-file identity probe: ${message}`), { code })
}

function runBoundedProbe(command, args, options, spawnProcess = spawn, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnProcess(command, args, options)
    } catch (err) {
      reject(probeError(`helper could not start (${err.code || err.message})`))
      return
    }
    const stdout = []
    const stderr = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let failure = null
    let settled = false
    let forceTimer = null
    let timer = null
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (forceTimer) clearTimeout(forceTimer)
      if (err) reject(err)
      else resolve(value)
    }
    const stop = (err) => {
      if (failure) return
      failure = err
      try { child.kill() } catch { /* best-effort */ }
      forceTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* best-effort */ }
        finish(failure)
      }, 250)
      forceTimer.unref?.()
    }
    const collect = (chunks, kind) => (chunk) => {
      const bytes = Buffer.byteLength(chunk)
      if (kind === 'stdout') stdoutBytes += bytes
      else stderrBytes += bytes
      if (stdoutBytes > PROBE_OUTPUT_MAX_BYTES || stderrBytes > PROBE_OUTPUT_MAX_BYTES) {
        stop(probeError('helper output exceeded its bound'))
        return
      }
      chunks.push(Buffer.from(chunk))
    }
    if (!child.stdout || !child.stderr) {
      stop(probeError('helper pipes were unavailable'))
    } else {
      child.stdout.on('data', collect(stdout, 'stdout'))
      child.stderr.on('data', collect(stderr, 'stderr'))
    }
    child.once('error', err => finish(probeError(`helper failed (${err.code || err.message})`)))
    const diagnostic = () => {
      const text = stripVTControlCharacters(Buffer.concat(stderr).toString('utf8'))
        .replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 1024).trim()
      return text ? `: ${text}` : ''
    }
    child.once('close', (code, signal) => {
      if (failure) return finish(failure)
      if (code !== 0 || signal) return finish(probeError(`helper exited unsuccessfully (${signal || code})${diagnostic()}`))
      let output
      try {
        output = options.windowsHide
          ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(stdout))
          : Buffer.concat(stdout).toString('utf8')
      } catch {
        return finish(probeError('helper returned invalid UTF-8'))
      }
      finish(null, { stdout: output, stderr: Buffer.concat(stderr).toString('utf8') })
    })
    timer = setTimeout(() => {
      stop(probeError(`helper timed out${diagnostic()}`))
    }, timeoutMs)
    timer.unref?.()
  })
}

export function parseLsofOpenedFilePath(stdout, { pid, fd }) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > PROBE_OUTPUT_MAX_BYTES) {
    throw probeError('lsof returned invalid or oversized output')
  }
  const fields = stdout.split(/[\0\r\n]+/).filter(Boolean)
  if (fields.length !== 3) throw probeError('lsof returned malformed fields')
  if (fields[0] !== `p${pid}`) throw probeError('lsof returned the wrong process')
  if (fields[1] !== `f${fd}`) throw probeError('lsof returned the wrong descriptor')
  if (!fields[2].startsWith('n') || fields[2].length === 1 || fields[2].includes('\0')) {
    throw probeError('lsof returned an invalid path field')
  }
  const path = fields[2].slice(1)
  if (!posix.isAbsolute(path)) throw probeError('lsof returned a non-absolute path')
  return path
}

export function normalizeWindowsFinalPath(path) {
  if (typeof path !== 'string' || !path) throw probeError('Windows helper returned an empty path')
  let normalized = path
  if (normalized.slice(0, 8).toLowerCase() === '\\\\?\\unc\\') normalized = `\\\\${normalized.slice(8)}`
  else if (normalized.startsWith('\\\\?\\')) normalized = normalized.slice(4)
  if (!win32.isAbsolute(normalized)) throw probeError('Windows helper returned a non-absolute path')
  return win32.normalize(normalized).replace(/^[a-z]:/, drive => drive.toUpperCase())
}

export async function resolveOpenedFilePath(fd, {
  platform = process.platform,
  pid = process.pid,
  realpathFile = realpath,
  runProbe = runBoundedProbe,
  spawnProcess = spawn,
  windowsEnv = process.env,
  systemRoot = windowsEnv.SystemRoot || windowsEnv.WINDIR || 'C:\\Windows',
} = {}) {
  if (!Number.isSafeInteger(fd) || fd < 0) throw probeError('descriptor must be a non-negative safe integer')
  if (platform === 'linux') {
    try {
      return await realpathFile(`/proc/self/fd/${fd}`)
    } catch (err) {
      throw probeError(`procfs query failed (${err.code || err.message})`)
    }
  }
  if (platform === 'darwin') {
    const result = await runProbe(
      '/usr/sbin/lsof',
      ['-a', '-p', String(pid), '-d', String(fd), '-Fpnf0'],
      { env: { LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] },
      spawnProcess,
    )
    return parseLsofOpenedFilePath(result.stdout, { pid, fd })
  }
  if (platform === 'win32') {
    const system32 = win32.join(systemRoot, 'System32')
    const powershellDir = win32.join(system32, 'WindowsPowerShell', 'v1.0')
    const result = await runProbe(
      win32.join(powershellDir, 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_FINAL_PATH_SCRIPT],
      {
        env: {
          SystemRoot: systemRoot,
          WINDIR: systemRoot,
          TEMP: windowsEnv.TEMP || windowsEnv.TMP || win32.join(systemRoot, 'Temp'),
          TMP: windowsEnv.TMP || windowsEnv.TEMP || win32.join(systemRoot, 'Temp'),
          USERPROFILE: windowsEnv.USERPROFILE || win32.join(system32, 'config', 'systemprofile'),
          PATH: [system32, systemRoot, powershellDir].join(';'),
        },
        // Keep the server's cwd out of the Windows DLL search order.
        cwd: system32,
        windowsHide: true,
        stdio: [fd, 'pipe', 'pipe'],
      },
      spawnProcess,
      WINDOWS_PROBE_TIMEOUT_MS,
    )
    return normalizeWindowsFinalPath(result.stdout)
  }
  throw probeError(`platform '${platform}' has no supported opened-file path query`, 'ENOSYS')
}
