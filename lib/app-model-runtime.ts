import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAgentDir, ModelRuntime, type CreateModelRuntimeOptions } from "@earendil-works/pi-coding-agent";
import { sharedModels } from "./shared-models-server";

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
 * While this computer takes its models from another computer of its device
 * group (lib/shared-models.ts), every runtime reads that computer's sign-ins,
 * keys and models.json instead of this computer's own. A caller that brings its
 * own credential store, or a models.json outside the agent folder (a draft
 * being tested), keeps it.
 */
async function withSharedModels<T extends Pick<CreateModelRuntimeOptions, "credentials" | "authPath" | "modelsPath" | "modelsStorePath">>(options: T): Promise<T> {
  const shared = sharedModels();
  if (!shared.state()) return options;
  // What is on disk answers at once; a fresher answer is fetched alongside.
  if (existsSync(shared.modelsPath) || shared.status().syncedAt !== null) void shared.sync(60_000);
  else await shared.sync(60_000);
  const ownModels = options.modelsPath === undefined || (typeof options.modelsPath === "string" && resolve(options.modelsPath) === resolve(join(getAgentDir(), "models.json")));
  return {
    ...options,
    ...(options.credentials ? {} : { credentials: shared.credentialStore() }),
    ...(ownModels ? { modelsPath: shared.modelsPath, modelsStorePath: options.modelsStorePath ?? shared.modelsStorePath } : {}),
  };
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
