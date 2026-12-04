# Local comparison mission console — Blueprint phases 02, 03, 05 and 15

A direct operator interface to the merged parallel comparison and durable publication runtime. No public routes, model service, new dependencies or automatic approval. On a trusted POSIX host with Node 22, create a private working directory with private output directory (mode 0700) and separate input directory; populate two to four synthetic UTF-8 files. The ledger must be outside both directories.

Example (run from the repository with an interactive terminal):

```sh
mkdir -m 700 -p /tmp/eternyx-comparison-demo/input /tmp/eternyx-comparison-demo/output
printf 'alpha alpha\n' > /tmp/eternyx-comparison-demo/input/a.txt
printf 'beta alpha\n' > /tmp/eternyx-comparison-demo/input/b.txt
node src/comparison-report-cli.mjs run /tmp/eternyx-comparison-demo/ledger.sqlite /tmp/eternyx-comparison-demo/input /tmp/eternyx-comparison-demo/output report.json example1 alpha a.txt b.txt
```

Review each displayed read digest, then the full comparison manifest (including source content), then the exact publication manifest. Type each displayed APPROVE hash independently; anything else, including EOF, cancels that stage. The executable rejects piped input for execution. The operator must review the text and not blindly copy approval hashes. The library driver is a trusted local API, not an authentication boundary. Terminal control and formatting characters in evidence are escaped as JSON. Report IDs are printed in publication reviews and results.

Use the same ledger, directories, output filename and source names for historical inspection; replace run and its event/query with inspect and the printed publication record ID. The observe command uses identical arguments to inspect and explicitly checks current output bytes without retry. These commands do not request a new publication and reject a missing ledger. Historical output is summarized without returning full source text; inspection may persist expiry/clock bookkeeping in the ledger. A pending publication after interrupted execution requires fresh matching read/comparison approvals and its original publication hash; a cancelled or consumed publication event cannot be revived.

This console intentionally supports one configured output filename per ledger, two to four bounded local files, and fixed literal/statistical comparison only. It is not a general-purpose autonomous agent, authenticated tenant service or sandbox. Source text and report remain plaintext in the private ledger and output. No production changes or paid infrastructure. Tests use actual files and workers through the operator driver, plus executable non-TTY rejection; they do not simulate a real human TTY session.
