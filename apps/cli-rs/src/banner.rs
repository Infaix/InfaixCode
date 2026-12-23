//! The INFAIXCODE wordmark: letters drawn as square pixels in the colours of the Infaix logo.
//! Two pixels share a cell ("▀"), so letters keep their shape in any terminal font.
use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};

/// The logo from top to bottom: blue, violet, pink, then back to blue-grey (sampled from infaix-logo.png).
const DARK_STOPS: [(u8, u8, u8); 5] = [(0x8d, 0xa4, 0xdd), (0xac, 0xa9, 0xdf), (0xca, 0xab, 0xec), (0xe7, 0xb9, 0xf6), (0x9d, 0xad, 0xd7)];
/// The same hues, darker, so they still read on the light theme (4.5:1 or better on its ground).
const LIGHT_STOPS: [(u8, u8, u8); 5] = [(0x3a, 0x55, 0xa8), (0x5a, 0x4f, 0xb0), (0x7a, 0x3f, 0xbd), (0x95, 0x35, 0xb5), (0x43, 0x59, 0x99)];

const ROWS: usize = 7;
fn glyph(letter: char) -> [&'static str; ROWS] {
    match letter {
        'I' => ["###", " # ", " # ", " # ", " # ", " # ", "###"],
        'N' => ["#   #", "##  #", "##  #", "# # #", "#  ##", "#  ##", "#   #"],
        'F' => ["#####", "#    ", "#    ", "#### ", "#    ", "#    ", "#    "],
        'A' => [" ### ", "#   #", "#   #", "#####", "#   #", "#   #", "#   #"],
        'X' => ["#   #", "#   #", " # # ", "  #  ", " # # ", "#   #", "#   #"],
        'C' => [" ### ", "#   #", "#    ", "#    ", "#    ", "#   #", " ### "],
        'O' => [" ### ", "#   #", "#   #", "#   #", "#   #", "#   #", " ### "],
        'D' => ["#### ", "#   #", "#   #", "#   #", "#   #", "#   #", "#### "],
        _ => ["#####", "#    ", "#    ", "#### ", "#    ", "#    ", "#####"],
    }
}

fn mix(stops: &[(u8, u8, u8); 5], t: f32) -> Color {
    let at = t.clamp(0.0, 1.0) * (stops.len() - 1) as f32;
    let low = (at as usize).min(stops.len() - 2);
    let part = at - low as f32;
    let one = |a: u8, b: u8| (a as f32 + (b as f32 - a as f32) * part).round() as u8;
    let (a, b) = (stops[low], stops[low + 1]);
    Color::Rgb(one(a.0, b.0), one(a.1, b.1), one(a.2, b.2))
}

/// The word as pixels, `scale` wide and high per dot.
fn pixels(word: &str, scale: usize) -> Vec<Vec<bool>> {
    let mut rows = vec![Vec::new(); ROWS];
    for (index, letter) in word.chars().enumerate() {
        for (row, dots) in rows.iter_mut().zip(glyph(letter)) {
            if index > 0 {
                row.push(false);
            }
            row.extend(dots.chars().map(|dot| dot == '#'));
        }
    }
    rows.into_iter()
        .flat_map(|row| {
            let wide: Vec<bool> = row.into_iter().flat_map(|dot| std::iter::repeat_n(dot, scale)).collect();
            std::iter::repeat_n(wide, scale)
        })
        .collect()
}

/// `reveal` runs 0 to 1 while the wordmark wipes in from the left.
fn paint(words: &[&str], scale: usize, light: bool, reveal: f32) -> Vec<Line<'static>> {
    let stops = if light { &LIGHT_STOPS } else { &DARK_STOPS };
    let mut out = Vec::new();
    for word in words {
        if !out.is_empty() {
            out.push(Line::default());
        }
        let grid = pixels(word, scale);
        let (width, height) = (grid[0].len(), grid.len());
        let shown = (width as f32 * reveal).ceil() as usize;
        for y in (0..height).step_by(2) {
            let spans = (0..width)
                .map(|x| {
                    let on = |y: usize| x < shown && grid.get(y).is_some_and(|row| row[x]);
                    // Diagonal, so a wide word shows all of the logo's colours, not one flat band.
                    let color = |y: usize| mix(stops, x as f32 / width as f32 * 0.75 + y as f32 / height as f32 * 0.25);
                    match (on(y), on(y + 1)) {
                        (true, true) => Span::styled("█", Style::default().fg(color(y))),
                        (true, false) => Span::styled("▀", Style::default().fg(color(y))),
                        (false, true) => Span::styled("▄", Style::default().fg(color(y + 1))),
                        _ => Span::raw(" "),
                    }
                })
                .collect::<Vec<_>>();
            out.push(Line::from(spans));
        }
    }
    out
}

/// The biggest wordmark that fits, or one plain line when nothing does.
pub fn wordmark(width: usize, height: usize, light: bool, reveal: f32) -> Vec<Line<'static>> {
    let options: [(&[&str], usize); 5] = [
        (&["INFAIXCODE"], 3),
        (&["INFAIXCODE"], 2),
        (&["INFAIX", "CODE"], 2),
        (&["INFAIXCODE"], 1),
        (&["INFAIX", "CODE"], 1),
    ];
    for (words, scale) in options {
        let wide = words.iter().map(|word| pixels(word, scale)[0].len()).max().unwrap_or(0);
        let high = words.len() * (ROWS * scale).div_ceil(2) + words.len() - 1;
        if wide <= width && high <= height {
            return paint(words, scale, light, reveal);
        }
    }
    vec![Line::from(Span::styled("INFAIXCODE", Style::default().fg(mix(if light { &LIGHT_STOPS } else { &DARK_STOPS }, 0.5))))]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_biggest_size_that_fits() {
        for (width, height, lines) in [(200, 30, 11), (120, 30, 7), (80, 20, 15), (80, 10, 4), (40, 10, 9), (20, 3, 1)] {
            let art = wordmark(width, height, false, 1.0);
            assert_eq!(art.len(), lines, "{width}x{height}");
            assert!(art.iter().all(|line| line.width() <= width), "{width}x{height} is too wide");
        }
    }

    #[test]
    fn letters_are_whole_and_the_colours_run_through_the_logo() {
        let art: Vec<String> = wordmark(80, 5, false, 1.0).iter().map(Line::to_string).collect();
        assert!(art[0].starts_with("▀█▀ █▄  █ █▀▀▀▀ "), "{}", art[0]);
        let first = wordmark(80, 5, false, 1.0)[0].spans[0].style.fg;
        assert_eq!(first, Some(Color::Rgb(0x8d, 0xa4, 0xdd)));
    }
}
