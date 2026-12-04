/**
 * Offline simulation of the plugin against a fake agent loop.
 *
 * Scenario A: model writes prose "已经做完了…" then keeps being chatty.
 * Scenario B: model writes a leaked antml block, then finally emits a real tool call.
 * Scenario C: normal answer, no resume at all.
 *
 * The fake loop mirrors agent.ts: step() ends the turn when the assistant message
 * carries no tool-call block, and 'agent/turn-stopping' may refill the inbox.
 */
import path from 'node:path'
import { PLUGIN_ROOT } from './_plugin-root.mjs'
import { pathToFileURL } from 'node:url'

const ROOT = PLUGIN_ROOT

// index.js imports @deepseek-ai/dsh-llm (asar: /node_modules/@deepseek-ai/dsh-llm
// -> dsh-llm-0.2.2-rc.5.tgz). Outside the harness that specifier cannot resolve, so
// when run under ELECTRON_RUN_AS_NODE we map it to a tiny stub built from the asar's
// own type declarations. The real plugin instance then runs unchanged.
const ASAR = process.env.DSH_ASAR ?? 'resources/app.asar' // set DSH_ASAR when resolving node_modules
const asarOk = await import('node:fs').then((fs) => fs.existsSync(ASAR)).catch(() => false)
if (asarOk) {
  const stubFile = path.join(ROOT, '.sim-dsh-llm-stub.mjs')
  const stubUrl = pathToFileURL(stubFile).href
  const fs = await import('node:fs/promises')
  await fs.writeFile(
    stubFile,
    [
      'export function createUserMessage(input) { return { role: "user", content: input.content, source: input.source } }',
      'export const createAssistantMessage = (input) => ({ role: "assistant", ...input })',
      '',
    ].join('\n'),
  )
  const { registerHooks } = await import('node:module')
  const stubPath = new URL(stubUrl)
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/dsh-llm') return { url: stubUrl, shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })
}

const plugin = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)

let failures = 0
function check(label, ok, detail) {
  if (!ok) failures += 1
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' -> ' + detail : ''}\n`)
}

function makeAgent(turns) {
  const events = []
  const inbox = { next: [], appended: 0 }
  const hooks = {}
  const agent = {
    id: 'agent-' + Math.random().toString(16).slice(2),
    session: {
      snapshotEvents() {
        return events.slice()
      },
    },
    inbox: {
      nextStep: inbox.next,
      append(target, message) {
        if (target !== 'next-step') throw new Error('unexpected target ' + target)
        inbox.next.push(message)
        inbox.appended += 1
      },
    },
    steer(message) {
      inbox.next.push(message)
      inbox.appended += 1
    },
    _events: events,
    _inbox: inbox,
    _script: turns,
    _cid: 0,
  }
  return { agent, hooks }
}

const ctx = {
  hooks: {},
  on(event, handler) {
    this.hooks[event] = this.hooks[event] ?? []
    this.hooks[event].push(handler)
  },
  logger() {
    return { info() {}, warn() {}, debug() {} }
  },
}

// Scenario A exercises the promise-only path, so it opts into detectIntents
// (off by default: premature resumes waste a request each time).
plugin.apply(ctx, { detectIntents: true })

function runTurn(agent, maxTurns) {
  let resumes = 0
  let endTurn = -1
  return (async () => {
    while (maxTurns-- > 0) {
    const turn = resumes + 1
    // step: the scripted text is appended as one assistant message
    const text = agent._script.shift() ?? '（剧本结束）'
    agent._events.push({
      type: 'assistant/message',
      data: {
        turn,
        step: 1,
        message: { id: 'm' + agent._cid++, role: 'assistant', content: [{ type: 'text', text }] },
      },
    })
    const before = agent._inbox.next.length
    for (const hook of ctx.hooks['agent/turn-stopping'] ?? []) {
      await hook({ agent, turn, signal: new AbortController().signal })
    }
    const after = agent._inbox.next.length
    if (after > before) {
      // the loop keeps the turn alive: consume the notice as the next step's user message
      const notice = agent._inbox.next.pop()
      agent._events.push({ type: 'user/message', data: { message: notice } })
      resumes += 1
      continue
    }
    endTurn = turn
    return { resumes, endTurn }
    }
    return { resumes, endTurn }
  })()
}

// ---- Scenario A: chatty model, never leaks a marker, but claims work done.
await (async () => {
  const { agent } = makeAgent([
    '我已经完成了全部检查，接下来我去看上传模块的具体实现。',
    '让我再看一下它的第二个实现。',
    '好的，看完了，都正常。',
  ])
  const result = await runTurn(agent, 10)
  check('A 模型空转被续跑', result.resumes >= 1, `resumes=${result.resumes}`)
  check('A 续跑次数受 maxResumesPerTurn 限制', result.resumes <= 2, `resumes=${result.resumes}`)
  const notice = agent._events.find(e => e.type === 'user/message')?.data?.message
  check('A 注入消息带 turn-resume source', notice?.source?.kind === 'turn-resume')
  check('A 注入消息带 notice form', notice?.source?.form === 'notice')
  check('A 注入消息含触发依据', String(notice?.content?.[0]?.text ?? '').includes('触发依据') || String(notice?.content?.[0]?.text ?? '').includes('泄露'))
})()

// ---- Scenario B: leaked marker, then a real tool call should stop the resuming.
await (async () => {
  const { agent } = makeAgent([
    '| | DSML | | invoke name="grep"\n| | parameter name="pattern" | run | ',
    '这次真的调用工具了。',
  ])
  const result = await runTurn(agent, 10)
  check('B 标记泄露被识别', result.resumes >= 1, `resumes=${result.resumes}`)
  check('B 后一轮正常结束不再无限续', result.resumes === 1, `resumes=${result.resumes}`)
})()

// ---- Scenario C: plain final answer, no resume.
await (async () => {
  const { agent } = makeAgent(['改好了，测试也过了。'])
  const result = await runTurn(agent, 10)
  check('C 正常结束不续跑', result.resumes === 0, `resumes=${result.resumes}`)
})()

// ---- Scenario D: disabled config does nothing.
{
  const off = { hooks: {}, on(e, h) { (this.hooks[e] = this.hooks[e] ?? []).push(h) }, logger() { return { info() {} } } }
  plugin.apply(off, { enabled: false })
  check('D enabled=false 时不注册 hook', (off.hooks['agent/turn-stopping'] ?? []).length === 0)
}

process.stdout.write(failures === 0 ? '\nall simulation checks passed\n' : `\n${failures} failed\n`)
process.exit(failures === 0 ? 0 : 1)
