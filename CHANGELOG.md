# What is new

Every release needs its own part here. The update button shows these lines, so write them for the people who use the app.

## 1.0.1

- See what an agent is doing: moving dots, the time, tokens as they are used, and the skills it works with
- Updates show the version you have, the newest one, how far the download is, and what went wrong
- See which subagents work and which commands they run. Keys and passwords in commands are hidden
- Favourite and recent models are the same in the app and on the command line
- Command line: lists to pick from for the model, effort, mode, skills and chats, with keys or the mouse. `/use <skill> <task>` makes the agent use a skill. `infaix update` updates InfaixCode, the models and the extensions, and asks first
- Stats: tokens and API prices per day, week, month and in all, by tool, provider and model, with a calendar of the last year
- Count Claude Code, Codex, OpenCode and Gemini CLI too, if you say so. Only counts are read, and they stay on your computer
- See which skills were used and in which chats, optional achievements, and an optional pet that shows what your agents do
- Menus and lists look like light glass, and small text is easier to read
- The Infaix skills update themselves from GitHub when the app starts. You can turn that off in Settings, Skills
- Attach pictures, PDFs, and Word, Excel, PowerPoint and LibreOffice files, or paste a screenshot. Models that can see get the picture, others are told its name
- Wait and go on: when a model is at its limit, the chat can wait and go on by itself, also after a restart. Turn it on for every chat in Settings, Models
- Command line: `/memory` shows and changes what the agent remembers, `/jobs` lists and stops background commands
- Fixed: Send stayed stuck after summarising a chat, and very long chats opened without their newest messages
- Fixed: the agent can no longer damage files saved in an older text encoding, or replace a file it read only in part
- Fixed: saved keys stayed as plain text on computers with many PowerShell modules
- Fixed: a message in the Cowork room was lost when it could not be sent
- Much faster search: in a project with 20,000 files the app stood still for 27 seconds, now it goes on working
- Fixed: after a break in the connection, chats could miss messages when more than a thousand things had happened
- Fixed: very long chats could not be opened, and a busy engine could be started a second time
- Fixed: settings, keys and extensions stay whole when a virus scanner holds a file at the wrong moment
- Fixed: an update can end an engine that hangs, once you agree
- Fixed: a mistake in the file with your spending limits now means no paid models, instead of no limit
- Fixed about fifty more bugs found in a review of the whole app

## 1.0.0

- First version with a Windows installer
- Updates are downloaded from GitHub and checked before they are installed
- Uninstall from Settings, Updates and about. Your chats, settings and keys stay
- Marketplace: find skills and commands on GitHub, see what they contain, install, update and remove them
- Search all of GitHub in the Marketplace: filter by kind, language, activity and licence, sort, and read about a repository first
- Attach text files to a message
- Voice input that understands you: choose a speech model, see your words live, with punctuation and your own word list
- Dictation in every program on Windows: hold a shortcut, speak, let go
- Colours for over 70 languages, a Run button for the open file, a preview for Markdown and web pages, and a page that says what is missing
- Open folder: the system's folder picker, recent folders, and clear words when a folder cannot be opened
- Enter makes a new line in the message box. Ctrl+Enter sends
- API keys are encrypted by Windows
- Models are sorted: favourites, then free ones, then the rest
- Changing the model in a long chat summarises the older part for the new one
- The skill router, Superpowers and Ponytail are on by default. Turn them off under Marketplace, Installed
