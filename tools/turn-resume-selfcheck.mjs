/**
 * Offline regression suite for the detection half of dsh-turn-resume.
 *
 *   node tools/turn-resume-selfcheck.mjs
 *
 * Uses the real `detect.js` of this repo, so a green run here
 * means the shipped regexes (not a copy) behave as intended.
 */

import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import { PLUGIN_ROOT } from './_plugin-root.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

const detectUrl = pathToFileURL(path.resolve(PLUGIN_ROOT, 'detect.js')).href
const { classifyAssistantText } = await import(detectUrl)

const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] })

const cases = [
  ['antml 标签泄露', assistant('好的，我来查一下。<antml:invoke name="psh">\n<parameter name="code">Get-Date</parameter>'), true],
  ['DSML 竖线泄露', assistant('| | DSML | | invoke name="grep"'), true],
  ['DSML 多行原文', assistant('| | DSML | | invoke name="grep"\n| | DSML | | parameter name="pattern"'), true],
  ['英文 DSML', assistant('Sure.| | DSML | | invoke name="psh"'), true],
  ['JSON 信封泄露', assistant('{"type":"tool_call","name":"psh","arguments":"{\\"code\\":\\"ls\\"}"}'), true],
  ['XML function_call 泄露', assistant('<function_call>\n{"name":"psh","arguments":"{}"}\n</function_call>'), true],
  ['tool_calls 数组泄露', assistant('{"tool_calls": [{"id": "1", "name": "psh"}]}'), true],
  ['声称完成+承诺继续', assistant('我已经完成了全部检查，接下来我去看上传模块的具体实现。'), true],
  ['读完了+让我再', assistant('读完了。让我再看一下它的第二个实现。'), true],
  ['承诺结尾（无声称完成）', assistant('我先看一下第二个实现。'), true],
  ['英文 let me', assistant('Great, the file looks fine. Let me check the config next.'), true],
  ['正常提问（不续跑）', assistant('要我现在执行这条命令吗？'), false],
  ['正常提问（英文）', assistant('Should I run the tests now?'), false],
  ['正常结束（不续跑）', assistant('全部改完了，测试通过。'), false],
  ['已完成但无后续（不续跑）', assistant('我已经完成了全部检查，一切正常。'), false],
  ['代码块引用不算泄露', assistant('示例如下：\n```json\n{"type":"tool_call","name":"x"}\n```\n就这些。'), false],
  ['真实工具调用不续跑', { role: 'assistant', content: [{ type: 'text', text: '查一下' }, { type: 'tool-call', id: '1', name: 'psh', arguments: '{}' }] }, false],
  ['用户消息不算', { role: 'user', content: [{ type: 'text', text: '让我查一下 invoke' }] }, false],
  ['空消息不算', assistant('   '), false],
]

let failed = 0
for (const [label, message, expected] of cases) {
  const verdict = classifyAssistantText(message)
  const ok = verdict.leaked === expected
  if (!ok) failed += 1
  const bits = [
    verdict.markers.length > 0 ? `marker=${verdict.markers[0]}` : '',
    verdict.claims.length > 0 ? `claim=${verdict.claims[0]}` : '',
    verdict.intents.length > 0 ? `intent=${verdict.intents[0]}` : '',
    verdict.question ? '[question]' : '',
  ].filter(Boolean).join(' ')
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  -> leaked=${verdict.leaked} (want ${expected}) ${bits}`)
}

// A leaked prose call must also carry usable evidence for the notice text.
const evidence = classifyAssistantText(assistant('我已经完成了全部检查，接下来我去看上传模块的具体实现。'))
const hasEvidence = evidence.claims.length > 0 && evidence.intents.length > 0
if (!hasEvidence) failed += 1
console.log(`${hasEvidence ? 'PASS' : 'FAIL'}  notice 用得到证据（claim + intent）`)

console.log(failed === 0 ? `\nall ${cases.length + 1} checks passed` : `\n${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
