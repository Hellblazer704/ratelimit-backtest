# Design walkthrough

A guide to how the tool works and why, for reading before the code or for explaining it to
someone else. It ends with questions worth being able to answer.

## The path of one request

1. **A line arrives** (`src/parse/`). Files are read in chunks and split on newline bytes. Each line
   is decoded separately, and lines over 64 KB are skipped without being stored. A parser turns
   the line into a `LogRecord` or a reason for rejecting it. Nothing is dropped silently.
2. **It is put in order** (`src/stream/reorder.ts`). Servers log requests when they finish, so
   lines are slightly out of order. A heap holds the last 60 seconds of log time and releases the oldest
   record first. A record that arrives after its place has gone by is moved forward and counted.
3. **Its client is noted** (`src/sim/clients.ts`). Each client has a few counters: requests,
   errors, attack paths, and small summaries of its rhythm and paths. No list of
   requests is kept.
4. **It gets a millisecond** (`src/sim/placement.ts`). Requests sharing a whole-second
   timestamp are spread over that second.
5. **Every limiter decides** (`src/sim/lane.ts`). Each policy and key pair is a *lane* with its own limiter
   and counts. All lanes see the same stream, so one pass compares them all.
6. **Clients are judged at the end** (`src/analyze/`), by your labels, or by an experimental
   guess if you switch it on. That happens after the replay, so it can't influence the limiters.

## The limiters

| | State per key | Allows | Weak spot |
| --- | --- | --- | --- |
| Fixed window | start, count | `limit` per window | Twice the limit across a window edge |
| Sliding counter | two counts | `limit`, with the old window weighted | Assumes the old window was evenly spread |
| Sliding log | up to `limit` times | exactly `limit` in any window | Memory grows with the limit |
| GCRA | one time | a steady rate, plus a burst | Harder to explain to users |
| nginx | excess, last time | a steady rate, plus a burst | Rounding, and it forgets idle keys |

nginx's rule in one line, all in whole numbers:

```text
excess = max(0, excess - rate * elapsed_ms / 1000 + 1000)
```

`rate` is in thousandths of a request per second and each request adds 1000. If the result
is over `burst * 1000` the request is rejected and nothing is saved. Otherwise the new
excess is stored, and whatever is above `delay * 1000` is made to wait.

GCRA stores the time at which the next request would be exactly on schedule. A request is
allowed if it isn't too far ahead of that schedule. It behaves like a token bucket with a single number of
state.

## Decisions and their reasons

**Copy the real arithmetic.** A textbook leaky bucket gives nearly the same answers as nginx, and
"nearly" hides exactly the edge cases a limit is about. Copying the integer maths
made a decision-by-decision check possible.

**Control the clock.** Comparing against a server in real time leaves a doubt of a millisecond on every
request. Preloading a library that replaces the clock functions leaves the server's code untouched and
removes the doubt. The run on the ordinary clock then checks the method itself.

**Don't guess who is abusive.** The first version judged every client by attack paths and error
answers. A study on made-up clients showed it missing every scraper and accusing a harmless broken app every
time, so the guess is now off by default and marked experimental. `search` needs labels, because
its answer is only as good as the judgement behind it.

**Don't define abuse by rate.** Calling fast clients abusive and then finding a limit that stops fast clients
proves nothing. Even the experimental guess ignores rate.

**Keep a holdout.** `search --train-until` chooses a limit on earlier traffic and reports how it does on
later traffic. A limit chosen and scored on the same traffic looks better than it is.

**One thread.** Lanes are independent, so they could run on worker threads. Profiling a generated log with
150,000 clients put reading, ordering and client tracking at about 14 µs a line, and each extra lane at about
1.6 µs. An ordinary run has few lanes, so threads would gain little and each would need its own copy of every record. A
search with 45 lanes would gain; that is the case to build threads for. (These are rough figures from a busy laptop.)

**No runtime dependencies.** The tool handles sensitive logs, so there is less to trust. A
Redis client for the comparison took about 100 lines.

**The right queue.** The nginx engine first used a `Map` as its least-recently-used queue, deleting and
re-adding a key on each request. That was correct but made V8 rebuild the table again and again. The linked list that
nginx itself uses made a lane over three times faster.

## Untrusted input

Anyone who can send a request can write to a log. So:

- control characters are made visible before they reach the terminal
- everything is escaped in the HTML report, whose content policy also forbids scripts
- line length, client count and the lists of blocked keys are capped
- patterns are written so that hostile lines can't make them slow, and a test checks it
- a query-parameter name is checked before it goes into exported nginx configuration

## Questions to be ready for

1. *Why did a "10 requests a second" nginx limit block a client that sent two?* Without `burst`, nginx wants
   100 ms between requests.
2. *Why is 0% disagreement not the same as a perfect backtest?* It says the arithmetic matches when the times are
   known. A log rarely knows them.
3. *Why can the number blocked be right while the individual decisions are wrong?* Shifting requests inside a second
   changes which one goes over the limit more than it changes how many do.
4. *How would you limit by client behind a proxy?* Restore the real address first (nginx's realip module, trusting
   only your proxy), or use an API key.
5. *Why store the window's start in Redis instead of using key expiry?* In the millisecond a key is due, Redis may or may
   not have deleted it.
6. *What happens to memory if an attacker uses a new address for each request?* Clients stop being tracked one by
   one at the cap. Idle limiter keys are forgotten as real limiters forget them.
7. *What would you do for several application servers sharing one Redis?* Use the server's time, not the caller's,
   so that clock differences between them don't matter.
