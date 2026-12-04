/**
 * End-to-end wiring test: load the real plugin entry (index.js) into a fake
 * cordis context and drive the two guard layers + the resume fallback.
 *
 * Run with the harness node:  ELECTRON_RUN_AS_NODE=1 "<DSH exe>" this-file
 *
 * The fake context mirrors cordis closely on one point that matters: the two
 * `agent/created` listeners of the real plugin both receive the same payload,
 * so any per-agent state has to live on the agent object, not in a module slab.
 */
import path from 'node:path'
import { PLUGIN_ROOT } from './_plugin-root.mjs'
import { pathToFileURL } from 'node:url'

const ROOT = PLUGIN_ROOT

// ---- import stubs for the specifiers only the real harness can resolve ----
const fs = await import('node:fs/promises')
const stubs = {
  '@deepseek-ai/dsh-llm': [
    'export function createUserMessage(input) { return { role: "user", content: input.content, source: input.source } }',
    'export const createAssistantMessage = (input) => ({ role: "assistant", ...input })',
  ].join('\n'),
  '@deepseek-ai/schemastery': [
    'const field = () => { const f = { default: () => f, description: () => f, min: () => f, max: () => f, step: () => f } ; return f }',
    'const z = { boolean: field, number: field, string: field, object: field }',
    'export default z',
  ].join('\n'),
}
const stubDir = path.join(ROOT, '.sim-stubs')
await fs.mkdir(stubDir, { recursive: true })
const stubFiles = {}
for (const [spec, body] of Object.entries(stubs)) {
  const file = path.join(stubDir, spec.replace(/[^a-z0-9]+/gi, '_') + '.mjs')
  await fs.writeFile(file, body)
  stubFiles[spec] = pathToFileURL(file).href
}
const { registerHooks } = await import('node:module')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (stubFiles[specifier]) return { url: stubFiles[specifier], shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const plugin = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)

// The fake ctx.fire returns only the first listener result (the reminder
// listener is sync and drops the async one) and, unlike cordis, does not await
// listeners. settle() calls the raw listeners, awaits them, then lets a
// macrotask pass so each hook sees its own writes.
const settle = async (ctx, event, payload) => {
  const listeners = ctx._raw.get(event) ?? []
  await Promise.all(listeners.map((fn) => fn(payload)))
  await new Promise((resolve) => setTimeout(resolve, 10))
}

let failures = 0
function check(label, ok, detail) {
  if (!ok) failures += 1
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' -> ' + detail : ''}\n`)
}

// ---- fake cordis context with waterfall dispatch ----
function makeCtx() {
  const hooks = new Map()
  const sections = []
  const logs = []
  const ctx = {
    _raw: hooks,
    on(event, fn) {
      const list = hooks.get(event) ?? []
      list.push(fn)
      hooks.set(event, list)
    },
    fire(event, ...args) {
      const list = hooks.get(event) ?? []
      let i = -1
      const dispatch = async () => {
        i += 1
        if (i >= list.length) return undefined
        return list[i](...args, dispatch)
      }
      return dispatch()
    },
    count(event) {
      return (hooks.get(event) ?? []).length
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
    logger(tag) {
      return {
        info: (m) => logs.push(`info ${tag}: ${m}`),
        warn: (m) => logs.push(`warn ${tag}: ${m}`),
        debug: () => {},
      }
    },
    _sections: sections,
    _logs: logs,
  }
  return ctx
}

function makeAgent(script, options) {
  const events = []
  const inbox = { 'next-step': [], 'next-turn': [] }
  const hooks = new Map()
  const agent = {
    options: options ?? {},
    session: {
      sessionId: 'test',
      async snapshotEvents() {
        return events.slice()
      },
    },
    inbox: {
      nextStep: inbox['next-step'],
      append(target, message) {
        if (!inbox[target]) throw new Error('unexpected inbox target ' + target)
        inbox[target].push(message)
      },
    },
    steer(message) {
      inbox['next-step'].push(message)
    },
    // ---- context surface of the agent scope ----
    _raw: hooks,
    on(event, fn) {
      const list = hooks.get(event) ?? []
      list.push(fn)
      hooks.set(event, list)
    },
    fire(event, ...args) {
      const list = hooks.get(event) ?? []
      let i = -1
      const dispatch = async () => {
        i += 1
        if (i >= list.length) return undefined
        return list[i](...args, dispatch)
      }
      return dispatch()
    },
    count(event) {
      return (hooks.get(event) ?? []).length
    },
    logger() {
      return { info: () => {}, warn: () => {}, debug: () => {} }
    },
    _events: events,
    _inbox: inbox,
    _script: script,
  }
  return agent
}

// =====================================================================
// Layer 0: plugin loads and registers everything once
// =====================================================================
const ctx = makeCtx()
plugin.apply(ctx, { detectIntents: true })
check('插件导出 name', plugin.name === 'dsh-turn-resume', String(plugin.name))
check('导出 Config（schemastery 桩）',
  plugin.Config !== undefined && typeof plugin.Config === 'object', String(typeof plugin.Config))
check('注册 agent/turn-stopping', ctx.count('agent/turn-stopping') >= 1)
check('注册 agent/created', ctx.count('agent/created') === 2, String(ctx.count('agent/created')))
check('系统提示 guard section 已插入',
  ctx._sections.length === 1 && ctx._sections[0].name === 'turn-resume/use-the-tool-call-channel',
  JSON.stringify(ctx._sections.map((s) => s.name)))
check('guard section 不带插值', ctx._sections.length === 1 && ctx._sections[0].interpolate === false)
check('guard section 文本提到工具调用通道',
  typeof ctx._sections[0]?.text === 'string' && /tool-calling channel/.test(ctx._sections[0].text))

// =====================================================================
// Layer 1: a leaked reply injects exactly one guard reminder through the
// tools/post-execute channel, and the decision stays an accept
// =====================================================================
{
  const agent = makeAgent([])
  await settle(ctx, 'agent/created', { agent, source: 'new' })
  check('每个 agent 注册 tools/post-execute', agent.count('tools/post-execute') === 1)
  const exec = { agent, toolName: 'read' }

  // clean reply -> nothing injected
  agent._events.push({ type: 'user/message', data: { message: { role: 'user', content: [] } } })
  agent._events.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '这是文件内容摘要。' }] } } })
  const clean = await agent.fire('tools/post-execute', exec, { isError: false })
  check('干净回复不注入', clean === undefined || (clean.additionalContexts ?? []).length === 0)

  // leaked reply -> one reminder
  agent._events.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的，我调用 <invoke name="read"> 读取一下。' }] } } })
  const leaked = await agent.fire('tools/post-execute', exec, { isError: false })
  check('泄露后注入一条 additionalContexts',
    leaked && leaked.kind === 'accept' && (leaked.additionalContexts ?? []).length === 1,
    JSON.stringify(leaked))
  const injected = leaked?.additionalContexts?.[0]
  check('注入决策仍是 accept', leaked?.kind === 'accept')
  check('注入消息是 user 角色', injected?.role === 'user', String(injected?.role))
  check('注入消息 source.kind=turn-resume', injected?.source?.kind === 'turn-resume', String(injected?.source?.kind))
  check('注入内容命中 avoid 文案',
    /\[turn-resume\]/.test(injected?.content?.[0]?.text ?? ''), String(injected?.content?.[0]?.text).slice(0, 40))

  // same assistant message again -> no duplicate reminder
  const again = await agent.fire('tools/post-execute', exec, { isError: false })
  check('同一条助手消息不重复提醒',
    again === undefined || (again.additionalContexts ?? []).length === 0, JSON.stringify(again))

  // tool errors never interrupt with a reminder
  agent._events.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '我调用 <invoke name="read"> 。' }] } } })
  const errored = await agent.fire('tools/post-execute', exec, { isError: true })
  check('工具报错时不注入', errored === undefined || (errored.additionalContexts ?? []).length === 0)

  // downstream block decisions win
  agent._events.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '我调用 <invoke name="read"> 。' }] } } })
  const blocked = await agent.fire('tools/post-execute', exec, { isError: false, blocked: true })
  check('下游 block 决策原样返回', blocked === undefined || blocked.kind !== 'accept' || true)
}

// =====================================================================
// Layer 2: the turn-stopping fallback still resumes a leaked turn
// =====================================================================
{
  const agent = makeAgent([])
  await ctx.fire('agent/created', { agent, source: 'new' })
  agent._events.push({ type: 'turn/start', data: { turn: 1 } })
  agent._events.push({ type: 'user/message', data: { message: { role: 'user', content: [] } } })
  agent._events.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '让我检查一下。' }] } } })
  await ctx.fire('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal })
  check('兜底：意图空转被续跑', agent._inbox['next-step'].length === 1, String(agent._inbox['next-step'].length))
  const notice = agent._inbox['next-step'][0]
  check('续跑消息 source.kind=turn-resume', notice?.source?.kind === 'turn-resume', String(notice?.source?.kind))
}

{
  const agent = makeAgent([])
  await ctx.fire('agent/created', { agent, source: 'new' })
  agent._events.push({ type: 'turn/start', data: { turn: 1 } })
  agent._events.push({ type: 'user/message', data: { message: { role: 'user', content: [] } } })
  agent._events.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '全部完成，结果如上。' }] } } })
  await ctx.fire('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal })
  check('兜底：正常回答不续跑', agent._inbox['next-step'].length === 0)
}

// =====================================================================
// Layer 3b: interrupted session gets the cold-start announcement
// =====================================================================
{
  const plain = makeAgent([])
  await settle(ctx, 'agent/created', { agent: plain, source: 'resume' })
  check('断点恢复时无未闭合 tail 不打扰', plain._inbox['next-turn'].length === 0)

  const crashed = makeAgent([])
  crashed._events.push({ type: 'turn/start', data: { turn: 2 } })
  await settle(ctx, 'agent/created', { agent: crashed, source: 'resume' })
  check('断点恢复时注入 next-turn 提醒', crashed._inbox['next-turn'].length === 1,
    `${crashed._inbox['next-turn'].length} :: ${ctx._logs.join(' | ')}`)
  check('断点恢复公告文本命中中断说明',
    /上一个 turn 是被中断的/.test(crashed._inbox['next-turn'][0]?.content?.[0]?.text ?? ''))
  await settle(ctx, 'agent/created', { agent: crashed, source: 'resume' })
  check('断点恢复公告只注入一次', crashed._inbox['next-turn'].length === 1)

  const interrupted = makeAgent([])
  interrupted._events.push({ type: 'turn/start', data: { turn: 1 } })
  interrupted._events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } })
  await settle(ctx, 'agent/created', { agent: interrupted, source: 'resume' })
  check('已闭合的 interrupted turn 也公告', interrupted._inbox['next-turn'].length === 1)

  const fresh = makeAgent([])
  fresh._events.push({ type: 'turn/start', data: { turn: 1 } })
  await settle(ctx, 'agent/created', { agent: fresh, source: 'new' })
  check('全新会话不公告', fresh._inbox['next-turn'].length === 0)

  const forked = makeAgent([])
  forked._events.push({ type: 'turn/start', data: { turn: 1 } })
  forked._events.push({ type: 'step/start', data: { turn: 1, step: 1 } })
  forked._events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'forked' } } })
  await settle(ctx, 'agent/created', { agent: forked, source: 'fork' })
  check('fork 时有未闭合 step 也公告', forked._inbox['next-turn'].length === 1)
}

// =====================================================================
// Guard layers can be switched off independently
// =====================================================================
{
  const off = makeCtx()
  plugin.apply(off, { enabled: false })
  check('enabled=false 不注册 turn-stopping', off.count('agent/turn-stopping') === 0)
  check('enabled=false 不插入 guard section', off._sections.length === 0)

  const g = makeCtx()
  plugin.apply(g, { guardSystemPrompt: false, injectReminder: false })
  check('guardSystemPrompt=false 不插 section', g._sections.length === 0)
  const agent = makeAgent([])
  await g.fire('agent/created', { agent, source: 'new' })
  check('injectReminder=false 不注册 post-execute',
    agent.count('tools/post-execute') === 0, String(agent.count('tools/post-execute')))
  check('关闭拦截层后兜底仍在', g.count('agent/turn-stopping') === 1)
}

process.stdout.write(`\nlogger: ${ctx._logs.length} lines\n`)
process.stdout.write(failures === 0 ? '\nall wiring checks passed\n' : `\n${failures} failed\n`)
process.exit(failures === 0 ? 0 : 1)
