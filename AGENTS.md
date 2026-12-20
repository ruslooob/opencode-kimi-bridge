# AGENTS.md — working notes for coding agents (and humans)

Read this file before modifying the repository. User-facing install and usage documentation lives in `README.md`; contributor contracts stay here.

## Purpose

The plugin connects OpenCode to Kimi's `kimi-for-coding` endpoint through the official Kimi For Coding subscription OAuth flow. Request behavior must track `kimi-cli`: device-flow OAuth, Kimi fingerprint headers, model discovery, and request fields.

Static API keys and non-`kimi-for-coding` models are outside this plugin's scope.

This checkout uses the official **global** region pair from `research/kimi-code/packages/account/src/region.ts`: `https://auth.kimi.ai` for OAuth and `https://api.kimi.ai/coding/v1` for models, chat, and usage. Keep these hosts paired; the mainland China profile uses the corresponding `.com` hosts.

## Entrypoints and architecture

`src/index.ts` has exactly one export: a default object with `id`, v2 `setup`, and v1 `server`. Keep both implementations on their respective APIs. OpenCode v2 ignores `server`; OpenCode v1 ignores `setup`.

| File | Responsibility |
| --- | --- |
| `src/constants.ts` | Kimi CLI version, endpoints, client id, provider id, and model id. |
| `src/headers.ts` | Seven `X-Msh-*` / UA headers and persistent `~/.kimi/device_id`. |
| `src/oauth.ts` | Device-code start/poll, refresh-token exchange, and `/coding/v1/models` discovery. |
| `src/auth-store.ts` | Legacy v1 `auth.json` access. |
| `src/auth-refresh.ts` | Legacy v1 refresh locking and standalone usage-command fallback. |
| `src/index.ts` | Dual plugin entry, v2 integration/provider/request registration, and legacy v1 hooks. |
| `src/usage.ts` | Fetch and parse `/coding/v1/usages`. |
| `src/tui.tsx` | v2 TUI `/kimi:usage` command. |

### v2 data flow

1. `ctx.integration.transform` names the integration **Kimi (subscription)** and registers OAuth method `kimi-subscription`.
2. OpenCode persists successful OAuth callbacks in its credential store. Credentials use method id `kimi-subscription`; the complete model discovery list is stored with the credential.
3. `ctx.provider.transform` registers provider `kimi-for-coding-oauth` with integration binding, package `@opencode/ai/providers/openai-compatible`, and every discovered model. Each model's `modelID` preserves its Kimi wire id.
4. OpenCode resolves the active credential and refreshes expiring tokens through the integration's `refresh` callback. Its credential service serializes refreshes in-process and across processes.
5. The scoped `ctx.session.hook("http.request")` adds Kimi headers, discovers models when needed, and applies session/variant request fields.
6. `src/tui.tsx` reads the active v2 credential for `/kimi:usage`, with the legacy auth-store path as fallback.

The v1 `server` retains the previous `auth.loader`, `provider.models`, `chat.headers`, and `chat.params` implementation, including forced refresh and one retry after a 401. Do not accidentally route v2 through those v1 hooks.

## Contracts to preserve

1. **Mirror Kimi CLI headers.** `X-Msh-Version` and `User-Agent` track `KIMI_CLI_VERSION` in `src/constants.ts`. The UA prefix is `KimiCLI/`. Preserve the platform-specific device model, kernel os version, and ASCII normalization in `src/headers.ts`; entitlement checks reject mismatched fingerprints.
2. **Keep the device id stable.** `getDeviceId()` reads/writes `~/.kimi/device_id`, shared intentionally with `kimi-cli`. Never generate a new import-time UUID.
3. **Use subscription OAuth only.** Do not add API-key methods or read/write `~/.kimi/credentials/kimi-code.json`. OpenCode and Kimi CLI need independent refresh-token chains.
4. **Keep the dedicated provider id.** Use `kimi-for-coding-oauth`, not the models.dev API-key provider id `kimi-for-coding`. The model id remains `kimi-for-coding`.
5. **Use every discovered model and its wire id.** Preserve the server's order and ids. Register each v2 entry with `modelID` equal to the id returned by `/coding/v1/models`; the stable fallback alias is `kimi-for-coding`. The legacy v1 path keeps its single canonical-or-first selection. Discovery failure is non-fatal; cached models or the stable alias remain usable.
6. **Backfill model metadata.** For every discovered model, use its display name, context length, image input, and video input. Do not invent an output token limit from discovery data.
7. **Scope request changes to this provider and model.** Every v2 session hook uses `providerID`. Never add Kimi fields or headers to unrelated providers.
8. **Preserve effort mapping.** `off` disables thinking; `auto` omits both fields; `low`/`medium`/`high` enable thinking with the matching effort; the default enables thinking without explicit effort. The v1 path additionally clamps `xhigh` and `max` to `high`.
9. **Set `prompt_cache_key` per session.** It belongs only on Kimi requests and uses OpenCode's session id.
10. **Keep one default export.** Constants and helpers stay unexported from `src/index.ts`; `test/exports.test.ts` guards the module shape. The separate TUI entrypoint default-exports `TuiPlugin.define({ id, setup })`.

## Working on this repository

- TypeScript is strict with `noUncheckedIndexedAccess`; follow the existing small-function style and comment only non-obvious upstream parity decisions.
- Runtime dependencies are limited to OpenTUI. Keep `@opencode-ai/plugin` for v1 types and `@opencode/plugin` for v2 as peer/dev dependencies. Do not add further runtime dependencies.
- Do not introduce a build step; OpenCode loads TypeScript directly.
- `research/` contains read-only shallow upstream clones. Do not edit them.
- Tests are offline and mock `fetch`. Add checks to the existing file for the relevant source module rather than requiring real credentials.
- Do not add credential-sharing heuristics, alternate auth paths, or extra headers that Kimi CLI does not send.

## Verification

Offline:

```sh
bunx tsc --noEmit
bunx tsc --noEmit --project tsconfig.tests.json
bun build --target=node --no-bundle src/index.ts
bun test
```

Online with a real subscription account:

1. Install this checkout with `opencode plugin add /absolute/path/to/opencode-kimi-bridge`.
2. Run `/login`, select **Kimi (subscription)**, and complete device approval. The CLI equivalent is `opencode auth login kimi-for-coding-oauth --method kimi-subscription`.
3. Select a discovered model such as `kimi-for-coding-oauth/k3.1-pro` and send one turn.
4. Confirm reasoning renders correctly, a second turn uses the session cache, and `/kimi:usage` displays subscription limits.

When bumping `KIMI_CLI_VERSION`, refresh `research/kimi-cli`, compare its headers/OAuth implementation, update `src/constants.ts`, run offline checks, and repeat the online login/chat smoke test.
