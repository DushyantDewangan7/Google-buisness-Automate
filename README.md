**Shop:** [SHOP — exactly as on the board]
**Lane:** [LANE], Vijayawada
**Shopkeeper:** [NAME], [ROLE]
**Walked:** [DATE, e.g. Wednesday 2 December 2026, 18:00–19:30]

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
| `output/launch_kit.html` | the printed kit |

## What this gets wrong

- Pin accuracy is an eyeball judgement, not GPS. Buckets, not metres.
- One Wednesday evening, one lane. Not a week, not a season.
- Review counts and Maps names are read off Google (`source=maps_lookup`); everything else is observed.
- It cannot predict Google's automated suspension decisions. It reduces obvious causes; it guarantees nothing.
- It publishes nothing. It prints text a human pastes.
