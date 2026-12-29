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

Reports contain client addresses, user agents and any key you chose to limit by,
such as an API key. Treat them like the logs themselves. `--anonymize` replaces
addresses and keys with numbered names, but it keeps user agents and file names,
and small samples may still identify people.
