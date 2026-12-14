import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CHECK_SCRIPT = join(PACKAGE_ROOT, 'scripts', 'check-typert-contract.mjs')

test('Typert contract gate rejects Host manifests the official loader cannot validate', async () => {
  const fixtureRoot = await mkdtemp(join(PACKAGE_ROOT, '.typert-loader-contract-'))
  try {
    const lib = join(fixtureRoot, 'lib')
    await mkdir(lib)
    for (const name of ['typert.host.js', 'typert.remote-client.js']) {
      const original = await readFile(join(PACKAGE_ROOT, 'lib', name), 'utf8')
      const invalidHost = name === 'typert.host.js'
        ? original.replace("face: 'host'", "face: 'client'")
        : original
      if (name === 'typert.host.js') {
        assert.notEqual(invalidHost, original, 'Host fixture must change its protocol face')
      }
      await writeFile(join(lib, name), invalidHost)
    }

    const result = spawnSync(process.execPath, [CHECK_SCRIPT], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    })

    assert.notEqual(result.status, 0, 'invalid Host protocol face must fail the contract gate')
    assert.match(`${result.stdout}${result.stderr}`, /loader materialization failure:.*TYPERT\.face is not "host"/s)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('Typert contract gate rejects a Host parameter without strictCodec', async () => {
  const fixtureRoot = await mkdtemp(join(PACKAGE_ROOT, '.typert-loader-contract-'))
  try {
    const lib = join(fixtureRoot, 'lib')
    await mkdir(lib)
    const host = await readFile(join(PACKAGE_ROOT, 'lib', 'typert.host.js'), 'utf8')
    const missingStrictCodec = host.replace(
      /          strictCodec: \{[\s\S]*?\n          \},\n        \},/,
      '          strictCodec: undefined,\n        },',
    )
    assert.notEqual(missingStrictCodec, host, 'Host fixture must remove one generated strictCodec block')
    await writeFile(join(lib, 'typert.host.js'), missingStrictCodec)
    await writeFile(join(lib, 'typert.remote-client.js'), await readFile(join(PACKAGE_ROOT, 'lib', 'typert.remote-client.js'), 'utf8'))

    const result = spawnSync(process.execPath, [CHECK_SCRIPT], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    })

    assert.notEqual(result.status, 0, 'Host parameter without strictCodec must fail the contract gate')
    assert.match(`${result.stdout}${result.stderr}`, /old schema:.*strict parameter request has no codec/s)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})
