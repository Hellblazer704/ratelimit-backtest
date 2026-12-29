# Security policy

Please report security problems privately through GitHub: on this repository's
**Security** tab, choose **Report a vulnerability**. Don't open a public issue.

Only the latest version gets fixes.

## What counts

Log files are untrusted input, because anyone who can send a request can write
to them. These are security bugs:

- log content that runs as script or markup in the HTML report
- log content that reaches the terminal as control characters
- a log line that makes the tool hang or use memory without limit

## Handling reports safely

Reports replace client addresses and limiter keys with salted hashes unless you
pass `--show-addresses`. User agents and file names are not hidden, and small
samples may still identify people. If you set `--salt`, keep it secret: with it,
every IPv4 address can be tried in seconds.
