# Google Voice connector for Claude

> **New (December 2026).** Reading texts and practice sends were tested; a real send hasn't been tested in this version yet. Group texts are newer still and have not been tried with a real browser in this version.

Lets Claude read, send and schedule your Google Voice texts, from the desktop app, the web or your phone. Scheduled texts go out even when your computer is off.

You run your own copy on your own accounts. No email access is needed.

## Before you start

- **This is not made or approved by Google.** It works the Voice website with an automated browser. Google may not allow that and could limit or suspend your account. Use it only for normal personal texting, never for bulk messages.
- **Your cloud browser service keeps your Google sign-in** in a saved browser profile, so it can open Voice without you. The connector refuses to open other Google pages, such as Gmail, Drive and your Google Account settings, but that limit is in this code. Anyone who gets into your cloud browser account could use the sign-in itself, so protect that account well (signing up with your Google account works).
- **Chrome's own pages and Chrome sign-in/sync are blocked in the Kernel browser** (settings, saved passwords, DevTools). These Chrome rules don't apply with Browserbase, but the connector still refuses to open any address that isn't https and on its Voice list.
- **Your connector address is a password.** Anyone who has it can read and send your texts.
- It depends on how the Voice website looks today. If Google changes the page, it may stop working until the code is updated.

## What you need

- A Google Voice number (US)
- A cloud browser account: [Kernel](https://www.kernel.sh) (recommended) or [Browserbase](https://www.browserbase.com). See below.
- A [Cloudflare](https://www.cloudflare.com) account (runs the connector)
- A Claude plan that allows custom connectors
- [Node.js](https://nodejs.org) 22 or newer

## Choosing a cloud browser

Every list, read, screenshot, reply and new text opens the cloud browser, usually for 5 to 30 seconds. So does each scheduled text when it goes out. Reading a conversation and then replying counts as two. Saving contacts and making, listing or canceling scheduled texts use none. You use **your own** account, so the limit is yours alone.

| | Kernel (recommended) | Browserbase |
|---|---|---|
| Free plan (December 2026) | $5 of credit a month, billed by the second | 1 browser hour a month |
| Roughly how much texting | About 10 hours of browser time: hundreds of actions | About **60 actions**: each one seemed to count as a full minute in our testing |
| Google sign-in | Worked in our testing | Worked in our testing |

Prices change, so check [Kernel's pricing](https://www.kernel.sh/pricing) and [Browserbase's pricing](https://www.browserbase.com/pricing). Kernel allows one free account per person. If you run out, texts (including scheduled ones) may not send until the next month, unless you move to a paid plan.

**Don't use Cloudflare's own browser for this:** Google refused the sign-in there ("This browser or app may not be secure").

## Setup

1. Download this folder and open a terminal in it.
2. Run `npm install`
3. Run `npx wrangler login` and approve it in your browser.
4. Get your cloud browser key:
   - **Kernel:** sign up at [dashboard.onkernel.com](https://dashboard.onkernel.com) and create an **API key**. Give it an expiry date (for example a year) rather than none, and note when it runs out.
   - **Browserbase:** copy your **API key** and **project ID** from its dashboard.
5. Run `npm run setup`. Choose K or B, paste the key (and project ID for Browserbase), and confirm your time zone.
6. Open the link it shows and sign in to the Google account that has your Voice number. You have 13 minutes, and this uses some browser time, so have your password and phone ready.
7. When it finishes, copy the address it shows. In Claude, go to **Settings > Connectors > Add custom connector** and paste it.

To test it, ask Claude: *"List my recent Google Voice conversations."*

## Tools

| Tool | What it does |
|---|---|
| `list_conversations` | Recent conversations |
| `read_conversation` | One conversation, by number or contact name |
| `show_conversation` | Screenshot of a conversation |
| `send_reply` | Reply in an existing conversation |
| `send_new_text` | Text any US number |
| `schedule_text` | Send a text later |
| `read_group_conversation`, `send_group_text`, `schedule_group_text` | Read, send or schedule in a group text (see below) |
| `save_contact`, `list_contacts`, `delete_contact` | Remember names and numbers |
| `list_scheduled`, `cancel_scheduled` | See or cancel scheduled texts |
| `sent_log` | Results of scheduled texts |

Give Claude someone's name and number once (*"Remember Sam is 555-555-0123"*) and you can use just the name after that. These contacts are kept by the connector; your Google contacts are not changed.

`send_reply`, `send_new_text` and `send_group_text` accept `dryRun`, which fills everything in without pressing Send.

### Group texts

Group texts work only in groups that **already exist** in Google Voice; the connector can't start a new group. It also can't list your groups (the cloud browser doesn't show them in a way it can pick from), so you tell Claude which group by its **group id**:

1. Open [voice.google.com](https://voice.google.com) in your own browser and click the group conversation.
2. Look at the address bar. It ends with something like `?itemId=g.Group%20Message.Xy12AbCdEfGhIjKlMnOpQr`.
3. Give Claude either that whole address, or just the id: `g.Group Message.Xy12AbCdEfGhIjKlMnOpQr` (`%20` is a space).

The id stays the same, so you can keep it somewhere handy. Scheduled group texts appear in `list_scheduled`, `cancel_scheduled` and `sent_log` like other scheduled texts.

**Not supported:** starting new group texts, short codes (such as 5-digit bank numbers), pictures, voicemail and calls. Opening a conversation may mark it as read.

## Fixing problems

- **"SIGNED_OUT"**: run `npm run signin` and sign in again.
- **Kernel or Browserbase "said no" (HTTP 401)**: your key expired or was deleted. Make a new one and run `npm run setup` again.
- **"Send was already pressed"**: the text may have gone out. Look at the conversation before trying again.
- **Your address leaked**: delete the `PATH_KEY` line from `.secrets.json`, run `npm run setup` again, and replace the connector in Claude with the new address.

## Privacy

Your keys are stored in `.secrets.json` on your computer and as encrypted secrets in your Cloudflare account. Never share that file; `.gitignore` keeps it out of Git. Saved contacts, scheduled texts and the last 30 results are stored in your Cloudflare account.

## Removing it

Remove the connector in Claude, run `npx wrangler delete`, delete the saved profile (Kernel) or context (Browserbase) and the API key, and sign that browser out at [myaccount.google.com/device-activity](https://myaccount.google.com/device-activity).
