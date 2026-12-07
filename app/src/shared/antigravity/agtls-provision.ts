/**
 * Auto-provisioning for the ag-tls relay binary (runtime counterpart of
 * free-code's scripts/agTls.ts build step).
 *
 * When ANTIGRAVITY_TLS_SIDECAR is unset, the relay binary is located or
 * built on demand — the operator never installs anything by hand:
 *   1. a sibling free-code checkout's vendored binary (dev convenience)
 *   2. the cached build at <cwd>/.agtls/bin/<arch>-<platform>/ag-tls
 *      (rebuilt when the vendored source hash changed)
 *   3. compiled from app/agtls-src — downloading the pinned Go toolchain
 *      from go.dev when no system Go exists (GOTOOLCHAIN=local keeps it
 *      hermetic; caches stay inside .agtls)
 * Docker images bake the binary into .agtls/bin at build time (golang
 * stage), so step 2 hits and nothing downloads at runtime.
 *
 * All options are injectable for tests; defaults derive from cwd.
 */
import { createHash } from 'crypto'
import { spawnSync } from 'child_process'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { pipeline } from 'stream/promises'
import { Readable } from 'stream'
import { logger } from '../../logger.js'

const GO_VERSION = '1.26.0'

export interface ProvisionOptions {
  /** Root holding the .agtls cache (default: cwd). */
  rootDir?: string
  /** ag-tls Go source dir (default: <app>/agtls-src). */
  sourceDir?: string
  /** Candidate dirs that may hold free-code's vendor/antigravity-tls. */
  siblingDirs?: string[]
}

function platformDir(): string {
  return `${process.arch}-${process.platform}`
}

function binaryName(): string {
  return process.platform === 'win32' ? 'ag-tls.exe' : 'ag-tls'
}

/** Go's own platform key for go.dev/dl assets. */
function goPlatformKey(): string | null {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-amd64'
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'linux-arm64' : 'linux-amd64'
  if (process.platform === 'win32' && process.arch === 'x64') return 'windows-amd64'
  return null
}

function defaultSourceDir(): string {
  // src/shared/antigravity/ → app root (CJS output keeps __dirname)
  return resolve(__dirname, '../../..', 'agtls-src')
}

function defaultSiblingDirs(): string[] {
  // Dev layouts: llm-proxy sits next to free-code
  const cwd = process.cwd()
  return [resolve(cwd, '..'), resolve(cwd, '../..')]
}

function run(cmd: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    cwd: opts?.cwd,
    env: { ...process.env, ...opts?.env }
  })
}

/** Hash of the vendored relay source (keys rebuild decisions). */
function sourceHash(sourceDir: string): string | null {
  try {
    const hasher = createHash('sha256')
    for (const name of ['go.mod', join('src', 'main.go')]) {
      hasher.update(readFileSync(join(sourceDir, name), 'utf8'))
    }
    return hasher.digest('hex')
  } catch {
    return null
  }
}

/** Stream a download to disk (the Go toolchain archive is ~70MB). */
async function downloadTo(url: string, destPath: string): Promise<void> {
  const response = await fetch(url)
  if (!response.ok || !response.body) {
    throw new Error(`download failed: HTTP ${response.status} ${url}`)
  }
  await pipeline(
    Readable.fromWeb(response.body as unknown as import('stream/web').ReadableStream),
    createWriteStream(destPath)
  )
}

/** A working `go` binary: the system toolchain, or a pinned download. */
async function resolveGoToolchain(cacheDir: string): Promise<string> {
  if (run('go', ['version']).status === 0) return 'go'

  const platformKey = goPlatformKey()
  if (!platformKey) {
    throw new Error(
      `no Go toolchain and no go.dev build published for ${platformDir()}; install Go ${GO_VERSION} manually or set ANTIGRAVITY_TLS_SIDECAR`
    )
  }

  const goRoot = resolve(cacheDir, 'golang', `go${GO_VERSION}`)
  const goBin = join(goRoot, 'bin', process.platform === 'win32' ? 'go.exe' : 'go')
  if (!existsSync(goBin)) {
    const archive = `go${GO_VERSION}.${platformKey}.${process.platform === 'win32' ? 'zip' : 'tar.gz'}`
    const url = `https://go.dev/dl/${archive}`
    logger.info(`ag-tls auto-provision: no system Go; downloading ${url}`)
    const tmpRoot = mkdtempSync(join(tmpdir(), 'llmproxy-golang-'))
    try {
      const archivePath = join(tmpRoot, archive)
      await downloadTo(url, archivePath)

      mkdirSync(goRoot, { recursive: true })
      // Archives extract to a single go/ root directory.
      const extract = run('tar', ['-xf', archivePath, '-C', goRoot], { cwd: tmpRoot })
      if (extract.status !== 0) throw new Error(`extract failed: ${extract.stderr}`)
      const nested = join(goRoot, 'go')
      if (existsSync(nested) && nested !== goRoot) {
        for (const entry of readdirSync(nested)) {
          renameSync(join(nested, entry), join(goRoot, entry))
        }
        rmSync(nested, { recursive: true, force: true })
      }
      if (!existsSync(goBin)) throw new Error(`extracted archive missing ${goBin}`)
      chmodSync(goBin, 0o755)
      logger.info(`ag-tls auto-provision: vendored Go ${GO_VERSION} at ${goRoot}`)
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  }
  return goBin
}

/** Build the relay into the cache dir (atomic swap, marker written last). */
async function buildRelay(opts: Required<Pick<ProvisionOptions, 'rootDir' | 'sourceDir'>>): Promise<string> {
  const binDir = resolve(opts.rootDir, '.agtls', 'bin', platformDir())
  const binPath = join(binDir, binaryName())
  const markerPath = join(binDir, `${binaryName()}.version`)

  const expected = sourceHash(opts.sourceDir)
  if (expected === null) throw new Error('ag-tls source missing from the deployment')

  const goBin = await resolveGoToolchain(resolve(opts.rootDir, '.agtls'))
  mkdirSync(binDir, { recursive: true })
  const stagingDir = mkdtempSync(join(binDir, '.ag-tls-build-'))
  try {
    const stagedBin = join(stagingDir, binaryName())
    const res = run(goBin, ['build', '-trimpath', '-ldflags', '-s -w', '-o', stagedBin, './src'], {
      cwd: opts.sourceDir,
      env: {
        // Never let the vendored toolchain fetch newer toolchains.
        GOTOOLCHAIN: 'local',
        // Keep build caches inside .agtls (not the user's HOME).
        GOCACHE: resolve(opts.rootDir, '.agtls', 'golang', 'gocache'),
        GOMODCACHE: resolve(opts.rootDir, '.agtls', 'golang', 'gomodcache')
      }
    })
    if (res.status !== 0) throw new Error(`go build failed: ${res.stderr}`)

    chmodSync(stagedBin, 0o755)
    renameSync(stagedBin, binPath)
    const stagedMarker = join(stagingDir, `${binaryName()}.version`)
    writeFileSync(stagedMarker, `${expected}\n`)
    renameSync(stagedMarker, markerPath)
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
  logger.info(`ag-tls auto-provision: built ${binPath}`)
  return binPath
}

/**
 * Locate (or build) the relay binary. Null when it cannot be produced —
 * callers then surface the mandatory-relay failure to the operator.
 */
export async function resolveAgTlsBinaryPath(options?: ProvisionOptions): Promise<string | null> {
  const rootDir = options?.rootDir ?? process.cwd()
  const sourceDir = options?.sourceDir ?? defaultSourceDir()
  const siblings = options?.siblingDirs ?? defaultSiblingDirs()

  // 1. Sibling free-code checkout's vendored binary (dev convenience).
  for (const sibling of siblings) {
    const candidate = resolve(sibling, 'free-code', 'vendor', 'antigravity-tls', platformDir(), binaryName())
    if (existsSync(candidate)) return candidate
  }

  // 2. Cached build — rebuilt only when the vendored source hash changed
  //    (no source in slim deployments, e.g. docker: the baked binary hits).
  const binDir = resolve(rootDir, '.agtls', 'bin', platformDir())
  const binPath = join(binDir, binaryName())
  const markerPath = join(binDir, `${binaryName()}.version`)
  const expected = sourceHash(sourceDir)
  const cachedHash =
    expected !== null && existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim() : null
  if (existsSync(binPath) && (expected === null || cachedHash === expected)) {
    return binPath
  }

  // 3. Build from source (downloading the Go toolchain when necessary).
  if (expected === null) return null
  try {
    return await buildRelay({ rootDir, sourceDir })
  } catch (err) {
    logger.error('ag-tls auto-provision failed', { error: (err as Error).message })
    return null
  }
}
