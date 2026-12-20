import type { Plugin, PluginModule } from "@opencode-ai/plugin"
import { Credential, Integration, Model, Plugin as PluginV2, Provider } from "@opencode/plugin"
import { isAuthExpiring, refreshAuthWithLock } from "./auth-refresh.ts"
import { isOAuthAuth, readAuth, type OAuthAuth } from "./auth-store.ts"
import { API_BASE_URL, MODEL_ID, PROVIDER_ID } from "./constants.ts"
import { kimiHeaders } from "./headers.ts"
import { type KimiModelInfo, listModels, pollDeviceToken, refreshToken, startDeviceAuth } from "./oauth.ts"

// This module has exactly ONE export: the default dual-version definition.
// OpenCode v2 calls setup(); OpenCode v1 calls server(). Keep constants and
// helpers unexported so both loaders see the same stable module shape.

type ModelDiscovery = {
  model_id?: string
  context_length?: number
  model_display?: string
  supports_image_in?: boolean
  supports_video_in?: boolean
}

type ThinkingType = "enabled" | "disabled"

type KimiBodyFields = {
  prompt_cache_key?: string
  thinking?: { type: ThinkingType }
  reasoning_effort?: string
}

type ModelWithDiscoveryMetadata = {
  name?: string
  attachment?: boolean
  limit?: {
    context?: number
  }
  modalities?: {
    input?: string[]
    output?: string[]
  }
  capabilities?: {
    attachment?: boolean
    input?: {
      image?: boolean
    }
  }
}

type KimiHookInput = {
  sessionID: string
  model: {
    providerID: string
    id: string
    options?: Record<string, unknown>
    variants?: Record<string, Record<string, unknown>>
  }
  message: {
    model: {
      variant?: string
    }
  }
}

const INTERNAL_PROMPT_CACHE_KEY_HEADER = "x-opencode-kimi-prompt-cache-key"
const INTERNAL_REASONING_EFFORT_HEADER = "x-opencode-kimi-reasoning-effort"
const INTERNAL_THINKING_TYPE_HEADER = "x-opencode-kimi-thinking-type"
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  return value as Record<string, unknown>
}

function asThinking(value: unknown): KimiBodyFields["thinking"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const type = (value as { type?: unknown }).type
  if (type !== "enabled" && type !== "disabled") return
  return { type }
}

function pickEffort(options: Record<string, unknown> | undefined) {
  const effort = options?.reasoning_effort ?? options?.reasoningEffort
  return typeof effort === "string" ? effort : undefined
}

// kimi-cli clamps xhigh/max to "high" (research/kimi-cli/packages/kosong/
// src/kosong/chat_provider/kimi.py, Kimi.with_thinking). Other providers
// support higher tiers but Kimi's backend does not.
function clampEffort(effort: string): string {
  if (effort === "xhigh" || effort === "max") return "high"
  return effort
}

function resolveKimiBodyFields(input: KimiHookInput): KimiBodyFields | undefined {
  if (input.model.providerID !== PROVIDER_ID) return
  if (input.model.id !== MODEL_ID) return

  const modelOptions = asRecord(input.model.options)
  const variantOptions = input.message.model.variant
    ? asRecord(input.model.variants?.[input.message.model.variant])
    : undefined

  const fields: KimiBodyFields = { prompt_cache_key: input.sessionID }
  const thinking = asThinking(variantOptions?.thinking) ?? asThinking(modelOptions?.thinking)
  const rawEffort = pickEffort(variantOptions) ?? pickEffort(modelOptions)
  const effort = rawEffort ? clampEffort(rawEffort) : undefined

  if (effort === "auto") return fields
  if (effort === "off") {
    fields.thinking = { type: "disabled" }
    return fields
  }
  if (effort) fields.reasoning_effort = effort
  fields.thinking = thinking ?? { type: "enabled" }
  return fields
}

function applyKimiBodyFields(target: Record<string, unknown>, fields: KimiBodyFields) {
  target.prompt_cache_key = fields.prompt_cache_key
  if (fields.reasoning_effort) {
    target.reasoning_effort = fields.reasoning_effort
  } else {
    delete target.reasoning_effort
  }
  delete target.reasoningEffort
  if (fields.thinking) {
    target.thinking = fields.thinking
    return
  }
  delete target.thinking
}

function consumeInternalKimiBodyFields(headers: Headers): KimiBodyFields {
  const fields: KimiBodyFields = {}
  const promptCacheKey = headers.get(INTERNAL_PROMPT_CACHE_KEY_HEADER)
  if (promptCacheKey) fields.prompt_cache_key = promptCacheKey
  const reasoningEffort = headers.get(INTERNAL_REASONING_EFFORT_HEADER)
  if (reasoningEffort) fields.reasoning_effort = reasoningEffort
  const thinkingType = headers.get(INTERNAL_THINKING_TYPE_HEADER)
  if (thinkingType === "enabled" || thinkingType === "disabled") {
    fields.thinking = { type: thinkingType }
  }
  headers.delete(INTERNAL_PROMPT_CACHE_KEY_HEADER)
  headers.delete(INTERNAL_REASONING_EFFORT_HEADER)
  headers.delete(INTERNAL_THINKING_TYPE_HEADER)
  return fields
}

function hasKimiBodyFields(fields: KimiBodyFields) {
  return Boolean(fields.prompt_cache_key || fields.reasoning_effort || fields.thinking)
}

function pickModelInfo(models: KimiModelInfo[]): ModelDiscovery {
  const picked = models.find((m) => m.id === MODEL_ID) ?? models[0]
  if (!picked) return {}
  return {
    model_id: picked.id,
    context_length: picked.context_length,
    model_display: picked.display_name,
    supports_image_in: picked.supports_image_in,
    supports_video_in: picked.supports_video_in,
  }
}

function withDiscoveredContext<T extends ModelWithDiscoveryMetadata>(model: T, contextLength: number | undefined): T {
  if (!contextLength || contextLength <= 0) return model
  if ((model.limit?.context ?? 0) > 0) return model
  return {
    ...model,
    limit: {
      ...model.limit,
      context: contextLength,
    },
  }
}

function withDiscoveredDisplayName<T extends ModelWithDiscoveryMetadata>(model: T, displayName: string | undefined): T {
  if (!displayName || model.name === displayName) return model
  return {
    ...model,
    name: displayName,
  }
}

function sameStrings(left: string[] | undefined, right: string[] | undefined) {
  if (left === right) return true
  if (!left || !right) return false
  if (left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

function uniqueStrings(values: string[]) {
  return [...new Set(values)]
}

function withDiscoveredMediaInput<T extends ModelWithDiscoveryMetadata>(
  model: T,
  supportsImageIn: boolean | undefined,
  supportsVideoIn: boolean | undefined,
): T {
  if (supportsImageIn === undefined && supportsVideoIn === undefined) return model

  let changed = false
  let nextAttachment = model.attachment
  let nextModalities = model.modalities
  let nextCapabilities = model.capabilities

  if (supportsImageIn && model.attachment !== true) {
    nextAttachment = true
    changed = true
  }

  const currentInputModalities = model.modalities?.input
  const currentOutputModalities = model.modalities?.output
  const shouldPatchModalities =
    supportsImageIn || supportsVideoIn ||
    currentInputModalities?.includes("image") === true ||
    currentInputModalities?.includes("video") === true
  if (shouldPatchModalities) {
    const nextInputModalities = uniqueStrings([
      "text",
      ...(currentInputModalities ?? []),
      ...(supportsImageIn ? ["image"] : []),
      ...(supportsVideoIn ? ["video"] : []),
    ])
      .filter((value) => value !== "image" || supportsImageIn)
      .filter((value) => value !== "video" || supportsVideoIn)
    const nextOutputModalities = uniqueStrings(["text", ...(currentOutputModalities ?? [])])
    if (
      !sameStrings(currentInputModalities, nextInputModalities) ||
      !sameStrings(currentOutputModalities, nextOutputModalities)
    ) {
      nextModalities = {
        ...model.modalities,
        input: nextInputModalities,
        output: nextOutputModalities,
      }
      changed = true
    }
  }

  const currentCapabilityImage = model.capabilities?.input?.image
  const currentCapabilityAttachment = model.capabilities?.attachment
  if (currentCapabilityImage !== undefined && currentCapabilityImage !== supportsImageIn) {
    nextCapabilities = {
      ...nextCapabilities,
      input: {
        ...nextCapabilities?.input,
        image: supportsImageIn,
      },
    }
    changed = true
  }
  if (supportsImageIn && currentCapabilityAttachment !== undefined && currentCapabilityAttachment !== true) {
    nextCapabilities = {
      ...nextCapabilities,
      attachment: true,
    }
    changed = true
  }

  if (!changed) return model
  return {
    ...model,
    ...(nextAttachment === undefined ? {} : { attachment: nextAttachment }),
    ...(nextModalities ? { modalities: nextModalities } : {}),
    ...(nextCapabilities ? { capabilities: nextCapabilities } : {}),
  }
}

function applyDiscoveryToModels<T extends Record<string, ModelWithDiscoveryMetadata>>(models: T, discovery: ModelDiscovery): T {
  const current = models[MODEL_ID]
  if (!current) return models
  const next = withDiscoveredMediaInput(
    withDiscoveredContext(withDiscoveredDisplayName(current, discovery.model_display), discovery.context_length),
    discovery.supports_image_in,
    discovery.supports_video_in,
  )
  if (next === current) return models
  return {
    ...models,
    [MODEL_ID]: next,
  }
}

function buildConfigBlock(info: { model_id: string; display?: string; supports_image_in?: boolean; supports_video_in?: boolean }) {
  const name = info.display ?? "Kimi For Coding"
  // The opencode-side model key is always MODEL_ID ("kimi-for-coding"); the
  // plugin rewrites the wire `model` body field to `info.model_id` inside
  // `loader.fetch`. This way users paste identical config even if the
  // server reports a different wire slug for their account.
  //
  // Intentionally omit `limit`: opencode's config schema requires
  // `limit.output` whenever a `limit` object is present, but Kimi's
  // `/coding/v1/models` discovery only tells us `context_length`. The
  // provider.models hook backfills `limit.context` at runtime.
  const modelConfig: Record<string, unknown> = {
    name,
    reasoning: true,
    options: {},
    variants: {
      off: { reasoning_effort: "off" },
      auto: { reasoning_effort: "auto" },
      low: { reasoning_effort: "low" },
      medium: { reasoning_effort: "medium" },
      high: { reasoning_effort: "high" },
    },
  }
  if (info.supports_image_in) {
    // opencode's provider transform gates image parts on model metadata
    // before the request reaches our loader. Mirror Kimi's discovered
    // capability here so pasted images survive into the upstream SDK.
    modelConfig.attachment = true
    const inputModalities = ["text", "image"]
    if (info.supports_video_in) inputModalities.push("video")
    modelConfig.modalities = {
      input: inputModalities,
      output: ["text"],
    }
  }

  return JSON.stringify(
    {
      provider: {
        [PROVIDER_ID]: {
          npm: "@ai-sdk/openai-compatible",
          name: "Kimi For Coding (OAuth)",
          options: { baseURL: API_BASE_URL },
          models: {
            [MODEL_ID]: modelConfig,
          },
        },
      },
    },
    null,
    2,
  )
}

/**
 * Legacy v1 plugin entry point.
 *
 * Responsibilities, in order of execution:
 *   1. `auth`    — register device-flow OAuth login under the
 *                  `kimi-for-coding-oauth` provider id. opencode persists the returned tokens in its
 *                  own auth.json; the plugin also live-reads that file so
 *                  workspace auth snapshots do not strand stale refresh
 *                  tokens.
 *   2. `loader`  — runs every time opencode instantiates the provider. Returns
 *                  a custom `fetch` that (a) refreshes the access token when
 *                  it is about to expire, (b) injects the seven X-Msh-* / UA
 *                  headers on every upstream call (models list, chat, etc.),
 *                  (c) lazily discovers the current wire model id from
 *                  `GET /coding/v1/models`, and (d) retries once with a forced
 *                  refresh on 401.
 *   3. `provider.models` — discovers `context_length` / `display_name` early
 *                  enough to patch opencode's runtime model metadata when the
 *                  user's config still has the default placeholder values.
 *   4. `chat.headers` — computes the Kimi-specific request body fields the
 *                  model actually needs (`thinking.type`,
 *                  `reasoning_effort`, `prompt_cache_key`) and passes them to
 *                  `loader.fetch` via private headers.
 *   5. `chat.params` — mirrors the same fields into `output.options` for
 *                  forward-compat if opencode fixes its current
 *                  openai-compatible providerOptions namespace mismatch.
 */
const plugin: Plugin = async ({ client }) => {
  // --- helpers ---------------------------------------------------------------

  let cachedDiscovery: ModelDiscovery = {}
  let refreshPromise: Promise<OAuthAuth> | undefined

  const syncProcessAuthContent = (auth: OAuthAuth) => {
    if (!process.env.OPENCODE_AUTH_CONTENT) return
    try {
      const parsed = JSON.parse(process.env.OPENCODE_AUTH_CONTENT) as Record<string, unknown>
      delete parsed[`${PROVIDER_ID}/`]
      parsed[PROVIDER_ID] = auth
      process.env.OPENCODE_AUTH_CONTENT = JSON.stringify(parsed)
    } catch {}
  }

  const persistAuth = async (auth: OAuthAuth) => {
    await client.auth.set({ path: { id: PROVIDER_ID }, body: auth })
    syncProcessAuthContent(auth)
  }

  const rememberDiscovery = (discovery: ModelDiscovery) => {
    if (discovery.model_id) cachedDiscovery = discovery
    return cachedDiscovery
  }

  const readLiveAuth = async () => {
    const auth = await readAuth()
    if (auth) syncProcessAuthContent(auth)
    return auth
  }

  const readCurrentAuth = async (readAuth?: () => Promise<unknown>) => {
    const live = await readLiveAuth()
    if (live) return live
    if (!readAuth) return
    const current = await readAuth()
    if (!isOAuthAuth(current)) return
    syncProcessAuthContent(current)
    return current
  }

  const refreshAuth = async (auth: OAuthAuth, force = false) => {
    // opencode can ask both `provider.models` and `loader.fetch` to refresh
    // around the same time, including from separate workspace processes that
    // only inherited a stale `OPENCODE_AUTH_CONTENT` snapshot. Serialize
    // refreshes through a lock and re-read opencode's live auth store before
    // spending the refresh token.
    if (refreshPromise) return refreshPromise
    refreshPromise = (async () => {
      try {
        return await refreshAuthWithLock(auth, {
          force,
          readLatest: readLiveAuth,
          persist: persistAuth,
        })
      } finally {
        refreshPromise = undefined
      }
    })()
    return refreshPromise
  }

  // --- return hooks ----------------------------------------------------------

  return {
    provider: {
      id: PROVIDER_ID,
      models: async (provider, ctx) => {
        if (!isOAuthAuth(ctx.auth)) return provider.models

        const discover = async (auth: OAuthAuth) =>
          applyDiscoveryToModels(provider.models, rememberDiscovery(pickModelInfo(await listModels(auth.access))))

        const current = (await readCurrentAuth()) ?? ctx.auth
        let auth = current
        try {
          if (isAuthExpiring(auth)) auth = await refreshAuth(auth)
          return await discover(auth)
        } catch (error) {
          if (auth !== current || (error as { status?: number }).status !== 401) return provider.models
        }

        try {
          return await discover(await refreshAuth(current, true))
        } catch {
          return provider.models
        }
      },
    },
    auth: {
      provider: PROVIDER_ID,

      /**
       * Called every time opencode creates an `@ai-sdk/openai-compatible`
       * instance for this provider. We inject a `fetch` that owns all auth
       * and header concerns so no other hook has to worry about them.
       *
       * `readAuth` comes from opencode: it returns the currently persisted
       * credentials for this provider id. opencode workspace processes may
       * hydrate that from a stale `OPENCODE_AUTH_CONTENT` snapshot, so the
       * loader prefers the live auth.json entry on disk and only falls back to
       * `readAuth` when the file is absent. Writes still go through
       * `client.auth.set`.
       */
      loader: async (readAuth) => {
        let discovery: ModelDiscovery = cachedDiscovery

        const discoverModelInfo = async (access: string): Promise<ModelDiscovery> => {
          // opencode's SDK auth schema only persists the standard oauth fields
          // (`refresh`/`access`/`expires`) on `client.auth.set`, so discovery
          // cannot live durably in auth.json across refresh writes. Cache it in
          // this loader instance instead, and repopulate lazily on startup.
          discovery = rememberDiscovery(pickModelInfo(await listModels(access)))
          return discovery
        }

        const ensureDiscovered = async (auth: OAuthAuth & Partial<ModelDiscovery>) => {
          if (!discovery.model_id && auth.model_id) {
            discovery = {
              model_id: auth.model_id,
              context_length: auth.context_length,
              model_display: auth.model_display,
            }
            cachedDiscovery = discovery
          }
          if (discovery.model_id) return { ...auth, ...discovery }
          try {
            return { ...auth, ...(await discoverModelInfo(auth.access)) }
          } catch {
            return { ...auth, ...discovery }
          }
        }

        const ensureFresh = async (force = false): Promise<OAuthAuth & ModelDiscovery> => {
          const current = (await readCurrentAuth(readAuth)) as (OAuthAuth & Partial<ModelDiscovery>) | undefined
          if (!current || current.type !== "oauth")
            throw new Error(
              "kimi-for-coding-oauth: not logged in — run `opencode auth login kimi-for-coding-oauth`",
            )
          if (!force && !isAuthExpiring(current)) return ensureDiscovered(current)
          const next = await refreshAuth(current, force)
          // kimi-cli re-runs `refresh_managed_models` on every successful
          // refresh — we mirror that so entitlement or display-name changes
          // are picked up without a full re-login. Failures here must not
          // block the refresh: a
          // warm in-memory discovery still works for the common case, and
          // the request-path 401 retry will flush a broken access token.
          try {
            await discoverModelInfo(next.access)
          } catch {
            /* keep previous discovery */
          }
          return { ...next, ...discovery }
        }

        return {
          // We own the Authorization header entirely, but opencode still
          // requires a truthy apiKey to wire things up; use a sentinel.
          apiKey: "kimi-for-coding-oauth",
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const doRequest = async (auth: OAuthAuth & ModelDiscovery) => {
              const headers = new Headers(input instanceof Request ? input.headers : undefined)
              new Headers(init?.headers).forEach((value, key) => {
                headers.set(key, value)
              })
              // opencode currently namespaces providerOptions for
              // @ai-sdk/openai-compatible under the provider id, while the SDK
              // reads them back under the human provider name. Carry Kimi-only
              // body fields through private headers instead so the wire request
              // stays correct regardless of that upstream mismatch.
              const kimiBodyFields = consumeInternalKimiBodyFields(headers)
              // Strip anything the upstream SDK put on. Our values win.
              headers.delete("authorization")
              headers.delete("Authorization")
              for (const [k, v] of Object.entries(kimiHeaders())) headers.set(k, v)
              headers.set("Authorization", `Bearer ${auth.access}`)

              // Rewrite the wire `model` to the server-discovered id.
              // opencode bakes the model id into the LanguageModel instance
              // at provider-init time (via `provider.chatModel(modelId)`),
              // so `chat.params` cannot change it. We rewrite the JSON
              // body here instead. Only touches requests where:
              //   - we have a discovered id that differs from what opencode
              //     sent (otherwise leave the body untouched),
              //   - the body is JSON with a string `model` field equal to
              //     our opencode-side placeholder MODEL_ID.
              // This way `input.model.id` stays `kimi-for-coding` in
              // opencode's UI/config, while Moonshot sees whatever its
              // /models endpoint says for this account (for example a
              // non-default slug). Mirrors kimi-cli's behavior — it always sends
              // exactly the id it got back from `/models`.
              let newInit = init
              const targetModel = auth.model_id
              const originalBody =
                typeof init?.body === "string"
                  ? init.body
                  : input instanceof Request && init?.body === undefined
                    ? await input
                        .clone()
                        .text()
                        .catch(() => undefined)
                    : undefined
              if (((targetModel && targetModel !== MODEL_ID) || hasKimiBodyFields(kimiBodyFields)) && originalBody) {
                try {
                  const parsed = JSON.parse(originalBody)
                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    if (targetModel && targetModel !== MODEL_ID && parsed.model === MODEL_ID) {
                      parsed.model = targetModel
                    }
                    if (hasKimiBodyFields(kimiBodyFields)) {
                      applyKimiBodyFields(parsed as Record<string, unknown>, kimiBodyFields)
                    }
                    newInit = { ...init, body: JSON.stringify(parsed) }
                  }
                } catch {
                  /* non-JSON body, e.g. multipart — leave alone */
                }
              }

              return fetch(input, { ...newInit, headers })
            }

            let auth = await ensureFresh()
            let res = await doRequest(auth)
            if (res.status === 401) {
              // Token might have been invalidated server-side before its
              // nominal expiry. Force a refresh and retry exactly once.
              auth = await ensureFresh(true)
              res = await doRequest(auth)
            }
            return res
          },
        }
      },

      methods: [
        {
          type: "oauth",
          label: "Kimi Code (device flow)",
          authorize: async () => {
            const device = await startDeviceAuth()
            const url = device.verification_uri_complete ?? device.verification_uri
            return {
              url,
              instructions: `Open the URL above and approve code ${device.user_code}. This window will continue automatically.`,
              method: "auto",
              callback: async () => {
                try {
                  const tokens = await pollDeviceToken(device)
                  // Discover the account's real model entitlement right
                  // after approval (mirrors kimi-cli's login flow).
                  // Failures here degrade gracefully — the plugin still
                  // works; users just don't see the config-block hint and
                  // the loader will re-attempt discovery before the first
                  // model-rewrite that needs it.
                  try {
                    const discovered = pickModelInfo(await listModels(tokens.access_token))
                    if (discovered.model_id) {
                      // Print a ready-to-paste config block. opencode shows
                      // this next to the "Authorized" message.
                      const block = buildConfigBlock({
                        model_id: discovered.model_id,
                        display: discovered.model_display,
                        supports_image_in: discovered.supports_image_in,
                        supports_video_in: discovered.supports_video_in,
                      })
                      console.log(
                        `\n✓ Authorized for Kimi For Coding (model: ${discovered.model_id}${
                          discovered.context_length ? `, context ${discovered.context_length}` : ""
                        })\n\nAdd this to your opencode config (~/.config/opencode/opencode.json) if you haven't already:\n\n${block}\n`,
                      )
                    }
                  } catch {
                    /* non-fatal */
                  }
                  return {
                    type: "success",
                    refresh: tokens.refresh_token,
                    access: tokens.access_token,
                    expires: Date.now() + tokens.expires_in * 1000,
                  }
                } catch {
                  return { type: "failed" }
                }
              },
            }
          },
        },
      ],
    },

    "chat.headers": async (input, output) => {
      const fields = resolveKimiBodyFields(input as KimiHookInput)
      if (!fields) return
      if (fields.prompt_cache_key) {
        output.headers[INTERNAL_PROMPT_CACHE_KEY_HEADER] = fields.prompt_cache_key
      }
      if (fields.reasoning_effort) {
        output.headers[INTERNAL_REASONING_EFFORT_HEADER] = fields.reasoning_effort
      }
      if (fields.thinking) {
        output.headers[INTERNAL_THINKING_TYPE_HEADER] = fields.thinking.type
      }
    },

    /**
     * Mirror Kimi-specific body fields into providerOptions when possible.
     *
     * The real load-bearing path is `chat.headers` → `loader.fetch`, because
     * current opencode/openai-compatible builds disagree on the providerOptions
     * namespace. We still normalize `output.options` so the plugin keeps
     * working if upstream aligns those keys later.
     */
    "chat.params": async (input, output) => {
      const fields = resolveKimiBodyFields(input as KimiHookInput)
      if (!fields) return
      applyKimiBodyFields(output.options, fields)
    },
  }
}

const V2_PROVIDER_ID = Provider.ID.make(PROVIDER_ID)
const V2_INTEGRATION_ID = Integration.ID.make(PROVIDER_ID)
const V2_METHOD_ID = Integration.MethodID.make("kimi-subscription")

type V2Context = Parameters<PluginV2.Plugin["setup"]>[0]

function storedV2Models(value: unknown): KimiModelInfo[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (model): model is KimiModelInfo => Boolean(model) && typeof model === "object" && typeof model.id === "string",
  )
}

function discoveryMetadata(models: KimiModelInfo[]) {
  return {
    models: models.map((model) => Object.fromEntries(Object.entries(model).filter(([, value]) => value !== undefined))),
  }
}

const DEFAULT_REASONING_EFFORTS = ["low", "medium", "high"]

function v2ModelPackage(model: KimiModelInfo) {
  switch (model.protocol) {
    case "response":
      return "@opencode/ai/providers/openai-compatible/responses"
    case "anthropic":
      return "@opencode/ai/providers/anthropic-compatible"
    default:
      return undefined
  }
}

function v2Reasoning(model: KimiModelInfo | undefined) {
  if (!model) return { type: "both" as const, efforts: DEFAULT_REASONING_EFFORTS, defaultEffort: undefined }
  const configured = model?.reasoning?.type
  const type =
    configured === "none" || configured === "only" || configured === "both"
      ? configured
      : configured !== undefined
        ? "none"
        : model?.supports_reasoning
          ? "both"
          : "none"
  const valid = model?.reasoning?.effort?.valid
  const efforts = Array.isArray(valid)
    ? [
        ...new Set(
          valid.filter(
            (effort): effort is string =>
              typeof effort === "string" && effort.length > 0 && effort !== "off" && effort !== "auto",
          ),
        ),
      ]
    : []
  const configuredDefault = model?.reasoning?.effort?.default
  const defaultEffort =
    typeof configuredDefault === "string" &&
    configuredDefault.length > 0 &&
    configuredDefault !== "off" &&
    configuredDefault !== "auto" &&
    (!Array.isArray(valid) || efforts.includes(configuredDefault))
      ? configuredDefault
      : undefined
  if (defaultEffort && !efforts.includes(defaultEffort)) efforts.push(defaultEffort)
  return { type, efforts, defaultEffort }
}

function v2Variants(model: KimiModelInfo): Model.Info["variants"] {
  const reasoning = v2Reasoning(model)
  if (reasoning.type === "none") return []
  const variants = [
    ...(reasoning.type === "both" ? ["off"] : []),
    "auto",
    ...reasoning.efforts,
  ]
  return variants.map((variant) => ({ id: Model.VariantID.make(variant) }))
}

function v2Model(model: KimiModelInfo): Model.Info {
  const id = Model.ID.make(model.id)
  const input = ["text", ...(model.supports_image_in === false ? [] : ["image"])]
  if (model.supports_video_in) input.push("video")
  const reasoning = v2Reasoning(model)
  const defaultEffort = reasoning.type === "none" ? undefined : reasoning.defaultEffort
  const packageName = v2ModelPackage(model)
  return {
    ...Model.Info.default(V2_PROVIDER_ID, id),
    modelID: id,
    name: model.display_name ?? model.id,
    ...(packageName ? { package: packageName } : {}),
    capabilities: { tools: true, input, output: ["text"] },
    cost: [],
    limit: {
      context: model.context_length ?? 200_000,
      output: 32_000,
    },
    variants: v2Variants(model),
    ...(defaultEffort ? { experimental: { defaultVariant: Model.VariantID.make(defaultEffort) } } : {}),
  }
}

function v2Models(models: KimiModelInfo[]) {
  const unique = new Map(models.map((model) => [model.id, model]))
  if (unique.size === 0) {
    unique.set(MODEL_ID, {
      id: MODEL_ID,
      display_name: "Kimi For Coding",
      reasoning: { type: "both", effort: { valid: DEFAULT_REASONING_EFFORTS } },
    })
  }
  return Array.from(unique.values(), v2Model)
}

function deleteNestedField(body: Record<string, unknown>, key: string, field: string) {
  const nested = asRecord(body[key])
  if (!nested) return
  const next = { ...nested }
  delete next[field]
  if (Object.keys(next).length === 0) {
    delete body[key]
  } else {
    body[key] = next
  }
}

function setNestedField(body: Record<string, unknown>, key: string, field: string, value: unknown) {
  body[key] = { ...asRecord(body[key]), [field]: value }
}

function setV2ResponsesEffort(body: Record<string, unknown>, effort: string) {
  body.reasoning = { ...asRecord(body.reasoning), effort, summary: "auto" }
  const include = Array.isArray(body.include) ? body.include : []
  if (!include.includes("reasoning.encrypted_content")) include.push("reasoning.encrypted_content")
  body.include = include
}

function applyV2RequestFields(
  body: Record<string, unknown>,
  event: { sessionID: string; model: Model.Ref },
  model?: KimiModelInfo,
) {
  delete body.reasoningEffort
  const reasoning = v2Reasoning(model)
  const variant = event.model.variant
  const state =
    reasoning.type === "none"
      ? "none"
      : variant === "off" && reasoning.type === "both"
        ? "disabled"
        : variant === "auto" && reasoning.type === "both"
          ? "auto"
          : "enabled"
  const effort = state === "enabled" && variant && reasoning.efforts.includes(variant) ? variant : undefined

  if (model?.protocol === "anthropic") {
    delete body.prompt_cache_key
    delete body.reasoning_effort
    delete body.reasoning
    setNestedField(body, "metadata", "user_id", event.sessionID)
    if (state === "none" || state === "auto") {
      delete body.thinking
      deleteNestedField(body, "output_config", "effort")
      return
    }
    body.thinking = { type: state === "disabled" ? "disabled" : "enabled" }
    if (effort) {
      setNestedField(body, "output_config", "effort", effort)
    } else {
      deleteNestedField(body, "output_config", "effort")
    }
    return
  }

  body.prompt_cache_key = event.sessionID
  if (model?.protocol === "response") {
    delete body.thinking
    delete body.reasoning_effort
    if (state === "disabled") {
      setV2ResponsesEffort(body, "none")
    } else if (effort) {
      setV2ResponsesEffort(body, effort)
    } else {
      deleteNestedField(body, "reasoning", "effort")
    }
    return
  }

  delete body.reasoning
  deleteNestedField(body, "output_config", "effort")
  if (state === "none" || state === "auto") {
    delete body.thinking
    delete body.reasoning_effort
    return
  }
  body.thinking = { type: state === "disabled" ? "disabled" : "enabled" }
  if (effort) {
    body.reasoning_effort = effort
  } else {
    delete body.reasoning_effort
  }
}

async function setupV2(ctx: V2Context) {
  let discovery: KimiModelInfo[] = []
  let discoveryPromise: Promise<KimiModelInfo[]> | undefined

  const discover = (access: string) => {
    if (!discoveryPromise) {
      discoveryPromise = listModels(access)
        .then((models) => {
          discovery = models
          return discovery
        })
        .finally(() => {
          discoveryPromise = undefined
        })
    }
    return discoveryPromise
  }

  const discoverActive = async () => {
    const connection = await ctx.integration.connection.active(PROVIDER_ID)
    if (!connection) return discovery
    const credential = await ctx.integration.connection.resolve(connection)
    if (credential?.type !== "oauth") return discovery
    if (discovery.length === 0) discovery = storedV2Models(credential.metadata?.models)
    try {
      return await discover(credential.access)
    } catch (error) {
      if (discovery.length > 0) return discovery
      throw error
    }
  }

  await ctx.integration.transform((editor) => {
    editor.update(PROVIDER_ID, (integration) => {
      integration.name = "Kimi (subscription)"
    })
    editor.method.remove(PROVIDER_ID, { type: "key" })
    editor.method.update({
      integrationID: V2_INTEGRATION_ID,
      method: {
        id: V2_METHOD_ID,
        type: "oauth",
        label: "Kimi Code (device flow)",
      },
      authorize: async () => {
        const device = await startDeviceAuth()
        return {
          url: device.verification_uri_complete ?? device.verification_uri,
          instructions: `Open the URL above and approve code ${device.user_code}. This window will continue automatically.`,
          mode: "auto",
          expiresAt: Date.now() + device.expires_in * 1000,
          callback: (async () => {
            const tokens = await pollDeviceToken(device)
            try {
              await discover(tokens.access_token)
            } catch {}
            await ctx.provider.reload()
            return Credential.OAuth.make({
              type: "oauth",
              methodID: V2_METHOD_ID,
              refresh: tokens.refresh_token,
              access: tokens.access_token,
              expires: Date.now() + tokens.expires_in * 1000,
              metadata: discoveryMetadata(discovery),
            })
          })(),
        }
      },
      refresh: async (credential) => {
        if (discovery.length === 0) discovery = storedV2Models(credential.metadata?.models)
        const tokens = await refreshToken(credential.refresh)
        try {
          await discover(tokens.access_token)
        } catch {}
        await ctx.provider.reload()
        return Credential.OAuth.make({
          ...credential,
          refresh: tokens.refresh_token ?? credential.refresh,
          access: tokens.access_token,
          expires: Date.now() + tokens.expires_in * 1000,
          metadata: { ...credential.metadata, ...discoveryMetadata(discovery) },
        })
      },
    })
  })

  try {
    await discoverActive()
  } catch {}

  await ctx.provider.transform((editor) => {
    editor.add({
      info: {
        ...Provider.Info.empty(V2_PROVIDER_ID),
        integrationID: V2_INTEGRATION_ID,
        name: "Kimi (subscription)",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: API_BASE_URL },
      },
      models: v2Models(discovery),
    })
  })

  await ctx.session.hook(
    "http.request",
    async (event) => {
      if (discovery.length === 0) {
        try {
          await discoverActive()
          await ctx.provider.reload()
        } catch {}
      }
      for (const [key, value] of Object.entries(kimiHeaders())) event.request.headers.set(key, value)
      const text = await event.request.clone().text()
      if (!text) return
      try {
        const parsed = JSON.parse(text)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
        applyV2RequestFields(
          parsed as Record<string, unknown>,
          event,
          discovery.find((model) => model.id === event.model.id),
        )
        event.request = new Request(event.request, { body: JSON.stringify(parsed) })
      } catch {}
    },
    { providerID: V2_PROVIDER_ID },
  )
}

export default {
  ...PluginV2.define({
    id: "opencode-kimi-full",
    setup: setupV2,
  }),
  server: plugin,
} satisfies PluginModule
