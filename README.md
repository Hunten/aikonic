# AIKONIC

AI-generated short films on demand: you type an idea, the app writes a 60-second trailer, generates the
images, video, voices and sound effects, and plays the film over HLS while later shots are still rendering.

This is a snapshot of the project for showing how it works. It is **not ready to run out of the box**: no API
keys, accounts, passwords or user data are included, and you need your own subscriptions for real generation.

## Watch

All videos here were generated with AI. All characters and stories are fictional.

| [![Raionul de noapte](media/raionul-de-noapte.jpg)](media/raionul-de-noapte.mp4) | [![Let Us Out](media/let-us-out.jpg)](media/let-us-out.mp4) | [![Greva elfilor](media/greva-elfilor.jpg)](media/greva-elfilor.mp4) |
| :-: | :-: | :-: |
| [Raionul de noapte](media/raionul-de-noapte.mp4) (trailer, RO) | [Let Us Out](media/let-us-out.mp4) (trailer, EN) | [Greva elfilor](media/greva-elfilor.mp4) (generated in the app, RO) |

Also: the [AIKONIC intro](media/aikonic-intro.mp4) played before every film, and the "Your ad here" filler in
[16:9](media/your-ad-here-16x9.mp4) and [9:16](media/your-ad-here-9x16.mp4).

## How it works

1. A language model turns the idea into a trailer screenplay, shot by shot.
2. Character reference images, then one start frame per shot (several characters can be referenced at once).
3. Video from each start frame, voices and sound effects, lip-sync for dialogue shots.
4. Each finished shot is mixed with ffmpeg and appended to a live HLS playlist.

## Code

pnpm workspaces, TypeScript, Node 24.

- `apps/server`: Fastify API, live updates and the job runner
- `apps/web`: Vite + React + Tailwind interface (English and Romanian)
- `packages/core`: database, state machines, runner, providers, cost limits

```bash
pnpm install
```

```bash
pnpm test
```

To start it, copy `.env.example` to `.env`, set your own passwords and keep `PROVIDER_MODE=mock` (no paid
services). ffmpeg and ffprobe must be installed.

```bash
pnpm build && pnpm start
```

## Third parties and credits

- With real generation on, ideas are sent to Anthropic, and prompts to Magnific, which runs Google Nano Banana,
  Google Veo and ElevenLabs.
- Fonts in `apps/web/public/fonts`: Anton, Inter and Oswald, SIL Open Font License 1.1.
- Poster photos, tinted and cropped: temple by danielbuechele and flower by vultilion (Flickr,
  [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/)); others from scikit-image sample data.
- The stock photos of the "Monetising" page are not included; flat placeholders replace them.

© 2026 Aikonic. All rights reserved.
