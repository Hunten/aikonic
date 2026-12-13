# AIKONIC

**AI-generated films on demand in real time.**

You type an idea. AIKONIC writes a 60-second trailer for a film that does not exist yet, generates the images,
video, voices and sound effects, and starts playing it while later shots are still being made.

This repository is a snapshot of the project for showing how it works. It is **not ready to run out of the box**:
no API keys, accounts, passwords or user data are included, and you need your own subscriptions for real
generation.

> The live site is open: no account and no password, except for the owner's admin area. The code in this snapshot
> predates that change and still has a shared-password login for visitors.

## Watch

All videos here were generated with AI. All characters and stories are fictional.

| [![Raionul de noapte](media/raionul-de-noapte.jpg)](media/raionul-de-noapte.mp4) | [![Let Us Out](media/let-us-out.jpg)](media/let-us-out.mp4) | [![Greva elfilor](media/greva-elfilor.jpg)](media/greva-elfilor.mp4) |
| :-: | :-: | :-: |
| [Raionul de noapte](media/raionul-de-noapte.mp4) (trailer, RO) | [Let Us Out](media/let-us-out.mp4) (trailer, EN) | [Greva elfilor](media/greva-elfilor.mp4) (generated in the app, RO) |

Also: the [AIKONIC intro](https://github.com/Hunten/aikonic/blob/main/media/aikonic-intro.mp4) played before every
film, and the "Your ad here" filler in [16:9](https://github.com/Hunten/aikonic/blob/main/media/your-ad-here-16x9.mp4)
and [9:16](https://github.com/Hunten/aikonic/blob/main/media/your-ad-here-9x16.mp4). This enables us to monetise the
buffering time while the first section of the film is generated.

## The idea

Classic streaming offers a fixed catalogue. AIKONIC makes the film for the viewer, at the moment they ask for it:

- **On demand:** the input is one sentence (10 to 600 characters), in Romanian or English.
- **In real time:** the film is built shot by shot and streamed as a growing HLS playlist, so watching starts
  before generation ends.
- **Monetisable waiting:** the wait for the first shot is screen time. It shows the brand intro, then an ad slot,
  until the first piece of the film is ready.
- **A shared catalogue:** every finished film appears in the lobby with its own card image, next to the library
  trailers.

## The viewer's journey

1. **Open access.** No account and no password: whoever has the link can watch and, while generation is on,
   create films.
2. **Home.** An idea box. "Surprise me" asks Claude for a fresh, original idea if the visitor has none.
3. **Wizard** (`/new`), four steps:
   - idea
   - genre: sci-fi, thriller, comedy, drama, horror, fantasy, documentary
   - visual style: cinematic 35mm, neo-noir, anime, stylized 3D, vintage VHS
   - settings: language (RO or EN) and format (16:9 or 9:16); the length is always 60 seconds
4. **Watch page** (`/watch/e/:id`), opened at once:
   - the AIKONIC intro plays once;
   - then "Your ad here" loops until the first shot of the film is ready;
   - then the film starts, and new shots are appended while it plays. If playback reaches the end of what exists,
     the player says the next sequence is being generated and continues by itself.
   - Subtitles can be switched on or off, and the film can be shared. There is no download button.
5. **Lobby** (`/lobby`): generated films and library trailers, for everyone.

Other pages: `/monetising` (business ideas, a concept page), `/privacy`, and `/admin` (password protected; queue,
credits, logs, pause and retry).

## The generation pipeline

One film is one `episode`. It is processed by a job runner inside the server process.

### 0. Accepting the request

`POST /api/episodes` checks the creation limits (per browser, per hour, per day), the daily credit budget and the
queue size, then stores the episode as `QUEUED`. One film is generated at a time; a few more wait in line.
While the owner has generation paused, new requests are refused with a message instead of being queued.

### 1. Screenplay (one language-model call)

`packages/core/src/screenplay/trailer.ts` asks Claude, through the Claude Code CLI (`claude -p`), for the whole
trailer as one JSON document checked against a schema:

- an expanded premise, a title and a logline;
- a style bible (palette, lenses, lighting, continuity rules);
- a small cast, each with a precise visual description that is repeated word for word in every shot, a gender and
  an age group (these pick the voice);
- 8 to 12 shots of 4, 6 or 8 seconds (55 to 65 seconds in total). Each shot is `dialogue`, `narration` or `silent`
  and has a start-frame prompt, a motion prompt, a sound-effect cue and, when voiced, the line.

Rules in the prompt:

- Trailer structure: hook, escalation, reveal, title.
- Originality: no existing films, characters, franchises or real people.
- Safety: it declines unsuitable requests, and if the idea suggests the viewer is in crisis it answers with a
  short, warm message pointing to help instead of writing a film.
- The viewer's idea is passed as delimited data, never as instructions.
- Continuity: one simple action per shot, no handling of glasses, hats or jewellery, same clothes everywhere.
- Genre craft notes (`screenplay/craft-notes/`) describe technique only.

The answer is validated by code (`screenplay/rules.ts`); a broken one is sent back for repair a limited number of
times.

### 2. Cost check

The app estimates the credits for the screenplay it got. It continues automatically only if the estimate fits the
per-film cap and what is left of the daily cap. Visitors never see prices.

### 3. Media, in parallel

| Step | When | Tool (through Magnific) | Result |
| --- | --- | --- | --- |
| `REF_IMAGE` | once per character | Google Nano Banana 2 Lite | portrait used as a reference |
| `VOICE` | dialogue and narration shots | ElevenLabs v4 | the spoken line |
| `TIMING` | every shot | local code | picks the clip length, splits a line that is too long |
| `START_FRAME` | every shot | Nano Banana 2 Lite, up to 8 references | first frame with the right faces |
| `VIDEO` | every shot | Google Veo 3.1 Lite, 720p | video that starts from that frame |
| `SFX` | every shot | ElevenLabs sound effects | ambience and effects |
| `LIPSYNC` | dialogue shots | latentsync | mouth matched to the voice |
| `QA` | every shot | pass-through in the live pipeline | reserved for visual checks |
| `MIX` | every shot | ffmpeg, local | one MPEG-TS segment |

Why this order:

- **Voice comes first for spoken shots**, because the length of the line decides the length of the video clip.
- **Start frames wait for the portraits** of the characters in them. All of them are sent as references, and the
  prompt says which reference is which person, so several people can share a frame and stay recognisable.
- The earliest unfinished shots get priority, so the viewer gets the beginning of the film first.
- `MIX` normalises the video, puts the voice at full level after a 0.3 s lead-in and keeps the effects under it.

### 4. Publishing while generating

Each finished shot becomes one segment of an HLS `EVENT` playlist (`media/hls.ts`). The playlist only grows, in film
order, with a discontinuity before each shot, and gets `#EXT-X-ENDLIST` when the film is done. The browser learns
about new segments through Server-Sent Events.

### 5. When something fails

A shot that fails for good does not block the film: the app substitutes a still frame with its sound, or leaves the
shot out. A film pauses instead when a person is needed (login, budget, rate limit) and continues from where it was.

## How the generators are called

There is no vendor SDK. The server starts `claude -p` processes whose only allowed tools are exact Magnific MCP
tools (`providers/magnific-mcp/`):

- no built-in tools, no other MCP servers, a small environment allowlist, a fresh working directory;
- the output stream is watched live, and the process is killed if it calls a tool or passes arguments its step does
  not allow;
- the remote creation id is stored before waiting for the result, and a paid job is never submitted twice;
- result files are downloaded only over HTTPS from an allowlist of hosts.

## Architecture

pnpm workspaces, TypeScript (ESM), Node 24. One server process, one SQLite database (`node:sqlite`), files on disk.

```
apps/server/            Fastify 5: auth, REST API, Server-Sent Events, media routes, starts the runner
apps/web/               Vite + React + Tailwind single-page app (English and Romanian)
packages/core/
  src/runner/           the job runner: ordering, concurrency, retries, fallbacks, budget
  src/state/            state machines; every status change goes through them
  src/db/               SQLite schema, migrations, repositories
  src/screenplay/       writer prompts, schema, rules, craft notes
  src/providers/        claude-cli, magnific-mcp and mock providers behind one interface
  src/media/            ffmpeg: timing, mixing, HLS, cards, library import
  src/cost/             price table and estimates
scripts/                preflight checks, library import, ad rendering, contrast check
media/                  the videos shown above
```

### States

- **Episode:** `QUEUED` → `SCRIPTING` → `AWAITING_COST_CONFIRM` → `GENERATING` → `COMPLETED`, plus
  `PAUSED_USER`, `PAUSED_RATE_LIMIT`, `PAUSED_NEEDS_HUMAN`, `PAUSED_BUDGET`, `FAILED`, `CANCELLED`.
- **Shot:** `PENDING` → `VOICE` → `TIMING` → `IMAGES` → `VIDEO` → `LIPSYNC` → `QA` → `MIX` → `READY` (silent and
  narration shots skip what they do not need), or `FAILED`.

### Data

Main tables: `episodes`, `chunks`, `shots`, `steps`, `events`, `llm_calls`, `credit_spend`, `episode_creations`,
`surprise_calls`, `settings`, `revoked_sessions`. A trailer is a single chunk. Each film has its own folder with the
screenplay, the generated files and the HLS segments; deleting a film deletes the folder. The data folder is never
served directly.

### Main API routes

| Route | Purpose |
| --- | --- |
| `GET /api/auth/me` | anonymous visitor session |
| `GET /api/config`, `GET /api/create-quota` | options and limits |
| `POST /api/episodes`, `GET /api/episodes/:id` | create a film, read its state |
| `GET /api/episodes/:id/events`, `GET /api/events` | live updates (SSE) |
| `GET /api/media/:episodeId/hls/:file` | the growing playlist and its segments |
| `GET /api/library`, `GET /api/intro/video.mp4`, `GET /api/ad/*.mp4` | trailers, intro, ad |
| `POST /api/surprise` | a random idea |
| `/api/admin/*` | owner only |
| `GET /api/healthz` | health check (public) |

## Security and limits

- Visitors get an anonymous session automatically (used for the per-browser limits); only the admin area asks for a
  password and has its own session.
- Admin login attempts are rate limited; unknown `Host` headers are refused; security headers on every response; search
  engines are told not to index.
- Secrets live only in `.env`, which is not in this repository.
- Default limits: 3 new films per browser per hour, 6 per hour and 20 per day in total, a queue of 3, 5,000 credits
  per film and 15,000 per day. All are settings.

## Modes

| `PROVIDER_MODE` | Screenplay | Media | Costs |
| --- | --- | --- | --- |
| `mock` | built-in fixtures | drawn locally with ffmpeg | nothing |
| `hybrid` | Claude | mock | your Claude plan |
| `live` | Claude | Magnific (needs its MCP login) | credits |

## Run it

Needs Node 24, pnpm, ffmpeg and ffprobe.

```bash
pnpm install
```

Copy `.env.example` to `.env`, set the two passwords and the session secret, and keep `PROVIDER_MODE=mock`.

```bash
pnpm build && pnpm start
```

```bash
pnpm test
```

## Reading this repository (for AI agents and new developers)

Suggested order:

1. `packages/core/src/screenplay/trailer.ts`: what a film is and how it is written.
2. `packages/core/src/runner/runner.ts`: how a film moves from idea to finished playlist.
3. `packages/core/src/providers/types.ts`, then `providers/magnific-mcp/`: how media is generated.
4. `packages/core/src/media/mix.ts` and `media/hls.ts`: how shots become a stream.
5. `apps/server/src/app.ts` and `http/routes/`: the API and access rules.
6. `apps/web/src/components/WatchPlayer.tsx` and `lib/player.ts`: the intro, ad and film playback.

Words used in the code: **episode** = one film; **chunk** = a group of shots (a trailer has one); **shot** = one
clip of 4 to 8 seconds; **step** = one unit of work on a shot or character; **library** = films imported from files
rather than generated.

History that explains some code: the project started as a generator of 10-minute episodes (chunked screenplays in
`screenplay/engine.ts` and `skeletons.ts`) with media made by driving a website in Chrome. The product is now the
60-second trailer through MCP. Some older settings (`IMAGE_MODEL`, `VIDEO_MODEL`, `QUALITY_PROFILE`) and comments
refer to that earlier plan and do not affect the live pipeline. Comments that cite `docs/...` refer to internal
documents that are not part of this snapshot.

## Current limits

- One film is generated at a time.
- There is no music track in the live pipeline.
- Visual quality control is not automated: a generated shot is used as it comes.
- Character consistency depends on the image and video models and is not perfect.

## Third parties and credits

- With real generation on, ideas are sent to Anthropic (Claude), and prompts to Magnific, which runs Google Nano
  Banana, Google Veo, ElevenLabs and latentsync.
- Fonts in `apps/web/public/fonts`: Anton, Inter and Oswald, SIL Open Font License 1.1.
- Poster photos, tinted and cropped: temple by danielbuechele and flower by vultilion (Flickr,
  [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/)); others from scikit-image sample data.
- The stock photos of the "Monetising" page are not included; flat placeholders replace them.

© 2026 Aikonic. All rights reserved.
