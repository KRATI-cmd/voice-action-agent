# Voice Action Agent

Talk to an assistant that drafts Gmail, keeps reminders in Google Tasks, and prepares job applications.
It acts only after you confirm anything with side effects, and the full reply is always on screen as well as spoken.

## Run it

```bash
cd server && cp .env.example .env     # add GEMINI_API_KEY; Google OAuth files are optional until you use Gmail/Tasks
npm install && npm run dev            # API on http://localhost:3001
cd ../web && npm install && npm run dev
```

Voice input needs Chrome or Edge on `https://` or `localhost`. Typing always works.

| Command (in `server/`) | What it does |
| --- | --- |
| `npm test` | Unit and flow tests (Gemini and Google are mocked) |
| `npm run e2e:session` | Drives the real HTTP routes; sends nothing |
| `npm run smoke:live` | **Live demo**: real Gemini, fake Google. Covers Gmail draft/revise/send guard, reminders, task cancel, job-application prep, noise input. Sends, drafts and deletes nothing real |
| `npm run smoke:gmail` / `smoke:tasks` / `smoke:naukri` | Individual checks against the real services |

## Architecture

```
browser (web/)                         server (server/src)
 mic ─ SpeechRecognition ─┐             index.ts            HTTP routes, access key, error mapping
 echoGuard (drop own voice)│             agent/sessionManager  one turn; deterministic yes/no/send/cancel
 text box ────────────────┼─ /turn ──▶   agent/router          builds prompt, asks Gemini, runs tool calls
 App state = last server  │             agent/modelClient     Gemini call: timeout, backoff, fallback model
 response (never invented)◀─ SessionState  agent/specialists/*  email | tasks | jobs: tools + rules + wording
 speechSynthesis (toSpeech)│             agent/actionSchemas   strict Zod schemas for secondary actions
                                        agent/sessionStore    sessions + persistence (JSON file)
```

- **One source of truth.** Every endpoint returns the whole `SessionState` (phase, draft, pending action, job prep). The client replaces its state wholesale and re-fetches after any failure, so a reload always matches what you saw.
- **Phases** are derived, not stored: `idle`, `drafting`, `awaiting_send_approval`, `sending`, `sent`, `awaiting_action_confirmation`.
- **Specialists.** Each area implements one interface (`specialists/types.ts`); adding one does not touch the router.

## Job search sources
- **Adzuna** (default on a hosted copy when `ADZUNA_APP_ID` / `ADZUNA_APP_KEY` are set): an API, so it works from any device with no PC. Each result opens the job's own page, where you apply yourself.
- **Naukri** (default on your PC): drives a real Chrome window with your own sign-in; needs a PC.
Set `JOB_SOURCE` to force one.

## Safety rules (each has tests)

- The model has no send tool. "Send it" is handled by `sessionManager` and only opens the approval step.
- A send needs a second, separate confirmation for the exact draft revision. Any edit withdraws the approval.
- Deleting a task only prepares a pending action; it runs on an explicit yes, within 5 minutes, once.
- "No wait, delete milk instead" is a correction (goes to the model), not a cancel. Only a bare "no/cancel" cancels.
- Tool arguments are validated with strict Zod schemas; unknown keys, impossible dates and blank titles are refused with a spoken explanation and no state change.
- Job-application prep produces a checklist only. Nothing is ever submitted.

## Failure handling

- Gemini 429/500/503, timeouts and dropped connections (`ECONNRESET`, `fetch failed`, ...) are retried with 1s/2s/4s backoff plus jitter, then fall back to `FALLBACK_MODEL_NAME` if set.
- An outage during a turn leaves the draft, approval and pending action untouched; the user hears a short, safe message (`userErrors.ts`).
- A failed send returns the draft to `draft` and needs a fresh approval to retry.
- A tool that throws is reported for that tool only; the rest of the turn still completes.
- Silence, filler ("um") and stray punctuation never reach the model: the agent asks you to repeat.
- The browser reports a dropped connection plainly and re-syncs from the server.

## Voice loop

`useSpeech` keeps listening across pauses, never speaks while the mic is open, cancels speech when you tap the mic (or press Esc), waits ~350 ms for the speaker's tail before opening the mic, and discards a transcript that mostly repeats what the agent just said. Voice results land in the text box for a check before sending, unless auto-send is on; while an approval card is open they are never auto-sent.
