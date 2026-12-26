//! Models, effort levels, skills and extensions, as the engine knows them. The desktop app reads the same lists, so
//! what you mark or choose here shows there too.
use crate::http::{json_str, Client};
use crate::picker::{Kind, Picker, Row};
use serde_json::{json, Value};

/// Uses your own order of models and goes on with the next one at a limit.
pub const AUTO: &str = "auto";

#[derive(Clone, Default, Debug)]
pub struct ModelRow {
    pub route: String,
    pub provider: String,
    pub free: bool,
    pub about: String,
    /// The levels this model offers. Empty when it has none to choose from.
    pub efforts: Vec<String>,
    /// The level you chose, if any.
    pub effort: Option<String>,
    pub star: bool,
}

fn plain(text: &str) -> String {
    text.chars().map(|ch| if ch.is_control() { ' ' } else { ch }).collect()
}

fn words(row: &Value, key: &str) -> String {
    plain(&json_str(row, key))
}

fn about(row: &Value, free: bool) -> String {
    let price = |key: &str| row[key].as_f64().filter(|price| *price > 0.);
    let mut parts = Vec::new();
    if free {
        parts.push("free".to_string());
    } else if let (Some(input), Some(output)) = (price("priceIn"), price("priceOut")) {
        parts.push(format!("${input:.2} in, ${output:.2} out per million"));
    } else {
        parts.push(words(row, "classification"));
    }
    if let Some(room) = row["contextTokens"].as_u64() {
        parts.push(format!("{}k context", room / 1000));
    }
    parts.retain(|part| !part.is_empty());
    parts.join(", ")
}

/// Every model you can use: your favourites in your order, then free ones, then the rest.
pub fn arrange(rows: &Value, mine: &Value) -> Vec<ModelRow> {
    let stars: Vec<&str> = mine["favourites"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let mut found: Vec<ModelRow> = Vec::new();
    for row in rows.as_array().into_iter().flatten() {
        let route = words(row, "route");
        // One provider can be connected twice.
        if route.is_empty() || found.iter().any(|known| known.route == route) {
            continue;
        }
        let free = row["free"].as_bool() == Some(true);
        let provider = Some(words(row, "providerName")).filter(|name| !name.is_empty()).unwrap_or_else(|| words(row, "provider"));
        let efforts = row["efforts"].as_array().into_iter().flatten().filter_map(Value::as_str).map(plain).collect();
        let effort = row["effort"].as_str().map(plain);
        found.push(ModelRow { star: stars.contains(&route.as_str()), about: about(row, free), route, provider, free, efforts, effort });
    }
    found.sort_by_key(|row| (stars.iter().position(|star| *star == row.route).unwrap_or(usize::MAX), !row.free));
    found
}

pub fn read(client: &Client) -> Result<Vec<ModelRow>, String> {
    let rows = client.get("/v1/models")?;
    // Without the marks the list is still useful.
    let mine = client.get("/v1/models/mine").unwrap_or(Value::Null);
    Ok(arrange(&rows, &mine))
}

pub fn model_picker(models: &[ModelRow], active: &str) -> Picker {
    let mut rows = vec![Row { value: AUTO.into(), label: "Automatic".into(), about: "your order, goes on with the next one at a limit".into(), on: active == AUTO, ..Default::default() }];
    rows.extend(models.iter().map(|model| Row {
        value: model.route.clone(),
        label: model.route.clone(),
        about: model.about.clone(),
        group: if model.star { "Favourites".into() } else if model.free { "Free".into() } else { model.provider.clone() },
        on: model.route == active,
        star: model.star,
    }));
    Picker::new(Kind::Models, "Model", rows)
}

/// The levels of the active model, or why there are none.
pub fn effort_picker(models: &[ModelRow], active: &str) -> Result<Picker, String> {
    if active == AUTO {
        return Err("Automatic uses the effort set for each model. Choose one model to change its effort.".into());
    }
    let Some(model) = models.iter().find(|row| row.route == active).filter(|row| !row.efforts.is_empty()) else {
        return Err(format!("{active} has no effort levels to choose from."));
    };
    let row = |value: &str, about: &str, on: bool| Row { value: value.into(), label: value.into(), about: about.into(), on, ..Default::default() };
    let mut rows = vec![row(AUTO, "what the model does by itself", model.effort.is_none())];
    rows.extend(model.efforts.iter().map(|level| row(level, explain(level), model.effort.as_deref() == Some(level))));
    Ok(Picker::new(Kind::Effort, format!("Effort of {active}"), rows))
}

fn explain(level: &str) -> &'static str {
    match level {
        "none" | "off" => "answers at once",
        "minimal" => "hardly thinks first",
        "low" => "quick, for small things",
        "medium" => "a balance",
        "high" => "slower, for hard problems",
        "xhigh" | "max" => "slowest, uses the most tokens",
        _ => "",
    }
}

pub fn set_effort(client: &Client, model: &str, level: &str) -> Result<(), String> {
    let level = if level == AUTO { Value::Null } else { json!(level) };
    client.put("/v1/models/effort", json!({ "model": model, "level": level })).map(|_| ())
}

/// What came out of asking every provider for its models.
pub fn sync(client: &Client) -> Result<Vec<String>, String> {
    let done = client.post("/v1/models/sync", json!({}))?;
    Ok(sync_lines(&done))
}

fn sync_lines(done: &Value) -> Vec<String> {
    let rows = done["results"].as_array().cloned().unwrap_or_default();
    let mut lines: Vec<String> = rows
        .iter()
        .map(|row| {
            let name = words(row, "provider");
            match row["error"].as_str() {
                Some(err) => format!("  fail  {name}: {}", plain(err)),
                None => match row["synced"].as_u64().or_else(|| row["count"].as_u64()) {
                    Some(count) => format!("  ok    {name}: {count} models"),
                    None => format!("  ok    {name}"),
                },
            }
        })
        .collect();
    if lines.is_empty() {
        lines.push("No provider is connected yet. infaix providers add <kind> connects one.".into());
    }
    lines
}

/// Extensions with a newer version on GitHub: name, and the version that is there.
pub fn newer_extensions(client: &Client) -> Result<(Vec<(String, String)>, Vec<String>), String> {
    let found = client.post("/v1/packs/check", json!({}))?;
    Ok(newer(&found))
}

fn newer(found: &Value) -> (Vec<(String, String)>, Vec<String>) {
    let packs = found["packs"].as_array().cloned().unwrap_or_default();
    let new: Vec<(String, String)> = packs
        .iter()
        .filter_map(|pack| {
            let (id, now, latest) = (words(pack, "id"), words(pack, "commit"), words(pack, "latest"));
            (!latest.is_empty() && latest != now && !id.is_empty()).then_some((id, latest))
        })
        .collect();
    let mut lines: Vec<String> = found["failed"].as_array().into_iter().flatten().filter_map(Value::as_str).map(|err| format!("  fail  {}", plain(err))).collect();
    if packs.is_empty() {
        lines.push("No extensions are installed. The built-in skills come with InfaixCode and update with it.".into());
    } else if new.is_empty() && lines.is_empty() {
        lines.push(format!("Your {} {} up to date.", packs.len(), if packs.len() == 1 { "extension is" } else { "extensions are" }));
    }
    (new, lines)
}

/// What the newest version of an extension holds and may do. Read before it is installed.
pub fn about_extension(client: &Client, id: &str) -> Result<(String, Vec<String>), String> {
    let info = client.get(&format!("/v1/packs/look?repo={}", encode(id)))?;
    let list = |key: &str| info[key].as_array().into_iter().flatten().filter_map(|row| row.as_str().or_else(|| row["name"].as_str())).map(plain).collect::<Vec<_>>();
    let (skills, commands) = (list("skills"), list("commands"));
    let few = |rows: &[String]| if rows.len() > 6 { format!("{} and {} more", rows[..6].join(", "), rows.len() - 6) } else { rows.join(", ") };
    let licence = words(&info, "license");
    let mut lines = vec![format!("{} from github.com/{}, licence: {}", words(&info, "title"), words(&info, "id"), if licence.is_empty() { "none given" } else { &licence })];
    for (name, rows) in [("Skills", &skills), ("Commands", &commands)] {
        if !rows.is_empty() {
            lines.push(format!("  {name}: {}", few(rows)));
        }
    }
    lines.extend(list("permissions").into_iter().map(|may| format!("  {may}")));
    let commit = words(&info, "commit");
    if commit.is_empty() {
        return Err(format!("{id} cannot be installed. {}", list("unused").join(" ")));
    }
    Ok((commit, lines))
}

pub fn install_extension(client: &Client, id: &str, commit: &str) -> Result<String, String> {
    client.post("/v1/packs/install", json!({ "id": id, "commit": commit }))?;
    Ok(format!("  ok    {id} is up to date."))
}

pub fn encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn models() -> Vec<ModelRow> {
        arrange(
            &json!([
                { "route": "a/paid", "providerName": "Aye", "free": false, "priceIn": 1.5, "priceOut": 6.0, "contextTokens": 200000, "efforts": ["low", "high"], "effort": "high" },
                { "route": "b/free", "providerName": "Bee", "free": true },
                { "route": "a/liked", "providerName": "Aye", "free": false, "classification": "plan" },
                { "route": "b/free", "providerName": "Bee again", "free": true },
            ]),
            &json!({ "favourites": ["a/liked", "gone/model"], "recent": [] }),
        )
    }

    #[test]
    fn favourites_then_free_then_the_rest() {
        let rows = models();
        assert_eq!(rows.iter().map(|row| row.route.as_str()).collect::<Vec<_>>(), ["a/liked", "b/free", "a/paid"]);
        assert_eq!(rows[2].about, "$1.50 in, $6.00 out per million, 200k context");
        let picker = model_picker(&rows, "b/free");
        assert_eq!(picker.chosen().unwrap().value, "b/free");
        assert_eq!(picker.rows.iter().map(|row| row.group.as_str()).collect::<Vec<_>>(), ["", "Favourites", "Free", "Aye"]);
        assert_eq!(arrange(&json!([{ "route": "x/y" }]), &Value::Null).len(), 1);
    }

    #[test]
    fn only_levels_the_model_has() {
        let rows = models();
        let picker = effort_picker(&rows, "a/paid").unwrap();
        assert_eq!(picker.rows.iter().map(|row| row.value.as_str()).collect::<Vec<_>>(), ["auto", "low", "high"]);
        assert_eq!(picker.chosen().unwrap().value, "high");
        assert!(effort_picker(&rows, "b/free").is_err() && effort_picker(&rows, AUTO).is_err() && effort_picker(&rows, "not/there").is_err());
    }

    #[test]
    fn says_what_a_refresh_and_a_check_found() {
        let lines = sync_lines(&json!({ "results": [{ "provider": "ollama", "synced": 3 }, { "provider": "nvidia", "error": "401\u{1b}[2J" }] }));
        assert_eq!(lines, ["  ok    ollama: 3 models", "  fail  nvidia: 401 [2J"]);
        assert_eq!(sync_lines(&json!({})).len(), 1);
        let (new, lines) = newer(&json!({ "packs": [{ "id": "a/b", "commit": "1", "latest": "2" }, { "id": "c/d", "commit": "1" }], "failed": [] }));
        assert_eq!((new, lines.len()), (vec![("a/b".to_string(), "2".to_string())], 0));
        assert!(newer(&json!({ "packs": [] })).1[0].starts_with("No extensions"));
    }
}
