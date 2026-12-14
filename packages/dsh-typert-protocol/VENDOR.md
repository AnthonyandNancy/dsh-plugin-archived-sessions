# Vendored `@deepseek-ai/dsh-typert-protocol`

This directory is a **workspace package whose runtime and declarations are a verbatim
copy of the published `@deepseek-ai/dsh-typert-protocol@0.3.0-rc.1` build**, not source
that this repository compiles. `lib/` is checked in (an exception in `.gitignore`).

## Why it lives here at all

The Typert generator only recognises `Remote` / `RemoteScope` / `TypertRemoteService`
when their declarations come from a package it registered through the **aggregate
 tsconfig's `projectReferences`**, and the workspace analyzer only accepts referenced
projects under `<workspace root>/packages` or `vendor`. A plugin repository therefore
keeps the protocol inside `packages/`; resolving it from `node_modules` makes Remote
methods invisible.

It also has to be a *source* package for the analyzer. The analyzer maps each published
export target back to source (`lib/types/<name>.d.ts` → `src/<name>.ts`) and looks that
file up in its TypeScript program. The three files in `src/` are generated one-line
re-export shims that put the published declarations in this source plane without
copying protocol source code.

The 0.3.0-rc.1 build adds the `TypertResourceResolveInput` type and retains the public
`./remote-info` subpath. The shim generator therefore covers the package entry,
`./types`, and `./remote-info` declarations. `TypertRegistryContract` remains
intentionally absent from all source-plane shims: its `Context.typert` member is
installed by the launcher, so exporting it here would make the Typert generator treat
this package as the provider of that service and require a nonexistent `./typert`
artifact.

## Published source

The synchronized build came from the unpacked published package:

```text
C:\Users\guojl\AppData\Local\Temp\dsh030-inspect-31340\unpack\deepseek-ai-dsh-typert-protocol-0.3.0-rc.1\package
```

Only its `lib/` tree is vendored. JavaScript, declarations, and source maps under
`lib/` must remain upstream output and must not be hand edited.

## Updating it

From the workspace root, copy the published `lib/` tree, update this package's metadata
to the published version and dependencies, then regenerate and verify the source-plane
shims:

```bash
$pub='C:\path\to\unpacked\@deepseek-ai\dsh-typert-protocol-0.3.0-rc.1\package'
Remove-Item -Recurse -Force packages/dsh-typert-protocol/lib
Copy-Item -Recurse "$pub/lib" packages/dsh-typert-protocol/lib
node packages/dsh-typert-protocol/scripts/sync-shims.mjs
node packages/dsh-typert-protocol/scripts/sync-shims.mjs --check
```

When package metadata changes, regenerate `pnpm-lock.yaml` with the workspace's pnpm
version and commit the required lockfile refresh. Keep the local workspace link identity
(`@deepseek-ai/dsh-typert-protocol: workspace:^`) intact.

The package metadata and public exports mirror 0.3.0-rc.1: `@deepseek-ai/dsh-brand`,
`@deepseek-ai/dsh-util-values`, and `zod` are runtime dependencies; Cordis and
`@deepseek-ai/dsh-error` are peer dependencies and development dependencies; the
entry, `./types`, and `./remote-info` exports point to the corresponding `lib/` files.

## What this replaced

Earlier versions carried a hand-copied tree of upstream source that this repository
compiled into `lib/`. Published builds are now synchronized directly so runtime and
declaration behavior stays aligned with the generator's installed protocol version.
