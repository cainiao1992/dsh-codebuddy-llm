/**
 * Real smoke test against the local CodeBuddy CLI (requires a signed-in CLI
 * or CODEBUDDY_API_KEY in the environment):
 *
 *   node --import tsx scripts/smoke.mjs text     — one serialized round
 *   node --import tsx scripts/smoke.mjs tools    — one tool-call round
 *   node --import tsx scripts/smoke.mjs catalog  — model catalogue listing
 *   node --import tsx scripts/smoke.mjs abort    — abort mid-generation
 */
import process from 'node:process'

const mode = process.argv[2] ?? 'text'

const adapterModule = await import('../src/adapter.ts')
const { CodeBuddyLlmAdapter } = adapterModule

const adapter = new CodeBuddyLlmAdapter(() => ({
  env: {},
}), {
  warn: (...args) => console.error('[warn]', ...args),
  debug: (...args) => console.error('[debug]', ...args),
})

const systemMessage = {
  role: 'system',
  source: { kind: 'system-prompt' },
  id: 's1',
  content: [{ type: 'text', text: 'You are a coding assistant. Accomplish tasks by calling the provided tools; never fabricate tool results, and never answer with a code block when a tool can do the work.' }],
}

function print(chunk) {
  if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
  else if (chunk.type === 'reasoning-delta') { /* keep the output readable */ }
  else console.log('\n[chunk]', chunk.type, JSON.stringify(chunk.block ?? chunk.usage ?? chunk.reason ?? chunk))
}

if (mode === 'text') {
  const options = {
    provider: 'codebuddy',
    model: 'glm-5.3-flash',
    reasoningEffort: 'low',
    messages: [
      systemMessage,
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: '1+1=? Answer with the number only.' }] },
      { role: 'assistant', source: { kind: 'model', provider: 'codebuddy', model: 'glm-5.3-flash' }, id: 'a1', content: [{ type: 'text', text: '2' }] },
      { role: 'user', source: { kind: 'user' }, id: 'u2', content: [{ type: 'text', text: 'Now add 3 to that. Again the number only.' }] },
    ],
    tools: [],
  }
  for await (const chunk of adapter.stream(options)) print(chunk)
  console.log('\n--- text round done ---')
} else if (mode === 'tools') {
  const options = {
    provider: 'codebuddy',
    model: 'glm-5.3-flash',
    messages: [
      systemMessage,
      { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: '请调用 bash 工具执行 ls / 然后告诉我有几个目录。' }] },
    ],
    tools: [{
      name: 'bash',
      description: 'Run a shell command and return its output.',
      parameters: { type: 'object', properties: { command: { type: 'string', description: 'The shell command to run.' } }, required: ['command'] },
    }],
  }
  for await (const chunk of adapter.stream(options)) print(chunk)
  console.log('\n--- tool round done ---')
} else if (mode === 'catalog') {
  const models = await adapter.listModels('codebuddy')
  for (const model of models) console.log(`${model.id} — ${model.name}`)
  console.log('--- catalog done ---')
} else if (mode === 'session') {
  // Two rounds: round 1 goes stateless, round 2 resumes the CLI session when
  // the harness replays the assistant message carrying the replay state.
  const adapter = new CodeBuddyLlmAdapter(() => ({
    env: {},
  }), { warn: (...a) => console.error('[warn]', ...a), debug: () => {} })
  const system = {
    role: 'system', source: { kind: 'system-prompt' }, id: 's1',
    content: [{ type: 'text', text: 'You are a helpful assistant with a good memory.' }],
  }
  const round1Messages = [
    system,
    { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'My favorite number is 42. Just say "noted".' }] },
  ]
  const round1 = { provider: 'codebuddy', model: 'glm-5.3-flash', messages: round1Messages, tools: [] }
  let replayState
  let usage1
  for await (const chunk of adapter.stream(round1)) {
    if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
    if (chunk.type === 'finish') replayState = chunk.replayState
    if (chunk.type === 'usage') usage1 = chunk.usage
  }
  console.log('\n[round 1 finish] replayState =', JSON.stringify(replayState))
  if (replayState === undefined) {
    console.log('[round 1 did not publish replay state — nothing to resume]')
    process.exit(0)
  }
  const round2Messages = [
    ...round1Messages,
    {
      role: 'assistant',
      source: { kind: 'model', provider: 'codebuddy', model: 'glm-5.3-flash', replayState },
      id: 'a1',
      content: [{ type: 'text', text: 'Noted.' }],
    },
    { role: 'user', source: { kind: 'user' }, id: 'u2', content: [{ type: 'text', text: 'What is my favorite number? Answer with the number only.' }] },
  ]
  let usage2
  for await (const chunk of adapter.stream({ provider: 'codebuddy', model: 'glm-5.3-flash', messages: round2Messages, tools: [] })) {
    if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
    if (chunk.type === 'usage') usage2 = chunk.usage
  }
  console.log(`\n[round 2 usage] input=${usage2?.inputTokens} cachedRead=${usage2?.cacheReadTokens} (round 1 input=${usage1?.inputTokens})`)
  console.log('--- session round done (round 2 must answer 42; resume logs warn if it degraded) ---')
} else if (mode === 'abort') {
  const options = {
    provider: 'codebuddy',
    model: 'glm-5.3-flash',
    messages: [systemMessage, { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'Count from 1 to 500, one number per line.' }] }],
    tools: [],
  }
  const controller = new AbortController()
  const run = adapter.stream({ ...options, signal: controller.signal })
  let seen = 0
  let abortAnnounced = false
  try {
    for await (const chunk of run) {
      seen += chunk.type === 'text-delta' ? 1 : 0
      if (seen >= 5 && !abortAnnounced) {
        abortAnnounced = true
        controller.abort(new Error('smoke abort'))
        console.log('\n[abort requested after 5 deltas]')
      }
    }
    console.log('\n--- abort round done ---')
  } catch (error) {
    console.log('\n[stream settled]', error.code ?? error.name, error.message?.slice(0, 120))
  }
} else {
  console.error(`unknown mode: ${mode}`)
  process.exit(2)
}
