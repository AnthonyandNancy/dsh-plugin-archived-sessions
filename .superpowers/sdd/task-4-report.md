# Step 4 report: official Typert loader contract gate

## Status

**PASS.** Step 4 adds the official DSH 0.3 loader validation to the existing artifact contract gate. Host and Remote Client artifacts are checked through their real public runtime contracts, with the Host-only loader API kept separate from the Client protocol factory.

## Requirements and implementation

- Preserved the fast textual guard for all six endpoints:
  `list`, `details`, `restore`, `delete`, `deleteWorkspace`, and `deleteWorkspaceRegistration`.
- Added `@deepseek-ai/dsh-typert-loader@0.3.0-rc.1` as a plugin `devDependency` only. `pnpm-lock.yaml` records the package and its peer/dependency resolution; no production dependency was added.
- Host artifact:
  - imports generated `TYPERT` from `lib/typert.host.js`;
  - calls the official `validateTypertManifest('dsh-plugin-archived-sessions', TYPERT)`;
  - materializes all six returned invocation descriptors and strict codecs;
  - verifies descriptor identity, service, direct invocation, result schemas, projection/projection-error fields, and domain error union branches.
- Remote Client artifact:
  - imports generated `TYPERT_REMOTE` from `lib/typert.remote-client.js`;
  - materializes it through the generated 0.3 `createTypertRemoteInfo` factory already used by the artifact;
  - verifies six descriptors and six matching method helpers;
  - materializes strict named-input and result `.create()` factories;
  - checks closed JSON Schema input projections and parses the generated domain error branches.
- Failure categories remain distinct:
  - `stale artifact`
  - `missing endpoint`
  - `old schema`
  - `loader materialization failure`
  - `protocol export failure`
- Added a focused contract test which mutates a temporary Host artifact to `face: 'client'`; before the gate implementation the test failed because the old gate exited 0 for the invalid face (RED), and after implementation it passes by observing the expected official-loader materialization failure (GREEN).
- Static-test adjustment rationale: the previous artifact assertion was a regex/text check over ignored generated output, overlapping the contract gate without exercising the ABI. It was replaced by a source-boundary assertion for all six `@Remote(...)` declarations. The dedicated runtime test now validates generated artifacts through the actual loader/protocol APIs. Existing source-boundary checks (no direct restore API, one Remote lifecycle owner, etc.) remain.
- No Host/Client source, vendor package, or generated artifact was modified.

## Official API evidence

The configured registry is `https://registry.npmmirror.com`. `npm view @deepseek-ai/dsh-typert-loader@0.3.0-rc.1 version exports dist.tarball --json` returned:

- version: `0.3.0-rc.1`
- root export `.`
- tarball: `https://registry.npmmirror.com/@deepseek-ai/dsh-typert-loader/-/dsh-typert-loader-0.3.0-rc.1.tgz`

The published package declaration exports:

```text
Config
TYPERT_HOST_EXPORT
apply
inject
name
validateTypertManifest
```

The official declaration is:

```text
validateTypertManifest(pkgName: string, exported: unknown): TypertContribution
```

The published source and README state that this validator checks the Host artifact boundary, including `TYPERT.face === 'host'`, schemas, reflection model, invocation descriptors, strict codecs, and callable `create()` factories. Its loader integration imports `mod.TYPERT` from `./typert` and validates it before registry registration.

The generated Client artifact intentionally exports `TYPERT_REMOTE`, not `TYPERT`. The official loader is Host-only, so the gate does not fabricate a Host manifest around the Client export. The Client is validated through the actual generated protocol `createTypertRemoteInfo` instance and its lazy descriptors/methods/schema projections. This is the protocol API limitation: the loader does not expose a Client-face validator, while the generated Client factory exposes the required materialization behavior.

## Verification evidence

TDD RED (before implementing the loader call):

```text
$ node --test tests/typert-loader-contract.test.ts
ℹ tests 1
ℹ pass 0
ℹ fail 1
AssertionError: invalid Host protocol face must fail the contract gate
actual: 0, expected: 0
```

The test failed for the intended reason: the old text-only gate accepted a Host manifest whose face was changed to `client`.

Focused gate and contract/static tests (GREEN):

```text
$ node scripts/check-typert-contract.mjs
Typert contract verified: lib/typert.host.js, lib/typert.remote-client.js (loader 0.3.0-rc.1, protocol 0.3.0-rc.1; 6 endpoints)

$ node --test tests/typert-loader-contract.test.ts tests/static.test.ts
ℹ tests 24
ℹ pass 24
ℹ fail 0

$ node --test tests/static.test.ts
ℹ tests 23
ℹ pass 23
ℹ fail 0
```

Packed-artifact check:

```text
$ npm pack --ignore-scripts --pack-destination <temporary-dir>
$ node <workspace>/scripts/check-typert-contract.mjs  # cwd: extracted package tarball
Typert contract verified: lib/typert.host.js, lib/typert.remote-client.js (loader 0.3.0-rc.1, protocol 0.3.0-rc.1; 6 endpoints)
```

Complete package suite:

```text
$ npm test
ℹ tests 119
ℹ pass 119
ℹ fail 0
```

The package test command also runs the Host TypeScript build before the 119 tests. npm emitted existing configuration warnings for `unsafe-perm`, `es5-ext`, and `config`; no test failures occurred.

## Step 4 files

- `packages/dsh-plugin-archived-sessions/scripts/check-typert-contract.mjs`
- `packages/dsh-plugin-archived-sessions/tests/typert-loader-contract.test.ts`
- `packages/dsh-plugin-archived-sessions/tests/static.test.ts`
- `packages/dsh-plugin-archived-sessions/package.json`
- `pnpm-lock.yaml`
- `.superpowers/sdd/task-4-report.md`
