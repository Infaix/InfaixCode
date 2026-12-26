#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutputFormat {
    Text,
    Json,
    StreamJson,
}

#[derive(Debug, Clone)]
pub struct CliArgs {
    pub help: bool,
    pub version: bool,
    pub doctor: bool,
    pub headless: bool,
    pub prompt: Option<String>,
    pub output_format: OutputFormat,
    pub model: Option<String>,
    pub project: Option<String>,
    pub permission_mode: Option<String>,
    pub continue_last: bool,
    pub resume: Option<String>,
    pub resume_pick: bool,
    /// Skills this task has to use.
    pub skills: Vec<String>,
    /// Adds what is piped in to the task.
    pub stdin: bool,
    pub command: Option<String>,
    pub command_args: Vec<String>,
}

impl Default for CliArgs {
    fn default() -> Self {
        Self {
            help: false,
            version: false,
            doctor: false,
            headless: false,
            prompt: None,
            output_format: OutputFormat::Text,
            model: None,
            project: None,
            permission_mode: None,
            continue_last: false,
            resume: None,
            resume_pick: false,
            skills: Vec::new(),
            stdin: false,
            command: None,
            command_args: Vec::new(),
        }
    }
}

pub fn parse_args(argv: &[String]) -> Result<CliArgs, String> {
    let mut args = CliArgs::default();
    let mut i = 0;
    while i < argv.len() {
        let token = argv[i].as_str();
        match token {
            "help" | "--help" | "-h" => args.help = true,
            "version" | "--version" | "-V" => args.version = true,
            "doctor" => args.doctor = true,
            "sessions" | "models" | "model" | "effort" | "skills" | "providers" | "usage" | "approvals" | "engine" | "commands" | "hooks" | "agents" | "keys" | "acp" | "update" | "mcp" | "trace" | "flows" => {
                args.command = Some(token.to_string());
                args.command_args = argv[i + 1..].to_vec();
                break;
            }
            "attach" => {
                i += 1;
                args.resume = Some(argv.get(i).cloned().ok_or("attach needs a session id")?);
            }
            "-p" | "--print" => {
                args.headless = true;
                if i + 1 < argv.len() && !argv[i + 1].starts_with('-') {
                    i += 1;
                    args.prompt = Some(argv[i].clone());
                }
            }
            "run" => {
                args.headless = true;
                if i + 1 < argv.len() && !argv[i + 1].starts_with('-') {
                    i += 1;
                    args.prompt = Some(argv[i].clone());
                }
            }
            "--json" => args.output_format = OutputFormat::Json,
            "--stdin" => args.stdin = true,
            "--skill" => {
                i += 1;
                let name = argv.get(i).filter(|name| !name.starts_with('-')).cloned().ok_or("--skill needs a name. See infaix skills")?;
                if args.skills.len() == 4 {
                    return Err("four skills at most".into());
                }
                args.skills.push(name);
            }
            "--output-format" => {
                i += 1;
                args.output_format = match argv.get(i).map(String::as_str) {
                    Some("text") => OutputFormat::Text,
                    Some("json") => OutputFormat::Json,
                    Some("stream-json") => OutputFormat::StreamJson,
                    other => return Err(format!("unknown output format: {}", other.unwrap_or(""))),
                };
            }
            "--model" => {
                i += 1;
                args.model = Some(argv.get(i).cloned().ok_or("--model needs a route")?);
            }
            "--project" => {
                i += 1;
                args.project = Some(argv.get(i).cloned().ok_or("--project needs a directory")?);
            }
            "--permission-mode" => {
                i += 1;
                args.permission_mode = Some(argv.get(i).cloned().ok_or("--permission-mode needs a mode")?);
            }
            "-c" | "--continue" => args.continue_last = true,
            "-r" | "--resume" => {
                if i + 1 < argv.len() && !argv[i + 1].starts_with('-') {
                    i += 1;
                    args.resume = Some(argv[i].clone());
                } else {
                    args.resume_pick = true;
                }
            }
            other if !other.starts_with('-') && args.prompt.is_none() && !args.headless => {
                args.prompt = Some(other.to_string());
            }
            other => return Err(format!("unknown argument: {other}")),
        }
        i += 1;
    }
    Ok(args)
}

pub fn help_text() -> &'static str {
    "InfaixCode CLI

Usage:
  infaix                       Start the terminal UI
  infaix \"<prompt>\"            Start the terminal UI and send a first prompt
  infaix -c                    Continue the last session for this project
  infaix -r [id]               Resume a session, or pick one
  infaix -p \"<task>\"           Headless run
  infaix run \"<task>\"          Headless run
  infaix attach <id>           Attach to an existing session
  infaix doctor                Diagnostics
  infaix acp                   Agent Client Protocol on stdio (editor bridge)

Updates (your chats, settings, keys, model choices and skills stay):
  infaix update                Look for a new version, ask, then install it
  infaix update check          Only look
  infaix update --yes          Install without asking
  infaix update models         Ask your providers for their newest models
  infaix update skills [owner/repo]  Look for newer extensions, or update one

Models and skills (the desktop app shares them):
  infaix models                List models: * in use, + favourite
  infaix model [route]         Show or change the model
  infaix effort [level|auto]   Show or change how long it thinks
  infaix skills [search]       List skills

More:
  infaix trace <session id>    What ran, how long it took, what it cost
  infaix flows                 List team flows
  infaix flows run <name> [task]
  infaix mcp                   List tool servers (Playwright is built in)
  infaix mcp on|off <name>     Turn a tool server on or off
  infaix mcp add <name> <command> [args]
  infaix mcp rm <name>
  infaix sessions|models|providers|usage|approvals|commands|hooks|agents|keys

Headless options:
  --output-format text|json|stream-json
  --json
  --model ROUTE
  --project DIR
  --permission-mode MODE
  --skill NAME                 The task has to use this skill (up to four)
  --stdin                      Add what is piped in, as in: git diff | infaix -p \"Review this\" --stdin
"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_headless_json_prompt() {
        let args = parse_args(&[
            "-p".into(),
            "hello".into(),
            "--output-format".into(),
            "json".into(),
            "--model".into(),
            "echo/echo".into(),
        ])
        .unwrap();
        assert!(args.headless);
        assert_eq!(args.prompt.as_deref(), Some("hello"));
        assert_eq!(args.output_format, OutputFormat::Json);
        assert_eq!(args.model.as_deref(), Some("echo/echo"));
    }

    #[test]
    fn parses_required_skills() {
        let words = |text: &str| text.split(' ').map(str::to_string).collect::<Vec<_>>();
        let args = parse_args(&words("-p go --skill ponytail --skill testing --stdin")).unwrap();
        assert_eq!((args.skills, args.stdin), (words("ponytail testing"), true));
        assert!(parse_args(&words("-p go --skill")).is_err());
        assert!(parse_args(&words("-p go --skill a --skill b --skill c --skill d --skill e")).is_err());
        assert_eq!(parse_args(&words("effort high")).unwrap().command_args, ["high"]);
    }

    #[test]
    fn parses_headless_without_inline_prompt() {
        let args = parse_args(&["-p".into()]).unwrap();
        assert!(args.headless);
        assert!(args.prompt.is_none());
    }

    #[test]
    fn parses_attach_session() {
        let args = parse_args(&["attach".into(), "01SESSION".into()]).unwrap();
        assert_eq!(args.resume.as_deref(), Some("01SESSION"));
    }

    #[test]
    fn parses_resume_picker() {
        let args = parse_args(&["-r".into()]).unwrap();
        assert!(args.resume_pick);
        assert!(args.resume.is_none());
    }
}
