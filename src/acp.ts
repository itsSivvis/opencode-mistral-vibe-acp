import { spawn, type ChildProcessByStdio } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"

/**
 * Minimal ACP (Agent Client Protocol v1) client over stdio.
 *
 * The wire format is line-delimited JSON-RPC 2.0 (as used by Mistral's `acp`
 * SDK): requests and notifications flow in both directions. Only the subset
 * needed to drive `vibe-acp` as a text-only model transport is implemented.
 */

export type ContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }

/** Session updates this transport surfaces to the model adapter. */
export type SessionUpdate = { type: "reasoning"; text: string } | { type: "text"; text: string } | { type: "notice" }

export type ConfigOption = {
  id: string
  currentValue?: string
  options: { value: string; name: string; description?: string }[]
}

export type SessionUsage = {
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cachedReadTokens?: number
}

export const STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const
export type StopReason = (typeof STOP_REASONS)[number]

type InitializeResult = {
  protocolVersion: number
  promptCapabilities: { image: boolean }
  agentInfo: { name: string; title: string; version: string }
}

type Reply = { result?: unknown; error?: { code: number; message: string } }

const PLUGIN_VERSION = "0.1.0"
const MAX_MESSAGE = 32 * 1024 * 1024

/** Methods the agent may call on the client; everything outside this list is rejected. */
const UNSUPPORTED_CLIENT_METHODS = new Set([
  "fs/read_text_file",
  "fs/write_text_file",
  "terminal/create",
  "terminal/output",
  "terminal/release",
  "terminal/wait_for_exit",
  "terminal/kill",
  "elicitation/create",
  "elicitation/complete",
  "mcp/connect",
  "mcp/message",
  "mcp/disconnect",
])

export class AcpConnection {
  private child: ChildProcessByStdio<Writable, Readable, null>
  private nextId = 1
  private pending = new Map<
    number,
    {
      method: string
      resolve: (value: unknown) => void
      reject: (error: Error) => void
      timer?: ReturnType<typeof setTimeout>
    }
  >()
  private buffer = ""
  private decoder = new StringDecoder("utf8")
  private gone: Error | undefined
  private listeners = new Map<string, (update: SessionUpdate) => void>()
  initializeResult: InitializeResult | undefined

  constructor(
    readonly command: string,
    readonly args: string[] = [],
    readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], env, windowsHide: true })
    this.child.on("error", (error) => this.fail(new Error(`Cannot start ${command}: ${error.message}`)))
    this.child.once("close", () => this.fail(new Error("Mistral Vibe ACP stopped before completing its response")))
    this.child.stdout.on("data", (data: Buffer) => {
      this.buffer += this.decoder.write(data)
      if (this.buffer.length > MAX_MESSAGE) return this.fail(new Error("Mistral Vibe ACP sent an oversized message"))
      const lines = this.buffer.split("\n")
      this.buffer = lines.pop()!
      for (const line of lines) this.receive(line)
    })
    this.child.stdin.on("error", () => {}) // Exit is reported through close.
  }

  get alive() {
    return this.child.exitCode === null && !this.child.killed && !this.gone
  }

  /** Start the process and perform the ACP initialize handshake. */
  async start(signal?: AbortSignal): Promise<InitializeResult> {
    const result = (await this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: {
          name: "opencode-mistral-vibe-acp",
          title: "OpenCode (Mistral Vibe ACP)",
          version: PLUGIN_VERSION,
        },
      },
      { timeout: 30_000, signal },
    )) as InitializeResult & { agentCapabilities?: unknown }
    if (typeof result?.protocolVersion !== "number" || !result.agentInfo)
      throw new Error("Mistral Vibe ACP returned an invalid initialize response")
    if (result.protocolVersion !== 1)
      throw new Error(`Mistral Vibe ACP speaks protocol version ${result.protocolVersion}, expected 1`)
    const capabilities = (result as { agentCapabilities?: { promptCapabilities?: { image?: boolean } } })
      .agentCapabilities
    this.initializeResult = {
      protocolVersion: result.protocolVersion,
      promptCapabilities: { image: capabilities?.promptCapabilities?.image === true },
      agentInfo: result.agentInfo,
    }
    return this.initializeResult
  }

  async sessionNew(cwd: string, signal?: AbortSignal) {
    const result = (await this.request("session/new", { cwd, mcpServers: [] }, { timeout: 60_000, signal })) as {
      sessionId: string
      configOptions?: ConfigOption[]
    }
    if (typeof result?.sessionId !== "string") throw new Error("Mistral Vibe ACP returned no session")
    return result
  }

  async setConfig(sessionId: string, configId: string, value: string, signal?: AbortSignal) {
    return (await this.request(
      "session/set_config_option",
      { sessionId, configId, value },
      { timeout: 30_000, signal },
    )) as { configOptions?: ConfigOption[] }
  }

  /**
   * Run one prompt turn in the session. `onUpdate` receives live text and
   * reasoning chunks; the returned promise settles when the turn ends.
   */
  async prompt(
    sessionId: string,
    prompt: ContentBlock[],
    onUpdate: (update: SessionUpdate) => void,
    signal?: AbortSignal,
  ): Promise<{ stopReason: StopReason; usage?: SessionUsage }> {
    this.listeners.set(sessionId, onUpdate)
    try {
      const result = (await this.request("session/prompt", { sessionId, prompt }, { signal })) as {
        stopReason?: string
        usage?: SessionUsage
      }
      const stopReason = STOP_REASONS.find((reason) => reason === result?.stopReason)
      if (!stopReason) throw new Error("Mistral Vibe ACP returned an invalid prompt response")
      return { stopReason, usage: result.usage }
    } finally {
      this.listeners.delete(sessionId)
    }
  }

  async cancel(sessionId: string, signal?: AbortSignal) {
    await this.request("session/cancel", { sessionId, reason: "client cancelled" }, { timeout: 30_000, signal })
  }

  async closeSession(sessionId: string, signal?: AbortSignal) {
    await this.request("session/close", { sessionId }, { timeout: 30_000, signal })
  }

  kill() {
    this.child.kill("SIGKILL")
  }

  private request(method: string, params: object, options: { timeout?: number; signal?: AbortSignal } = {}) {
    const { timeout, signal } = options
    signal?.throwIfAborted()
    if (!this.alive) throw this.gone ?? new Error("Mistral Vibe ACP is not running")
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      // Aborting one request must never kill the shared agent process: other
      // sessions may have turns in flight. The pending entry is rejected and
      // the agent's eventual reply is dropped; turn cleanup sends
      // session/cancel separately.
      const onAbort = () => entry.reject(new Error("Mistral Vibe ACP request aborted"))
      const onTimeout = () => entry.reject(new Error(`Mistral Vibe ACP did not answer ${method} in time`))
      const entry = {
        method,
        timer: timeout ? setTimeout(onTimeout, timeout) : undefined,
        resolve: (value: unknown) => {
          cleanup()
          resolve(value)
        },
        reject: (error: Error) => {
          cleanup()
          reject(error)
        },
      }
      if (entry.timer) entry.timer.unref?.()
      function cleanup() {
        clearTimeout(entry.timer)
        signal?.removeEventListener("abort", onAbort)
        pending.delete(id)
      }
      const pending = this.pending
      pending.set(id, entry)
      signal?.addEventListener("abort", onAbort, { once: true })
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    })
  }

  private receive(line: string) {
    const text = line.trim()
    if (!text) return
    let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } }
    try {
      message = JSON.parse(text)
    } catch {
      return this.fail(new Error("Mistral Vibe ACP sent a malformed message"))
    }
    if (typeof message.id === "number" && (message.result !== undefined || message.error !== undefined)) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      if (message.error) entry.reject(new Error(message.error.message || "Mistral Vibe ACP request failed"))
      else entry.resolve(message.result)
      return
    }
    if (typeof message.method === "string") {
      if (message.id === undefined) this.notification(message.method, message.params)
      else this.serverRequest(message.id, message.method, message.params)
    }
  }

  private notification(method: string, params: unknown) {
    if (method !== "session/update") return
    const parsed = params as { sessionId?: string; update?: { sessionUpdate?: string; content?: unknown } }
    const listener = parsed.sessionId ? this.listeners.get(parsed.sessionId) : undefined
    if (!listener) return
    const update = parsed.update
    if (update?.sessionUpdate === "agent_thought_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined
      if (content?.type === "text" && content.text) listener({ type: "reasoning", text: content.text })
    } else if (update?.sessionUpdate === "agent_message_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined
      if (content?.type === "text" && content.text) listener({ type: "text", text: content.text })
    } else if (update?.sessionUpdate) {
      listener({ type: "notice" })
    }
  }

  private serverRequest(id: number, method: string, params: unknown) {
    const send = (body: Reply) => this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n")
    if (method === "session/request_permission") {
      // This transport never lets the agent run tools: every request is denied
      // so OpenCode stays the only harness in charge of tool execution.
      send({ result: { outcome: { outcome: "cancelled" } } })
      return
    }
    if (UNSUPPORTED_CLIENT_METHODS.has(method)) {
      send({ error: { code: -32601, message: `${method} is not supported by the OpenCode ACP transport` } })
      return
    }
    const session = (params as { sessionId?: string } | undefined)?.sessionId
    if (method === "session/update" && session) {
      send({ error: { code: -32601, message: "session/update must be a notification" } })
      return
    }
    send({ error: { code: -32601, message: `Unknown method ${method}` } })
  }

  private fail(error: Error) {
    if (this.gone) return
    this.gone = error
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
    this.listeners.clear()
    this.buffer = ""
  }
}
