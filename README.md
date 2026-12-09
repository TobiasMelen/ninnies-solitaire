# Ninnies Solitaire

Touch-first solitaire for the browser. No backend, no accounts, works offline once loaded.

**Play:** https://tobiasmelen.github.io/ninnies-solitaire/

## Games

- **Spider** — 1, 2 or 4 suits.
- **Burrow** — fire volleys of balls to dig up through numbered blocks to daylight.
- **Shape Escape** — slide coloured shapes around each other and out through the gate of their colour; 100 levels that climb in difficulty, with par and stars.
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
- `src/games/escape` — `rules.ts` (the tray, slides, gates, the solver and hints; pure, tested), `generate.ts` and `scripts/escape-levels.ts` (build `levels.json`: each tray is hill-climbed until the solver says it needs the number of make-room moves its level asks for; run `npm run escape:levels`, several minutes) and `EscapeGame.ts` (canvas, dragging).
- `src/games/pool` — `physics.ts` and `rules.ts` (pure, tested), `ai.ts`, `balls.ts` (balls drawn as turning spheres on a 2D canvas) and `PoolGame.ts`.
- `src/games/spider` — `rules.ts` (pure, tested) and `SpiderGame.ts` (layout, input, animation).
