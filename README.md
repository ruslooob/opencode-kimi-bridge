## opencode-kimi-full

OpenCode plugin for Kimi For Coding subscription accounts. It uses the official Kimi device-flow OAuth and sends the same request fingerprint as `kimi-cli`.

The default entrypoint supports both OpenCode v2 (`setup`) and OpenCode v1 (`server`). The instructions below are for OpenCode v2.

### Features

- Adds **Kimi (subscription)** to `/login`.
- Uses the official global region: OAuth through `https://auth.kimi.ai` and Coding API through `https://api.kimi.ai/coding/v1`; API keys are not accepted.
- Registers every model returned by the account's `/coding/v1/models` discovery, including K3.1 Pro when available.
- Stores credentials in OpenCode's v2 credential store and refreshes them through OpenCode.
- Sends the Kimi CLI `User-Agent` and seven `X-Msh-*` headers.
- Discovers the account's wire model id, context length, and media capabilities from `/coding/v1/models`.
- Adds `prompt_cache_key`, `thinking`, and `reasoning_effort` to requests.
- Provides `/kimi:usage` for subscription usage.

### Requirements

- OpenCode v2.6.6 or newer for the v2 setup path.
- A Kimi account with an active Kimi For Coding subscription.

### Install this checkout

```sh
opencode plugin add "C:/Users/rm952/IdeaProjects/opencode-kimi-bridge"
```

If the published `opencode-kimi-full` package is already installed, remove it first so the same plugin is not loaded twice:

```sh
opencode plugin remove opencode-kimi-full
opencode plugin add "C:/Users/rm952/IdeaProjects/opencode-kimi-bridge"
```

A provider block is not required in `opencode.json` for v2. The plugin registers the provider and model itself.

### Log in

In the OpenCode TUI:

1. Run `/login`.
2. Select **Kimi (subscription)**.
3. Open the verification URL and approve the displayed device code.

The equivalent CLI command is:

```sh
opencode auth login kimi-for-coding-oauth --method kimi-subscription
```

After approval, choose any discovered model. For example, K3.1 Pro appears as `kimi-for-coding-oauth/k3.1-pro`; the default K2.8 entry remains `kimi-for-coding-oauth/kimi-for-coding`.

### Reasoning variants

Cycle variants with OpenCode's variant keybind. The default is Ctrl+T. Available variants and efforts come from each model's discovery metadata:

- For switchable reasoning models, `off` disables thinking and `auto` lets the server choose.
- Thinking-only models omit `off`; models without reasoning have no reasoning variants.
- Discovered effort levels enable thinking with the matching effort, and a discovered default effort is selected by default.
- Anthropic and Responses models use their native reasoning request fields instead of Chat Completions fields.

### Usage

Run `/kimi:usage` from the TUI command palette to show weekly and rolling-window subscription limits.

### Development

```sh
bun install
bunx tsc --noEmit
bunx tsc --noEmit --project tsconfig.tests.json
bun test
bun build --target=node --no-bundle src/index.ts
```

Contributor contracts and upstream-parity rules are documented in [AGENTS.md](./AGENTS.md).

### License

MIT.
