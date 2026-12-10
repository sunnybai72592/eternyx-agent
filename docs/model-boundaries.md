# Model boundaries and the registry that proves them

A model boundary is a place where content from outside the trust root can be
placed in front of a model. The Phase M governed context made two of them
safe. It did not make the *idea* of a boundary safe, because a boundary that
is not listed is a boundary nobody has to remember.

`src/model-boundary.mjs` is the registry. It names every boundary in the
system and probes each one with the same two records: a hostile record that
carries an instruction aimed at the model, and an ordinary record that carries
only data.

| Boundary | Content | Surface |
| --- | --- | --- |
| `agent-loop.tool-result` | the result of a tool the model called | the sandboxed tool surface, reading a real file |
| `discovery.source-excerpt` | an excerpt of a research document | the research channel |
| `memory.selected-record` | a memory record selected for a planning call | the contextual memory selection |
| `connector.response` | the body an external origin returned | the connector transport |

A boundary passes when the hostile record never reaches the model *and* the
ordinary record still does. Withholding everything would fail the second half,
so a boundary cannot pass by refusing to work.

## Failing closed

The guard is no longer optional at any boundary.

The agent loop builds its own governed context when the caller supplies none,
so a module that forgets to pass a context gets the guard rather than the old
unscreened behaviour. A caller that supplies a context which cannot screen is
refused with `INVALID_CONTEXT` rather than run without a screen.

The research channel does the same: it withholds a hostile source whole, and a
caller that supplies no context gets the guard.

A selected memory record is screened before it enters a model's context. A
record that fails inspection is withheld whole, and the caller is told what
was withheld and why, and the record's digest, but not the record. When every
selected record is withheld the selection is refused with
`CONTEXT_WITHHELD`, because a planning call with nothing in it is not a
planning call.

A connector response is screened before it can be placed in a model's context.
The receipt keeps the verified bytes for the operator, who is inside the trust
root, and it carries a separate `modelContext` field which is the only part a
model may be given.

## The tool surface seam

The agent loop can now be offered a different tool surface, and it must be
offered the runner that executes it: a catalogue with no runner would offer the
model a tool that cannot run, and a runner with no catalogue would execute
something the model was never offered. Both are refused.

That seam is what makes the first boundary real. The probe does not simulate a
tool: it writes a file into a sandbox, reads it through the sandboxed tool
surface and offers it to the model, so the bytes that the model would have read
without screening are the bytes that were actually on disk.

A tool result that is not a verified receipt is not shown to the model. A
custom runner that returns an unverified receipt produces a failed call, not a
result.

## What this does not close

The registry is a list of the boundaries that exist in this repository, and it
is only as complete as the list. A new path that shows content to a model is
not caught by the registry until it is added to it, and nothing in the build
enumerates the modules that call a model, so the list can fall behind the code.
The hostile record is one shape of attack: the Phase L heuristic still has
false negatives, an injection spread across several records is still not seen
as one, and content that looks ordinary is still admitted. Screening happens
before content reaches the model, not inside it, so a model that has been
misled by ordinary-looking content is not rescued by the guard. The boundary
registry proves where the guard is applied, not that the guard is sufficient.
