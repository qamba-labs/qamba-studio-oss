# How to help

Send small pull requests with one thing in each. Say what was wrong or missing, and how you tried your change. For something big, [open an issue](https://github.com/qamba-labs/qamba-studio-oss/issues) first, so you don't do work we can't take.

## Run the tests

You need Node 24. From the main folder:

```bash
npm ci
npx tsc --noEmit
npm test
npm run build
```

When you change something in `worker/`, run its tests too. They need Python 3.10 or newer and ffmpeg:

```bash
cd worker
python3 -m pip install pytest numpy pillow -r requirements.txt
python3 -m pytest tests/
```

Every pull request runs these on Linux. When you fix a bug, add a test that fails without your fix. [How it is built](docs/how-it-is-built.md) shows where things are.

## What happens with your work

What we merge stays in the history of the open version under your name. We also take it into our own versions of Qamba Studio. That is why the pull request asks you to tick one box.
