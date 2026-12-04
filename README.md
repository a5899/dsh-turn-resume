# dsh-turn-resume

给 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) 的一个插件：**治「工具调用泄露」**。

模型偶尔会把工具调用**写成正文**（`antml:invoke` / `DSML` / JSON 信封），或者只说
「我先看看…」却一个 tool-call 都没发。这时助手消息里没有任何 tool-call 块，
`agent-loop` 直接判定 turn 完成，对话就"暂停"了，得你手动再发一句才继续。

本插件分三层**主动拦截**，再加一层**泄露后续跑的兜底**。

## 四层机制

| 层 | 时机 | 行为 | 开关 |
|---|---|---|---|
| ① 常驻规则 | 每次请求 | 往 system prompt 插一节规则：工具只能走真实工具调用通道；不许用 XML/DSML/JSON 冒充；不许编造工具结果；没有工具结果不许说完成 | `guardSystemPrompt` |
| ② 每步提醒 | 每次工具执行后 | 检查上一条 assistant 消息，命中泄露就在该工具结果后追加一条 user 提醒（`tools/post-execute` 的 `additionalContexts`），下一次请求模型就看得到 | `injectReminder` / `avoidInArgs` / `maxRemindersPerSession` |
| ③ 断点公告 | 会话从崩溃/取消恢复 | 有未闭合 turn 或 `interrupted`/`forked` 尾巴时，下一轮提醒它先核对工具调用的真实结果再续做 | 随主开关 |
| ④ 兜底续跑 | turn 即将结束 | 检测到泄露就往 `next-step` 塞一条消息，**续开同一个 turn**（不多开 turn） | `maxResumesPerTurn` / `maxResumesPerSession` / `graceResumes` |

③④ 用的是 `agent/turn-stopping`（loop 因 inbox 为空而 break 之前）和 `agent/created`，
不依赖私有 API；②用的是公开的 `tools/post-execute` waterfall；①用的是
`systemPrompt.section()`。任何一层装不上都只记一条 warn，不影响其它层。

## 安装

插件按 cordis 插件加载，最简单是 junction + profile 入口：

```powershell
# 1. 放源码（任意位置，示例 D:\dsh-plugins\dsh-turn-resume）
git clone https://github.com/a5899/dsh-turn-resume.git D:\dsh-plugins\dsh-turn-resume

# 2. 链进 profile（junction，改源码即生效）
New-Item -ItemType Junction `
  -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@dsh-external\dsh-turn-resume" `
  -Target "D:\dsh-plugins\dsh-turn-resume"
```

然后在 `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾追加：

```yaml
- insert:
    - id: '@dsh-external/dsh-turn-resume'
      name: './node_modules/@dsh-external/dsh-turn-resume/index.js'
      config:
        enabled: true
        detectIntents: true
```

重启 DSH 生效。`id` 写完整包名、`name` 写**相对路径**（相对 profile 目录）。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `detectIntents` | `false` | 只承诺不调工具（"让我先看看…"）也算泄露并续跑。**激进**：每次误判多烧一次请求。想完全救回旧行为就开 `true` |
| `maxResumesPerTurn` | `2` | 同一 turn 最多续跑几次 |
| `maxResumesPerSession` | `20` | 每个 agent 最多续跑几次 |
| `graceResumes` | `2` | turn 结束后故意停住时，还能再续几次（防无限循环） |
| `noticeLimit` | `1500` | 注入通知里的文本上限 |
| `guardSystemPrompt` | `true` | ①常驻规则 |
| `injectReminder` | `true` | ②每步提醒 |
| `avoidInArgs` | `true` | 参数里出现标记碎片也按"避免"提醒，而不是普通提醒 |
| `profileEvery` | `0` | >0 时每 N 次工具调用补一条"通道提醒"（0 = 关） |
| `maxRemindersPerSession` | `40` | ②每会话最多提醒几次 |

## 泄露判定

- **标记泄露**（确定性）：正文里出现 `antml:invoke`、`antml:parameter`、`<function_calls`、
  `<parameter name=`、DSML 竖线写法、`{"type":"tool-call"...}`、`"tool_calls": [` 等。
- **意图泄露**（可选，`detectIntents`）：「让我/我先 + 动词」的承诺句，且该条消息**没有**
  真实 tool-call 块、不是提问、不是代码块。
- 带真实 tool-call 块的消息、提问、纯结论一律不判。

## 开发 / 测试

四套离线测试，全部纯 Node，不需要启动 DSH（用 `ELECTRON_RUN_AS_NODE=1` 跑 DSH 自带的 Node）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
# 若无 node 22+：$exe = "<DeepSeek Harness>\DeepSeek Harness.exe"（配合 ELECTRON_RUN_AS_NODE=1）
# 或任意 node 22+ 也行
node tools/turn-resume-selfcheck.mjs             # 泄露判定（20 项）
node tools/turn-resume-interceptor-selfcheck.mjs # 拦截层文案/判定/注入（48 项）
node tools/turn-resume-sim.mjs                  # 内存模拟一次 turn 的续跑（9 项）
node tools/turn-resume-wiring.mjs               # 插件接线：开关组合、注入通路（全部）
```

`detect.js` / `interceptor.js` 是**纯模块**（不 import 插件 API），可以直接单测；
`index.js` 里对 `@deepseek-ai/*` 的依赖在测试中由 `registerHooks` 桩替换。

English: [README.en.md](README.en.md)

## 已知边界

- 续跑只能**往后**加消息：已经提交进会话历史的消息不可改写（`session.deriveMessages()` 是深冻结的），
  所以"拦截"本质是"在下一次请求里纠正模型"，不是"改写上一次输出"。
- 判断基于最后一条 assistant 消息，长回复漏判/误判都可能发生，所以都有次数上限兜底。
- 只处理"看起来卡住"的情形；工具真的执行失败由 harness 自己的重试逻辑负责。

## License

MIT
