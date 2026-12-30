# Qamba Studio

Qamba Studio turns your story or script into a finished AI video, with a storyboard, a cast, voices, music and a cut you can edit.

It is free and open source, and it runs on your own computer.

![The editor: storyboard on the left, the player in the middle, the director chat on the right and the timeline below](docs/screenshots/timeline.jpg)

[Watch the demo](https://qambastudio.com/#demo). It was recorded in the hosted Studio, so you will see an account and credits in it. This version has neither.

## Install it

There is no installer to download yet. You build the app yourself:

```bash
git clone https://github.com/qamba-labs/qamba-studio-oss.git
cd qamba-studio-oss
npm ci
npm run tauri:dev
```

The last command builds the app and opens it. The first time takes a while.

If you want an app you can keep and open like any other, run this instead of the last command:

```bash
npm run tauri:build
```

You find it in `src-tauri/target/release/bundle`.

## What you need

- macOS 12, Windows 10 or Linux. Newer versions are fine too.
- [Rust](https://rustup.rs) and [Node 24](https://nodejs.org).
- The system tools that Tauri needs. [This page](https://tauri.app/start/prerequisites/) lists them for each system.
- ffmpeg. If you don't have it, the engine window in the app gets one for you.

Then you choose where your pictures and videos are made. You can mix both.

- On your own computer: you need ComfyUI and a strong graphics card. The engine window can install ComfyUI, or use the one you already have. It also shows which models fit your computer.
- With hosted models: you need your own API key, for example from OpenAI or Google Gemini for pictures, or ElevenLabs for voices. You pay that company directly.

Hosted video with your own key is in the app too, but we have not tried it with a real key yet. Start with one short clip.

## What it does

- It plans. You give it a story or a script, and it writes scenes and shots.
- It keeps your cast together. Characters, outfits, places and props get reference pictures, so a face stays the same from shot to shot.
- It makes the shots. On your own computer that works with MiniMax H3, LTX 2.5 or Wan 2.2 for video, and with Krea 2 Turbo, SDXL or HiDream O1 for pictures.
- It makes the sound: voices, music and effects.
- It edits. You trim, move and mix everything on a timeline, then export the film.
- It has a director you can chat with. Ask for a change and it rewrites the scene or makes the shot again. It runs on a local model through Ollama, or on your own Anthropic, OpenAI or Google key.

Your projects are files on your disk. If you use a hosted model, what you send it goes to that company.

## What only the hosted Studio has

[The hosted Studio](https://qambastudio.com) has a cloud and accounts. It makes your videos on rented computers, and your projects are there when you sign in.

This version has no cloud and no accounts. It also doesn't update itself. To get a newer version, run `git pull` and `npm ci`, and build it again.

## Platforms

- macOS: built and used.
- Windows: built and used.
- Linux: never tried. The code has what Linux should need, but nobody has built the app there and opened it. If you try, please [tell us how it went](https://github.com/qamba-labs/qamba-studio-oss/issues).

## Licence

The app is [AGPL-3.0-or-later](LICENSE).

The models are not part of that. Every model has its own licence, and several of them are not for business. Flux 2 dev and Qwen Image 2.1 are two of those. The engine window shows the licence before you download a model. Read it before you sell anything you made.

What we use from other people is listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## How to help

- Something broke, or you miss something? [Open an issue](https://github.com/qamba-labs/qamba-studio-oss/issues). Tell us your system, your graphics card and what you did.
- You want to change the code? Read [how it is built](docs/how-it-is-built.md), run the tests, and send a pull request.
- You got it running on Linux? That helps us most right now.
