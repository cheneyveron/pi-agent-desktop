import { ModelRuntime, type CreateModelRuntimeOptions } from "@earendil-works/pi-coding-agent";
import { fileCredentialStore } from "./provider-credential-store";
import { sharedModels } from "./shared-models-server";

const FRESH_MS = 60_000;
const STALE_MS = 5 * 60_000;
const WAIT_WHEN_STALE_MS = 4_000;

/**
 * Built-in providers this app must not offer.
 *
 * google-ai-ultra: pi's Google OAuth client is approved by Google for pi only
 * (`client-identity.js` in the SDK). This app has to register its own client
 * before it may enable the provider.
 */
const EXCLUDED_BUILTIN_PROVIDERS = ["google-ai-ultra"];

/**
 * `ModelRuntime.create()` without the excluded providers. Every runtime in the
 * app comes from here, and `createAgentSessionServices()` always gets one, since
 * it builds a plain one otherwise (`lib/app-model-runtime.test.mjs` checks both).
 * Lists, sessions and the login routes all ask the runtime, so a provider it
 * does not know can be neither shown, used nor signed in to.
 *
 * Stored credentials are not touched: the pi CLI may share the agent folder.
 */
/**
 * While the device group shares its models (lib/shared-models.ts), this
 * computer's own files hold the group's keys and models, and every runtime
 * reads the sign-ins borrowed from other computers behind its own auth.json. A
 * caller that brings its own credential store keeps it.
 */
async function withSharedModels<T extends Pick<CreateModelRuntimeOptions, "credentials" | "authPath">>(options: T): Promise<T> {
  const shared = sharedModels();
  if (!shared.isOn()) {
    // Another computer may have started sharing: asked alongside, never waited for.
    void shared.sync(FRESH_MS);
    return options;
  }
  // What is on disk answers at once; after a long gap (a restart, a night
  // asleep) the others are asked first, briefly, so a change made meanwhile is here.
  const round = shared.sync(FRESH_MS);
  if (shared.staleness() > STALE_MS) await Promise.race([round, new Promise((resolve) => setTimeout(resolve, WAIT_WHEN_STALE_MS).unref())]);
  if (options.credentials || !shared.isOn()) return options;
  return { ...options, credentials: shared.credentialStore(fileCredentialStore(options.authPath)) };
}

export async function createAppModelRuntime(
  options: Omit<CreateModelRuntimeOptions, "allowModelNetwork" | "modelRefreshTimeoutMs"> = {},
): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({ ...await withSharedModels(options), allowModelNetwork: false, refreshOnCreate: false });
  // The SDK has no option for this. Its refreshes rebuild the providers from
  // `defaultBuiltins`, so removing one there keeps it out for good. Bracket
  // access keeps tsc checking that these private members still exist.
  for (const id of EXCLUDED_BUILTIN_PROVIDERS) {
    runtime["defaultBuiltins"].delete(id);
    runtime["builtins"].delete(id);
  }
  runtime["rebuildProviders"]();
  // Only now, so an excluded provider's stored credential is never resolved.
  if (options.refreshOnCreate !== false) {
    await runtime.refresh({ allowNetwork: false, signal: options.signal });
  }
  return runtime;
}
