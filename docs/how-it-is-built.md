# How it is built

This page is for people who want to read or change the code. To install the app, start with the [readme](../README.md).

## The parts

| Part | Where | What it does |
| --- | --- | --- |
| Screens | `src/` | Everything you see. React and TypeScript. |
| Desktop app | `src-tauri/` | The window, your files, your keys and the engine. Rust and Tauri. |
| Pipeline | `worker/` | Planning, prompts and putting the film together. Python and ffmpeg. |
| Director | `director/` | What the chat knows and what it can do. |
| Graphs | `workflows/` | The ComfyUI graphs that make pictures, video and sound. |

## What it looks like

The storyboard. Every scene has its shots, and every shot has a picture.

![The storyboard with its scenes and shots](screenshots/storyboard.jpg)

The story bible. It holds the characters, outfits, places and props, with the reference pictures that later shots are made from.

![The story bible with a character and its reference pictures](screenshots/bible.jpg)

One-shot. It takes you from a brief to an episode in four steps: the brief, the cast and world, the storyboard, then models and render.

![One-shot on its second step, the cast and world](screenshots/one-shot.jpg)

## Where your things are

A project is one JSON file on your disk, with a folder for its media. `src/lib/localStore.ts` keeps it in memory while you work, and `src-tauri/src/localstore.rs` writes it.

Your API keys are in the keychain of your system. The screens can't read them. `src-tauri/src/secrets.rs` adds a key to a request, and only when the request goes to the company the key belongs to.

## How a shot is made

1. The app puts a job into the queue of your project.
2. `src/lib/localWorker.ts` takes one job at a time.
3. The job goes to ComfyUI on your computer, to a hosted model with your key, or to the Python pipeline.
4. The result lands in the media folder, and the screens show it.

The pipeline was written for a database. For a project on your disk, `src-tauri/src/dbproxy.rs` answers it like a database would. It only listens on your own computer, and every run gets its own password.

The engine window installs its own Python, so your system Python stays as it is.

## Tests

Run these from the main folder:

```bash
npm test
npm run test:desktop
```

The first one tests the screens and the director. The second one tests the Rust part.

The pipeline has its own tests. They need Python 3.10 or newer and ffmpeg. Run these from the main folder. The tests themselves only work from inside `worker/`, so the first command goes there:

```bash
cd worker
python3 -m pip install pytest numpy pillow -r requirements.txt
python3 -m pytest tests/
```

`npm run test:ui` clicks through the app in Chrome. It needs the internet, so it can fail when a website is down.

Every pull request runs the type check, `npm test`, the web build and the pipeline tests on Linux. It doesn't run the Rust and Chrome tests, so run those yourself when you change the desktop app or the screens.

## Why AGPL

`worker/comfy_nodes/vrgdg_audiodrive/` is a ComfyUI node that somebody else wrote, and its licence is AGPL-3.0. It is part of this code, so all of it is AGPL too.
