// A real official SDK AgentLoop and Python bridge, with a deterministic model
// adapter. No account, external inference or user's learning database is used.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import * as plugin from '../src/index.js'

if (!process.argv[2]) throw new Error('usage: node scripts/check-dsh-compat.mjs <official-sdk-install-directory>')
const sdk = createRequire(join(resolve(process.argv[2]), 'package.json'))
const load = name => import(pathToFileURL(sdk.resolve(name)).href)
const { Context } = await load('@deepseek-ai/cordis')
const sessionModule = await load('@deepseek-ai/dsh-session')
const { SessionId } = sessionModule
// 0.3 splits the implementation from the public Session definitions.
const { SessionStore } = typeof sessionModule.SessionStore === 'function'
  ? sessionModule : await load('@deepseek-ai/dsh-session-store')
const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection')
const { AgentRegistry } = await load('@deepseek-ai/dsh-agent')
const { AgentLoop } = await load('@deepseek-ai/dsh-agent-loop')
const { LlmAdapter, LlmRuntime, ToolCallId, createUserMessage } = await load('@deepseek-ai/dsh-llm')
const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt')
const { ToolRuntime } = await load('@deepseek-ai/dsh-tools')
const version = JSON.parse(await readFile(sdk.resolve('@deepseek-ai/dsh-llm/package.json'), 'utf8')).version
assert.equal(version, JSON.parse(await readFile(sdk.resolve('@deepseek-ai/dsh/package.json'), 'utf8')).version, 'host and SDK versions must match')
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
assert.equal(manifest.engines.dsh, manifest.dsh.engines.dsh)
if (version.startsWith('0.4.0-') || version.startsWith('0.3.0-rc.')) {
  const { evaluatePluginCompatibility: check } = await load('@deepseek-ai/dsh-app-boot')

  for (const v of [version, '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.4', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.3.0-rc.99', '0.3.0']) {
    assert.equal(check(manifest, {}, v), undefined, v)
  }
  for (const v of ['0.1.7-rc.2', '0.3.1-alpha.1', '0.3.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.1-alpha.1', '0.4.1']) {
    assert.equal(check(manifest, {}, v)?.requirements['engines.dsh'], manifest.engines.dsh, v)
  }
}
const workspace = await mkdtemp(join(tmpdir(), 'tutor-sdk-'))
const root = new Context()
let requests = 0
try {
  await writeFile(join(workspace, 'source.txt'), 'Synthetic material: verify evidence before making a claim. '.repeat(30))
  if (typeof sessionModule.SessionStore !== 'function') {
    await root.plugin(await load('@deepseek-ai/dsh-session-persistence-jsonl'), { root: join(workspace, 'sessions') })
    await root.plugin((await load('@deepseek-ai/dsh-session-data-persisted')).default)
  }
  new SessionProjectionRegistry(root)
  new SessionStore(root)
  await root.plugin(AgentRegistry)
  new LlmRuntime(root)
  await root.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await root.plugin(ToolRuntime)
  if ('setExecutor' in root.tools) await root.plugin(await load('@deepseek-ai/dsh-tool-executor-native'))
  else if ('setRoot' in root.tools) await root.plugin(await load('@deepseek-ai/dsh-tool-registry-native'))
  class Adapter extends LlmAdapter {
    async *stream() {
      assert.ok(requests < 3, 'no unbounded tool loop')
      const block = requests++ === 0
        ? { type: 'tool-call', id: ToolCallId('import'), name: 'tutor_import_file', arguments: JSON.stringify({ path: 'source.txt' }) }
        : { type: 'text', text: 'Imported source is available for learning.' }
      yield { type: 'block-start', index: 0, blockType: block.type }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: requests === 1 ? 'tool-calls' : 'stop' } }
    }
  }
  root.llm.registerAdapter(['fixture'], new Adapter())
  await root.plugin(AgentLoop, { maxParallelToolCalls: 1 })
  await root.plugin(plugin, {
    workspacePath: workspace,
    dbPath: join(workspace, 'learning.sqlite3'),
    trustStore: join(workspace, 'trust.json'),
    pythonPath: process.env.TUTORLOOP_TEST_PYTHON || 'python',
  })
  const sessionId = SessionId('tutor-compat')
  const agentOptions = { provider: 'fixture', model: 'fixture' }
  const meta = { cwd: workspace }
  const agent = typeof root.agentLoop.create === 'function'
    ? await root.agentLoop.create(sessionId, agentOptions, meta)
    : (await root.agents.create({ sessionId, agentOptions, meta })).agent
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Import the synthetic source.' }] }))
  await agent.whenIdle()
  const events = typeof agent.session.readEvents === 'function'
    ? await agent.session.readEvents() : agent.session.snapshotEvents()
  assert.equal(requests, 2, JSON.stringify(events.filter(e => e.type === 'turn/end')))
  const result = events.find(e => e.type === 'tool/result')
  assert.ok(result, 'tool ran through the official registry')
  assert.ok(!result.data.message.isError, JSON.stringify(result.data.message))
  assert.match(JSON.stringify(result.data.message), /added_chunks/)
  assert.equal(events.find(e => e.type === 'turn/end').data.reason.kind, 'completed')
  if (typeof sessionModule.SessionStore !== 'function') {
    await root.sessions.flush(agent.session)
    const stored = await root.sessionData.open(agent.session.id, { mode: 'read' })
    assert.deepEqual(await stored.readEvents(), events, 'persisted session must retain the complete tool result')
  }
  console.log(`DSH ${version}: official AgentLoop -> TutorLoop tool -> Python import -> completed turn passed.`)
} finally {
  await root.fiber.dispose()
  await rm(workspace, { recursive: true, force: true })
}
