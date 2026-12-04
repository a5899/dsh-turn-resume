/**
 * dsh-turn-resume - keep the agent going when a turn stalls after a leaked tool call.
 *
 * Harness facts this plugin relies on (verified against DSH 0.2.2-rc.5 sources):
 * - The agent loop ends a turn with {kind:'completed'} as soon as the assistant
 *   message carries zero tool-call blocks, whatever the text says.
 * - 'agent/turn-stopping' fires (serial, awaited) before the loop breaks on an
 *   empty next-step inbox, so appending a message to that inbox from the hook
 *   resumes the very same turn instead of starting a new one.
 * - 'system-prompt/assemble' accepts extra sections, so a standing rule ("use the
 *   real tool-calling channel") can be appended to every prompt.
 * - 'tools/post-execute' may return `additionalContexts`, which the agent splices
 *   into the inbox as user-role messages before the next request.
 *
 * Three layers, all optional:
 *   layer 1  guard section in the system prompt (every request sees the rule);
 *   layer 2  reminder riding on the tool result right before the next step;
 *   layer 3  same-turn resume. Prose intent ("让我先看看…") is answered by a
 *            silent in-turn nudge; a leaked tool call gets a full notice.
 *
 * Budgets keep a chatty model from looping forever: repeats inside one turn,
 * total resumes per session, and how many times a finisher may be nudged after
 * the turn has already ended.
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { classifyAssistantText } from './detect.js'
import {
  GUARD_SECTION,
  GUARD_SECTION_TEXT,
  installReminderChannel,
  reminderText,
  stepReminder,
} from './interceptor.js'

export const name = 'dsh-turn-resume'

export const inject = []

const DEFAULTS = {
  enabled: true,
  detectIntents: false,
  maxResumesPerTurn: 2,
  maxResumesPerSession: 20,
  graceResumes: 2,
  noticeLimit: 1500,
  guardSystemPrompt: true,
  injectReminder: true,
  avoidInArgs: true,
  profileEvery: 0,
  maxRemindersPerSession: 40,
}

const SOURCE = Object.freeze({ kind: 'turn-resume', form: 'notice' })

const SUMMARY = 'Turn resumed: leaked tool call'

const INTENT_SUMMARY = 'Nudge: promised an action without calling a tool'

const NOTICE_HEAD = [
  '[turn-resume] 你上一条消息没有发出任何工具调用，但正文在描述工具调用，或在声称已经做完了一些事。',
  '[turn-resume] 这通常意味着工具调用被写成了正文而不是真正的工具调用块，于是本轮在没有任何工具结果的情况下结束了。',
  '',
  '现在继续本轮：',
  '- 还没真正执行那些操作的，立刻用真实工具调用发起，不要用正文、XML、JSON 或代码块模拟。',
  '- 已经执行过的，给出工具结果和结论，不要只写"已完成"。',
  '- 确实已经全部结束，或需要用户决策的，明确说明并停下来。',
].join('\n')

const INTERRUPTED_HEAD = [
  '[turn-resume] 上一个 turn 是被中断的（崩溃/取消），不是正常结束。',
  '请先检查那些工具调用的真实结果（它们可能已执行、也可能没执行），再从中断处继续。',
  '不要把未完成的工作当成已完成；有副作用的操作先确认外部状态再重试。',
].join('\n')

const BUDGET = Symbol('dsh-turn-resume.budget')

/** Agents that already carry the reminder channel (weak so dispose can collect). */
const REMINDERS = new WeakSet()

/** Agents already told about an interrupted previous turn (per process). */
const ANNOUNCED = new WeakSet()

async function lastAssistantMessage(session) {
  if (typeof session?.snapshotEvents !== 'function') return null
  const events = await session.snapshotEvents()
  for (let i = (events?.length ?? 0) - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'assistant/message') return event.data?.message ?? null
    if (event?.type === 'user/message') return null
  }
  return null
}

function statsOf(agent) {
  let stats = agent[BUDGET]
  if (stats) return stats
  stats = { turn: -1, turns: 0, sessions: 0, consecutive: 0, pendingFromTurn: -1 }
  try {
    Object.defineProperty(agent, BUDGET, { value: stats, enumerable: false, configurable: true })
    return stats
  } catch {
    return null
  }
}

const clip = (text, limit) =>
  text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`

/**
 * A user-role notice for the agent inbox.
 *
 * `content` is rebuilt from the text instead of trusting the factory output:
 * the layer-2 reminder path hands over a factory-shaped payload, and every
 * notice this plugin injects must carry real content text.
 */
function createNoticeMessage(payload, summary) {
  const text = typeof payload === 'string' ? payload : String(payload?.text ?? '')
  const made = createUserMessage({
    content: [{ type: 'text', text }],
    source: { ...SOURCE, summary: payload?.summary ?? summary ?? SUMMARY },
  })
  return { ...made, content: made?.content?.length ? made.content : [{ type: 'text', text }] }
}

function buildNotice(verdict, limit) {
  const excerpt = clip(verdict.text, 400)
  return clip(`${NOTICE_HEAD}\n\n触发依据：${verdict.reason}\n证据片段：\n${excerpt}`, limit)
}

/**
 * The reason a session's tail was cut short, or null for a clean ending.
 *
 * A dangling turn/start or step/start without its closer is exactly what
 * dsh-session's repair closes as {kind:'interrupted'}; a stored turn/end keeps
 * its reason. `snapshotEvents()` may return a promise, so this is async.
 */
async function interruptedTail(session) {
  if (typeof session?.snapshotEvents === 'function') {
    const events = await session.snapshotEvents()
    for (let i = (events?.length ?? 0) - 1; i >= 0; i -= 1) {
      const event = events[i]
      if (event?.type === 'turn/end') {
        const reason = event.data?.reason?.kind
        return reason === 'interrupted' || reason === 'forked' ? reason : null
      }
      if (event?.type === 'step/end') continue
      if (event?.type === 'turn/start') return 'interrupted'
    }
  }
  return sessionWasInterrupted(session)
}

/** Message the harness stores in the synthetic turn/end of a cancelled turn. */
const INTERRUPTED_BY_USER = 'interrupted by user'

/** True when the tail is a turn/end whose stored error is the user's cancel. */
function sessionWasInterrupted(session) {
  if (typeof session?.snapshotEvents !== 'function') return null
  try {
    const events = session.snapshotEvents()
    if (typeof events?.then === 'function') return null
    const last = events?.at(-1)
    if (last?.type === 'turn/end' && last.data?.error?.message === INTERRUPTED_BY_USER) return 'interrupted'
  } catch {
    return null
  }
  return null
}

function noticeMessage(payload) {
  // Factory for interceptor.js: it hands over a full user message whose body is
  // the reminder text; only the text is kept, the summary comes from its source.
  const text = String(payload?.content?.[0]?.text ?? payload?.text ?? '')
  const summary = payload?.source?.summary ?? payload?.summary ?? SUMMARY
  return createNoticeMessage({ text, summary })
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...rawConfig }
  const loggerOf = (tag) => ctx.logger?.(`dsh-turn-resume:${tag}`) ?? {}
  const warn = (tag, text) => loggerOf(tag).warn?.(text)
  const createNotice = (payload) => noticeMessage(payload)
  if (config.enabled === false) {
    ctx.logger?.('dsh-turn-resume').info?.('disabled by config')
    return
  }

  // ---- layer 2 registration (hoisted: the resume hook retries it) ----------
  // The reminder listener must live on the agent's own context object, because
  // `tools/post-execute` is dispatched against that scope. An agent that is not
  // a context yet is retried from 'agent/turn-stopping'.
  const ensureReminder = (agent, tag) => {
    if (!agent || REMINDERS.has(agent)) return
    try {
      const installed = installReminderChannel(agent, agent, config, {
        makeMessage: createNotice,
        logger: loggerOf('interceptor'),
      })
      if (installed) REMINDERS.add(agent)
    } catch (error) {
      warn(tag, 'reminder channel unavailable: ' + (error?.message ?? error))
    }
  }

  // ---- layer 3: same-turn resume after a leaked tool call ----
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    try {
      ensureReminder(agent, 'interceptor')
      const stats = statsOf(agent)
      if (!stats) return

      const message = await lastAssistantMessage(agent.session)
      if (!message) return

      const verdict = classifyAssistantText(message, {
        includeIntentOnly: config.detectIntents === true,
      })
      if (!verdict.leaked) {
        stats.sessions = 0
        stats.consecutive = 0
        if (stats.pendingFromTurn === turn) stats.pendingFromTurn = -1
        return
      }

      if (stats.turn !== turn) {
        stats.turn = turn
        stats.turns = 0
      }
      const afterTurnEnd = stats.pendingFromTurn !== turn
      const burst = stats.turns >= config.maxResumesPerTurn
      const slow = stats.sessions >= config.maxResumesPerSession
      const lingering = afterTurnEnd && stats.consecutive >= config.graceResumes
      if (burst || slow || lingering) {
        ctx.logger?.('dsh-turn-resume').warn?.(
          `turn ${turn}: leaked tool call (${verdict.reason}) not resumed (burst=${burst} slow=${slow} lingering=${lingering})`,
        )
        return
      }

      // A reply that only promised to act is answered with the quiet in-turn
      // nudge; a reply that carried tool-call text gets the full notice.
      const notice =
        verdict.reason === 'intent'
          ? createNotice({
              text: reminderText('caution'),
              summary: INTENT_SUMMARY,
            })
          : createUserMessage({
              content: [{ type: 'text', text: buildNotice(verdict, config.noticeLimit) }],
              source: { ...SOURCE, summary: SUMMARY },
            })

      let appended = false
      try {
        agent.inbox.append('next-step', notice)
        appended = true
      } catch (error) {
        ctx.logger?.('dsh-turn-resume').warn?.(
          'inbox append failed, falling back to steer: ' + (error?.message ?? error),
        )
      }
      if (!appended) {
        if (typeof agent.steer === 'function') agent.steer(notice)
        else return
      }

      stats.turns += 1
      stats.sessions += 1
      stats.consecutive += 1
      stats.pendingFromTurn = turn
      ctx.logger?.('dsh-turn-resume').info?.(
        `resumed turn ${turn} after leaked tool call (${verdict.reason}); ${stats.turns}/${config.maxResumesPerTurn} this turn`,
      )
    } catch (error) {
      ctx.logger?.('dsh-turn-resume').warn?.('turn-stopping hook failed: ' + (error?.message ?? error))
    }
  })

  // ---- layer 1: standing rule in every system prompt ----
  if (config.guardSystemPrompt !== false) {
    try {
      ctx.systemPrompt.section({
        name: GUARD_SECTION,
        order: 198,
        interpolate: false,
        text: GUARD_SECTION_TEXT,
      })
    } catch (error) {
      warn('guard', 'guard section unavailable: ' + (error?.message ?? error))
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    ensureReminder(agent, 'interceptor')
  })

  // ---- cold-start announcement: when a turn was interrupted (crash, cancel,
  // fork) the next session load appends synthetic closers for the dangling tool
  // calls and the model wakes up next turn without anything telling it how to
  // continue. We announce the resumed turn with a notice so it picks the work up.
  // ---- cold-start announcement: when a turn was interrupted (crash, cancel,
  // fork) the next session load appends synthetic closers for the dangling tool
  // calls and the model wakes up next turn without anything telling it how to
  // continue. We announce the resumed turn with a notice so it picks the work up.
  //
  // The marker lives on the agent object, not in a module-level slab: two
  // `agent/created` listeners fire for every agent and they must stay
  // order-independent with the reminder channel above.
  ctx.on('agent/created', async ({ agent, source }) => {
    try {
      // `resume` is the session source for a continued conversation; pairing it
      // with an unfinished tail means the previous run died mid-turn.
      if (source !== 'resume' && source !== 'fork') return
      if (ANNOUNCED.has(agent)) return
      const reason = await interruptedTail(agent.session)
      if (reason === null) return
      ANNOUNCED.add(agent)

      const notice = createUserMessage({
        content: [{ type: 'text', text: clip(INTERRUPTED_HEAD, config.noticeLimit) }],
        source: { ...SOURCE, summary: 'Turn resumed after interruption' },
      })
      agent.inbox.append('next-turn', notice)
      ctx.logger?.('dsh-turn-resume').info?.(`announced ${reason} turn on resume`)
    } catch (error) {
      ctx.logger?.('dsh-turn-resume').warn?.('resume announcement failed: ' + (error?.message ?? error))
    }
  })
}

/**
 * Host resolutions differ between DSH releases: the schema package is either
 * `@deepseek-ai/schemastery` or the bare name. A static import would hard-fail
 * on the other shape, so both are tried at load time.
 */
const importFirst = async (ids) => {
  for (const id of ids) {
    try {
      return await import(id)
    } catch {
      /* try the next name */
    }
  }
  return null
}

const schemaMod = await importFirst(['@deepseek-ai/schemastery', 'schemastery'])
const z = schemaMod?.default ?? schemaMod ?? null

/**
 * Export `undefined` rather than a plain object when the schema package is
 * missing: cordis' resolveConfig short-circuits on a falsy Config, while a
 * plain object reaches `Config['~standard'].validate(...)` and throws into a
 * swallowed logger, so the plugin silently never applies.
 */
export const Config = z
  ? z.object({
      enabled: z.boolean().default(true).description('Master switch for the plugin.'),
      detectIntents: z
        .boolean()
        .default(false)
        .description('Resume turns whose reply only promised an action ("让我先看看…") without any tool call.'),
      maxResumesPerTurn: z
        .number()
        .default(2)
        .min(0)
        .max(10)
        .step(1)
        .description('Resumes allowed inside a single turn.'),
      maxResumesPerSession: z
        .number()
        .default(20)
        .min(0)
        .max(200)
        .step(1)
        .description('Total resumes allowed per session.'),
      graceResumes: z
        .number()
        .default(2)
        .min(0)
        .max(10)
        .step(1)
        .description('Extra nudges after the turn already ended.'),
      noticeLimit: z
        .number()
        .default(1500)
        .min(200)
        .max(8000)
        .step(100)
        .description('Max characters in an injected notice.'),
      guardSystemPrompt: z
        .boolean()
        .default(true)
        .description('Layer 1: append the "use the real tool-calling channel" rule to every system prompt.'),
      injectReminder: z
        .boolean()
        .default(true)
        .description('Layer 2: match a reminder to the tool result right before the next step.'),
      avoidInArgs: z
        .boolean()
        .default(true)
        .description('Treat tool-call markers inside tool results / arguments as a warning sign.'),
      profileEvery: z
        .number()
        .default(0)
        .min(0)
        .max(50)
        .step(1)
        .description('Also warn every N tool calls for models that leak a lot (0 = off).'),
      maxRemindersPerSession: z
        .number()
        .default(40)
        .min(0)
        .max(500)
        .step(1)
        .description('Cap on layer-2 reminders per agent session.'),
    })
  : undefined
