import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createBridge } from '../../src/bridge-client.js'
import { createTools } from '../../src/index.js'
import { createActionRoute, createWorkspaceTrust } from '../../src/server.js'

test('student HTTP drafts stay private and reject stale windows', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'tutor-draft-http-'))
  const config = { pythonPath: process.env.TUTORLOOP_TEST_PYTHON || 'python', workspacePath: workspace, trustStore: join(workspace, 'trust.json') }
  const bridge = createBridge(config)
  const server = createServer(createActionRoute(bridge, createWorkspaceTrust(config)).handler)
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const post = async (action, payload = {}) => {
    const r = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ action, payload, cwd: workspace }) })
    return { status: r.status, ...await r.json() }
  }
  try {
    const overview = await post('overview')
    assert.ok(overview.data.today)
    const ex = (await post('start_practice', { seed_id: overview.data.seed_choices[0].id })).data
    assert.equal((await post('draft_get', { exercise_id: ex.id })).data.revision, 0)
    const payload = { exercise_id: ex.id, answer: 'PRIVATE DRAFT', revision: 0, expected_version: ex.version }
    assert.equal((await post('draft_save', payload)).data.revision, 1)
    assert.equal((await post('draft_save', payload)).status, 400)
    assert.equal((await post('overview')).data.today.unfinished[0].has_draft, true)
    assert.equal((await post('gui_overview')).status, 403)
    assert.equal((await post('get_context', { exercise_id: ex.id })).status, 403)
    const agentOverview = await bridge('overview', {}, undefined, { cwd: workspace })
    assert.ok(!JSON.stringify(agentOverview).includes('PRIVATE DRAFT'))
    assert.equal(agentOverview.today, undefined)
    assert.ok(!createTools(bridge).some(t => /draft|gui_overview/.test(t.name)))
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
    rmSync(workspace, { recursive: true, force: true })
  }
})
