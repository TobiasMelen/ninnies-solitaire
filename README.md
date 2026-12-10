# Ninnies Solitaire

Touch-first solitaire for the browser. No backend, no accounts, works offline once loaded.

**Play:** https://tobiasmelen.github.io/ninnies-solitaire/

## Games

- **Spider** — 1, 2 or 4 suits.
- **Burrow** — fire volleys of balls to dig up through numbered blocks to daylight.
- **Shape Escape** — slide coloured shapes around each other and out through the gate of their colour; a long ladder of levels that climb in difficulty, with par and stars.
- **Bunny Hop** — a dance-mat game: arrows fall in time with the music and you tap their lanes as they reach the line. Comes with a tune of its own, or pick a song from your device and it finds the beat (the song stays on the device).
- **Pool** — 8-ball and 9-ball, on your own or against an opponent. Pull back anywhere to aim, let go to shoot.

## Features

- Drag runs, or tap a card to send it to the best spot (same suit first).
- Legal drop spots light up while dragging; illegal picks wiggle.
- Hints (cycle through them), unlimited undo, restart the same deal.
- Optional alert when no useful moves are left.
- Card styles (Classic, Four colour, Large print, Night), card backs and table colours.
- Synthesised sound and vibration, both toggleable.
- Game and settings are saved on the device. Installable as a PWA.

Keyboard: `Ctrl/⌘+Z` undo, `H` hint, `D`/`Space` deal, `N` new game.

## Develop

```sh
npm install
npm run dev     # local server
npm test        # rules tests
npm run build   # static build in dist/
```

Pushing to `main` deploys to GitHub Pages via `.github/workflows/pages.yml`.

## Layout

- `src/core` — cards and seeded shuffle, shared by all games.
- `src/ui` — card renderer, settings, sound/haptics.
- `src/games/burrow` — `rules.ts` (the shaft, the balls' flight; pure, tested) and `BurrowGame.ts` (canvas, input).
- `src/games/escape` — `rules.ts` (the tray, slides, gates, the solver, hints, and fetching levels; pure, tested) and `EscapeGame.ts` (canvas, dragging). The levels live in `levels/NN.json`, a hundred to a file, each fetched only when it's about to be played (and all fetched quietly in the background for offline play, without being kept in memory).
- `tools/escape-gen` — the level maker, in Rust: grows trays and hill-climbs them until its solver says they need the number of make-room moves the level's place on the ladder asks for, and stores a fewest-moves plan with each for the hints. `npm run escape:levels -- 1001 3000` makes levels 1001–3000 (ranges start at 1, 101, 201…) and leaves the rest of the pack alone; `-- plans` adds plans to levels that lack one.
- `src/games/dance` — `chart.ts` (the built-in tune written out bar by bar, the steps made from it, judging, and beat-finding for a song of the player's own; pure, tested), `music.ts` (the synthesised band, and the clock taps are judged against), `ownSong.ts` (keeps the picked song in IndexedDB) and `DanceGame.ts` (canvas, input).
- `src/games/pool` — `physics.ts` and `rules.ts` (pure, tested), `ai.ts`, `balls.ts` (balls drawn as turning spheres on a 2D canvas) and `PoolGame.ts`.
- `src/games/spider` — `rules.ts` (pure, tested) and `SpiderGame.ts` (layout, input, animation).
