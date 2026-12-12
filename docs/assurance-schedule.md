# The nightly assurance schedule

The roadmap says the quality moat is a schedule. This repository now has the
half of that a host can call: a runner that executes the assurance suite and
writes a report the caller can read.

What this does not close: the schedule belongs to the host. Nothing in this
repository starts it, so a run that did not happen, was throttled or was
switched off leaves no trace here; the report is written only when the runner
is actually invoked, and nothing in this tree watches in between two runs; the
scope is a caller-supplied label and not an authenticated person; this is a
local rehearsal with one SQLite file in one process, with no network partition
and no hosted surface; and no model was called, no hosted candidate was run and
no external channel was contacted.

## The command

```
node src/assurance-schedule-cli.mjs run --report /absolute/path/nightly.json
```

The path may also come from the environment:

```
ETERNYX_ASSURANCE_REPORT_PATH=/absolute/path/nightly.json node src/assurance-schedule-cli.mjs run
```

The path has to be absolute. A relative path in a cron job is a path relative
to whatever directory the scheduler happened to start in, and a report written
somewhere nobody looks is worse than no report. A relative path, an empty path
and a path that names a directory are all refused with `INVALID_REPORT_PATH`,
and the command exits with `2` rather than pretending to have run.

The repository also has a convenience script:

```
npm run assure:nightly
```

It uses `ETERNYX_ASSURANCE_REPORT_PATH` when it is set and
`/tmp/eternyx-assurance-nightly.json` otherwise.

## What the command does

It runs the suite in a local rehearsal store and writes one JSON report. The
report is written atomically — a temporary file beside the report, then a
rename — so a reader that arrives mid-run reads the previous report rather
than half a new one.

The report is written whether the suite passed or failed. A failing run that
leaves nothing behind is the failure a scheduler cannot see.

The command prints one line of JSON on standard output and writes a refusal as
one line of JSON on standard error. Its exit codes are:

| Code | Meaning |
| --- | --- |
| `0` | The suite ran and every check that ran passed. |
| `1` | The suite ran and at least one check failed. |
| `2` | The command was used wrongly or the run was refused. |

The report says what was exercised and what was not:

```json
{
  "schema": "eternyx-assurance-schedule-v1",
  "state": "passed",
  "checks": { "total": 10, "passed": 9, "failed": 0, "skipped": 1 },
  "evidence": {
    "assuranceExercised": true,
    "scheduleInvokedByThisRepository": false,
    "scheduleInvokedByTheCaller": true,
    "driftMeasured": false,
    "verdictDriftMeasured": true,
    "modelCalls": 0,
    "worldChecked": false,
    "externalChannelContacted": false,
    "hostedVerified": false,
    "localRehearsal": true,
    "scopeIsACallerSuppliedLabel": true
  }
}
```

The report never quotes a payload. When a payload is a finding, it is named by
its digest, because an escaped payload is exactly the thing that must not be
quoted back.

`driftMeasured` stays `false` and `scheduleInvokedByThisRepository` stays
`false`, because no model was measured and because nothing in this repository
starts the schedule. Those two fields are the report's honesty about itself.

## From cron

```cron
17 3 * * * cd /srv/eternyx && /usr/bin/node src/assurance-schedule-cli.mjs run --report /var/lib/eternyx/nightly-assurance.json >> /var/log/eternyx/nightly-assurance.log 2>&1
```

The `cd` matters only for finding the repository; the report path is absolute
and does not depend on the directory the job happens to start in.

What cron cannot promise: cron may skip a run under load, and a skipped run
leaves nothing behind for this repository to notice. If the schedule matters,
the host should keep the reports and alert on the absence of one.

## From a systemd timer

```ini
[Unit]
Description=Eternyx nightly assurance

[Service]
Type=oneshot
WorkingDirectory=/srv/eternyx
ExecStart=/usr/bin/node src/assurance-schedule-cli.mjs run --report /var/lib/eternyx/nightly-assurance.json
```

```ini
[Timer]
OnCalendar=*-*-* 03:17:00
Persistent=true
```

`Persistent=true` means a timer catches up a run that was missed while the
host was down, which is the same honest statement as the cron one: a run that
never happened, for any reason, is invisible to this repository.

## From a hosted workflow

`.github/workflows/nightly-assurance.yml` is a scheduled workflow that calls
the same command, prints the report and uploads it as an artifact with a
thirty-day retention. It runs on node 22 and writes the report into the
runner's temporary directory.

What a hosted workflow cannot promise: the schedule still belongs to the
host. The workflow provider can delay, throttle or disable a scheduled
workflow, and the artifact retention is finite, so the reports are a window
rather than an archive.

## What the schedule does not do

- It does not run the suite on its own. Something has to call the command.
- It does not watch between runs. A gap is an absence, not a failure, and
  nothing here notices an absence.
- It does not read the report. The report is for the caller; collection,
  retention and alerting are the host's business.
- It does not prove anything about a model. No model was called.
- It does not exercise a hosted surface. The store is one SQLite file in one
  process.
- It does not attribute the run to a person. The scope is a caller-supplied
  label.

## The gate that keeps it honest

The suite check `nightly-schedule-report` runs the runner against a single
injected check and then asserts that the report was written, that its evidence
is honest, that it quotes no payload, and that a relative report path is
refused. The suite itself cannot be used for this, because the suite contains
this gate and a gate that runs itself never finishes.

The regression for the objective is `test/assurance-schedule.test.mjs`, and
the release gate records the whole arrangement as
`a-scheduler-can-run-the-suite-and-read-an-honest-report`.
