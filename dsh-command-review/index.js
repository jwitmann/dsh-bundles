/**
 * @module @local/dsh-command-review
 *
 * Human-facing `/review` slash command: delegates document review to a
 * `spawn` subagent. Omitting `--model` inherits the parent's current route;
 * supplying it overrides the child route.
 */

import { statSync } from "node:fs";

export const name = "command-review";

/** Requires the command registry and the subagent seam. */
export const inject = ["commands", "subagents", "llm", "userQuestions"];

const USAGE =
  "Usage: /review [--model [provider/model | model]] [--provider <provider>] [--effort <effort>] [--output <file>] <doc-path> [-- extra instructions]";

/**
 * Remove one `--flag value` / `--flag=value` occurrence from argv.
 * A present-but-valueless flag is consumed and yields "" (so callers can
 * report a usage error instead of mistaking the flag for a positional).
 * @param {string[]} argv mutable token list.
 * @param {string[]} names flag names without dashes.
 * @returns {string|undefined} the flag value, "" when valueless, or undefined when absent.
 */
function takeFlag(argv, names) {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    for (const flag of names) {
      if (token === `--${flag}`) {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("-")) {
          argv.splice(i, 1);
          return "";
        }
        argv.splice(i, 2);
        return value;
      }
      if (token.startsWith(`--${flag}=`)) {
        const value = token.slice(flag.length + 3);
        argv.splice(i, 1);
        return value;
      }
    }
  }
  return undefined;
}

/**
 * Split a command line into shell-like tokens, honouring single/double quotes.
 * @param {string} input raw input.
 * @returns {string[]} tokens.
 */
function tokenize(input) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (;;) {
    const match = re.exec(input);
    if (match === null) break;
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

/**
 * True when the value names an existing file. Used to recover the
 * `/review --model <doc>` slip: greedy flag parsing ate the document path
 * as the flag value. Directories do not count — a model id is never a
 * directory, but neither is a directory a reviewable document.
 * @param {string} value candidate path.
 * @returns {boolean} whether value is an existing file.
 */
function isExistingFile(value) {
  try {
    return statSync(value).isFile();
  } catch {
    return false;
  }
}

/**
 * Split a `provider/model` route value into its segments.
 * @param {string} value route value, with or without a provider prefix.
 * @returns {{ provider: string|undefined, model: string }} provider when prefixed, otherwise only model.
 */
function splitRoute(value) {
  if (value.includes("/")) {
    const [provider, ...rest] = value.split("/");
    return { provider, model: rest.join("/") };
  }
  return { provider: undefined, model: value };
}

/**
 * Interactively resolve a bare `--model` into a provider/model route by
 * listing the host's advertised models and asking the user to pick one.
 * Per-provider listing failures are isolated: the provider is skipped.
 * @param {object} ctx plugin context carrying the `llm` and `userQuestions` seams.
 * @param {object} invocation command invocation carrying agent and signal.
 * @param {string} docPath document being reviewed (names the question).
 * @returns {Promise<{ provider?: string, model?: string, error?: string }>} picked route or failure.
 */
async function pickModelRoute(ctx, invocation, docPath) {
  const llm = ctx.llm;
  const userQuestions = ctx.userQuestions;
  if (
    llm === undefined
    || typeof llm.listProviders !== "function"
    || typeof llm.listModels !== "function"
    || userQuestions === undefined
    || typeof userQuestions.ask !== "function"
  ) {
    return {
      error: `Interactive model picker is unavailable in this host; pass --model explicitly.\n${USAGE}`,
    };
  }

  let providers = [];
  try {
    const listed = await llm.listProviders();
    if (Array.isArray(listed)) providers = listed;
  } catch {
    providers = [];
  }
  const options = [];
  for (const provider of providers) {
    let models = [];
    try {
      const listed = await llm.listModels(provider.id);
      if (Array.isArray(listed)) models = listed;
    } catch {
      continue;
    }
    for (const model of models ?? []) {
      options.push({
        label: `${provider.id}/${model.id}`,
        description: `${model.name ?? model.id} (${provider.name ?? provider.id})`,
      });
    }
  }
  if (options.length === 0) {
    return { error: `No models are available to pick from; pass --model explicitly.\n${USAGE}` };
  }

  let answer;
  try {
    answer = await userQuestions.ask({
      questions: [{ id: "model", question: `Which model should review ${docPath}?`, options }],
      ...(invocation.agent !== undefined ? { agent: invocation.agent } : {}),
      signal: invocation.signal,
    });
  } catch (error) {
    const code =
      error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "ASK_ABORTED" || (error instanceof Error && error.name === "AbortError")) {
      return { error: "Model pick cancelled; nothing was started." };
    }
    if (code === "NO_PROVIDER") {
      return {
        error: `Interactive model picker is unavailable in this frontend; pass --model explicitly.\n${USAGE}`,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Model pick failed: ${message}` };
  }

  const answers = Array.isArray(answer?.answers) ? answer.answers : [];
  const [first] = answers;
  const raw = first?.selected?.[0] ?? first?.custom ?? "";
  if (typeof raw !== "string") {
    return { error: "Model pick failed: unexpected answer shape." };
  }
  const value = raw.trim();
  if (value === "") {
    return { error: "No model selected; nothing was started." };
  }
  const { provider: pickedProvider, model: pickedModel } = splitRoute(value);
  const provider = pickedProvider?.trim();
  const model = pickedModel.trim();
  if ((provider !== undefined && provider === "") || model === "") {
    return {
      error: `Invalid model selection ${JSON.stringify(value)}; pick a listed option or type provider/model.\n${USAGE}`,
    };
  }
  return provider === undefined ? { model } : { provider, model };
}

/**
 * Register `/review` on the composed command registry.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context.
 * @returns {() => void} disposer.
 */
export function apply(ctx) {
  return ctx.commands.register({
    name: "review",
    description: "Review a document in a subagent, optionally on another model",
    input: {
      hint: "[--model [provider/model | model]] [--provider <provider>] [--effort <effort>] [--output <file>] <doc-path> [-- extra instructions]",
    },
    handler: async invocation => {
      const raw = invocation.rawInput.trim();
      if (raw === "") {
        return { kind: "error", text: `Missing document path.\n${USAGE}` };
      }

      const argv = tokenize(raw);
      const modelFlag = takeFlag(argv, ["model"]);
      const providerFlag = takeFlag(argv, ["provider"]);
      const effortFlag = takeFlag(argv, ["effort"]);
      const outputFlag = takeFlag(argv, ["output"]);

      // `/review --model <doc>`: greedy parsing ate the document path as
      // the flag value. When no doc positional remains and the value names
      // an existing file, hand it back as the positional and open the
      // picker. Anything else keeps the previous error paths below.
      let modelValue = modelFlag;
      if (
        modelValue !== undefined
        && modelValue !== ""
        && argv.length === 0
        && isExistingFile(modelValue)
      ) {
        argv.unshift(modelValue);
        modelValue = "";
      }

      let providerOverride;
      let modelOverride;
      let modelCarriesProvider = false;
      if (providerFlag !== undefined) providerOverride = providerFlag;
      if (modelValue !== undefined && modelValue !== "") {
        const { provider: flagProvider, model: flagModel } = splitRoute(modelValue);
        if (flagProvider !== undefined) {
          providerOverride = flagProvider;
          modelOverride = flagModel;
          modelCarriesProvider = true;
        } else {
          modelOverride = flagModel;
        }
      }
      if (
        (providerOverride !== undefined && providerOverride.trim() === "")
        || (modelOverride !== undefined && modelOverride.trim() === "")
      ) {
        return { kind: "error", text: `Invalid --model/--provider value.\n${USAGE}` };
      }
      if (providerFlag !== undefined && providerFlag !== "" && modelCarriesProvider) {
        return {
          kind: "error",
          text: `--provider conflicts with --model provider/model; use one or the other.\n${USAGE}`,
        };
      }
      if (effortFlag !== undefined && effortFlag.trim() === "") {
        return { kind: "error", text: `--effort requires a value.\n${USAGE}` };
      }
      if (outputFlag !== undefined && outputFlag.trim() === "") {
        return { kind: "error", text: `--output requires a file path.\n${USAGE}` };
      }

      if (argv.length === 0) {
        return { kind: "error", text: `Missing document path.\n${USAGE}` };
      }

      // Optional `--` separator between path and free-form instructions.
      // It also shields positional paths starting with "-".
      let separatorUsed = false;
      if (argv[0] === "--") {
        argv.shift();
        separatorUsed = true;
      }
      if (argv.length === 0) {
        return { kind: "error", text: `Missing document path.\n${USAGE}` };
      }

      const docPath = argv.shift();
      if (!separatorUsed && docPath.startsWith("-")) {
        return {
          kind: "error",
          text: `Unknown flag "${docPath}". Use -- to separate the document path from extra instructions.\n${USAGE}`,
        };
      }
      if (argv[0] === "--") argv.shift();
      const extra = argv.join(" ").trim();
      const outputPath = outputFlag === undefined ? `${docPath}.review.md` : outputFlag;

      // Bare `--model` (valueless, `--model=`, or recovered from a
      // swallowed document path): resolve the route interactively now
      // that the document path is known.
      if (modelValue === "") {
        const picked = await pickModelRoute(ctx, invocation, docPath);
        if (picked.error !== undefined) {
          return { kind: "error", text: picked.error };
        }
        if (picked.provider !== undefined) providerOverride = picked.provider;
        if (picked.model !== undefined) {
          modelOverride = picked.model;
          if (picked.provider !== undefined) modelCarriesProvider = true;
        }
        if (providerFlag !== undefined && providerFlag !== "" && modelCarriesProvider) {
          return {
            kind: "error",
            text: `--provider conflicts with --model provider/model; use one or the other.\n${USAGE}`,
          };
        }
      }

      /** @type {import('@deepseek-ai/dsh-agent').AgentOptions | undefined} */
      let agentOptions;
      if (
        providerOverride !== undefined
        || modelOverride !== undefined
        || effortFlag !== undefined
      ) {
        agentOptions = {
          ...(providerOverride !== undefined ? { provider: providerOverride } : {}),
          ...(modelOverride !== undefined ? { model: modelOverride } : {}),
          ...(effortFlag !== undefined ? { reasoningEffort: effortFlag } : {}),
        };
      }

      const routeDesc =
        providerOverride !== undefined && modelOverride !== undefined
          ? `${providerOverride}/${modelOverride}`
          : modelOverride !== undefined
            ? `model ${modelOverride} (current provider)`
            : providerOverride !== undefined
              ? `provider ${providerOverride} (current model)`
              : "current model";

      const promptText = [
        `Review the document at ${docPath}.`,
        "",
        "Steps:",
        `1. Read ${docPath} with your available filesystem tools. If the path does not exist, report that and stop.`,
        "2. Review it for correctness, clarity, completeness, and actionable issues. Be specific with file/section references.",
        `3. Write the review to ${outputPath}. Create/overwrite it with your write tools.`,
        extra === "" ? "" : `4. Additional instructions from the user: ${extra}`,
        "",
        `Reply with a short summary plus the review file path you wrote (${outputPath}).`,
      ]
        .filter(line => line !== "")
        .join("\n");

      try {
        const activation = await ctx.subagents.startActivation({
          provider: "spawn",
          label: "review",
          parent: invocation.agent,
          prompt: [{ type: "text", text: promptText }],
          ...(agentOptions === undefined ? {} : { agentOptions }),
          signal: invocation.signal,
          delivery: "parent",
        });
        return {
          kind: "success",
          text: `Started subagent ${activation.name} to review ${docPath} with ${routeDesc}. It will write ${outputPath} and report back.`,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { kind: "error", text: `Could not start review subagent: ${message}` };
      }
    },
  });
}

export default { name, inject, apply };
