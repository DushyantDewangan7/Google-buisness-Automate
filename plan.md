ShopMap Ready — Plan

What: A zero-API tool that reads a hand-collected street audit of one commercial lane and prints a Google Business Profile launch kit for one shopkeeper on that lane.

Who: Srinivas, owner of a coaching centre in Tadepalli, Vijayawada. Visited 10 October.

One output: output/launch_kit.html + a terminal summary — how his lane compares, what will get him suspended or rejected before he publishes, a copy-paste profile sheet, and a 30-second video verification shot list.

Stack: Python 3, standard library only (csv, re, statistics, difflib, argparse). Nothing to install.

1. Repo structure
shopmap-ready/
├── shopmap.py            # single file, 4 marked sections
├── data.csv              # 22-25 street rows, self-collected
├── target_profile.csv    # 1 row: his draft profile
├── tests/bad_rows.csv    # 6 deliberately broken rows
├── output/
├── photos/               # 2 timestamped, EXIF intact
├── ai-chats/
├── research.md  fieldwork.md  README.md  reflection.md
└── PLAN.md
2. Input schemas — write these headers before leaving

data.csv

row_id,recorded_time,shop_name_board,is_target,category,distance_from_target_m,
has_permanent_board,board_condition,listed_on_gmaps,gmaps_name,pin_check,
review_count,has_phone_listed,landmark_note,source
Column	Values	Why it's here
recorded_time	18:42	Proves the walk. Ties each row to a minute.
is_target	exactly one yes	His row
distance_from_target_m	paced, uneven (65, 18)	Lane position
board_condition	painted / flex / distributor_brand / handwritten / none	Best observed predictor of video-verification failure. Nobody else will have this column.
pin_check	on_door / same_building / wrong_block / no_pin / NA	Ordinal, observable. Not metres — GPS error is the same size as the thing being measured.
review_count	19 or NA	Target + 4-5 direct competitors only
landmark_note	"Opp. transformer, near SBI ATM"	Your memory anchor for the call
source	observed / maps_lookup / asked_owner	Provenance. Converts the weakest flank into evidence.

target_profile.csv — one header, one row, filled in at the shop:

owner_name,board_name,proposed_title,shop_no,road,landmark,locality,city,state,
pincode,phone,primary_category,open_time,close_time,has_permanent_board,description

Data integrity rules: leave gaps as NA, never invent zeros. Don't round — 21:15, not 21:00. 27, not 25. Aim for 25 rows so you survive dropping two.

3. Fieldwork protocol (90 min)
Check his listing on your phone first. If he's already listed and correctly pinned, the story changes — either pick a different target or pivot to hours/category/photos.
Talk to him first, 10 minutes. Logging comes after. Ask: how did the Google setup go / where did you stop / what do you shut at / how do happy customers tell you. Write 3 quotes verbatim + the 1 surprise.
2 photos, timestamped. Storefront with board, and the street/landmark context. No customer faces. Transfer by cable or Google Photos original — WhatsApp strips EXIF.
Consent in writing in fieldwork.md: "I asked [Name] before logging and before photographing; he said yes."
Walk 22-24 storefronts. Board text, board condition, listed or not, pin check, landmark. Observation is the backbone; Maps lookups only for the target and direct competitors.
Fill target_profile.csv with him before leaving.
4. Build — four phases, four commits

All in shopmap.py, four marked sections. Paste and commit one section at a time; never one big commit.

Phase 1 — Config + defensive loader (45 min) → commit #3

A single CONFIG dict at the top of the file. Thresholds live nowhere else:

MAX_SAFE_NAME_WORDS = 5
BANNED_TITLE_TERMS  = {best, top, cheap, no.1, near, 24/7, original, famous}
BOARD_MATCH_MIN     = 0.70
LATE_HOUR_ADVANTAGE_MIN = 30
REVIEW_TARGET_MULTIPLIER = 1.2
MAX_DESCRIPTION_CHARS = 750
MIN_SAMPLE_FOR_MEDIAN = 3
RISKY_BOARDS = {flex, distributor_brand, none, handwritten}

Functions: clean, parse_int, parse_hhmm, parse_yesno, load_rows, load_target_profile.

Rules:

Usable row = has row_id, shop_name_board, listed_on_gmaps. Everything else optional.
Nothing raises. Unusable rows go to skipped as {line, reason} in plain English.
Unknown is None, never 0. A shop with no listed reviews ≠ zero reviews.
Exactly one is_target=yes → warning if not, never a crash.

Stop-test: tests/bad_rows.csv with six breakages — empty listed_on_gmaps, review_count = "many", negative distance, recorded_time = 25:99, half-missing columns, blank line.

python shopmap.py --data tests/bad_rows.csv

Passes when: exit 0, prints N usable / 6 skipped, each with line number and reason.

Phase 2 — Street analyzer (50 min) → commit #4

analyze_street(rows, config) -> dict. Only what the columns honestly support:

listed_rate — how much of the lane is on Maps
risky_boards — count in RISKY_BOARDS
pin_problems — count by pin_check bucket
median_reviews — median not mean, carry n alongside
median_close_time — competitors only
keyword_stuffed_count — competitor gmaps_name tripping the title rules
target_vs_street — listed? open later by ≥ LATE_HOUR_ADVANTAGE_MIN? review goal = median × multiplier

If n < MIN_SAMPLE_FOR_MEDIAN, print "too few to compare" instead of a median of two shops.

Stop-test: run on real data.csv, hand-check listed rate and median reviews with a calculator. Delete half the review_count values in a copy — median shifts, n drops, no crash.

Phase 3 — Pre-flight readiness check (55 min) → commit #5

check_profile(target, street, config) -> list of {code, severity, what, why, fix}. Seven deterministic checks on his one profile:

Check	Logic
Title stuffing	word count > max, or banned term, or city name in title
Board vs title	difflib.SequenceMatcher ratio < BOARD_MATCH_MIN
Signage	has_permanent_board false/None → high severity
Hours	missing, or open == close, or 24h claimed
PIN	re.fullmatch(r"[1-9][0-9]{5}", pincode)
Landmark	empty or < MIN_LANDMARK_CHARS
Description	over 750 chars, or contains \d{10}

Each finding carries a plain-language fix — that's what the shopkeeper reads.

Stop-test: run on the real profile, then on a deliberately awful copy ("Sri Sai Hardware Best Cheap Paints Vijayawada", PIN 52001, blank landmark, 900-char description with a phone number). Bad one should return 6-7 findings. Then change MAX_SAFE_NAME_WORDS from 5 to 3 and rerun — rehearse this, it's call test #4.

Phase 4 — Kit + README (90 min) → commit #6

Terminal summary first (it's enough on its own if the clock beats you), HTML second — one f-string template, inline <style>, A4-friendly, no framework, no CDN.

Output sections:

The lane — listing rate, median reviews + goal, the closing-hour gap
Before you publish — findings by severity with fixes
Copy-paste sheet — title / structured address with landmark / category / hours / Plus Code / wa.me link
30-second video shot list — 0-10s street sign + neighbours → 10-20s board + entrance → 20-35s shutter, counter, printed invoice. Don'ts: faces, PAN/Aadhaar, pre-recorded clips.
Skipped rows — line numbers and reasons

README top four lines: shop name, lane, his name and role, the date. Then run command, the real pasted output, then:

What this gets wrong

Pin accuracy is an eyeball judgement, not GPS. Buckets, not metres.
One Wednesday evening, one lane. Not a week, not a season.
Review counts and Maps names are read off Google (source=maps_lookup); everything else is observed.
It cannot predict Google's automated suspension decisions. It reduces obvious causes; it guarantees nothing.
It publishes nothing. It prints text a human pastes.
5. Clock
Time	Do	Commit
17:25-17:45	Folder + CSV headers + thin research.md	#1 research.md
18:00-19:30	The lane	
19:30-20:15	Type data.csv, write fieldwork.md	#2 fieldwork
20:15-21:00	Phase 1	#3
21:00-21:50	Phase 2	#4
21:50-22:45	Phase 3	#5
22:45-00:15	Phase 4	#6
08:00-09:00	reflection.md — no AI	#7
09:00-09:40	3-min video, link in README	#8
09:40-10:00	Export ai-chats/, email repo	#9

Cut order if behind: HTML → Plus Code field → three of the seven checks. Never cut: the skipped-rows block, CONFIG, the real output in README, reflection.

Have three backup shops in walking order. If your guy says no at 18:10 you have zero rows and no time.

6. research.md — 20 minutes, thin is fine
Problem in 5 lines, about one shop, with a date and what you saw.
2 existing solutions: Google's native GBP flow (English-heavy compliance, no guardrails against the common suspension triggers, no coaching for the live video step) and Justdial paid listings (annual non-pausable contract, leads shared with competitors, doesn't put him on Maps at all).
2 sources, 3 lines each. Open exactly two and read them: Google's Business Profile verification help page, and one Indian local-SEO or DIGIPIN page. Cite no statistics you haven't personally opened — one "where's that from?" unravels the whole section.
Fifth section: "Why not the API." Four lines — 0 QPM until per-project approval, 60-day verified profile + website prerequisite, owner-recorded video verification reviewed over up to 5 business days. This turns the dead end into research depth and pre-answers the obvious question.
7. The 10-minute call
They ask	You have
"Open row 14 — where were you?"	recorded_time + landmark_note. Memorise three rows' physical context.
"What did he say that changed your plan?"	The surprise from fieldwork.md — likely where he abandoned setup, or that he shuts later than the lane without knowing it's worth anything.
"Feed it a bad row."	tests/bad_rows.csv. Exit 0, line numbers, reasons.
"Change a threshold."	CONFIG at the top of the one file. MAX_SAFE_NAME_WORDS 5 → 3, rerun, new finding appears.
"What shouldn't this be trusted for?"	The five lines in README.

Red-flag sweep before emailing: README has place + person + date in the first four lines · data.csv has gaps and non-round numbers · git log shows 8-9 commits spread across the day, not one at midnight · ai-chats/ is populated and unedited · reflection.md is in your own rough sentences and names something specific you got wrong.

One more thing worth doing: print the kit, walk back tomorrow morning, hand it to him, photograph that, put it in the README. A panel that sees the shopkeeper holding your output scores fieldwork differently.