import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { buildExtraRouteMcpCommands, buildMcpToolCommand, formatRouteBadgeLabel } from './setup-guide'
import type { BridgeSnapshot } from './types'

let view: TestPanel | undefined
afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

function makeSnapshot(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    connection: {
      state: 'offline',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      callbackUrl: 'http://127.0.0.1:41937'
    },
    targetBot: 'MyBot',
    dispatchMode: 'orca-cli',
    orcaCliPath: '',
    appId: 'cli_demo_app',
    domain: 'https://open.feishu.cn',
    hasAppSecret: false,
    webhookConfigured: true,
    webhookUrlPreview: 'https://hooks.orca.test/…',
    routes: [
      {
        name: 'MyBot',
        webhookConfigured: true,
        webhookUrlPreview: 'https://hooks.orca.test/…',
        isDefault: true
      },
      {
        name: 'Coder',
        webhookConfigured: true,
        webhookUrlPreview: 'https://hooks.orca.test/…',
        isDefault: false
      }
    ],
    allowedChatIds: ['oc_team_1'],
    requestTimeoutSec: 600,
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    fileDownloadEnabled: true,
    fileDownloadDir: '',
    cloudFileMaxSizeMb: 500,
    allowedLocalShareDirs: '',
    fileMaxSizeMb: 20,
    fileDownloadTimeoutSec: 120,
    fileContextTimeoutSec: 180,
    fileRetentionDays: 7,
    ownerPairing: {},
    recentRequests: [],
    stats: {
      totalRequests: 0,
      inFlight: 0,
      completed: 0,
      failedOrTimeout: 0,
      notifications: 0,
      dedupedMessages: 0,
      bindingsCount: 0
    },
    registration: { state: 'idle' },
    setup: {
      pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
      mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module'
    },
    ...overrides
  }
}

test('renders bridge status, generates pairing code, saves secret safely, and updates on worker snapshot push', async () => {
  let state = makeSnapshot()
  let savedSecret = ''

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.generatePairingCode': () => {
        const pendingCode = {
          code: '654321',
          createdAt: 1_795_666_800_000,
          expiresAt: 1_795_667_400_000,
          attempts: 0,
          maxAttempts: 5
        }
        state = { ...state, ownerPairing: { pendingCode } }
        return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
      },
      'bridge.saveSecret': ({ appSecret }) => {
        savedSecret = appSecret
        state = { ...state, hasAppSecret: true }
        return { ok: true as const, hasAppSecret: true }
      },
      'bridge.revokePairing': () => {
        state = { ...state, ownerPairing: {} }
        return { ok: true as const }
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Lark Bot' }))
  assert.ok(view.find({ text: 'MyBot' }))
  assert.ok(view.find({ text: '/MyBot' }))
  assert.ok(view.find({ text: '/Coder' }))
  assert.ok(view.find({ text: 'Unpaired' }))
  assert.ok(view.find({ text: 'Missing' }))
  assert.equal(JSON.stringify(view.tree()).includes('secret_token'), false)

  // Generate 6-digit pairing code.
  await view.press({ text: '生成配对码' })
  assert.ok(view.find({ text: '654321' }))

  // Save App Secret -> input clears after saving and badge turns to Saved in Keyring.
  await view.type({ label: 'Feishu App Secret' }, 'sec_live_xyz')
  await view.press({ text: '保存 Secret' })
  assert.equal(savedSecret, 'sec_live_xyz')
  assert.equal(view.valueOf({ label: 'Feishu App Secret' }), '')
  assert.ok(view.find({ text: 'Saved in Keyring' }))

  // Worker pushes a live snapshot update (e.g. online + completed request).
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      hasAppSecret: true,
      connection: {
        state: 'connected',
        since: 1_795_666_900_000,
        lastEventAt: 1_795_666_950_000,
        transportKind: 'direct',
        callbackUrl: 'http://127.0.0.1:41937'
      },
      ownerPairing: {
        ownerOpenId: 'ou_owner_verified',
        ownerDmChatId: 'oc_dm_1',
        pairedAt: 1_795_666_850_000
      },
      recentRequests: [
        {
          requestId: 'ntf_ui_1',
          kind: 'notify',
          messageId: 'om_ui_1',
          chatId: 'oc_dm_1',
          chatType: 'p2p',
          conversationKey: 'conv_k1',
          targetBot: 'MyBot',
          status: 'posted',
          outcome: 'completed',
          promptSummary: '发布清单异步核对完成',
          createdAt: 1_795_666_990_000,
          updatedAt: 1_795_666_990_000
        },
        {
          requestId: 'req_ui_1',
          kind: 'request',
          messageId: 'om_ui_1',
          chatId: 'oc_dm_1',
          chatType: 'p2p',
          conversationKey: 'conv_k1',
          targetBot: 'MyBot',
          status: 'posted',
          outcome: 'completed',
          promptSummary: '整理发布清单',
          answerPreview: '已整理完成',
          deliveredLate: true,
          createdAt: 1_795_666_920_000,
          updatedAt: 1_795_666_950_000
        }
      ],
      stats: {
        totalRequests: 1,
        inFlight: 0,
        completed: 1,
        failedOrTimeout: 0,
        notifications: 1,
        dedupedMessages: 1,
        bindingsCount: 1
      }
    })
  )

  assert.ok(view.find({ text: 'Online' }))
  assert.ok(view.find({ text: 'Paired' }))
  assert.ok(view.find({ type: 'ListItem', text: /整理发布清单/ }))
  // Proactive lark_bridge_notify pushes and late-delivered results are visible in the request flow.
  assert.ok(view.find({ type: 'ListItem', text: /发布清单异步核对完成/ }))
  assert.ok(view.find({ text: 'Notify' }))
  assert.ok(view.find({ text: 'Sent' }))
  assert.ok(view.find({ text: 'Late' }))
  assert.ok(view.find({ text: /主动推送 1 条/ }))
  assert.equal(JSON.stringify(view.tree()).includes('oc_dm_1'), false, 'panel never renders chat_id')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('shows the 600s default request timeout and saves a validated timeout via bridge.updateSettings', async () => {
  let state = makeSnapshot()
  const patches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        if (typeof patch.requestTimeoutSec === 'number') {
          state = { ...state, requestTimeoutSec: patch.requestTimeoutSec }
        }
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: 'Request Timeout (s)' }), '600')

  // Out-of-range value is rejected in the panel and never sent to the worker.
  await view.type({ label: 'Request Timeout (s)' }, '4000', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 0)
  assert.ok(view.find({ text: /5–3600/ }))

  // Valid value is sent as an integer and reflected back from the worker snapshot.
  await view.type({ label: 'Request Timeout (s)' }, '900', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 1)
  assert.equal((patches[0] as { requestTimeoutSec?: number }).requestTimeoutSec, 900)
  assert.equal(view.valueOf({ label: 'Request Timeout (s)' }), '900')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('group trigger switch and reply-mode select save immediately via bridge.updateSettings', async () => {
  let state = makeSnapshot()
  const patches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = { ...state, ...patch } as typeof state
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: '群聊回复方式' }), 'in-place')
  assert.ok(view.find({ text: 'im:message.group_msg' }))
  assert.ok(view.find({ text: /群聊「引用消息」上下文同样依赖/ }), 'group quote scope dependency is documented in the panel')

  await view.toggle({ label: 'Owner 免 @机器人 直接 /<BotName> 触发' })
  assert.deepEqual(patches.at(-1), { allowGroupPrefixWithoutMention: true })
  assert.ok(view.find({ text: /Owner 可省略 @机器人/ }))

  await view.select({ label: '群聊回复方式' }, 'owner-dm')
  assert.deepEqual(patches.at(-1), { groupReplyMode: 'owner-dm' })
  assert.equal(view.valueOf({ label: '群聊回复方式' }), 'owner-dm')

  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      recentRequests: [
        {
          requestId: 'req_grp',
          kind: 'request',
          messageId: 'om_grp',
          chatId: 'oc_team_1',
          chatType: 'group',
          conversationKey: 'k',
          targetBot: 'MyBot',
          status: 'dispatched',
          repliedToOwnerDm: true,
          promptSummary: '群里私密任务',
          createdAt: 1_795_666_920_000,
          updatedAt: 1_795_666_950_000
        }
      ]
    })
  )
  assert.ok(view.find({ text: 'Group → DM' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

const LINK = 'https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&tp=sdk&createOnly=true'

function codeViews(target: TestPanel): string[] {
  return target.findAll({ type: 'CodeView' }).map((el) => String(el.props.code))
}

test('one-click creation: start, waiting link with countdown, open in browser, cancel, and success/failure callouts', async () => {
  let state = makeSnapshot({
    appId: '',
    hasAppSecret: false,
    webhookConfigured: false,
    connection: { state: 'unconfigured', since: 1_795_666_800_000, transportKind: 'none' }
  })
  const starts: unknown[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        const registration = {
          state: 'waiting' as const,
          verificationUrl: LINK,
          startedAt: 1_795_666_800_000,
          expiresAt: 1_795_667_400_000
        }
        state = { ...state, registration }
        return registration
      },
      'bridge.cancelAppRegistration': () => {
        const registration = {
          state: 'cancelled' as const,
          errorCode: 'cancelled',
          error: '已取消一键创建，插件配置没有任何改动。',
          finishedAt: 1_795_666_900_000
        }
        state = { ...state, registration }
        return registration
      }
    },
    results: { 'shell.openExternal': { opened: true } }
  })

  view = await mount(panel, { host })
  // Least-privilege scope list is spelled out before anything is created.
  assert.ok(view.find({ text: /im:message\.p2p_msg:readonly/ }))
  await view.press({ text: '一键创建飞书机器人' })
  assert.deepEqual(starts, [{ replaceExisting: false }])

  // Waiting: the link (copyable), a live countdown, open-in-browser and cancel.
  assert.ok(codeViews(view).includes(LINK))
  assert.ok(view.find({ type: 'RelativeTime' }))
  assert.equal(view.find({ text: '一键创建飞书机器人' }), null, 'no second start while waiting')
  await view.press({ text: '在浏览器打开' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: LINK }])

  await view.press({ text: '取消' })
  assert.ok(view.find({ text: /已取消一键创建/ }))
  assert.equal(codeViews(view).includes(LINK), false)

  // Worker pushes success: credentials saved, creator only *expected* as Owner, fix-up links shown.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      appId: 'cli_created_app',
      hasAppSecret: true,
      registration: {
        state: 'succeeded',
        appId: 'cli_created_app',
        brand: 'feishu',
        ownerPrebound: true,
        followUpUrl: 'https://open.feishu.cn/page/launcher?clientID=cli_created_app&addons=H4sI',
        consoleUrl: 'https://open.feishu.cn/app/cli_created_app',
        finishedAt: 1_795_666_950_000
      },
      ownerPairing: { expectedOwnerOpenId: 'ou_creator', expectedOwnerAppId: 'cli_created_app', expectedOwnerSetAt: 1_795_666_950_000 }
    })
  )
  assert.ok(view.find({ text: /只有账号核对一致才会自动认主/ }))
  assert.ok(view.find({ text: 'Awaiting First DM' }))
  assert.ok(view.find({ type: 'Link', text: '补配置链接' }))
  assert.ok(view.find({ type: 'Link', text: '打开开发者后台' }))
  await view.press({ text: '知道了' })
  assert.equal(view.find({ text: /只有账号核对一致才会自动认主/ }), null)

  // A failure shows the reason and a retry.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      appId: '',
      registration: {
        state: 'failed',
        errorCode: 'access_denied',
        error: '你在飞书确认页拒绝了创建应用，插件配置没有任何改动。',
        finishedAt: 1_795_667_000_000
      }
    })
  )
  assert.ok(view.find({ text: /拒绝了创建应用/ }))
  assert.ok(view.find({ text: '重新一键创建' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('one-click creation with credentials configured asks to replace explicitly; owner card warns about a non-matching first DM', async () => {
  const starts: unknown[] = []
  const state = makeSnapshot({
    appId: 'cli_existing',
    hasAppSecret: true,
    ownerPairing: {
      expectedOwnerOpenId: 'ou_creator',
      expectedOwnerAppId: 'cli_existing',
      expectedOwnerSetAt: 1_795_666_800_000,
      expectedOwnerMismatchAt: 1_795_666_850_000
    }
  })
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        return { state: 'idle' as const }
      },
      'bridge.revokePairing': () => ({ ok: true as const })
    }
  })
  view = await mount(panel, { host })
  assert.equal(view.find({ text: '一键创建飞书机器人' }), null)
  await view.press({ text: '一键新建并替换当前应用' })
  assert.deepEqual(starts, [{ replaceExisting: true }])

  assert.ok(view.find({ text: 'Awaiting First DM' }))
  assert.ok(view.find({ text: /有其他飞书账号私聊了机器人，已保持未认主/ }))
  assert.equal(view.find({ text: '核销配对' })?.disabled, false)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup wizard (webhook mode): checklist, ready-to-paste commands with the real plugin path, placeholder fallback, and webhook paste', async () => {
  let state = makeSnapshot({ dispatchMode: 'webhook', webhookConfigured: false, webhookUrlPreview: '', routes: [] })
  const patches: unknown[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = { ...state, webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…' }
        return state
      }
    }
  })
  view = await mount(panel, { host })

  for (const label of ['飞书凭证', '长连接', 'MCP 工具', 'Webhook URL', '已认主']) {
    const item = view.find({ type: 'ListItem', label })
    assert.ok(item, `${label} listed`)
    assert.match(item.text, /待完成/)
  }
  assert.ok(view.find({ text: /还差 5 项/ }))

  const commands = codeViews(view)
  assert.ok(
    commands.includes(
      `orca bot tools add "node '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs'" --name lark-bridge --bot MyBot`
    ),
    commands.join('\n---\n')
  )
  const automation = commands.find((c) => c.startsWith('orca automations create'))
  assert.ok(automation)
  assert.match(automation, /--bot MyBot/)
  assert.match(automation, /--on "webhook\.call subject-from=body\.request_id pick=body\.request_id,body\.conversation_key/)
  assert.match(automation, /lark_bridge_notify\(conversation_key/)

  // Not a URL: refused in the panel.
  await view.type({ label: '粘贴 Webhook URL' }, 'not-a-url')
  await view.press({ text: '保存 Webhook URL' })
  assert.equal(patches.length, 0)

  const hook = 'https://hooks.orca.test/webhook/secret-key-123'
  await view.type({ label: '粘贴 Webhook URL' }, hook, { replace: true })
  await view.press({ text: '保存 Webhook URL' })
  assert.deepEqual(patches, [{ webhookUrl: hook }])
  assert.equal(view.valueOf({ label: '粘贴 Webhook URL' }), '')
  assert.equal(JSON.stringify(view.tree()).includes('secret-key-123'), false, 'only the masked preview is rendered')
  assert.match(view.find({ type: 'ListItem', label: 'Webhook URL' })?.text ?? '', /完成/)

  // Plugin folder not verifiable at runtime: placeholder + explanation, never a guessed path.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      dispatchMode: 'webhook',
      targetBot: 'My Bot',
      setup: { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved', mcpLastSeenAt: 1_795_666_900_000 }
    })
  )
  assert.ok(
    codeViews(view).includes(
      `orca bot tools add "node '<PLUGIN_DIR>/scripts/mcp-bridge.mjs'" --name lark-bridge --bot 'My Bot'`
    )
  )
  assert.ok(view.find({ text: /命令里用了占位符/ }))
  assert.match(view.find({ type: 'ListItem', label: 'MCP 工具' })?.text ?? '', /完成/)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup commands quote paths with spaces and quotes so both the shell and Orca split them correctly', () => {
  assert.equal(
    buildMcpToolCommand("/tmp/it's here/scripts/mcp-bridge.mjs", 'MyBot'),
    // Inside bash double quotes the doubled backslash collapses to one, so Orca receives the
    // single-quoted path with the usual '\\'' escape and splits it back to /tmp/it's here/....
    `orca bot tools add "node '/tmp/it'\\\\''s here/scripts/mcp-bridge.mjs'" --name lark-bridge --bot MyBot`
  )
  assert.equal(
    buildMcpToolCommand('/opt/$HOME/x/scripts/mcp-bridge.mjs', '豆芽'),
    `orca bot tools add "node '/opt/\\$HOME/x/scripts/mcp-bridge.mjs'" --name lark-bridge --bot '豆芽'`
  )
})

test('file download card displays defaults, validates path/size/retention client-side, and persists via bridge.updateSettings', async () => {
  let state = makeSnapshot()
  const patches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = { ...state, ...patch } as typeof state
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: 'im:resource' }))
  assert.ok(view.find({ text: /0444 只读权限/ }))
  assert.equal(view.valueOf({ label: 'Download Directory' }), '')
  assert.equal(view.valueOf({ label: 'Max File Size (MB)' }), '20')
  assert.equal(view.valueOf({ label: 'Cloud / Share Max Size (MB)' }), '500')
  assert.equal(view.valueOf({ label: 'Allowed Local Share Dirs' }), '')
  assert.equal(view.valueOf({ label: 'Single File Timeout (s)' }), '120')
  assert.equal(view.valueOf({ label: 'Context Download Timeout (s)' }), '180')
  assert.equal(view.valueOf({ label: 'File Retention (days)' }), '7')

  // Toggle download switch off -> saves immediately.
  await view.toggle({ label: '自动下载入站文件与日志附件' })
  assert.deepEqual(patches.at(-1), { fileDownloadEnabled: false })

  // Relative path is rejected in panel before calling worker.
  await view.type({ label: 'Download Directory' }, 'relative/folder', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.equal(patches.length, 1)
  assert.ok(view.find({ text: /绝对路径/ }))

  // Out-of-range size is rejected in panel.
  await view.type({ label: 'Download Directory' }, '/data/lark-files', { replace: true })
  await view.type({ label: 'Max File Size (MB)' }, '200', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.equal(patches.length, 1)
  assert.ok(view.find({ text: /1–100/ }))

  // Valid custom directory, size, and 0-day retention save cleanly.
  await view.type({ label: 'Max File Size (MB)' }, '50', { replace: true })
  await view.type({ label: 'File Retention (days)' }, '0', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.deepEqual(patches.at(-1), {
    fileDownloadDir: '/data/lark-files',
    fileMaxSizeMb: 50,
    fileRetentionDays: 0
  })
  assert.equal(view.valueOf({ label: 'Download Directory' }), '/data/lark-files')
  assert.equal(view.valueOf({ label: 'Max File Size (MB)' }), '50')
  assert.equal(view.valueOf({ label: 'File Retention (days)' }), '0')

  // Validate and save Single File Timeout (s) and Context Download Timeout (s), including 0 and -1 unlimited modes.
  await view.type({ label: 'Single File Timeout (s)' }, '-2', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.equal(patches.length, 2)
  assert.ok(view.find({ text: /-1–3600/ }))

  await view.type({ label: 'Single File Timeout (s)' }, '0', { replace: true })
  await view.type({ label: 'Context Download Timeout (s)' }, '-1', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.deepEqual(patches.at(-1), {
    fileDownloadDir: '/data/lark-files',
    fileMaxSizeMb: 50,
    fileDownloadTimeoutSec: 0,
    fileContextTimeoutSec: -1,
    fileRetentionDays: 0
  })
  assert.equal(view.valueOf({ label: 'Single File Timeout (s)' }), '0')
  assert.equal(view.valueOf({ label: 'Context Download Timeout (s)' }), '-1')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('cloudFileMaxSizeMb and allowedLocalShareDirs render defaults, validate client-side, and persist via bridge.updateSettings', async () => {
  let state = makeSnapshot()
  const patches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = { ...state, ...patch } as typeof state
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: 'Cloud / Share Max Size (MB)' }), '500')
  assert.equal(view.valueOf({ label: 'Allowed Local Share Dirs' }), '')

  // Out-of-range or non-integer cloudFileMaxSizeMb is rejected in panel before calling worker.
  await view.type({ label: 'Cloud / Share Max Size (MB)' }, '-2', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.equal(patches.length, 0)
  assert.ok(view.find({ text: /1–10240/ }))

  await view.type({ label: 'Cloud / Share Max Size (MB)' }, '20000', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.equal(patches.length, 0)

  await view.type({ label: 'Cloud / Share Max Size (MB)' }, '1.5', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.equal(patches.length, 0)

  // Valid unlimited values (0 and -1) and bounded values (1..10240) save cleanly.
  await view.type({ label: 'Cloud / Share Max Size (MB)' }, '0', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.deepEqual(patches.at(-1), {
    fileDownloadDir: '',
    fileMaxSizeMb: 20,
    cloudFileMaxSizeMb: 0,
    fileRetentionDays: 7
  })
  assert.equal(view.valueOf({ label: 'Cloud / Share Max Size (MB)' }), '0')

  await view.type({ label: 'Cloud / Share Max Size (MB)' }, '-1', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.deepEqual(patches.at(-1), {
    fileDownloadDir: '',
    fileMaxSizeMb: 20,
    cloudFileMaxSizeMb: -1,
    fileRetentionDays: 7
  })
  assert.equal(view.valueOf({ label: 'Cloud / Share Max Size (MB)' }), '-1')

  // Relative path, "..", or system root in allowedLocalShareDirs is rejected in panel.
  await view.type({ label: 'Allowed Local Share Dirs' }, 'relative/share', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.equal(patches.length, 2)
  assert.ok(view.find({ text: /绝对目录/ }))

  await view.type({ label: 'Allowed Local Share Dirs' }, '/data/../etc', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.equal(patches.length, 2)

  await view.type({ label: 'Allowed Local Share Dirs' }, '/etc', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.equal(patches.length, 2)

  // Comma or newline separated absolute directories normalize and save cleanly alongside cloudFileMaxSizeMb.
  await view.type({ label: 'Cloud / Share Max Size (MB)' }, '2048', { replace: true })
  await view.type({ label: 'Allowed Local Share Dirs' }, '/data/share-data, /mnt/logs', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.deepEqual(patches.at(-1), {
    fileDownloadDir: '',
    fileMaxSizeMb: 20,
    cloudFileMaxSizeMb: 2048,
    allowedLocalShareDirs: '/data/share-data\n/mnt/logs',
    fileRetentionDays: 7
  })
  assert.equal(view.valueOf({ label: 'Cloud / Share Max Size (MB)' }), '2048')
  assert.equal(view.valueOf({ label: 'Allowed Local Share Dirs' }), '/data/share-data\n/mnt/logs')

  // Clearing allowedLocalShareDirs resets back to empty string (disabled).
  await view.type({ label: 'Allowed Local Share Dirs' }, '', { replace: true })
  await view.press({ text: '保存附件配置' })
  assert.deepEqual(patches.at(-1), {
    fileDownloadDir: '',
    fileMaxSizeMb: 20,
    allowedLocalShareDirs: '',
    fileRetentionDays: 7
  })
  assert.equal(view.valueOf({ label: 'Allowed Local Share Dirs' }), '')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('orca-cli mode setup wizard and route badges never block on missing webhookUrl, and dispatchMode select updates settings', async () => {
  let state = makeSnapshot({
    dispatchMode: 'orca-cli',
    appId: 'cli_ready_app',
    hasAppSecret: true,
    webhookConfigured: false,
    webhookUrlPreview: '',
    connection: {
      state: 'connected',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      callbackUrl: 'http://127.0.0.1:41937'
    },
    routes: [
      { name: 'MyBot', webhookConfigured: false, webhookUrlPreview: '', isDefault: true },
      { name: 'Coder', webhookConfigured: false, webhookUrlPreview: '', isDefault: false }
    ],
    ownerPairing: {
      ownerOpenId: 'ou_…1234',
      ownerDmChatId: 'oc_…5678',
      pairedAt: 1_795_666_810_000
    },
    setup: {
      pluginDir: '/opt/orca-lark-bot',
      mcpBridgePath: '/opt/orca-lark-bot/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module',
      mcpLastSeenAt: 1_795_666_820_000
    },
    stats: {
      totalRequests: 2,
      inFlight: 0,
      completed: 2,
      failedOrTimeout: 0,
      notifications: 0,
      dedupedMessages: 2,
      bindingsCount: 1,
      chatSessionsCount: 3
    }
  })
  const patches: unknown[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = { ...state, ...patch } as typeof state
        return state
      }
    }
  })

  view = await mount(panel, { host })

  // In orca-cli mode, all 4 checklist items are done even with webhookConfigured: false!
  assert.ok(view.find({ text: /全部完成，可以在飞书里聊了/ }))
  assert.equal(view.find({ type: 'ListItem', label: 'Webhook URL' }), null)
  assert.equal(view.find({ label: '粘贴 Webhook URL' }), null)
  assert.equal(view.find({ label: 'Orca Bot Webhook URL' }), null)
  assert.ok(view.find({ label: 'Orca CLI Path' }))
  assert.ok(view.find({ text: 'Orca CLI · 话题复用 (3)' }))

  // URL-less routes render with 'success' tone (not 'warning') in orca-cli mode.
  const coderBadge = view.find({ type: 'Badge', text: '/Coder' })
  assert.ok(coderBadge)
  assert.equal(coderBadge.props.tone, 'success')

  // Validate and save custom Orca CLI Path in orca-cli mode, then clear back to auto-detect.
  await view.type({ label: 'Orca CLI Path' }, 'orca', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 0)
  assert.ok(view.find({ text: /Orca CLI Path 需填写可执行文件的绝对路径/ }))

  await view.type({ label: 'Orca CLI Path' }, '/home/ubuntu/.local/bin/orca-ide', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 1)
  assert.equal((patches[0] as { orcaCliPath?: string }).orcaCliPath, '/home/ubuntu/.local/bin/orca-ide')
  assert.equal(view.valueOf({ label: 'Orca CLI Path' }), '/home/ubuntu/.local/bin/orca-ide')

  await view.type({ label: 'Orca CLI Path' }, '', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 2)
  assert.equal((patches[1] as { orcaCliPath?: string }).orcaCliPath, '')

  // Switching Bot 派发模式 updates settings immediately, hides Orca CLI Path, and reveals webhook configuration UI.
  assert.equal(view.valueOf({ label: 'Bot 派发模式' }), 'orca-cli')
  await view.select({ label: 'Bot 派发模式' }, 'webhook')
  assert.deepEqual(patches[2], { dispatchMode: 'webhook' })
  assert.equal(view.valueOf({ label: 'Bot 派发模式' }), 'webhook')
  assert.equal(view.find({ label: 'Orca CLI Path' }), null)
  assert.ok(view.find({ type: 'ListItem', label: 'Webhook URL' }))
  assert.ok(view.find({ label: 'Orca Bot Webhook URL' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('renders spaced Bot names, /Alias → Real Bot route badges, and deduplicated single-quoted extra MCP commands', async () => {
  assert.equal(formatRouteBadgeLabel({ name: 'Coder' }), '/Coder')
  assert.equal(formatRouteBadgeLabel({ name: '充电专家 Volt', targetBot: '充电专家 Volt' }), '/充电专家 Volt')
  assert.equal(formatRouteBadgeLabel({ name: 'Volt', targetBot: '充电专家 Volt' }), '/Volt → 充电专家 Volt')

  const extraCmds = buildExtraRouteMcpCommands('/opt/orca-lark-bot/scripts/mcp-bridge.mjs', '大元帅 Boss', [
    { name: '大元帅 Boss' },
    { name: 'Boss', targetBot: '大元帅 Boss' },
    { name: 'Volt', targetBot: '充电专家 Volt' },
    { name: '充电专家 Volt' }
  ])
  assert.deepEqual(extraCmds, [
    `orca bot tools add "node '/opt/orca-lark-bot/scripts/mcp-bridge.mjs'" --name lark-bridge --bot '充电专家 Volt'`
  ])

  const state = makeSnapshot({
    targetBot: '大元帅 Boss',
    dispatchMode: 'orca-cli',
    webhookConfigured: false,
    webhookUrlPreview: '',
    routes: [
      { name: '大元帅 Boss', webhookConfigured: false, webhookUrlPreview: '', isDefault: true },
      { name: 'Boss', targetBot: '大元帅 Boss', webhookConfigured: false, webhookUrlPreview: '', isDefault: false },
      { name: 'Volt', targetBot: '充电专家 Volt', webhookConfigured: false, webhookUrlPreview: '', isDefault: false }
    ],
    setup: {
      pluginDir: '/opt/orca-lark-bot',
      mcpBridgePath: '/opt/orca-lark-bot/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module'
    }
  })
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Badge', text: '大元帅 Boss' }))
  assert.ok(view.find({ type: 'Badge', text: '/Boss → 大元帅 Boss' }))
  assert.ok(view.find({ type: 'Badge', text: '/Volt → 充电专家 Volt' }))
  const commands = codeViews(view)
  assert.ok(
    commands.includes(
      `orca bot tools add "node '/opt/orca-lark-bot/scripts/mcp-bridge.mjs'" --name lark-bridge --bot '大元帅 Boss'`
    )
  )
  assert.ok(
    commands.includes(
      `orca bot tools add "node '/opt/orca-lark-bot/scripts/mcp-bridge.mjs'" --name lark-bridge --bot '充电专家 Volt'`
    )
  )

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
