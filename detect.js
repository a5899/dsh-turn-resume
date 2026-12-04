/**
 * Detection for assistant text that talks about tool work but never emits a tool call.
 * Pure module: no plugin or platform imports, safe to test offline.
 */

const CJK = /[\u3400-\u9fff]/
const STOP_CHARS = '。！？;!?'
const SPACE_CHARS = ' 、，,' + String.fromCharCode(9) + String.fromCharCode(10) + String.fromCharCode(13)
const MAX_CLAUSE = 32
const FENCE = '```'

const INTENT_PREFIX = [
  '让我',
  '我来',
  '我先',
  '我需要',
  '我要',
  '我马上',
  '接下来',
  '下面我',
  '然后我',
  '继续',
  '首先',
  '现在我',
]

const INTENT_ADVERB = [
  '再',
  '先',
  '又',
  '就',
  '马上',
  '去',
  '来',
]

const INTENT_VERB = [
  '看',
  '查',
  '读',
  '检索',
  '搜索',
  '运行',
  '执行',
  '调用',
  '检查',
  '确认',
  '打开',
  '找',
  '试',
  '处理',
  '改',
  '写',
  '弄',
  '跑',
  '下载',
  '上传',
  '整理',
  '修复',
  '创建',
  '删除',
  '获取',
  '读取',
  '分析',
  '对比',
  '测试',
  '安装',
  '配置',
  '统计',
  '列出',
  '确定',
  '排查',
]

const INTENT_TAIL = [
  '读完',
  '查完',
  '跑完',
  '完成',
  '核对',
  '过一下',
  '再继续',
  '下一步',
]

const CLAIM = [
  '我已经',
  '已经',
  '刚刚',
  '刚才',
]

const CLAIM_VERB = [
  '完成了',
  '完成',
  '做完',
  '写好',
  '写完',
  '改好',
  '修复好',
  '读完',
  '查完',
  '运行完',
  '执行完',
  '执行了',
  '运行了',
  '读取了',
  '检查完',
  '排查完',
  '确认完',
  '安装完',
  '创建了',
  '删除了',
  '修改了',
  '写入了',
]

const EN_INTENT = [
  'let me',
  'looks like',
  'i will',
  'i am going to',
  'i m going to',
  'next i',
  'now i',
  'i ll',
  'i would',
  'i should',
]

const EN_VERB = [
  'check',
  'run',
  'read',
  'search',
  'look',
  'execute',
  'call',
  'invoke',
  'inspect',
  'verify',
  'open',
  'try',
  'fetch',
  'grep',
  'list',
  'go ',
]

const FLUFF = [
  '很好',
  '好的',
  '不错',
  '明白',
  '收到',
  '那我',
  '好',
  '行',
  '没问题',
]

export const MARKERS = [
  { label: 'antml-invoke', needle: 'antml:invoke' },
  { label: 'antml-parameter', needle: 'antml:parameter' },
  { label: 'dsml-bar', needle: 'DSML | |' },
  { label: 'dsml-tight', needle: 'DSML||' },
  { label: 'function_calls-xml', needle: '<function_calls' },
  { label: 'function_call-xml', needle: '<function_call>' },
  { label: 'tool_calls-xml', needle: '<tool_calls' },
  { label: 'invoke-name', needle: '<invoke name=' },
  { label: 'parameter-name', needle: '<parameter name=' },
  { label: 'tool_use-xml', needle: '<tool_use' },
  { label: 'type-tool-call-json', needle: 'type":"tool_c' },
  { label: 'tool_calls-json', needle: 'tool_calls":' },
  { label: 'function_call-json', needle: 'function_call":' },
  { label: 'name-arguments-json', needle: 'name": "' },
]

/**
 * Keep every literal that carries CJK: the English tables are matched with their
 * own lowercase path, and filtering them out here silently disabled every verb.
 */
function literalIndex(words) {
  const index = []
  for (const word of words) {
    if (CJK.test(word)) index.push(word)
  }
  return index
}

const PREFIX_INDEX = literalIndex(INTENT_PREFIX)
// Verbs and adverbs are short CJK words that never contain a non-CJK character.
const ADVERB_INDEX = INTENT_ADVERB.slice()
const VERB_INDEX = INTENT_VERB.slice()

export function textOf(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

export function hasToolCall(message) {
  const content = message?.content
  if (!Array.isArray(content)) return false
  return content.some(block => block?.type === 'tool-call')
}

export function findMarker(text) {
  for (const rule of MARKERS) {
    if (text.indexOf(rule.needle) >= 0) return rule.label
  }
  return null
}

export function startsWithAny(text, index) {
  for (let i = 0; i < index.length; i += 1) {
    const word = String(index[i])
    if (text.startsWith(word)) return word
  }
  return null
}

export function clauseAfter(text, from) {
  let end = text.length
  for (let i = from; i < text.length; i += 1) {
    if (STOP_CHARS.indexOf(text[i]) >= 0) {
      end = i
      break
    }
  }
  let clause = text.slice(from, end)
  while (clause.length > 0 && SPACE_CHARS.indexOf(clause[0]) >= 0) {
    clause = clause.slice(1)
  }
  return clause
}

function prefixAt(text, from) {
  for (const raw of PREFIX_INDEX) {
    const word = String(raw)
    if (text.startsWith(word, from)) return word
  }
  return null
}

export function intentCjk(text) {
  let from = 0
  while (from < text.length) {
    const prefix = prefixAt(text, from)
    if (!prefix) {
      from += 1
      continue
    }
    let cursor = from + prefix.length
    const consumed = [prefix]
    let guard = 0
    while (guard < 3) {
      const chunk = clauseAfter(text, cursor)
      const adverb = chunk.length > 2 ? startsWithAny(chunk, ADVERB_INDEX) : null
      if (!adverb) break
      consumed.push(adverb)
      cursor += adverb.length
      guard += 1
    }
    for (let at = from; at + prefix.length <= text.length; at += 1) {
      const verb = startsWithAny(text.slice(at), VERB_INDEX)
      if (verb) return text.slice(at, at + verb.length)
    }
    from += 1
  }
  return null
}

export function intentEnglish(text) {
  const lower = text.toLowerCase()
  let at = -1
  let matched = null
  for (let i = 0; i < EN_INTENT.length; i += 1) {
    const opener = String(EN_INTENT[i])
    const found = lower.indexOf(opener)
    if (found >= 0 && (at < 0 || found < at)) {
      at = found
      matched = opener
    }
  }
  if (at >= 0 && matched) {
    const after = lower.slice(at + matched.length).replace(/^[^a-z]+/, '')
    for (let i = 0; i < EN_VERB.length; i += 1) {
      const verb = String(EN_VERB[i])
      if (after.startsWith(verb)) return text.slice(at, at + matched.length + verb.length)
    }
  }
  return null
}

export function intentIn(text) {
  return intentCjk(text) ?? intentEnglish(text)
}

export function claimIn(text) {
  for (let i = 0; i < CLAIM.length; i += 1) {
    const lead = String(CLAIM[i])
    let from = text.indexOf(lead)
    while (from >= 0) {
      const after = text.slice(from + lead.length)
      for (let j = 0; j < CLAIM_VERB.length; j += 1) {
        const verb = String(CLAIM_VERB[j])
        if (after.startsWith(verb)) return lead + verb
      }
      from = text.indexOf(lead, from + 1)
    }
  }
  return null
}

export function isQuestion(text) {
  const body = text.trim()
  if (body.length === 0) return false
  const last = body[body.length - 1]
  return last === '\uff1f' || last === '?'
}

export function stripFences(text) {
  const keep = []
  let fenced = false
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith(FENCE)) {
      fenced = !fenced
      continue
    }
    if (!fenced) keep.push(lines[i])
  }
  return keep.join('\n').trim()
}

export function hasFluff(text) {
  for (let i = 0; i < FLUFF.length; i += 1) {
    if (text.indexOf(String(FLUFF[i])) >= 0) return true
  }
  return false
}

export function classifyAssistantText(message, options) {
  const includeIntentOnly = options?.includeIntentOnly !== false
  const includeClaimOnly = options?.includeClaimOnly === true

  const result = {
    leaked: false,
    text: '',
    markers: [],
    intents: [],
    claims: [],
    question: false,
    reason: 'none',
  }

  if (!message || message.role !== 'assistant') return result
  if (hasToolCall(message)) {
    result.reason = 'already-tool-call'
    return result
  }

  const whole = textOf(message).trim()
  if (whole.length === 0) return result

  const text = stripFences(whole)
  if (text.length === 0) return result

  result.text = text
  result.question = isQuestion(text)

  const marker = findMarker(text)
  if (marker) {
    result.markers.push(marker)
    result.leaked = true
    result.reason = 'marker'
    return result
  }

  const intent = intentIn(text)
  const claim = claimIn(text)
  if (intent) result.intents.push(intent)
  if (claim) result.claims.push(claim)

  if (intent && claim) {
    result.leaked = true
    result.reason = 'claim+intent'
    return result
  }
  if (intent && includeIntentOnly) {
    result.leaked = true
    result.reason = 'intent'
    return result
  }
  if (claim && includeClaimOnly) {
    result.leaked = true
    result.reason = 'claim'
    return result
  }

  result.reason = result.question ? 'question' : 'clean'
  return result
}
