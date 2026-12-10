# Verified Multi-step Intelligence 1.0

Extends the existing governed model loop and verified objective runner; no parallel runtime. The trusted caller's optional synchronous call guard is a narrowing gate, after registry validation and before authorization, ledger admission or execution. Only an exact true allows a call; errors and other return values refuse. Model output cannot set this gate. Single-step verified objectives now reject even numerically equivalent substitutions before any grant.

Two new exact objective formats:
- Sum column totals [[3,1],[2,6]]
- Summarize column totals [[3,1],[2,6]]

The first turn must request data.columnTotals on the original rectangular integer table. A later model turn may request math.sum or math.summary (as specified by the objective) on the exact totals array extracted from the verified first receipt. Calls in the same model turn are refused, so a guessed intermediate result is not observation. Both receipts are reverified independently and the final compact JSON must match the complete outputs in the form {"columns":{"rowCount":2,"totals":[5,7]},"aggregate":{"sum":12}}. Wrong order, omitted work, equivalent substitutions and fabricated final answers do not establish objective verification.

This is bounded dependency orchestration over two existing tools. It does not train a model, prove general reasoning accuracy, extend hosted access, establish independent external truth, or qualify a provider. Synthetic transport tests exercise the runtime with actual local verified tools; real model acceptance remains separate. No credentials, paid infrastructure, deployment, new dependencies, or database changes.
