/* ===================================================================
 * FreshSave — a working PWA prototype.
 * Snap a photo of your food -> a vision model identifies the
 * ingredients and returns real, structured recipes that use them.
 *
 * No build step. Vanilla JS + Tailwind (CDN). Bring your own
 * Google Gemini API key (stored only in this browser's localStorage).
 * =================================================================== */

"use strict";

/* ----------------------------- Storage ----------------------------- */
const KEYS = {
  apiKey: "fs.key",
  model: "fs.model",
  lastIngredients: "fs.lastIngredients",
  lastRecipes: "fs.lastRecipes",
  saved: "fs.saved",
  pantry: "fs.pantry",
};
const DEFAULT_MODEL = "gemini-3.8-flash";

// Models Google has retired/shut down. If an older session still has one saved
// (or the API reports the current one is gone), we upgrade to a live model
// instead of failing. The message-based fallback in geminiGenerate catches any
// future retirement too; this list just avoids a known-dead first request.
const RETIRED_MODEL_RE = /gemini-(?:1\.0|1\.5|2\.0|2\.5)\b/i;
function freshModel(m) { return m && !RETIRED_MODEL_RE.test(m) ? m : DEFAULT_MODEL; }

const store = {
  get(k, fallback = null) {
    try {
      const v = localStorage.getItem(k);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
  },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

/* In-memory state (survives route changes, not reloads) */
const state = {
  apiKey: store.get(KEYS.apiKey, "") || "",
  model: freshModel(store.get(KEYS.model, DEFAULT_MODEL)),
  ingredients: store.get(KEYS.lastIngredients, []) || [],
  recipes: store.get(KEYS.lastRecipes, []) || [],
  saved: store.get(KEYS.saved, []) || [],
  pantry: store.get(KEYS.pantry, []) || [],
  lastPhoto: sessionStorage.getItem("fs.lastPhoto") || "",
  installPrompt: null,
  camera: { stream: null, facing: "environment", capturedBase64: "", capturedMime: "image/jpeg" },
};

// If a now-retired model was saved from an older session, persist the upgrade
// so Settings and the next request both use the live default.
if (store.get(KEYS.model, state.model) !== state.model) store.set(KEYS.model, state.model);

/* --------------------------- DOM helpers --------------------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const outlet = $("#outlet");

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}
function icon(name, cls = "") { return `<span class="ms ${cls}">${name}</span>`; }

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.style.opacity = "1";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.style.opacity = "0"), 2400);
}

/* ------------------------- Loading overlay ------------------------- */
function showLoader(title, sub) {
  let o = $("#loader");
  if (!o) {
    o = document.createElement("div");
    o.id = "loader";
    o.className = "fixed inset-0 z-50 flex items-center justify-center bg-inverse-surface/55 backdrop-blur-sm px-6";
    document.body.appendChild(o);
  }
  o.innerHTML = `
    <div class="w-full max-w-xs rounded-3xl bg-surface-container-lowest p-6 text-center float-shadow fade-up">
      <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-surface-container">
        <span class="ms spin text-[30px] text-primary">autorenew</span>
      </div>
      <p class="text-base font-bold text-on-surface">${esc(title)}</p>
      <p id="loader-sub" class="mt-1 text-sm text-on-surface-variant">${esc(sub || "")}</p>
    </div>`;
  o.hidden = false;
}
function setLoaderSub(s) { const el = $("#loader-sub"); if (el) el.textContent = s; }
function hideLoader() { const o = $("#loader"); if (o) o.hidden = true; }

/* =====================================================================
 * Gemini API layer
 * ===================================================================*/
const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

const RECIPE_ITEM_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    description: { type: "string" },
    minutes: { type: "integer" },
    difficulty: { type: "string", enum: ["Easy", "Medium", "Hard"] },
    servings: { type: "integer" },
    calories: { type: "integer" },
    matchPercent: { type: "integer" },
    usesExpiring: { type: "array", items: { type: "string" } },
    ingredients: {
      type: "array",
      items: {
        type: "object",
        properties: { item: { type: "string" }, have: { type: "boolean" } },
        required: ["item", "have"],
      },
    },
    steps: { type: "array", items: { type: "string" } },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["title", "description", "minutes", "ingredients", "steps"],
};

const VISION_SCHEMA = {
  type: "object",
  properties: {
    ingredients: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          quantity: { type: "string" },
          condition: { type: "string" },
          daysLeft: { type: "integer" },
          confidence: { type: "number" },
        },
        required: ["name"],
      },
    },
    recipes: { type: "array", items: RECIPE_ITEM_SCHEMA },
  },
  required: ["ingredients", "recipes"],
};

const RECIPES_ONLY_SCHEMA = {
  type: "object",
  properties: { recipes: { type: "array", items: RECIPE_ITEM_SCHEMA } },
  required: ["recipes"],
};

const VISION_PROMPT =
  "You are a zero-food-waste kitchen assistant. Look at this photo of food/produce. " +
  "First, identify every distinct edible ingredient you can see. For each, estimate a " +
  "sensible quantity, its visible condition (e.g. fresh, ripe, overripe, wilting), a " +
  "realistic number of days until it spoils (daysLeft), and your confidence 0-1. " +
  "Then propose 4 recipes that make the most of these ingredients, PRIORITISING the " +
  "items that look like they must be used soonest to avoid waste. For each recipe set " +
  "matchPercent to how much of it is covered by the detected ingredients, mark each " +
  "ingredient line have=true if it is visible in the photo (or a common pantry staple " +
  "like oil/salt/pepper) and have=false otherwise, list which detected items it rescues " +
  "in usesExpiring, and give clear numbered steps. If the photo contains no food, return " +
  "empty arrays.";

function recipesTextPrompt(names) {
  return (
    "You are a zero-food-waste kitchen assistant. A user has these ingredients on hand: " +
    names.join(", ") + ". Propose 5 recipes that use mainly these items. For each recipe " +
    "set matchPercent to how much is covered by the listed ingredients, mark each " +
    "ingredient line have=true if it is in the list (or a common pantry staple) and " +
    "have=false otherwise, and give clear numbered steps."
  );
}

function hasKey() { return !!state.apiKey; }

async function geminiGenerate(parts, schema, temperature = 0.5) {
  if (!hasKey()) throw new Error("NO_KEY");
  const body = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: schema,
      temperature,
    },
  };

  const run = async (model) => {
    const url = `${API_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(state.apiKey)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res;
  };

  let res = await run(state.model);

  // If the chosen model is gone/renamed/retired, discover a live one and retry once.
  if (res.status === 404 || res.status === 400 || res.status === 403) {
    const errText = await res.clone().text().catch(() => "");
    const modelProblem =
      /not found|not supported|unknown name|invalid|no longer available|not available|unavailable|deprecated|retired|removed|use .*model|does not exist/i.test(errText) ||
      (state.model && errText.includes(state.model));
    if (modelProblem) {
      setLoaderSub("Finding an available model…");
      const models = (await discoverModels().catch(() => [])).filter((m) => m !== state.model);
      if (models.length) {
        setModel(models[0]);
        setLoaderSub(`Using ${models[0]}…`);
        res = await run(state.model);
      }
    }
  }

  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try { msg = (await res.json())?.error?.message || msg; } catch {}
    if (res.status === 400 && /api key/i.test(msg)) msg = "That API key was rejected. Check it in Settings.";
    if (res.status === 429) msg = "Rate limit hit. Wait a moment and try again.";
    throw new Error(msg);
  }

  const data = await res.json();
  const cand = data.candidates?.[0];
  const finish = cand?.finishReason;
  const text = cand?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "";
  if (!text) {
    if (finish === "SAFETY" || data.promptFeedback?.blockReason) {
      throw new Error("The model declined to answer for this image. Try another photo.");
    }
    throw new Error("Empty response from the model.");
  }
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error("Could not parse the model's response.");
  }
}

async function discoverModels() {
  const url = `${API_BASE}/models?key=${encodeURIComponent(state.apiKey)}&pageSize=1000`;
  const res = await fetch(url);
  if (!res.ok) {
    let msg = `Could not list models (${res.status})`;
    try { msg = (await res.json())?.error?.message || msg; } catch {}
    throw new Error(msg);
  }
  const data = await res.json();
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => (m.name || "").replace(/^models\//, ""))
    .filter((n) => /gemini/i.test(n) && !/embedding|aqa|image|imagen|nano|audio|-tts|-live|veo/i.test(n) && !RETIRED_MODEL_RE.test(n));

  // Prefer flash (fast, cheap, multimodal), then higher version numbers.
  const score = (n) => {
    let s = 0;
    if (/flash/i.test(n)) s += 100;
    if (/pro/i.test(n)) s += 40;
    const ver = parseFloat((n.match(/(\d+\.\d+)/) || [])[1] || "0");
    s += ver * 10;
    if (/latest/i.test(n)) s += 5;
    if (/-\d{3,}$/.test(n)) s -= 3; // dated snapshots slightly lower
    if (/lite/i.test(n)) s -= 2;
    return s;
  };
  return [...new Set(names)].sort((a, b) => score(b) - score(a));
}

/* ----------------------------- setters ----------------------------- */
function setApiKey(k) { state.apiKey = k.trim(); store.set(KEYS.apiKey, state.apiKey); }
function setModel(m) { state.model = m; store.set(KEYS.model, m); }

/* =====================================================================
 * Image processing — downscale + encode to base64 JPEG
 * ===================================================================*/
function fileToImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read that image.")); };
    img.src = url;
  });
}

function drawToBase64(source, w, h, maxDim = 1024, quality = 0.85) {
  const canvas = $("#work-canvas");
  const scale = Math.min(1, maxDim / Math.max(w, h));
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL("image/jpeg", quality);
  return { dataUrl, base64: dataUrl.split(",")[1], mime: "image/jpeg" };
}

async function fileToCapture(file) {
  const img = await fileToImage(file);
  return drawToBase64(img, img.naturalWidth, img.naturalHeight);
}

function setCaptured({ dataUrl, base64, mime }) {
  state.camera.capturedBase64 = base64;
  state.camera.capturedMime = mime;
  state.lastPhoto = dataUrl;
  try { sessionStorage.setItem("fs.lastPhoto", dataUrl); } catch {}
}

/* =====================================================================
 * Analysis flows
 * ===================================================================*/
async function analyzeCurrentPhoto() {
  if (!hasKey()) { toast("Add your API key in Settings first"); location.hash = "#settings"; return; }
  if (!state.camera.capturedBase64) { toast("Capture or choose a photo first"); return; }
  showLoader("Analysing your food…", "Spotting ingredients");
  try {
    const parts = [
      { text: VISION_PROMPT },
      { inline_data: { mime_type: state.camera.capturedMime, data: state.camera.capturedBase64 } },
    ];
    setLoaderSub("Cooking up recipes…");
    const result = await geminiGenerate(parts, VISION_SCHEMA, 0.5);
    const ingredients = Array.isArray(result.ingredients) ? result.ingredients : [];
    const recipes = normalizeRecipes(result.recipes);
    if (!ingredients.length && !recipes.length) {
      hideLoader();
      toast("No food found in that photo — try again");
      return;
    }
    state.ingredients = ingredients;
    state.recipes = recipes;
    store.set(KEYS.lastIngredients, ingredients);
    store.set(KEYS.lastRecipes, recipes);
    rebuildCache();
    hideLoader();
    location.hash = "#recipes";
    toast(`Found ${ingredients.length} ingredient${ingredients.length === 1 ? "" : "s"}`);
  } catch (e) {
    hideLoader();
    handleApiError(e);
  }
}

async function recipesFromPantry() {
  if (!hasKey()) { toast("Add your API key in Settings first"); location.hash = "#settings"; return; }
  const names = state.pantry.map((p) => p.name).filter(Boolean);
  if (!names.length) { toast("Your pantry is empty — scan some food first"); return; }
  showLoader("Finding recipes…", `Using ${names.length} pantry items`);
  try {
    const result = await geminiGenerate([{ text: recipesTextPrompt(names) }], RECIPES_ONLY_SCHEMA, 0.6);
    const recipes = normalizeRecipes(result.recipes);
    if (!recipes.length) { hideLoader(); toast("No recipes came back — try again"); return; }
    state.recipes = recipes;
    store.set(KEYS.lastRecipes, recipes);
    rebuildCache();
    hideLoader();
    location.hash = "#recipes";
  } catch (e) {
    hideLoader();
    handleApiError(e);
  }
}

function handleApiError(e) {
  if (e.message === "NO_KEY") { toast("Add your API key in Settings first"); location.hash = "#settings"; return; }
  console.error(e);
  toast(e.message || "Something went wrong");
}

function normalizeRecipes(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map((r) => ({
    title: r.title || "Untitled recipe",
    description: r.description || "",
    minutes: Number(r.minutes) || null,
    difficulty: r.difficulty || "",
    servings: Number(r.servings) || null,
    calories: Number(r.calories) || null,
    matchPercent: Number.isFinite(+r.matchPercent) ? +r.matchPercent : null,
    usesExpiring: Array.isArray(r.usesExpiring) ? r.usesExpiring : [],
    ingredients: Array.isArray(r.ingredients) ? r.ingredients.map((i) => ({ item: i.item || String(i), have: !!i.have })) : [],
    steps: Array.isArray(r.steps) ? r.steps : [],
    tags: Array.isArray(r.tags) ? r.tags : [],
  }));
}

/* =====================================================================
 * Recipe cache + saved/pantry persistence
 * ===================================================================*/
const RECIPE_CACHE = new Map();
function rebuildCache() {
  RECIPE_CACHE.clear();
  state.recipes.forEach((r, i) => RECIPE_CACHE.set(`last-${i}`, r));
  state.saved.forEach((r) => RECIPE_CACHE.set(`saved-${r._id}`, r));
}
function getRecipe(id) { return RECIPE_CACHE.get(id); }

function isSaved(recipe) {
  return state.saved.some((r) => r.title === recipe.title);
}
function toggleSave(recipe) {
  const idx = state.saved.findIndex((r) => r.title === recipe.title);
  if (idx >= 0) {
    state.saved.splice(idx, 1);
    toast("Removed from saved");
  } else {
    state.saved.push({ ...recipe, _id: uid() });
    toast("Saved");
  }
  store.set(KEYS.saved, state.saved);
  rebuildCache();
  refreshSavings();
}
function uid() { return Math.random().toString(36).slice(2, 9); }

function addIngredientsToPantry(list) {
  const existing = new Map(state.pantry.map((p) => [p.name.toLowerCase(), p]));
  list.forEach((ing) => {
    const key = (ing.name || "").toLowerCase();
    if (!key) return;
    existing.set(key, {
      name: ing.name,
      quantity: ing.quantity || "",
      condition: ing.condition || "",
      daysLeft: Number.isFinite(+ing.daysLeft) ? +ing.daysLeft : null,
      addedAt: Date.now(),
    });
  });
  state.pantry = [...existing.values()].sort((a, b) => (a.daysLeft ?? 99) - (b.daysLeft ?? 99));
  store.set(KEYS.pantry, state.pantry);
  refreshSavings();
}
function removePantryItem(name) {
  state.pantry = state.pantry.filter((p) => p.name !== name);
  store.set(KEYS.pantry, state.pantry);
  refreshSavings();
}

function refreshSavings() {
  const dollars = Math.round(state.pantry.length * 1.5 + state.saved.length * 5);
  const pill = $("#savings-pill");
  if (pill) pill.textContent = `$${dollars}`;
}

/* =====================================================================
 * Camera
 * ===================================================================*/
async function startCamera() {
  const video = $("#cam-video");
  if (!video) return;
  const supported = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  if (!supported || !window.isSecureContext) {
    showCameraFallback(!window.isSecureContext
      ? "Live camera needs a secure context. Use the buttons below, or serve the app over https/localhost."
      : "Live camera isn't available here. Use the buttons below.");
    return;
  }
  stopCamera();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: state.camera.facing }, width: { ideal: 1280 }, height: { ideal: 1280 } },
      audio: false,
    });
    state.camera.stream = stream;
    video.srcObject = stream;
    video.hidden = false;
    await video.play().catch(() => {});
    const fb = $("#cam-fallback"); if (fb) fb.hidden = true;
  } catch (e) {
    showCameraFallback("Camera permission was blocked. You can still pick a photo below.");
  }
}
function stopCamera() {
  if (state.camera.stream) {
    state.camera.stream.getTracks().forEach((t) => t.stop());
    state.camera.stream = null;
  }
}
function showCameraFallback(msg) {
  const fb = $("#cam-fallback");
  const video = $("#cam-video");
  if (video) video.hidden = true;
  if (fb) { fb.hidden = false; const m = $("#cam-fallback-msg"); if (m) m.textContent = msg; }
}
function captureFromVideo() {
  const video = $("#cam-video");
  if (!video || !video.videoWidth) { toast("Camera not ready yet"); return; }
  const cap = drawToBase64(video, video.videoWidth, video.videoHeight);
  setCaptured(cap);
  flash();
  renderScan(); // re-render into "review" state
}
function flash() {
  const f = document.createElement("div");
  f.className = "fixed inset-0 z-50 bg-white pointer-events-none transition-opacity duration-200";
  document.body.appendChild(f);
  requestAnimationFrame(() => { f.style.opacity = "0"; setTimeout(() => f.remove(), 220); });
}

/* =====================================================================
 * Views
 * ===================================================================*/
function freshnessColor(daysLeft) {
  if (daysLeft == null) return { chip: "bg-surface-container text-primary", dot: "bg-primary", label: "Fresh" };
  if (daysLeft <= 1) return { chip: "bg-secondary-fixed text-on-secondary-fixed-variant", dot: "bg-secondary-container", label: daysLeft <= 0 ? "Use today" : "1 day left" };
  if (daysLeft <= 3) return { chip: "bg-secondary-fixed text-on-secondary-fixed-variant", dot: "bg-secondary-container", label: `${daysLeft} days left` };
  return { chip: "bg-surface-container text-primary", dot: "bg-primary", label: `${daysLeft} days left` };
}

function renderHome() {
  const r = state.recipes[0];
  const urgent = [...state.pantry].sort((a, b) => (a.daysLeft ?? 99) - (b.daysLeft ?? 99)).slice(0, 6);
  const dollars = Math.round(state.pantry.length * 1.5 + state.saved.length * 5);
  const meals = state.saved.length + state.recipes.length;

  outlet.innerHTML = `
  <div class="px-4 pt-4 space-y-5 fade-up">
    <section class="flex items-center justify-between">
      <div>
        <p class="text-xs text-on-surface-variant">${esc(greeting())}</p>
        <h1 class="text-2xl font-extrabold tracking-tight">Zero-Waste Hub</h1>
      </div>
      <div class="flex items-center gap-1.5 rounded-xl border border-outline-variant/30 bg-surface-container-lowest px-3 py-1.5 card-shadow">
        ${icon("nest_eco_leaf", "fill text-primary text-[18px]")}
        <span class="text-xs font-bold text-primary">Eco saver</span>
      </div>
    </section>

    <section class="rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-4 card-shadow">
      <div class="mb-3 flex items-center justify-between">
        <div class="flex items-center gap-2">${icon("savings", "fill text-primary")}<span class="text-sm font-semibold">Your impact</span></div>
      </div>
      <div class="grid grid-cols-3 gap-2">
        <div class="rounded-xl bg-surface-container-low p-3"><span class="block text-[11px] text-on-surface-variant">Tracked</span><span class="text-2xl font-extrabold text-primary">${state.pantry.length}</span><span class="block text-[11px] text-on-surface-variant">items</span></div>
        <div class="rounded-xl bg-surface-container-low p-3"><span class="block text-[11px] text-on-surface-variant">Saved</span><span class="text-2xl font-extrabold text-primary">$${dollars}</span><span class="block text-[11px] text-on-surface-variant">est.</span></div>
        <div class="rounded-xl bg-surface-container-low p-3"><span class="block text-[11px] text-on-surface-variant">Recipes</span><span class="text-2xl font-extrabold text-primary">${meals}</span><span class="block text-[11px] text-on-surface-variant">ideas</span></div>
      </div>
    </section>

    <section class="grid grid-cols-3 gap-2.5">
      <button data-nav="scan" class="col-span-1 flex flex-col items-center gap-1 rounded-2xl bg-primary p-3 text-on-primary float-shadow active:scale-95 transition">
        <span class="flex h-10 w-10 items-center justify-center rounded-full bg-white/20">${icon("photo_camera", "text-[22px]")}</span>
        <span class="text-[11px] font-semibold leading-tight text-center">Scan food</span>
      </button>
      <button id="home-pantry-recipes" class="col-span-1 flex flex-col items-center gap-1 rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-3 card-shadow active:scale-95 transition">
        <span class="flex h-10 w-10 items-center justify-center rounded-full bg-surface-container text-primary">${icon("auto_awesome", "text-[22px]")}</span>
        <span class="text-[11px] font-semibold leading-tight text-center">Recipes from pantry</span>
      </button>
      <button data-nav="recipes" class="col-span-1 flex flex-col items-center gap-1 rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-3 card-shadow active:scale-95 transition">
        <span class="flex h-10 w-10 items-center justify-center rounded-full bg-secondary-fixed text-secondary">${icon("menu_book", "text-[22px]")}</span>
        <span class="text-[11px] font-semibold leading-tight text-center">Browse recipes</span>
      </button>
    </section>

    ${urgent.length ? `
    <section class="space-y-2">
      <div class="flex items-center gap-1.5">
        <span class="h-2.5 w-2.5 rounded-full bg-secondary-container"></span>
        <h2 class="text-lg font-bold">Eat soon</h2>
        <span class="rounded-full bg-secondary-fixed px-2 py-0.5 text-[11px] font-bold text-on-secondary-fixed-variant">${urgent.length}</span>
      </div>
      <div class="no-scrollbar -mx-4 flex gap-3 overflow-x-auto px-4 pb-1">
        ${urgent.map(pantryMiniCard).join("")}
      </div>
    </section>` : `
    <section class="rounded-2xl border border-dashed border-outline-variant bg-surface-container-lowest p-6 text-center">
      ${icon("grocery", "text-[34px] text-primary")}
      <p class="mt-2 font-bold">Nothing tracked yet</p>
      <p class="mt-1 text-sm text-on-surface-variant">Scan your fridge or counter and FreshSave will tell you what to cook before it spoils.</p>
      <button data-nav="scan" class="mt-4 inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 font-semibold text-on-primary active:scale-95 transition">${icon("photo_camera", "text-[18px]")} Scan food</button>
    </section>`}

    ${r ? `
    <section class="space-y-2">
      <h2 class="text-lg font-bold">Cook tonight</h2>
      <button class="recipe-open w-full overflow-hidden rounded-2xl border border-outline-variant/30 bg-surface-container-lowest text-left card-shadow active:scale-[.99] transition" data-id="last-0">
        <div class="relative h-28 ${heroGradient(0)} flex items-end p-4">
          <div class="absolute right-3 top-3 rounded-full bg-white/90 px-2.5 py-1 text-[11px] font-bold text-primary">${r.matchPercent != null ? r.matchPercent + "% match" : "Pantry match"}</div>
          <h3 class="text-lg font-extrabold text-white drop-shadow">${esc(r.title)}</h3>
        </div>
        <div class="flex items-center justify-between p-4">
          <div class="flex items-center gap-3 text-sm text-on-surface-variant">
            ${r.minutes ? `<span class="flex items-center gap-1">${icon("timer", "text-[16px] text-primary")}${r.minutes} min</span>` : ""}
            ${r.calories ? `<span class="flex items-center gap-1">${icon("local_fire_department", "text-[16px] text-primary")}${r.calories} kcal</span>` : ""}
          </div>
          <span class="flex items-center gap-1 font-semibold text-primary">Cook ${icon("arrow_forward", "text-[16px]")}</span>
        </div>
      </button>
    </section>` : ""}
  </div>`;
}

function pantryMiniCard(p) {
  const f = freshnessColor(p.daysLeft);
  return `
  <div class="flex min-w-[180px] max-w-[180px] flex-col justify-between rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-3 card-shadow">
    <div class="flex items-start justify-between">
      <span class="flex h-9 w-9 items-center justify-center rounded-lg bg-surface-container text-primary">${icon("nutrition", "text-[20px]")}</span>
      <span class="rounded-full ${f.chip} px-2 py-0.5 text-[11px] font-bold">${esc(f.label)}</span>
    </div>
    <div class="mt-2">
      <h3 class="truncate font-bold leading-tight">${esc(p.name)}</h3>
      <p class="text-xs text-on-surface-variant">${esc(p.quantity || p.condition || "In pantry")}</p>
    </div>
  </div>`;
}

function renderScan() {
  const reviewing = !!state.camera.capturedBase64 && !!state.lastPhoto;
  outlet.innerHTML = `
  <div class="px-4 pt-4 fade-up">
    <div class="mb-3 text-center">
      <h1 class="text-xl font-extrabold">Scan your food</h1>
      <p class="text-sm text-on-surface-variant">Point at your ingredients, fridge, or counter.</p>
    </div>

    <div class="relative overflow-hidden rounded-3xl bg-inverse-surface" style="aspect-ratio:3/4;">
      ${reviewing ? `
        <img src="${esc(state.lastPhoto)}" alt="Captured food" class="h-full w-full object-cover" />
        <div class="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent p-4">
          <p class="text-center text-sm font-semibold text-white">Looks good? Analyse it to get recipes.</p>
        </div>
      ` : `
        <video id="cam-video" playsinline muted class="h-full w-full object-cover" hidden></video>
        <div class="laser-line pointer-events-none absolute left-6 right-6 h-0.5 bg-gradient-to-r from-transparent via-primary-fixed to-transparent shadow-[0_0_12px_#62df7d]"></div>
        <div class="pointer-events-none absolute inset-0 flex items-center justify-center opacity-50">
          <div class="flex h-28 w-28 items-center justify-center rounded-3xl border border-white/40">${icon("filter_center_focus", "text-white text-[26px]")}</div>
        </div>
        <div class="absolute left-3 top-3 flex items-center gap-1.5 rounded-full bg-black/50 px-3 py-1 text-primary-fixed backdrop-blur">
          <span class="h-1.5 w-1.5 rounded-full bg-primary-fixed-dim"></span>
          <span class="text-[11px] font-bold uppercase tracking-wider">Vision ready</span>
        </div>
        <div id="cam-fallback" class="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-inverse-surface p-6 text-center" hidden>
          ${icon("photo_camera", "text-white/80 text-[40px]")}
          <p id="cam-fallback-msg" class="text-sm text-white/80"></p>
        </div>
      `}
    </div>

    <!-- controls -->
    <div class="mt-5 flex items-center justify-around">
      ${reviewing ? `
        <button id="retake-btn" class="flex flex-col items-center gap-1 text-on-surface-variant active:scale-95 transition">
          <span class="flex h-12 w-12 items-center justify-center rounded-full border border-outline-variant bg-surface-container-lowest">${icon("refresh", "text-[22px]")}</span>
          <span class="text-[11px] font-semibold">Retake</span>
        </button>
        <button id="analyse-btn" class="flex items-center gap-2 rounded-full bg-primary px-7 py-4 font-bold text-on-primary float-shadow active:scale-95 transition">
          ${icon("auto_awesome", "text-[22px]")} Get recipes
        </button>
        <button id="gallery-btn2" class="flex flex-col items-center gap-1 text-on-surface-variant active:scale-95 transition">
          <span class="flex h-12 w-12 items-center justify-center rounded-full border border-outline-variant bg-surface-container-lowest">${icon("photo_library", "text-[22px]")}</span>
          <span class="text-[11px] font-semibold">Gallery</span>
        </button>
      ` : `
        <button id="gallery-btn" class="flex flex-col items-center gap-1 text-on-surface-variant active:scale-95 transition">
          <span class="flex h-12 w-12 items-center justify-center rounded-full border border-outline-variant bg-surface-container-lowest">${icon("photo_library", "text-[22px]")}</span>
          <span class="text-[11px] font-semibold">Gallery</span>
        </button>
        <button id="shutter-btn" class="relative flex h-20 w-20 items-center justify-center rounded-full border-4 border-primary bg-surface-container-lowest active:scale-90 transition">
          <span class="flex h-14 w-14 items-center justify-center rounded-full bg-primary text-on-primary">${icon("photo_camera", "fill text-[28px]")}</span>
        </button>
        <button id="flip-btn" class="flex flex-col items-center gap-1 text-on-surface-variant active:scale-95 transition">
          <span class="flex h-12 w-12 items-center justify-center rounded-full border border-outline-variant bg-surface-container-lowest">${icon("cameraswitch", "text-[22px]")}</span>
          <span class="text-[11px] font-semibold">Flip</span>
        </button>
      `}
    </div>

    ${!hasKey() ? `
    <div class="mt-5 flex items-start gap-2 rounded-xl border border-secondary-container/40 bg-secondary-fixed/50 p-3 text-sm">
      ${icon("key", "text-secondary text-[20px]")}
      <div>Add a free Google Gemini API key to turn photos into recipes. <button data-nav="settings" class="font-bold text-primary underline">Open Settings</button></div>
    </div>` : ""}
  </div>`;

  // Wire up
  if (reviewing) {
    $("#retake-btn").onclick = () => { state.camera.capturedBase64 = ""; state.lastPhoto = ""; sessionStorage.removeItem("fs.lastPhoto"); renderScan(); };
    $("#analyse-btn").onclick = analyzeCurrentPhoto;
    $("#gallery-btn2").onclick = () => $("#file-input").click();
  } else {
    $("#shutter-btn").onclick = captureFromVideo;
    $("#gallery-btn").onclick = () => $("#file-input").click();
    $("#flip-btn").onclick = () => { state.camera.facing = state.camera.facing === "environment" ? "user" : "environment"; startCamera(); };
    startCamera();
  }
}

function heroGradient(i) {
  const grads = [
    "bg-gradient-to-br from-primary to-tertiary",
    "bg-gradient-to-br from-secondary-container to-secondary",
    "bg-gradient-to-br from-tertiary-container to-primary",
    "bg-gradient-to-br from-primary-container to-tertiary-container",
    "bg-gradient-to-br from-secondary to-primary",
  ];
  return grads[i % grads.length];
}

function renderRecipes() {
  const ings = state.ingredients;
  const recipes = state.recipes;
  const saved = state.saved;

  outlet.innerHTML = `
  <div class="px-4 pt-4 space-y-4 fade-up">
    <div class="flex items-center justify-between">
      <h1 class="text-2xl font-extrabold tracking-tight">Recipes</h1>
      ${recipes.length ? `<span class="text-sm font-bold text-primary">${recipes.length} ideas</span>` : ""}
    </div>

    ${ings.length ? `
    <div class="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4 pb-1">
      ${ings.map((i) => {
        const f = freshnessColor(i.daysLeft);
        return `<span class="flex shrink-0 items-center gap-1.5 rounded-full border border-outline-variant/40 bg-surface-container-lowest px-3 py-1.5 text-sm font-semibold card-shadow"><span class="h-2 w-2 rounded-full ${f.dot}"></span>${esc(i.name)}${i.daysLeft != null ? `<span class="text-[11px] text-on-surface-variant">· ${i.daysLeft}d</span>` : ""}</span>`;
      }).join("")}
      <button id="add-detected" class="flex shrink-0 items-center gap-1 rounded-full bg-primary px-3 py-1.5 text-sm font-semibold text-on-primary active:scale-95 transition">${icon("add", "text-[16px]")} Pantry</button>
    </div>` : ""}

    ${recipes.length ? `
      <div class="space-y-4">
        ${recipes.map((r, i) => recipeCard(r, `last-${i}`, i)).join("")}
      </div>` : `
      <div class="rounded-2xl border border-dashed border-outline-variant bg-surface-container-lowest p-8 text-center">
        ${icon("skillet", "text-[40px] text-primary")}
        <p class="mt-3 font-bold">No recipes yet</p>
        <p class="mt-1 text-sm text-on-surface-variant">Snap a photo of your ingredients and FreshSave will suggest things to cook.</p>
        <button data-nav="scan" class="mt-4 inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 font-semibold text-on-primary active:scale-95 transition">${icon("photo_camera", "text-[18px]")} Scan food</button>
      </div>`}

    ${saved.length ? `
      <div class="pt-2">
        <h2 class="mb-2 text-lg font-bold">Saved</h2>
        <div class="space-y-4">${saved.map((r) => recipeCard(r, `saved-${r._id}`, 0)).join("")}</div>
      </div>` : ""}
  </div>`;

  const add = $("#add-detected");
  if (add) add.onclick = () => { addIngredientsToPantry(state.ingredients); toast("Added to pantry"); };
}

function recipeCard(r, id, i) {
  const expiring = r.usesExpiring && r.usesExpiring.length;
  return `
  <article class="overflow-hidden rounded-2xl border border-outline-variant/30 bg-surface-container-lowest card-shadow">
    <button class="recipe-open block w-full text-left" data-id="${id}">
      <div class="relative h-24 ${heroGradient(i)} flex items-end p-4">
        ${r.matchPercent != null ? `<span class="absolute left-3 top-3 flex items-center gap-1 rounded-full bg-white/90 px-2.5 py-1 text-[11px] font-bold text-primary">${icon("check_circle", "fill text-[13px]")}${r.matchPercent}% match</span>` : ""}
        ${r.minutes ? `<span class="absolute right-3 top-3 rounded-full bg-black/40 px-2 py-1 text-[11px] font-semibold text-white backdrop-blur">${icon("schedule", "text-[12px]")} ${r.minutes} min</span>` : ""}
        <h3 class="text-lg font-extrabold leading-tight text-white drop-shadow">${esc(r.title)}</h3>
      </div>
    </button>
    <div class="space-y-2 p-4">
      <p class="text-sm text-on-surface-variant">${esc(r.description)}</p>
      ${expiring ? `
      <div class="flex items-start gap-2 rounded-xl border border-secondary-fixed-dim/50 bg-secondary-fixed/40 p-2.5 text-sm">
        ${icon("priority_high", "text-secondary text-[18px]")}
        <span class="text-on-secondary-fixed-variant">Rescues <strong class="font-bold">${esc(r.usesExpiring.join(", "))}</strong></span>
      </div>` : ""}
      <div class="flex items-center justify-between border-t border-outline-variant/20 pt-2">
        <div class="flex items-center gap-3 text-xs font-semibold text-on-surface-variant">
          ${r.calories ? `<span class="flex items-center gap-1">${icon("local_fire_department", "text-[15px] text-primary")}${r.calories} kcal</span>` : ""}
          ${r.difficulty ? `<span class="flex items-center gap-1">${icon("show_chart", "text-[15px] text-primary")}${esc(r.difficulty)}</span>` : ""}
          ${r.servings ? `<span class="flex items-center gap-1">${icon("restaurant", "text-[15px] text-primary")}${r.servings}</span>` : ""}
        </div>
        <button class="recipe-open flex items-center gap-1 rounded-lg bg-primary px-4 py-2 text-sm font-bold text-on-primary active:scale-95 transition" data-id="${id}">${icon("local_dining", "text-[16px]")} Cook</button>
      </div>
    </div>
  </article>`;
}

function renderRecipeDetail(id) {
  const r = getRecipe(id);
  if (!r) { outlet.innerHTML = `<div class="p-8 text-center text-on-surface-variant">Recipe not found. <button data-nav="recipes" class="font-bold text-primary underline">Back to recipes</button></div>`; return; }
  let step = 0;
  const saved = isSaved(r);

  function draw() {
    outlet.innerHTML = `
    <div class="fade-up">
      <div class="relative h-44 ${heroGradient(0)} flex items-end">
        <button id="back-btn" class="absolute left-3 top-3 flex h-10 w-10 items-center justify-center rounded-full bg-black/35 text-white backdrop-blur active:scale-95 transition">${icon("arrow_back", "text-[22px]")}</button>
        <button id="save-btn" class="absolute right-3 top-3 flex h-10 w-10 items-center justify-center rounded-full bg-black/35 text-white backdrop-blur active:scale-95 transition">${icon(saved ? "bookmark" : "bookmark_border", (saved ? "fill " : "") + "text-[22px]")}</button>
        <div class="p-4">
          <h1 class="text-2xl font-extrabold leading-tight text-white drop-shadow">${esc(r.title)}</h1>
        </div>
      </div>

      <div class="px-4 pt-4 space-y-5">
        <p class="text-sm text-on-surface-variant">${esc(r.description)}</p>

        <div class="grid grid-cols-4 gap-2 text-center">
          ${metaTile("timer", r.minutes ? r.minutes + "m" : "—", "Time")}
          ${metaTile("local_fire_department", r.calories ? r.calories : "—", "kcal")}
          ${metaTile("restaurant", r.servings ? r.servings : "—", "Serves")}
          ${metaTile("show_chart", r.difficulty || "—", "Level")}
        </div>

        <section>
          <h2 class="mb-2 text-lg font-bold">Ingredients</h2>
          <ul class="space-y-1.5">
            ${r.ingredients.map((i) => `
              <li class="flex items-center gap-2 rounded-xl border border-outline-variant/30 bg-surface-container-lowest px-3 py-2.5">
                ${icon(i.have ? "check_circle" : "add_shopping_cart", (i.have ? "fill text-primary" : "text-secondary") + " text-[20px]")}
                <span class="flex-1 text-sm ${i.have ? "" : "text-on-surface-variant"}">${esc(i.item)}</span>
                ${i.have ? `<span class="text-[11px] font-bold text-primary">Have</span>` : `<span class="text-[11px] font-bold text-secondary">Need</span>`}
              </li>`).join("")}
          </ul>
        </section>

        <section>
          <div class="mb-2 flex items-center justify-between">
            <h2 class="text-lg font-bold">Method</h2>
            <span class="text-sm font-semibold text-on-surface-variant">Step ${step + 1} / ${r.steps.length}</span>
          </div>
          <div class="rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-4 card-shadow">
            <div class="flex items-start gap-3">
              <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-bold text-on-primary">${step + 1}</span>
              <p class="pt-1 text-[15px] leading-relaxed">${esc(r.steps[step] || "—")}</p>
            </div>
            <div class="mt-4 flex gap-2">
              <button id="prev-step" class="flex h-11 w-1/3 items-center justify-center gap-1 rounded-xl border border-outline-variant/40 font-semibold active:scale-95 transition ${step === 0 ? "opacity-40" : ""}">${icon("arrow_back", "text-[18px]")} Prev</button>
              <button id="next-step" class="flex h-11 w-2/3 items-center justify-center gap-1 rounded-xl bg-primary font-semibold text-on-primary active:scale-95 transition">${step >= r.steps.length - 1 ? "Finish" : "Next step"} ${icon(step >= r.steps.length - 1 ? "check" : "arrow_forward", "text-[18px]")}</button>
            </div>
          </div>
          <ol class="mt-3 space-y-1.5">
            ${r.steps.map((s, idx) => `<li class="flex gap-2 text-sm ${idx === step ? "font-semibold text-on-surface" : "text-on-surface-variant"}"><span class="text-primary">${idx + 1}.</span><span>${esc(s)}</span></li>`).join("")}
          </ol>
        </section>

        ${r.tags && r.tags.length ? `<div class="flex flex-wrap gap-2 pb-2">${r.tags.map((t) => `<span class="rounded-full bg-surface-container px-3 py-1 text-xs font-semibold text-primary">#${esc(t)}</span>`).join("")}</div>` : ""}
      </div>
    </div>`;

    $("#back-btn").onclick = () => history.back();
    $("#save-btn").onclick = () => { toggleSave(r); renderRecipeDetail(id); };
    $("#prev-step").onclick = () => { if (step > 0) { step--; draw(); } };
    $("#next-step").onclick = () => { if (step < r.steps.length - 1) { step++; draw(); } else { toast("Enjoy your meal! 🍽️"); if (!isSaved(r)) toggleSave(r); } };
  }
  draw();
}
function metaTile(ic, val, label) {
  return `<div class="rounded-xl bg-surface-container-low p-2.5">${icon(ic, "text-primary text-[20px]")}<div class="mt-0.5 text-sm font-extrabold leading-none">${esc(val)}</div><div class="text-[11px] text-on-surface-variant">${esc(label)}</div></div>`;
}

function renderPantry() {
  const items = state.pantry;
  outlet.innerHTML = `
  <div class="px-4 pt-4 space-y-4 fade-up">
    <div class="flex items-center justify-between">
      <h1 class="text-2xl font-extrabold tracking-tight">Pantry</h1>
      <span class="text-sm font-bold text-primary">${items.length} item${items.length === 1 ? "" : "s"}</span>
    </div>

    ${items.length ? `
      <button id="pantry-cook" class="flex w-full items-center justify-center gap-2 rounded-2xl bg-primary px-5 py-3.5 font-bold text-on-primary float-shadow active:scale-95 transition">${icon("auto_awesome", "text-[20px]")} Find recipes from my pantry</button>
      <ul class="space-y-2">
        ${items.map((p) => {
          const f = freshnessColor(p.daysLeft);
          return `
          <li class="flex items-center gap-3 rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-3 card-shadow">
            <span class="flex h-11 w-11 items-center justify-center rounded-xl bg-surface-container text-primary">${icon("nutrition", "text-[22px]")}</span>
            <div class="min-w-0 flex-1">
              <h3 class="truncate font-bold leading-tight">${esc(p.name)}</h3>
              <p class="text-xs text-on-surface-variant">${esc([p.quantity, p.condition].filter(Boolean).join(" · ") || "In pantry")}</p>
            </div>
            <span class="rounded-full ${f.chip} px-2.5 py-1 text-[11px] font-bold">${esc(f.label)}</span>
            <button class="pantry-del flex h-9 w-9 items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-low active:scale-95 transition" data-name="${esc(p.name)}">${icon("delete", "text-[20px]")}</button>
          </li>`;
        }).join("")}
      </ul>
      <button id="pantry-clear" class="w-full py-2 text-sm font-semibold text-error">Clear pantry</button>
    ` : `
      <div class="rounded-2xl border border-dashed border-outline-variant bg-surface-container-lowest p-8 text-center">
        ${icon("inventory_2", "text-[40px] text-primary")}
        <p class="mt-3 font-bold">Your pantry is empty</p>
        <p class="mt-1 text-sm text-on-surface-variant">Scan food and tap “Pantry” on the results to stock it here. Then get recipes any time without a photo.</p>
        <button data-nav="scan" class="mt-4 inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 font-semibold text-on-primary active:scale-95 transition">${icon("photo_camera", "text-[18px]")} Scan food</button>
      </div>`}
  </div>`;

  const cook = $("#pantry-cook"); if (cook) cook.onclick = recipesFromPantry;
  const clear = $("#pantry-clear"); if (clear) clear.onclick = () => { if (confirm("Clear all pantry items?")) { state.pantry = []; store.set(KEYS.pantry, []); refreshSavings(); renderPantry(); } };
  outlet.querySelectorAll(".pantry-del").forEach((b) => (b.onclick = () => { removePantryItem(b.dataset.name); renderPantry(); }));
}

function renderSettings() {
  outlet.innerHTML = `
  <div class="px-4 pt-4 space-y-5 fade-up">
    <h1 class="text-2xl font-extrabold tracking-tight">Settings</h1>

    <section class="space-y-3 rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-4 card-shadow">
      <div class="flex items-center gap-2">${icon("key", "text-primary")}<h2 class="font-bold">Gemini API key</h2></div>
      <p class="text-sm text-on-surface-variant">Your photos are sent straight from this device to Google's Gemini API. The key is stored only in this browser.</p>
      <div class="relative">
        <input id="key-input" type="password" value="${esc(state.apiKey)}" placeholder="AIza… or AQ.…" class="w-full rounded-xl border border-outline-variant/40 bg-surface px-3 py-2.5 pr-11 text-sm focus:border-primary focus:ring-2 focus:ring-primary/20" />
        <button id="key-reveal" class="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-on-surface-variant hover:bg-surface-container">${icon("visibility", "text-[20px]")}</button>
      </div>
      <div class="flex gap-2">
        <button id="key-save" class="flex-1 rounded-xl bg-primary py-2.5 font-semibold text-on-primary active:scale-95 transition">Save key</button>
        <button id="key-test" class="rounded-xl border border-outline-variant/40 px-4 py-2.5 font-semibold active:scale-95 transition">Test</button>
      </div>
      <a href="https://aistudio.google.com/app/apikey" target="_blank" rel="noopener" class="inline-flex items-center gap-1 text-sm font-semibold text-primary">Get a free key ${icon("open_in_new", "text-[15px]")}</a>
    </section>

    <section class="space-y-3 rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-4 card-shadow">
      <div class="flex items-center gap-2">${icon("neurology", "text-primary")}<h2 class="font-bold">Model</h2></div>
      <div class="flex gap-2">
        <select id="model-select" class="flex-1 rounded-xl border border-outline-variant/40 bg-surface px-3 py-2.5 text-sm focus:border-primary focus:ring-2 focus:ring-primary/20">
          <option value="${esc(state.model)}">${esc(state.model)}</option>
        </select>
        <button id="model-refresh" class="rounded-xl border border-outline-variant/40 px-4 py-2.5 font-semibold active:scale-95 transition">${icon("refresh", "text-[18px]")}</button>
      </div>
      <p class="text-xs text-on-surface-variant">Tap refresh to load the models your key can use. A “flash” model is recommended — fast and multimodal.</p>
    </section>

    <section id="install-section" class="rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-4 card-shadow" hidden>
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">${icon("install_mobile", "text-primary")}<h2 class="font-bold">Install app</h2></div>
        <button id="install-btn" class="rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-on-primary active:scale-95 transition">Install</button>
      </div>
    </section>

    <section class="rounded-2xl border border-outline-variant/30 bg-surface-container-lowest p-4 card-shadow">
      <button id="reset-btn" class="flex items-center gap-2 font-semibold text-error">${icon("delete_forever", "text-[20px]")} Clear all data</button>
    </section>

    <p class="pb-2 text-center text-xs text-on-surface-variant">FreshSave prototype · snap food, cut waste.</p>
  </div>`;

  const keyInput = $("#key-input");
  $("#key-reveal").onclick = () => { keyInput.type = keyInput.type === "password" ? "text" : "password"; };
  $("#key-save").onclick = () => { setApiKey(keyInput.value); toast("Key saved"); };
  $("#key-test").onclick = async () => {
    setApiKey(keyInput.value);
    if (!hasKey()) { toast("Enter a key first"); return; }
    showLoader("Testing key…", "Contacting Gemini");
    try { const m = await discoverModels(); hideLoader(); toast(`Works — ${m.length} models available`); fillModels(m); }
    catch (e) { hideLoader(); toast(e.message || "Key test failed"); }
  };

  $("#model-refresh").onclick = async () => {
    setApiKey(keyInput.value);
    if (!hasKey()) { toast("Enter a key first"); return; }
    showLoader("Loading models…");
    try { const m = await discoverModels(); hideLoader(); fillModels(m); toast(`${m.length} models loaded`); }
    catch (e) { hideLoader(); toast(e.message || "Could not load models"); }
  };
  $("#model-select").onchange = (e) => setModel(e.target.value);

  $("#reset-btn").onclick = () => {
    if (!confirm("Clear API key, pantry, saved recipes and scans?")) return;
    Object.values(KEYS).forEach(store.del);
    sessionStorage.removeItem("fs.lastPhoto");
    Object.assign(state, { apiKey: "", model: DEFAULT_MODEL, ingredients: [], recipes: [], saved: [], pantry: [], lastPhoto: "" });
    rebuildCache(); refreshSavings(); renderSettings(); toast("All data cleared");
  };

  if (state.installPrompt) { $("#install-section").hidden = false; $("#install-btn").onclick = doInstall; }
}
function fillModels(models) {
  const sel = $("#model-select");
  if (!sel) return;
  const list = models.length ? models : [state.model];
  if (!list.includes(state.model)) list.unshift(state.model);
  sel.innerHTML = list.map((m) => `<option value="${esc(m)}" ${m === state.model ? "selected" : ""}>${esc(m)}</option>`).join("");
}

function greeting() {
  const h = new Date().getHours();
  const part = h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  return `${part} · kitchen status`;
}

/* =====================================================================
 * Router
 * ===================================================================*/
function setActiveNav(name) {
  document.querySelectorAll(".nav-btn").forEach((b) => {
    const active = b.dataset.nav === name;
    b.classList.toggle("bg-surface-container", active);
    b.classList.toggle("text-primary", active);
    b.classList.toggle("text-on-surface-variant", !active);
    b.querySelector(".ms")?.classList.toggle("fill", active);
  });
}

function router() {
  const hash = location.hash.replace(/^#/, "") || "home";
  const [route, a, b] = hash.split("/");

  if (route !== "scan") stopCamera();

  outlet.scrollTo?.(0, 0);
  window.scrollTo(0, 0);

  switch (route) {
    case "home": setActiveNav("home"); renderHome(); break;
    case "scan": setActiveNav("scan"); renderScan(); break;
    case "recipes": setActiveNav("recipes"); renderRecipes(); break;
    case "recipe": setActiveNav("recipes"); renderRecipeDetail([a, b].filter(Boolean).join("-")); break;
    case "pantry": setActiveNav("pantry"); renderPantry(); break;
    case "settings": setActiveNav(""); renderSettings(); break;
    default: location.hash = "#home";
  }
}

/* =====================================================================
 * Global event wiring
 * ===================================================================*/
document.addEventListener("click", (e) => {
  const nav = e.target.closest("[data-nav]");
  if (nav) { e.preventDefault(); location.hash = "#" + nav.dataset.nav; return; }
  const open = e.target.closest(".recipe-open");
  if (open) { e.preventDefault(); location.hash = "#recipe/" + open.dataset.id; return; }
});

$("#settings-btn").onclick = () => (location.hash = "#settings");
$("#brand-btn").onclick = () => (location.hash = "#home");

$("#file-input").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  showLoader("Reading photo…");
  try {
    const cap = await fileToCapture(file);
    setCaptured(cap);
    hideLoader();
    if (location.hash.replace("#", "").split("/")[0] !== "scan") location.hash = "#scan";
    else renderScan();
  } catch (err) { hideLoader(); toast(err.message || "Could not read that image"); }
});

window.addEventListener("hashchange", router);
window.addEventListener("beforeunload", stopCamera);

/* PWA install */
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  state.installPrompt = e;
  const sec = $("#install-section");
  if (sec && location.hash.includes("settings")) { sec.hidden = false; $("#install-btn").onclick = doInstall; }
});
async function doInstall() {
  if (!state.installPrompt) return;
  state.installPrompt.prompt();
  await state.installPrompt.userChoice.catch(() => {});
  state.installPrompt = null;
  const sec = $("#install-section"); if (sec) sec.hidden = true;
}

/* Service worker */
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}

/* =====================================================================
 * Boot
 * ===================================================================*/
rebuildCache();
refreshSavings();
if (!location.hash) location.hash = "#home";
router();
