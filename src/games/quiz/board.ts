import { CATS, HUB, RING, space, spokeSpace } from './rules';

/**
 * The wheel, drawn as SVG around its middle (units: the board is about 200 across): a walnut
 * disc rimmed in gold, the ring and spokes of jewel-coloured spaces (each lit from the outside
 * edge, so the wheel has depth), an emblem on each big space, and a gilded middle.
 */

/** Each category's colour, light and deep (the deep one for text and edges). */
export const CAT_LIGHT = ['#6aa6e6', '#ea86b2', '#f5cf66', '#c48f5a', '#68c487', '#f4a35c'];
export const CAT_DEEP = ['#1d4f8f', '#9c2f63', '#b8861b', '#6b4321', '#1f6e42', '#b2541a'];
/** The middle of each category's colour, for flat fills. */
export const CAT_COLOURS = ['#3f7cc2', '#c95789', '#dcab35', '#94643a', '#3c9a5f', '#d97a34'];
/** Players' pieces: ruby, teal, violet, ivory, onyx, jade. */
export const PLAYER_LIGHT = ['#f0646b', '#4fd0c9', '#a983e0', '#fffaf0', '#5a5a63', '#a6d861'];
export const PLAYER_DEEP = ['#8e1d26', '#13706c', '#4d2c86', '#c8b994', '#16161a', '#4f7d1f'];

const STEP = 360 / RING;
export const R_OUT = 96;
export const R_IN = 76;
export const HUB_R = 16;
const CELL = (R_IN - HUB_R) / 5;
export const FULL = 101;

const polar = (r: number, deg: number): [number, number] => {
  const a = (deg * Math.PI) / 180;
  return [r * Math.sin(a), -r * Math.cos(a)];
};
export const f = (n: number) => n.toFixed(2);

/** The middle of space n. */
export function centre(n: number): [number, number] {
  if (n === HUB) return [0, 0];
  if (n < RING) return polar((R_OUT + R_IN) / 2, n * STEP);
  const s = Math.floor((n - RING) / 5);
  const j = (n - RING) % 5;
  return polar(R_IN - (j + 0.5) * CELL, s * 7 * STEP);
}

/** One sixth of a circle (slice c), as a path. */
export function wedge(r: number, c: number, fill: string, extra = '') {
  const [x0, y0] = polar(r, c * 60 - 30);
  const [x1, y1] = polar(r, c * 60 + 30);
  return `<path fill="${fill}" ${extra} d="M0 0L${f(x0)} ${f(y0)}A${r} ${r} 0 0 1 ${f(x1)} ${f(y1)}Z"/>`;
}

/** Line emblems for the categories, about 10 units across, drawn in `stroke`. */
const ICONS = [
  // A globe.
  `<circle r="4"/><ellipse rx="1.8" ry="4"/><path d="M-4 0h8M-3.4-2.1h6.8M-3.4 2.1h6.8"/>`,
  // A star.
  `<path stroke-linejoin="round" d="M0-4.4l1.3 2.7 3 .4-2.2 2.1.5 3L0 2.3-2.6 3.8l.5-3-2.2-2.1 3-.4z"/>`,
  // A temple's columns.
  `<path d="M-4.2-2.6L0-4.8l4.2 2.2zM-3-1.6v4.4M0-1.6v4.4M3-1.6v4.4M-4.2 3.6h8.4"/>`,
  // A painter's palette.
  `<path d="M0-4.2c3.3 0 4.8 2.2 4.6 4.1-.2 1.6-1.9 1.3-2.5 2.1-.6.8.5 2-1.7 2.2C-2.6 4.6-4.6 2.6-4.6 0-4.6-2.3-2.6-4.2 0-4.2z"/><circle cx="-2" cy="-1" r=".6"/><circle cx=".6" cy="-2.2" r=".6"/><circle cx="-2" cy="1.6" r=".6"/>`,
  // A flask.
  `<path stroke-linejoin="round" d="M-1.5-4.3h3M-.9-4.3v3.1L-3.7 3.6h7.4L.9-1.2v-3.1"/><path d="M-2.5 1.4h5"/>`,
  // A cup.
  `<path stroke-linejoin="round" d="M-2.8-4h5.6v2.1a2.8 2.8 0 0 1-5.6 0zM-2.8-3.2h-1.5a1.5 1.5 0 0 0 1.7 2.4M2.8-3.2h1.5a1.5 1.5 0 0 1-1.7 2.4M0 .9v2.2M-2.1 3.9h4.2"/>`,
];
export const icon = (c: number, stroke = '#fff', w = 0.9) => `<g fill="none" stroke="${stroke}" stroke-width="${w}" stroke-linecap="round">${ICONS[c]}</g>`;

/** Gradients and filters the board and pieces share. */
function defs() {
  let d = '';
  for (let c = 0; c < CATS; c++) {
    // Lit from the rim: deep towards the middle of the board, bright at the outside.
    d += `<radialGradient id="qz-c${c}" cx="0" cy="0" r="${R_OUT}" gradientUnits="userSpaceOnUse"><stop offset=".3" stop-color="${CAT_COLOURS[c]}"/><stop offset=".79" stop-color="${CAT_COLOURS[c]}"/><stop offset="1" stop-color="${CAT_LIGHT[c]}"/></radialGradient>`;
    // The middle's colours, brighter towards the rosette.
    d += `<radialGradient id="qz-h${c}" cx="0" cy="0" r="${HUB_R}" gradientUnits="userSpaceOnUse"><stop offset=".2" stop-color="${CAT_LIGHT[c]}"/><stop offset="1" stop-color="${CAT_COLOURS[c]}"/></radialGradient>`;
    // A domed look for small round things (medallions, slices in a piece).
    d += `<radialGradient id="qz-d${c}" cx=".35" cy=".3" r=".9"><stop offset="0" stop-color="${CAT_LIGHT[c]}"/><stop offset="1" stop-color="${CAT_DEEP[c]}"/></radialGradient>`;
  }
  for (let p = 0; p < PLAYER_LIGHT.length; p++)
    d += `<radialGradient id="qz-p${p}" cx=".35" cy=".3" r=".85"><stop offset="0" stop-color="${PLAYER_LIGHT[p]}"/><stop offset="1" stop-color="${PLAYER_DEEP[p]}"/></radialGradient>`;
  d += `<radialGradient id="qz-field" cx="0" cy="0" r="${R_IN}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#8a6440"/><stop offset=".55" stop-color="#6b4a2c"/><stop offset="1" stop-color="#4a3019"/></radialGradient>
    <linearGradient id="qz-sheen" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#000" stop-opacity=".28"/><stop offset=".3" stop-color="#fff" stop-opacity=".08"/><stop offset=".5" stop-color="#fff" stop-opacity=".22"/><stop offset=".7" stop-color="#fff" stop-opacity=".08"/><stop offset="1" stop-color="#000" stop-opacity=".28"/></linearGradient>
    <linearGradient id="qz-gold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fbe7a6"/><stop offset=".45" stop-color="#c99a3c"/><stop offset=".7" stop-color="#f3d27f"/><stop offset="1" stop-color="#8c6420"/></linearGradient>
    <radialGradient id="qz-ivory" cx="0" cy="0" r="${R_OUT}" gradientUnits="userSpaceOnUse"><stop offset=".75" stop-color="#cdbb93"/><stop offset="1" stop-color="#f3ead2"/></radialGradient>
    <filter id="qz-shadow" x="-50%" y="-50%" width="200%" height="200%"><feDropShadow dx=".4" dy="1.1" stdDeviation=".9" flood-color="#000" flood-opacity=".6"/></filter>
    <filter id="qz-glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="1.6"/></filter>`;
  return `<defs>${d}</defs>`;
}

/** A ring space as a path, between radii r0 and r1. */
function sector(n: number, r0: number, r1: number) {
  const a0 = (n - 0.5) * STEP;
  const a1 = (n + 0.5) * STEP;
  const [x0, y0] = polar(r1, a0);
  const [x1, y1] = polar(r1, a1);
  const [x2, y2] = polar(r0, a1);
  const [x3, y3] = polar(r0, a0);
  return `M${f(x0)} ${f(y0)}A${r1} ${r1} 0 0 1 ${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}A${r0} ${r0} 0 0 0 ${f(x3)} ${f(y3)}Z`;
}

/** A space's outline (for drawing it and for lighting it up as somewhere to go). */
function outline(n: number) {
  if (n < RING) return { d: sector(n, R_IN, R_OUT) };
  const s = Math.floor((n - RING) / 5);
  const j = (n - RING) % 5;
  const [top, bottom] = [R_IN - j * CELL, R_IN - (j + 1) * CELL];
  const [wt, wb] = [halfWidth(top), halfWidth(bottom)];
  return { d: `M${f(-wt)} ${f(-top)}H${f(wt)}L${f(wb)} ${f(-bottom)}H${f(-wb)}Z`, turn: s * 7 * STEP };
}

/** Spokes taper towards the middle: half their width at radius r. */
const halfWidth = (r: number) => 4.6 + ((r - HUB_R) / (R_IN - HUB_R)) * 3;

const shape = (n: number, attrs: string) => {
  const o = outline(n);
  return `<path ${attrs} d="${o.d}"${o.turn ? ` transform="rotate(${f(o.turn)})"` : ''}/>`;
};

export function boardSvg() {
  let out = defs();
  // A slim gilded rim, and inside the ring a warm field with a faint gold star between the spokes.
  out += `<circle r="${R_OUT + 2.4}" fill="#1c1109" stroke="url(#qz-gold)" stroke-width="1.1"/>`;
  out += `<circle r="${R_IN - 1}" fill="url(#qz-field)" stroke="url(#qz-gold)" stroke-width=".7"/>`;
  let rays = '';
  for (let k = 0; k < 12; k++) {
    const [x, y] = polar(R_IN - 4, k * 30 + 30);
    rays += `<path d="M0 0L${f(x)} ${f(y)}" stroke="#e9c87a" stroke-width="${k % 2 ? 0.35 : 0.6}" opacity=".35"/>`;
  }
  out += `<g pointer-events="none">${rays}<circle r="${(R_IN + HUB_R) / 2}" fill="none" stroke="#e9c87a" stroke-width=".4" opacity=".3" stroke-dasharray="1 2.2"/></g>`;
  let spaces = '';
  for (let n = 0; n < RING; n++) {
    const sp = space(n);
    const fill = sp.kind === 'again' ? 'url(#qz-ivory)' : `url(#qz-c${(sp as { cat: number }).cat})`;
    spaces += shape(n, `class="qz-space" data-n="${n}" fill="${fill}"`);
  }
  for (let s = 0; s < CATS; s++)
    for (let j = 0; j < 5; j++) {
      const n = spokeSpace(s, j);
      spaces += shape(n, `class="qz-space" data-n="${n}" fill="url(#qz-c${(space(n) as { cat: number }).cat})"`);
    }
  out += `<g class="qz-spaces">${spaces}</g>`;
  // Each spoke: a sheen across it (so it reads as a rounded lane), an inlaid edge on every space,
  // and gold rails down both sides.
  let lanes = '';
  for (let s = 0; s < CATS; s++) {
    let inlay = '';
    for (let j = 0; j < 5; j++) {
      const [top, bottom] = [R_IN - j * CELL, R_IN - (j + 1) * CELL];
      const [wt, wb] = [halfWidth(top) - 1.1, halfWidth(bottom) - 1.1];
      inlay += `<path d="M${f(-wt)} ${f(-top + 1.1)}H${f(wt)}L${f(wb)} ${f(-bottom - 1.1)}H${f(-wb)}Z" fill="none" stroke="#fff" stroke-opacity=".3" stroke-width=".45"/>`;
    }
    const [wo, wi] = [halfWidth(R_IN), halfWidth(HUB_R)];
    lanes += `<g transform="rotate(${f(s * 7 * STEP)})"><path d="M${f(-wo)} ${-R_IN}H${f(wo)}L${f(wi)} ${-HUB_R}H${f(-wi)}Z" fill="url(#qz-sheen)"/>${inlay}<path d="M${f(-wo)} ${-R_IN}L${f(-wi)} ${-HUB_R}M${f(wo)} ${-R_IN}L${f(wi)} ${-HUB_R}" stroke="url(#qz-gold)" stroke-width=".8"/></g>`;
  }
  // The ring's spaces get an inlaid edge too.
  for (let n = 0; n < RING; n++) lanes += `<path d="${sector(n, R_IN + 1.1, R_OUT - 1.1)}" fill="none" stroke="#fff" stroke-opacity=".28" stroke-width=".45"/>`;
  out += `<g pointer-events="none">${lanes}</g>`;
  // Emblems: a medallion on each big space, a curling arrow on each roll-again.
  for (let n = 0; n < RING; n++) {
    const sp = space(n);
    const [x, y] = centre(n);
    if (sp.kind === 'big')
      out += `<g transform="translate(${f(x)} ${f(y)})" pointer-events="none" filter="url(#qz-shadow)"><circle r="7.6" fill="url(#qz-d${sp.cat})" stroke="url(#qz-gold)" stroke-width="1.1"/><g transform="scale(.95)">${icon(sp.cat)}</g></g>`;
    if (sp.kind === 'again')
      out += `<g transform="translate(${f(x)} ${f(y)}) rotate(${f(n * STEP)})" pointer-events="none" fill="none" stroke="#8c6420" stroke-width=".9" stroke-linecap="round"><path d="M2.6-1.2A2.9 2.9 0 1 0 2.9 1.2"/><path d="M1.2-1.5l1.5.3.3-1.5"/></g>`;
  }
  // The middle: the six colours round a gilded rosette.
  let hub = '';
  for (let c = 0; c < CATS; c++) hub += wedge(HUB_R, c, `url(#qz-h${c})`, 'stroke="#3a2412" stroke-width=".5"');
  let rosette = '';
  for (let k = 0; k < 12; k++) rosette += `<ellipse rx="1.1" ry="3.4" cy="-2.6" transform="rotate(${k * 30})" fill="url(#qz-gold)" opacity=".9"/>`;
  out += `<g class="qz-space hub" data-n="${HUB}">${hub}<circle r="${HUB_R}" fill="none" stroke="url(#qz-gold)" stroke-width="1.2"/><g pointer-events="none">${rosette}<circle r="2" fill="#5b3c12"/></g></g>`;
  return out;
}

/** The outline of every space, for lighting up the ones to go to (drawn over the board). */
export function highlightSvg(n: number) {
  if (n === HUB) return `<circle class="qz-opt" data-n="${HUB}" r="${HUB_R + 0.8}"/>`;
  return shape(n, `class="qz-opt" data-n="${n}"`);
}

/** A player's piece: a domed rim in their colour round a little wheel of the slices they've won. */
export function pieceSvg(p: number, slices: boolean[]) {
  // Empty slots are ivory, so a piece reads as a holder waiting to be filled.
  const inner = slices.map((on, c) => wedge(4.3, c, on ? `url(#qz-d${c})` : '#efe4c8', 'stroke="#6b4a24" stroke-width=".3"')).join('');
  return `<ellipse class="qz-piece-shadow" cy="1.6" rx="6.2" ry="3.4" fill="#000" opacity=".45" filter="url(#qz-glow)"/>
    <circle r="6.3" fill="url(#qz-p${p})" stroke="#120a05" stroke-width=".5"/>
    <circle r="4.7" fill="#6b4a24"/>${inner}
    <circle r="4.7" fill="none" stroke="url(#qz-gold)" stroke-width=".45"/>
    <ellipse cx="-2.2" cy="-3.6" rx="2.4" ry="1.1" fill="#fff" opacity=".35" transform="rotate(-25 -2.2 -3.6)"/>`;
}

/** A small stand-alone piece (for the lobby and the panel), with its own gradients. */
export function pieceIcon(p: number, slices: boolean[] = Array(CATS).fill(false)) {
  return `<svg viewBox="-8 -8 16 16" class="qz-mini">${defs()}${pieceSvg(p, slices)}</svg>`;
}
