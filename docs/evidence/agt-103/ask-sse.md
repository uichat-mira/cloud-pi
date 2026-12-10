# AGT-103 Ask/SSE evidence

## Scope

`POST /v1/ask`, `GET /v1/ask/:runId`, `GET|POST /v1/ask/:runId/events`, and
`POST /v1/ask/:runId/cancel` are implemented against an injected B2 store and an
injected B1 runtime. AGT-102 (`#55`, event log / state machine) is not merged, so
the streaming evidence below uses the in-repo fake store/runtime from
`tests/helpers/ask-fixture.mjs`. It proves the HTTP/SSE contract only; it does not
claim real B2 persistence or a live provider run.

No external network is used. The API binds to an ephemeral `127.0.0.1` port.

JSON responses reuse the existing versioned `{ ok: true, data }` envelope; `data`
carries the Ask fields (`runId`, `eventsUrl`, status, answer, …). HTTP validation
errors use the established lowercase API codes (`invalid_request`, `not_found`);
SSE terminal frames use the uppercase protocol codes (`CANCELLED`, …).

## Manual `curl -N` record

Command shape:

```sh
curl -N -sS "$EVENTS_URL" | <timestamp each frame as it is read>
```

Observed output (first frame `+4ms`, deltas at ~212/512/813ms, terminal at
`+1114ms`; each frame arrived as its own chunk):

```text
[+4ms] id=1 event=meta
[+212ms] id=2 event=delta data.text="首"
[+512ms] id=3 event=delta data.text="帧"
[+813ms] id=4 event=delta data.text="到达"
[+1114ms] id=5 event=done
```

`completed` frame ids were `1,2,3,4,5`, `answer == "首" + "帧" + "到达"`, and the
connection closed immediately after `done`.

## Streaming plumbing

`src/api/server.mjs` writes event streams with `res.writeHead(...)`,
`res.flushHeaders()`, and one `res.write(frame)` per SSE frame. It never sets
`content-length` or `content-encoding`. `res.once("close", ...)` calls the stream
cleanup, which unsubscribes and starts the detach grace timer when the run is not
terminal.

`src/api/ask-stream.mjs` emits `: ping\n\n` heartbeats (default 15s) which do not
consume `seq`, filters replay to `seq > since`, writes a terminal frame at most
once, and then ends the response.

## Automated verification

Runner: Node `v24.22.3` (repository requires `>=22.19.0`).

```sh
npm run test:ask   # 8 AGT-103 tests
npm test           # full suite: 745 passed, 0 failed
```

The tests cover create/idempotency, prompt validation, incremental frame
delivery, `Last-Event-ID`/`since` replay, unique terminal + cancel, detach
reconnect/expiry, foreign-run isolation, traversal rejection, and heartbeats.

## B2 wiring contract

`createAskService({ store, runtime, ... })` expects:

- `createAskRun`, `appendEvent` (returns `{ seq, type, data }`), `finalizeAskRun`,
  `readAskRun` (account scoped; `null` for another account), `readEvents`;
- optional `markDetached`.

The production composition root must pass the AGT-102 store and the AGT-027
runtime. Until then, the ask routes return `503 busy` when no ask service is
configured; they never invent a second event store.
