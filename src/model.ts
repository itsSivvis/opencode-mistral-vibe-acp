import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { AcpConnection } from "./acp.js"
import { connect as open, cwd } from "./agent.js"
import { flatten } from "./flatten.js"

export const ID = "mistral-vibe-acp"
export const PACKAGE = "@opencode/vibe-acp-agent"

/**
 * One OpenCode model request = one fresh ACP session = one agent turn.
 *
 * The session is configured for the selected model alias and thinking level,
 * mode "ask" so every agent tool execution requires a permission this
 * transport always denies. OpenCode therefore stays the only harness; the ACP
 * agent degrades to a protocol-stable model transport.
 */
export class VibeAcpModel implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = ID
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    readonly connect: (signal: AbortSignal) => Promise<AcpConnection> = open,
  ) {}

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const result = await this.doStream(options)
    const reader = result.stream.getReader()
    const content: LanguageModelV3GenerateResult["content"] = []
    const blocks = new Map<string, { type: "text" | "reasoning"; text: string }>()
    let finish: Extract<LanguageModelV3StreamPart, { type: "finish" }> | undefined
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.type === "text-start" || value.type === "reasoning-start") {
        const block = { type: value.type === "text-start" ? ("text" as const) : ("reasoning" as const), text: "" }
        blocks.set(value.id, block)
        content.push(block)
      }
      if (value.type === "text-delta" || value.type === "reasoning-delta") blocks.get(value.id)!.text += value.delta
      if (value.type === "finish") finish = value
      if (value.type === "error") throw value.error
    }
    if (!finish) throw new Error("Vibe ACP did not finish its response")
    return { content, finishReason: finish.finishReason, usage: finish.usage, warnings: [] }
  }

  async doStream(options: LanguageModelV3CallOptions) {
    if (options.toolChoice?.type === "required" || options.toolChoice?.type === "tool")
      throw new Error("Vibe ACP does not support forced tool choice")
    if (options.responseFormat?.type === "json") throw new Error("Vibe ACP does not support structured output")
    if (options.tools?.some((tool) => tool.type === "provider"))
      throw new Error("Vibe ACP supports OpenCode function tools only")
    const thinking = options.providerOptions?.[ID]?.thinking as string | undefined
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    signal.throwIfAborted()
    let cancelled = false
    let task: Promise<void>
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        const seen = new Set<"text" | "reasoning">()
        const delta = (type: "text" | "reasoning", text: string) => {
          if (!text) return
          if (!seen.has(type)) controller.enqueue({ type: `${type}-start`, id: type })
          seen.add(type)
          controller.enqueue({ type: `${type}-delta`, id: type, delta: text })
        }
        controller.enqueue({
          type: "stream-start",
          warnings: [
            "tools",
            "toolChoice",
            "temperature",
            "topP",
            "topK",
            "seed",
            "stopSequences",
            "presencePenalty",
            "frequencyPenalty",
          ].flatMap((key) =>
            options[key as keyof LanguageModelV3CallOptions] === undefined
              ? []
              : [{ type: "unsupported" as const, feature: key }],
          ),
        })
        task = this.turn(options, thinking, delta, seen, controller, signal).catch((error: unknown) => {
          if (!cancelled) controller.error(error instanceof Error ? error : new Error("Vibe ACP request failed"))
        })
      },
      cancel: () => {
        cancelled = true
        abort.abort()
        return task!
      },
    })
    return { stream }
  }

  private async turn(
    options: LanguageModelV3CallOptions,
    thinking: string | undefined,
    delta: (type: "text" | "reasoning", text: string) => void,
    seen: Set<"text" | "reasoning">,
    controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>,
    signal: AbortSignal,
  ) {
    const connection = await this.connect(signal)
    const session = await connection.sessionNew(cwd(), signal)
    let settled = false
    try {
      await connection.setConfig(session.sessionId, "mode", "ask", signal)
      await connection.setConfig(session.sessionId, "model", this.modelId, signal)
      if (thinking) await connection.setConfig(session.sessionId, "thinking", thinking, signal)
      if (options.maxOutputTokens !== undefined)
        await connection.setConfig(session.sessionId, "max_tokens", String(options.maxOutputTokens), signal)
      // A stream cancel aborts the signal: tell the agent to stop the turn,
      // then let the prompt request settle (stopReason "cancelled").
      signal.addEventListener("abort", () => connection.cancel(session.sessionId).catch(() => {}), { once: true })
      const result = await connection.prompt(
        session.sessionId,
        flatten(options.prompt),
        (update) => {
          if (update.type === "text" || update.type === "reasoning") delta(update.type, update.text)
        },
        signal,
      )
      settled = true
      if (signal.aborted) return
      if (result.stopReason === "cancelled") throw new Error("Mistral Vibe cancelled the turn before responding")
      seen.forEach((type) => controller.enqueue({ type: `${type}-end`, id: type }))
      const usage = result.usage
      controller.enqueue({
        type: "finish",
        finishReason: {
          unified:
            result.stopReason === "end_turn"
              ? "stop"
              : result.stopReason === "max_tokens"
                ? "length"
                : result.stopReason === "refusal"
                  ? "content-filter"
                  : "stop",
          raw: result.stopReason,
        },
        usage: {
          inputTokens: {
            total: usage?.inputTokens ?? 0,
            noCache: Math.max(0, (usage?.inputTokens ?? 0) - (usage?.cachedReadTokens ?? 0)),
            cacheRead: usage?.cachedReadTokens ?? 0,
            cacheWrite: 0,
          },
          outputTokens: {
            total: usage?.outputTokens ?? 0,
            text: usage?.outputTokens ?? 0,
            reasoning: 0,
          },
        },
      })
      controller.close()
    } finally {
      // Cleanup must not consult the abort signal: an aborted turn still needs
      // its session cancelled and closed on the agent side.
      if (!settled) await connection.cancel(session.sessionId).catch(() => {})
      await connection.closeSession(session.sessionId).catch(() => {})
    }
  }
}
