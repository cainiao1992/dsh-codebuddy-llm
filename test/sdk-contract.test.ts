/**
 * Compile-time and runtime contract with @tencent-ai/agent-sdk.
 *
 * Everything here is an assumption the adapter depends on but the SDK does
 * not promise: the four `unstable_v2_*` entry points, the V2 session member
 * set, the ExecutionError failure kind, the four-argument `tool()` helper
 * (the published docs show two), and the SessionOptions fields the adapter
 * fills. `satisfies`/type-level assertions make a shape change a typecheck
 * failure; the runtime checks pin arity and return shapes.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  ExecutionError,
  createSdkMcpServer,
  tool,
  unstable_v2_authenticate,
  unstable_v2_createSession,
  unstable_v2_logout,
  unstable_v2_resumeSession,
} from '@tencent-ai/agent-sdk'
import type { SessionOptions } from '@tencent-ai/agent-sdk'

/** `true` only when `T` has every member named in `K` (non-distributive). */
type HasMembers<T, K extends PropertyKey> = [K] extends [keyof T] ? true : never

type CreatedSession = ReturnType<typeof unstable_v2_createSession>

const sessionFactories = {
  create: unstable_v2_createSession,
  resume: unstable_v2_resumeSession,
} satisfies {
  create: (options: SessionOptions) => unknown
  resume: (sessionId: string, options: SessionOptions) => unknown
}
const _sessionMembers: HasMembers<
  CreatedSession,
  'sessionId' | 'hasPendingHistory' | 'send' | 'stream' | 'interrupt' | 'close' | 'getAvailableModelsRaw'
> = true
const _failureMembers: HasMembers<ExecutionError, 'errors' | 'subtype'> = true

/** The exact fields the adapter sets on every generation. */
const adapterOptions = {
  model: 'm',
  maxTurns: 1,
  includePartialMessages: true,
  permissionMode: 'bypassPermissions',
  tools: [],
  disallowedTools: ['Bash'],
  settingSources: [],
  persistSession: true,
  systemPrompt: 'neutral',
  env: {},
  pathToCodebuddyCode: '/payload',
  effort: 'high',
  thinking: { type: 'disabled' },
  mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: {} } },
} satisfies SessionOptions

const _effort: NonNullable<SessionOptions['effort']> = 'max'
const _thinkingDisabled: NonNullable<SessionOptions['thinking']> = { type: 'disabled' }
const _disallowedTools: NonNullable<SessionOptions['disallowedTools']> = ['Bash']

void [sessionFactories, _sessionMembers, _failureMembers, adapterOptions, _effort, _thinkingDisabled, _disallowedTools]

describe('@tencent-ai/agent-sdk contract', () => {
  it('exports the four unstable V2 entry points and the MCP helpers as functions', () => {
    for (const entry of [unstable_v2_createSession, unstable_v2_resumeSession, unstable_v2_authenticate, unstable_v2_logout]) {
      assert.equal(typeof entry, 'function')
    }
    assert.equal(typeof createSdkMcpServer, 'function')
    assert.equal(typeof tool, 'function')
  })

  it('tool() takes (name, description, schema, handler) — four parameters, not two', () => {
    assert.equal(tool.length, 4)
    const definition = tool('probe', 'probe tool', {}, async () => ({ content: [] }))
    assert.equal(definition.name, 'probe')
    assert.equal(definition.description, 'probe tool')
    assert.deepEqual(definition.inputSchema, {})
    assert.equal(typeof definition.handler, 'function')
  })

  it('createSdkMcpServer() returns the sdk server config shape', () => {
    const server = createSdkMcpServer({ name: 'probe' })
    assert.equal(server.type, 'sdk')
    assert.equal(server.name, 'probe')
    assert.ok(server.instance !== undefined)
  })

  it('ExecutionError carries the errors array and the structured subtype', () => {
    const error = new ExecutionError(['Max turns (1) exceeded'], 'error_max_turns')
    assert.deepEqual(error.errors, ['Max turns (1) exceeded'])
    assert.equal(error.subtype, 'error_max_turns')
    assert.ok(error instanceof Error)
  })
})
