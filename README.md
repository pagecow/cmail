# Cmail

A Gmail client for **[ChatOSS](https://chatoss.ai)** — read, send, star, archive, and trash mail from your own Google account, right inside the OS.

<img src="icon.svg" width="64" alt="Cmail icon">

## Features

- **Your own Gmail account.** An OAuth desktop flow — no middleman server. The client secret and refresh token live in the OS keychain through ChatOSS `secrets`, never in a file.
- **Full inbox.** Threaded conversation list, unread styling, star / archive / trash / restore, mark as read, search, and paging through older mail.
- **“For you” — a selective reading feed.** AI sorts the newest mail into **For you**, not just another ranking of the same inbox. Noise and cold pitches leave the feed, old mail falls away, and a single natural-scrolling stream keeps your place. Cards expand in the page with reader-safe rich formatting; images stay off until you opt in.
- **Now — a finish line for email.** People who need a reply, AI-extracted next steps, and due follow-ups in one short list. A briefing tells you what matters, then says when you are clear.
- **Paper Trail.** Receipts, deliveries, tickets, verification codes, and account notices are useful without pretending to be interesting. Relevant cards offer **Copy code**, **Track package**, or **View receipt** instead of a generic Reply.
- **Sender routing that overrides AI.** Move any sender to Now, For you, Paper Trail, or Mute from its card. Undo is always available, and every choice can be changed in Tune Cmail.
- **Continue reading and Saved.** Long reads keep their place; starred mail stays in one predictable spot.
- **Reply later and Waiting for.** Set a conversation aside, or track a reply for three days. A background task can notify you when a follow-up is due.
- **Ask Cmail.** Ask questions like “What do I owe people this week?” and get an answer grounded in real messages, with clickable sources.
- **AI that helps you write.** Replies include three complete, editable drafts, plus **Shorter**, **Warmer**, **More direct**, and **Bullets** refinements. Long threads get a short “Cmail’s read” with the actual ask and next step.
- **Labels.** Create labels with Gmail's colour palette, and apply or remove them on a conversation.
- **Attachments.** Click an attachment card to save the file into your ChatOSS Drive (`Attachments/…`).
- **Check for updates.** In **Settings** (like Term Coder's): compares this build with the repo's latest release and opens the release page when a newer version is out. ChatOSS also shows its own **Check for updates** in the window titlebar when the app is installed from its repo.
- **Keyboard shortcuts.** Gmail-style: `c` compose, `r` reply, `f` forward, `l` labels, `/` search, `j`/`k` move, `e` archive, `#` trash, `u` back, `Esc` close. Inside For you, `j`/`k` move between cards, `o` opens, `r` replies, `s` saves, `e` archives, `x` dismisses, and `m` mutes.

## Install

1. Download **`app-v0.7.0.aip`** from the [latest release](../../releases/latest) (the `.zip` is the same archive).
2. Drop it onto the **Apps** app in ChatOSS — or use Create → Publish.
3. Open Cmail from your dock and follow the in-app setup to connect Gmail.

## Permissions

| Capability | Why it is needed |
| --- | --- |
| `hostHttp` | talk to `gmail.googleapis.com` / `oauth2.googleapis.com` (and `raw.githubusercontent.com` / `api.github.com` for the update check) |
| `secrets` | keep your OAuth client secret and refresh token in the OS keychain |
| `openExternal` | open Google's consent page in your browser during setup |
| `clipboardRead` / `clipboardWrite` | paste the redirect URL back in during setup, copy addresses out |
| `drive` | save attachments into your ChatOSS Drive |
| `sqlite` | remember feed routing, reading progress, and follow-ups privately on this Mac |
| `chatApi` | sort mail, summarize threads, answer questions, and draft replies with the ChatOSS model layer |
| `notifications` | show a banner when a Reply later or Waiting for item comes due |
| `background` | check those follow-ups once an hour while the Cmail window is closed |

## Development

Plain HTML/CSS/JavaScript with no build step and no dependencies:

```
app.json     manifest (capabilities, hosts, icon)
index.html   the app shell
main.js      Gmail/OAuth core + the Gmail-shaped UI (list, thread, compose)
assistant.js shared AI: suggested replies, thread insight, briefings, Ask Cmail
feed.js      Now, For you, Paper Trail, Reply later, Waiting for + the feed DB
style.css    layout, built on ChatOSS theme tokens
icon.svg     dock icon
```

Open the folder with ChatOSS **Create** for a live preview, or zip the files above (at the zip root) into `cmail.aip` and install it.

---

Built with [ChatOSS.ai](https://chatoss.ai).
