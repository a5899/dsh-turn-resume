/**
 * interceptor.js - pre-generation guard against leaked tool calls.
 *
 * The standing rule (guard section) is registered once by index.js. This module
 * owns the per-step channel: a reminder that rides on the tool result the model
 * is about to see, injected right before it writes its next message.
 *   - nudge   : the previous message leaked -> the author is the worst offender;
 *   - caution : the previous message only promised to go on (detectIntents);
 *   - avoid   : tool-call markers showed up inside a text reply or a tool result;
 *   - profile : fallback reminder for models that leak a lot.
 *
 * Every registration is guarded so a harness without the channel simply skips
 * the layer instead of failing the plugin. Pure module (no plugin imports) so the
 * offline tests can drive it directly.
 */

import { classifyAssistantText, findMarker, textOf } from './detect.js'

export const GUARD_SECTION = 'turn-resume/use-the-tool-call-channel'

export const GUARD_SECTION_TEXT = [
  '## Tool-call channel',
  '',
  'Every tool invocation must go through the real tool-calling channel. Never write a tool call as message text:',
  'no XML or antml-style invoke/parameter tags, no DSML lines, no JSON with name/arguments or tool_calls, and no',
  'fabricated transcript of tool results. Text that looks like a tool call is not executed - the turn simply ends and',
  'the work is lost. Do not say a step is done unless a tool result in this conversation shows it.',
].join('\n')

const REMINDERS = {
  nudge: [
    '[turn-resume] 拦截提醒：你上一条消息把工具调用写成了正文（没有发出真正的工具调用块），那次调用没有被执行。',
    '现在请用真实工具调用通道重新发起；不要再用正文、XML、JSON 或代码块模拟工具调用，也不要复述同样的内容。',
  ].join('\n'),
  caution: [
    '[turn-resume] 提醒：你上一条消息只是在说"接下来……"，没有发出真正的工具调用。',
    '如果还要动手，现在就通过真实工具调用通道发起；如果已经说完了，就直接给出结论并停下。',
  ].join('\n'),
  avoid: [
    '[turn-resume] 提醒：上一次的工具调用标记出现在正文或工具参数里，那只是文本，没有被执行。',
    '要执行的操作请通过真正的工具调用发出去。',
  ].join('\n'),
  profile: [
    '[turn-resume] 提醒：本模型容易把工具调用写成正文。每次动手都只用真实工具调用通道；说"已完成"之前先看工具结果。',
  ].join('\n'),
}

export function reminderText(kind) {
  return typeof kind === 'string' && Object.hasOwn(REMINDERS, kind) ? REMINDERS[kind] : ''
}

/**
 * A text block that renders a tool call. The shared marker list already knows
 * every spelling (full-width pipes, half-rendered tags, escaped brackets), so
 * this layer must not keep a second, narrower list of its own.
 * @returns the matched marker label, or null.
 */
function hasMarkerFragment(text) {
  return findMarker(text)
}

/**
 * Classify the previous assistant reply for the interceptor.
 * @param message - the assistant message produced last, or null.
 * @param options.detectIntents - treat promise-only replies as leaks too.
 * @returns a leak verdict or null when the reply is clean.
 */
export function stepVerdict(message, options) {
  if (!message || message.role !== 'assistant') return null
  const manage = options ?? {}
  const verdict = classifyAssistantText(message, {
    includeIntentOnly: manage.detectIntents !== false,
    includeClaimOnly: false,
  })
  if (verdict.leaked) return verdict
  if (verdict.reason !== 'clean' && verdict.reason !== 'question') return null
  // The clean-looking reply still carries marker fragments somewhere: no marker
  // list matched the greeting-free text, but the raw message does. That is the
  // "model wrote XML instead of calling" pattern, so warn before the next step.
  if (messageHasFragments(message)) {
    const fragment = firstFragment(message)
    return { ...verdict, leaked: true, reason: 'marker-in-text', markers: [fragment] }
  }
  return null
}

/**
 * @returns true when a TEXT block of the message carries a tool-call marker
 * fragment. Real tool-call blocks are the correct channel, so they never count.
 */
export function messageHasFragments(message) {
  return firstFragment(message) !== null
}

function firstFragment(message) {
  if (!message || !Array.isArray(message.content)) return null
  for (const block of message.content) {
    if (typeof block?.text === 'string') {
      const fragment = hasMarkerFragment(block.text)
      if (fragment) return fragment
    }
  }
  return null
}

/**
 * Map a verdict to the reminder kind, or null when no reminder is warranted.
 * Both `marker` and `marker-in-text` mean the author is still writing tool
 * calls as prose, so they get the same "avoid" warning.
 * @param verdict - result of stepVerdict.
 * @param options.avoidInArgs - warn when fragments live in tool arguments.
 */
export function reminderKind(verdict, options) {
  if (!verdict) return null
  if (verdict.reason === 'intent') return 'caution'
  if (verdict.reason === 'marker') return options?.avoidInArgs === false ? 'nudge' : 'avoid'
  if (verdict.reason === 'marker-in-text') return options?.avoidInArgs === false ? 'nudge' : 'avoid'
  return 'nudge'
}

/**
 * Build the reminder for the step being prepared.
 * @param previous - the previous assistant message (or null).
 * @param results - tool results of the round the model is about to see.
 * @param options - { detectIntents, avoidInArgs, profileEvery, callIndex }.
 * @param makeMessage - host factory for a user-role message.
 * @returns a user message, or null to stay silent.
 */
export function stepReminder(previous, results, options, makeMessage) {
  const opts = options ?? {}
  let kind = reminderKind(stepVerdict(previous, opts), opts)
  if (!kind && opts.avoidInArgs !== false && Array.isArray(results)) {
    for (const result of results) {
      if (hasMarkerFragment(textOf(result))) {
        kind = 'avoid'
        break
      }
    }
  }
  if (!kind && typeof opts.profileEvery === 'number' && opts.profileEvery > 0) {
    const call = typeof opts.callIndex === 'number' ? opts.callIndex : 0
    if (call > 0 && call % opts.profileEvery === 0) kind = 'profile'
  }
  if (!kind) return null
  const text = reminderText(kind)
  if (!text) return null
  return makeMessage({ text, summary: `Tool-call guard: ${kind}` })
}

/**
 * Install the per-step reminder channel for one agent.
 *
 * The decision depends on that agent's last message, so the waterfall listener
 * must be scope-filtered by the execution's own agent: `tools/post-execute` is
 * dispatched with `scopeTarget(this.tools, exec.agent)`, and a listener
 * registered with the agent's context object receives only that agent's calls.
 * Accepting `additionalContexts` keeps the tool result untouched - the host
 * appends them to the inbox as user-role messages for the next request.
 *
 * @param ctx - the agent-scoped context the listener is registered on.
 * @param agent - the agent whose messages feed the decision.
 * @param cfg - resolved plugin config.
 * @param deps.makeMessage - user message factory.
 * @param deps.logger - logger with warn()/info().
 * @returns true when the channel was registered.
 */
export function installReminderChannel(ctx, agent, cfg, deps) {
  if (cfg.injectReminder === false) return false
  if (typeof ctx?.on !== 'function') return false
  const state = { calls: 0, injected: 0, lastMessage: null }
  try {
    ctx.on('tools/post-execute', async (_exec, result, next) => {
      const downstream = await next()
      try {
        if (state.injected >= cfg.maxRemindersPerSession) return downstream
        if (downstream !== undefined && downstream.kind === 'block') return downstream
        if (result?.isError === true) return downstream
        const previous = await lastAssistantAnywhere(agent)
        // No assistant message since the last reminder: the model has not
        // spoken again, so there is nothing new to warn about.
        if (previous === null || previous === state.lastMessage) return downstream
        const notice = stepReminder(previous, null, {
          detectIntents: cfg.detectIntents !== false,
          avoidInArgs: cfg.avoidInArgs !== false,
          profileEvery: cfg.profileEvery ?? 0,
          callIndex: state.calls,
        }, deps.makeMessage)
        state.calls += 1
        if (!notice) return downstream
        state.injected += 1
        state.lastMessage = previous
        deps.logger?.info?.(`injected a tool-call guard reminder (${String(notice.content?.[0]?.text ?? '').slice(0, 24)}…)`)
        const contexts = Array.isArray(downstream?.additionalContexts) ? downstream.additionalContexts : []
        return { kind: 'accept', additionalContexts: [...contexts, notice] }
      } catch (error) {
        deps.logger?.warn?.('reminder channel failed: ' + (error?.message ?? error))
        return downstream
      }
    })
    return true
  } catch (error) {
    deps.logger?.warn?.('tools/post-execute unavailable: ' + (error?.message ?? error))
    return false
  }
}

export async function lastAssistant(agent) {
  const session = agent?.session
  if (typeof session?.snapshotEvents !== 'function') return null
  const events = await session.snapshotEvents()
  for (let i = (events?.length ?? 0) - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'assistant/message') return event.data?.message ?? null
    if (event?.type === 'user/message') return null
  }
  return null
}

/** @returns the last assistant text even across the user messages of this step. */
async function lastAssistantAnywhere(agent) {
  const session = agent?.session
  if (typeof session?.snapshotEvents !== 'function') return null
  const events = await session.snapshotEvents()
  for (let i = (events?.length ?? 0) - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'assistant/message') return events[i].data?.message ?? null
  }
  return null
}
