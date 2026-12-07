/**
 * Unit tests for ag-tls relay auto-provisioning (resolution order with
 * injected roots — no network, no real builds).
 */
import { expect } from 'chai'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { resolveAgTlsBinaryPath } from '../../../src/shared/antigravity/agtls-provision.js'

function platformDir(): string {
  return `${process.arch}-${process.platform}`
}

function binaryName(): string {
  return process.platform === 'win32' ? 'ag-tls.exe' : 'ag-tls'
}

describe('agtls-provision', () => {
  let dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs = []
  })

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'agtls-test-'))
    dirs.push(dir)
    return dir
  }

  it('prefers the sibling free-code vendored binary when present', async () => {
    const root = tempDir()
    const siblingRoot = tempDir()
    const siblingFreeCode = join(siblingRoot, 'free-code')
    mkdirSync(join(siblingFreeCode, 'vendor', 'antigravity-tls', platformDir()), {
      recursive: true
    })
    writeFileSync(join(siblingFreeCode, 'vendor', 'antigravity-tls', platformDir(), binaryName()), 'stub')

    const found = await resolveAgTlsBinaryPath({
      rootDir: root,
      sourceDir: join(root, 'no-source'),
      siblingDirs: [siblingRoot]
    })
    expect(found).to.equal(join(siblingFreeCode, 'vendor', 'antigravity-tls', platformDir(), binaryName()))
  })

  it('uses the cached build when present and marked current', async () => {
    const root = tempDir()
    const source = tempDir()
    // Minimal source tree so the hash is computable
    mkdirSync(join(source, 'src'), { recursive: true })
    writeFileSync(join(source, 'go.mod'), 'module agtls\n\ngo 1.22\n')
    writeFileSync(join(source, 'src', 'main.go'), 'package main\n')

    const binDir = join(root, '.agtls', 'bin', platformDir())
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, binaryName()), 'stub-binary')
    // Marker mismatch: stale hash -> the cache is NOT used and a rebuild
    // is attempted; source without a toolchain fails the build -> null.
    writeFileSync(join(binDir, `${binaryName()}.version`), 'stale-hash\n')

    const found = await resolveAgTlsBinaryPath({
      rootDir: root,
      sourceDir: source,
      siblingDirs: [tempDir()]
    })
    // No system-independent build guarantee in tests: the stale marker
    // must at least prevent the cached binary from being returned.
    expect(found).to.not.equal(join(binDir, binaryName()))
  })

  it('returns the cached binary without a marker when the source is absent', async () => {
    const root = tempDir()
    const binDir = join(root, '.agtls', 'bin', platformDir())
    mkdirSync(binDir, { recursive: true })
    const binPath = join(binDir, binaryName())
    writeFileSync(binPath, 'stub-binary')

    const found = await resolveAgTlsBinaryPath({
      rootDir: root,
      sourceDir: join(root, 'no-source'),
      siblingDirs: [tempDir()]
    })
    expect(found).to.equal(binPath)
  })

  it('returns null when nothing is provisionable and the source is absent', async () => {
    const root = tempDir()
    const found = await resolveAgTlsBinaryPath({
      rootDir: root,
      sourceDir: join(root, 'no-source'),
      siblingDirs: [tempDir()]
    })
    expect(found).to.equal(null)
  })
})
