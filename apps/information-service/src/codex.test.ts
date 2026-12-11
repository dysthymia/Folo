import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { after, afterEach, before, test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"

import { join } from "pathe"

import type { CodexJsonOptions } from "./codex.js"
import { classifyCodexSpawnError, CodexRunError, runCodexJson } from "./codex.js"

test("仅未启动的资源错误可安全补领，权限错误和已启动的进程不能重发", () => {
  assert.equal(classifyCodexSpawnError(undefined, "EAGAIN"), "SPAWN_RESOURCE_UNAVAILABLE")
  assert.equal(classifyCodexSpawnError(undefined, "EMFILE"), "SPAWN_RESOURCE_UNAVAILABLE")
  assert.equal(classifyCodexSpawnError(undefined, "ENOENT"), "SPAWN_FAILED")
  assert.equal(classifyCodexSpawnError(undefined, "EACCES"), "SPAWN_FAILED")
  assert.equal(classifyCodexSpawnError(1234, "EAGAIN"), "SPAWN_FAILED")
})

const temporaryDirs: string[] = []
let launcherDir: string
let fakeCommand: string
before(async () => {
  // macOS 首次执行外置盘上的新脚本可能超过用例的 500ms 期限。共用已预热的入口，各用例仍启动独立进程。
  launcherDir = await mkdtemp(join(tmpdir(), "folo-test-launcher-"))
  fakeCommand = join(launcherDir, "fake-codex")
  await writeFile(
    fakeCommand,
    `#!${process.execPath}
if (process.argv[2] !== "--warmup") require(require("node:path").resolve(process.cwd(), "../../scenario.cjs"));
`,
    { mode: 0o700 },
  )
  execFileSync(fakeCommand, ["--warmup"])
})
after(async () => {
  if (launcherDir) await rm(launcherDir, { recursive: true, force: true })
})
afterEach(async () => {
  await Promise.all(
    temporaryDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  )
})

const schema = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
  additionalProperties: false,
}
const validate = (value: unknown): value is { summary: string } =>
  typeof value === "object" &&
  value !== null &&
  "summary" in value &&
  typeof value.summary === "string"

const fixture = async (body: string) => {
  const root = await mkdtemp(join(tmpdir(), "folo-codex-test-"))
  temporaryDirs.push(root)
  const runtimeDir = join(root, "runtime")
  await mkdir(runtimeDir)
  // 本地假 CLI 只模拟进程与 JSONL 协议，不读取认证，也不会进行付费模型调用。
  await writeFile(
    join(root, "scenario.cjs"),
    `const fs = require("node:fs");
const args = process.argv.slice(2);
const output = args[args.indexOf("--output-last-message") + 1];
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const result = (value) => fs.writeFileSync(output, JSON.stringify(value));
${body}
`,
  )
  const run = (overrides: Partial<Parameters<typeof runCodexJson<{ summary: string }>>[0]> = {}) =>
    runCodexJson({
      command: fakeCommand,
      runtimeDir,
      prompt: "仅总结这段中文文章。",
      model: "test-model",
      schema,
      validate,
      timeoutMs: 3_000,
      ...overrides,
    })
  return { root, runtimeDir, run }
}

const hasCode = (code: string) => (error: unknown) =>
  error instanceof CodexRunError && error.code === code

test("格式失败也只封存最终表面文本，调用号可对账且用量账本无正文", async () => {
  const f = await fixture(`
    emit({type:"item.completed",item:{type:"reasoning",text:"PRIVATE_TEST_REASONING"}});
    fs.writeFileSync(output,"{malformed final answer");
    emit({type:"turn.completed",usage:{input_tokens:9,output_tokens:3,cached_input_tokens:1}});
  `)
  let receipt: Parameters<NonNullable<CodexJsonOptions<unknown>["surfaceReceipt"]>>[0] | undefined
  await assert.rejects(
    f.run({
      surfaceReceipt: (value) => {
        receipt = value
      },
    }),
    hasCode("INVALID_OUTPUT"),
  )
  assert.ok(receipt)
  assert.equal(receipt.rawResponse, "{malformed final answer")
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_TEST_REASONING|仅总结这段中文文章/)
  const ledger = await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8")
  assert.doesNotMatch(ledger, /malformed final answer|PRIVATE_TEST_REASONING/)
  assert.equal(JSON.parse(ledger).requestId, receipt.requestId)
  assert.equal(receipt.usage?.outputTokens, 3)
})

test("不收集 JSONL 标记为 commentary 的中间消息或未完成回合的事件流", async () => {
  const f = await fixture(
    `emit({type:"item.completed",item:{type:"agent_message",phase:"commentary",text:"PRIVATE_TEST_PROGRESS"}}); emit({type:"turn.completed"});`,
  )
  let saved: string | undefined
  await assert.rejects(
    f.run({
      surfaceReceipt: (record) => {
        saved = record.rawResponse
      },
    }),
    hasCode("INVALID_OUTPUT"),
  )
  assert.equal(saved, undefined)
})

test("默认十分钟期限进入实际调用账本，显式短期限仍可覆盖", async () => {
  // 假 CLI 立即完成，通过账本验证实际执行参数，无需等待十分钟或调用真实模型。
  const f = await fixture(`result({summary:"完成"}); emit({type:"turn.completed"});`)
  await f.run({ timeoutMs: undefined })
  await f.run({ timeoutMs: 3_000 })
  const rows = (await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { timeoutMs: number })
  assert.deepEqual(
    rows.map((row) => row.timeoutMs),
    [600_000, 3_000],
  )
})

test("reasoning effort uses explicit CLI flags including none and ultra, with legacy low", async () => {
  // 假 CLI 只记录参数；各强度都不会触发真实模型调用。
  const f = await fixture(
    `fs.writeFileSync(require("node:path").join(process.cwd(), "../../effort.json"), JSON.stringify(args)); result({summary:"测试"}); emit({type:"turn.completed"});`,
  )
  for (const reasoningEffort of [undefined, "none", "ultra"] as const) {
    await f.run({ reasoningEffort })
    const args = JSON.parse(await readFile(join(f.root, "effort.json"), "utf8")) as string[]
    assert.ok(args.includes(`model_reasoning_effort=${JSON.stringify(reasoningEffort ?? "low")}`))
    assert.ok(args.includes("--ignore-user-config"))
  }
})

const waitForFile = async (path: string) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      return await readFile(path, "utf8")
    } catch {
      await delay(10)
    }
  }
  throw new Error("Fake CLI did not become ready")
}

const assertStopped = (pid: number) => {
  assert.throws(
    () => process.kill(pid, 0),
    (error: unknown) =>
      typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH",
  )
}

test("passes private stdin, explicit model, isolated cwd and restrictions, then validates output", async () => {
  const f = await fixture(`
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => prompt += chunk);
process.stdin.on("end", () => {
  const snapshot = {args, prompt, cwd: process.cwd(), secretPassed: !!process.env.FOLO_TEST_SECRET, proxyPassed: process.env.HTTP_PROXY === "http://127.0.0.1:1234", nodeProxyPassed: process.env.NODE_USE_ENV_PROXY === "1"};
  fs.writeFileSync(require("node:path").join(process.cwd(), "../../observed.json"), JSON.stringify(snapshot));
  emit({type:"thread.started", thread_id:"fake"});
  emit({type:"item.completed", item:{type:"agent_message", text:"已完成"}});
  result({summary:"中文摘要"});
  emit({type:"turn.completed", usage:{input_tokens:20, output_tokens:4, cached_input_tokens:3}});
});`)
  const previousSecret = process.env.FOLO_TEST_SECRET
  const previousProxy = process.env.HTTP_PROXY
  const previousNodeProxy = process.env.NODE_USE_ENV_PROXY
  process.env.FOLO_TEST_SECRET = "must-not-pass"
  process.env.HTTP_PROXY = "http://127.0.0.1:1234"
  process.env.NODE_USE_ENV_PROXY = "1"
  try {
    const actual = await f.run()
    assert.equal(actual.result.summary, "中文摘要")
    assert.equal(actual.model, "test-model")
    assert.equal(actual.toolCalls, 0)
    assert.deepEqual(actual.usage, { inputTokens: 20, outputTokens: 4, cachedInputTokens: 3 })
    const observed = JSON.parse(await readFile(join(f.root, "observed.json"), "utf8")) as {
      args: string[]
      cwd: string
      prompt: string
      secretPassed: boolean
      proxyPassed: boolean
      nodeProxyPassed: boolean
    }
    assert.equal(observed.prompt, "仅总结这段中文文章。")
    assert.equal(observed.secretPassed, false)
    assert.equal(observed.proxyPassed, true)
    assert.equal(observed.nodeProxyPassed, true)
    assert.match(observed.cwd, /\/runtime\/codex-/)
    assert.equal(observed.args[observed.args.indexOf("-m") + 1], "test-model")
    for (const flag of ["--ignore-user-config", "--ignore-rules", "--ephemeral", "--json"]) {
      assert.ok(observed.args.includes(flag))
    }
    assert.ok(observed.args.includes("features.shell_tool=false"))
    assert.ok(observed.args.includes('web_search="disabled"'))
    assert.ok(observed.args.includes("project_doc_max_bytes=0"))
    assert.ok(observed.args.includes("suppress_unstable_features_warning=true"))
    assert.deepEqual(
      (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
      [],
    )
  } finally {
    if (previousSecret === undefined) delete process.env.FOLO_TEST_SECRET
    else process.env.FOLO_TEST_SECRET = previousSecret
    if (previousProxy === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = previousProxy
    if (previousNodeProxy === undefined) delete process.env.NODE_USE_ENV_PROXY
    else process.env.NODE_USE_ENV_PROXY = previousNodeProxy
  }
})

test("never returns an incomplete result or treats missing output as success", async () => {
  const missing = await fixture('emit({type:"turn.completed"});')
  await assert.rejects(missing.run(), hasCode("MISSING_OUTPUT"))
  const invalid = await fixture('result({}); emit({type:"turn.completed"});')
  await assert.rejects(invalid.run(), hasCode("INVALID_OUTPUT"))
  const unfinished = await fixture('result({summary:"partial"});')
  await assert.rejects(unfinished.run(), hasCode("INCOMPLETE_TURN"))
})

test("Qianwen profile isolates Codex home and only passes the loopback token to the child", async () => {
  const f = await fixture(`
const home = process.env.CODEX_HOME;
const profile = fs.readFileSync(require('node:path').join(home, 'folo.config.toml'), 'utf8');
const catalog = JSON.parse(fs.readFileSync(require('node:path').join(home, 'models.json'), 'utf8')).models[0];
if (catalog.shell_type !== 'disabled' || !catalog.base_instructions.includes('"additionalProperties":false')) process.exit(6);
// macOS 的临时目录可能通过 /var -> /private/var 访问，比较规范化后的隔离路径。
if (!fs.realpathSync(home).startsWith(process.cwd()) || args.includes('--ignore-user-config') || !args.includes('--profile')) process.exit(2);
if (!profile.includes('model_provider = "folo_qianwen"') || !profile.includes('wire_api = "responses"')) process.exit(3);
if (profile.includes('test-only-key') || args.join(' ').includes('test-only-key')) process.exit(4);
// 真正的上游密钥不进入 CLI；临时 token 只能访问本任务的回环转换器。
if (process.env.FOLO_QIANWEN_API_KEY || !process.env.FOLO_QIANWEN_PROXY_TOKEN || process.env.FOLO_QIANWEN_PROXY_TOKEN === 'test-only-key' || process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL) process.exit(5);
if (!profile.includes('http://127.0.0.1:') || !profile.includes('env_key = "FOLO_QIANWEN_PROXY_TOKEN"')) process.exit(7);
if (!process.env.NO_PROXY.includes('127.0.0.1')) process.exit(8);
result({summary:'isolated'});emit({type:'turn.completed'});`)
  const previousHome = process.env.CODEX_HOME
  const previousKey = process.env.FOLO_QIANWEN_API_KEY
  const result = await f.run({ qianwen: { apiKey: "test-only-key" } })
  assert.equal(result.result.summary, "isolated")
  assert.equal(process.env.CODEX_HOME, previousHome)
  assert.equal(process.env.FOLO_QIANWEN_API_KEY, previousKey)
  // 假 CLI 没有请求上游，不能把它补成零 token 的真实调用。
  assert.equal(result.usage, null)
  assert.deepEqual(
    (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
    [],
  )
})

test("missing usage stays unknown and validator exceptions stay private", async () => {
  const f = await fixture('result({summary:"done"}); emit({type:"turn.completed"});')
  assert.equal((await f.run()).usage, null)
  await assert.rejects(
    f.run({
      validate: (_value: unknown): _value is { summary: string } => {
        throw new Error("private article content")
      },
    }),
    hasCode("INVALID_OUTPUT"),
  )
})

test("suppresses raw failure details and never retries another model", async () => {
  const f = await fixture(`
fs.appendFileSync(require("node:path").join(process.cwd(), "../../attempts"), "attempt\\n");
process.stderr.write("private credential and article text");
process.exit(7);`)
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof CodexRunError)
    assert.equal(error.code, "PROCESS_FAILED")
    assert.equal(error.message, "Codex run failed: PROCESS_FAILED")
    return true
  })
  assert.equal(await readFile(join(f.root, "attempts"), "utf8"), "attempt\n")
  assert.deepEqual(
    (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
    [],
  )
})

test("classifies CLI error items as failures rather than tool activity", async () => {
  const f = await fixture(
    'emit({type:"item.completed",item:{type:"error",message:"private error detail"}}); setInterval(() => {},1000);',
  )
  await assert.rejects(f.run(), hasCode("PROCESS_FAILED"))
})

test("有界重连和传输切换后接受同一次调用完成的结构化结果", async () => {
  // 同一 CLI 先报告重连，随后回包，不能提前结束或再次启动进程。
  const f = await fixture(`
emit({type:"error",message:"Reconnecting... 2/5 (stream disconnected before completion)"});
emit({type:"item.completed",item:{type:"error",message:"Falling back from WebSockets to HTTPS transport."}});
setTimeout(() => { result({summary:"恢复"}); emit({type:"turn.completed"}); }, 100);
`)
  assert.deepEqual((await f.run()).result, { summary: "恢复" })
  const lines = (await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8")).trim().split("\n")
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]!).reconnectNotices, 2)
})

test("重连后的终态失败仍拒绝，退出前没有终态也不能接受结果", async () => {
  const retry = 'emit({type:"error",message:"Reconnecting... 2/5 (stream disconnected)"});'
  const failed = await fixture(
    `${retry}emit({type:"turn.failed",error:{message:"rate_limit_exceeded"}});`,
  )
  await assert.rejects(failed.run(), hasCode("RATE_LIMIT"))
  const incomplete = await fixture(`${retry}result({summary:"未通过"});`)
  await assert.rejects(incomplete.run(), hasCode("CONNECTION"))
})

test("classifies upstream schema, auth and transient failures without exposing raw messages", async () => {
  const cases = [
    ["invalid_json_schema", 400, "INVALID_SCHEMA"],
    ["invalid_api_key", 401, "AUTHORIZATION"],
    ["rate_limit_exceeded", 429, "RATE_LIMIT"],
    ["stream disconnected", 502, "CONNECTION"],
  ] as const
  for (const [detail, status, code] of cases) {
    // 与真实 CLI 一致：上游 JSON 错误可再次编码进 message 字符串。
    const message = JSON.stringify({
      error: { code: detail, message: "private credential" },
      status,
    })
    const f = await fixture(
      `emit({type:"error",message:${JSON.stringify(message)}}); setInterval(() => {},1000);`,
    )
    await assert.rejects(f.run(), (error: unknown) => {
      assert.ok(error instanceof CodexRunError)
      assert.equal(error.code, code)
      assert.equal(error.message, `Codex run failed: ${code}`)
      assert.equal(error.message.includes("private credential"), false)
      return true
    })
  }
})

test("rejects malformed JSONL and malformed JSON result", async () => {
  const badEvent = await fixture(
    'process.stdout.write("not json\\n"); setInterval(() => {}, 1000);',
  )
  await assert.rejects(badEvent.run(), hasCode("INVALID_JSONL"))
  const badResult = await fixture(
    'fs.writeFileSync(output,"{broken"); emit({type:"turn.completed"});',
  )
  await assert.rejects(badResult.run(), hasCode("INVALID_OUTPUT"))
})

test("aborts tool events immediately even when the CLI would otherwise keep running", async () => {
  for (const tool of [
    "command_execution",
    "mcp_tool_call",
    "web_search",
    "file_change",
    "new_tool",
  ]) {
    const f = await fixture(`
emit({type:"item.started", item:{id:"tool",type:${JSON.stringify(tool)}}});
setInterval(() => {},1000);`)
    await assert.rejects(f.run(), hasCode("TOOL_CALL"))
    assert.deepEqual(
      (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
      [],
    )
  }
  const topLevel = await fixture('emit({type:"mcp.call"}); setInterval(() => {},1000);')
  await assert.rejects(topLevel.run(), hasCode("TOOL_CALL"))
})

test("enforces stream and final-file size limits", async () => {
  const stream = await fixture(
    'process.stderr.write("x".repeat(1024 * 1024 + 1)); setInterval(() => {},1000);',
  )
  await assert.rejects(stream.run(), hasCode("OUTPUT_LIMIT"))
  const file = await fixture(
    'result({summary:"x".repeat(1024 * 1024)}); emit({type:"turn.completed"});',
  )
  await assert.rejects(file.run(), hasCode("OUTPUT_LIMIT"))
})

test("rejects invalid options and cancellation before spawning", async () => {
  const f = await fixture('throw new Error("must not execute");')
  await assert.rejects(f.run({ model: " " }), hasCode("INVALID_OPTIONS"))
  await assert.rejects(f.run({ timeoutMs: 0 }), hasCode("INVALID_OPTIONS"))
  await assert.rejects(f.run({ signal: AbortSignal.abort() }), hasCode("ABORTED"))
  assert.deepEqual(
    (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
    [],
  )
})

test("reports spawn failure safely and removes the task directory", async () => {
  const f = await fixture("")
  await assert.rejects(f.run({ command: join(f.root, "missing-cli") }), hasCode("SPAWN_FAILED"))
  assert.deepEqual(
    (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
    [],
  )
})

test("timeout escalates TERM to KILL and waits for actual child exit before returning", async () => {
  const f = await fixture(`
process.on("SIGTERM", () => {});
fs.writeFileSync(require("node:path").join(process.cwd(), "../../pid"), String(process.pid));
setInterval(() => {},1000);`)
  const running = f.run({ timeoutMs: 1_500 })
  const rejected = assert.rejects(running, hasCode("TIMEOUT"))
  const pid = Number(await waitForFile(join(f.root, "pid")))
  await rejected
  assertStopped(pid)
  const ledger = JSON.parse(
    (await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8")).trim(),
  )
  // 计时器延后和等待结束分别落账，慢退出也有独立耗时。
  assert.ok(Number.isInteger(ledger.timeoutCallbackDelayMs) && ledger.timeoutCallbackDelayMs >= 0)
  assert.ok(Number.isInteger(ledger.timeoutShutdownMs) && ledger.timeoutShutdownMs >= 200)
  assert.deepEqual(
    (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
    [],
  )
})

test("completed turn can finish writing and exit after the model deadline", async () => {
  // 模型已完成后继续落盘，不能被原来的执行计时器误杀。
  const f = await fixture(`
emit({type:"turn.completed",usage:{input_tokens:20,output_tokens:4,cached_input_tokens:0}});
setTimeout(() => result({summary:"已完成，稍后落盘"}),900);`)
  assert.equal((await f.run({ timeoutMs: 800 })).result.summary, "已完成，稍后落盘")
  const ledger = JSON.parse(
    (await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8")).trim(),
  )
  assert.equal(ledger.status, "succeeded")
  assert.equal(ledger.completionCleanup, false)
})

test("completed valid result survives bounded cleanup of a TERM-resistant CLI", async () => {
  // 完成事件与有效文件齐备后，收尾卡住只需清理进程，不重新调用模型。
  const f = await fixture(`
process.on("SIGTERM", () => {});
fs.writeFileSync(require("node:path").join(process.cwd(), "../../pid"), String(process.pid));
result({summary:"完整结果"});
emit({type:"turn.completed",usage:{input_tokens:20,output_tokens:4,cached_input_tokens:0}});
setInterval(() => {},1000);`)
  const running = f.run({ timeoutMs: 500 })
  const pid = Number(await waitForFile(join(f.root, "pid")))
  assert.equal((await running).result.summary, "完整结果")
  assertStopped(pid)
  const ledger = JSON.parse(
    (await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8")).trim(),
  )
  assert.equal(ledger.status, "succeeded")
  assert.equal(ledger.completionCleanup, true)
  assert.deepEqual(ledger.usage, { inputTokens: 20, outputTokens: 4, cachedInputTokens: 0 })
  assert.deepEqual(
    (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
    [],
  )
})

test("completed hanging CLI still requires a valid final file", async () => {
  // 收尾清理不能把完成事件当成结果文件，也不能放宽原来的结构校验。
  for (const [body, code] of [
    ["", "MISSING_OUTPUT"],
    ["result({});", "INVALID_OUTPUT"],
  ]) {
    const f = await fixture(`${body} emit({type:"turn.completed"}); setInterval(() => {},1000);`)
    await assert.rejects(f.run({ timeoutMs: 500 }), hasCode(code!))
  }
})

test("completed JSON message survives CLI cleanup before final-file publication", async () => {
  // 真实完成事件中的 JSON 可以交接结果，不能为缺少落盘文件再次付费。
  const f = await fixture(`
emit({type:"item.completed",item:{type:"agent_message",text:JSON.stringify({summary:"完成消息中的结果"})}});
emit({type:"turn.completed",usage:{input_tokens:20,output_tokens:4,cached_input_tokens:0}});
setInterval(() => {},1000);`)
  const response = await f.run({ timeoutMs: 800 })
  assert.equal(response.result.summary, "完成消息中的结果")
  assert.equal("outputText" in response, false)
  const ledger = JSON.parse(
    (await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8")).trim(),
  )
  assert.equal(ledger.resultSource, "jsonl")
  assert.equal(ledger.status, "succeeded")
})

test("JSONL handoff rejects invalid and unfinished messages", async () => {
  // 消息必须是已完成的最终响应，并且仍满足当前请求的完整契约。
  for (const [type, text, code] of [
    ["item.completed", JSON.stringify({ unexpected: "私有模型内容" }), "INVALID_OUTPUT"],
    ["item.completed", "未返回结构化结果", "INVALID_OUTPUT"],
    ["item.updated", JSON.stringify({ summary: "尚未完成的消息" }), "MISSING_OUTPUT"],
  ]) {
    const f = await fixture(
      `emit({type:${JSON.stringify(type)},item:{type:"agent_message",text:${JSON.stringify(text)}}});emit({type:"turn.completed"});`,
    )
    await assert.rejects(f.run(), hasCode(code!))
  }
})

test("completed turn does not mask a natural nonzero process exit", async () => {
  // 只有本地发起的收尾终止可忽略退出码，CLI 自行失败仍须报错。
  const f = await fixture(
    'result({summary:"完整结果"}); emit({type:"turn.completed"}); process.exit(2);',
  )
  await assert.rejects(f.run(), hasCode("PROCESS_FAILED"))
})

test("cancellation during completed-turn cleanup still prevents publication", async () => {
  // 用户取消始终优先于已完成的模型消息，避免取消后仍返回可发布结果。
  const f = await fixture(`
result({summary:"完整结果"}); emit({type:"turn.completed"});
fs.writeFileSync(require("node:path").join(process.cwd(), "../../pid"), String(process.pid));
setInterval(() => {},1000);`)
  const controller = new AbortController()
  const running = f.run({ signal: controller.signal })
  const rejected = assert.rejects(running, hasCode("ABORTED"))
  const pid = Number(await waitForFile(join(f.root, "pid")))
  controller.abort()
  await rejected
  assertStopped(pid)
})

test("active cancellation kills a TERM-resistant child before cleaning its cwd", async () => {
  const f = await fixture(`
process.on("SIGTERM", () => {});
fs.writeFileSync(require("node:path").join(process.cwd(), "../../pid"), String(process.pid));
setInterval(() => {},1000);`)
  const controller = new AbortController()
  const running = f.run({ signal: controller.signal })
  const rejected = assert.rejects(running, hasCode("ABORTED"))
  const pid = Number(await waitForFile(join(f.root, "pid")))
  controller.abort()
  await rejected
  assertStopped(pid)
  assert.deepEqual(
    (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
    [],
  )
})

test(
  "cancellation cleans a descendant even when its parent exits on TERM",
  { skip: process.platform === "win32" },
  async () => {
    const f = await fixture(`
const path = require("node:path");
const grandchild = require("node:child_process").spawn(process.execPath, ["-e", 'process.on("SIGTERM",()=>{}); process.stdout.write("ready"); setInterval(()=>{},1000)'], {stdio:["ignore","pipe","ignore"]});
grandchild.stdout.once("data", () => {
  fs.writeFileSync(path.join(process.cwd(), "../../pid"), String(grandchild.pid));
});
setInterval(() => {},1000);`)
    const controller = new AbortController()
    const running = f.run({ signal: controller.signal })
    const rejected = assert.rejects(running, hasCode("ABORTED"))
    const pid = Number(await waitForFile(join(f.root, "pid")))
    controller.abort()
    await rejected
    // 系统回收孤儿进程可能稍晚于进程组 KILL；这里只等待回收，不延长适配器时限。
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        process.kill(pid, 0)
        await delay(10)
      } catch {
        break
      }
    }
    assertStopped(pid)
    assert.deepEqual(
      (await readdir(f.runtimeDir)).filter((name) => name !== "codex-usage.jsonl"),
      [],
    )
  },
)

test("invalid structured output retains measured usage without raw model text", async () => {
  const f = await fixture(
    'result({unexpected:"private-model-text"}); emit({type:"turn.completed",usage:{input_tokens:20,output_tokens:4,cached_input_tokens:3}});',
  )
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof CodexRunError)
    assert.equal(error.code, "INVALID_OUTPUT")
    assert.deepEqual(error.usage, { inputTokens: 20, outputTokens: 4, cachedInputTokens: 3 })
    assert.equal(error.message.includes("private-model-text"), false)
    return true
  })
})

test("custom endpoint keeps upstream credentials out of CLI and records its provider", async () => {
  const f = await fixture(`
const profile = fs.readFileSync(require('node:path').join(process.env.CODEX_HOME, 'folo.config.toml'), 'utf8');
if (!profile.includes('http://127.0.0.1:') || profile.includes('gateway.test') || profile.includes('custom-private-key')) process.exit(2);
if (args.join(' ').includes('custom-private-key') || process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL) process.exit(3);
result({summary:'custom'}); emit({type:'turn.completed'});`)
  // 假CLI不访问上游；验证独立provider、回环token、日志白名单与隔离清理。
  const result = await f.run({
    qianwen: {
      apiKey: "custom-private-key",
      baseUrl: "https://gateway.test/v1",
      provider: "openai-compatible",
    },
  })
  assert.equal(result.result.summary, "custom")
  const raw = await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8")
  assert.equal(raw.includes("custom-private-key"), false)
  assert.equal(raw.includes("gateway.test"), false)
  assert.equal(JSON.parse(raw.trim()).provider, "openai-compatible")
})

test("queued requests record one ledger row with wait, execution and safe task counts", async () => {
  const f = await fixture(
    `setTimeout(() => { result({summary:"测试"}); emit({type:"turn.completed"}); }, 120);`,
  )
  const first = f.run()
  const second = f.run({
    purpose: "entry",
    telemetry: {
      triggerId: "test-trigger",
      tasks: ["entry", "dedupe"],
      uniqueDocumentCount: 3,
      pairCount: 2,
    },
  })
  await first
  const result = await second
  assert.ok((result.queueDurationMs ?? 0) >= 100)
  const raw = await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8")
  const rows = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.equal(rows.length, 2)
  assert.equal(new Set(rows.map((row) => row.requestId)).size, 2)
  const row = rows.find((item) => item.triggerId === "test-trigger")
  assert.deepEqual(row.tasks, ["entry", "dedupe"])
  assert.equal(row.uniqueDocumentCount, 3)
  assert.equal(row.pairCount, 2)
  assert.equal(row.queueDurationMs, result.queueDurationMs)
  assert.ok(row.executionDurationMs >= 100)
  assert.equal(row.promptChars, "仅总结这段中文文章。".length)
  assert.equal(row.usage, null)
  assert.ok(!raw.includes("仅总结这段中文文章。"))
})

test("direct OpenAI Responses mode does not launch the CLI and records validated output and usage", async (t) => {
  const f = await fixture('throw new Error("CLI must not run");')
  const calls: Array<{ url: string; init?: RequestInit }> = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return Response.json({
      status: "completed",
      output: [
        { type: "reasoning", summary: [] },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: '{"summary":"ok"}' }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } },
    })
  })
  const receipt: string[] = []
  const result = await f.run({
    qianwen: { provider: "openai-api", baseUrl: "https://api.openai.com/v1", apiKey: "fake-key" },
    command: "/not-a-real-cli",
    reasoningEffort: "high",
    surfaceReceipt: (r) => receipt.push(r.rawResponse ?? ""),
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, "https://api.openai.com/v1/responses")
  assert.equal(calls[0]!.init?.redirect, "error")
  const body = JSON.parse(String(calls[0]!.init?.body))
  assert.equal(body.store, false)
  assert.equal(body.reasoning.effort, "high")
  assert.deepEqual(body.tools, [])
  assert.deepEqual(body.text.format.schema, schema)
  assert.deepEqual(result.result, { summary: "ok" })
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 3, cachedInputTokens: 2 })
  assert.deepEqual(receipt, ['{"summary":"ok"}'])
  const ledger = await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8")
  assert.equal(JSON.parse(ledger).provider, "openai-api")
  assert.equal(JSON.parse(ledger).resultSource, "api")
  assert.doesNotMatch(ledger, /fake-key|仅总结这段中文文章|summary/)
})

test("direct API failures never retry or fall back to Codex and do not leak provider bodies", async (t) => {
  const f = await fixture('throw new Error("CLI must not run");')
  let count = 0
  t.mock.method(globalThis, "fetch", async () => {
    count++
    return Response.json({ error: { message: "PRIVATE_PROVIDER_ERROR" } }, { status: 429 })
  })
  await assert.rejects(
    f.run({ qianwen: { provider: "openai-api", apiKey: "fake-key" } }),
    hasCode("RATE_LIMIT"),
  )
  assert.equal(count, 1)
  assert.doesNotMatch(
    await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8"),
    /PRIVATE_PROVIDER_ERROR|fake-key/,
  )
})

test("direct API rejects incomplete or refused results and retains billed token counts", async (t) => {
  const f = await fixture('throw new Error("CLI must not run");')
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "refusal", refusal: "private-refusal" }],
        },
      ],
      usage: { input_tokens: 8, output_tokens: 2, input_tokens_details: { cached_tokens: 1 } },
    }),
  )
  await assert.rejects(
    f.run({ qianwen: { provider: "openai-api", apiKey: "fake-key" } }),
    (e: unknown) =>
      e instanceof CodexRunError && e.code === "INVALID_OUTPUT" && e.usage?.inputTokens === 8,
  )
  assert.doesNotMatch(
    await readFile(join(f.runtimeDir, "codex-usage.jsonl"), "utf8"),
    /private-refusal/,
  )
})
