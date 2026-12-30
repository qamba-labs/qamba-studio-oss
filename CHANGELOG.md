# What changed

The newest version is at the top. To get it, run `git pull` and `npm ci`, and build the app again.

## 0.2.9, December 2026

- OpenAI voices are gone. Pick another voice for a character that had one.
- ElevenLabs retired some of its voices. Characters that used one get its replacement.
- You can choose a video model for each scene, not only for the whole project.
- The storyboard has one page for each block of shots, and the video model follows it more closely.
- Two new picture models for your own computer: MOSS-Image and Ideogram 4.6. Ideogram needs ComfyUI 0.48, and the engine window tells you when yours is older.
- The Anime Classic HD style is there. You need your own Civitai token to download it.

## December 18, 2026

- The app has a new look, in light and dark, with one view to chat and one to edit.
- A Settings menu holds the engine, your API keys, workflows and the look of the app.
- Planning is faster, and you see the storyboard fill while it works.
- One-shot has its own page in the project, and its render step works again when a render is already waiting.
- Storyboard pictures follow the 3D blocking of a shot.
- You can delete or redraw a single storyboard picture.
- Nano Banana 3 replaces Nano Banana 2.1.
- The right-click menu on timeline clips is back.

## December 12, 2026

- The guides copied from ElevenLabs and Fish Audio are no longer included. We may not pass them on.

## December 2, 2026

- The first start is clearer. The app offers your own API keys, and it says which models you still have to download.
- New projects start with a video model that runs on your computer. Before, the first render could fail.
- When a model is missing, the app names it and shows you where to get it.
- YuE2 makes songs from a written score on your own computer. Its licence is not for business.
- The readme has new pictures and a link to the demo.

## October 19, 2026

- One style for realistic people is no longer included.
- The engine window updates an old ComfyUI and keeps the one you had, so you can go back.
- Qwen Image 2.1 comes in smaller sizes for graphics cards with less memory.
- On a Mac, the app no longer starts models that can't run there.
- The director writes its prompts by the rules of the video model you picked.
- The storyboard, the scene editor and the phone layout are easier to read and use.

## September 14, 2026

- Every pull request is tested on its own.
- The version number goes from 0.1.0 to 0.2.3.

## September 9, 2026

- The first open version: from script to finished film on your own computer, without an account.
