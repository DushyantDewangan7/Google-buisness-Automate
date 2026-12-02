# Listings map — design

## Intent

Anyone can put a place on a map: a shop, a home for rent, or anything else with a location. They upload a
photo, set the location and the name. Nothing goes live until the one admin approves it. People see their own
places and whether each is waiting, live or not approved. Approved places show on a public map.

Approved by the user on 2026-12-02 ("yes this is right start building", "make a good ui too so it will be easy
to use"). It replaces the earlier idea of pushing listings to Google Maps: Google's Business Profile rules exclude
rental homes and require the owner's authorisation, so the app has its own map. A "send shops to Google" step can
come later.

## Decided by the user

- Users sign in with Google, using the OAuth client in `.env` (`GBP_OAUTH_CLIENT_ID`, `GBP_OAUTH_CLIENT_SECRET`,
  `GBP_OAUTH_REDIRECT_URI`). The app runs where that redirect URI points (`localhost:8000`) and handles its path.
- Map tiles: `https://tile.openstreetmap.org/{z}/{x}/{y}.png` (no Google Maps key).
- JavaScript (Node.js), Postgres.
- One admin sees every pending listing and approves or rejects it; users see their own listings' status.
- Listing types: shop, home for rent, other.
- The UI must be easy to use.

## Approaches

1. **Express server + plain HTML/CSS/JS pages + Leaflet** (chosen). One Node process, no build step, matches the
   existing project (CommonJS, `node:test`, `pg`). Leaflet is the standard open-source map for OSM raster tiles.
2. React/Vite single-page app + API. More tooling and a build step for four pages; no gain for this scope.
3. Next.js full stack. Heavier still, and its server model fights the fixed redirect URI on port 8000.

## Calls made by the builder (correct any of them)

- Public map needs no sign-in; posting does. The admin is the Google account whose email equals `ADMIN_EMAIL` in
  `.env` (checked on every request, never stored).
- Listing: type, name (3–80), 1–5 photos, pin (lat/lng), address line, landmark, city, PIN code (optional,
  6 digits), description (≤1000), contact phone (optional Indian mobile). Homes: monthly rent (required),
  bedrooms. Shops: category, opening hours. Other: what it is.
- Editing a live listing sends it back for review, so photos cannot be swapped after approval. A rejected listing
  shows the admin's reason and can be edited and sent again. The admin can take a live listing down (with a reason).
- Photos: re-encoded to JPEG in the browser (≤1600 px), which drops camera metadata; the server accepts only
  JPEG/PNG, checks the bytes, and strips EXIF/XMP/comments again. The photo's GPS is read in the browser only
  to place the pin. Photos of listings that are not live are served only to their owner and the admin.
- Pin: from the photo's GPS, the phone's current location, an address search (OpenStreetMap Nominatim, one search
  per click), or dragging. "Fill address from pin" uses Nominatim reverse lookup.
- Sessions: random token in an HttpOnly, SameSite=Lax cookie; only its SHA-256 is stored. State-changing requests
  must come from the app's own origin. Strict Content-Security-Policy (self + OSM tiles + Nominatim + Google
  avatars).
- Development: `npm run app` starts an embedded Postgres (data in `.pgdata-app/`) when `DATABASE_URL` is not set.

## Visual direction

Indian street signboards. Map pins are small painted boards with the place's name, colour-coded by type: indigo
shop board, red "To-Let" board for homes, marigold for other. One typeface, Hind Guntur (Latin + Telugu), served
locally. Full-screen map; details in a bottom sheet on phones and a side panel on desktop. Posting is a real
four-step sequence (what → photos → where → details).

## Not in scope (now)

Pushing listings to Google Business Profile; payments; chat between users; bulk upload; several admins; phone/SMS
sign-in; exposing the app beyond localhost (the redirect URI is localhost).
