import { access, constants } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { homedir } from "node:os"
import { AcpConnection } from "./acp.js"
import { select, type Catalog } from "./catalog.js"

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

let current: { connection: AcpConnection; env: string } | undefined
let starting: Promise<AcpConnection> | undefined

/**
 * The persistent agent connection. One `vibe-acp` process serves all sessions;
 * each model request creates a fresh ACP session inside it and closes it
 * afterwards. A crashed or environment-changed process is replaced on the next
 * call, so a broken connection never poisons later requests.
 */
export async function connect(signal: AbortSignal): Promise<AcpConnection> {
  const env = JSON.stringify(process.env)
  if (current && current.connection.alive && current.env === env) return current.connection
  current?.connection.kill()
  current = undefined
  try {
    if (!starting) {
      starting = (async () => {
        const connection = new AcpConnection(await locate())
        await connection.start(signal)
        return connection
      })()
    }
    const connection = await starting
    current = { connection, env }
    return connection
  } finally {
    starting = undefined
  }
}

/** Stop the agent process, e.g. when the plugin is disposed or reloaded. */
export function shutdown() {
  current?.connection.kill()
  current = undefined
}

/**
 * Probe the agent: handshake plus one throwaway session whose config options
 * become the model inventory. No model call is made, so this works without
 * spending tokens.
 */
export async function probe(connection: AcpConnection, signal: AbortSignal): Promise<Catalog> {
  const initialize = connection.initializeResult
  if (!initialize) throw new Error("Mistral Vibe ACP was not initialized")
  const session = await connection.sessionNew(cwd(), signal)
  try {
    const models = select(session.configOptions, "model").map((option) => ({
      id: option.value,
      name: option.name,
      description: option.description,
    }))
    const thinking = select(session.configOptions, "thinking").map((option) => ({
      id: option.value,
      name: option.name,
    }))
    return {
      type: "catalog" as const,
      agent: initialize.agentInfo,
      images: initialize.promptCapabilities.image,
      models,
      thinking,
    }
  } finally {
    await connection.closeSession(session.sessionId).catch(() => {})
  }
}
