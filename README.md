# Granola Meeting Digest

Automated daily meeting digest that fetches your meetings from [Granola](https://granola.ai) via MCP, summarizes them with AI, and emails you a beautiful morning briefing.

## Features

- **Granola MCP integration** — Fetches yesterday's meetings and transcripts via the official Granola MCP server
- **AI-powered summaries** — Uses Cloudflare Workers AI (Llama 3.1 8B) to extract recaps, key decisions, and action items
- **Daily email digest** — Sends a formatted HTML email via Brevo with your meeting summary
- **OAuth authentication** — Securely authenticates with Granola, persists tokens locally
- **Fully automated** — Runs daily via macOS launchd (no manual triggers needed)

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
# Edit .env with your API keys
```

You'll need:
- **Brevo API key** — [Get one here](https://app.brevo.com/settings/keys/api) (free tier)
- **Cloudflare API token** — [Create one here](https://dash.cloudflare.com/profile/api-tokens) with Workers AI access
- **Cloudflare Account ID** — Found in your Cloudflare dashboard

### 3. Authenticate with Granola

```bash
node digest.mjs --auth
```

This opens your browser to sign in with Granola. Tokens are saved to `~/.meeting-digest/tokens.json`.

### 4. Test it

```bash
node digest.mjs
```

### 5. Schedule daily execution (macOS)

Create a launchd plist at `~/Library/LaunchAgents/com.meeting-digest.daily.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.meeting-digest.daily</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/node</string>
        <string>/path/to/meeting-digest/digest.mjs</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/path/to/meeting-digest</string>
    <key>StartCalendarInterval</key>
    <dict>
        <key>Hour</key><integer>7</integer>
        <key>Minute</key><integer>0</integer>
    </dict>
    <key>StandardOutPath</key>
    <string>/tmp/meeting-digest.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/meeting-digest-error.log</string>
    <key>RunAtLoad</key>
    <false/>
</dict>
</plist>
```

Then load it:

```bash
launchctl load ~/Library/LaunchAgents/com.meeting-digest.daily.plist
```

## Architecture

```
Granola MCP Server ──► digest.mjs ──► Cloudflare Workers AI ──► Brevo ──► Email
     (meetings)        (orchestrator)     (summarization)      (SMTP)    (inbox)
```

## License

MIT
