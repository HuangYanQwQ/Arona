/**
 * Pi 1.11.0 model/provider assembly for Arona.
 *
 * Registers an in-memory `arona` provider backed by an OpenAI Chat Completions compatible
 * endpoint. The API key is passed to `registerProvider()` as an in-memory literal and is never
 * written to any file, header log or error message. The `authPath` used by ModelRuntime points
 * into a fresh ephemeral directory (0700) so Pi never reads the host user's `~/.pi/agent`.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai/compat";
import type { AronaConfig } from "../config.js";
import type { Redactor } from "../state/redact.js";
import type { JsonObject } from "../types.js";

export const ARONA_PROVIDER_ID = "arona";
export const ARONA_PROVIDER_NAME = "Arona";

/** Placeholder used when a redactor or test needs to prove secrets stay out of structured data. */
export const REDACTED_MARKER = "[REDACTED]";

/**
 * Pure description of the provider registration (no side effects) — useful for tests and doctor.
 * Deliberately omits the API key from any serializable output: `apiKeyPlaceholder` is a marker.
 */
export function buildProviderConfig(config: AronaConfig): {
  providerId: string;
  name: string;
  baseUrl: string;
  api: "openai-completions";
  modelId: string;
  model: {
    type: "chat";
    id: string;
    name: string;
    reasoning: true;
    input: ["text", "image"];
    contextWindow: number;
    maxTokens: number;
    cost: { input: 0; output: 0; cacheRead: 0; cacheWrite: 0 };
    thinkingLevelMap: { max: "max" };
  };
  /** Never contains the literal key; present only so callers can assert key wiring occurs at register time. */
  apiKeyPlaceholder: string;
  apiKeyLengthRange: ">=16" | "8-15" | "1-7";
  // Extra body is passed through to Pi request options by session-factory when configured.
  extraBody: JsonObject | undefined;
} {
  const thinkingLevelMap: Record<string, "max"> = { max: "max" };
  return {
    providerId: ARONA_PROVIDER_ID,
    name: ARONA_PROVIDER_NAME,
    baseUrl: config.model.baseUrl,
    api: "openai-completions",
    modelId: config.model.id,
    model: {
      type: "chat",
      id: config.model.id,
      name: config.model.id,
      reasoning: true,
      input: ["text", "image"],
      contextWindow: config.model.contextWindow,
      maxTokens: config.model.maxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: thinkingLevelMap as { max: "max" },
    },
    apiKeyPlaceholder: REDACTED_MARKER,
    apiKeyLengthRange: config.model.apiKey.lengthRange(),
    extraBody: (config.runtime.extraBody as JsonObject | undefined) ?? undefined,
  };
}

export interface AronaModelRuntime {
  runtime: ModelRuntime;
  model: Model<any>;
  /** Ephemeral auth directory created for this runtime (removed by dispose()). */
  authDir: string;
  /** Drop the runtime and remove the ephemeral auth directory. Idempotent. */
  dispose(): Promise<void>;
}

export interface CreateAronaModelRuntimeOpts {
  redactor?: Redactor;
  /** Parent directory in which a fresh `arona-auth-*` ephemeral dir (0700) is created. Defaults to os.tmpdir(). */
  authDir?: string;
}


/**
 * Create a fresh ephemeral auth directory (0700). Never reuses or points at `~/.pi`.
 * `opts.authDir` is treated as a PARENT directory: a unique `arona-auth-*` child is created
 * inside it so `dispose()` can never delete a caller-owned directory.
 */
function createEphemeralAuthDir(opts: CreateAronaModelRuntimeOpts): string {
  let parent = tmpdir();
  if (opts.authDir) {
    if (!opts.authDir.startsWith("/")) throw new Error("authDir must be an absolute path");
    mkdirSync(opts.authDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(opts.authDir, 0o700);
    } catch {
      /* best effort on exotic filesystems */
    }
    parent = opts.authDir;
  }
  const dir = mkdtempSync(join(parent, "arona-auth-"));
  chmodSync(dir, 0o700);
  return dir;
}

/**
 * Create a ModelRuntime with the Arona provider registered in memory, resolve the configured
 * model, and return a handle whose `dispose()` retires the runtime and deletes the ephemeral dir.
 */
export async function createAronaModelRuntime(
  config: AronaConfig,
  opts: CreateAronaModelRuntimeOpts = {},
): Promise<AronaModelRuntime> {
  const authDir = createEphemeralAuthDir(opts);
  const authPath = join(authDir, "auth.json");
  let runtime: ModelRuntime | undefined;
  let literalKeyForScrub = "";
  try {
    runtime = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });

    // Extract the literal key only at the last moment, from the SecretString. Never stringify config
    // or place the key in an error object.
    let literalKey: string;
    try {
      literalKey = config.model.apiKey.revealForTrustedUse();
      literalKeyForScrub = literalKey;
    } catch {
      throw new Error("Model API key unavailable (secret resolution failed)");
    }

    // Cast: ProviderConfigInput accepts richer model configs; our fields match verified 1.11.0 shape.
    const provider = {
      name: ARONA_PROVIDER_NAME,
      baseUrl: config.model.baseUrl,
      api: "openai-completions" as const,
      apiKey: literalKey,
      models: [
        {
          type: "chat" as const,
          id: config.model.id,
          name: config.model.id,
          reasoning: true,
          input: ["text", "image"] as ("text" | "image")[],
          contextWindow: config.model.contextWindow,
          maxTokens: config.model.maxTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          thinkingLevelMap: { max: "max" as const },
        },
      ],
    };
    // registerProvider stores the literal key only in memory; verified: auth.json stays `{}`.
    (runtime as unknown as { registerProvider(id: string, cfg: unknown): void }).registerProvider(ARONA_PROVIDER_ID, provider);

    const model = runtime.getModel(ARONA_PROVIDER_ID, config.model.id);
    if (!model) {
      throw new Error(
        `Model not found after provider registration: provider=${ARONA_PROVIDER_ID} model=${config.model.id}. Check LLM_MODEL.`,
      );
    }
    if (model.api !== "openai-completions") {
      throw new Error(`Unexpected model API type after registration: ${String(model.api)}`);
    }

    // Defensive: ensure the auth file (if Pi touched it) is 0600; literal keys never get persisted.
    if (existsSync(authPath)) {
      try {
        chmodSync(authPath, 0o600);
      } catch {
        /* best effort */
      }
    }

    const rt = runtime;
    let disposed = false;
    const dispose = async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      try {
        await rt.dispose();
      } catch {
        /* disposal must not mask caller errors */
      }
      try {
        rmSync(authDir, { recursive: true, force: true });
      } catch {
        /* best effort cleanup */
      }
    };

    return { runtime: rt, model: model as Model<any>, authDir, dispose };
  } catch (err) {
    if (runtime) {
      try {
        await runtime.dispose();
      } catch {
        /* ignore */
      }
    }
    try {
      rmSync(authDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    // Never include the key or config object in the error: scrub the literal key, then the
    // caller's redactor, then generic secret-shaped patterns.
    let safeMsg = err instanceof Error ? err.message : "Failed to create Arona model runtime";
    if (literalKeyForScrub.length > 0 && safeMsg.includes(literalKeyForScrub)) {
      safeMsg = safeMsg.split(literalKeyForScrub).join(REDACTED_MARKER);
    }
    if (opts.redactor) safeMsg = opts.redactor.redactString(safeMsg);
    safeMsg = safeMsg.replace(/Bearer\s+\S+/gi, `Bearer ${REDACTED_MARKER}`);
    throw new Error(safeMsg);
  }
}

export { createEphemeralAuthDir };
