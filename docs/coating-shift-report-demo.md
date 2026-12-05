# Eternyx field demo: Coating Shift Report

Open `examples/field-tools/eternyx-coating-report.html` on a computer in a browser. No installation, server, account, or internet connection is needed. Select **Load labeled example**, then **Generate draft**. Review the flagged missing DFT and holiday-test entries, edit the draft, and try **Download text**. Copy works when clipboard access is available; otherwise the tool selects the text.

This prototype formats **labeled** shift notes and lets you assign **unlabeled** lines to fields explicitly. For that path, load the rough example or paste one item per line, open **Sort unlabeled lines**, choose fields, then generate a draft. Source notes remain unchanged. Editing the source resets the line assignments and leaves the old draft until you explicitly regenerate it. It does not use a model to infer facts from prose. Repeated fields keep every value. Unrecognized lines are included under unclassified notes for human review. It does not evaluate specification limits, invent readings, sign reports, or replace approved QA/QC records. Nothing is saved unless you explicitly copy or download it. Use synthetic examples for demos; do not load client information while screen sharing.

## Quick feedback session

Show a real supervisor the synthetic example without explaining the controls first. Ask them to generate and review it. Measure time to a draft they would consider usable. Ask what is missing and whether their team would try the same workflow on a typical shift. A second session or a concrete pilot commitment is stronger evidence than a compliment. Neither the demo nor this PR enables payments, deployment, or background execution.

## Tests

`node --test test/coating-shift-report-demo.test.mjs` checks the standalone document, input handling, example controls, and report export logic.
