# ratelimit-backtest

**Before you turn on that rate limit: which real users would it block?**

This command-line tool replays your past access logs against a proposed rate
limit and lists the clients it would have turned away.

```sh
npm install -g https://github.com/Hellblazer704/ratelimit-backtest/releases/download/v0.1.0/ratelimit-backtest-0.1.0.tgz
```

![Share of normal clients blocked at each limit, by address and by address and user agent](docs/keys-chart.svg)

*From a real run over 213,205 requests in a [public log](https://doi.org/10.5281/zenodo.20001206)
whose server sits behind a proxy, so nearly every request carries the same
address. "Normal" means every client the
[dataset's labels](#who-is-abusive) don't call abusive. [How to reproduce it](docs/findings.md#1-one-address-can-be-everyone).*

## The problem

A rate limit is usually a guess. Set it too high and it stops nothing. Set it
too low and it blocks an office full of people who share one address, and you
hear about it from them.

Your access log already holds the answer: it records who asked for what, and
when. This tool runs that history through the limiter you plan to use and lists
who would have been turned away.

## Why it matters

The same written limit behaves differently in different limiters. "10 requests a
second" in nginx blocks the second request of two sent 50 ms apart, unless you
also set `burst`. A fixed window allows twice its limit across a window edge. A
backtest is only useful if it decides the way the real limiter does, so this one
is checked against real nginx and real Redis, one decision at a time.

## Key engineering contributions

- **nginx's own arithmetic.** The nginx engine follows the integer maths in
  `ngx_http_limit_req_module.c`: a millisecond clock, excess held in thousandths
  of a request, truncation, and the rule for forgetting idle keys. One effect is
  that `rate=1r/m` really allows 0.96 requests a minute.
- **Checked against the real programs.** On a controlled clock, all 645,000
  decisions match real nginx, Redis and the published `@upstash/ratelimit`
  package. Against stock nginx on the ordinary clock, 178 of 22,437 differ, and a
  1 ms gap between nginx's two clocks is enough to explain each one. The
  [table is below](#benchmark-results), and `ratelimit-backtest validate` repeats it.
- **A controlled clock for unmodified binaries.** A small preloaded library lets
  the test choose the exact millisecond at which nginx and Redis see each request.
- **Honest about coarse timestamps.** Most logs record whole seconds. The tool
  shows how far results move under other placements, and
  [docs/findings.md](docs/findings.md) measures what that uncertainty costs.
- **It doesn't pretend to know who is abusive.** You say so with labels. There is an
  experimental guess, off by default, because it
  [missed every scraper in testing](#who-is-abusive).
- **One pass, bounded memory.** Logs are streamed and put in time order in a small
  buffer. Memory depends on the number of distinct clients, which is capped, and
  on active limiter keys, not on the size of the log.
- **Private by default.** Reports show salted hashes in place of addresses and keys.

## Architecture

```mermaid
flowchart LR
  L[Log files, gzip or stdin] --> P[Parse lines<br>count bad ones]
  P --> R[Reorder buffer<br>puts late lines in order]
  R --> C[Client table<br>errors, probes, user agents]
  R --> T[Place requests<br>within coarse timestamps]
  T --> S1[Policy A, key ip]
  T --> S2[Policy A, key ip+ua]
  T --> S3[Policy B, ...]
  C --> J[Judge clients<br>labels, then heuristics]
  S1 & S2 & S3 --> O[Summarise or search]
  J --> O
  O --> X[Terminal, JSON, HTML]
```

Every policy and key pair has its own limiter state and sees the same requests,
so one pass over the log compares them all.

| Path | What it holds |
| --- | --- |
| `src/parse/` | Log formats, timestamps and line splitting |
| `src/stream/` | Reorder buffer |
| `src/limiters/` | The limiter engines |
| `src/sim/` | Replay, client table, placement and retries |
| `src/analyze/` | Backtest summary, abuse rules and limit search |
| `src/report/` | Terminal, JSON and HTML output |
| `src/validate/` | Comparison with real nginx and Redis |
| `redis/` | Redis Lua scripts that decide the same way as the engines |
| `docker/` | Test images and the controlled clock |
| `studies/` | The timestamp, slow-response and detection studies, and the chart |

## Stack

TypeScript in strict mode on Node 22 or later, with no runtime dependencies. Tests use
Vitest and fast-check. The comparison uses Docker, nginx, Redis,
`@upstash/ratelimit` and about 80 lines of C.

## Install

You need Node 22 or later. This isn't on the npm registry; npm installs the package
attached to the [release](https://github.com/Hellblazer704/ratelimit-backtest/releases):

```sh
npm install -g https://github.com/Hellblazer704/ratelimit-backtest/releases/download/v0.1.0/ratelimit-backtest-0.1.0.tgz
```

Or work from a copy:

```sh
git clone https://github.com/Hellblazer704/ratelimit-backtest
cd ratelimit-backtest
npm ci              # also builds
node dist/src/cli.js --help
```

## Quick start

```sh
ratelimit-backtest run --policy 'nginx:rate=10r/s,burst=20,nodelay' access.log
```

Compare counting by address with counting by address and user agent, and write an
HTML report:

```sh
ratelimit-backtest run \
  --policy 'nginx:rate=10r/s,burst=20,nodelay' \
  --policy 'sliding-counter:limit=300,window=1m' \
  --key ip --key ip+ua \
  --html report.html \
  access.log.2.gz access.log.1 access.log
```

Look for a limit that stops the clients you labelled abusive while blocking at most 0.1% of the rest:

```sh
ratelimit-backtest search --labels labels.txt --max-normal 0.1% \
  --train-until 2026-01-20T00:00:00Z access.log
```

## Usage

| Command | What it does |
| --- | --- |
| `run` | Shows who each policy would have blocked |
| `search` | Looks for the limit that stops most abuse while blocking few normal clients. Needs labels |
| `export` | Prints a policy as nginx configuration |
| `validate` | Compares this tool's limiters with real nginx and Redis, using Docker |

`ratelimit-backtest --help` lists every option.

### Policies

| Policy | Behaves like |
| --- | --- |
| `nginx:rate=10r/s,burst=20,nodelay` | nginx `limit_req`. Use `delay=N`, or neither, to have nginx hold requests back |
| `fixed:limit=100,window=1m` | One counter per window. `align=first` starts the window at the first request |
| `sliding-counter:limit=100,window=1m` | Two counters, the older one weighted. `weighting=upstash` matches `@upstash/ratelimit` |
| `sliding-log:limit=100,window=1m` | Every request time is remembered |
| `gcra:limit=100,window=1m,burst=20` | Evenly spaced requests with a burst allowance |

Repeat `--policy` to compare several. Braces try every value:
`nginx:rate={5,10,20}r/s,burst={10,50},nodelay`. Keep the quotes so your shell
leaves them alone. `count=all` makes blocked requests use up the limit as well,
for the two sliding policies.

### Keys

`--key` sets what the limiter counts by: `ip`, `net` (the /24 or /64), `ua`,
`user`, `path`, `method`, `field:NAME` for a JSON field, `query:NAME` for a query
parameter, or several joined with `+`. A request whose key is empty isn't limited,
as in nginx.

`--client` sets what counts as one client in the results. The default, `ip+ua`,
is only an approximation of a person. Use a field such as `field:user_id` if you
log one.

### Log formats

Common and combined logs from nginx and Apache work as they are, including Apache's
`vhost_combined`, which starts with the site's name. For JSON lines,
usual field names are found automatically, and `--fields time=ts,ip=client.addr`
sets others.

**For the best results, log milliseconds and durations.** Combined logs round the time to
a second, and nginx writes the line when a request *ends*, although it applied the limit when the
request arrived. This format records both, so the tool can work out the start:

```nginx
# in the http block
log_format backtest escape=json
  '{"msec":"$msec","request_time":"$request_time","remote_addr":"$remote_addr",'
  '"request_method":"$request_method","request_uri":"$request_uri",'
  '"status":"$status","http_user_agent":"$http_user_agent"}';
access_log /var/log/nginx/backtest.log backtest;
```

```sh
ratelimit-backtest run --duration request_time:s \
  --policy 'nginx:rate=10r/s,burst=20,nodelay' /var/log/nginx/backtest.log
```

`access_log` lines at one level replace those inherited from above, so repeat your existing one beside it.

Lines that can't be read are skipped, counted by reason and reported. Lines out of
order are put back in order if they are within `--reorder` (60 seconds) of the
newest line. Later ones are moved forward, counted and reported, never dropped.

### Who is abusive

You decide, with a file of labels, one per line. The first match wins, and every
client without a match counts as normal:

```text
abusive ip 203.0.113.0/24
normal ua Uptime-Kuma
abusive ip 198.51.100.7 ua python-requests
```

Pass it with `--labels`. Without labels, `run` just reports who would be blocked, and
`search` stops and asks for them.

`--experimental-judge` guesses instead, for clients without a label: 3 requests for known
attack paths, or 4xx answers to at least half of 20 or more requests. **Don't trust it on its
own.** On made-up clients whose nature was known, it caught every path scanner and password
guesser, but it missed all 400 scrapers and accused a harmless broken app 100 times out
of 100. It never looks at request rate, because judging a rate limit by a rate is circular.
[The study](docs/findings.md#4-telling-abuse-from-use) has the details.

An address with 5 or more user agents is marked "maybe shared". That is also a
heuristic: a scanner that changes its user agent looks the same.

### Unusual clients

`--unusual 10` also lists the 10 clients whose rhythm, mix of paths and error rate
are furthest from the typical client's. It is a reading list for a person. Nothing
else uses it, and unusual doesn't mean abusive.

### From result to nginx

```sh
ratelimit-backtest export --policy 'nginx:rate=10r/s,burst=20,nodelay' --key ip
```

This prints the `limit_req_zone` and `limit_req` lines. They start in nginx's dry-run
mode, which logs what would be blocked without blocking it. `search` prints the same
lines when it suggests an nginx policy.

### Privacy

Addresses and limiter keys appear as salted hashes, such as `addr-3f9c0a1b2c`. The salt
is random for each run, so hashes can't be matched across reports unless you set
`--salt`. `--show-addresses` prints the real values. User agents are never hidden.

### Retries

A log can't show how clients would react to being blocked. `--retries 3` assumes
they try again up to 3 times, waiting twice as long each time, and reports the
extra load. It is off by default.

### Exit codes

`0` success, `1` when `--fail-above` is exceeded or `validate` finds a mismatch, `2` for bad usage or unreadable
input.

## API

```ts
import { createLimiter, parsePolicy } from 'ratelimit-backtest';

const limiter = createLimiter(parsePolicy('nginx:rate=10r/s,burst=2'));
limiter.decide('203.0.113.7', Date.now()); // { outcome: 'allow', delayMs: 0, excess: 0 }
```

| Export | Purpose |
| --- | --- |
| `parsePolicy(text)`, `formatPolicy(policy)` | Convert between text and policy objects |
| `createLimiter(policy)` | A limiter with `decide(key, nowMs)`, which returns `allow`, `delay` or `block` |
| `backtest(options)` | What `run` does, as a promise of a result object |
| `search(options)` | What `search` does |
| `parseKey(text)`, `parseLabels(text)`, `judge(client, labels, rules)` | Building blocks for the options above |
| `UsageError` | Thrown for problems the caller can fix |

The JSON output of the command line has a `schemaVersion`, now 1.

The scripts in `redis/` can be used on their own. Each takes one key and returns 1
to allow or 0 to block; the arguments are listed at the top of each file.

## Testing

```sh
npm test                             # 167 unit, property, fuzz and command-line tests
ratelimit-backtest validate          # compares with real nginx and Redis
```

`validate` needs Docker. It starts small containers that publish no ports, and removes
them when it finishes. On Windows with Docker inside WSL, add `--docker "wsl docker"`.
CI runs both.

## Benchmark results

### Agreement with real limiters

`ratelimit-backtest validate --seeds 3 --requests 5000 --seconds 20`, on nginx 1.28.3,
Redis 8.12.2 and Docker 29.1.3 in WSL2 (kernel 6.18), on an Intel Core Ultra 5 225H.
The traffic is generated to land on window edges and bursts, with seeds 1 to 3.

| Clock | Compared with | Algorithm | Policies | Decisions | Mean disagreement | Worst policy and seed |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Controlled | nginx | nginx | 12 | 180,000 | 0% | 0% |
| Controlled | nginx, exported configuration | nginx | 4 | 60,000 | 0% | 0% |
| Controlled | Redis scripts | fixed | 4 | 120,000 | 0% | 0% |
| Controlled | Redis scripts | sliding-counter | 2 | 60,000 | 0% | 0% |
| Controlled | Redis scripts | sliding-log | 2 | 60,000 | 0% | 0% |
| Controlled | Redis scripts | gcra | 3 | 90,000 | 0% | 0% |
| Controlled | `@upstash/ratelimit` | fixed | 2 | 30,000 | 0% | 0% |
| Controlled | `@upstash/ratelimit` | sliding-counter | 3 | 45,000 | 0% | 0% |
| **Ordinary** | **stock nginx** | nginx | 6 | 22,437 | **0.71%** | **1.80%** |

- **Controlled clock** means the unmodified nginx and Redis programs were told the time by
  the test, so both sides see each request at the same millisecond. It shows that the
  arithmetic is the same. It doesn't mean a backtest of your log is 100% right.
- All 61,663 excess values that nginx logged there are equal to the engine's too.
- **Ordinary clock** is stock nginx in real time. This figure moves between runs, from under
  0.05% to 0.79% while building this, because it depends on how nginx's two clocks happen to line up
  within a millisecond. [How that was found](docs/findings.md#3-matching-nginx-and-redis). The Redis scripts were not compared this way.
- The Redis rows are this project's own scripts, run twice: with the server's time and
  with the caller's.

The full result is in [docs/data/validation.json](docs/data/validation.json).

### What coarse timestamps cost

A backtest is limited by its log far more than by its arithmetic. On generated traffic with
known arrival times, rounding to whole seconds and using the default placement kept the share
of blocked requests within 1.8 percentage points of the truth in all 27 combinations tried.
Which requests were blocked was less reliable: 4% of decisions were wrong on average and 21%
at worst. Windows made of whole seconds that start on the second are unaffected.
[The study](docs/findings.md#2-one-second-timestamps) has the details.

Slow responses cost more. With about a fifth of responses taking 0.1 to 2 seconds, a combined log
gave 39.7% blocked where nginx itself counted 43.2%, the worst of three limits. A log with milliseconds and durations gave the
right count for every address. [How that was measured](docs/findings.md#slow-responses).

### Speed

A made-up combined log of 10,000,000 lines (2.0 GB, 200,000 clients), on a cloud machine with 4 virtual
CPUs (Xeon, 2.1 GHz), 16 GB of memory, Linux 6.18 and Node 22.24. Three runs each, one after another:

| What was run | Median (range) | Lines a second | Peak memory |
| --- | ---: | ---: | ---: |
| One nginx policy, no timing range | 58.8 s (58.4 to 59.3) | 170,000 | 688 MB |
| One nginx policy, default timing range | 87.9 s (87.6 to 89.3) | 114,000 | 731 MB |
| Five policies by two keys, no timing range | 134.1 s (129.3 to 141.0) | 75,000 | 790 MB |

Most of the peak is garbage that Node hadn't cleared yet. The data in use stayed near 146 MB from the
2 millionth request to the last, and with Node's heap capped at 260 MB the first case peaked at 283 MB.
If memory is short, set `NODE_OPTIONS=--max-old-space-size=260`, or more if you have more clients.
[How this was measured](docs/findings.md#6-ten-million-lines).

## Trade-offs

- **Exact engines over a general one.** Each limiter copies a particular
  implementation, quirks included. That is more code than one configurable
  bucket, but a general model gets the edges wrong.
- **Moving late lines over rejecting them.** A line too late to sort is moved
  forward in time. That can overstate a burst, so it is always reported.
- **Asking over guessing.** `search` refuses to run without labels, which is less
  convenient. A guess that is wrong about who is abusive gives a confident, wrong limit.

## Known limitations

- A log shows what clients did without the limit. Real clients may slow down,
  retry or leave.
- Many logs record a request when it ends, to the second. The share blocked usually
  holds up when responses are fast, but which exact requests are blocked often doesn't. The timing
  range covers rounding only, not slow responses, and it isn't a guarantee.
  [Log milliseconds and durations](#log-formats) to avoid both.
- The default client, an address and user agent together, merges people with the same
  browser behind one address and splits one person with two browsers.
- A policy applies to every request in the log. To test a limit meant for some paths, filter
  the log first, for example `grep ' /api/' access.log | ratelimit-backtest run ... -`.
- If a limit was already active, the log shows traffic shaped by it. The tool says so when it
  finds 429 answers, but nginx answers 503 unless told otherwise, and those aren't flagged.
- With 1,000,000 clients tracked, any more are counted together (`--max-clients`).
- An exported `net` key covers the /24 of IPv4 addresses only, not the /64 of IPv6.
- If your server is behind a proxy and logs the proxy's address, a limit by
  address can't be judged. The tool warns when a log looks like this.
- One corrupt line with a timestamp far in the future makes every later line look
  late. The warning's "largest step back" gives it away.
- nginx: one `limit_req` per location, and a zone that never fills up. A full zone
  evicts keys early, which this doesn't model.
- Limiters built on Redis INCR and PEXPIRE can go either way in the exact millisecond a
  window ends. The script here stores the window's start to avoid that.
- The Redis comparison uses one server. It doesn't cover replication, clusters or
  several application servers with different clocks.

## Future improvements

- Several nginx limits on one location.
- Reading a policy straight from an nginx configuration file.
- Envoy and HAProxy limiters, checked in the same way.

More detail: [design walkthrough](docs/design.md) and [findings](docs/findings.md).

## Related tools

[ratesim](https://github.com/Gulliby-development/ratesim) replays a simple request log
through a fixed window, a sliding log and a token bucket, explains each decision and suggests
a limit. It is a good fit if your log is already in its format. This project adds web server
log formats, the clients behind the numbers, and the comparison with real nginx and Redis.
Cloudflare has a [Request rate analysis](https://developers.cloudflare.com/waf/rate-limiting-rules/find-rate-limit/)
tab for Enterprise customers.

## Licence

[MIT](LICENSE)
