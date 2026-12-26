//! Takes secrets out of commands before they are shown in lists and activity. An approval still shows the real command,
//! because you have to judge what will run.
//!
//! It knows names ("API_KEY=", "?token=", "--password x"), logins in addresses, and keys that give themselves away by how
//! they start. A secret that looks like any other word cannot be found.

const HIDDEN: &str = "[hidden]";
const STARTS: [&str; 18] =
    ["sk-", "sk_live_", "sk_test_", "whsec_", "nvapi-", "ghp_", "gho_", "ghu_", "ghs_", "github_pat_", "glpat-", "xoxb-", "xoxp-", "npm_", "hf_", "AIza", "AKIA", "eyJ"];
const NAMES: [&str; 11] = ["password", "passwd", "passphrase", "secret", "token", "apikey", "accesskey", "privatekey", "credential", "authorization", "signature"];

/// Whether a name such as "api-key", "DB_PASSWORD" or "_authToken" stands for a secret.
fn is_secret(name: &str) -> bool {
    let plain: String = name.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_ascii_lowercase();
    // "max_tokens" is a number, "password-file" a place.
    let other = ["tokens", "file", "path", "stdin", "name"].iter().any(|end| plain.ends_with(end)) || plain.contains("tokeniz");
    !other && NAMES.iter().any(|part| plain.contains(part)) || plain == "pwd" || plain == "pass"
}

/// How much of `rest` is a key that gives itself away.
fn known(rest: &str) -> Option<usize> {
    STARTS.iter().find_map(|start| {
        let tail = rest.strip_prefix(start)?;
        let dots = *start == "eyJ";
        let long = tail.chars().take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') || dots && *ch == '.').count();
        (long >= 12).then_some(start.len() + long)
    })
}

/// The length of the value that starts here, or none when it only names where the secret is ("$TOKEN", "%TOKEN%").
fn value(rest: &str) -> Option<usize> {
    let first = rest.chars().next()?;
    let refers = |text: &str| text.starts_with(['$', '%', '<']);
    if let '"' | '\'' = first {
        if first == '"' && refers(&rest[1..]) {
            return None;
        }
        let mut escaped = false;
        for (at, ch) in rest.char_indices().skip(1) {
            if ch == first && !escaped {
                return Some(at + 1);
            }
            escaped = ch == '\\' && !escaped;
        }
        // Never closed: to the shell, all of the rest belongs to it.
        return Some(rest.len());
    }
    if refers(rest) {
        return None;
    }
    if rest.strip_prefix(HIDDEN).is_some_and(|after| !after.starts_with(char::is_alphanumeric)) {
        return Some(HIDDEN.len());
    }
    let ends = |at: usize, ch: char| match ch {
        ';' | '&' => true,
        // The end of a quote that began before the name.
        '"' | '\'' => rest[at + 1..].chars().next().is_none_or(|next| next.is_whitespace() || matches!(next, ',' | ';' | ')' | '}' | ']')),
        _ => ch.is_whitespace(),
    };
    let long = rest.char_indices().find(|(at, ch)| ends(*at, *ch)).map_or(rest.len(), |(at, _)| at);
    (long > 0).then_some(long)
}

fn blanks(text: &str) -> usize {
    text.len() - text.trim_start_matches([' ', '\t']).len()
}

/// Copies what stands before a value ("=", quotes, "Bearer") and hides the value. Gives back how far it went.
fn hide_value(rest: &str, out: &mut String) -> usize {
    let mut at = blanks(rest);
    let quote = usize::from(rest[at..].starts_with(['"', '\'']));
    let word: String = rest[at + quote..].chars().take_while(char::is_ascii_alphabetic).collect();
    let after = at + quote + word.len();
    // "Authorization: Bearer x" names a kind first.
    if ["bearer", "basic", "token"].contains(&word.to_ascii_lowercase().as_str()) && blanks(&rest[after..]) > 0 {
        at = after + blanks(&rest[after..]);
    }
    out.push_str(&rest[..at]);
    match value(&rest[at..]) {
        Some(long) => {
            out.push_str(HIDDEN);
            at + long
        }
        None => at,
    }
}

pub fn hide(text: &str) -> String {
    let mut out = String::new();
    let mut at = 0;
    // The program of this part of the command line: some have a short flag for a password.
    let mut program = String::new();
    let mut fresh = true;
    while let Some(first) = text[at..].chars().next() {
        let rest = &text[at..];
        let before = text[..at].chars().next_back();
        let starts_word = before.is_none_or(char::is_whitespace);
        if starts_word && rest.starts_with('-') {
            let flag = &rest[..rest.find(char::is_whitespace).unwrap_or(rest.len())];
            let gap = blanks(&rest[flag.len()..]);
            let next = &rest[flag.len() + gap..];
            let named = |allowed: &[&str]| allowed.contains(&program.as_str());
            // "--password x", but not "--show-token --verbose".
            if flag.starts_with("--") && !flag.contains('=') && is_secret(flag) && gap > 0 && !next.starts_with('-') || flag == "-a" && named(&["redis-cli"]) || flag == "-p" && named(&["sshpass"]) {
                out.push_str(flag);
                at += flag.len();
                at += hide_value(&text[at..], &mut out);
                continue;
            }
            if named(&["mysql", "mysqldump", "mysqladmin", "mariadb"]) && flag.starts_with("-p") && flag.len() > 2 && value(&rest[2..]).is_some() {
                out.push_str("-p");
                out.push_str(HIDDEN);
                at += 2 + value(&rest[2..]).unwrap_or(0);
                continue;
            }
            // "-u name:word"
            let login = next.find([':', ' ']).filter(|_| matches!(flag, "-u" | "--user") && gap > 0).filter(|&colon| next[colon..].starts_with(':'));
            if let Some(colon) = login {
                let name = flag.len() + gap + colon + 1;
                out.push_str(&rest[..name]);
                at += name;
                // The quote in "'name:word'" ends it too.
                at += hide_value(&text[at..], &mut out);
                continue;
            }
        }
        // "https://name:word@host"
        if let Some(after) = rest.strip_prefix("://") {
            let host = &after[..after.find(|ch: char| ch.is_whitespace() || matches!(ch, '/' | '"' | '\'' | '?')).unwrap_or(after.len())];
            if let Some((colon, end)) = host.rfind('@').and_then(|end| host[..end].find(':').map(|colon| (colon, end))) {
                if value(&host[colon + 1..end]).is_some() {
                    out.push_str(&format!("://{}:{HIDDEN}", &host[..colon]));
                    at += 3 + end;
                    continue;
                }
            }
        }
        if !before.is_some_and(|ch| ch.is_ascii_alphanumeric()) {
            if let Some(long) = known(rest) {
                out.push_str(HIDDEN);
                at += long;
                continue;
            }
        }
        if first.is_ascii_alphanumeric() || first == '_' {
            let name = &rest[..rest.find(|ch: char| !ch.is_ascii_alphanumeric() && !matches!(ch, '_' | '-')).unwrap_or(rest.len())];
            if fresh && !rest[name.len()..].starts_with('=') {
                (program, fresh) = (name.to_ascii_lowercase(), false);
            }
            out.push_str(name);
            at += name.len();
            let rest = &text[at..];
            if name.eq_ignore_ascii_case("bearer") && blanks(rest) > 0 {
                at += hide_value(rest, &mut out);
                continue;
            }
            // `"name" : value`, `name=value`; not `name::path`, `name == other` or `name => {`.
            let quote = usize::from(rest.starts_with(['"', '\'']));
            let sign = quote + blanks(&rest[quote..]);
            let after = rest[sign..].strip_prefix(['=', ':']);
            if let (true, Some(after)) = (is_secret(name), after.filter(|after| !after.starts_with([':', '=', '>', '/']))) {
                let done = rest.len() - after.len();
                out.push_str(&rest[..done]);
                at += done;
                at += hide_value(&text[at..], &mut out);
            }
            continue;
        }
        fresh = fresh || matches!(first, '|' | ';' | '&' | '\n');
        out.push(first);
        at += first.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::hide;

    #[test]
    fn secrets_go_and_the_command_stays_readable() {
        for (shown, expected) in [
            ("curl -H 'Authorization: Bearer abc.def' https://x.dev", "curl -H 'Authorization: Bearer [hidden]' https://x.dev"),
            ("API_KEY=hunter22 npm test", "API_KEY=[hidden] npm test"),
            ("DB_PASSWORD=\"two words\" run", "DB_PASSWORD=[hidden] run"),
            ("DB_PASSWORD=\"a \\\" b\" run", "DB_PASSWORD=[hidden] run"),
            ("PASSWORD=a,b run", "PASSWORD=[hidden] run"),
            ("deploy --token abc123 --force", "deploy --token [hidden] --force"),
            ("deploy --password=abc", "deploy --password=[hidden]"),
            ("deploy --password \"open", "deploy --password [hidden]"),
            ("curl -u me:word host", "curl -u me:[hidden] host"),
            ("curl -u 'me:word' host", "curl -u 'me:[hidden]' host"),
            ("git clone https://me:word@host/a.git", "git clone https://me:[hidden]@host/a.git"),
            ("curl \"https://api.x.dev/v1?api_key=abc123&page=2\"", "curl \"https://api.x.dev/v1?api_key=[hidden]&page=2\""),
            ("curl https://x.dev/a?access_token=zzz", "curl https://x.dev/a?access_token=[hidden]"),
            ("$env:API_KEY='hunter22'; npm test", "$env:API_KEY=[hidden]; npm test"),
            ("$h = @{ \"Authorization\" = \"Bearer abc\" }", "$h = @{ \"Authorization\" = \"Bearer [hidden]\" }"),
            ("npm config set //registry.npmjs.org/:_authToken=abc123", "npm config set //registry.npmjs.org/:_authToken=[hidden]"),
            ("run \"Server=db;Password=hunter22;Port=1\"", "run \"Server=db;Password=[hidden];Port=1\""),
            ("echo {\"password\": \"x\", \"a\": 1}", "echo {\"password\": [hidden], \"a\": 1}"),
            ("password: hunter22", "password: [hidden]"),
            ("mysql -u root -phunter2 db", "mysql -u root -p[hidden] db"),
            ("cd a && redis-cli -a hunter2 ping", "cd a && redis-cli -a [hidden] ping"),
            ("say eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIx.abc-_1 ok", "say [hidden] ok"),
        ] {
            assert_eq!(hide(shown), expected, "{shown}");
            assert_eq!(hide(expected), expected, "twice: {shown}");
        }
        let key = format!("say sk-{}, ok", "a1".repeat(12));
        assert_eq!(hide(&key), "say [hidden], ok");
    }

    #[test]
    fn ordinary_commands_are_left_alone() {
        for same in [
            "npm test -- --grep \"a: b\"",
            "run --max_tokens=500",
            "echo $TOKEN",
            "deploy --token $TOKEN",
            "curl -H \"Authorization: Bearer $TOKEN\" host",
            "deploy --token -v",
            "gh auth status --show-token --hostname x",
            "docker login --password-stdin -u me",
            "deploy --password-file ./x",
            "git log --format=%h:%s",
            "cat src/token.rs:12",
            "let t = token::next();",
            "if token == other { token => a }",
            "curl http://localhost:3000/a",
            "mkdir -p a/b",
            "docker run -p 80:80 x",
            "ps -a",
            "héllo  ✓\ttwo",
            "task-force",
            "",
        ] {
            assert_eq!(hide(same), same);
        }
    }

    #[test]
    fn odd_text_never_breaks_it() {
        let parts = ["token", "=", ":", "\"", "'", " ", "é", "🙂", "://", "@", "-p", "--password", "mysql", "Bearer ", "\\", "\n", "-u ", "$", "eyJ"];
        let mut seed = 7usize;
        for _ in 0..20_000 {
            let text: String = (0..8)
                .map(|_| {
                    seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345) & 0x7fff_ffff;
                    parts[(seed >> 8) % parts.len()]
                })
                .collect();
            hide(&text);
        }
    }
}
