/**
 * Resolve the CodeBuddy CLI payload that ships inside @tencent-ai/agent-sdk.
 *
 * The SDK silently falls back to searching the machine when
 * `pathToCodebuddyCode` is omitted, which turns a missing payload into an
 * opaque transport error later. Resolving it explicitly here gives every
 * failure a checkable answer at its source — and a settings-page status row
 * for free.
 *
 * @module dsh-codebuddy-llm/cli-payload
 */

import { createRequire } from 'node:module'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Package that ships the CLI payload. */
const SDK_PACKAGE = '@tencent-ai/agent-sdk'

/** Payload location, relative to the SDK package root. */
const PAYLOAD = join('cli', 'bin', 'codebuddy')

let cached: { path: string; sdkRoot: string; cliVersion: string } | undefined

/**
 * Candidate SDK package roots, ordered by preference: the profile's
 * node_modules (the package manager's install target, which survives a Host
 * loader that rewrites module URLs), then Node resolution from this module,
 * then an upward walk covering nested workspace layouts.
 * @returns Existing candidate roots, in preference order, deduplicated.
 */
function candidateRoots(): string[] {
  const roots: string[] = []
  const consider = (root: string | undefined) => {
    if (root !== undefined && !roots.includes(root)) roots.push(root)
  }

  if (process.env.DSH_PROFILE_DIR) {
    consider(join(process.env.DSH_PROFILE_DIR, 'node_modules', '@tencent-ai', 'agent-sdk'))
  }
  try {
    const require = createRequire(import.meta.url)
    consider(dirname(require.resolve(SDK_PACKAGE)))
  } catch {
    // Node resolution failed; the walk below still applies.
  }
  let cursor = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6 && cursor !== dirname(cursor); depth += 1) {
    consider(join(cursor, 'node_modules', '@tencent-ai', 'agent-sdk'))
    if (cursor.endsWith('node_modules')) consider(join(cursor, '@tencent-ai', 'agent-sdk'))
    cursor = dirname(cursor)
  }
  return roots.filter(root => existsSync(join(root, PAYLOAD)))
}

/**
 * Resolve and verify the CLI payload once per process.
 * @returns Verified paths and the payload's CLI version (from cli/package.json).
 * @throws Error naming every searched root when no payload is usable.
 */
export function resolveCodebuddyPayload(): { path: string; sdkRoot: string; cliVersion: string } {
  if (cached !== undefined) return cached
  const roots = candidateRoots()
  if (roots.length === 0) {
    throw new Error(
      `${SDK_PACKAGE} is not installed under any node_modules reachable from `
      + `${dirname(fileURLToPath(import.meta.url))}; reinstall the bundle`,
    )
  }
  for (const sdkRoot of roots) {
    const path = join(sdkRoot, PAYLOAD)
    try {
      accessSync(path, constants.X_OK)
      let cliVersion = ''
      try {
        // cli/package.json carries the payload's CLI version (@tencent-ai/codebuddy-code).
        const manifest = JSON.parse(readFileSync(join(sdkRoot, 'cli', 'package.json'), 'utf8'))
        if (typeof manifest.version === 'string') cliVersion = manifest.version
      } catch {
        // Version is cosmetic for the UA header; resolution must not depend on it.
      }
      cached = { path, sdkRoot, cliVersion }
      return cached
    } catch {
      // A root without an executable payload is skipped; the next one may work.
    }
  }
  throw new Error(
    `the CodeBuddy CLI payload was not found or not executable in: ${roots.join(', ')}; `
    + 'reinstall the bundle so its dependency payload is restored',
  )
}

/** Non-throwing payload description for diagnostics and the settings page. */
export function describeCodebuddyPayload(): { ok: boolean; path?: string; error?: string } {
  try {
    const { path } = resolveCodebuddyPayload()
    return { ok: true, path }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
