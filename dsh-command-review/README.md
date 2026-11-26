# /review

Adds `/review` to dsh-tui.

```text
/review [--model [provider/model | model]] [--provider <provider>] [--effort <effort>] [--output <file>] <doc-path> [-- extra instructions]
```

Bare `--model` (no value) opens an interactive model picker instead of
erroring. It lists the host's advertised models and asks which one should
do the review. Two unambiguous spellings:

```text
/review docs/thisdocument.md --model
/review --model -- docs/thisdocument.md
```

Note: `--model` followed directly by a value still consumes it greedily,
but if nothing else remains and that value names an existing file, it is
treated as the document path and the picker opens — so
`/review --model docs/thisdocument.md` does what you meant. A value that
names no file keeps the previous behaviour: it is read as the model
(a missing document path, or an invalid `--model` value for absolute paths).
When the value is an explicit model, prefer `--model=<value>` to avoid the
ambiguity entirely.

Examples:

```text
/review docs/thisdocument.md
/review --model opencode-go/kimi-k3.1-pro docs/thisdocument.md -- focus on clarity
/review --model opencode-go/kimi-k3.1-pro --output docs/thisdocument.review.md docs/thisdocument.md -- focus on clarity
```

Behaviour:

- Starts a `spawn` subagent whose prompt tells it to read the document with its filesystem tools and write a review document.
  Default output is `<doc-path>.review.md`; override with `--output <file>`.
- Omitting `--model` inherits the current session route (current provider/model/effort).
- Bare `--model` asks which advertised model to use (single-select question, Esc cancels); the pick overrides provider and model, and combines with `--effort` / `--output` as usual.
- `--model provider/model` overrides both; `--model <model-id>` keeps the current provider and overrides only the model.
- `--provider <provider-id>` keeps the current model and overrides only the provider; it conflicts with `--model provider/model` (use one or the other).
  Combined with bare `--model`, pick or type a model-only value: a provider-qualified pick conflicts with `--provider` the same way.
- `--effort <effort>` overrides only the reasoning effort.
- Returns immediately with `Started subagent <name>`; the child's completion notice delivers the result to the parent session.

## Updating

After re-adding the bundle in Plugins, open a fresh session before testing:
the Plugins row (and `/plugin`) shows the *installed* version, but the
running session keeps the handler it loaded at startup.
