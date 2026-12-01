import { Model, Plugin, Provider } from "@opencode/plugin"
import { Schema } from "effect"
import { ID, PACKAGE, VibeAcpModel } from "./src/model.js"
import { EMPTY, Catalog } from "./src/catalog.js"
import { connect, probe, release, retain } from "./src/agent.js"

// Official Mistral API prices in USD per 1M tokens (mistral.ai/pricing, models.dev
// provider "mistral"). Vibe bills the workspace balance / abo credits at these
// rates for the models it lists under these aliases; unknown aliases report no
// cost rather than a guess.
const API_PRICES: Record<string, { input: number; output: number; cache: { read: number; write: number } }> = {
  "mistral-large-4-0": { input: 0.7, output: 2.1, cache: { read: 0.07, write: 0 } },
  "mistral-medium-latest": { input: 1.5, output: 7.5, cache: { read: 0.15, write: 0 } },
  "mistral-medium-3.5": { input: 1.5, output: 7.5, cache: { read: 0.15, write: 0 } },
  "zai-glm-5-3": { input: 1.4, output: 4.4, cache: { read: 0.14, write: 0 } },
  "zai-glm-5-3-flash": { input: 0.15, output: 0.5, cache: { read: 0.03, write: 0 } },
  "zai-glm-5-3-flash-vibe-free": { input: 0, output: 0, cache: { read: 0, write: 0 } },
  "deepseek-v4-1-flash-1017": { input: 0.3, output: 1.2, cache: { read: 0.007, write: 0 } },
}

const apiCost = (modelID: string): Model.Cost[] => {
  const price = API_PRICES[modelID]
  if (!price) return []
  return [
    Schema.decodeSync(Model.Cost)({
      input: price.input,
      output: price.output,
      cache: { read: price.cache.read, write: price.cache.write },
    }),
  ]
}

export default Plugin.define({
  id: "opencode.provider.mistral-vibe-acp",
  async setup(ctx) {
    if (ctx.location.workspaceID !== undefined) return
    retain()
    const id = Provider.ID.make(ID)
    const saved = Catalog.safeParse(await ctx.storage.get("catalog"))
    let catalog = saved.success ? saved.data : EMPTY
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(id),
          name: "Mistral Vibe (ACP)",
          package: `aisdk:${PACKAGE}`,
          canonical: Provider.ID.make("mistral"),
        },
        models: catalog.models.map((model) => {
          const defaults = Model.Info.default(id, Model.ID.make(model.id))
          return {
            ...defaults,
            limit: { ...defaults.limit, context: model.context ?? defaults.limit.context },
            // The bridge plugin may list the same model under the same display
            // name; the (ACP) suffix keeps the fallback identifiable in /models.
            name: `${model.name} (ACP)`,
            enabled: true,
            capabilities: {
              tools: true,
              input: catalog.images ? ["text", "image"] : ["text"],
              output: ["text"],
            },
            variants: model.thinking.map((option) => ({
              id: Model.VariantID.make(option.id),
              settings: { thinking: option.id },
            })),
            cost: apiCost(model.id),
          }
        }),
      })
    })
    await ctx.integration.transform((editor) => {
      editor.update(ID, (integration) => {
        integration.name = "Mistral Vibe (ACP)"
      })
      editor.method.update({
        integrationID: ID,
        method: { id: "vibe-login", type: "external", label: "Use Vibe login (vibe --setup)" },
      })
    })
    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        if (event.package !== PACKAGE) return
        event.sdk = { languageModel: (model: string) => new VibeAcpModel(model) }
      },
      { providerID: ID },
    )
    const abort = new AbortController()
    const refresh = async () => {
      const connection = await ctx.integration.connection.active(ID)
      if (!connection) return
      const problem = await connect(abort.signal)
        .then((agent) => probe(agent, abort.signal))
        .then(
          (probed) => {
            catalog = probed
            return undefined
          },
          (error: unknown) => (error instanceof Error ? error.message : "Mistral Vibe ACP could not be checked"),
        )
      if (abort.signal.aborted) return
      await ctx.storage.set("catalog", catalog)
      await ctx.provider.reload()
      await ctx.integration.connection.status({
        integrationID: ID,
        connection,
        status: problem ? { status: "needs_auth", message: problem } : undefined,
      })
    }
    const events = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["credential.switched"], signal: abort.signal })) {
        if (event.type === "credential.switched" && event.data.integrationID === ID) await refresh()
      }
    })().catch((error: unknown) => {
      if (!abort.signal.aborted)
        console.error("Mistral Vibe ACP refresh failed", error instanceof Error ? error.name : "Error")
    })
    await refresh()
    return async () => {
      abort.abort()
      release()
      await events
    }
  },
})
