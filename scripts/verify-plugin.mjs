#!/usr/bin/env node
/**
 * Standalone verification gate for `@ai-workspace-lab/dsh-release-orchestrator`.
 *
 * Checks:
 * 1. Zero `file:` or `link:` dependency specifiers in package.json.
 * 2. Valid `dsh.builtIn === false`, `dsh.bundle.patch` -> valid YAML array in `cordis.patch.yml`.
 * 3. Built `lib/index.js`, `lib/index.d.ts`, and `lib/client.js` (wrapped with `window.__ModuleLoader__.load(`).
 * 4. If `@deepseek-ai/dsh` runtime is available locally, executes `dsh --profile ... --dump-config`
 *    in an isolated temp `DSH_HOME` and asserts exit 0 with zero incompatibility or skipped-bundle diagnostics.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(__dirname, '..')

const JsExpr = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data) => typeof data === 'string',
  construct: (data) => ({ __jsExpr: data }),
})
const CORDIS_YAML_SCHEMA = yaml.JSON_SCHEMA.extend(JsExpr)

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function assertNoLocalSpecifiers(pkg) {
  const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
  for (const section of sections) {
    const deps = pkg[section]
    if (!deps || typeof deps !== 'object') continue
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string') continue
      if (spec.startsWith('file:') || spec.startsWith('link:')) {
        throw new Error(`package.json ${section}[${name}] uses forbidden local specifier ${spec}`)
      }
    }
  }
}

function findDshProfileNodeModules() {
  const candidates = [
    join(PKG_ROOT, 'node_modules'),
    resolve(PKG_ROOT, '../xworkmate-app/dsh-distro/profile/node_modules'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, '@deepseek-ai/dsh/package.json'))) {
      return dir
    }
  }
  return null
}

function main() {
  const pkgPath = join(PKG_ROOT, 'package.json')
  const pkg = readJson(pkgPath)

  assert.equal(pkg.name, '@ai-workspace-lab/dsh-release-orchestrator')
  assertNoLocalSpecifiers(pkg)
  assert.equal(pkg?.dsh?.builtIn, false, 'standalone plugin must declare dsh.builtIn === false')

  const patchRel = pkg?.dsh?.bundle?.patch
  assert.equal(typeof patchRel, 'string', 'package.json missing dsh.bundle.patch')
  const patchAbs = resolve(PKG_ROOT, patchRel)
  assert.ok(existsSync(patchAbs), `Missing cordis.patch.yml at ${patchAbs}`)
  const parsedPatch = yaml.load(readFileSync(patchAbs, 'utf8'), { schema: CORDIS_YAML_SCHEMA })
  assert.ok(Array.isArray(parsedPatch) && parsedPatch.length > 0, 'cordis.patch.yml must be a non-empty YAML array')

  const mainPath = resolve(PKG_ROOT, pkg.main)
  assert.ok(existsSync(mainPath), `Missing built main entry at ${mainPath}; run pnpm run build`)

  const clientExport = pkg.exports?.['./client']
  const relClientPath = typeof clientExport === 'string' ? clientExport : clientExport?.default
  assert.equal(typeof relClientPath, 'string', 'package.json missing exports["./client"]')
  const clientPath = resolve(PKG_ROOT, relClientPath)
  assert.ok(existsSync(clientPath), `Missing built client bundle at ${clientPath}; run pnpm run build`)
  const clientSource = readFileSync(clientPath, 'utf8')
  assert.ok(
    clientSource.includes('window.__ModuleLoader__.load('),
    'client bundle must wrap exports with window.__ModuleLoader__.load(',
  )

  const dshNodeModules = findDshProfileNodeModules()
  if (!dshNodeModules) {
    console.log('[verify-plugin] PASS (static checks passed; @deepseek-ai/dsh binary not locally present for dump-config).')
    return
  }

  const req = createRequire(join(dshNodeModules, 'package.json'))
  const dshPkgPath = req.resolve('@deepseek-ai/dsh/package.json')
  const dshPkg = readJson(dshPkgPath)
  const dshBinRel = typeof dshPkg.bin === 'string' ? dshPkg.bin : dshPkg.bin?.dsh
  const dshBinPath = join(dirname(dshPkgPath), dshBinRel)

  const tempHome = mkdtempSync(join(tmpdir(), 'dsh-rel-orch-verify-'))
  try {
    const profileName = 'verify-release-orchestrator'
    const profileDir = join(tempHome, 'profiles', profileName)
    const nmDir = join(profileDir, 'node_modules')
    mkdirSync(join(nmDir, '@ai-workspace-lab'), { recursive: true })
    mkdirSync(join(nmDir, '@deepseek-ai'), { recursive: true })

    // Symlink core @deepseek-ai bundles & our standalone plugin into temp isolated node_modules
    for (const coreName of ['dsh', 'dsh-base', 'dsh-web-app']) {
      const src = join(dshNodeModules, '@deepseek-ai', coreName)
      if (existsSync(src)) {
        symlinkSync(src, join(nmDir, '@deepseek-ai', coreName), 'dir')
      }
    }
    symlinkSync(PKG_ROOT, join(nmDir, '@ai-workspace-lab', 'dsh-release-orchestrator'), 'dir')

    writeFileSync(
      join(profileDir, 'package.json'),
      JSON.stringify(
        {
          name: 'verify-release-orchestrator-profile',
          private: true,
          dependencies: {
            '@deepseek-ai/dsh': dshPkg.version,
            '@deepseek-ai/dsh-base': dshPkg.version,
            '@deepseek-ai/dsh-web-app': dshPkg.version,
            '@ai-workspace-lab/dsh-release-orchestrator': pkg.version,
          },
          dsh: {
            profile: {
              bundles: [
                '@deepseek-ai/dsh-base',
                '@deepseek-ai/dsh-web-app',
                '@ai-workspace-lab/dsh-release-orchestrator',
              ],
            },
          },
        },
        null,
        2,
      ),
    )
    writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(profileDir, 'compatibility.json'), '{}\n')

    const result = spawnSync(process.execPath, [dshBinPath, '--profile', profileName, '--dump-config'], {
      cwd: profileDir,
      env: { ...process.env, DSH_HOME: tempHome },
      encoding: 'utf8',
    })

    if (result.status !== 0) {
      throw new Error(
        `dsh --dump-config failed with status ${result.status}\nstderr:\n${result.stderr}\nstdout:\n${result.stdout}`,
      )
    }
    if ((result.stderr ?? '').trim().length > 0) {
      throw new Error(`dsh --dump-config emitted diagnostics:\n${result.stderr}`)
    }
    const dumpDoc = yaml.load(result.stdout, { schema: CORDIS_YAML_SCHEMA })
    assert.ok(Array.isArray(dumpDoc), 'dsh --dump-config did not return an array')
    const hasEntry = dumpDoc.some(
      (item) => item && typeof item === 'object' && item.id === 'release-orchestrator',
    )
    assert.ok(hasEntry, 'dsh --dump-config output missing id: release-orchestrator')

    console.log(
      `[verify-plugin] PASS: @ai-workspace-lab/dsh-release-orchestrator verified cleanly against @deepseek-ai/dsh@${dshPkg.version} (${dumpDoc.length} entries).`,
    )
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
  }
}

main()
