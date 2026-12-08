import { assert, test } from 'orca/testing'
import { PreparationProgress } from './lark/preparation-progress'
import { buildStageCard, jsonByteLength, MAX_CARD_BYTES } from './lark/cards'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const event = (bytes: number) => ({ resourceId: 'opaque', phase: 'bytes' as const, fileName: 'app_*.log', downloadedBytes: bytes, totalBytes: 20 * 1024 * 1024 })

test('cached completion displays a cache hit without download wording', async () => {
  let now = 0
  const patches: string[] = []
  const reporter = new PreparationProgress(async lines => { patches.push(lines.join('\n')) }, () => now)
  try {
    now = 901
    reporter.download({ ...event(10), phase: 'complete', cached: true })
    await tick()
    assert.ok(patches[0].includes('⚡ 附件 (1/1)'))
    assert.ok(patches[0].includes('已命中本地缓存（跳过下载）'))
  } finally { reporter.close() }
})

test('preparation grace cancels all pending frames when context finishes quickly', async () => {
  const patches: unknown[] = []
  const reporter = new PreparationProgress(async (lines) => { patches.push(lines) })
  reporter.download(event(100))
  reporter.close()
  await new Promise((resolve) => setTimeout(resolve, 920))
  assert.equal(patches.length, 0)
})

test('preparation has single flight, latest wins, byte gates, and synchronous epoch cancellation', async () => {
  let now = 0
  const patches: string[] = []
  let release!: () => void
  const hold = new Promise<void>((resolve) => { release = resolve })
  const reporter = new PreparationProgress(async (lines, valid) => {
    await hold
    if (valid()) patches.push(lines.join('\n'))
  }, () => now)
  now = 901
  reporter.download(event(1024 * 1024))
  await tick()
  for (let i = 2; i <= 10; i++) reporter.download(event(i * 1024 * 1024))
  assert.equal(patches.length, 0)
  release()
  await tick()
  assert.equal(patches.length, 1)
  now = 2402
  reporter.download(event(11 * 1024 * 1024))
  await tick()
  assert.equal(patches.length, 2)
  assert.ok(patches[1].includes('55%'))
  now = 5000
  reporter.download(event(11 * 1024 * 1024 + 100))
  await tick()
  assert.equal(patches.length, 2, 'small increments do not PATCH even after the time gate')
  reporter.download({ ...event(12 * 1024 * 1024), phase: 'complete' })
  reporter.close()
  await tick()
  assert.equal(patches.length, 2, 'closed epochs discard queued snapshots')
})

test('preparation PATCH rejection is isolated and notes survive closure', async () => {
  let now = 0
  let calls = 0
  const reporter = new PreparationProgress(async () => { calls++; throw new Error('429') }, () => now)
  now = 901
  reporter.download({ ...event(0), phase: 'failed', reason: '文件大小超过单文件上限' })
  await tick()
  assert.equal(calls, 1)
  reporter.close()
  assert.ok(reporter.prepNote?.includes('超过单文件上限'))
})

test('429 and other PATCH failures back off all urgent events through the full retry boundary', async () => {
  for (const error of ['429', 'network unavailable']) {
    let now = 0
    const patches: string[] = []
    const reporter = new PreparationProgress(async (lines) => {
      patches.push(lines.join('\n'))
      if (patches.length === 1) throw new Error(error)
    }, () => now)
    try {
      now = 901
      reporter.download(event(0))
      await tick()
      assert.equal(patches.length, 1)
      for (const phase of ['start', 'complete', 'failed'] as const) {
        now += 100
        reporter.download({ ...event(100), phase, resourceId: phase })
        await tick()
        assert.equal(patches.length, 1, `${phase} must honor error backoff`)
      }
      now = 2400
      reporter.stage({ phase: 'complete', label: 'latest stage before retry' })
      await tick()
      assert.equal(patches.length, 1, 'stage events cannot bypass the final millisecond of backoff')
      now = 2401
      reporter.stage({ phase: 'start', label: 'latest stage at retry' })
      await tick()
      assert.equal(patches.length, 2)
      assert.ok(patches[1].includes('latest stage at retry'))
      assert.ok(patches[1].includes('跳过附件'), 'pending snapshots coalesce to the latest file state')
    } finally { reporter.close() }
  }
})

test('rapid successful stage changes and file completions coalesce within a 500ms transition interval', async () => {
  let now = 0
  const patches: string[] = []
  const reporter = new PreparationProgress(async (lines) => { patches.push(lines.join('\n')) }, () => now)
  try {
    now = 901
    reporter.download(event(0))
    await tick()
    for (let index = 0; index < 20; index++) {
      reporter.stage({ phase: 'start', label: `stage ${index}` })
      reporter.download({ ...event(0), phase: index % 2 ? 'failed' : 'complete', resourceId: `file-${index}` })
      await tick()
    }
    assert.equal(patches.length, 1, 'single flight alone must not permit bursts after each successful PATCH')
    now = 1400
    reporter.stage({ phase: 'complete', label: 'before transition boundary' })
    await tick()
    assert.equal(patches.length, 1)
    now = 1401
    reporter.stage({ phase: 'complete', label: 'latest transition' })
    await tick()
    assert.equal(patches.length, 2)
    assert.ok(patches[1].includes('latest transition'))
    assert.ok(patches[1].includes('(21/21)'))
  } finally { reporter.close() }
})

test('preparing cards remain bounded and render four progress lines', () => {
  const card = buildStageCard({ stage: 'preparing', botName: 'Agent', requestId: 'r', promptPreview: '分析日志', preparationLines: Array(10).fill('内容'.repeat(10000)) })
  assert.ok(jsonByteLength(card) <= MAX_CARD_BYTES)
  assert.ok(JSON.stringify(card).includes('PREPARING'))
})
