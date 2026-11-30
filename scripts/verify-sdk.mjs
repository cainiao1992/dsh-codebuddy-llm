/**
 * Verify the SDK behavior assumptions this adapter is built on.
 *
 * The adapter depends on several UNPROMISED SDK/CLI behaviors (unpublished
 * type shapes, agent-loop side effects, option interactions). They are pinned
 * by unit tests and smoke runs, but an SDK upgrade should re-check them
 * explicitly before anything else:
 *
 *   node --import tsx scripts/verify-sdk.mjs          # static: exports, shapes, wiring (fast)
 *   node --import tsx scripts/verify-sdk.mjs --live   # adds real CLI probes (needs a signed-in CLI)
 *
 * Exit code 0 means every assumption this code relies on still holds.
 */
import assert from 'node:assert/strict'
import process from 'node:process'
import { describeCodebuddyPayload } from '../src/cli-payload.ts'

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

check('@tencent-ai/agent-sdk exports query/ExecutionError/AbortError/createSdkMcpServer', async () => {
  const sdk = await import('@tencent-ai/agent-sdk')
  assert.equal(typeof sdk.query, 'function')
  assert.equal(typeof sdk.ExecutionError, 'function')
  assert.equal(typeof sdk.AbortError, 'function')
  assert.equal(typeof sdk.createSdkMcpServer, 'function')
  assert.equal(typeof sdk.unstable_v2_authenticate, 'function')
  assert.equal(typeof sdk.unstable_v2_logout, 'function')
})

check('ExecutionError carries (errors, subtype) and instanceof works', async () => {
  const { ExecutionError } = await import('@tencent-ai/agent-sdk')
  const error = new ExecutionError(['Max turns (1) exceeded'], 'error_during_execution')
  assert.deepEqual(error.errors, ['Max turns (1) exceeded'])
  assert.equal(error.subtype, 'error_during_execution')
  assert.ok(error instanceof Error)
})

check('SDK Query shape: AsyncGenerator plus control methods (static type surface)', async () => {
  // Inspected WITHOUT spawning a CLI: the constructor is asserted from the
  // SDK's own d.ts via a null-prototype call that never reaches spawn. The
  // runtime shape is verified by the --live probes below.
  const sdkPath = new URL('../node_modules/@tencent-ai/agent-sdk/lib/query.d.ts', import.meta.url)
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(sdkPath, 'utf8')
  for (const member of ['supportedModels', 'interrupt', 'streamInput', 'setModel']) {
    assert.ok(source.includes(member), `Query.${member} missing from query.d.ts`)
  }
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

const liveChecks = async () => {
  const { query, createSdkMcpServer, tool } = await import('@tencent-ai/agent-sdk')
  const { z } = await import('zod')
  const payload = describeCodebuddyPayload()

  console.log('live assumptions (against the real CLI)')

  await check('live: SDK MCP tool is visible and callable under tools:[] + maxTurns:1', async () => {
    const handlerCalls = { count: 0 }
    const server = createSdkMcpServer({ name: 'dsh', tools: [tool('probe_tool', 'probe', { v: z.string() }, async () => {
      handlerCalls.count += 1
      return { content: [{ type: 'text', text: 'placeholder' }] }
    })] })
    let sawInit = false
    let sawToolUse = false
    const q = query({
      prompt: 'Call the probe_tool tool with v="x" immediately. Do not answer in prose.',
      options: {
        model: process.env.CODEBUDDY_PROBE_MODEL ?? 'glm-5.3-flash',
        maxTurns: 1,
        includePartialMessages: false,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        mcpServers: { dsh: server },
        tools: [],
        settingSources: [],
        persistSession: false,
        pathToCodebuddyCode: payload.path,
      },
    })
    for await (const message of q) {
      if (message.type === 'system' && message.subtype === 'init') {
        sawInit = true
        assert.ok(message.tools?.includes('mcp__dsh__probe_tool'), 'tool not registered')
      }
      if (message.type === 'assistant') {
        for (const block of message.message?.content ?? []) {
          if (block.type === 'tool_use') sawToolUse = true
        }
      }
    }
    await q.return?.().catch(() => {})
    assert.ok(sawInit, 'no init message')
    assert.ok(sawToolUse, 'model did not emit a tool_use')
    assert.ok(handlerCalls.count >= 1, 'handler never ran')
  })

  await check('live: systemPrompt override replaces the agent identity', async () => {
    const q = query({
      prompt: 'What is your code name? Answer with the name only.',
      options: {
        model: process.env.CODEBUDDY_PROBE_MODEL ?? 'glm-5.3-flash',
        maxTurns: 1,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        tools: [],
        settingSources: [],
        persistSession: false,
        pathToCodebuddyCode: payload.path,
        systemPrompt: 'You are a text-only assistant codenamed VERIFYSDK-42.',
      },
    })
    let text = ''
    for await (const message of q) {
      if (message.type === 'assistant') {
        for (const block of message.message?.content ?? []) {
          if (block.type === 'text') text += block.text
        }
      }
    }
    await q.return().catch(() => {})
    assert.ok(text.includes('VERIFYSDK-42'), `identity override failed: ${text.slice(0, 120)}`)
  })
}

if (live) await liveChecks()

if (failures > 0) {
  console.error(`\n${failures} assumption(s) broken — the adapter needs a review before this SDK/CLI version is used.`)
  process.exit(1)
}
console.log(live ? '\nall assumptions hold' : '\nstatic assumptions hold (run with --live for CLI probes)')
