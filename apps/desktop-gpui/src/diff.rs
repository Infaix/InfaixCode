//! Line diff for the Dev tab's review pane (Cursor-style: see what the agent changed before keeping it).
//! Plain LCS, capped so a huge file cannot stall the UI thread.

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Op {
    Same,
    Add,
    Del,
}

pub const MAX_LINES: usize = 1500;

/// Ops in order, or None when either side is too large to diff here.
pub fn diff_lines(before: &str, after: &str) -> Option<Vec<(Op, String)>> {
    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();
    if a.len() > MAX_LINES || b.len() > MAX_LINES {
        return None;
    }
    let (n, m) = (a.len(), b.len());
    let mut lcs = vec![0u16; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lcs[at(i, j)] = if a[i] == b[j] { lcs[at(i + 1, j + 1)] + 1 } else { lcs[at(i + 1, j)].max(lcs[at(i, j + 1)]) };
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut out = Vec::with_capacity(n.max(m));
    while i < n && j < m {
        if a[i] == b[j] {
            out.push((Op::Same, a[i].to_string()));
            i += 1;
            j += 1;
        } else if lcs[at(i + 1, j)] >= lcs[at(i, j + 1)] {
            out.push((Op::Del, a[i].to_string()));
            i += 1;
        } else {
            out.push((Op::Add, b[j].to_string()));
            j += 1;
        }
    }
    out.extend(a[i..].iter().map(|l| (Op::Del, l.to_string())));
    out.extend(b[j..].iter().map(|l| (Op::Add, l.to_string())));
    Some(out)
}

/// (added, removed) line counts.
pub fn counts(ops: &[(Op, String)]) -> (usize, usize) {
    ops.iter().fold((0, 0), |(a, d), (op, _)| match op {
        Op::Add => (a + 1, d),
        Op::Del => (a, d + 1),
        Op::Same => (a, d),
    })
}

#[cfg(test)]
mod tests {
    use super::{Op, counts, diff_lines};

    #[test]
    fn finds_added_and_removed_lines() {
        let ops = diff_lines("a\nb\nc\n", "a\nx\nc\nd\n").unwrap();
        assert_eq!(counts(&ops), (2, 1));
        assert_eq!(ops[0], (Op::Same, "a".into()));
        assert!(diff_lines(&"x\n".repeat(2000), "").is_none());
    }
}
