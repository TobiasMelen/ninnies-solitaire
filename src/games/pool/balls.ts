/**
 * The balls, drawn as real spheres without any 3D machinery: each ball is a small picture worked
 * out pixel by pixel from the way it is turned (its stripe, its number spots, the cue ball's
 * dots), with the light and shine laid over it. A ball is only redrawn when it has turned, so a
 * table at rest costs nothing and a full break is sixteen little pictures a frame.
 */

/** How a ball is turned: a unit quaternion (w, x, y, z). */
export type Quat = [number, number, number, number];

const COLOURS: [number, number, number][] = [
  [246, 240, 226], // cue ball
  [244, 196, 26], // 1 yellow
  [30, 82, 196], // 2 blue
  [214, 42, 32], // 3 red
  [98, 46, 150], // 4 purple
  [240, 122, 24], // 5 orange
  [22, 128, 76], // 6 green
  [128, 32, 36], // 7 maroon
  [22, 22, 24], // 8 black
];
const WHITE: [number, number, number] = [246, 240, 226];
const DOT: [number, number, number] = [200, 36, 40];
const INK = 24;

/** Half-angles on the ball: the number spot, the stripe, and the cue ball's dots. */
const SPOT = (31 * Math.PI) / 180;
const SPOT_COS = Math.cos(SPOT);
const SPOT_SIN = Math.sin(SPOT);
const STRIPE_SIN = Math.sin((37 * Math.PI) / 180);
const DOT_COS = Math.cos((8.5 * Math.PI) / 180);

export const colourOf = (n: number) => COLOURS[n === 0 ? 0 : n <= 8 ? n : n - 8];
export const css = (c: readonly number[]) => `rgb(${c[0]},${c[1]},${c[2]})`;

/** Turn `q` by `angle` about the unit axis (ax, ay, az), as seen on screen. */
function spin(q: Quat, ax: number, ay: number, az: number, angle: number) {
  const s = Math.sin(angle / 2);
  const rw = Math.cos(angle / 2);
  const rx = ax * s;
  const ry = ay * s;
  const rz = az * s;
  const [w, x, y, z] = q;
  q[0] = rw * w - rx * x - ry * y - rz * z;
  q[1] = rw * x + rx * w + ry * z - rz * y;
  q[2] = rw * y - rx * z + ry * w + rz * x;
  q[3] = rw * z + rx * y - ry * x + rz * w;
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  for (let i = 0; i < 4; i++) q[i] /= n;
}

/** Turn `q` by `angle` about the axis (ax, ay, 0) lying in the table. */
export const roll = (q: Quat, ax: number, ay: number, angle: number) => spin(q, ax, ay, 0, angle);

/** Number up and level: the unturned ball, or that turned half over about x. */
const UP: Quat[] = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
];

/**
 * Ease `q` a share `k` of the way (at most `most` radians) to showing a number straight up at the
 * viewer; there's one on each side of a ball. (ax, ay) is the axis the ball was last rolling
 * about: it never turns back against its roll, but carries on round the long way instead, as if
 * it rolled a touch further. Returns the angle that was still to go.
 */
export function faceUp(q: Quat, k: number, ax = 0, ay = 0, most = Infinity): number {
  let angle = Infinity;
  let x = 0;
  let y = 0;
  let z = 1;
  let goal = UP[0];
  for (const t of UP) {
    // The turn that takes the ball from where it is to this goal: t × q⁻¹, the short way round.
    let dw = t[0] * q[0] + t[1] * q[1];
    let dx = t[1] * q[0] - t[0] * q[1];
    let dy = -t[0] * q[2] - t[1] * q[3];
    let dz = -t[0] * q[3] + t[1] * q[2];
    if (dw < 0) [dw, dx, dy, dz] = [-dw, -dx, -dy, -dz];
    const len = Math.hypot(dx, dy, dz);
    let a = 2 * Math.acos(Math.min(1, dw));
    if (len > 1e-9) {
      dx /= len;
      dy /= len;
      dz /= len;
    }
    // Against the roll: the other way round instead.
    if (a > 0.2 && dx * ax + dy * ay < -0.25) {
      a = 2 * Math.PI - a;
      dx = -dx;
      dy = -dy;
      dz = -dz;
    }
    if (a < angle) [angle, x, y, z, goal] = [a, dx, dy, dz, t];
  }
  if (angle < 0.004) {
    const sign = goal[0] * q[0] + goal[1] * q[1] < 0 ? -1 : 1;
    for (let i = 0; i < 4; i++) q[i] = goal[i] * sign;
    return 0;
  }
  spin(q, x, y, z, Math.min(angle * k, most));
  return angle;
}

export class BallPainter {
  /** All the balls' pictures side by side; ball n is the n-th square of `size` pixels. */
  readonly atlas = document.createElement('canvas');
  readonly shadow = document.createElement('canvas');
  size = 0;
  private radius = 0;
  private ctx = this.atlas.getContext('2d')!;
  private pixels: ImageData[] = [];
  /** Per pixel of a ball's square: the sphere's normal there, how much of the pixel it covers, and its light. */
  private nx = new Float32Array(0);
  private ny = new Float32Array(0);
  private nz = new Float32Array(0);
  private cover = new Float32Array(0);
  private lit = new Float32Array(0);
  private shine = new Float32Array(0);
  /** The numbers, as ink masks `glyphSize` square. */
  private glyphs: Uint8ClampedArray[] = [];
  private glyphSize = 0;

  constructor(private count: number) {}

  /** Make ready to draw balls of this radius (in canvas pixels). */
  resize(radius: number) {
    if (Math.abs(radius - this.radius) < 0.01) return false;
    this.radius = radius;
    const S = (this.size = Math.ceil(radius * 2) + 2);
    this.atlas.width = S * this.count;
    this.atlas.height = S;
    this.pixels = Array.from({ length: this.count }, () => this.ctx.createImageData(S, S));
    const len = S * S;
    this.nx = new Float32Array(len);
    this.ny = new Float32Array(len);
    this.nz = new Float32Array(len);
    this.cover = new Float32Array(len);
    this.lit = new Float32Array(len);
    this.shine = new Float32Array(len);
    // Light from the upper left, a little towards the viewer.
    const L = [-0.42, -0.52, 0.74];
    const H = [-0.23, -0.29, 0.93];
    for (let py = 0; py < S; py++) {
      for (let px = 0; px < S; px++) {
        const i = py * S + px;
        let x = (px + 0.5 - S / 2) / radius;
        let y = (py + 0.5 - S / 2) / radius;
        const r = Math.hypot(x, y);
        this.cover[i] = Math.max(0, Math.min(1, (1 - r) * radius + 0.5));
        if (r > 0.999) {
          x /= r / 0.999;
          y /= r / 0.999;
        }
        const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
        this.nx[i] = x;
        this.ny[i] = y;
        this.nz[i] = z;
        const d = Math.max(0, x * L[0] + y * L[1] + z * L[2]);
        // Darker towards the far rim, as a sphere is.
        this.lit[i] = (0.5 + 0.5 * d) * (0.78 + 0.22 * z);
        this.shine[i] = 255 * (0.75 * Math.pow(Math.max(0, x * H[0] + y * H[1] + z * H[2]), 60) + 0.1 * Math.pow(d, 6));
      }
    }
    this.drawGlyphs(Math.max(20, Math.min(96, Math.round(radius * SPOT_SIN * 2.6))));
    this.drawShadow(S, radius);
    return true;
  }

  private drawGlyphs(T: number) {
    this.glyphSize = T;
    const cv = document.createElement('canvas');
    cv.width = cv.height = T;
    const c = cv.getContext('2d', { willReadFrequently: true })!;
    c.textAlign = 'center';
    c.textBaseline = 'alphabetic';
    this.glyphs = [];
    for (let n = 0; n < this.count; n++) {
      c.clearRect(0, 0, T, T);
      if (n > 0) {
        const text = String(n);
        c.font = `800 ${T * (text.length > 1 ? 0.6 : 0.74)}px system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif`;
        const m = c.measureText(text);
        const h = m.actualBoundingBoxAscent;
        c.fillText(text, T / 2 + (text.length > 1 ? -T * 0.02 : 0), T / 2 + h / 2);
        // 6 and 9 are told apart by a line beneath.
        if (n === 6 || n === 9) c.fillRect(T * 0.34, T / 2 + h / 2 + T * 0.05, T * 0.32, T * 0.06);
      }
      const data = c.getImageData(0, 0, T, T).data;
      const ink = new Uint8ClampedArray(T * T);
      for (let i = 0; i < T * T; i++) ink[i] = data[i * 4 + 3];
      this.glyphs.push(ink);
    }
  }

  private drawShadow(S: number, radius: number) {
    this.shadow.width = this.shadow.height = S * 2;
    const c = this.shadow.getContext('2d')!;
    const g = c.createRadialGradient(S, S, radius * 0.35, S, S, radius * 1.25);
    g.addColorStop(0, 'rgba(0,0,0,0.5)');
    g.addColorStop(0.7, 'rgba(0,0,0,0.28)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = g;
    c.fillRect(0, 0, S * 2, S * 2);
  }

  /** Redraw ball `n`'s picture as turned by `q`. */
  paint(n: number, q: Quat) {
    const S = this.size;
    const img = this.pixels[n];
    const out = img.data;
    const [w, x, y, z] = q;
    // Rows of the matrix taking a point on the sphere as seen back to the ball's own frame.
    const m00 = 1 - 2 * (y * y + z * z);
    const m01 = 2 * (x * y + w * z);
    const m02 = 2 * (x * z - w * y);
    const m10 = 2 * (x * y - w * z);
    const m11 = 1 - 2 * (x * x + z * z);
    const m12 = 2 * (y * z + w * x);
    const m20 = 2 * (x * z + w * y);
    const m21 = 2 * (y * z - w * x);
    const m22 = 1 - 2 * (x * x + y * y);
    const [cr, cg, cb] = colourOf(n);
    const striped = n > 8;
    const cue = n === 0;
    const glyph = this.glyphs[n];
    const T = this.glyphSize;
    // Edges inside the ball are softened over about a pixel.
    const soft = this.radius / 1.3;
    const { nx, ny, nz, cover, lit, shine } = this;
    for (let i = 0, o = 0; i < S * S; i++, o += 4) {
      const a = cover[i];
      if (a === 0) {
        out[o + 3] = 0;
        continue;
      }
      const sx = nx[i];
      const sy = ny[i];
      const sz = nz[i];
      const lx = m00 * sx + m01 * sy + m02 * sz;
      const ly = m10 * sx + m11 * sy + m12 * sz;
      const lz = m20 * sx + m21 * sy + m22 * sz;
      let r = cr;
      let g = cg;
      let b = cb;
      if (cue) {
        // Six red dots, so its roll shows.
        const ax = lx < 0 ? -lx : lx;
        const ay = ly < 0 ? -ly : ly;
        const az = lz < 0 ? -lz : lz;
        const near = ax > ay ? (ax > az ? ax : az) : ay > az ? ay : az;
        if (near > DOT_COS - 0.01) {
          let k = (near - DOT_COS) * soft * 6.5 + 0.5;
          k = k < 0 ? 0 : k > 1 ? 1 : k;
          r += (DOT[0] - r) * k;
          g += (DOT[1] - g) * k;
          b += (DOT[2] - b) * k;
        }
      } else {
        if (striped) {
          // White but for a band round the middle.
          let k = ((ly < 0 ? -ly : ly) - STRIPE_SIN) * soft + 0.5;
          k = k < 0 ? 0 : k > 1 ? 1 : k;
          r += (WHITE[0] - r) * k;
          g += (WHITE[1] - g) * k;
          b += (WHITE[2] - b) * k;
        }
        const az = lz < 0 ? -lz : lz;
        if (az > SPOT_COS - 0.03) {
          // A white spot on each side, with the number on it (the far side's reads from there).
          let k = (az - SPOT_COS) * soft * 2 + 0.5;
          k = k < 0 ? 0 : k > 1 ? 1 : k;
          r += (WHITE[0] - r) * k;
          g += (WHITE[1] - g) * k;
          b += (WHITE[2] - b) * k;
          const u = ((lx / SPOT_SIN) * 0.5 + 0.5) * T - 0.5;
          const v = (((lz < 0 ? -ly : ly) / SPOT_SIN) * 0.5 + 0.5) * T - 0.5;
          if (u >= 0 && v >= 0 && u < T - 1 && v < T - 1) {
            const u0 = u | 0;
            const v0 = v | 0;
            const fu = u - u0;
            const fv = v - v0;
            const p = v0 * T + u0;
            const ink = ((glyph[p] * (1 - fu) + glyph[p + 1] * fu) * (1 - fv) + (glyph[p + T] * (1 - fu) + glyph[p + T + 1] * fu) * fv) / 255;
            const d = ink * k;
            r += (INK - r) * d;
            g += (INK - g) * d;
            b += (INK - b) * d;
          }
        }
      }
      const l = lit[i];
      const s = shine[i];
      out[o] = r * l + s;
      out[o + 1] = g * l + s;
      out[o + 2] = b * l + s;
      out[o + 3] = a * 255;
    }
    this.ctx.putImageData(img, n * S, 0);
  }

  /** Draw ball `n` centred on (x, y), optionally shrunk (dropping into a pocket). */
  draw(to: CanvasRenderingContext2D, n: number, x: number, y: number, scale = 1) {
    const S = this.size;
    const d = S * scale;
    to.drawImage(this.atlas, n * S, 0, S, S, x - d / 2, y - d / 2, d, d);
  }
}
