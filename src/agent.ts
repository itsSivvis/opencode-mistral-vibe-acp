import { access, constants } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { homedir } from "node:os"
import { AcpConnection } from "./acp.js"
import { select, type Catalog } from "./catalog.js"
import { pickerModels } from "./picker.js"

/** Locate the vibe-acp executable. */
export async function locate(): Promise<string> {
  const explicit = process.env.OPENCODE_VIBE_ACP_PATH
  const candidates = explicit
    ? [explicit]
    : [
        ...(process.env.PATH ?? "").split(delimiter).map((path) => join(path, "vibe-acp")),
        join(homedir(), ".local/bin/vibe-acp"),
      ]
  for (const path of candidates) {
    if (
      await access(path, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return path
  }
  throw new Error(
    "The vibe-acp executable was not found. Install Mistral Vibe with uv tool install mistral-vibe==3.1.3, or set OPENCODE_VIBE_ACP_PATH.",
  )
}

export const cwd = () => process.env.OPENCODE_VIBE_ACP_CWD ?? process.cwd()

// OpenCode evaluates plugin files once per plugin instance, so plain module
// state would give every instance its own agent process (observed: four
// concurrent vibe-acp processes after one /connect). Hoist the shared
// connection and its refcount to globalThis instead: one process no matter
// how often the plugin was loaded, stopped only when the last instance goes.
type Store = { current?: { connection: AcpConnection; env: string }; starting?: Promise<AcpConnection>; refs: number }
const store: Store = ((globalThis as { __mistralVibeAcp?: Store }).__mistralVibeAcp ??= { refs: 0 })

/** Register a plugin instance using the shared agent connection. */
export function retain() {
  store.refs++
}

/** Unregister an instance; the process stops once the last one is gone. */
export function release() {
  if (--store.refs <= 0) {
    store.refs = 0
    shutdown()
  }
}

/**
 * The persistent agent connection. One `vibe-acp` process serves all sessions;
 * each model request creates a fresh ACP session inside it and closes it
 * afterwards. A crashed or environment-changed process is replaced on the next
 * call, so a broken connection never poisons later requests.
 */
export async function connect(signal: AbortSignal): Promise<AcpConnection> {
  // The actual functions belong to OpenCode. Don't offer a second shell or
  // filesystem inside Vibe, where permission requests would be denied.
  const childEnv = { ...process.env, VIBE_DISABLED_TOOLS: '["*"]' }
  const env = JSON.stringify(childEnv)
  if (store.current && store.current.connection.alive && store.current.env === env) return store.current.connection
  store.current?.connection.kill()
  store.current = undefined
  try {
    if (!store.starting) {
      store.starting = (async () => {
        const connection = new AcpConnection(await locate(), [], childEnv)
        await connection.start(signal)
        return connection
      })()
    }
    const connection = await store.starting
    store.current = { connection, env }
    return connection
  } finally {
    store.starting = undefined
  }
}

/** Stop the agent process, e.g. when the plugin is disposed or reloaded. */
export function shutdown() {
  store.current?.connection.kill()
  store.current = undefined
  store.starting = undefined
}

/**
 * Probe the agent: handshake plus one throwaway session whose config options
 * become the model inventory. No model call is made, so this works without
 * spending tokens.
 *
 * Thinking levels are per model (and only visible once the agent's active
 * model switched), so the probe walks every model and restores the original
 * active model afterwards: the selection persists in Vibe's user config and
 * must not leave the user's default behind.
 */
export async function probe(connection: AcpConnection, signal: AbortSignal): Promise<Catalog> {
  const initialize = connection.initializeResult
  if (!initialize) throw new Error("Mistral Vibe ACP was not initialized")
  const session = await connection.sessionNew(cwd(), signal)
  try {
    const options = select(session.configOptions, "model")
    const active = session.configOptions?.find((option) => option.id === "model")?.currentValue
    const models: Catalog["models"] = []
    for (const option of options) {
      const current = option.value === active
      const configOptions = current
        ? session.configOptions
        : (await connection.setConfig(session.sessionId, "model", option.value, signal)).configOptions
      models.push({
        id: option.value,
        name: option.name,
        description: option.description,
        thinking: select(configOptions, "thinking").map((level) => ({
          id: level.value,
          name: level.name,
        })),
      })
    }
    if (active !== undefined) {
      const last = models.at(-1)?.id
      if (last !== undefined && last !== active)
        await connection.setConfig(session.sessionId, "model", active, signal).catch(() => {})
    }
    return {
      type: "catalog" as const,
      agent: initialize.agentInfo,
      images: initialize.promptCapabilities.image,
      models: await pickerModels(models),
    }
  } finally {
    await connection.closeSession(session.sessionId).catch(() => {})
  }
}
