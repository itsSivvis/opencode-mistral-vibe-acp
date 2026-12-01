# Mistral Vibe ACP for OpenCode V2

Community-maintained integration by [itsSivvis](https://github.com/itsSivvis).
Not an official Mistral or OpenCode plugin.

Adds **Mistral Vibe** to `/connect` through the official **Agent Client
Protocol** instead of Vibe's internal Python APIs. This is the protocol-stable
fallback companion to
[opencode-mistral-vibe](https://github.com/itsSivvis/opencode-mistral-vibe):
use the main plugin for native model transport, and this one when a Vibe
update breaks the Python bridge — or alongside it, as a second provider.

Requires OpenCode 2.2.5+ and **mistral-vibe 3.1.x** (the `vibe-acp` agent) on
the OpenCode server host.

## Install

On the machine running the OpenCode server:

```sh
uv tool install mistral-vibe==3.1.3
vibe --setup
opencode plugin add github:itsSivvis/opencode-mistral-vibe-acp
```

Alternatively, add the GitHub package to your global
`~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:itsSivvis/opencode-mistral-vibe-acp"],
}
```

Then `/connect` → **Mistral Vibe (ACP)** → **Use Vibe login**, and select a
model in `/models`, for example `mistral-vibe-acp/mistral-medium-3.5#high`.
Every display name carries an **(ACP)** suffix so the fallback stays
distinguishable from the bridge plugin's models. Reconnect to refresh the
inventory after changing Vibe's user model configuration. `/reload` reloads
the plugin configuration.

When ACP advertises multiple models with the same name, the picker includes the context window, e.g. `1M ctx` or `256K ctx`. Sizes come from Vibe's local `model_catalog_cache.json`. If the size is unavailable or identical, the picker includes the model ID so the entries remain distinguishable.

The provider also reports each known context size as OpenCode's numeric model limit, including for uniquely named models. OpenCode uses this limit for its context meter and automatic compaction. Vibe's own compaction threshold is separate and can be lower than the model's maximum.

### Model discovery and refresh

The ACP agent exposes its model inventory as a session config option. By
default that is only the model in Vibe's user configuration; set

```toml
experimental_enable_model_catalog = true
```

in `~/.vibe/config.toml` to have the agent load Vibe's curated online catalog
(cached per account), which contributes the full Mistral-hosted lineup
including third-party models like DeepSeek V4.1 Flash.

The plugin reads the inventory with a throwaway session when the connection
loads, reloads or reconnects — no model call is made, so probing is free.
Thinking levels differ per model and are only visible once the agent's active
model switched, so the probe walks every model and restores the user's active
model afterwards: a model selection persists in Vibe's user configuration, and
the probe must not leave a different default behind. The same applies at
request time — selecting an ACP model changes Vibe's global default model,
which is inherent to `vibe-acp`'s config option mechanism.

## Architecture

The plugin spawns `vibe-acp` (ACP v1, JSON-RPC over stdio) and keeps one
persistent agent process. Every OpenCode model request:

1. creates a fresh ACP session in that process,
2. configures mode **ask**, the selected **model** alias, the **thinking**
   level and optional **max_tokens**,
3. sends the flattened conversation and available OpenCode function schemas as one prompt,
4. streams `agent_thought_chunk` / `agent_message_chunk` updates back to
   OpenCode live, and
5. closes the session.

OpenCode stays the only harness in charge:

- **OpenCode executes the requested functions** with its normal permission checks. The model can end its answer with a turn-specific marker followed by a JSON list of calls. Any introductory text streams normally, even if the marker directly follows the last sentence. The adapter converts the complete list into AI SDK tool calls; OpenCode sends their results in the next turn.
- The plugin starts its ACP child with `VIBE_DISABLED_TOOLS=["*"]` and denies all `session/request_permission` requests from Vibe. OpenCode tools still use OpenCode's normal permissions. The standalone Vibe CLI configuration is unchanged.
- Client-side capabilities (filesystem, terminal, elicitation, MCP) are not
  offered.
- Credentials are resolved by Vibe inside the agent process; the plugin never
  sees tokens.
- A stream cancel or abort cancels just the affected ACP session; the shared
  agent process survives and serves the next request.

## Why a separate plugin?

The direct bridge of [opencode-mistral-vibe](https://github.com/itsSivvis/opencode-mistral-vibe)
uses **internal, unversioned** Python interfaces of `mistral-vibe` — fast and
native, but it must be re-verified on every Vibe release. ACP is a **public,
versioned protocol**; as long as `vibe-acp` speaks protocol version 1, this
fallback keeps working. The trade-offs:

- Function calls use a reply format inside ACP text, not native ACP `tool_call` notifications. Incomplete turns never dispatch calls.
- If a complete request contains invalid JSON, an unavailable function name or a malformed argument object, the adapter asks for a correction in the same ACP session. It also recognizes the old `[Assistant tool call …]` transcript syntax and a misspelled `OPEN_CODE_CALLS_…` marker for the current turn. There are at most two extra model turns; on the last attempt it asks for just the first needed call. No part of a rejected batch executes. Persistent format failures are reported to OpenCode.
- The ACP agent wraps the model in Vibe's own harness and system prompt, so
  responses follow Vibe's product behavior, not OpenCode's system prompt
  verbatim.
- One fresh session per request adds a few seconds of latency compared to the
  bridge's pre-warmed Python worker.

## Paths

- `OPENCODE_VIBE_ACP_PATH`: path to `vibe-acp` (otherwise PATH, then
  `~/.local/bin/vibe-acp`).
- `OPENCODE_VIBE_ACP_CWD`: working directory for ACP sessions (otherwise the
  OpenCode server's `process.cwd()`).
- `VIBE_HOME`: honored by Vibe for user configuration and authentication.

Set these in the **server's environment**, not just the terminal client.

## Scope and limitations

- Local-server integration; not registered in remote workspaces.
- Text and reasoning streaming, image input, token and cache-read usage.
- OpenCode function tools and auto, none, required or named tool choice are supported. No provider-defined tools or structured output; other
  sampling settings produce stream warnings. PDF/audio input is not supported.
- Only Vibe's Mistral-hosted models as offered by `vibe-acp` (typically the
  Vibe default configuration); the model catalog is not curated.
- Credential presence is not probed: a missing login surfaces as an error on
  the first model request. Run `vibe --setup` and reconnect.
- Pricing is not inferred: a Vibe credential can be subscription-backed or
  metered. Blank cost in OpenCode does **not** mean free usage.

## Verification

For local development, clone this repository and install dependencies with
[Bun](https://bun.sh/) 1.4.4:

```sh
git clone https://github.com/itsSivvis/opencode-mistral-vibe-acp.git
cd opencode-mistral-vibe-acp
bun install --frozen-lockfile
bun run test
bun typecheck
```

The tests run against a wire-accurate ACP mock agent
(`test/mock-agent.ts`): handshake, discovery, streaming, permission denial,
cancellation, agent crash recovery and usage mapping. No Vibe installation or
tokens are required.

Opt-in checks against a real installed `vibe-acp`:

```sh
bun run test/smoke-real.ts   # handshake + probe session, no model call, free
bun run test/live-real.ts    # one tiny real model call, costs tokens
bun run test/live-tools.ts <model-alias>  # result round trip, then two fresh tool calls with history
```

To load a development checkout, put its absolute directory path in `plugins`
instead of the GitHub package.

## License

[MIT](LICENSE). Vibe is installed separately and remains subject to its own
license and service terms.

Sources: [Agent Client Protocol](https://agentclientprotocol.com/),
[OpenCode plugin API](https://opencode.ai/v2/docs/build/plugins/server/),
[Mistral Vibe](https://github.com/mistralai/mistral-vibe).
