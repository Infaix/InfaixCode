//! Lays out a graph like magnets on springs: every dot pushes the others away, links pull, and the middle holds it together.
//! Far-off dots count as one (Barnes-Hut), so thousands of them still move smoothly.

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Forces {
    pub center: f32,
    pub repel: f32,
    pub pull: f32,
    pub distance: f32,
}

#[derive(Clone, Copy, Default, Debug)]
pub struct Dot {
    pub x: f32,
    pub y: f32,
    vx: f32,
    vy: f32,
    pub links: u32,
    /// Held by the pointer: it stays where it is put.
    pub held: bool,
}

#[derive(Default)]
pub struct Layout {
    pub dots: Vec<Dot>,
    pub links: Vec<(u32, u32)>,
    heat: f32,
}

const COOL: f32 = 0.0228;
const STILL: f32 = 0.004;
/// Lower is more exact and slower.
const THETA: f32 = 0.9;
const NONE: u32 = u32::MAX;
const DEEPEST: u32 = 28;

#[derive(Clone, Copy)]
struct Cell {
    x: f32,
    y: f32,
    half: f32,
    mass: f32,
    mx: f32,
    my: f32,
    parts: [u32; 4],
    /// The one dot in here, or NONE when it is empty or divided.
    only: u32,
}

impl Cell {
    fn new(x: f32, y: f32, half: f32) -> Self {
        Self { x, y, half, mass: 0., mx: 0., my: 0., parts: [NONE; 4], only: NONE }
    }
}

/// Where a new dot starts: a spiral, so none are on top of each other.
pub fn spiral(at: usize) -> (f32, f32) {
    let (far, turn) = (14. * (at as f32 + 0.5).sqrt(), at as f32 * 2.399_963);
    (far * turn.cos(), far * turn.sin())
}

impl Layout {
    pub fn new(places: Vec<(f32, f32)>, links: Vec<(u32, u32)>) -> Self {
        let mut dots: Vec<Dot> = places.into_iter().map(|(x, y)| Dot { x, y, ..Default::default() }).collect();
        for (from, to) in &links {
            dots[*from as usize].links += 1;
            dots[*to as usize].links += 1;
        }
        Self { dots, links, heat: 1. }
    }

    pub fn warm(&mut self, heat: f32) {
        self.heat = self.heat.max(heat);
    }

    pub fn moving(&self) -> bool {
        self.heat > STILL && !self.dots.is_empty()
    }

    pub fn step(&mut self, forces: &Forces) {
        let rest = if self.dots.iter().any(|dot| dot.held) { 0.3 } else { 0. };
        self.heat += (rest - self.heat) * COOL;
        let heat = self.heat;
        for (from, to) in &self.links {
            let (a, b) = (self.dots[*from as usize], self.dots[*to as usize]);
            let (mut dx, dy) = (b.x + b.vx - a.x - a.vx, b.y + b.vy - a.y - a.vy);
            if dx == 0. && dy == 0. {
                dx = 0.01;
            }
            let far = (dx * dx + dy * dy).sqrt();
            let force = (far - forces.distance) / far * heat * forces.pull / a.links.min(b.links).max(1) as f32;
            // The one with fewer links does most of the moving.
            let share = a.links as f32 / (a.links + b.links).max(1) as f32;
            let (a, b) = (*from as usize, *to as usize);
            self.dots[b].vx -= dx * force * share;
            self.dots[b].vy -= dy * force * share;
            self.dots[a].vx += dx * force * (1. - share);
            self.dots[a].vy += dy * force * (1. - share);
        }
        let cells = self.tree();
        let mut stack = Vec::with_capacity(64);
        for at in 0..self.dots.len() {
            let (px, py) = push(&cells, &self.dots, at, &mut stack);
            let dot = &mut self.dots[at];
            if dot.held {
                (dot.vx, dot.vy) = (0., 0.);
                continue;
            }
            dot.vx = (dot.vx + px * forces.repel * heat - dot.x * forces.center * heat) * 0.6;
            dot.vy = (dot.vy + py * forces.repel * heat - dot.y * forces.center * heat) * 0.6;
            dot.x += dot.vx;
            dot.y += dot.vy;
        }
    }

    /// Left, top, right, bottom of all dots.
    pub fn edges(&self) -> Option<(f32, f32, f32, f32)> {
        self.dots.iter().fold(None, |all, dot| match all {
            None => Some((dot.x, dot.y, dot.x, dot.y)),
            Some((l, t, r, b)) => Some((l.min(dot.x), t.min(dot.y), r.max(dot.x), b.max(dot.y))),
        })
    }

    fn tree(&self) -> Vec<Cell> {
        let Some((l, t, r, b)) = self.edges() else { return Vec::new() };
        let mut cells = Vec::with_capacity(self.dots.len() * 2);
        cells.push(Cell::new((l + r) / 2., (t + b) / 2., ((r - l).max(b - t) / 2. + 1.).max(1.)));
        for at in 0..self.dots.len() {
            self.put(&mut cells, at as u32);
        }
        // Parts always come after their parent, so going backwards sums from the smallest up.
        for at in (0..cells.len()).rev() {
            let cell = cells[at];
            let (mut mass, mut mx, mut my) = (cell.mass, cell.mx, cell.my);
            for part in cell.parts.into_iter().filter(|part| *part != NONE) {
                let part = cells[part as usize];
                mass += part.mass;
                mx += part.mx * part.mass;
                my += part.my * part.mass;
            }
            if mass > 0. {
                let cell = &mut cells[at];
                (cell.mass, cell.mx, cell.my) = (mass, mx / mass, my / mass);
            }
        }
        cells
    }

    fn put(&self, cells: &mut Vec<Cell>, dot: u32) {
        let (mut at, mut dot, mut depth) = (0usize, dot, 0);
        let mut moved = None;
        loop {
            let here = self.dots[dot as usize];
            let cell = cells[at];
            let empty = cell.only == NONE && cell.mass == 0. && cell.parts == [NONE; 4];
            if empty || depth >= DEEPEST {
                // mx and my hold sums until the tree is done.
                let cell = &mut cells[at];
                cell.only = if empty { dot } else { NONE };
                cell.mass += 1.;
                cell.mx += here.x;
                cell.my += here.y;
                match moved.take() {
                    Some((next, from, level)) => (dot, at, depth) = (next, from, level),
                    None => return,
                }
                continue;
            }
            if cell.only != NONE {
                // Two in one place: divide it, move the first one down, then come back for the second.
                let first = cell.only;
                let cell = &mut cells[at];
                (cell.only, cell.mass, cell.mx, cell.my) = (NONE, 0., 0., 0.);
                let part = part_for(cells, at, self.dots[first as usize]);
                cells[part] = Cell { only: first, mass: 1., mx: self.dots[first as usize].x, my: self.dots[first as usize].y, ..cells[part] };
            }
            at = part_for(cells, at, here);
            depth += 1;
        }
    }
}

fn part_for(cells: &mut Vec<Cell>, at: usize, dot: Dot) -> usize {
    let cell = cells[at];
    let (right, low) = (dot.x > cell.x, dot.y > cell.y);
    let part = right as usize + 2 * low as usize;
    if cell.parts[part] == NONE {
        let half = cell.half / 2.;
        cells.push(Cell::new(cell.x + if right { half } else { -half }, cell.y + if low { half } else { -half }, half));
        cells[at].parts[part] = cells.len() as u32 - 1;
    }
    cells[at].parts[part] as usize
}

/// How hard, and which way, all others push one dot.
fn push(cells: &[Cell], dots: &[Dot], at: usize, stack: &mut Vec<u32>) -> (f32, f32) {
    let (dot, mut out) = (dots[at], (0., 0.));
    stack.clear();
    stack.push(0);
    while let Some(next) = stack.pop() {
        let cell = &cells[next as usize];
        if cell.mass == 0. || cell.only == at as u32 {
            continue;
        }
        let (dx, dy) = (dot.x - cell.mx, dot.y - cell.my);
        let far = dx * dx + dy * dy;
        let whole = cell.parts == [NONE; 4];
        if whole || (cell.half * 2.).powi(2) < THETA * THETA * far {
            let force = cell.mass / far.max(30.);
            out.0 += dx * force;
            out.1 += dy * force;
        } else {
            stack.extend(cell.parts.iter().filter(|part| **part != NONE));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const FORCES: Forces = Forces { center: 0.05, repel: 300., pull: 1., distance: 60. };

    fn settle(layout: &mut Layout) {
        for _ in 0..400 {
            layout.step(&FORCES);
        }
    }

    fn far(layout: &Layout, a: usize, b: usize) -> f32 {
        (layout.dots[a].x - layout.dots[b].x).hypot(layout.dots[a].y - layout.dots[b].y)
    }

    #[test]
    fn linked_dots_end_up_closer_than_strangers_and_it_comes_to_rest() {
        let mut layout = Layout::new((0..6).map(spiral).collect(), vec![(0, 5), (1, 2)]);
        settle(&mut layout);
        assert!(!layout.moving());
        assert!(far(&layout, 0, 5) < far(&layout, 3, 4) && far(&layout, 0, 5) > 20., "{}", far(&layout, 0, 5));
        assert!(layout.dots.iter().all(|dot| dot.x.is_finite() && dot.y.abs() < 2000.));
    }

    #[test]
    fn far_groups_push_about_as_hard_as_each_dot_on_its_own() {
        let places: Vec<(f32, f32)> = (0..500).map(spiral).collect();
        let layout = Layout::new(places, Vec::new());
        let cells = layout.tree();
        assert_eq!(cells[0].mass, 500.);
        for at in [0, 77, 499] {
            let exact = layout.dots.iter().enumerate().filter(|(other, _)| *other != at).fold((0., 0.), |sum, (_, other)| {
                let (dx, dy) = (layout.dots[at].x - other.x, layout.dots[at].y - other.y);
                let force = 1. / (dx * dx + dy * dy).max(30.);
                (sum.0 + dx * force, sum.1 + dy * force)
            });
            let quick = push(&cells, &layout.dots, at, &mut Vec::new());
            let (off, size) = ((exact.0 - quick.0 as f32).hypot(exact.1 - quick.1), exact.0.hypot(exact.1));
            assert!(off < size * 0.1 + 0.3, "{at}: {exact:?} {quick:?}");
        }
    }

    #[test]
    fn dots_in_one_place_do_not_break_it_and_a_held_dot_stays() {
        let mut layout = Layout::new(vec![(5., 5.); 40], vec![(0, 1)]);
        layout.dots[7].held = true;
        settle(&mut layout);
        assert_eq!((layout.dots[7].x, layout.dots[7].y), (5., 5.));
        assert!(layout.moving(), "it stays awake while a dot is held");
        assert!(layout.dots.iter().all(|dot| dot.x.is_finite() && dot.y.is_finite()));
        Layout::new(Vec::new(), Vec::new()).step(&FORCES);
    }
}
