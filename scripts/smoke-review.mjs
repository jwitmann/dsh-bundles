/**
 * Smoke test for the /review command handler (no test runner in this
 * workspace, so this script is the suite). Exits non-zero on failure.
 */
import { apply } from "../dsh-command-review/index.js";

let handler;
let lastSpec = null;
let lastAsk = null;
let askImpl = async () => ({ answers: [] });
const ctx = {
  commands: {
    register: def => {
      handler = def.handler;
    },
  },
  subagents: {
    startActivation: async spec => {
      lastSpec = spec;
      return { name: "agent-9" };
    },
  },
  llm: {
    listProviders: () => [
      { id: "P", name: "Provider P" },
      { id: "Q", name: "Provider Q" },
    ],
    listModels: async provider =>
      provider === "P" ? [{ id: "M", name: "Model M" }] : [{ id: "N", name: "Model N" }],
  },
  userQuestions: {
    ask: async req => {
      lastAsk = req;
      return askImpl(req);
    },
  },
};
apply(ctx);

const signal = new AbortController().signal;
const run = async raw => {
  lastSpec = null;
  const res = await handler({ rawInput: raw, agent: {}, attachments: [], signal });
  return { res, spec: lastSpec };
};

const cases = [
  // [input, expectedKind, expectedTextSnippet]
  [" --model", "error", "Missing document path"],
  [" --model doc.md", "error", "Missing document path"],
  [" doc.md --output", "error", "--output requires a file path"],
  [" --model= doc.md", "error", "No model selected"],
  [" --effort", "error", "--effort requires"],
  [" --bogus doc.md", "error", "Unknown flag"],
  [" --provider A --model B/C doc", "error", "conflicts"],
  [" --PROVIDER p doc.md", "error", "Unknown flag"],
  [" doc.md", "success", "agent-9"],
  [" --model P/M doc.md", "success", "P/M"],
  [" --provider P doc.md", "success", "provider P (current model)"],
  [" --output r.md doc.md", "success", "r.md"],
  [" -- -weird.md", "success", "-weird.md"],
];

let failures = 0;
for (const [input, kind, needle] of cases) {
  const { res } = await run(input);
  if (res.kind !== kind || !(res.text ?? "").includes(needle)) {
    failures++;
    console.error(
      `FAIL ${JSON.stringify(input)} => ${res.kind}: ${(res.text ?? "").split("\n")[0]}`,
    );
  }
}

// Route inheritance: no flags means no agentOptions key at all.
const inherited = await run(" doc.md");
if ("agentOptions" in inherited.spec) {
  failures++;
  console.error("FAIL route inheritance: agentOptions present without flags");
}

let pickerChecks = 0;

// Bare --model asks which model to use, then spawns with the picked route.
askImpl = async () => ({ answers: [{ id: "model", selected: ["P/M"] }] });
const viaPicker = await run(" doc.md --model");
if (
  viaPicker.res.kind !== "success"
  || !viaPicker.res.text.includes("P/M")
  || viaPicker.spec?.agentOptions?.provider !== "P"
  || viaPicker.spec?.agentOptions?.model !== "M"
) {
  failures++;
  console.error(
    `FAIL bare --model pick => ${viaPicker.res.kind}: ${(viaPicker.res.text ?? "").split("\n")[0]}`,
  );
}
pickerChecks++;

// The question offers every advertised provider/model and carries the invocation lifetime.
const offered = lastAsk?.questions?.[0]?.options?.map(option => option.label) ?? [];
if (
  !offered.includes("P/M")
  || !offered.includes("Q/N")
  || !("agent" in (lastAsk ?? {}))
  || lastAsk?.signal !== signal
) {
  failures++;
  console.error("FAIL bare --model question payload");
}
pickerChecks++;

// Separator form also reaches the picker: `--model -- doc.md`.
askImpl = async () => ({ answers: [{ id: "model", selected: ["Q/N"] }] });
const viaSeparator = await run(" --model -- doc.md");
if (
  viaSeparator.res.kind !== "success"
  || !viaSeparator.res.text.includes("Q/N")
  || viaSeparator.spec?.agentOptions?.provider !== "Q"
  || viaSeparator.spec?.agentOptions?.model !== "N"
) {
  failures++;
  console.error(
    `FAIL bare --model separator => ${viaSeparator.res.kind}: ${(viaSeparator.res.text ?? "").split("\n")[0]}`,
  );
}
pickerChecks++;

// Custom text answers are parsed like a --model value.
askImpl = async () => ({ answers: [{ id: "model", selected: [], custom: "Q/N" }] });
const viaCustom = await run(" doc.md --model");
if (
  viaCustom.res.kind !== "success"
  || !viaCustom.res.text.includes("Q/N")
  || viaCustom.spec?.agentOptions?.provider !== "Q"
  || viaCustom.spec?.agentOptions?.model !== "N"
) {
  failures++;
  console.error(
    `FAIL bare --model custom => ${viaCustom.res.kind}: ${(viaCustom.res.text ?? "").split("\n")[0]}`,
  );
}
pickerChecks++;

// Aborting the question cancels without spawning.
askImpl = async () => {
  const error = new Error("ask_user_question was aborted before the user answered");
  error.code = "ASK_ABORTED";
  throw error;
};
const aborted = await run(" doc.md --model");
if (
  aborted.res.kind !== "error"
  || !aborted.res.text.includes("cancelled")
  || aborted.spec !== null
) {
  failures++;
  console.error(
    `FAIL bare --model abort => ${aborted.res.kind}: ${(aborted.res.text ?? "").split("\n")[0]}`,
  );
}
pickerChecks++;

// An empty catalog errors without spawning.
const realListModels = ctx.llm.listModels;
ctx.llm.listModels = async () => [];
askImpl = async () => ({ answers: [{ id: "model", selected: ["P/M"] }] });
const emptyCatalog = await run(" doc.md --model");
if (
  emptyCatalog.res.kind !== "error"
  || !emptyCatalog.res.text.includes("No models")
  || emptyCatalog.spec !== null
) {
  failures++;
  console.error(
    `FAIL bare --model empty catalog => ${emptyCatalog.res.kind}: ${(emptyCatalog.res.text ?? "").split("\n")[0]}`,
  );
}
ctx.llm.listModels = realListModels;
pickerChecks++;

// Malformed custom text is rejected without spawning.
askImpl = async () => ({ answers: [{ id: "model", selected: [], custom: "P/" }] });
const malformed = await run(" doc.md --model");
if (
  malformed.res.kind !== "error"
  || !malformed.res.text.includes("Invalid model selection")
  || malformed.spec !== null
) {
  failures++;
  console.error(
    `FAIL bare --model malformed => ${malformed.res.kind}: ${(malformed.res.text ?? "").split("\n")[0]}`,
  );
}
pickerChecks++;

// An async provider listing works too.
const realListProviders = ctx.llm.listProviders;
ctx.llm.listProviders = async () => [
  { id: "P", name: "Provider P" },
  { id: "Q", name: "Provider Q" },
];
askImpl = async () => ({ answers: [{ id: "model", selected: ["Q/N"] }] });
const viaAsync = await run(" doc.md --model");
if (
  viaAsync.res.kind !== "success"
  || !viaAsync.res.text.includes("Q/N")
  || viaAsync.spec?.agentOptions?.provider !== "Q"
  || viaAsync.spec?.agentOptions?.model !== "N"
) {
  failures++;
  console.error(
    `FAIL bare --model async => ${viaAsync.res.kind}: ${(viaAsync.res.text ?? "").split("\n")[0]}`,
  );
}
ctx.llm.listProviders = realListProviders;
pickerChecks++;

// --provider plus a provider-qualified pick conflicts without spawning.
askImpl = async () => ({ answers: [{ id: "model", selected: ["Q/N"] }] });
const conflicted = await run(" --provider P doc.md --model");
if (
  conflicted.res.kind !== "error"
  || !conflicted.res.text.includes("conflicts")
  || conflicted.spec !== null
) {
  failures++;
  console.error(
    `FAIL bare --model conflict => ${conflicted.res.kind}: ${(conflicted.res.text ?? "").split("\n")[0]}`,
  );
}
pickerChecks++;

// A non-string answer is rejected without spawning.
askImpl = async () => ({ answers: [{ id: "model", selected: [42] }] });
const misshapen = await run(" doc.md --model");
if (
  misshapen.res.kind !== "error"
  || !misshapen.res.text.includes("unexpected answer shape")
  || misshapen.spec !== null
) {
  failures++;
  console.error(
    `FAIL bare --model shape => ${misshapen.res.kind}: ${(misshapen.res.text ?? "").split("\n")[0]}`,
  );
}
pickerChecks++;

// Missing host seams error without spawning (negative control).
const realLlm = ctx.llm;
const realUserQuestions = ctx.userQuestions;
delete ctx.llm;
delete ctx.userQuestions;
const noSeams = await run(" doc.md --model");
if (
  noSeams.res.kind !== "error"
  || !noSeams.res.text.includes("unavailable")
  || noSeams.spec !== null
) {
  failures++;
  console.error(
    `FAIL bare --model no seams => ${noSeams.res.kind}: ${(noSeams.res.text ?? "").split("\n")[0]}`,
  );
}
ctx.llm = realLlm;
ctx.userQuestions = realUserQuestions;
pickerChecks++;

if (failures > 0) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log(`ALL PASS (${cases.length + 1 + pickerChecks} checks)`);
