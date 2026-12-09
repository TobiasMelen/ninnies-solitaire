//! Shape Escape's level maker: `npm run escape:levels` (or `cargo run --release -- [count]`).
//!
//! Builds trays the way puzzle makers do for sliding-block puzzles: grow a tray a shape at a
//! time, have a solver measure the fewest "shifts" (moves that only make room) it needs, and
//! hill-climb towards the number the level's place on the ladder asks for. The rules are the
//! same as src/games/escape/rules.ts; the tests there re-solve levels to check the two agree.
//!
//! Everything is a bitboard: a tray is at most 64 cells, so a set of cells (or of places a
//! shape's top-left corner can be) is one u64, sliding is a flood fill with shifts, and a whole
//! tray's state packs into a u128.
//!
//! Writes src/games/escape/levels/NN.json (CHUNK levels each, loaded by the app on demand) and
//! levels/meta.json.

use rayon::prelude::*;
use rustc_hash::FxHashSet;
use std::fmt::Write as _;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

const CHUNK: usize = 100;
const OUT: u8 = 127;
/// So a tray's state fits a u128 at 7 bits a shape.
const MAX_PIECES: usize = 18;

// ───────────────────────── shapes ─────────────────────────

struct Shape {
    cells: Vec<(u8, u8)>,
    w: u8,
    h: u8,
}

const BASE: &[&[(i8, i8)]] = &[
    &[(0, 0)],
    &[(0, 0), (1, 0)],
    &[(0, 0), (1, 0), (2, 0)],
    &[(0, 0), (0, 1), (1, 1)],
    &[(0, 0), (1, 0), (0, 1), (1, 1)],
    &[(0, 0), (1, 0), (2, 0), (3, 0)],
    &[(0, 0), (0, 1), (0, 2), (1, 2)],
    &[(0, 0), (1, 0), (2, 0), (1, 1)],
    &[(0, 0), (1, 0), (1, 1), (2, 1)],
    &[(0, 0), (0, 1), (1, 1), (2, 1), (2, 0)],
];
/// How often each base shape is dealt: the little ones are only filler.
const WEIGHT: &[u32] = &[1, 4, 4, 4, 3, 2, 3, 3, 3, 1];

/// Every way round each base shape can lie (turned and flipped, no repeats): all the shapes,
/// and which of them belong to each base shape.
static SHAPES: LazyLock<(Vec<Shape>, Vec<Vec<usize>>)> = LazyLock::new(|| {
    let mut all: Vec<Shape> = vec![];
    let mut by_base = vec![];
    for base in BASE {
        let mut mine = vec![];
        let mut c: Vec<(i8, i8)> = base.to_vec();
        for _flip in 0..2 {
            for _turn in 0..4 {
                c = c.iter().map(|&(x, y)| (-y, x)).collect();
                let mx = c.iter().map(|p| p.0).min().unwrap();
                let my = c.iter().map(|p| p.1).min().unwrap();
                let mut n: Vec<(u8, u8)> = c.iter().map(|&(x, y)| ((x - mx) as u8, (y - my) as u8)).collect();
                n.sort_by_key(|&(x, y)| (y, x));
                if !mine.iter().any(|&i: &usize| all[i].cells == n) {
                    let w = n.iter().map(|p| p.0).max().unwrap() + 1;
                    let h = n.iter().map(|p| p.1).max().unwrap() + 1;
                    mine.push(all.len());
                    all.push(Shape { cells: n, w, h });
                }
            }
            c = c.iter().map(|&(x, y)| (-x, y)).collect();
        }
        by_base.push(mine);
    }
    (all, by_base)
});

// ───────────────────────── trays ─────────────────────────

#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Top,
    Right,
    Bottom,
    Left,
}
const SIDES: [Side; 4] = [Side::Top, Side::Right, Side::Bottom, Side::Left];

impl Side {
    fn across(self) -> bool {
        matches!(self, Side::Top | Side::Bottom)
    }
    fn dir(self) -> (i8, i8) {
        match self {
            Side::Top => (0, -1),
            Side::Right => (1, 0),
            Side::Bottom => (0, 1),
            Side::Left => (-1, 0),
        }
    }
    fn letter(self) -> char {
        match self {
            Side::Top => 't',
            Side::Right => 'r',
            Side::Bottom => 'b',
            Side::Left => 'l',
        }
    }
}

/// Shapes that only slide one way: across (X) or up and down (Y).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Axis {
    X,
    Y,
}

#[derive(Clone)]
struct Gate {
    side: Side,
    at: u8,
    len: u8,
    colour: u8,
}

#[derive(Clone)]
struct Piece {
    colour: u8,
    shape: usize,
    x: u8,
    y: u8,
    axis: Option<Axis>,
}

#[derive(Clone)]
struct Tray {
    w: u8,
    h: u8,
    gates: Vec<Gate>,
    stones: Vec<u8>,
    pieces: Vec<Piece>,
}

// ───────────────────────── solving ─────────────────────────

/// The board's shape as bit masks.
struct Geo {
    w: u32,
    /// Every place but the first column, and but the last: what a step right, or left, may land on.
    not_first: u64,
    not_last: u64,
}

/// A shape as the solver sees it: its cells at each place it can be, and where it can leave from.
struct Comp {
    /// Cells covered with the shape's top-left at each place (0 where it would stick out).
    place: [u64; 64],
    /// Places where it stays inside the tray.
    inside: u64,
    /// Places it could leave from, and the cells that must be clear for it to slide out.
    exits: Vec<(u8, u64)>,
    /// Every cell any of its ways out needs clear.
    exit_cells: u64,
    /// How far each of its cells is from its top-left, in bits: the cells over a whole set of
    /// places at once are that set shifted by each of these.
    offs: [u32; 5],
    n_offs: usize,
    axis: Option<Axis>,
}

struct Solver {
    geo: Geo,
    stones: u64,
    comps: Vec<Comp>,
}

#[inline]
fn bits(mut m: u64) -> impl Iterator<Item = u8> {
    std::iter::from_fn(move || {
        if m == 0 {
            return None;
        }
        let b = m.trailing_zeros() as u8;
        m &= m - 1;
        Some(b)
    })
}

impl Solver {
    fn new(t: &Tray) -> Solver {
        let (w, h) = (t.w as u32, t.h as u32);
        let shapes = &SHAPES.0;
        let mut not_first = 0u64;
        let mut not_last = 0u64;
        for y in 0..h {
            for x in 0..w {
                let b = 1u64 << (y * w + x);
                if x != 0 {
                    not_first |= b;
                }
                if x != w - 1 {
                    not_last |= b;
                }
            }
        }
        let stones = t.stones.iter().fold(0u64, |m, &i| m | 1 << i);
        let comps = t
            .pieces
            .iter()
            .map(|p| {
                let s = &shapes[p.shape];
                let mut place = [0u64; 64];
                let mut inside = 0u64;
                let mut exits = vec![];
                for y in 0..=(h - s.h as u32) {
                    for x in 0..=(w - s.w as u32) {
                        let at = (y * w + x) as usize;
                        let m = s.cells.iter().fold(0u64, |m, &(cx, cy)| m | 1 << ((y + cy as u32) * w + x + cx as u32));
                        place[at] = m;
                        inside |= 1 << at;
                        for g in &t.gates {
                            if g.colour != p.colour || p.axis.is_some_and(|a| (a == Axis::X) == g.side.across()) {
                                continue;
                            }
                            let touches = match g.side {
                                Side::Top => y == 0,
                                Side::Bottom => y + s.h as u32 == h,
                                Side::Left => x == 0,
                                Side::Right => x + s.w as u32 == w,
                            };
                            let (from, size) = if g.side.across() { (x, s.w as u32) } else { (y, s.h as u32) };
                            if !touches || from < g.at as u32 || from + size > (g.at + g.len) as u32 {
                                continue;
                            }
                            // The cells each of its cells slides through on the way out.
                            let (dx, dy) = g.side.dir();
                            let mut lane = 0u64;
                            for &(cx, cy) in &s.cells {
                                let (mut ax, mut ay) = ((x + cx as u32) as i32 + dx as i32, (y + cy as u32) as i32 + dy as i32);
                                while ax >= 0 && ay >= 0 && ax < w as i32 && ay < h as i32 {
                                    lane |= 1 << (ay as u32 * w + ax as u32);
                                    ax += dx as i32;
                                    ay += dy as i32;
                                }
                            }
                            // A way out through a stone is no way out.
                            if (m | lane) & stones == 0 {
                                exits.push((at as u8, lane & !m));
                            }
                        }
                    }
                }
                let exit_cells = exits.iter().fold(0u64, |m, &(p, lane)| m | place[p as usize] | lane);
                let mut offs = [0u32; 5];
                for (k, &(cx, cy)) in s.cells.iter().enumerate() {
                    offs[k] = cy as u32 * w + cx as u32;
                }
                Comp { place, inside, exits, exit_cells, offs, n_offs: s.cells.len(), axis: p.axis }
            })
            .collect();
        Solver { geo: Geo { w, not_first, not_last }, stones, comps }
    }

    /// Everywhere a shape can slide to from `at`, with `occ` (not counting it) in the way.
    #[inline]
    fn reach(&self, c: &Comp, at: u8, occ: u64) -> u64 {
        // A place is blocked if any of the shape's cells would land on something.
        let blocked = c.offs[..c.n_offs].iter().fold(0u64, |m, &o| m | occ >> o);
        let free = c.inside & !blocked;
        let g = &self.geo;
        let mut r = 1u64 << at;
        loop {
            let mut n = r;
            if c.axis != Some(Axis::Y) {
                n |= ((r >> 1) & g.not_last) | ((r << 1) & g.not_first);
            }
            if c.axis != Some(Axis::X) {
                n |= (r >> g.w) | (r << g.w);
            }
            n &= free;
            if n == r {
                return r;
            }
            r = n;
        }
    }

    /// The cells that, if they came free, might let a stuck shape out: those its ways out need,
    /// and those of every place one step beyond where it can slide now.
    #[inline]
    fn watch(&self, c: &Comp, region: u64) -> u64 {
        let g = &self.geo;
        let edge = (((region >> 1) & g.not_last) | ((region << 1) & g.not_first) | (region >> g.w) | (region << g.w)) & c.inside & !region;
        c.offs[..c.n_offs].iter().fold(c.exit_cells, |m, &o| m | edge << o)
    }

    fn occupied(&self, pos: &[u8]) -> u64 {
        pos.iter().enumerate().fold(self.stones, |m, (i, &p)| if p == OUT { m } else { m | self.comps[i].place[p as usize] })
    }

    /// Can this shape get out from where it is, everything else staying put?
    #[inline]
    fn can_leave(&self, i: usize, at: u8, rest: u64) -> bool {
        let c = &self.comps[i];
        // Cheap first: is any way out open at all? Only then is it worth working out where it can slide.
        let mut open = 0u64;
        for &(p, lane) in &c.exits {
            if (c.place[p as usize] | lane) & rest == 0 {
                open |= 1 << p;
            }
        }
        open != 0 && self.reach(c, at, rest) & open != 0
    }

    /// Take out every shape that can get out, as long as any can. True when the tray is empty.
    fn clear_out(&self, pos: &mut [u8]) -> bool {
        let mut occ = self.occupied(pos);
        loop {
            let mut again = false;
            let mut live = false;
            for i in 0..pos.len() {
                if pos[i] == OUT {
                    continue;
                }
                let rest = occ & !self.comps[i].place[pos[i] as usize];
                if self.can_leave(i, pos[i], rest) {
                    pos[i] = OUT;
                    occ = rest;
                    again = true;
                } else {
                    live = true;
                }
            }
            if !again {
                return !live;
            }
        }
    }

    /// Take out whatever can get out after one shape moves, from a tray where nothing could:
    /// only shapes watching cells that have come free (`freed`) need looking at. True when the
    /// tray is empty.
    #[inline]
    fn clear_after(&self, pos: &mut [u8], mut occ: u64, mut freed: u64, watch: &[u64]) -> bool {
        loop {
            let mut again = false;
            for i in 0..pos.len() {
                if pos[i] == OUT || watch[i] & freed == 0 {
                    continue;
                }
                let mine = self.comps[i].place[pos[i] as usize];
                if self.can_leave(i, pos[i], occ & !mine) {
                    pos[i] = OUT;
                    occ &= !mine;
                    freed |= mine;
                    again = true;
                }
            }
            if !again {
                return pos.iter().all(|&p| p == OUT);
            }
        }
    }

    /// `clear_out`, writing down each shape taken out and where it leaves from.
    fn clear_out_moves(&self, pos: &mut [u8], moves: &mut Vec<(u8, u8)>) {
        let mut occ = self.occupied(pos);
        loop {
            let mut again = false;
            for i in 0..pos.len() {
                if pos[i] == OUT {
                    continue;
                }
                let c = &self.comps[i];
                let rest = occ & !c.place[pos[i] as usize];
                let open = c.exits.iter().filter(|&&(p, lane)| (c.place[p as usize] | lane) & rest == 0).fold(0u64, |m, e| m | 1 << e.0);
                if let Some(spot) = bits(self.reach(c, pos[i], rest) & open).next() {
                    moves.push((i as u8, spot));
                    pos[i] = OUT;
                    occ = rest;
                    again = true;
                }
            }
            if !again {
                return;
            }
        }
    }

    /// The moves that empty the tray in the fewest: (shape, place it goes to), exits included.
    fn plan(&self, start: &[u8]) -> Vec<(u8, u8)> {
        let (_, _, shifts) = self.solve(start, usize::MAX, u32::MAX).expect("a level that can't be solved");
        let mut pos = start.to_vec();
        let mut moves = vec![];
        self.clear_out_moves(&mut pos, &mut moves);
        for (j, q) in shifts {
            moves.push((j, q));
            pos[j as usize] = q;
            self.clear_out_moves(&mut pos, &mut moves);
        }
        assert!(pos.iter().all(|&p| p == OUT), "the plan doesn't empty the tray");
        moves
    }

    /// How many shapes could get out right away.
    fn free(&self, pos: &[u8]) -> usize {
        let occ = self.occupied(pos);
        (0..pos.len()).filter(|&i| self.can_leave(i, pos[i], occ & !self.comps[i].place[pos[i] as usize])).count()
    }

    /// The fewest shifts that empty the tray, how many trays it looked at to find out, and the
    /// shifts themselves (shape, place): a breadth-first search over the shifts, taking out
    /// whatever can get out after each one. None when it can't be emptied, not within `deepest`
    /// shifts, or not within `budget` trays.
    fn solve(&self, start: &[u8], budget: usize, deepest: u32) -> Option<(u32, usize, Vec<(u8, u8)>)> {
        let n = start.len();
        // A shape with no way out at all, wherever it goes, sinks the tray straight away.
        if self.comps.iter().any(|c| c.exits.is_empty()) {
            return None;
        }
        let mut pos = [0u8; MAX_PIECES];
        pos[..n].copy_from_slice(start);
        if self.clear_out(&mut pos[..n]) {
            return Some((0, 0, vec![]));
        }
        let pack = |p: &[u8]| p.iter().fold(0u128, |k, &v| k << 7 | v as u128);
        let unpack = |mut k: u128, p: &mut [u8]| {
            for v in p.iter_mut().rev() {
                *v = (k & 127) as u8;
                k >>= 7;
            }
        };
        let mut seen: FxHashSet<u128> = FxHashSet::default();
        let first = pack(&pos[..n]);
        seen.insert(first);
        // Each tray: its state, its depth, and the tray and shift it came from.
        let mut queue: Vec<(u128, u32)> = vec![(first, 0)];
        let mut came: Vec<(u32, u8, u8)> = vec![(u32::MAX, 0, 0)];
        let path = |came: &Vec<(u32, u8, u8)>, mut at: usize, last: (u8, u8)| {
            let mut out = vec![last];
            while came[at].0 != u32::MAX {
                out.push((came[at].1, came[at].2));
                at = came[at].0 as usize;
            }
            out.reverse();
            out
        };
        let mut i = 0;
        while i < queue.len() {
            let (key, depth) = queue[i];
            i += 1;
            unpack(key, &mut pos[..n]);
            let occ = self.occupied(&pos[..n]);
            // Nothing here can get out (it's been cleared). Where can each shape slide, and
            // which cells would have to come free for it to get out?
            let mut region = [0u64; MAX_PIECES];
            let mut watch = [0u64; MAX_PIECES];
            for i in 0..n {
                if pos[i] != OUT {
                    let c = &self.comps[i];
                    region[i] = self.reach(c, pos[i], occ & !c.place[pos[i] as usize]);
                    watch[i] = self.watch(c, region[i]);
                }
            }
            for j in 0..n {
                let at = pos[j];
                if at == OUT {
                    continue;
                }
                let gone = self.comps[j].place[at as usize];
                // Only shapes watching the cells it leaves could be freed by moving it (and it
                // can't free itself: it can reach just the same places from anywhere it goes).
                let woken = (0..n).any(|i| i != j && pos[i] != OUT && watch[i] & gone != 0);
                for q in bits(region[j] & !(1 << at)) {
                    let mut next = pos;
                    next[j] = q;
                    if woken && self.clear_after(&mut next[..n], occ & !gone | self.comps[j].place[q as usize], gone, &watch) {
                        return Some((depth + 1, queue.len(), path(&came, i - 1, (j as u8, q))));
                    }
                    // The last layer is only ever checked, never stored or searched from.
                    if depth + 1 >= deepest {
                        continue;
                    }
                    let k = pack(&next[..n]);
                    if seen.insert(k) {
                        queue.push((k, depth + 1));
                        came.push(((i - 1) as u32, j as u8, q));
                        if queue.len() > budget {
                            return None;
                        }
                    }
                }
            }
        }
        None
    }
}

fn positions(t: &Tray) -> Vec<u8> {
    t.pieces.iter().map(|p| p.y * t.w + p.x).collect()
}

// ───────────────────────── the ladder ─────────────────────────

#[derive(Clone)]
struct Spec {
    w: u8,
    h: u8,
    colours: usize,
    pieces: usize,
    stones: usize,
    /// Share of shapes that only slide one way.
    one_way: f64,
    /// Shifts wanted: at least, at most.
    shifts: (u32, u32),
}

const fn sp(w: u8, h: u8, colours: usize, pieces: usize, stones: usize, one_way: f64, lo: u32, hi: u32) -> Spec {
    Spec { w, h, colours, pieces, stones, one_way, shifts: (lo, hi) }
}

/// What each level asks for. The first hundred: a few levels that teach (drag one out; pick an
/// order; make room), then a slow climb with a breather every fifth level and a harder one every
/// tenth, and shapes that only slide one way brought in at 21. After that the trays take turns
/// at their sizes and the shifts keep creeping up, still in fives and tens.
fn spec(level: usize) -> Spec {
    match level {
        1 => return sp(4, 4, 2, 3, 0, 0.0, 0, 0),
        2 => return sp(4, 5, 2, 4, 0, 0.0, 0, 0),
        3 => return sp(4, 5, 3, 5, 0, 0.0, 1, 1),
        _ => {}
    }
    let breather = level % 5 == 0 && level % 10 != 0;
    let big = level % 10 == 0;
    let lift = |(lo, hi): (u32, u32), up: i32| {
        let lo2 = (lo as i32 + up).max(1) as u32;
        (lo2, ((hi as i32 + up).max(lo2 as i32)) as u32)
    };
    if level <= 100 {
        let rows: &[(usize, Spec)] = &[
            (4, sp(5, 5, 3, 6, 0, 0.0, 1, 1)),
            (7, sp(5, 6, 3, 7, 0, 0.0, 1, 2)),
            (12, sp(5, 6, 4, 8, 0, 0.0, 2, 2)),
            (18, sp(6, 6, 4, 9, 1, 0.0, 2, 3)),
            // One-way shapes arrive: just one or two at first, on an easier tray.
            (21, sp(5, 6, 3, 7, 0, 0.2, 1, 2)),
            (24, sp(6, 6, 4, 9, 0, 0.25, 2, 3)),
            (31, sp(6, 7, 5, 10, 1, 0.25, 3, 3)),
            (41, sp(6, 7, 5, 11, 1, 0.3, 3, 4)),
            (56, sp(7, 7, 5, 12, 1, 0.3, 4, 5)),
            (71, sp(7, 8, 6, 14, 2, 0.3, 4, 5)),
            (86, sp(7, 8, 6, 15, 2, 0.35, 5, 6)),
        ];
        let mut s = rows.iter().rev().find(|(from, _)| level >= *from).unwrap().1.clone();
        s.shifts = lift(s.shifts, if big { 1 } else if breather { -1 } else { 0 });
        return s;
    }
    // Past 100: four kinds of tray in turn, ten levels each, so it never settles into one look.
    let kinds = [
        sp(7, 8, 6, 15, 2, 0.3, 0, 0),
        sp(8, 8, 7, 17, 2, 0.35, 0, 0),
        sp(7, 7, 5, 13, 1, 0.4, 0, 0),
        sp(6, 8, 5, 13, 1, 0.25, 0, 0),
    ];
    let mut s = kinds[(level / 10) % 4].clone();
    // The usual target creeps from 5 to 7 shifts over the next couple of thousand levels.
    let base = 5 + ((level - 100) / 900).min(2) as u32;
    let up = if big { 1 } else if breather { -2 } else { 0 };
    s.shifts = lift((base - 1, base), up);
    s
}

// ───────────────────────── building ─────────────────────────

/// A small fast random generator (SplitMix64), so every level comes out the same each run.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn f(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
    fn below(&mut self, n: usize) -> usize {
        (self.f() * n as f64) as usize
    }
}

struct Rated {
    tray: Tray,
    shifts: u32,
    /// Trays the solver looked at: a tray one change away will need about as many.
    effort: usize,
}

/// How close a tray is to what the level wants: on target first, then full, then using every
/// colour, keeping its one-way shapes, and few shapes free from the off.
fn score(r: &Rated, want: &Spec, solver: &Solver) -> i64 {
    let (lo, hi) = want.shifts;
    let miss = if r.shifts < lo { lo - r.shifts } else { r.shifts.saturating_sub(hi) } as i64;
    let free = solver.free(&positions(&r.tray)) as i64;
    let mut used: Vec<u8> = r.tray.pieces.iter().map(|p| p.colour).collect();
    used.sort();
    used.dedup();
    let one_way = if want.one_way > 0.0 { ((want.one_way * want.pieces as f64).round() as i64).max(1) } else { 0 };
    let short = (one_way - r.tray.pieces.iter().filter(|p| p.axis.is_some()).count() as i64).max(0);
    -miss * 100 - (want.pieces as i64 - r.tray.pieces.len() as i64) * 6 - (free - 2).max(0) * 3 - (want.colours as i64 - used.len() as i64) * 20 - short * 15
}

fn fits(t: &Tray, shape: usize, x: u8, y: u8, except: usize) -> bool {
    let s = &SHAPES.0[shape];
    if x + s.w > t.w || y + s.h > t.h {
        return false;
    }
    let mut occ = vec![false; (t.w * t.h) as usize];
    for &i in &t.stones {
        occ[i as usize] = true;
    }
    for (i, p) in t.pieces.iter().enumerate() {
        if i == except {
            continue;
        }
        for &(cx, cy) in &SHAPES.0[p.shape].cells {
            occ[((p.y + cy) * t.w + p.x + cx) as usize] = true;
        }
    }
    s.cells.iter().all(|&(cx, cy)| !occ[((y + cy) * t.w + x + cx) as usize])
}

fn generate(level: usize, seed: u64, budget: usize) -> Rated {
    let want = spec(level);
    let mut rng = Rng(seed);
    let (w, h) = (want.w, want.h);
    let (shapes, by_base) = &*SHAPES;

    // Gates: one per colour, two or three wide, spread round the walls.
    let mut gates: Vec<Gate> = vec![];
    let mut sides = SIDES;
    for i in (1..4).rev() {
        sides.swap(i, rng.below(i + 1));
    }
    for _ in 0..80 {
        if gates.len() >= want.colours {
            break;
        }
        let side = if gates.len() < 4 { sides[gates.len()] } else { SIDES[rng.below(4)] };
        let wall = if side.across() { w } else { h };
        let len = if rng.f() < 0.35 { 3 } else { 2 };
        let at = rng.below((wall - len + 1) as usize) as u8;
        if gates.iter().any(|g| g.side == side && at < g.at + g.len + 1 && g.at < at + len + 1) {
            continue;
        }
        gates.push(Gate { side, at, len, colour: gates.len() as u8 });
    }
    // Colours drawn from the whole set, so trays don't all look alike.
    let mut hues: Vec<u8> = (0..8).collect();
    for i in (1..8).rev() {
        hues.swap(i, rng.below(i + 1));
    }
    for g in &mut gates {
        g.colour = hues[g.colour as usize];
    }
    let mut stones: Vec<u8> = vec![];
    while stones.len() < want.stones {
        let i = (1 + rng.below(h as usize - 2)) as u8 * w + 1 + rng.below(w as usize - 2) as u8;
        if !stones.contains(&i) {
            stones.push(i);
        }
    }

    let total: u32 = WEIGHT.iter().sum();
    // A new random shape for a gate, somewhere free in the tray (or None if it didn't fit).
    let new_piece = |rng: &mut Rng, t: &Tray, id: usize, gate: &Gate| -> Option<Piece> {
        let mut r = rng.f() * total as f64;
        let mut i = 0;
        loop {
            r -= WEIGHT[i] as f64;
            if r <= 0.0 {
                break;
            }
            i += 1;
        }
        let shape = by_base[i][rng.below(by_base[i].len())];
        let s = &shapes[shape];
        if (if gate.side.across() { s.w } else { s.h }) > gate.len {
            return None;
        }
        let axis = if rng.f() < want.one_way && s.cells.len() > 1 { Some(if gate.side.across() { Axis::Y } else { Axis::X }) } else { None };
        let x = rng.below((w - s.w + 1) as usize) as u8;
        let y = rng.below((h - s.h + 1) as usize) as u8;
        fits(t, shape, x, y, id).then_some(Piece { colour: gate.colour, shape, x, y, axis })
    };
    // Anything deeper than one past what the level wants would be thrown away anyway.
    let deepest = want.shifts.1 + 1;
    // A tray one change from the current one rarely needs a much bigger search; one that does
    // is usually a dead end, so it isn't worth searching to the end.
    let rate = |t: Tray, near: usize| -> Option<(Rated, Solver)> {
        let solver = Solver::new(&t);
        let (shifts, effort, _) = solver.solve(&positions(&t), budget.min((near * 8).max(8000)), deepest)?;
        Some((Rated { tray: t, shifts, effort }, solver))
    };
    let with_piece = |t: &Tray, id: usize, p: Piece| -> Tray {
        let mut t = t.clone();
        if id == t.pieces.len() {
            t.pieces.push(p);
        } else {
            t.pieces[id] = p;
        }
        t
    };

    // Grow: a shape at a time, each kept only if the tray can still be emptied.
    let empty = Tray { w, h, gates: gates.clone(), stones, pieces: vec![] };
    let mut cur = Rated { tray: empty.clone(), shifts: 0, effort: 0 };
    let mut cur_solver = Solver::new(&empty);
    let mut miss = 0;
    for _ in 0..1500 {
        if cur.tray.pieces.len() >= want.pieces.min(MAX_PIECES) {
            break;
        }
        miss += 1;
        let n = cur.tray.pieces.len();
        let gate = if miss < 40 { &gates[n % gates.len()] } else { &gates[rng.below(gates.len())] };
        let Some(p) = new_piece(&mut rng, &cur.tray, n, gate) else { continue };
        let Some((r, s)) = rate(with_piece(&cur.tray, n, p), cur.effort) else { continue };
        // While growing, lean towards the harder of the trays that work.
        if r.shifts >= cur.shifts || rng.f() < 0.5 {
            (cur, cur_solver) = (r, s);
            miss = 0;
        }
    }

    // Climb: change one shape at a time, keeping changes that don't make it worse.
    let mut best = score(&cur, &want, &cur_solver);
    let (lo, hi) = want.shifts;
    for step in 0..700 {
        if cur.shifts >= lo && cur.shifts <= hi && step > 60 && best > -10 {
            break;
        }
        let t = &cur.tray;
        if t.pieces.is_empty() {
            break;
        }
        let victim = rng.below(t.pieces.len());
        let roll = rng.f();
        let (id, next) = if roll < 0.45 || t.pieces.len() >= want.pieces.min(MAX_PIECES) {
            // Somewhere else, or a different shape in its place.
            let next = if roll < 0.25 {
                let p = &t.pieces[victim];
                let (x, y) = (rng.below(w as usize) as u8, rng.below(h as usize) as u8);
                fits(t, p.shape, x, y, victim).then(|| Piece { x, y, ..p.clone() })
            } else {
                let g = &gates[rng.below(gates.len())];
                new_piece(&mut rng, t, victim, g)
            };
            (victim, next)
        } else {
            let g = &gates[rng.below(gates.len())];
            (t.pieces.len(), new_piece(&mut rng, t, t.pieces.len(), g))
        };
        let Some(next) = next else { continue };
        let Some((r, s)) = rate(with_piece(t, id, next), cur.effort) else { continue };
        let sc = score(&r, &want, &s);
        if sc >= best {
            (cur, best) = (r, sc);
        }
    }
    // Colours whose gate got no shapes would only puzzle.
    let used: Vec<u8> = cur.tray.pieces.iter().map(|p| p.colour).collect();
    cur.tray.gates.retain(|g| used.contains(&g.colour));
    cur
}

/// The best of a dozen tries at a level: on target, with a one-way shape if it should have
/// them, then the fullest.
fn make(level: usize) -> Rated {
    let want = spec(level);
    let (lo, hi) = want.shifts;
    let off = |r: &Rated| if r.shifts < lo { lo - r.shifts } else { r.shifts.saturating_sub(hi) } as i64;
    let needs_one_way = want.one_way > 0.0;
    let one_way = |r: &Rated| (needs_one_way && r.tray.pieces.iter().any(|p| p.axis.is_some())) as i64;
    let rank = |r: &Rated| -off(r) * 1000 + one_way(r) * 100 + r.tray.pieces.len() as i64;
    // Harder trays need a longer look before the solver gives up on them.
    let budget = 15_000 + 8_000 * hi as usize;
    let mut best: Option<Rated> = None;
    for k in 0..12u64 {
        let r = generate(level, (level as u64).wrapping_mul(0x2545_f491_4f6c_dd1d) ^ k.wrapping_mul(0x9e37_79b9), budget);
        if best.as_ref().is_none_or(|b| rank(&r) > rank(b)) {
            best = Some(r);
        }
        let b = best.as_ref().unwrap();
        if off(b) == 0 && one_way(b) == needs_one_way as i64 && b.tray.pieces.len() + 1 >= want.pieces.min(MAX_PIECES) {
            break;
        }
    }
    best.unwrap()
}

// ───────────────────────── writing ─────────────────────────

/// A level as the app reads it: [w, h, gates, stones, pieces, shifts] (see rules.ts `LevelData`).
fn encode(r: &Rated) -> String {
    let t = &r.tray;
    let mut s = String::new();
    write!(s, "[{},{},[", t.w, t.h).unwrap();
    for (i, g) in t.gates.iter().enumerate() {
        write!(s, "{}[\"{}\",{},{},{}]", if i > 0 { "," } else { "" }, g.side.letter(), g.at, g.len, g.colour).unwrap();
    }
    s.push_str("],[");
    for (i, st) in t.stones.iter().enumerate() {
        write!(s, "{}{}", if i > 0 { "," } else { "" }, st).unwrap();
    }
    s.push_str("],[");
    for (i, p) in t.pieces.iter().enumerate() {
        let cells: String = SHAPES.0[p.shape].cells.iter().map(|&(x, y)| format!("{x}{y}")).collect();
        let axis = match p.axis {
            Some(Axis::X) => ",\"x\"",
            Some(Axis::Y) => ",\"y\"",
            None => "",
        };
        write!(s, "{}[{},\"{}\",{},{}{}]", if i > 0 { "," } else { "" }, p.colour, cells, p.x, p.y, axis).unwrap();
    }
    // The fewest-moves solution, for the hints: three characters a move (shape in base 36, then x and y).
    let plan: String = Solver::new(t)
        .plan(&positions(t))
        .iter()
        .map(|&(i, q)| format!("{}{}{}", std::char::from_digit(i as u32, 36).unwrap(), q % t.w, q / t.w))
        .collect();
    write!(s, "],{},\"{}\"]", r.shifts, plan).unwrap();
    s
}

/// A level read back from the pack (the inverse of `encode`, without the plan).
fn decode(v: &serde_json::Value) -> Rated {
    let n = |v: &serde_json::Value| v.as_u64().unwrap() as u8;
    let a = v.as_array().unwrap();
    let shapes = &SHAPES.0;
    Rated {
        tray: Tray {
            w: n(&a[0]),
            h: n(&a[1]),
            gates: a[2]
                .as_array()
                .unwrap()
                .iter()
                .map(|g| {
                    let g = g.as_array().unwrap();
                    let side = SIDES.into_iter().find(|s| s.letter().to_string() == g[0].as_str().unwrap()).unwrap();
                    Gate { side, at: n(&g[1]), len: n(&g[2]), colour: n(&g[3]) }
                })
                .collect(),
            stones: a[3].as_array().unwrap().iter().map(n).collect(),
            pieces: a[4]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| {
                    let p = p.as_array().unwrap();
                    let digits: Vec<u8> = p[1].as_str().unwrap().bytes().map(|b| b - b'0').collect();
                    let cells: Vec<(u8, u8)> = digits.chunks(2).map(|c| (c[0], c[1])).collect();
                    let shape = shapes.iter().position(|s| s.cells == cells).expect("a shape the maker doesn't know");
                    let axis = p.get(4).map(|a| if a.as_str() == Some("x") { Axis::X } else { Axis::Y });
                    Piece { colour: n(&p[0]), shape, x: n(&p[2]), y: n(&p[3]), axis }
                })
                .collect(),
        },
        shifts: a[5].as_u64().unwrap() as u32,
        effort: 0,
    }
}

fn main() {
    // `plans`: give every level in the pack that hasn't got one its plan, leaving the trays as they are.
    if std::env::args().nth(1).as_deref() == Some("plans") {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/games/escape/levels");
        let mut files: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.path()).filter(|p| p.file_name().unwrap().to_str().unwrap().starts_with(|c: char| c.is_ascii_digit())).collect();
        files.sort();
        files.par_iter().for_each(|f| {
            let levels: Vec<serde_json::Value> = serde_json::from_str(&std::fs::read_to_string(f).unwrap()).unwrap();
            let lines: Vec<String> = levels
                .iter()
                .map(|v| if v.as_array().unwrap().len() > 6 { serde_json::to_string(v).unwrap() } else { encode(&decode(v)) })
                .collect();
            std::fs::write(f, format!("[\n{}\n]\n", lines.join(",\n"))).unwrap();
            eprintln!("{}: done", f.file_name().unwrap().to_str().unwrap());
        });
        return;
    }
    // `bench first last`: make those levels and say how long each took, writing nothing.
    if std::env::args().nth(1).as_deref() == Some("bench") {
        let a: Vec<usize> = std::env::args().skip(2).filter_map(|a| a.parse().ok()).collect();
        let t0 = Instant::now();
        (a[0]..=a[1]).into_par_iter().for_each(|level| {
            let t = Instant::now();
            let r = make(level);
            eprintln!("level {level}: {} shapes, {} shifts (wanted {:?}) in {:.1}s", r.tray.pieces.len(), r.shifts, spec(level).shifts, t.elapsed().as_secs_f64());
        });
        eprintln!("all in {:.1}s", t0.elapsed().as_secs_f64());
        return;
    }
    // `[first] last`: make levels first..=last (first defaults to 1, last to 5000) and write them
    // into the pack, leaving any others already there alone. Levels come in chunks of CHUNK, so
    // a range starts at the first level of a chunk.
    let args: Vec<usize> = std::env::args().skip(1).filter_map(|a| a.parse().ok()).collect();
    let (first, last) = match args[..] {
        [] => (1, 5000),
        [last] => (1, last),
        [first, last, ..] => (first, last),
    };
    assert!(first % CHUNK == 1 && first <= last, "levels go in chunks of {CHUNK}: start a range at 1, 101, 201…");
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/games/escape/levels");
    std::fs::create_dir_all(&dir).unwrap();
    let t0 = Instant::now();
    let done = AtomicUsize::new(0);
    let total = last - first + 1;
    // Hardest first, so the slow ones don't all end up waiting at the back.
    let mut order: Vec<usize> = (first..=last).collect();
    order.sort_by_key(|&l| std::cmp::Reverse(spec(l).shifts.1 * 100 + spec(l).pieces as u32));
    let mut made: Vec<(usize, String, u32)> = order
        .par_iter()
        .map(|&level| {
            let r = make(level);
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            if n % 100 == 0 {
                eprintln!("{n}/{total} levels in {:.0}s", t0.elapsed().as_secs_f64());
            }
            (level, encode(&r), r.shifts)
        })
        .collect();
    made.sort_by_key(|m| m.0);
    let off = made
        .iter()
        .filter(|(level, _, shifts)| {
            let (lo, hi) = spec(*level).shifts;
            *shifts < lo || *shifts > hi
        })
        .count();
    for chunk in made.chunks(CHUNK) {
        let body: Vec<&str> = chunk.iter().map(|m| m.1.as_str()).collect();
        let name = format!("{:02}.json", (chunk[0].0 - 1) / CHUNK);
        std::fs::write(dir.join(name), format!("[\n{}\n]\n", body.join(",\n"))).unwrap();
    }
    // The pack is as long as its unbroken run of chunks from the start.
    let mut count = 0;
    while dir.join(format!("{:02}.json", count / CHUNK)).exists() {
        count += CHUNK;
    }
    let last_chunk = std::fs::read_to_string(dir.join(format!("{:02}.json", count / CHUNK - 1))).unwrap();
    count = count - CHUNK + last_chunk.lines().filter(|l| l.starts_with("[")).count() - 1;
    let one_way_from = (1..=count).find(|&l| spec(l).one_way > 0.0).unwrap_or(0);
    std::fs::write(dir.join("meta.json"), format!("{{ \"count\": {count}, \"chunk\": {CHUNK}, \"oneWayFrom\": {one_way_from} }}\n")).unwrap();
    eprintln!("{total} levels ({off} off target) written in {:.0}s; the pack has {count}", t0.elapsed().as_secs_f64());
}
