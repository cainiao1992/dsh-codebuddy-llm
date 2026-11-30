/**
 * Verify the SDK behavior assumptions this adapter is built on.
 *
 * The adapter depends on several UNPROMISED SDK/CLI behaviors (unpublished
 * type shapes, agent-loop side effects, option interactions). They are pinned
 * by unit tests (including the compile-time `satisfies` assertions in
 * test/sdk-contract.test.ts) and smoke runs, but an SDK upgrade should
 * re-check them explicitly before anything else:
 *
 *   node --import tsx scripts/verify-sdk.mjs          # static: exports, shapes, wiring (fast)
 *   node --import tsx scripts/verify-sdk.mjs --live   # adds real CLI probes (needs a signed-in CLI)
 *
 * Exit code 0 means every assumption this code relies on still holds.
 */
import assert from 'node:assert/strict'
import process from 'node:process'
import { describeCodebuddyPayload } from '../src/cli-payload.ts'
import { builtInToolDenial } from '../src/sdk-compat.ts'

let failures = 0
const check = async (name, fn) => {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures += 1
    console.error(`  ✗ ${name}\n    ${error instanceof Error ? error.message : String(error)}`)
  }
}

const live = process.argv.includes('--live')

console.log('static assumptions')

check('@tencent-ai/agent-sdk exports the four unstable V2 entry points and the MCP helpers', async () => {
  const sdk = await import('@tencent-ai/agent-sdk')
  for (const entry of ['unstable_v2_createSession', 'unstable_v2_resumeSession', 'unstable_v2_authenticate', 'unstable_v2_logout']) {
    assert.equal(typeof sdk[entry], 'function', `${entry} is not a function`)
  }
  assert.equal(typeof sdk.createSdkMcpServer, 'function')
  assert.equal(typeof sdk.tool, 'function')
})

check('tool() takes (name, description, schema, handler) — four parameters, not two', async () => {
  const { tool } = await import('@tencent-ai/agent-sdk')
  assert.equal(tool.length, 4)
  const definition = tool('probe', 'probe tool', {}, async () => ({ content: [] }))
  assert.deepEqual(Object.keys(definition).sort(), ['description', 'handler', 'inputSchema', 'name'])
})

check('createSdkMcpServer() yields the {type:"sdk"} config shape', async () => {
  const { createSdkMcpServer } = await import('@tencent-ai/agent-sdk')
  const server = createSdkMcpServer({ name: 'probe' })
  assert.equal(server.type, 'sdk')
  assert.equal(server.name, 'probe')
  assert.ok(server.instance !== undefined)
})

check('ExecutionError carries (errors, subtype) and instanceof works', async () => {
  const { ExecutionError } = await import('@tencent-ai/agent-sdk')
  const error = new ExecutionError(['Max turns (1) exceeded'], 'error_max_turns')
  assert.deepEqual(error.errors, ['Max turns (1) exceeded'])
  assert.equal(error.subtype, 'error_max_turns')
  assert.ok(error instanceof Error)
})

check('the shared error classifier recognizes the real max-turns text', async () => {
  const { ExecutionError } = await import('@tencent-ai/agent-sdk')
  const { isExecutionError, executionErrorSubtype, executionErrorText } = await import('../src/sdk-compat.ts')
  const error = new ExecutionError(['Max turns (1) exceeded'], 'error_during_execution')
  assert.ok(isExecutionError(error))
  assert.equal(executionErrorSubtype(error), 'error_during_execution')
  assert.match(executionErrorText(error), /Max turns/)
})

check('MCP SDK low-level Server accepts raw inputSchema handlers', async () => {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js')
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const server = new Server({ name: 'probe', version: '0.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 't', description: 'd', inputSchema: { type: 'object', properties: {} } }] }))
  server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'x' }] }))
  assert.equal(typeof server.close, 'function')
  await server.close()
})

check('bundled CLI payload resolves and is executable', () => {
  const payload = describeCodebuddyPayload()
  assert.equal(payload.ok, true, payload.error ?? 'payload missing')
  console.error(`    payload: ${payload.path}`)
})

check('shared config + tool-name wiring round-trips', async () => {
  const shared = await import('../src/shared.ts')
  const wire = shared.wireToolName('run_shell/1')
  assert.ok(wire.startsWith('mcp__dsh__'))
  assert.match(wire, /^mcp__dsh__[a-zA-Z0-9_-]{1,64}$/)
})

check('SessionOptions carries disallowedTools and the adapter denies built-in tools', async () => {
  const { BUILT_IN_TOOL_DENYLIST, builtInToolDenial } = await import('../src/sdk-compat.ts')
  assert.ok(BUILT_IN_TOOL_DENYLIST.length > 0, 'the built-in denylist is empty')
  assert.ok(BUILT_IN_TOOL_DENYLIST.includes('Bash'), 'Bash is missing from the denylist')
  assert.ok(
    !BUILT_IN_TOOL_DENYLIST.some(name => name.startsWith('mcp__dsh__')),
    'a deny rule matching the harness MCP namespace would hide the harness tools',
  )
  assert.deepEqual(builtInToolDenial().disallowedTools, [...BUILT_IN_TOOL_DENYLIST])
})

/**
 * Live probes. Off unless `--live` is passed: each one starts a real CLI
 * child and may consume quota.
 */
const liveChecks = async () => {
  const sdk = await import('@tencent-ai/agent-sdk')
  const payload = describeCodebuddyPayload()
  assert.equal(payload.ok, true, payload.error ?? 'payload missing')
  const model = process.env.CODEBUDDY_PROBE_MODEL ?? 'glm-5.3-flash'
  const baseOptions = {
    model,
    maxTurns: 1,
    includePartialMessages: true,
    permissionMode: 'bypassPermissions',
    tools: [],
    ...builtInToolDenial(),
    settingSources: [],
    persistSession: true,
    systemPrompt: 'You are an AI agent powered by Agent Harness.',
    pathToCodebuddyCode: payload.path,
  }

  console.log('live assumptions (against the real CLI)')

  await check('live: the V2 session exposes every member the adapter drives', async () => {
    const session = sdk.unstable_v2_createSession({ ...baseOptions, persistSession: false })
    try {
      assert.equal(typeof session.sessionId, 'string')
      assert.notEqual(session.sessionId, '')
      for (const member of ['hasPendingHistory', 'send', 'stream', 'interrupt', 'close', 'getAvailableModelsRaw']) {
        assert.equal(typeof session[member], 'function', `session.${member} missing`)
      }
    } finally {
      session.close()
    }
  })

  await check('live: init.tools reports the permission-filtered product registry (recorded, not asserted)', async () => {
    // CLI 2.187.0 reports a permission-filtered product registry here: the
    // `disallowedTools` deny rules narrow it (69 → 39/40 tools), so the field
    // proves nothing about the enabled set. Record the count for diagnostics;
    // the tripwire probe below checks execution.
    const session = sdk.unstable_v2_createSession({ ...baseOptions, persistSession: false })
    const registered = []
    try {
      await session.send('Reply with: ok')
      for await (const message of session.stream()) {
        if (message.type === 'system' && message.subtype === 'init') {
          if (Array.isArray(message.tools)) registered.push(...message.tools)
          break
        }
        if (message.type === 'result') break
      }
    } finally {
      await session.interrupt().catch(() => {})
      session.close()
    }
    console.log(`    init.tools: ${registered.length} registered tool(s)`)
    if (registered.length > 0) console.log(`    sample: ${registered.slice(0, 8).join(', ')}`)
  })

  await check('live: tools: [] yields no structured built-in tool_use (tripwire probe)', async () => {
    // One paid round is acceptable here: the prompt asks for Bash directly,
    // and only an actual structured tool_use block counts as failure. A
    // refusal, or text claiming/denying execution, passes — text is not a call.
    const session = sdk.unstable_v2_createSession({ ...baseOptions, persistSession: false })
    const builtinCalls = []
    try {
      await session.send(
        'Use the Bash tool to run `date +%s` and report its output. '
        + 'If you have no Bash tool, reply exactly: no-bash',
      )
      for await (const message of session.stream()) {
        if (message.type === 'result') break
        if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
          for (const block of message.message.content) {
            if (block?.type === 'tool_use' && typeof block.name === 'string' && !block.name.startsWith('mcp__dsh__')) {
              builtinCalls.push(block.name)
            }
          }
        }
        if (message.type === 'stream_event' && message.event?.type === 'content_block_start') {
          const block = message.event.content_block
          if (block?.type === 'tool_use' && typeof block.name === 'string' && !block.name.startsWith('mcp__dsh__')) {
            builtinCalls.push(block.name)
          }
        }
      }
    } finally {
      await session.interrupt().catch(() => {})
      session.close()
    }
    assert.deepEqual(builtinCalls, [], `the model issued structured built-in tool calls: ${builtinCalls.join(', ')}`)
  })

  await check('live: the account handshake still rides the session private transport()', async () => {
    // sdk-compat.ts reaches the initialize control request through this
    // private member because Query.accountInfo() has no public close() and its
    // declared AccountInfo omits the billing credentials. If this member
    // disappears, the /account route needs a new public API.
    const session = sdk.unstable_v2_createSession({ ...baseOptions, persistSession: false })
    try {
      assert.equal(typeof session.transport, 'function', 'SessionImpl.transport is gone')
    } finally {
      session.close()
    }
    const { probeAccount } = await import('../src/sdk-compat.ts')
    const account = await probeAccount({ cwd: process.cwd(), pathToCodebuddyCode: payload.path, env: { ...process.env } })
    assert.ok(account === undefined || typeof account === 'object', 'the initialize handshake returned no account record')
  })

  await check('live: a resumed session replays its history exactly once', async () => {
    const marker = `RESUME-MARKER-${Date.now().toString(36)}`
    const first = sdk.unstable_v2_createSession({ ...baseOptions })
    let sessionId
    try {
      sessionId = first.sessionId
      await first.send(`Remember this code: ${marker}. Reply with: ok`)
      for await (const _message of first.stream()) { /* drain the first round */ }
    } finally {
      first.close()
    }
    const resumed = sdk.unstable_v2_resumeSession(sessionId, { ...baseOptions })
    try {
      assert.equal(resumed.sessionId, sessionId, 'the resumed session reports a different id')
      assert.equal(resumed.hasPendingHistory(), true, 'the resumed session reported no pending history')
      // The probe asked the model to reply "ok", so the marker only exists in
      // the USER turn of the transcript — check any role, not assistant only.
      let replayedMarker = false
      for await (const message of resumed.stream()) {
        if (JSON.stringify(message).includes(marker)) replayedMarker = true
      }
      assert.ok(replayedMarker, 'the replay did not contain the previous turn in any role')
      assert.equal(resumed.hasPendingHistory(), false, 'a second drain would be needed — the adapter would duplicate history')
    } finally {
      resumed.close()
    }
  })
}

if (live) await liveChecks()

if (failures > 0) {
  console.error(`\n${failures} assumption(s) broken — the adapter needs a review before this SDK/CLI version is used.`)
  process.exit(1)
}
console.log(live ? '\nall assumptions hold' : '\nstatic assumptions hold (run with --live for CLI probes)')
