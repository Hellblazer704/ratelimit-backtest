# Findings

What came out of building and testing this tool, including what didn't work.
Every number is from a run described beside it.

## 1. One address can be everyone

**Data.** Apache logs of "Organization X" from Zenodo record
[20001206](https://doi.org/10.5281/zenodo.20001206) (MIT licence): 213,205
requests over two weeks in 2025. The publisher had already replaced the addresses.

213,192 of those requests carry the same address, with more than 1,000 user agents. The
server sits behind a proxy, and the log holds the proxy's address. A limit by address
there is one limit shared by everybody:

| Sliding counter, per minute | Normal clients blocked, by address | By address and user agent |
| ---: | ---: | ---: |
| 10 | 83.8% | 18.4% |
| 20 | 57.9% | 15.9% |
| 30 | 44.2% | 9.0% |
| 60 | 9.6% | 0.72% |
| 100 | 1.9% | 0.08% |
| 200 | 0.08% | 0% |

There are 1,250 normal clients. One "client" here is one address and user agent, so
several people with the same browser count as one. "Normal" means not labelled abusive. The
labels are the dataset's own rules that name a user agent, plus its two uptime
monitors marked normal. They mark 6 clients, with 174 requests, as abusive.

The tool now warns when one address with several user agents sends at least half of all
requests.

**Who counts as abusive decides the answer.** With those labels, the search suggests
`nginx:rate=5r/s,burst=20,nodelay` by address and user agent. It stops 55% of the abusive requests and
touches 4 normal clients. An earlier version also guessed at abuse from errors and attack paths. On
the same log it judged 45 clients abusive, and its best limit, 60 a minute, stopped 10% of
their requests. The traffic was the same and so were the candidates. Only the judgement changed, which is one
reason the guess is now off by default.

One caution about the 55%: the limit was chosen and scored on the same log, and 174 requests are few.

```sh
bash scripts/fetch-logs.sh
node dist/src/cli.js run --policy 'sliding-counter:limit={10,20,30,60,100,200,300,600,1000},window=1m' \
  --key ip --key ip+ua --top 0 --trials 0 --labels data/organization-x.labels \
  --json out/orgx-keys.json data/organization-x.log
node dist/studies/chart.js out/orgx-keys.json docs/keys-chart.svg
node dist/src/cli.js search --key ip+ua --key ip --max-normal 1% \
  --labels data/organization-x.labels data/organization-x.log
```

### Another log, totals only

**Data.** The [NASA Kennedy Space Center log](https://ita.ee.lbl.gov/html/contrib/NASA-HTTP.html)
for July 1995: 1,891,714 requests from 81,982 hosts. It may be redistributed. Its authors ask that nobody
analyse more than general traffic patterns, so only totals are given here.

| Policy, by address | Requests blocked | Hosts blocked |
| --- | ---: | ---: |
| `nginx:rate=1r/s,burst=20,nodelay` | 54 | 2 |
| `nginx:rate=2r/s,burst=50,nodelay` | 0 | 0 |
| `fixed:limit=60,window=1m` | 15 | 1 |
| `sliding-counter:limit=60,window=1m` | 41 | 3 |
| `gcra:limit=60,window=1m,burst=20` | 56 | 2 |

The five policies all mean "about 60 a minute" or more, yet they block from 0 to 56 requests.
The last line of the file is cut off and was the only one that couldn't be read.

## 2. One-second timestamps

Most logs record whole seconds, but limiters count milliseconds. To measure what that
loses, `studies/timestamps.ts` generates traffic with known arrival times, rounds it to
seconds, puts the requests back within each second in three ways, and compares every
decision with the truth. There are 3 kinds of traffic and 9 policies, so 27 combinations.
The traffic is synthetic: 200 clients for one hour each.

| Placement within the second | Largest error in share blocked | Wrong decisions, mean | Wrong decisions, worst |
| --- | ---: | ---: | ---: |
| `spread`: evenly | 1.7 points | 4.0% | 21.1% |
| `random` | 6.6 points | 7.4% | 49.2% |
| `start`: all at the first millisecond | 40.8 points | 12.5% | 50.1% |

- **Even spacing is the default because of this.** Random placement was the first default. Spacing
  was at least as good in all 27 combinations.
- **How many is easier than which.** The share blocked can be right while a fifth of
  individual decisions are wrong. Don't tell one customer that they would have been
  blocked at 10:15:03 because of a one-second log.
- **Whole-second fixed windows lose nothing.** `fixed:limit=10,window=1s` had no wrong
  decisions, because its windows start on the second.
- **The timing range isn't a bound.** The first design treated `start` as the strictest
  case. A sliding log disproved it: with everything at the start of its second, each
  second becomes one clean window and *fewer* requests are blocked. The truth fell
  outside the span of the three placements in 3 of 27 combinations.

### Slow responses

nginx applies the limit when a request arrives but writes its log line when the request ends, so slow
requests are logged late. A review of this project pointed out that this can cost more than rounding
does. `studies/slow-responses.py` measures it: stock nginx 1.24.0 runs each limit in dry-run mode and
records which requests it would have blocked, while generated browsers, pollers and scrapers
fetch files that take up to 2 seconds. One run of 50 seconds, on Linux with 4 virtual CPUs (Xeon, 2.1 GHz):

| Policy, by address | Requests | nginx | Combined log | JSON, end time | JSON, start time |
| --- | ---: | ---: | ---: | ---: | ---: |
| `nginx:rate=5r/s,burst=10,nodelay` | 20,326 | 43.2% | 39.7% | 40.3% | 43.2% |
| `nginx:rate=2r/s,burst=20,nodelay` | 20,267 | 35.7% | 35.1% | 35.2% | 35.7% |
| `nginx:rate=60r/m,burst=30` | 20,296 | 42.9% | 42.6% | 42.7% | 42.9% |

- 22% to 23% of requests took 0.1 seconds or more.
- Milliseconds alone barely help. What matters is the start time, which needs the duration as well.
- With start times, the count of blocked requests was right for all 196 addresses under each policy. From the
  combined log it was wrong for 55 to 152 of them.
- The timing range that the tool prints covers rounding only, so the truth can lie well outside it here.

The README has [a log format](../README.md#log-formats) that records what is needed.

```sh
python3 studies/slow-responses.py
```

```sh
node dist/studies/timestamps.js docs/data/timestamps.json
```

## 3. Matching nginx and Redis

The results are in the [README](../README.md#agreement-with-real-limiters). This is what it
took.

**The clock.** nginx decides by its own clock, so a test can't normally know the millisecond it
used. A small preloaded library gives the unmodified programs a clock that the test
sets before each request. With that, every one of 180,000 nginx decisions matched, and so did
all 61,663 excess values it logged.

**The ordinary clock.** Agreement under a controlled clock could hide a mistake in
the control itself, so stock nginx was compared too. From under 0.05% to 0.79% of
decisions differed in different runs. The cause: nginx reads two clocks one after the other. It logs the
wall clock and decides by the monotonic clock, and it cuts each to whole milliseconds. The
clocks don't tick over at the same instant, so for some requests they give different milliseconds.

How many depends on how far apart the two clocks are *within* a millisecond, which is fixed by chance when the
machine starts. Forcing that distance on nginx 1.24.0, 10 seconds and about 11,260 requests
each, gives this (a one-off experiment with a small preloaded library, not part of this repository):

| Distance within the millisecond | Decisions that differ |
| ---: | ---: |
| 0.02 ms | 0.03% |
| 0.25 ms | 0.53% |
| 0.50 ms | 0.91% |
| 0.90 ms | 0.31% |

That covers the range seen between runs.

To check the explanation, `validate` asks whether some shift of at most 1 ms per request makes the engine
reproduce everything nginx logged, excess values included. In the published run it always did.
Now and then a run left a request or two unexplained, and once that failed CI. There were two causes:

- **The order of requests in one millisecond.** nginx's logs don't give it directly. The test guessed that
  a rejected request came after an allowed one, which is wrong when the monotonic clock ticks between them.
  It now works the order out from nginx's two logs together.
- **Pauses.** If the system pauses nginx between reading the two clocks, it decides by a later time than it
  logs. Pausing it on purpose reproduced the failure. `validate` now looks for such a pause when 1 ms isn't enough,
  reports how many it needed, and still fails if they exceed 0.5% of a policy's requests. An engine with a rate of 21
  instead of 20 a second, or a burst of 6 instead of 5, does fail.

The published run was made before these two changes to the check.

One run failed this check. The laptop had slept and woke 24 seconds before that part began, and the
system's time service logged "Forward time jump detected!" in the middle of it. 0.57% of decisions differed
and 2 of 22,317 requests could not be explained by 1 ms. The controlled-clock part of the same run still
matched completely. A corrected wall clock is the likely cause, because the engine only sees the wall clock
and nginx doesn't use it to decide. A run on a system whose clock is being corrected isn't a fair test.

**Redis key expiry goes both ways.** The first fixed-window script used INCR and
PEXPIRE, the usual pattern, and disagreed with the engine in 2 of 24,000 decisions. Changing the
engine to match those cases made things worse: 22 of 48,000. Redis's source explains
why. Reading a key treats it as expired only *after* its due millisecond (`now > when`), while the
background cleanup deletes it *at* that millisecond. The answer depends on whether
cleanup ran first. The script now stores the window's start and decides for itself.

**Low nginx rates are lower than they look.** nginx holds a rate as whole thousandths of
a request per second, so `1r/m` becomes 16, or 0.96 requests a minute.

**nginx can forget a key.** When a new key arrives, nginx may drop the least recently used
ones that have fully drained and sat idle for a minute. Whether a client that returns 61 seconds later at
`1r/m` is allowed can depend on whether anyone else showed up in between.

## 4. Telling abuse from use

**Synthetic clients.** `studies/detection.ts` makes up clients whose nature is known, 505
per seed over 20 seeds, and judges them with the experimental rules (`--experimental-judge`).

| Kind of client | Really abusive | Judged abusive |
| --- | --- | ---: |
| Browser | no | 0 of 8,000 |
| Uptime monitor | no | 0 of 100 |
| API client | no | 0 of 600 |
| Broken app that keeps requesting a removed page | no | **100 of 100** |
| Path scanner | yes | 400 of 400 |
| Scanner that changes its user agent | yes | 100 of 100 |
| Password guessing | yes | 400 of 400 |
| Fast scraper | yes | **0 of 200** |
| Slow scraper | yes | **0 of 200** |

The rules see what a client asks for and what the server answers. A scraper reads real pages and
gets real answers, so they can't see it, at any speed. A broken app looks like a scanner.
So the rules are off by default, and `search` asks for labels. The all-or-nothing results come from clean, made-up behaviour; real clients
will be messier.

The review ranking (`--unusual`) puts abusive clients first more often: they were 12% of the clients
ranked, 85% of the first 10 and 90% of the first 50. That is still only a list to look at.
It can't rank clients with fewer than 20 requests, which includes every identity of the
scanner that changes its user agent.

```sh
node dist/studies/detection.js docs/data/detection-synthetic.json
```

## 5. A streaming parser that kept the whole file

The parser read the log in chunks, yet memory grew with the file. V8 represents a
piece cut from a string as a reference into the original, so remembering one client's address kept
its 256 KB chunk alive. On a 15 MB test log with 179 clients, 15.6 MB stayed in memory. Splitting on bytes
and decoding each line by itself cut that to 0.4 MB. `test/memory.test.ts` guards it.

## 6. Ten million lines

The [README](../README.md#speed) has the table, and [data/speed.json](data/speed.json) the full result.
The log is synthetic: 100 requests a second from 200,000 clients, a few busy and most rare. Real logs with
longer lines or more clients will be slower. `search` wasn't timed at this size.

**Peak memory was misleading.** With the same clients, it rose from 510 MB for 3 million lines to 688 MB for
10 million, as if memory grew with the log after all. Measuring the heap after a forced collection showed that
it didn't: 137 MB after 1 million requests, 146 MB after 2 million and 146 MB after 9 million. Node lets garbage pile up when
memory is free. With the heap capped at 260 MB, the peak was 284 MB for 3 million lines and 283 MB for 10 million.

```sh
node dist/studies/generate.js 10000000 200000 out/10m.log
node dist/studies/bench.js out/10m.log 3 out/speed.json 3
```
