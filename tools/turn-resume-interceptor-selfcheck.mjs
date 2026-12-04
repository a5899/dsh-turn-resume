/**
 * Offline contract tests for the interceptor layer (dsh-turn-resume).
 * Run: ELECTRON_RUN_AS_NODE=1 "<apps asar exe>" tools/turn-resume-interceptor-selfcheck.mjs
 */
import { pathToFileURL } from 'node:url'
import { PLUGIN_ROOT } from './_plugin-root.mjs'

const PLUGIN = PLUGIN_ROOT
const detect = await import(pathToFileURL(`${PLUGIN}/detect.js`).href)
const guard = await import(pathToFileURL(`${PLUGIN}/interceptor.js`).href)

let pass = 0
let fail = 0
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) pass += 1
  else fail += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  -> got=${JSON.stringify(got)} want=${JSON.stringify(want)}`)
}

const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] })
const toolCall = () => ({ role: 'assistant', content: [{ type: 'tool-call', name: 'read', arguments: '{}' }] })
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

// ---------- 1. the CJK intent table now actually matches ----------
const cn = detect.classifyAssistantText(assistant('让我先看看这个文件。'), { includeIntentOnly: true })
check('中文 "让我先看看" 命中 intent', cn.leaked, true)
check('中文 intent reason', cn.reason, 'intent')

const mixed = detect.classifyAssistantText(assistant('我先检查一下构建配置。'), { includeIntentOnly: true })
check('中文 "我先检查" 命中 intent', mixed.leaked, true)

const en = detect.classifyAssistantText(assistant('Let me check the build output.'), { includeIntentOnly: true })
check('英文 "Let me check" 命中 intent', en.leaked, true)

const plan = detect.classifyAssistantText(assistant('接下来我会：1. 读文件 2. 改配置 3. 跑测试。'), { includeIntentOnly: true })
check('列举计划也不算空结束', plan.leaked, true)

// ---------- 2. no regression: real answers stay clean ----------
const answer = detect.classifyAssistantText(assistant('这个插件监听 turn-stopping 事件。'), { includeIntentOnly: true })
check('普通陈述不算泄露', answer.leaked, false)

const q = detect.classifyAssistantText(assistant('需要我继续吗？'), { includeIntentOnly: true })
check('提问不算泄露', q.leaked, false)

const done = detect.classifyAssistantText(assistant('已完成。'), { includeIntentOnly: true })
check('纯"已完成" 不算 intent 泄露', done.leaked, false)

const withTool = detect.classifyAssistantText(toolCall(), { includeIntentOnly: true })
check('有真实工具调用不算泄露', withTool.leaked, false)

const fence = detect.classifyAssistantText(
  assistant('写法是这样的：\n```\n<invoke name="x"></invoke>\n```\n以上只是示例。'),
  { includeIntentOnly: true },
)
check('代码块里的标记不算泄露', fence.leaked, false)

// ---------- 3. guard section content ----------
check('guard section 名字唯一', guard.GUARD_SECTION, 'turn-resume/use-the-tool-call-channel')
check('guard section 提到 DSML', guard.GUARD_SECTION_TEXT.includes('DSML'), true)
check('guard section 提到 antml', guard.GUARD_SECTION_TEXT.includes('antml'), true)
check('guard section 禁止伪造工具结果', guard.GUARD_SECTION_TEXT.includes('fabricated transcript'), true)
for (const kind of ['nudge', 'caution', 'avoid', 'profile']) {
  check(`reminder 文案存在 ${kind}`, guard.reminderText(kind).length > 20, true)
}
check('未知 kind 返回空', guard.reminderText('nope'), '')

// ---------- 4. stepVerdict / reminderKind ----------
const leaked = guard.stepVerdict(assistant('<invoke name="bash"></invoke>'), { detectIntents: true })
check('stepVerdict 识别标记', leaked?.reason, 'marker')
check('标记 -> avoid（默认）', guard.reminderKind(leaked, {}), 'avoid')
check('关闭 avoidInArgs 时标记退化为 nudge', guard.reminderKind(leaked, { avoidInArgs: false }), 'nudge')
check('stepVerdict 识别"纯说明性"碎片', guard.stepVerdict(assistant('工具写起来就是 <parameter name= 这样。'), { detectIntents: true })?.reason, 'marker')
check('真 tool-call 块不算碎片', guard.messageHasFragments({ role: 'assistant', content: [{ type: 'tool-call', name: 'read', arguments: '{}' }] }), false)

const intro = guard.stepVerdict(assistant('让我先读一下日志。'), { detectIntents: true })
check('意图 -> caution', guard.reminderKind(intro, {}), 'caution')

const introOff = guard.stepVerdict(assistant('让我先读一下日志。'), { detectIntents: false })
check('关闭 detectIntents 后不打断意图', introOff, null)

const clean = guard.stepVerdict(assistant('结论：插件是 ESM 模块。'), { detectIntents: true })
check('干净回复 -> null', clean, null)

check('非 assistant 消息 -> null', guard.stepVerdict(user('antml:invoke'), {}), null)
check('null 消息 -> null', guard.stepVerdict(null, {}), null)

// ---------- 5. stepReminder ----------
let made = 0
const makeMessage = (payload) => {
  made += 1
  return { role: 'user', content: [{ type: 'text', text: payload.text }], summary: payload.summary }
}
const r1 = guard.stepReminder(assistant('<invoke name="x"></invoke>'), null, { detectIntents: true }, makeMessage)
check('泄露后产出提醒', r1?.summary, 'Tool-call guard: avoid')
check('提醒是 user 消息', r1?.role, 'user')
check('makeMessage 被调用一次', made, 1)

const r2 = guard.stepReminder(assistant('结论：没问题。'), null, { detectIntents: true }, makeMessage)
check('干净回复不产出提醒', r2, null)

const r3 = guard.stepReminder(assistant('结论：没问题。'), null, { profileEvery: 2, callIndex: 2 }, makeMessage)
check('profileEvery 兜底提醒', r3?.summary, 'Tool-call guard: profile')

const r4 = guard.stepReminder(assistant('结论：没问题。'), null, { profileEvery: 2, callIndex: 3 }, makeMessage)
check('profileEvery 非整数倍沉默', r4, null)

const markerInText = guard.stepReminder(assistant('举例：参数写成 <parameter name= 这种标记。'), null, { avoidInArgs: true }, makeMessage)
check('正文里的参数标记碎片 -> avoid', markerInText?.summary, 'Tool-call guard: avoid')

const markerInArgs = guard.stepReminder(assistant('结论：就是那段 JSON。'), [{ role: 'tool', content: [{ type: 'text', text: '{"tool_calls": []}' }] }], { avoidInArgs: true }, makeMessage)
check('工具结果里的标记碎片 -> avoid', markerInArgs?.summary, 'Tool-call guard: avoid')

// ---------- 6. reminder channel through a fake cordis context ----------
function fakeCtx() {
  const listeners = new Map()
  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        listeners.set(event, list.filter((f) => f !== fn))
      }
    },
    async fire(event, ...args) {
      const list = listeners.get(event) ?? []
      let index = -1
      const dispatch = async () => {
        index += 1
        const fn = list[index]
        if (!fn) return { kind: 'accept' }
        return fn(...args, dispatch)
      }
      return dispatch()
    },
    count(event) {
      return (listeners.get(event) ?? []).length
    },
  }
  return ctx
}

function fakeAgent(lastText) {
  return {
    session: {
      snapshotEvents: () => [
        { type: 'user/message', data: { message: user('去做事') } },
        { type: 'assistant/message', data: { message: lastText === null ? toolCall() : assistant(lastText) } },
      ],
    },
  }
}

const logs = []
const logger = { info: (m) => logs.push(m), warn: (m) => logs.push('WARN ' + m) }
const ctxA = fakeCtx()
const agentA = fakeAgent('<invoke name="bash"></invoke>')
const installed = guard.installReminderChannel(ctxA, agentA, { injectReminder: true, detectIntents: true, maxRemindersPerSession: 40 }, { makeMessage, logger })
check('装上了 post-execute 监听', installed, true)
check('监听只注册一次', ctxA.count('tools/post-execute'), 1)

const decision = await ctxA.fire('tools/post-execute', { name: 'read' }, { isError: false })
check('决策仍是 accept', decision.kind, 'accept')
check('附带一条 additionalContexts', decision.additionalContexts?.length, 1)
check('附带的提醒是 avoid', decision.additionalContexts?.[0]?.summary, 'Tool-call guard: avoid')

const agentClean = fakeAgent('结论：已经读完，不需要改动。')
const ctxB = fakeCtx()
guard.installReminderChannel(ctxB, agentClean, { injectReminder: true, detectIntents: true }, { makeMessage, logger })
const quiet = await ctxB.fire('tools/post-execute', { name: 'read' }, { isError: false })
check('干净 agent 不注入', quiet.additionalContexts, undefined)

const ctxC = fakeCtx()
const agentC = fakeAgent('<invoke name="x"></invoke>')
guard.installReminderChannel(ctxC, agentC, { injectReminder: false }, { makeMessage, logger })
check('injectReminder=false 不注册', ctxC.count('tools/post-execute'), 0)

// error results must stay untouched (the model sees the failure verbatim)
const ctxD = fakeCtx()
guard.installReminderChannel(ctxD, agentC, { injectReminder: true, detectIntents: true }, { makeMessage, logger })
const errDec = await ctxD.fire('tools/post-execute', { name: 'read' }, { isError: true })
check('工具出错时不注入', errDec.additionalContexts, undefined)

// an explicit block from a downstream listener wins
const ctxE = fakeCtx()
const agentE = fakeAgent('<invoke name="x"></invoke>')
guard.installReminderChannel(ctxE, agentE, { injectReminder: true, detectIntents: true }, { makeMessage, logger })
const blockDec = await ctxE.fire('tools/post-execute', { name: 'read' }, { isError: false }, async () => ({ kind: 'block', feedback: [] }))
check('下游 block 优先', blockDec.kind, 'block')

// cap on reminders
const ctxF = fakeCtx()
guard.installReminderChannel(ctxF, agentE, { injectReminder: true, detectIntents: true, maxRemindersPerSession: 1 }, { makeMessage, logger })
const one = await ctxF.fire('tools/post-execute', { name: 'read' }, { isError: false })
const two = await ctxF.fire('tools/post-execute', { name: 'read' }, { isError: false })
check('第一次注入', one.additionalContexts?.length, 1)
check('达到上限后不再注入', two.additionalContexts, undefined)

console.log(`\n${fail === 0 ? 'all' : ''} ${pass} passed, ${fail} failed`.trim())
if (fail > 0) process.exit(1)
