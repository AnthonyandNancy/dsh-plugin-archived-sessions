import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

// Every endpoint the Host advertises must be generated with a 0.3 strict codec.
// `details` is header-only on list(), so keep it in this gate like every other
// Remote endpoint.
const PACKAGE_NAME = 'dsh-plugin-archived-sessions'
const REQUIRED_ENDPOINTS = [
  'list',
  'details',
  'restore',
  'delete',
  'deleteWorkspace',
  'deleteWorkspaceRegistration',
  'getCleanupSettings',
  'updateCleanupSettings',
]
const ARTIFACTS = {
  host: 'lib/typert.host.js',
  remote: 'lib/typert.remote-client.js',
}
const CLEANUP_VIEW = {
  settings: { enabled: false, dailyTime: '03:00', maxAgeDays: 30 },
  persistent: true,
  archiveTimes: 'persistent',
}
const RESULT_VALUES = {
  'archivedSessions/list': [{ items: [], capabilities: { restore: 'native', delete: 'native', workspaceDelete: 'native' } }],
  'archivedSessions/details': [{ items: [] }],
  'archivedSessions/restore': [{ restored: true }],
  'archivedSessions/delete': [{ deleted: true }],
  'archivedSessions/deleteWorkspace': [{ deleted: true, deletedCount: 0 }],
  'archivedSessions/deleteWorkspaceRegistration': [{ deleted: true, workspaceId: 'workspace-1' }],
  'archivedSessions/getCleanupSettings': [CLEANUP_VIEW],
  'archivedSessions/updateCleanupSettings': [CLEANUP_VIEW],
}
const DOMAIN_ERRORS = {
  'archivedSessions/restore': [
    { code: 'restore-unsupported', sessionId: 'session-1', message: 'unsupported' },
  ],
  'archivedSessions/delete': [
    { code: 'session-running', sessionId: 'session-1', message: 'running' },
    { code: 'session-not-found', sessionId: 'session-1', message: 'missing' },
    { code: 'delete-unsupported', sessionId: 'session-1', message: 'unsupported' },
  ],
  'archivedSessions/deleteWorkspace': [
    { code: 'workspace-sessions-running', runningSessionCount: 1, message: 'running' },
    { code: 'workspace-delete-unsupported', message: 'unsupported' },
    { code: 'workspace-delete-partial', deletedCount: 1, failedSessionId: 'session-1', message: 'partial' },
  ],
  'archivedSessions/deleteWorkspaceRegistration': [
    { code: 'workspace-not-found', message: 'missing' },
    { code: 'workspace-registration-delete-unsupported', message: 'unsupported' },
  ],
  'archivedSessions/updateCleanupSettings': [
    { code: 'cleanup-settings-invalid', message: 'invalid' },
  ],
}

function fail(category, detail) {
  throw new Error(`${category}: ${detail}`)
}

function requireContract(condition, category, detail) {
  if (!condition) fail(category, detail)
}

function verifyTextContract(relativePath) {
  const path = resolve(relativePath)
  if (!existsSync(path)) fail('stale artifact', `missing generated Typert artifact: ${relativePath}`)

  const source = readFileSync(path, 'utf8')
  for (const method of REQUIRED_ENDPOINTS) {
    const endpoint = `archivedSessions/${method}`
    const endpointOffset = source.indexOf(endpoint)
    if (endpointOffset < 0) fail('missing endpoint', `${relativePath} is missing endpoint ${endpoint}`)

    // Retain the inexpensive first-pass guard: generated endpoint ids precede
    // their invocation codecs, so check the descriptor-sized text window.
    const descriptor = source.slice(endpointOffset, endpointOffset + 1600)
    if (!descriptor.includes("mode: 'strict'")) {
      fail('old schema', `${relativePath} has no strict codec for ${endpoint}`)
    }
    if (!descriptor.includes('create:')) {
      fail('old schema', `${relativePath} has no create() codec factory for ${endpoint} (0.3 requires create:, not schema:)`)
    }
    // Match a top-level codec key, not legitimate jsonSchema projection fields
    // or quoted description/message text.
    const code = descriptor.split('\n').filter(line => !line.includes("'")).join('\n')
    if (/(^|[\s{,])schema:\s/m.test(code)) {
      fail('old schema', `${relativePath} still uses the removed schema: codec contribution for ${endpoint}`)
    }
  }
  return path
}

async function packageVersion(packageJsonSpecifier) {
  try {
    const packageJsonUrl = import.meta.resolve(packageJsonSpecifier)
    return JSON.parse(readFileSync(fileURLToPath(packageJsonUrl), 'utf8')).version
  } catch (error) {
    fail('protocol export failure', `cannot resolve ${packageJsonSpecifier}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function importArtifact(path, exportName, relativePath) {
  return import(pathToFileURL(path).href).then(module => {
    if (!(exportName in module)) {
      fail('protocol export failure', `${relativePath} does not export ${exportName}`)
    }
    return module[exportName]
  }, error => {
    fail('protocol export failure', `${relativePath} could not be imported: ${error instanceof Error ? error.message : String(error)}`)
  })
}

function verifyEndpoints(endpoints, relativePath) {
  const actual = new Set(endpoints)
  if (actual.size !== endpoints.length) {
    fail('protocol export failure', `${relativePath} materialized duplicate invocation endpoints`)
  }
  if (endpoints.length !== REQUIRED_ENDPOINTS.length) {
    fail('protocol export failure', `${relativePath} materialized ${endpoints.length} endpoints; expected exactly ${REQUIRED_ENDPOINTS.length}`)
  }
  for (const method of REQUIRED_ENDPOINTS) {
    const endpoint = `archivedSessions/${method}`
    if (!actual.has(endpoint)) fail('missing endpoint', `${relativePath} materialized metadata is missing endpoint ${endpoint}`)
  }
  for (const endpoint of actual) {
    if (!endpoint.startsWith('archivedSessions/')) continue
    if (!REQUIRED_ENDPOINTS.includes(endpoint.slice('archivedSessions/'.length))) {
      fail('protocol export failure', `${relativePath} unexpectedly exports endpoint ${endpoint}`)
    }
  }
}

function materializeCodec(codec, subject) {
  requireContract(codec !== undefined && codec !== null, 'old schema', `${subject} has no codec`)
  requireContract(codec && codec.mode === 'strict', 'old schema', `${subject} is not a strict 0.3 codec`)
  requireContract(typeof codec.create === 'function', 'old schema', `${subject} has no create() factory`)
  let schema
  try {
    schema = codec.create()
  } catch (error) {
    fail('loader materialization failure', `${subject} create() threw: ${error instanceof Error ? error.message : String(error)}`)
  }
  requireContract(schema && typeof schema.safeParse === 'function', 'loader materialization failure', `${subject} create() did not return a parseable schema`)
  return schema
}

function verifyDescriptor(descriptor, endpoint, relativePath, { host }) {
  const subject = `${relativePath} ${endpoint}`
  requireContract(descriptor && descriptor.namespace === 'archivedSessions', 'protocol export failure', `${subject} has an invalid namespace`)
  requireContract(descriptor.method === endpoint.slice('archivedSessions/'.length), 'protocol export failure', `${subject} has an invalid method`)
  requireContract(descriptor.id === `${PACKAGE_NAME}#${endpoint}`, 'protocol export failure', `${subject} has an invalid invocation id`)
  requireContract(descriptor.service === 'archivedSessions', 'protocol export failure', `${subject} has an invalid service key`)
  requireContract(descriptor.invocation?.kind === 'direct', 'protocol export failure', `${subject} is not a direct invocation descriptor`)
  requireContract(Array.isArray(descriptor.parameters), 'protocol export failure', `${subject} parameters are not an array`)

  const resultSchema = materializeCodec(descriptor.result, `${subject} result`)
  verifyCodecProjection(descriptor.result, `${subject} result`)
  for (const parameter of descriptor.parameters) {
    materializeCodec(parameter.codec, `${subject} parameter ${parameter.name}`)
    verifyCodecProjection(parameter.codec, `${subject} parameter ${parameter.name}`)
    if (host || parameter.strictCodec !== undefined) {
      materializeCodec(parameter.strictCodec, `${subject} strict parameter ${parameter.name}`)
      verifyCodecProjection(parameter.strictCodec, `${subject} strict parameter ${parameter.name}`)
    }
  }
  return resultSchema
}

function verifyHostMaterialization(contribution, relativePath) {
  requireContract(Array.isArray(contribution.invocations), 'protocol export failure', `${relativePath} TYPERT.invocations is not an array`)
  const endpoints = contribution.invocations.map(descriptor => `${descriptor.namespace}/${descriptor.method}`)
  verifyEndpoints(endpoints, relativePath)
  for (const descriptor of contribution.invocations) {
    const endpoint = `${descriptor.namespace}/${descriptor.method}`
    const resultSchema = verifyDescriptor(descriptor, endpoint, relativePath, { host: true })
    verifyDomainErrors(resultSchema, endpoint, relativePath)
  }
}

function verifyProjection(value, subject) {
  requireContract(value && typeof value === 'object' && !Array.isArray(value), 'loader materialization failure', `${subject} is not a JSON Schema projection`)
}

function verifyCodecProjection(codec, subject) {
  if (codec.jsonSchema !== undefined) {
    verifyProjection(codec.jsonSchema, subject)
    return
  }
  requireContract(typeof codec.jsonSchemaError === 'string' && codec.jsonSchemaError.length > 0,
    'loader materialization failure', `${subject} has neither a JSON Schema projection nor a projection error`)
}

function verifyDomainErrors(schema, endpoint, relativePath) {
  for (const fixture of RESULT_VALUES[endpoint] ?? []) {
    const parsed = schema.safeParse(fixture)
    requireContract(parsed.success, 'loader materialization failure', `${relativePath} ${endpoint} result factory rejected its success value`)
  }
  for (const fixture of DOMAIN_ERRORS[endpoint] ?? []) {
    const parsed = schema.safeParse(fixture)
    requireContract(parsed.success, 'loader materialization failure', `${relativePath} ${endpoint} result factory rejected domain error ${fixture.code}`)
    const { message: _message, ...withoutMessage } = fixture
    const missingMessage = schema.safeParse(withoutMessage)
    requireContract(!missingMessage.success, 'loader materialization failure', `${relativePath} ${endpoint} domain error ${fixture.code} does not require its message`)
  }
}

function verifyRemoteMaterialization(remote, relativePath) {
  requireContract(remote && remote.package === PACKAGE_NAME, 'protocol export failure', `${relativePath} TYPERT_REMOTE has the wrong package identity`)
  let descriptors
  let methods
  try {
    descriptors = remote.descriptors
    methods = remote.methods
  } catch (error) {
    fail('loader materialization failure', `${relativePath} TYPERT_REMOTE could not materialize descriptors: ${error instanceof Error ? error.message : String(error)}`)
  }
  requireContract(Array.isArray(descriptors), 'protocol export failure', `${relativePath} TYPERT_REMOTE.descriptors is not an array`)
  requireContract(methods && typeof methods === 'object', 'protocol export failure', `${relativePath} TYPERT_REMOTE.methods is not an object`)
  const endpoints = descriptors.map(descriptor => `${descriptor.namespace}/${descriptor.method}`)
  verifyEndpoints(endpoints, relativePath)

  for (const descriptor of descriptors) {
    const endpoint = `${descriptor.namespace}/${descriptor.method}`
    verifyDescriptor(descriptor, endpoint, relativePath, { host: false })
    const method = methods[endpoint]
    requireContract(method === descriptor, 'protocol export failure', `${relativePath} ${endpoint} has no matching method descriptor`)
    requireContract(typeof method.input === 'function' && typeof method.invoke === 'function', 'protocol export failure', `${relativePath} ${endpoint} has no generated input/invoke helpers`)

    let input
    let inputSchema
    try {
      input = method.input({ strict: true })
      inputSchema = input.create()
    } catch (error) {
      fail('loader materialization failure', `${relativePath} ${endpoint} strict input could not materialize: ${error instanceof Error ? error.message : String(error)}`)
    }
    requireContract(inputSchema && typeof inputSchema.safeParse === 'function', 'loader materialization failure', `${relativePath} ${endpoint} strict input factory returned no parseable schema`)
    verifyProjection(input.jsonSchema, `${relativePath} ${endpoint} strict input`)
    requireContract(input.jsonSchema.type === 'object' && input.jsonSchema.additionalProperties === false, 'loader materialization failure', `${relativePath} ${endpoint} strict input projection is not a closed object`)

    // The built-in loader validates static descriptor shape, but deliberately
    // leaves the Remote Client's consumer-owned input parsers/projections lazy.
    // Exercise those real protocol factory accessors here and parse each domain
    // failure branch instead of coercing the client export into a Host manifest.
    const resultSchema = materializeCodec(method.result, `${relativePath} ${endpoint} result`)
    verifyDomainErrors(resultSchema, endpoint, relativePath)

    if (method.result.jsonSchema !== undefined) {
      verifyProjection(method.result.jsonSchema, `${relativePath} ${endpoint} result`)
    } else {
      requireContract(typeof method.result.jsonSchemaError === 'string' && method.result.jsonSchemaError.length > 0,
        'loader materialization failure', `${relativePath} ${endpoint} result has neither a JSON Schema projection nor a projection error`)
    }
  }
}

async function verifyContract() {
  const hostPath = verifyTextContract(ARTIFACTS.host)
  const remotePath = verifyTextContract(ARTIFACTS.remote)

  const loaderVersion = await packageVersion('@deepseek-ai/dsh-typert-loader/package.json')
  const protocolVersion = await packageVersion('@deepseek-ai/dsh-typert-protocol/package.json')
  requireContract(/^0\.3\./.test(loaderVersion), 'protocol export failure', `expected official 0.3 loader, found ${loaderVersion}`)
  requireContract(/^0\.3\./.test(protocolVersion), 'protocol export failure', `expected official 0.3 protocol, found ${protocolVersion}`)

  let loader
  try {
    loader = await import('@deepseek-ai/dsh-typert-loader')
  } catch (error) {
    fail('protocol export failure', `cannot import official 0.3 loader: ${error instanceof Error ? error.message : String(error)}`)
  }
  requireContract(typeof loader.validateTypertManifest === 'function', 'protocol export failure', 'official 0.3 loader does not export validateTypertManifest')

  const exportedHost = await importArtifact(hostPath, 'TYPERT', ARTIFACTS.host)
  let contribution
  try {
    contribution = loader.validateTypertManifest(PACKAGE_NAME, exportedHost)
  } catch (error) {
    fail('loader materialization failure', `${ARTIFACTS.host} rejected by official validateTypertManifest: ${error instanceof Error ? error.message : String(error)}`)
  }
  verifyHostMaterialization(contribution, ARTIFACTS.host)

  const exportedRemote = await importArtifact(remotePath, 'TYPERT_REMOTE', ARTIFACTS.remote)
  verifyRemoteMaterialization(exportedRemote, ARTIFACTS.remote)

  console.log(`Typert contract verified: ${ARTIFACTS.host}, ${ARTIFACTS.remote} (loader ${loaderVersion}, protocol ${protocolVersion}; ${REQUIRED_ENDPOINTS.length} endpoints)`)
}

try {
  await verifyContract()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
