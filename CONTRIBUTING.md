# Contributing

You need Node 22 or later. The comparison with real servers also needs Docker on
Linux or WSL.

```sh
npm ci
npm run lint
npm test                           # builds, then runs unit, property and command-line tests
bash verify/verify.sh              # real nginx and Redis on a controlled clock
bash verify/verify-realclock.sh    # stock nginx on the ordinary clock
```

## Changing a limiter

A limiter must decide exactly as the real one does.

1. Work from the real implementation's source or observed behaviour, and say
   which version in a comment.
2. For a Redis limiter, change the script in `redis/` and the engine in
   `src/limiters/` together.
3. Add the policy to `verify/cases.ts` and run `verify/verify.sh`. One mismatch
   is a failure. Don't add a tolerance; find the reason.

## Pull requests

- Keep each one to a single topic, with a test that fails without the change.
- Property tests must `await fc.assert(...)`; lint enforces this.
- Never commit real logs. Use made-up lines with addresses from the
  documentation ranges, such as 192.0.2.0/24.
