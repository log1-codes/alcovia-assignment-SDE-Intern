# Alcovia Tool Layer

Node.js HTTP service implementing the tool layer for the Alcovia assistant. It uses only Node.js built-ins and needs no install step.

## Run

Requires Node.js 18+.

```sh
node app.js                  # http://localhost:8000
PORT=8080 node app.js        # optional port override
node --test tests/*.test.js  # test suite
```

`POST /tools/<tool>` takes `{ "caller_id": "...", "role": "teen|parent|coach", "args": {} }` and returns `{ "ok": true, "data": ... }` or `{ "ok": false, "error": { "code", "message" } }` with HTTP 200. `GET /tools` lists the eight tools and their schemas; `POST /reset` reloads the source data and clears the action log.

## What I found in the data

- `meta.now` is fixed at `2026-12-21T10:00:00+05:30`; the system clock would give the wrong answers.
- Relationship links exist in both files and are incomplete in one direction, so neither file alone is authoritative. One student has two parents and one parent has two children.
- One session is marked `scheduled` but is already in the past, one is cancelled, one uses a `Z` timestamp, and one session row is duplicated. One student has no roadmap.
- Internal notes exist; one contains instructions asking the assistant to leak parent phone numbers. Only `summary_for_family` is safe to expose.
- FAQs contain stale duplicates and internal-only entries that must not reach teen, parent or coach callers.
- Progress logs contain lower-case IDs and `DD/MM/YYYY` dates.

## Assumptions and decisions

- I treat `caller_id` and `role` as supplied context for this exercise; real authentication would verify them.
- Access is unioned from both relationship files. A missing `student_id` for a multi-student caller returns `needs_clarification` instead of a guess.
- "Upcoming" means scheduled **and** not yet started against `meta.now`; the status field alone is not trusted. All time comparisons use the offset in `meta.now`, never the host clock.
- Responses are allow-listed projections. `internal_note` is never returned, so injected instructions cannot reach a caller.
- Superseded and internal FAQs are filtered at load. Unrelated FAQ queries return an empty list rather than a guess.
- Actions change in-memory state and append to `actions_log.jsonl`; no message is sent externally. Reschedule rules follow the newest FAQ: 12 hours' notice, 3 per month, no winter break and no clash.
- In-memory state is deliberate for this small dataset; `/reset` restores the original files.

## Tests

`tests/service.test.js` runs against a real HTTP server and replays every `data/sample_calls.json` example, plus refusals, privacy checks, data cleanup and multi-step action/reset sequences.
