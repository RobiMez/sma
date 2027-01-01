# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

Package manager is pnpm.

- `pnpm dev` — dev server at http://localhost:5340 (Vite plugin attaches a `/ws` WebSocket server, see below)
- `pnpm build` / `pnpm preview` — production build / preview at port 4173
- `pnpm start` — `node server.js`; run this (not `preview`) to exercise the WebSocket path against a production build, since `vite preview` doesn't attach one
- `pnpm check` — svelte-kit sync + svelte-check (type checking)
- `pnpm lint` — prettier --check + eslint
- `pnpm format` — prettier write (with svelte + tailwindcss plugins)
- `pnpm test:unit` — Vitest (matches `src/**/*.{test,spec}.{js,ts}`)
- `pnpm test:unit src/index.test.ts` — run a single unit test file; add `-t 'name'` to filter by test name
- `pnpm test:integration` — Playwright (tests in `tests/`; auto-builds and previews on port 4173)
- `pnpm test` — integration then unit

Requires a `.env` file (see `.env.example`): `SECRET_MONGO_URI` (MongoDB connection string) and `PUBLIC_PGP_PASSPHRASE` (passphrase applied to all generated PGP keys).

**Local dev database:** `.env.development.local` (gitignored) overrides `SECRET_MONGO_URI` to `mongodb://127.0.0.1:27017/sma-dev` in dev mode only, so `pnpm dev` writes to a local MongoDB instead of the production Atlas cluster. That Mongo runs as the Docker container `sma-dev-mongo` (image `mongo:8`, bound to 127.0.0.1, data in the `sma-dev-mongo-data` volume) — `docker start sma-dev-mongo` if it's stopped. Builds and `pnpm test:integration` run in production mode and do NOT pick this file up. One localStorage gotcha when switching databases: identities persist in the browser but their `Listener` docs don't exist in a fresh DB, so pages fail with "Public key not found" until you create/load a new identity on `/i`. And one schema gotcha: the `mongoose.models.X || mongoose.model(...)` HMR pattern means a schema edit does NOT take effect on Vite hot reload — the already-compiled model keeps the old field list and strict mode silently drops writes to new fields. Restart `pnpm dev` after any change to `src/models/*`. Split-deploy only: `CORS_ORIGINS` (comma-separated allowlist for cross-origin `/api` calls) and `PUBLIC_API_BASE` (backend origin the frontend should call; empty means same-origin).

Use conventional commits (`feat(scope): ...`, `fix(scope): ...`, etc.).

## What this app is

S.M.A ("Send Messages Anonymously") — anonymous messaging with end-to-end PGP encryption. SvelteKit 2 + Svelte 5 (runes), TypeScript, Tailwind CSS 4, MongoDB via Mongoose, openpgp.js. The server only ever stores public keys and encrypted ciphertext; private keys never leave the browser.

## Architecture

### Identity model (client-side only)

An "identity" is a curve25519 PGP keypair generated in the browser (`src/lib/utils/pgp.ts`) and stored in localStorage (`src/lib/utils/localStorage.ts`):

- `keyPairs` — map of all identities keyed by `uniqueString`
- `loadedPair` — the currently active identity
- `uniqueString` (aka `rid`, room id) — 12-char base64url SHA-256 hash of `privateKey + publicKey` (`src/lib/utils/hashing.ts`)

On identity creation, only `{ pbKey, rid }` is POSTed to `/api/pgp`, which creates a `Listener` document. `getAllFromLS()` auto-generates a genesis identity if none exists, so first page load silently registers a listener.

### Message flow

- `/b/[room]` — public send page (the shareable link). Fetches the recipient's public key by `rid`, encrypts the message to **both that key and the sender's own** (see "Editing sent messages" below), and **signs with the sender's private key**, then PATCHes `/api/pgp` with `{ message, imageData, audioData, r: senderRid, p: recipientRid }`. Below the composer it also lists what this identity has already sent to this room, with an inline editor and any replies the room owner wrote back.
- `/li/[room]` — the owner's inbox. Only "unlocks" if the loaded keypair hashes to the room's `rid`. Opens a WebSocket (`/ws?rid=<rid>`) and, while it's connected, relies on the server's push ping instead of polling; on connect failure or drop it falls back to polling `GET /api/pgp?r=<rid>` on a timer with backoff and keeps retrying the socket. Each fetched message is decrypted and its **signature verified against the claimed author's public key** (fetched by the `author` rid and cached). Unsigned or mismatched-signature messages are skipped as spoofs — preserve this check when touching decryption. The per-id decrypt cache is keyed on `(id, editedAt, repliedAt)` via `revisionOf()`, not id alone, because messages are no longer immutable — see below.
- `/i` — manage/switch identities.
- `/` — home; links to `/i` and to `/li/<loadedPair.uniqueString>`.

Profanity checking happens in the sender's browser against a local word list (`obscenity`, in `src/lib/utils/profanity.ts`) before sending, but only when the recipient's listener has `profanityEnabled: false` (the flag means "profanity allowed" is toggled per listener via `/api/profanity`; registration has written `profanityEnabled: true` since 2024, so a new room starts with the filter **off**, and the schema's `false` default only shows on a document missing the field). This is honor-system, not enforced server-side: the server never sees plaintext, so a modified client can trivially skip it. It covers **typed text only** — voice notes and images are never inspected (see the voice section below for why transcription-based moderation was removed).

**Nothing a sender types may leave the browser to be checked.** Until 2026-12-02 this POSTed the text to `https://vector.profanity.dev` and read back a score, which meant every message to a room whose owner had switched the filter on went to a third party in plaintext before it was encrypted. An outside reviewer called it out as making the E2E claim false, and they were right. The word list catches less (no semantic scoring, English only, spaced-out letters get through), which is an acceptable price for a courtesy filter. `profanity.test.ts` asserts the check never calls `fetch`; don't swap in a hosted moderation API without weighing that trade again.

### Editing sent messages (and why the sender can read them back)

A sender sees their own history under the composer on `/b/[room]` (`SentMessages.svelte`) and can rewrite the text of anything they sent there.

The precondition is **encrypt-to-self**: `/b/[room]` passes `encryptionKeys: [recipientKey, senderKey]` (skipping the second when they're the same key, i.e. sending to your own room). PGP just adds a second session-key packet — the recipient's copy is bit-for-bit as usable as before — but without it the sender holds ciphertext only the recipient can open, and "show me what I sent" is impossible without storing plaintext somewhere, which this app never does. **Messages sent before this existed can't be shown**: the list renders them as a locked row rather than pretending, and they can't be edited (an edit would overwrite text nobody on the sender's side can read).

Both endpoints live in `/api/sent` and both are **signature-authorized**, which is the same `verifySignedAction` machinery as the owner-only settings — the generalization being that a signature proves control of *an* rid, not specifically a room owner's:

- `POST` (`sent:list`) — a read behind POST, because the signature travels in the body (`signedFetch`). It can't be a public GET: the rid is in the share link, so a GET would let anyone enumerate who writes to a room and how often. The ciphertext would stay opaque, but the metadata wouldn't.
- `PATCH` (`message:edit`) — swaps `Message.message` for new ciphertext the client built exactly like a first send (encrypted to both, signed by the author) and stamps `editedAt`. The server checks `message.author === <verified rid>` and that the message really belongs to the room the client named; the id is validated as a literal ObjectId before it reaches Mongoose. Shape and authorization rules are `src/lib/server/messageEdit.ts`, unit-tested without a DB.

Three consequences worth knowing before touching this:

- **`timestamp` never moves on an edit.** It's the inbox's poll cursor and sort key; bumping it would reorder the inbox and re-fire the new-message sound. `GET /api/pgp`'s incremental `match` therefore ORs `editedAt >= since` alongside `timestamp >= since` — without that arm, an edit to anything older than the client's cursor would never reach an already-open inbox. Replies later added a third arm, `repliedAt`, for exactly the same reason.
- **The inbox's decrypt cache had to stop assuming immutability.** It re-decrypts whenever a message's revision (`editedAt` + `repliedAt`, see `revisionOf()`) changes — the skipped/spoof set records the same string, so a rewritten message gets one retry — and the edit fires the same `notifyRoom` ping a new message does.
- **The recipient is told.** `Message.svelte` renders an "edited" marker; silently swapping text under someone would be a nastier primitive than the feature is worth.

Editing replaces text only — an attached image or voice note stays as sent. The new text goes through the same client-side profanity check a send does (shared with the send path in `src/lib/utils/profanity.ts`), except a hit shows an inline error instead of clearing the box, since throwing away an edit in progress is worse than throwing away an unsent draft.

### Replying (owner → sender, scoped to one message)

The room owner can answer one specific message from their inbox, and only the identity that sent it can read the answer. `POST /api/reply` (action `message:reply`), UI in `Message.svelte` (hover toolbar → thread below the bubble) and `SentMessages.svelte` (thread under each sent row).

Replies are **embedded on the `Message` document** (`replies: [{ message, timestamp }]`), not a collection of their own. A reply is only meaningful attached to one message — that scoping *is* the feature — and both readers already fetch the parent, so embedding costs no extra round trip.

This is the mirror image of editing, and the symmetry is the thing to hold onto:

|            | edit                  | reply                        |
| ---------- | --------------------- | ---------------------------- |
| authorized by | the **sender's** signature | the **room owner's** signature |
| server check  | `message.author === <verified rid>` | `room === <verified rid>` |
| effect        | rewrites `message`, stamps `editedAt` | appends to `replies`, stamps `repliedAt` |

Both ride the same `verifySignedAction`, which only ever proves "the caller controls this rid" — deciding *which* rid that must be is each endpoint's job. Rules live in `src/lib/server/messageReply.ts`, unit-tested without a DB. Note the ordering there: the owner check runs **before** the message is looked up, so a non-owner gets the same 403 whether or not the id they guessed exists — otherwise the endpoint is an oracle for "is this ObjectId a real message in your room".

Points that will bite if you change this:

- **Replies are encrypted to the sender *and* the owner, and signed by the owner.** Encrypt-to-self again, for the same reason as sends: without it the owner couldn't read back their own side of the thread. The signature is load-bearing in the other direction — `SentMessages.svelte` verifies each reply against the **room owner's** public key, which is what stops anyone who can write to the database (including the server) from planting a "reply from the room owner". Verifying our own signature on the inbox side isn't circular for the same reason.
- **The sender's page updates live.** Every identity is a registered `Listener`, so the sender's own rid already has a WebSocket room; `/api/reply` calls `notifyRoom(message.author)` as well as `notifyRoom(room)`. `SentMessages.svelte` subscribes to `/ws?rid=<own rid>` with a 20s poll fallback. That same ping also fires when someone messages the sender's *own* room, so refreshes are coalesced (`MIN_GAP_MS`) — `/api/sent` costs a server-side PGP verify and shares the 30/min signed-mutation budget.
- **A locked message can still be replied to.** Messages predating encrypt-to-self are unreadable by their sender, but a reply is encrypted fresh at reply time, so it lands readable underneath a row that shows "can't be shown".
- **`MAX_REPLIES_PER_MESSAGE` (50) is a document-size bound, not an abuse limit** — replies are owner-only. It matters because every inbox poll and every `/api/sent` listing carries the whole thread inline.
- Reply text is **not** profanity-checked: that filter exists to protect the room owner from what senders send them, and the owner is the one writing here.
- Replies are visible in the ciphertext returned by the public `GET /api/pgp?r=<rid>`, so "the owner replied to this message at T" leaks to anyone holding the share link — the same way message timestamps already do. The text itself stays opaque.

There is no edit or delete for a reply, and the sender cannot reply back — this is deliberately one message deep, not a chat.

### Voice messages (disguise-then-encrypt)

Voice notes are **opt-in per room** (`Listener.voiceEnabled`, default `false`, so every pre-existing room reads as off). The toggle lives in the inbox Settings modal (`VoiceToggle.svelte`, mirroring `ProfanityToggle`) and is written through the signed-mutation path (`PATCH /api/voice`, action `voice:set`) like every other owner-only setting. `/b/[room]` reads the public `GET /api/voice?rid=` on mount and only renders `VoiceRecorder` when it comes back `true` — failing closed if the read fails. Unlike the profanity flag, this one is **actually enforced server-side**: `PATCH /api/pgp` rejects a send carrying `audioData` to a room with `voiceEnabled: false` with a 403, checked before the `Audio` doc is written. The server can enforce this precisely because it doesn't need to see plaintext to know an audio blob is attached — the opposite of why profanity can't be enforced.

`src/lib/utils/voiceChanger.ts` turns a `MediaRecorder` clip into a disguised mono 16kHz WAV entirely in the browser, before it's ever encrypted or sent — the same "never leaves the browser raw" rule the PGP identity follows. It's dependency-free on purpose: every preset starts from a pitch shift via `AudioBufferSourceNode.playbackRate` (the classic chipmunk/deep-voice trick — pitch and cadence shift together), and layers additional standard Web Audio stages on top per the `STAGES` table — ring modulation (Robot, Alien, Monster), a telephone-band filter (Radio), waveshaper distortion (Radio, Monster). Adding a preset is a `STAGES` entry, not new plumbing. `VoiceRecorder.svelte` (next to `/b/[room]`) owns recording + the preset picker (`VOICE_PRESETS`) and hands the parent page a plain `Blob`.

**Do not describe this as anonymising the speaker — it isn't, and saying so would mislead senders into disclosing more than they mean to.** The pitch shift is a plain resample, which is a linear, invertible operation: measured directly, taking a `deep` clip and resampling by 1/0.78 recovers the original pitch and duration to within 0.3% (140Hz → 108.8Hz → 140.4Hz). The six ratios are hardcoded in client code that ships to everyone, so an attacker doesn't even have to guess. Nor does it need inverting to fail: resampling scales F0, formants and cadence by one constant, leaving the vocal-tract ratio and prosody contour intact, and leaves accent, word choice, disfluencies and breathing completely untouched. The threat model makes it worse rather than better — the listener is the room owner, who shared their link with people who know them, and a familiar listener is exactly who a pitch shift fails against. Treat the presets as "makes you sound different", which is what they deliver. The genuinely irreversible parts are the 16kHz downsample and Radio's band-limiting, and those cost quality without removing identity.

Text is no longer mandatory on `/b/[room]` — a voice note or image is a complete message by itself (`hasContent` gates the Send button; the server's matching check lives in `PATCH /api/pgp`, after image/audio are parsed, not the old bare `!message` check that blocked voice-only sends).

Voice notes get the **full text-message treatment** (and since 2026-12-02 so do images, see below): `/b/[room]` PGP-encrypts and signs the WAV bytes (`openpgp.createMessage({ binary: ... })`) the same way it does the text, chunks the armored output with `breakString` into `audioData.dataURI`, and the inbox only ever plays a clip after decrypting and verifying its signature against the claimed author — an unsigned or mismatched-signature clip is treated as a spoof and refused, exactly like text.

Storage/transport mirrors the image pattern for scale reasons even though the content isn't images: an `Audio` model (`src/models/audio.schema.ts`, referenced by `Message.audio`) holds the chunked ciphertext; `GET /api/pgp` excludes it from the inbox-list populate (`select: '-dataURI'`, same as `Image`) so polling doesn't balloon, and `/api/audio?id=...` lazily serves the full ciphertext, fetched and decrypted only when the recipient taps play (`VoiceMessage.svelte`; images are fetched the same way, by id, in `MessageImage.svelte`). The decrypt/verify logic itself lives in `/li/[room]/+page.svelte` as a `decryptAttachment` callback (shared with images) threaded through `Message.svelte`, reusing the same cached private key and author-key cache the text path already built — don't duplicate that logic in the leaf component.

**No transcription.** An earlier iteration transcribed voice notes on-device (`@huggingface/transformers`, a small Whisper checkpoint) for two things: a recipient-side "Transcribe" button, and a sender-side moderation pass that fed the transcript to the same `checkProfanity()` call typed text uses. Both were removed deliberately. The dependency pulled ~450MB into `node_modules` (`onnxruntime-web`, plus an `onnxruntime-node` and `sharp` that never execute in the browser but kept surfacing their own CVEs) and cost the first user a ~39MB model download, in exchange for a feature the room owner can already decline wholesale — voice is opt-in per room, and the profanity filter is opt-out per room. Don't reintroduce it without weighing that trade again.

The consequence to be aware of: **voice notes are not moderated at all.** A room with the profanity filter on gets filtered text and unfiltered voice. That asymmetry is intentional — the check was honor-system, client-side and fail-open even when it existed, so it was never a real gate — but it does mean the only lever against unwanted voice is the per-room voice toggle. Images are likewise uninspected. Being voice-only also makes a message unreadable to a recipient who can't hear it; there's no transcript fallback.

### Per-room abuse limits (owner-set, mostly server-enforced)

Four knobs on `Listener`, all written through one signed endpoint (`PATCH /api/limits`, action `limits:set`, partial updates — each settings control sends only its own field) and read publicly (`GET /api/limits?rid=`) by the send page. Rules and the send gate live in `src/lib/server/roomLimits.ts`, unit-tested without a DB; UI is `LimitsSettings.svelte` in the Settings modal, except the images toggle, which renders as `ImagesToggle.svelte` beside `VoiceToggle` in a two-column row (it still writes through the same `limits:set` action and the shared `IRoomLimits` state from `$lib/types`). Defaults are chosen so every pre-existing room behaves exactly as before:

- `paused` (default `false`) — hard server 403 on every send. Blocks **sends only**: edits of already-sent messages and owner replies still work, deliberately — pause stops the inbound flood, it doesn't freeze existing threads.
- `imagesEnabled` (default `true`) — hard server 403 on a send carrying `imageData`. Default **on**, the opposite of `voiceEnabled`, because images predate their toggle; the gate therefore only acts on an explicit `false` (`imagesEnabled === false`), while voice stays opt-in (`voiceEnabled !== true` refuses audio — that check moved from inline in `/api/pgp` into the shared gate).
- `maxMessageLength` (0 = off, else 1–1000) — enforced **exactly client-side** (composer + edit textarea `maxlength` and counters) and **approximately server-side**: the server never sees plaintext, so it can't count characters, but it can bound the armored ciphertext at a size no compliant message could reach (`ciphertextCapFor` = 2600 + 6·N, covering worst-case UTF-8 + base64 + armor overhead, pinned empirically against real openpgp output in `roomLimits.test.ts`). The cap catches 16KB-when-you-asked-for-280 abuse, not the 281st character. Applies to edits via `/api/sent` too, else the limit is a dead letter (send 10 chars, edit in the essay).
- `rateLimitCount` + `rateLimitPeriod` (count 0 = off, else 1–10000 per `minute`|`hour`|`day`; the UI is a free number input plus a period toggle) — hard server 429, via an in-memory fixed window keyed by the **recipient** rid (`checkRoomRate`). Keying on the room, not the sender, is the point: sender identities are free to mint (Sybil), so per-sender limits are worthless, but the room being flooded is scarce and server-visible. The period is part of the window key, so switching periods starts a fresh window; an unrecognized stored period falls back to hourly rather than failing open. Period validation uses `Object.hasOwn`, not `in` — `'toString' in RATE_PERIODS` is true via the prototype chain. Checked **last**, after every other gate — consulting the window counts the send, and a send rejected for other reasons shouldn't eat the room's budget. Same single-process caveat as the per-IP limiter; a restart forgets the window, acceptable for an abuse cap.

The whole gate runs before anything is written, which also fixed an older quirk: a send to a nonexistent room used to create an orphan `Message` doc before discovering the listener was missing; now it 404s first.

The send page (`/b/[room]`) reads `GET /api/limits` on mount and fails **open** (permissive defaults) — the mirror image of the voice flag's fail-closed — because every limit is re-enforced server-side, so a failed read degrades to a rejected send with a clear error rather than a wrongly locked composer. Paused rooms render a banner and a disabled composer; image-off rooms hide the attach tile and ignore image pastes. `/api/limits` non-GET is in the signed-mutation rate bucket in `hooks.server.ts`.

### Deleting an identity

`/i` → a room → **Delete identity**, which is `DELETE /api/pgp` (action `identity:delete`), signature-authorized like every other owner mutation. That is the whole authorization story: holding the private key IS owning the room, so the only party who can ask is the one whose room it is. There is no recovery path, because there is no password to reset.

It deletes the room's messages (and their `Image`/`Audio` documents, read **before** the messages that point at them, or the ids are gone and the blobs are orphaned forever) and unsets every field the owner ever set. `removeFromLS` then drops the key from the browser — after the server call, never before, since a keypair dropped first could no longer authorize the deletion.

**Two things deliberately survive, and they are the whole subtlety.**

- **Messages this identity sent to other people's rooms stay where they are.** They belong to the inboxes that received them, and a delete button that reached into other people's rooms would be a retraction button wearing a different hat.
- **`rid` and `pbKey` stay on the row**, which is why this is a tombstone (`deletedAt`) rather than a `deleteOne`. Those inboxes verify each message against the author's public key, fetched by rid; dropping the row would not leave those messages intact, it would make every one of them fail verification and be silently skipped as a spoof. `identityDelete.ts` explains it at the point of the decision.

Everything else is `$unset` **built from the schema's own paths**, so a field added to `Listener` later is deleted by existing rather than surviving until somebody remembers to list it. That is safe because every read in the app already tolerates an absent field (`voiceEnabled !== true`, `imagesEnabled !== false`, `title !== rid`) — the same defensiveness that let each of those ship without migrating a single room. A test asserts every schema path is either kept or unset.

How a tombstone reads afterwards:

- `verifySignedAction` refuses it with a **410**, which closes every signed endpoint at once. Without that, a deleted identity's signatures would still verify perfectly well (its key is still there) and it could go on renaming its room and publishing payout details forever.
- `GET /api/pgp` answers with **`{ rid, pbKey, deleted: true, messages: [] }`, not a 404**. This endpoint has two callers with opposite needs: the send page asks "can I write here", an inbox asks "whose key verifies this message I already hold". A 404 would answer the first and break the second. The send page fails closed on `deleted` (banner plus disabled composer, same conditions a paused room uses); `PATCH` refuses the send regardless.
- Every other public per-room read (`/api/title`, `/api/limits`, `/api/voice`, `/api/profanity`) filters `deletedAt: null` in the query, so each endpoint's existing 404 path runs and every client's existing not-found handling applies. This was found by driving it: the title read otherwise returned a room with no title and the send page crashed on `.length` of undefined — the exact failure its own comment already documented for a 404.
- `GET /api/rooms` omits tombstones, so a browser still holding the key (restored from a backup) draws a plain row rather than claiming the room is there.

### Authenticating owner-only mutations

The `rid` is public (it is the share link), so it can never authorize anything by itself. Owner-only mutations — setting the room title, toggling the profanity flag, reading/writing the webhook — are authorized by a **PGP signature**, not by the rid:

- Client: `signedFetch(url, method, rid, action, params)` in `src/lib/utils/signedRequest.ts` signs `{ action, rid, ts, params }` with the room's private key (looked up from localStorage by rid) and POSTs `{ rid, signed }`.
- Server: `verifySignedAction(body, expectedAction)` in `src/lib/server/signedAction.ts` verifies the signature against the listener's stored `pbKey`, checks the action and rid match, and rejects payloads older than 5 minutes (replay window). Endpoints read their inputs from the returned signed `params`, never from unsigned request fields.

The same machinery covers "prove you're this sender", not just "prove you own this room": `/api/sent` uses it with the *sender's* rid to list and edit their own messages (see "Editing sent messages"), while `/api/reply` uses it with the *room owner's* rid for the reverse direction (see "Replying"). What a signature establishes is control of an rid; who that rid is to a given endpoint is the endpoint's business, and it must be checked explicitly — `/api/reply` requiring `room === <verified rid>` is the only thing making it owner-only.

When adding a new owner-only endpoint, gate it with `verifySignedAction` and call it from the client with `signedFetch` — do not trust a plain rid. Public reads (title, profanity flag for senders) stay unsigned GETs. User-supplied webhook URLs must pass `isSafeWebhookUrl` (`src/lib/server/webhookGuard.ts`) both on save and again at fire time (SSRF guard). Unit tests for the auth and SSRF logic live in `src/lib/server/*.test.ts`.

`POST /api/pgp` (listener registration) rejects duplicate rids (409) and validates the armored `pbKey`; `rid` is a unique index on the `Listener` schema. The message-send `PATCH /api/pgp` type-checks and size-caps all fields so unvalidated objects can't reach Mongoose queries (NoSQL injection).

### Two deploy targets + WebSocket live updates

The app ships two ways from the same repo, chosen by `svelte.config.js` at build time (`process.env.VERCEL` set → `adapterVercel()`, otherwise `adapterNode()`):

- **Self-hosted box** (`deploy/sma.service` + `deploy/nginx-sma.conf`): builds with adapter-node, then runs via `server.js`, a thin wrapper that puts SvelteKit's `build/handler.js` and a `ws` `WebSocketServer` behind one `http.Server`, routing `/ws` upgrades to the socket server and everything else to the SvelteKit handler. Nginx proxies both to it and keeps the WS upgrade headers.
- **Vercel frontend**: builds with adapter-vercel (no long-lived process, so no WebSocket support). It's configured with `PUBLIC_API_BASE` pointing at the box, so `apiUrl()`/`wsUrl()` (`src/lib/api.ts`) send its `fetch`/WebSocket calls cross-origin to the box instead of Vercel's own bundled routes — otherwise it'd hit a second, divergent database. `hooks.server.ts` answers the resulting CORS preflights and echoes an allowed origin per `CORS_ORIGINS`.
- In dev, `vite.config.ts` registers a Vite plugin that attaches the same `/ws` handling to Vite's dev server, mirroring `server.js`.
- Both the standalone server and the Vite plugin subscribe/notify through `src/lib/server/wsRegistry.js`, a registry deliberately stored on `globalThis` (not a module-level `Map`) because the bundled SvelteKit handler and the outer server are separate module graphs and would otherwise each get their own instance. `notifyRoom(rid)` is called after a message is stored (`POST`-adjacent in `/api/pgp`) and just pings subscribers to refetch — the socket never carries message content. This is single-process, like the rate limiter and DB connection below; a multi-instance deploy would need a broker (e.g. Redis pub/sub) instead.

### Server side

- `src/hooks.server.ts` calls `dbConnect()` (`src/lib/db.ts`) once at module load; connection is cached. It also applies per-IP rate limiting (`src/lib/server/rateLimit.ts`) to `/api/*`: separate per-minute budgets for message send (`PATCH /api/pgp`, 30), registration (`POST /api/pgp`, 10), signed mutations (30), and a broad backstop (240) that polling stays well under. Over-budget requests get a real `429` + `Retry-After`. The limiter is in-process, so it assumes a single long-lived Node server (same assumption as the cached DB connection and the WS registry) — a multi-instance deploy would need a shared store.
- Models in `src/models/` use the `mongoose.models.X || mongoose.model(...)` pattern to survive HMR. `Listener` (pbKey, rid, title, webhookUrl, profanityEnabled, message refs) is the recipient/room document; `Message` holds armored ciphertext + `author` (sender rid) + optional `Image`/`Audio` refs + an embedded `replies` array (see "Replying"). **`room.schema.ts` is unused legacy — `Listener` is the real model.** `src/controllers/message.controller.ts` is likewise an empty, unused file.
- API routes in `src/routes/api/`: `pgp` (GET inbox, PATCH send, POST register), `sent` (POST list-my-sent, PATCH edit — both signed, sender's rid), `reply` (POST owner reply to one message — signed, room owner's rid), `images` (GET by id), `audio` (GET by id, ciphertext only), `profanity`, `title`, `voice`, `limits` (per-room abuse limits, see above), `webhook` (per-listener webhook fired on new messages), `stats` (public, CORS-open aggregates).
- API responses always return HTTP 200 with the real status embedded in the JSON payload as `{ status, body }`. **There is no `.error` or `.message` field, ever** — clients must check `resp.status !== 200`, not `resp.error`. A real, previously-shipped bug: several call sites across the client (`/b/[room]`, `/i`, the image fetch, `Stats.svelte`, the inbox poll) checked `resp.error`, which is always `undefined`/falsy, so every failure response silently fell through to the "success" branch — most seriously in `ResetPgpIdentity` (`src/lib/utils/pgp.ts`), where a failed registration (e.g. the DB unreachable) was saved to localStorage as if it had succeeded, producing an identity the server has no record of that then fails, confusingly, everywhere it's used later. Fixed at every call site found via `grep -rn '\.error\b' src/`, but if you add a new fetch-and-check, grep for that pattern before copying an existing one — several of the "correct-looking" examples elsewhere (`ListenerHeaderTitle.svelte`, `ProfanityToggle.svelte`, `WebhookSettings.svelte`) only work because they additionally check `.status`, with the dead `.error ||` left in front as vestigial.
- Images: **encrypted and signed like voice notes since 2026-12-02**, stored as chunked armored ciphertext in `Image.dataURI`. Before that they were a plain data URI, and because `GET /api/pgp` is public and hands out image ids while `/api/images?id=` serves by id with no auth, **anyone holding a share link could open every image in that room**. Those older images are still stored that way and still render (`MessageImage` tells them apart with `isArmoredMessage`); `scripts/encrypt-legacy-images.js` is a one-off that strips their metadata and encrypts them to the owner and sender. The server can't sign as the sender, so it marks them `legacy: true`, and that flag is the only thing that lets the inbox show an unsigned image. Never set it from a request. `PATCH /api/pgp` refuses any new image without the PGP armor prefix, so an outdated or modified client can't store a plaintext one.
  - **The sender's browser redraws every image before encrypting it** (`prepareImage` in `src/lib/utils/imageAttachment.ts`): a canvas holds pixels only, so EXIF GPS, camera serials, capture time and embedded thumbnails never leave the phone. On an anonymous app that matters more than the encryption does. It also scales to 2048px on the long edge and re-encodes to WebP (JPEG on Safari, which can't encode WebP), stepping down until it fits `MAX_IMAGE_BYTES` (2MB, about 2.75M armored chars, under the server's 3M). Animated GIFs keep only their first frame; SVGs are rasterised.
  - **The inbox types a decrypted image from its bytes, never from a label** (`sniffImageMime`), and refuses anything that isn't a raster format. The blob URL it builds opens in the app's origin, where the room's private key sits in localStorage, so an SVG or HTML payload from a modified client must never get one.
  - `GET /api/pgp` excludes `dataURI` from the populate (`select: '-dataURI'`); the ciphertext is fetched via `/api/images?id=...` by `MessageImage.svelte`, decrypted through `decryptAttachment`, once per image per page (a module-level promise cache shared by the inbox row and the save-as-image dialog). An image whose signature doesn't match its claimed sender renders a refusal instead of the picture. **There is no blurhash any more**: the old one was the same hardcoded string for every image and nothing rendered it, and a real one would be a readable thumbnail of an encrypted picture; the placeholder while an image loads is a plain 4:3 box. The picture fills the card's content column, capped at `70svh` and letterboxed rather than cropped above that. On an image-only card the timestamp floats in the picture's corner as a bordered tab rather than in a strip under it, which left the photo sitting high in the card (41px below, 17px above). For a legacy (unencrypted) image, **only `data:image/` sources are drawn.** The stored string is whatever the sender's client posted, and an `https://` URL would have the room owner's browser fetch it, handing their IP to the sender. Tapping the picture opens a lightbox with **Save photo**, which writes the original bytes (raster types only: a saved `.svg` runs its scripts when opened from the downloads folder).

### Frontend conventions

- Svelte 5 runes (`$state`, `$props`, `$derived`) — not legacy `export let` / `$:` syntax.
- `src/lib/components/ui/` holds shadcn-svelte-style primitives built on bits-ui (badge, button, dialog, etc.) with `tailwind-variants` + the `cn()` helper from `src/lib/utils.ts`. Icons come from `phosphor-svelte` (imported per-icon, e.g. `phosphor-svelte/lib/Spinner`; excluded from Vite optimizeDeps).
- Route-specific components live next to their route (e.g. `src/routes/li/[room]/Message/`, `.../Modals/SettingsModal/`), not in `$lib`.
- localStorage access must be guarded with `typeof window === 'undefined'` checks (SSR).
- `Message.svelte`'s "save as image" dialog (`domToBlob` from `modern-screenshot`) renders its own `MessageImage` (non-interactive) inside the capture area, and `domToBlob` snapshots whatever is in the DOM *right now*. `waitForImagesToLoad` therefore waits for two things: no element marked `data-image-pending` (an image still fetching renders a placeholder and **no `<img>` at all**, so a wait that only looks at `<img>` tags finds nothing to wait for and exports the spinner), and then `decode()` on every `<img>`. It also blurs anything focused inside the card first: the dialog focuses the card's timestamp button on open, and its focus ring was landing in the PNG.
  - **The export downloads through a Blob URL, never a `data:` URL.** Chrome caps the URL it will hand to a download, and a card with a photo filling it, at 4x, runs to megabytes. A tester on a phone reported "can't download image messages" (2026-11-24); the download button now also shows an error state instead of failing silently.
  - **The capture area is a one-cell grid with a square sizer, not `aspect-square`.** It stays at least square for a line of text and grows for a tall card. Two classes are load-bearing: `grid-cols-1`, because an implicit column sizes to content and an `<img>` brings its natural width (a 720px screenshot pushed the card out past the dialog), and `overflow-clip` rather than `-hidden`, because `hidden` makes it a scroll container whose minimum height is 0, so the dialog's height cap squeezed it and the PNG lost the bottom of the card. The dialog itself scrolls instead.
- `/li/[room]`'s message toolbar (hover-revealed on desktop, always visible on touch) is: reply, copy text, redact, save as image. Copy text is a plain `navigator.clipboard.writeText` of the already-decrypted `msg.msg`, disabled when the message has no text (voice- or image-only) — distinct from the dialog's "copy as image".
