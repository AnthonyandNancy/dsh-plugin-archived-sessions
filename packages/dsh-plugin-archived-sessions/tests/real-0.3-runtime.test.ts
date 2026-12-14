import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { Session } from '@deepseek-ai/dsh-session'

const require = createRequire(import.meta.url)
void fileURLToPath(import.meta.url)

function packageJson(name: string): { version: string; exports: Record<string, unknown> } {
  return require(`${name}/package.json`) as { version: string; exports: Record<string, unknown> }
}

function declaration(name: string, relativePath: string): string {
  const entry = require.resolve(name)
  return readFileSync(join(dirname(entry), relativePath), 'utf8')
}

function prototypeNames(value: object): string[] {
  return Object.getOwnPropertyNames(value)
}

// Compile-time use of the actual public Session declaration. The runtime check
// below verifies the same declaration text because Session is an interface.
type SessionSnapshotEvents = Session['snapshotEvents']
const sessionSnapshotEventsType: SessionSnapshotEvents | undefined = undefined
void sessionSnapshotEventsType

test('real 0.3 entrypoints expose the Host runtime seam', () => {
  const packages = [
    '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-session-persistence',
    '@deepseek-ai/dsh-workspace',
    '@deepseek-ai/dsh-agent',
  ]
  for (const name of packages) {
    assert.equal(packageJson(name).version, '0.3.0-rc.1', name)
  }

  const workspaceMethods = prototypeNames(WorkspaceRegistry.prototype)
  assert.deepEqual(
    ['create', 'get', 'list', 'delete', 'archiveSession', 'unarchiveSession'].filter(name => workspaceMethods.includes(name)),
    ['create', 'get', 'list', 'delete', 'archiveSession', 'unarchiveSession'],
  )
  assert.equal(workspaceMethods.includes('archivedSessionIds'), true)
  assert.match(declaration('@deepseek-ai/dsh-workspace', 'types/index.d.ts'), /get archivedSessionIds\(\): readonly SessionId\[\]/u)

  const agentMethods = prototypeNames(AgentRegistry.prototype)
  assert.deepEqual(
    ['register', 'enter', 'announce', 'get', 'list'].filter(name => agentMethods.includes(name)),
    ['register', 'enter', 'announce', 'get', 'list'],
  )
  assert.match(declaration('@deepseek-ai/dsh-agent', 'types/index.d.ts'), /class AgentRegistry extends Service[\s\S]*?register\(/u)

  const sessionDeclaration = declaration('@deepseek-ai/dsh-session', 'types/session.d.ts')
  assert.match(sessionDeclaration, /snapshotEvents\(fromSeq\?: SessionLogOffset, toSeqExclusive\?: SessionLogOffset\)/u)

  assert.deepEqual(prototypeNames(SessionPersistence.prototype), ['constructor'])
  const persistenceDeclaration = declaration('@deepseek-ai/dsh-session-persistence', 'types/index.d.ts')
  for (const method of ['create', 'open', 'flush', 'stat', 'list']) {
    assert.match(persistenceDeclaration, new RegExp(`abstract ${method}\\(`, 'u'))
  }
  const handleDeclaration = declaration('@deepseek-ai/dsh-session-persistence', 'types/handle.d.ts')
  assert.match(handleDeclaration, /read\(offset\?: number/u)
  assert.match(handleDeclaration, /close\(\): Promise<void>/u)
})
