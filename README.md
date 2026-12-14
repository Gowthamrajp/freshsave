# FreshSave: snap food, get recipes

An installable PWA that turns a photo of your fridge or counter into recipes that use up what's about to spoil.
Gemini's vision model identifies the ingredients, estimates how many days each has left, and returns structured
recipes that rescue the most urgent items first.

**Live app:** https://gowthrj-genai.web.app (install it from the browser menu, or from Settings in the app)

## What it does

- **Scan:** live camera with front/back flip, or pick a photo from the gallery. Photos are downscaled to 1024 px
  JPEG on a canvas before they are sent, to keep requests small.
- **Detect:** one Gemini call returns every ingredient it sees, with quantity, condition (fresh, ripe, wilting…),
  estimated days until it spoils, and a confidence score.
- **Cook:** the same call returns 4 recipes ranked to use the soonest-to-spoil items, each with a match %,
  have/missing ingredient lines, time, servings, calories, difficulty and numbered steps.
- **Pantry:** detected items can be added to a pantry sorted by freshness, with "Eat soon" alerts. "Recipes from
  pantry" asks for 5 recipes from the whole pantry with a text-only call.
- **Save:** favourite recipes, a running "impact" estimate, and the last scan restored on reload.
- **Offline and installable:** web app manifest, maskable icons, an install prompt, and a service worker that
  keeps the app shell working offline.

## How it works

```
Browser (vanilla JS + Tailwind CDN, hash router)
   │  camera (getUserMedia) → canvas downscale → base64 JPEG
   ▼
Gemini API  (generativelanguage.googleapis.com, generateContent)
   │  responseMimeType = application/json + responseSchema
   ▼
Validated JSON → normalised → rendered; pantry / saved recipes in localStorage
```

There is no backend. Each user brings their own free Gemini API key (from Google AI Studio), which is stored
only in that browser's `localStorage`, so the app costs nothing to run and holds no user data.

### Design decisions visible in the code

| Decision | What the code does | Trade-off |
|---|---|---|
| No build step | Plain ES2020 + Tailwind from its CDN | Fast to iterate and deploy; the Tailwind CDN build isn't meant for production |
| Bring your own key | Key in `localStorage`, called straight from the browser | No server cost or secrets to manage; every user needs a key, and the key lives in the browser |
| Structured output | `responseSchema` for the vision call and the pantry call, plus a fallback that pulls the first `{…}` block if parsing fails | Reliable rendering without fragile text parsing |
| One call for vision + recipes | A single multimodal request returns ingredients and recipes together | Half the latency and quota of two calls |
| Model retirement handling | Known-retired models are upgraded on load; a 400/403/404 that names the model triggers a `models.list` lookup, picks the best live "flash" model and retries once | The app keeps working when Google retires a model |
| Caching strategy | Service worker: app shell network-first, icons cache-first, fonts/Tailwind stale-while-revalidate, Gemini never cached; `VERSION` bump purges old caches | Updates reach users without a hard refresh, and it still opens offline |
| Hosting headers | `no-cache` on `index.html`, `app.js`, `sw.js`; a year, immutable, on images | Code changes show up immediately; icons are cached for good |

### Known limits

- The "Saved $" figure is a flat estimate ($1.50 per pantry item + $5 per saved recipe), not a measured saving.
- Spoilage days and quantities are the model's estimates from one photo.
- No automated tests or evaluation set yet.

## Tech stack

- **Frontend:** HTML, vanilla JavaScript (ES2020), Tailwind CSS (CDN), Material Symbols, Plus Jakarta Sans
- **AI:** Google Gemini API (multimodal vision + JSON-schema structured output), prompt design, model discovery and fallback
- **PWA:** Web App Manifest, service worker (offline app shell, runtime caching), install prompt, camera and Canvas APIs
- **Hosting:** Firebase Hosting (SPA rewrite, clean URLs, cache headers), Firebase CLI
- **Design and build tools:** UI designed in Google Stitch; built in Kiro IDE with Claude Opus 5.5

## Run locally

Any static server works; the camera needs `https` or `localhost`.

```powershell
firebase emulators:start --only hosting
```

or

```powershell
npx serve public
```

Open the app, go to **Settings**, and paste a Gemini API key from https://aistudio.google.com/app/apikey.

## Deploy

```powershell
firebase deploy --only hosting
```

Bump `VERSION` in `public/sw.js` on every deploy that changes `index.html`, `app.js` or `sw.js`, so installed
copies drop the old cache.

## Project layout

```
public/
  index.html            app shell, Tailwind theme, bottom navigation
  app.js                state, Gemini client, camera, views, router
  sw.js                 service worker
  manifest.webmanifest  PWA manifest
  icon.svg, icons/      app icons (192, 512, maskable 512)
firebase.json           hosting config (headers, rewrites, clean URLs)
.firebaserc             Firebase project: gowthrj-genai
```

## History

The original working copy was lost before it went into version control. This repository was rebuilt on
14 Dec 2026 from the live Firebase Hosting release (version `3fa1e0c420de1fc3`, deployed 12 Oct 2026). The app has
no build step, so the deployed files are the original source, comments included. `firebase.json` was rebuilt from
that release's hosting config. The two files Firebase generates under `/__/firebase/` are not part of the source.
