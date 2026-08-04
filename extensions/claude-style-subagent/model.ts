import { resolveCliModel, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";

export interface ResolvedSubagentModel {
  model: Model<Api>;
  /** Thinking level carried by a "<pattern>:<level>" suffix, if the name had one. */
  thinkingLevel?: ThinkingLevel;
}

/**
 * Resolve a subagent's model name with Pi's own CLI semantics, then correct the
 * two places where those semantics do not fit a subagent.
 *
 * Pi matches patterns against the whole catalog on purpose, so `--api-key` can
 * configure a provider on first use. A subagent has no such escape hatch, so a
 * bare id like "kimi-k3" — which exists under four providers — must land on a
 * provider that actually holds credentials rather than on whichever one the
 * catalog lists first.
 *
 * An unresolvable name is an error. Falling back to the parent's model would
 * run the child on a model the caller never asked for and never hear about it.
 */
export function resolveSubagentModel(modelName: string, runtime: ModelRuntime): ResolvedSubagentModel {
  const { model, thinkingLevel, error } = resolveCliModel({ cliModel: modelName, modelRuntime: runtime });
  if (!model) throw new Error(`Cannot resolve model "${modelName}": ${error ?? "no matching model"}`);
  if (runtime.hasConfiguredAuth(model.provider)) return { model, thinkingLevel };

  const configured = runtime.getAvailableSnapshot().find((candidate) => candidate.id === model.id);
  if (configured) return { model: configured, thinkingLevel };
  throw new Error(`Cannot resolve model "${modelName}": no configured provider offers "${model.id}". Run /login for one of its providers.`);
}
