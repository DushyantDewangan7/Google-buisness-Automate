**Shop:** [SHOP — exactly as on the board]
**Lane:** [LANE], Vijayawada
**Shopkeeper:** [NAME], [ROLE]
**Walked:** [DATE, e.g. Wednesday 2 December 2026, 18:00–19:30]
**Screen recording (3 min):** [LINK]

# ShopMap Ready

Reads a hand-collected street audit of one commercial lane (`data.csv`) and one shopkeeper's draft
profile (`target_profile.csv`), and prints a Google Business Profile launch kit:

- how his lane compares (Maps listing rate, median reviews + his goal, closing-hour gap),
- what will get him suspended or rejected before he publishes (seven deterministic checks, each with a plain-language fix),
- a copy-paste profile sheet (name, structured address with landmark, category, hours, Plus Code, wa.me link),
- a 30-second video-verification shot list,
- every skipped CSV row with its line number and reason.

Output: a terminal summary plus `output/launch_kit.html` (inline CSS, A4-friendly, no CDN). Every run is also saved to
Postgres when `DATABASE_URL` is set.

| Assignment step | Where |
|---|---|
| 1. Find and research | [`research.md`](research.md) |
| 2. Go outside | [`fieldwork.md`](fieldwork.md), [`data.csv`](data.csv), [`target_profile.csv`](target_profile.csv), [`photos/`](photos/) |
| 3. Build | [`shopmap.js`](shopmap.js), and below: [Run](#run), [Real output](#real-output), [What this gets wrong](#what-this-gets-wrong) |
| 4. Reflect | [`reflection.md`](reflection.md), and the screen recording linked at the top |
| AI chats | [`ai-chats/`](ai-chats/) |

## LaneMap: post a place, the admin approves it, it shows on the map

A web app where anyone can put a shop, a home for rent (To-Let) or any other place on an OpenStreetMap map. Sign in
with Google, add 1–5 photos, set the pin, fill in the address and details, and send it. The pin can come from the
photo's GPS, your current location, an address search, or a tap on the map. The place shows on the public map once
the admin approves it.

```bash
npm install
npm run app        # http://localhost:8000
```

- `/`: the public map. Filter by Shops, To-Let or Other; tap a board to see photos, Call, WhatsApp and directions.
- `/post`: post a place (needs Google sign-in).
- `/mine`: your places with their status (Waiting, On the map, Not approved plus the admin's reason). Edit and send again, or delete.
- `/admin`: the admin's queue. Approve, reject with a reason, or take down a place that is already live.
- `/business`: Google Business for your own shop. Answer reviews (by hand, or automatically with a reply for each
  star rating), post offers and updates, put an approved shop on Google Maps and verify it. See below.

It reads these keys from `.env`. Real environment variables win, and `ENV_FILE` points to a different file.

| Key | |
|---|---|
| `GBP_OAUTH_CLIENT_ID`, `GBP_OAUTH_CLIENT_SECRET` | the Google OAuth client. Sign-in asks only for `openid email profile`; "Connect Google Business" on `/business` asks for `business.manage` with offline access |
| `TOKEN_ENCRYPTION_KEY` | any long random text (at least 16 characters). It locks the saved Google Business connections (AES-256-GCM). Without it `/business` is switched off; if it changes, everyone has to connect again |
| `AUTO_REPLY_MINUTES` | optional; how often auto-reply looks for new reviews (default 15; `0` = only when you press "Check for new reviews now"). Not used on Vercel, which runs it from Vercel Cron |
| `GBP_OAUTH_REDIRECT_URI` | the redirect URI registered on the OAuth client, e.g. `http://localhost:8000/oauth/callback`; the app serves that path and listens on its port |
| `ADMIN_EMAIL` | the Google account that reviews listings. Without it nobody can approve anything |
| `DATABASE_URL` | optional with `npm run app`: without it a local Postgres starts and keeps its data in `.pgdata-app/`. For Supabase, use the *Session pooler* string (Connect → Session pooler: `postgres.<ref>@aws-…pooler.supabase.com:5432`) plus `?sslmode=no-verify`. The direct `db.<ref>.supabase.co` address is IPv6-only and fails with `ENOTFOUND` on networks without IPv6 |
| `UPLOADS_DIR` | optional; only for photos an older version saved as files (`uploads/` by default). Photos are kept in the database; `npm run app:import-photos` moves old ones in |
| `CRON_SECRET` | on Vercel: any long random text. Vercel Cron sends it to `/api/cron/auto-reply`; without it that address refuses everyone |
| `HOST` | optional; by default the app listens on this computer only (127.0.0.1 and ::1) |
| `APP_NAME`, `MAP_TILE_URL` | optional; default `LaneMap` and OpenStreetMap's standard tiles |

- Port 8000 must be free: it is the address Google sends people back to after sign-in.
- While the OAuth consent screen is in *Testing*, only the test users listed on it can sign in.
- Map tiles come from `tile.openstreetmap.org` (no key). Its usage policy suits light use. For real traffic, set
  `MAP_TILE_URL` to a tile provider you pay for or host yourself.
- Address search calls OpenStreetMap's Nominatim from the browser, one request per click. With "Fill the address from
  the map" on (the default), each pin move also asks Nominatim for that spot's address, once the pin has rested for
  0.7 seconds. It fills the street, town and PIN code, except fields the person typed in, which keep their text.
- Photos must be JPG or PNG, up to 8 MB each. The browser shrinks them to 1280 px. The server strips location and
  other metadata and saves them in the database. Photos of a place that is not approved are visible only to its owner
  and the admin.

### Put it on Vercel

The repo deploys to Vercel as it is: `vercel.json` sends every path to one function (`api/index.js`) that runs the
same Express app, and the build serves no repo files directly. Photos are kept in Postgres because Vercel keeps no files.

1. In Vercel, open the project → Settings → Environment Variables and add `GBP_OAUTH_CLIENT_ID`,
   `GBP_OAUTH_CLIENT_SECRET`, `GBP_OAUTH_REDIRECT_URI`, `DATABASE_URL`, `ADMIN_EMAIL`, `TOKEN_ENCRYPTION_KEY` and
   `CRON_SECRET`. Then redeploy (Deployments → ⋯ → Redeploy): settings reach only new deployments.
   - `GBP_OAUTH_REDIRECT_URI`: the Vercel address plus the same path as locally, e.g.
     `https://<project>.vercel.app/oauth/callback`. Add that exact address to the OAuth client's *Authorized redirect
     URIs* in Google Cloud, or Google refuses the sign-in.
   - `DATABASE_URL`: for Supabase, the *Transaction pooler* string (Connect → Transaction pooler, port 6543) plus
     `?sslmode=no-verify`. It suits many short-lived Vercel instances.
   - `CRON_SECRET`: any long random text. Vercel Cron calls `/api/cron/auto-reply` once a day (02:30 UTC), the most
     its free plan allows; "Check for new reviews now" on `/business` works any time. On a paid plan, set the schedule in
     `vercel.json` to `*/15 * * * *`.
2. If places were posted before photos moved into the database, run `npm run app:import-photos` once on the computer
   that has their `uploads/` folder, with `DATABASE_URL` set to the same database.

- Vercel accepts requests up to 4.5 MB; five 1280 px photos come to about 2 MB.
- Until the settings are there, every page says which ones are missing, instead of Vercel's 404.

### Google Business: reviews, star-based auto-reply, offers and updates, verification

`/business` works on the signed-in person's own Google Business Profile. They press **Connect Google Business**,
choose the Google account that manages their shop, and allow LaneMap to manage it. The connection is saved with its
tokens locked by `TOKEN_ENCRYPTION_KEY`; nobody else's LaneMap account can use it, and **Disconnect** deletes it.

- **Reviews**: every review with its stars, and the owner's reply. Reply, or delete a reply, from the page.
- **Auto-reply**: a different reply for each star rating (5★ to 1★), or one reply for all. Replies can use
  `{first_name}`, `{name}`, `{business}` and `{stars}`, and the page shows what a reviewer would get. A star left
  blank is never answered automatically. Every few minutes (`AUTO_REPLY_MINUTES`) LaneMap reads the newest reviews and,
  for each one, in this order:
  - already answered on Google, or already handled here: left alone;
  - written before auto-reply was switched on: left alone, unless "Also answer older reviews" is ticked;
  - no reply set for its stars: waits for the owner;
  - mentions a refund, the police, fraud, a complaint and the like: waits for the owner;
  - "Let me check each reply first" ticked (the default): waits for the owner, with the reply already written;
  - otherwise: the reply is posted.

  Waiting reviews show under **Reviews**, where the owner edits and posts, or skips, each one. Every review is
  recorded once, so nothing is answered twice, even if two checks overlap.
- **Offers & updates**: post an update (text, an optional button such as Order online or Call now, an optional
  photo link) or an offer (title up to 58 characters, start and end dates, optional times, coupon code, link and
  terms). Posts on Google are listed and can be deleted.
- **Put a place on Google Maps**: an approved LaneMap shop (not a home for rent) becomes a Google business: pick the
  Google account, a Google category and the state; LaneMap sends the name, address, phone, pin and description.
- **Verification**: shows whether Google has verified the business. If not, choose how Google sends the code (text
  message, phone call, email or postcard, whatever Google offers for that business), then type the code in.

Google Cloud setup, on the project that owns the OAuth client:

1. Business Profile API access must be approved for the project (Google's access form; the quota of the
   *My Business Account Management API* is 0 until it is).
2. Enable *My Business Account Management API*, *My Business Business Information API*,
   *My Business Verifications API* and *Google My Business API* (reviews and posts). If one is off, the page says
   which one to switch on.
3. On the OAuth consent screen, while it is in **Testing**: only the listed test users (up to 100) can connect,
   Google shows them an "unverified app" warning, and their connection stops working after 7 days, so they connect
   again. To let any business connect, publish the app: it needs a finished Branding page (home page, privacy
   policy, a domain you own) and Google's verification of the `business.manage` scope.

What it does not do: it cannot write replies with AI (they are your words), it does not answer Q&A or messages, and
Google decides when a new business appears on Maps.

## Run

Node 20.12+ (built and tested on Node 24).

```bash
npm install                      # `pg` at runtime; `embedded-postgres` for the tests only
cp .env.example .env             # then fill in DATABASE_URL (and the GBP_* keys if you use them)
docker compose up -d             # optional: a local Postgres 17 on 127.0.0.1:5432 matching .env.example

node shopmap.js                  # = --data data.csv --target target_profile.csv --out output/launch_kit.html
node shopmap.js --data tests/bad_rows.csv --no-db   # the "feed it a bad row" demo
node shopmap.js runs             # history of saved runs (needs DATABASE_URL)
npm test                         # node:test suite (starts a throwaway Postgres; or set TEST_DATABASE_URL)
```

Flags: `--data <csv>`, `--target <csv>`, `--out <html>`, `--no-db` (skip Postgres for this run),
`--env-file <path>` (default `.env` next to `shopmap.js`; variables already in the environment win).

The core needs nothing installed: with `--no-db` it runs on a bare Node, like the original stdlib-only plan.

### Real output

```
[paste the real output of `node shopmap.js` here after typing up data.csv and target_profile.csv]
```

## Change a threshold

Every threshold is in `CONFIG` at the top of `shopmap.js` and nowhere else. Example: set `MAX_SAFE_NAME_WORDS: 3`
(from 5) and rerun — a four-word title now shows up as a finding: `TITLE_STUFFING` (high) if the title adds words to
the board, `TITLE_WORDS_ON_BOARD` (medium) if the board itself says all four words.

| Key | Default | Used by |
|---|---|---|
| `MAX_SAFE_NAME_WORDS` | 5 | title stuffing (his title and neighbours' Maps names) |
| `BANNED_TITLE_TERMS` | best, top, cheap, no.1, near, 24/7, original, famous | title stuffing |
| `BOARD_MATCH_MIN` | 0.70 | board vs title (same ratio as Python's `difflib.SequenceMatcher`) |
| `LATE_HOUR_ADVANTAGE_MIN` | 30 | "he closes later than the lane" |
| `REVIEW_TARGET_MULTIPLIER` | 1.2 | review goal = ceil(median × multiplier) |
| `MAX_DESCRIPTION_CHARS` | 750 | description check |
| `MIN_SAMPLE_FOR_MEDIAN` | 3 | below this: "too few to compare" |
| `RISKY_BOARDS` | flex, distributor_brand, none, handwritten | lane risky-board count, his signage risk |
| `MIN_LANDMARK_CHARS` | 10 | landmark check |
| `LATE_NIGHT_ROLLOVER` | 04:00 | close times before this count as after midnight |

## Input files

`data.csv` — one row per storefront. Required per row: `row_id`, `shop_name_board`, `listed_on_gmaps`. Everything else
may be `NA`; unknown stays unknown (never 0). A value that is present but unreadable (`review_count = many`,
`recorded_time = 25:99`, a negative distance, a board condition outside the list) skips the row with its line number
and reason.

```
row_id,recorded_time,shop_name_board,is_target,category,distance_from_target_m,has_permanent_board,board_condition,listed_on_gmaps,gmaps_name,pin_check,review_count,has_phone_listed,landmark_note,source,close_time
```

- `board_condition`: painted / flex / distributor_brand / handwritten / none
- `pin_check`: on_door / same_building / wrong_block / no_pin / NA
- `source`: observed / maps_lookup / asked_owner
- `close_time` (added to the plan's schema): 24-hour `HH:MM` the shop shuts, or NA. Needed for the closing-hour gap.
- Times are 24-hour `HH:MM`; `HH:MM:SS` as exported by Google Sheets/Excel is fine. A value with a comma must be in
  "double quotes" (`"Opp. transformer, near SBI ATM"`); an unclosed quote skips that row and the rest are still read.
- exactly one row has `is_target=yes` (otherwise a warning, never a crash).

`target_profile.csv` — one header, one row, filled in with him at the shop:

```
owner_name,board_name,proposed_title,shop_no,road,landmark,locality,city,state,pincode,phone,primary_category,open_time,close_time,has_permanent_board,description,plus_code
```

`plus_code` is optional (added to the plan's schema); the tool never computes one.

## The seven checks

| Code | Severity | Fires when |
|---|---|---|
| `TITLE_STUFFING` / `TITLE_MISSING` | high | more than `MAX_SAFE_NAME_WORDS` words, a banned term, or the city name in the title — added beyond what the board says |
| `TITLE_WORDS_ON_BOARD` | medium | the same, but it really is painted on his board ("Famous Bakery"): allowed, shown clearly in the video |
| `BOARD_MISMATCH` | high | board text vs proposed title similarity below `BOARD_MATCH_MIN` |
| `NO_PERMANENT_BOARD` / `SIGNAGE_RISKY` | high / medium | no permanent board (or not recorded) / his board was logged as flex, distributor-branded or handwritten |
| `HOURS` | medium | missing, open == close, 24 hours claimed, or not a real time |
| `PINCODE` | medium | not 6 digits starting 1-9 |
| `LANDMARK` | medium | empty or shorter than `MIN_LANDMARK_CHARS` |
| `DESCRIPTION_TOO_LONG` / `DESCRIPTION_HAS_PHONE` | medium | over `MAX_DESCRIPTION_CHARS`, or a 10-digit phone number in it |

## Postgres

When `DATABASE_URL` is set, every kit run is saved in one transaction: `runs` (config snapshot, lane summary, sheet,
warnings) with `street_rows`, `skipped_rows`, `target_profiles` and `findings` hanging off it. Tables are created on
first use. Re-run after fixing his profile and both runs sit side by side (`node shopmap.js runs`). If Postgres is
unreachable the kit is still written and the error is printed; nothing else fails. CSVs stay the input.

## Google Business Profile (optional; the tool only reads)

Uses the OAuth client in `.env` (`GBP_OAUTH_CLIENT_ID`, `GBP_OAUTH_CLIENT_SECRET`, `GBP_OAUTH_REDIRECT_URI`).
This tool only reads: nothing is created, edited or published on Google. But Google has no read-only scope for
Business Profile — the sign-in asks for `business.manage`, which *can* edit or delete the listing.

```bash
node shopmap.js gbp:auth                    # prints a Google sign-in link, catches the redirect on GBP_OAUTH_REDIRECT_URI
node shopmap.js gbp:locations               # profiles the signed-in Google account owns or manages
node shopmap.js gbp:pull locations/<id>     # writes target_profile.gbp.csv: live listing + the walk's board/signage/landmark
node shopmap.js --target target_profile.gbp.csv   # run the seven checks on what is actually live
```

- The redirect URI must be `http://localhost:<port>/...` and registered on the OAuth client. The tool listens there
  (loopback only) for the few seconds of sign-in, so stop any other app on that port first.
- Sign in as the Google account that owns or manages *his* profile; Google's consent screen shows the OAuth client's app name.
- The sign-in (including a refresh token) is stored in plain text in the `gbp_tokens` table. Anyone who can read that
  table can edit or delete the listing until the access is revoked: keep the database private, and revoke at
  myaccount.google.com → Security → Third-party access when done.
- Postgres must be UTF8 (Telugu shop names); the tool refuses other encodings with a plain message.
- Business Profile APIs need Google's approval per Cloud project. Until then they answer with a 0-requests-per-minute
  quota error; the tool says so in plain words and the CSV workflow keeps working.

## Files

| Path | What |
|---|---|
| `shopmap.js` | CONFIG + the four phases (loader, analyzer, checks, kit) + CLI — the one file |
| `db.js` | Postgres schema and persistence |
| `gbp.js` | Google Business Profile sign-in and read-only calls |
| `data.csv`, `target_profile.csv` | the walk (header rows only until typed up) |
| `tests/bad_rows.csv` | three good rows + the six deliberate breakages |
| `tests/fixtures/` | synthetic lane and profiles for the tests — not fieldwork |
| `app/server.js` | LaneMap: Google sign-in, sessions, listings and admin API, page and photo serving |
| `app/store.js`, `app/listings.js`, `app/photos.js`, `app/auth.js` | LaneMap's Postgres store, form rules, photo checks and metadata stripping, Google sign-in |
| `app/business.js`, `app/business-routes.js` | Google Business Profile API calls (accounts, locations, categories, verification, reviews, posts) and the `/business` API |
| `app/replies.js`, `app/autoreply.js`, `app/posts.js` | reply rules by star, the auto-reply job (a timer locally, Vercel Cron on Vercel), offer and update rules |
| `app/connections.js`, `app/secretbox.js` | fresh access tokens for a saved connection; AES-256-GCM locking of the saved tokens |
| `app/dev.js` | `npm run app`: loads `.env`, starts a local Postgres if `DATABASE_URL` is unset, then the server |
| `api/index.js`, `app/vercel.js`, `vercel.json` | LaneMap on Vercel: one function for every path, the missing-settings page, the daily auto-reply cron |
| `app/import-photos.js` | `npm run app:import-photos`: moves photos an older version saved in `uploads/` into the database |
| `app/public/` | the five pages (map, post, my places, admin, Google Business) with their CSS and JS; no build step |
| `tests/app/` | LaneMap tests: photos, form rules, Google Business, and the whole API against a real Postgres and fake Google servers |
| `docs/superpowers/specs/` | LaneMap's design notes |
| `output/launch_kit.html` | the printed kit |

## What this gets wrong

- Pin accuracy is an eyeball judgement, not GPS. Buckets, not metres.
- One Wednesday evening, one lane. Not a week, not a season.
- Review counts and Maps names are read off Google (`source=maps_lookup`); everything else is observed.
- It cannot predict Google's automated suspension decisions. It reduces obvious causes; it guarantees nothing.
- It publishes nothing. It prints text a human pastes.
