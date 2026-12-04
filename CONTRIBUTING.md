# Contributing

Thanks for helping. Bug reports, questions and small pull requests are all welcome.

## Report a bug

Open an issue and include:

- your bb, Prime Agent and plugin versions,
- what you did and what you expected,
- the plugin's log: `bb plugin logs provider-prime`.

Leave out API keys, tokens and private prompts.

## Set up

```sh
git clone https://github.com/seeyouelsewhen/bb-provider-prime-agent.git
cd bb-provider-prime-agent
npm install
npm run check
```

`npm run check` runs the typecheck, the linters, the format check and the tests, the same as CI. You need Node.js 22 and
[uv](https://docs.astral.sh/uv/) (for the Python linter). `npm run format` fixes formatting.

## Try a change in bb

```sh
bb plugin install .           # once
bb plugin dev .               # rebuild and reload on every change
bb plugin logs provider-prime
```

Threads that already exist keep the old bridge process, so test a bridge change on a new thread.

## Pull requests

- Keep each change small and say what it fixes. Add a test next to the behavior you changed.
- For a larger feature, open an issue first so we can agree on the approach.
- Bridge tests run against a fake daemon and against recorded daemon streams in `tests/fixtures/`. To record a new
  stream, run one of `scripts/*-live.ts` against a throwaway Prime Agent home, and read the file before you commit it:
  it holds the session's system prompt and file paths.
- `components/`, `lib/` and `hooks/` are copied from bb. Change them upstream.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains where things live.

By contributing you agree that your work is released under the [MIT license](LICENSE).
