/**
 * CameraAI — app.js
 * Hebrew speed-camera alert PWA for Israeli drivers.
 * No frameworks. Pure Leaflet + Web APIs.
 */

'use strict';

// ─── Constants ────────────────────────────────────────────────────────────────

const LS_KEY_REPORTED      = 'cameraai_reported';
const LS_KEY_PHOTO_HASHES  = 'cameraai_photo_hashes'; // SHA-256 set to detect duplicate reports
const LS_KEY_PENDING       = 'cameraai_pending_queue'; // local backup of unsubmitted reports
const LS_KEY_COMPASS_ASKED = 'cameraai_compass_asked'; // persisted iOS compass permission flag
const ALERT_COOLDOWN_MS    = 120_000;  // 2 minutes per camera
const POLICE_TTL_MS        = 5  * 60 * 60 * 1000; // 5 hours
const MOBILE_CAM_TTL_MS    = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Optional external camera feed URL.
 * Set to a real URL to enable merging with a public/community database.
 * The feed must return a JSON array of camera objects with the same schema
 * plus optional `source` (string) and `verifiedAt` (ISO date string) fields.
 * Leave empty to disable.
 * Example: 'https://example.com/cameras-il.json'
 */
const EXTERNAL_FEED_URL = '';

/** Voice presets with Hebrew phrases. {dist} replaced at runtime. */
const VOICE_PRESETS = {
  calm: {
    pitch: 1.0,
    rate: 0.9,
    phrases: [
      'שימו לב, מצלמה לפניכם',
      'מצלמת מהירות בעוד {dist} מטר',
      'האטו מהירות'
    ]
  },
  police: {
    pitch: 0.8,
    rate: 1.0,
    phrases: [
      'עצור! מצלמה קדימה',
      'מצלמת מהירות בעוד {dist} מטר, האט מיד',
      'בדוק מהירות!'
    ]
  },
  hype: {
    pitch: 1.3,
    rate: 1.2,
    phrases: [
      'יו! מצלמה! האט האט האט!',
      'מצלמה בעוד {dist} מטר בראאא',
      'שמור על עצמך אחי!'
    ]
  }
};

// ─── State ────────────────────────────────────────────────────────────────────

let map;                        // Leaflet map instance
let allCameras = [];            // merged seed + reported cameras
let markers = new Map();        // cameraId → Leaflet marker
let currentPos = null;          // { lat, lng, speed (km/h), accuracy, heading }
let alertCooldowns = new Map(); // cameraId → Date.now() of last alert
let wakeLock = null;            // WakeLockSentinel
let wakeLockEnabled = false;    // user toggle state
let deferredInstallPrompt = null; // PWA install prompt event
let audioCtx = null;            // Web Audio context (lazy)

// User-location layer (Waze-style)
let userMarker = null;          // L.marker with arrow divIcon
let accuracyCircle = null;      // L.circle showing GPS accuracy radius
let followUser = true;          // when true, map pans to track user position
let compassHeading = null;      // degrees from deviceorientation (preferred over GPS heading)
// compassPermissionAsked is persisted in localStorage (LS_KEY_COMPASS_ASKED) so the
// iOS permission dialog is never re-shown after the user already answered it.

// Settings (defaults, overridden from DOM)
let settings = {
  voicePreset: 'calm',       // calm | police | hype
  alertDistance: 200,        // metres
  dynamicDistance: true      // adjust by speed
};

// ─── Initialisation ───────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  initMap();
  loadAllCameras();
  initGPS();
  // Start compass immediately on non-iOS (no permission gate needed)
  if (typeof DeviceOrientationEvent === 'undefined' ||
      typeof DeviceOrientationEvent.requestPermission !== 'function') {
    initCompass();
  }
  bindUI();
  registerServiceWorker();
});

// ─── Map ──────────────────────────────────────────────────────────────────────

function initMap() {
  map = L.map('map', {
    center: [31.5, 34.9],
    zoom: 8,
    zoomControl: true,
    attributionControl: true
  });

  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19
  }).addTo(map);

  // Stop auto-follow when the user drags the map manually
  map.on('dragstart', () => { followUser = false; });
}

/**
 * Returns a Leaflet divIcon with a teardrop SVG pin in the given colour.
 * @param {string} color  CSS colour string
 */
function makeMarkerIcon(color) {
  return L.divIcon({
    className: '',
    html: `<svg width="24" height="36" viewBox="0 0 24 36" xmlns="http://www.w3.org/2000/svg">
      <path d="M12 0C5.4 0 0 5.4 0 12c0 9 12 24 12 24s12-15 12-24C24 5.4 18.6 0 12 0z"
            fill="${color}" stroke="white" stroke-width="1.5"/>
      <circle cx="12" cy="12" r="5" fill="white"/>
    </svg>`,
    iconSize: [24, 36],
    iconAnchor: [12, 36],
    popupAnchor: [0, -36]
  });
}

/** Colour a marker based on its distance from current position (metres). */
function colorForDistance(distMetres) {
  if (distMetres === null || distMetres === undefined) return '#e94560'; // unknown → red
  if (distMetres <= 200)  return '#e94560'; // red — close
  if (distMetres <= 500)  return '#f39c12'; // yellow — medium
  return '#2ecc71';                          // green — far
}

// ─── User Location Marker (Waze-style) ───────────────────────────────────────

/**
 * Build a divIcon arrow that rotates to match the user's heading.
 * @param {number} heading  degrees clockwise from North (0–360), or 0 as fallback
 */
function makeUserIcon(heading) {
  return L.divIcon({
    className: '',
    html: `<div class="user-marker-wrap" style="transform: rotate(${heading}deg)">
      <svg width="36" height="36" viewBox="0 0 36 36" xmlns="http://www.w3.org/2000/svg">
        <!-- Accuracy halo is drawn separately as an L.circle; this is just the arrow -->
        <circle cx="18" cy="18" r="12" fill="#4A90D9" fill-opacity="0.25" stroke="#4A90D9" stroke-width="1.5"/>
        <polygon points="18,4 25,28 18,23 11,28" fill="#4A90D9" stroke="white" stroke-width="1.5" stroke-linejoin="round"/>
        <circle cx="18" cy="18" r="4" fill="white"/>
      </svg>
    </div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18],
    popupAnchor: [0, -18]
  });
}

/** Create or update the user marker and accuracy circle on the map. */
function updateUserMarker(lat, lng, accuracy, heading) {
  // Prefer compass heading (works at 0 km/h); fall back to GPS heading
  const effectiveHeading = (compassHeading !== null) ? compassHeading : heading;
  const latlng = [lat, lng];

  if (!userMarker) {
    userMarker = L.marker(latlng, {
      icon: makeUserIcon(effectiveHeading),
      zIndexOffset: 1000,   // always above camera markers
      interactive: false
    }).addTo(map);

    accuracyCircle = L.circle(latlng, {
      radius: accuracy,
      color: '#4A90D9',
      fillColor: '#4A90D9',
      fillOpacity: 0.08,
      weight: 1
    }).addTo(map);
  } else {
    userMarker.setLatLng(latlng);
    userMarker.setIcon(makeUserIcon(effectiveHeading));
    accuracyCircle.setLatLng(latlng);
    accuracyCircle.setRadius(accuracy);
  }
}

// ─── Compass (deviceorientation) ─────────────────────────────────────────────

/**
 * Attach a deviceorientation listener.
 * Tries deviceorientationabsolute first (Android); falls back to deviceorientation
 * which on iOS gives a webkitCompassHeading property.
 * Must be called after a user gesture on iOS (see requestCompassPermission).
 */
function initCompass() {
  const handler = (e) => {
    let heading = null;

    if (e.webkitCompassHeading != null) {
      // iOS Safari: degrees clockwise from magnetic north
      heading = e.webkitCompassHeading;
    } else if (e.absolute && e.alpha != null) {
      // Android absolute: alpha = rotation around Z axis (counter-clockwise from north)
      heading = (360 - e.alpha) % 360;
    } else if (e.alpha != null) {
      // Non-absolute fallback — less accurate but better than nothing
      heading = (360 - e.alpha) % 360;
    }

    if (heading !== null) {
      compassHeading = heading;
      // Redraw the arrow immediately (no need to wait for next GPS fix)
      if (userMarker) {
        userMarker.setIcon(makeUserIcon(compassHeading));
      }
    }
  };

  // Prefer absolute events (Android); iOS only fires 'deviceorientation'
  if ('ondeviceorientationabsolute' in window) {
    window.addEventListener('deviceorientationabsolute', handler, { passive: true });
  }
  // Always also listen to plain deviceorientation to catch iOS webkitCompassHeading
  window.addEventListener('deviceorientation', handler, { passive: true });
}

/**
 * On iOS 13+ DeviceOrientationEvent requires explicit permission.
 * Call this ONLY from a dedicated "Enable Compass" button in settings.
 * Uses a localStorage flag so the dialog is never shown more than once
 * across page loads — if the user already answered, this is a silent no-op.
 */
async function requestCompassPermission() {
  // Check persisted flag — never re-ask if already answered
  if (localStorage.getItem(LS_KEY_COMPASS_ASKED) === '1') return;
  localStorage.setItem(LS_KEY_COMPASS_ASKED, '1');

  if (typeof DeviceOrientationEvent !== 'undefined' &&
      typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const state = await DeviceOrientationEvent.requestPermission();
      if (state === 'granted') {
        initCompass();
        showToast('מצפן הופעל ✅');
      } else {
        showToast('גישה למצפן נדחתה');
        console.info('[CameraAI] Compass permission denied — using GPS heading');
      }
    } catch (err) {
      console.warn('[CameraAI] Compass permission error:', err);
      showToast('שגיאה בהפעלת המצפן');
    }
  } else {
    // Non-iOS: initCompass() was already called at startup; this is a no-op
    showToast('מצפן פעיל 🧭');
  }
}

// ─── Nearest Camera Info ──────────────────────────────────────────────────────

/**
 * Returns { camera, distM } for the closest camera to currentPos,
 * or null if there are no cameras or no GPS fix.
 */
function nearestCamera() {
  if (!currentPos || allCameras.length === 0) return null;
  let best = null;
  let bestDist = Infinity;
  allCameras.forEach((cam) => {
    const d = haversineMetres(currentPos.lat, currentPos.lng, cam.lat, cam.lng);
    if (d < bestDist) { bestDist = d; best = cam; }
  });
  return best ? { camera: best, distM: bestDist } : null;
}

/**
 * Update the status-bar next-camera distance and ETA spans.
 */
function updateNextCameraDisplay() {
  const distEl = document.getElementById('next-cam-dist');
  const etaEl  = document.getElementById('next-cam-eta');
  if (!distEl || !etaEl) return;

  const nearest = nearestCamera();
  if (!nearest) {
    distEl.textContent = '—';
    etaEl.textContent  = '';
    return;
  }

  const { distM } = nearest;
  const distKm = distM / 1000;

  // Distance label
  if (distKm < 1) {
    distEl.textContent = `${Math.round(distM)} מ'`;
  } else {
    distEl.textContent = `${distKm.toFixed(1)} ק"מ`;
  }

  // ETA label — only meaningful when moving
  const speedKmh = currentPos.speed;
  if (speedKmh >= 5) {
    const etaMin = (distKm / speedKmh) * 60;
    if (etaMin < 1) {
      etaEl.textContent = '< דקה';
    } else {
      etaEl.textContent = `~${Math.round(etaMin)} דק'`;
    }
  } else {
    etaEl.textContent = '';
  }
}


// ─── Camera Loading & External Feed ──────────────────────────────────────────

/**
 * Load cameras from three sources and merge them onto the map:
 *   1. cameras.json  (local seed, always loaded)
 *   2. EXTERNAL_FEED_URL  (optional community/public feed, network only)
 *   3. localStorage  (user-reported + police + mobile-cam markers)
 *
 * External feed objects may carry extra fields:
 *   source     {string}  e.g. "waze-community" or "police-data-il"
 *   verifiedAt {string}  ISO date of last verification
 *
 * Expired entries (those with expiresAt < now) are pruned from localStorage
 * before merging so they never reach the map.
 */
async function loadAllCameras() {
  // 1. Local seed
  let seedCameras = [];
  try {
    const res = await fetch('./cameras.json');
    if (res.ok) seedCameras = await res.json();
  } catch (err) {
    console.warn('[CameraAI] Could not load cameras.json:', err);
  }
  // Stamp seed cameras with source info if not already present
  seedCameras = seedCameras.map(c => ({
    source: 'local-seed',
    verifiedAt: null,
    ...c
  }));

  // 2. External feed (optional, fail-silent)
  let externalCameras = [];
  if (EXTERNAL_FEED_URL) {
    try {
      const res = await fetch(EXTERNAL_FEED_URL);
      if (res.ok) {
        const raw = await res.json();
        if (Array.isArray(raw)) {
          externalCameras = raw.map(c => ({
            source: c.source || 'external-feed',
            verifiedAt: c.verifiedAt || new Date().toISOString(),
            placeholder: false,
            ...c
          }));
          console.info(`[CameraAI] External feed: ${externalCameras.length} cameras`);
        }
      }
    } catch (err) {
      console.warn('[CameraAI] External feed unavailable:', err);
    }
  }

  // 3. User-reported (localStorage), after pruning expired entries
  pruneExpiredCameras();
  const reported = loadReportedFromStorage();

  // 4. Supabase approved cameras (fail-silent — no credentials needed, anon SELECT)
  let approvedCameras = [];
  if (typeof SUPABASE_URL !== 'undefined' && SUPABASE_URL &&
      typeof SUPABASE_ANON_KEY !== 'undefined' && SUPABASE_ANON_KEY) {
    try {
      const url  = `${SUPABASE_URL}/rest/v1/pending_reports?status=eq.approved&select=id,lat,lng,created_at,photo_url`;
      const resp = await fetch(url, {
        headers: {
          'apikey':        SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`
        }
      });
      if (resp.ok) {
        const rows = await resp.json();
        approvedCameras = rows.map(r => ({
          id:         r.id,
          lat:        r.lat,
          lng:        r.lng,
          type:       'מצלמת משתמש',
          description:`אושר ע"י מנהל — ${new Date(r.created_at).toLocaleDateString('he-IL')}`,
          placeholder: false,
          source:     'supabase-approved',
          verifiedAt: r.created_at,
          photoUrl:   r.photo_url || null
        }));
        console.info(`[CameraAI] Supabase approved: ${approvedCameras.length} cameras`);
      }
    } catch (err) {
      console.warn('[CameraAI] Supabase approved feed unavailable:', err);
    }
  }

  // Merge: seed → external → Supabase approved → reported
  // Later sources override earlier ones for the same id.
  const byId = new Map();
  seedCameras.forEach(c => byId.set(c.id, c));
  externalCameras.forEach(c => byId.set(c.id, c));
  approvedCameras.forEach(c => byId.set(c.id, c));
  reported.forEach(c => byId.set(c.id, c));         // local reports always win

  allCameras = Array.from(byId.values());
  allCameras.forEach(addCameraMarker);
}

/**
 * Remove entries from localStorage whose expiresAt timestamp has passed.
 * Cleans up police / mobile-cam markers without requiring a page reload.
 */
function pruneExpiredCameras() {
  const now = Date.now();
  const stored = loadReportedFromStorage();
  const live = stored.filter(c => !c.expiresAt || c.expiresAt > now);
  if (live.length !== stored.length) {
    saveReportedToStorage(live);
    // Also remove any already-placed markers for expired entries
    stored
      .filter(c => c.expiresAt && c.expiresAt <= now)
      .forEach(c => {
        const entry = markers.get(c.id);
        if (entry) { map.removeLayer(entry.marker); markers.delete(c.id); }
      });
  }
}

// Throttle: prune at most once per minute during GPS ticks
let _lastPrune = 0;
function maybePruneExpired() {
  const now = Date.now();
  if (now - _lastPrune > 60_000) { _lastPrune = now; pruneExpiredCameras(); }
}

function loadReportedFromStorage() {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY_REPORTED) || '[]');
  } catch {
    return [];
  }
}

function saveReportedToStorage(reported) {
  localStorage.setItem(LS_KEY_REPORTED, JSON.stringify(reported));
}

/**
 * Pick a pin colour by camera type, falling back to distance-based colouring
 * for ordinary fixed cameras.
 */
function iconColorForCamera(camera, distMetres) {
  switch (camera.type) {
    case 'משטרה':              return '#1a3a8f'; // dark blue
    case 'מצלמה ניידת':       return '#e67e22'; // orange
    case 'מצלמת משתמש':       return '#9b59b6'; // purple
    default:                   return colorForDistance(distMetres);
  }
}

/** Add a single camera to the map. */
function addCameraMarker(camera) {
  const dist = currentPos
    ? haversineMetres(currentPos.lat, currentPos.lng, camera.lat, camera.lng)
    : null;

  const icon = makeMarkerIcon(iconColorForCamera(camera, dist));
  const marker = L.marker([camera.lat, camera.lng], { icon });

  marker.bindPopup(() => {
    const freshDist = currentPos
      ? haversineMetres(currentPos.lat, currentPos.lng, camera.lat, camera.lng)
      : null;
    return buildPopupContent(camera, freshDist);
  });
  marker.addTo(map);
  markers.set(camera.id, { marker, camera });
}

function buildPopupContent(camera, distMetres) {
  const distStr = distMetres !== null
    ? `<div class="popup-dist">📍 ${Math.round(distMetres)} מטר ממך</div>`
    : '';

  // Source badge
  let sourceBadge = '';
  if (camera.source === 'external-feed') {
    sourceBadge = ' <small class="popup-source">🌐 פיד חיצוני</small>';
  } else if (!camera.placeholder && camera.source !== 'local-seed') {
    sourceBadge = ' <small class="popup-source">🟡 משתמש</small>';
  }

  // Expiry line for temporary markers
  let expiryStr = '';
  if (camera.expiresAt) {
    const remaining = camera.expiresAt - Date.now();
    if (remaining > 0) {
      const h = Math.floor(remaining / 3_600_000);
      const m = Math.floor((remaining % 3_600_000) / 60_000);
      expiryStr = `<div class="popup-expiry">⏳ פג תוקף בעוד ${h > 0 ? h + 'ש׳ ' : ''}${m}ד׳</div>`;
    } else {
      expiryStr = `<div class="popup-expiry">⚠️ פג תוקף</div>`;
    }
  }

  // verifiedAt badge
  let verifiedStr = '';
  if (camera.verifiedAt) {
    const d = new Date(camera.verifiedAt).toLocaleDateString('he-IL');
    verifiedStr = `<div class="popup-verified">✅ אומת: ${d}</div>`;
  }

  return `<div class="popup-type">${camera.type}${sourceBadge}</div>
          <div class="popup-desc">${camera.description}</div>
          ${distStr}${expiryStr}${verifiedStr}`;
}

// ─── GPS Tracking ─────────────────────────────────────────────────────────────

function initGPS() {
  if (!('geolocation' in navigator)) {
    updateStatusBar(null);
    showToast('GPS אינו זמין בדפדפן זה');
    return;
  }

  navigator.geolocation.watchPosition(
    onGPSUpdate,
    onGPSError,
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 10000 }
  );
}

function onGPSUpdate(pos) {
  const { latitude: lat, longitude: lng, accuracy, speed, heading } = pos.coords;
  // Geolocation API speed is m/s; convert to km/h
  const speedKmh = (speed !== null && speed >= 0) ? speed * 3.6 : 0;
  // heading is null when stationary — fall back to 0 (North)
  const hdg = (heading !== null && !isNaN(heading)) ? heading : 0;

  currentPos = { lat, lng, speed: speedKmh, accuracy, heading: hdg };

  updateUserMarker(lat, lng, accuracy, hdg);

  // Pan the map to follow the user unless they dragged away
  if (followUser) {
    map.panTo([lat, lng], { animate: true, duration: 0.5 });
  }

  updateStatusBar(currentPos);
  updateNextCameraDisplay();
  updateMarkerColors();
  maybePruneExpired();
  checkAlerts();
}

function onGPSError(err) {
  console.warn('[CameraAI] GPS error:', err.message);
  document.getElementById('gps-status').textContent = 'GPS לא זמין';
  document.getElementById('gps-status').classList.remove('active');
}

function updateStatusBar(pos) {
  const gpsEl   = document.getElementById('gps-status');
  const speedEl = document.getElementById('speed-display');

  if (!pos) {
    gpsEl.textContent = '⌛';
    gpsEl.title = 'ממתין ל-GPS...';
    gpsEl.classList.remove('active');
    speedEl.textContent = '0';
    return;
  }

  gpsEl.textContent = '📡';
  gpsEl.title = `GPS פעיל | ±${Math.round(pos.accuracy)}מ' | ${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)}`;
  gpsEl.classList.add('active');
  speedEl.textContent = Math.round(pos.speed);
}

/** Re-colour every marker based on current position. */
function updateMarkerColors() {
  if (!currentPos) return;
  const now = Date.now();
  markers.forEach(({ marker, camera }) => {
    // Don't re-colour expired markers — pruner will remove them
    if (camera.expiresAt && camera.expiresAt <= now) return;

    const dist = haversineMetres(currentPos.lat, currentPos.lng, camera.lat, camera.lng);
    const icon = makeMarkerIcon(iconColorForCamera(camera, dist));
    marker.setIcon(icon);

    if (marker.isPopupOpen()) {
      marker.setPopupContent(buildPopupContent(camera, dist));
    }
  });
}

// ─── Alert System ─────────────────────────────────────────────────────────────

function effectiveAlertDistance() {
  if (!settings.dynamicDistance || !currentPos) return settings.alertDistance;
  const spd = currentPos.speed;
  if (spd > 90) return 300;
  if (spd > 60) return 250;
  return settings.alertDistance;
}

function checkAlerts() {
  if (!currentPos) return;
  const threshold = effectiveAlertDistance();
  const now = Date.now();

  allCameras.forEach((camera) => {
    // Skip expired temporary markers
    if (camera.expiresAt && camera.expiresAt <= now) return;

    const dist = haversineMetres(currentPos.lat, currentPos.lng, camera.lat, camera.lng);
    if (dist > threshold) return;

    // Cooldown check
    const lastAlert = alertCooldowns.get(camera.id) || 0;
    if (now - lastAlert < ALERT_COOLDOWN_MS) return;

    alertCooldowns.set(camera.id, now);
    triggerAlert(camera, dist);
  });
}

function triggerAlert(camera, distMetres) {
  showAlertOverlay(camera, distMetres);
  speakAlert(camera, distMetres);
}

// ─── Alert Overlay ────────────────────────────────────────────────────────────

function showAlertOverlay(camera, distMetres) {
  const overlay = document.getElementById('alert-overlay');
  document.getElementById('alert-title').textContent = camera.type;
  document.getElementById('alert-body').textContent =
    `${camera.description}\n${Math.round(distMetres)} מטר ממך`;
  overlay.classList.add('active');

  // Auto-dismiss after 8 seconds
  setTimeout(() => overlay.classList.remove('active'), 8000);
}

// ─── Voice Alerts ─────────────────────────────────────────────────────────────

/**
 * Speak a Hebrew alert for the given camera.
 * Falls back to an audio beep if SpeechSynthesis is unavailable.
 */
function speakAlert(camera, distMetres) {
  const preset = VOICE_PRESETS[settings.voicePreset] || VOICE_PRESETS.calm;
  const phrases = preset.phrases;
  const phrase = phrases[Math.floor(Math.random() * phrases.length)];
  const text = phrase.replace('{dist}', Math.round(distMetres));

  if ('speechSynthesis' in window) {
    // Cancel any in-progress speech first
    window.speechSynthesis.cancel();

    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'he-IL';
    utter.pitch = preset.pitch;
    utter.rate = preset.rate;
    utter.volume = 1;

    // Try to pick a Hebrew voice if one is loaded
    const voices = window.speechSynthesis.getVoices();
    const heVoice = voices.find(v => v.lang.startsWith('he'));
    if (heVoice) utter.voice = heVoice;

    window.speechSynthesis.speak(utter);
  } else {
    playBeep();
  }
}

/** Short 440 Hz beep via Web Audio API. */
function playBeep() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);

    osc.type = 'sine';
    osc.frequency.value = 440;
    gain.gain.setValueAtTime(0.6, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.6);

    osc.start(audioCtx.currentTime);
    osc.stop(audioCtx.currentTime + 0.6);
  } catch (err) {
    console.warn('[CameraAI] Beep failed:', err);
  }
}

// ─── Reporting ────────────────────────────────────────────────────────────────

/**
 * "דווח מצלמה כאן" — requires a photo taken with the rear camera.
 * Programmatically opens the file/camera picker; actual submission happens
 * in the report-photo-input change listener → verifyReportPhoto().
 */
function reportCameraHere() {
  if (!currentPos) {
    showToast('ממתין לאות GPS...');
    return;
  }
  // Trigger the hidden <input type="file" capture="environment">
  document.getElementById('report-photo-input').click();
}

/**
 * Verify a report photo and queue it for admin review.
 *
 * Checks performed:
 *   1. File must be non-empty.
 *   2. MIME type must start with "image/".
 *   3. SHA-256 hash must not already be in the submitted-hashes set
 *      (prevents re-submitting the same photo).
 *
 * On pass: calls submitPendingCameraReport() — the camera is NOT added
 * to allCameras or LS_KEY_REPORTED. It enters a pending queue and
 * becomes live only after admin approval.
 *
 * @param {File} file  The image file selected by the user.
 */
async function verifyReportPhoto(file) {
  if (!file) return;

  if (!file.type.startsWith('image/')) {
    showToast('יש לצלם תמונה של המצלמה 📷');
    return;
  }
  if (file.size === 0) {
    showToast('התמונה ריקה — נסה שוב');
    return;
  }

  showToast('בודק תמונה...');

  try {
    const buffer = await file.arrayBuffer();
    const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
    const hashHex = Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');

    let knownHashes = [];
    try { knownHashes = JSON.parse(localStorage.getItem(LS_KEY_PHOTO_HASHES) || '[]'); }
    catch { knownHashes = []; }

    if (knownHashes.includes(hashHex)) {
      showToast('תמונה זו כבר דווחה בעבר ⚠️', 4000);
      return;
    }

    // Persist hash to prevent duplicate re-submission
    knownHashes.push(hashHex);
    localStorage.setItem(LS_KEY_PHOTO_HASHES, JSON.stringify(knownHashes));

    // Hand off to the submission pipeline — does NOT touch the live map
    await submitPendingCameraReport({
      lat:       currentPos.lat,
      lng:       currentPos.lng,
      photoFile: file,
      hashHex,
      createdAt: new Date().toISOString()
    });

  } catch (err) {
    console.error('[CameraAI] Photo verification error:', err);
    showToast('שגיאה בבדיקת התמונה');
  }
}

/**
 * Compress a photo File to a JPEG Data URL using an offscreen canvas.
 * Images wider than maxWidth are scaled down proportionally.
 * Returns a Data URL string, or null if the browser doesn't support canvas.
 *
 * @param {File}   file      Source image file
 * @param {number} maxWidth  Maximum output width in pixels (default 640)
 * @param {number} quality   JPEG quality 0–1 (default 0.65)
 * @returns {Promise<string|null>}
 */
function compressPhotoToDataURL(file, maxWidth = 640, quality = 0.65) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const w = Math.round(img.width  * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width  = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      } catch (e) {
        console.warn('[CameraAI] Canvas compression failed:', e);
        resolve(null);
      }
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

/**
 * Submit a camera report to Supabase for admin review.
 *
 * Flow:
 *   1. Upload photoFile to the `report-photos` Storage bucket.
 *      Path: reports/{reportId}/{filename}
 *      Returns a public URL stored in `photo_url`.
 *   2. INSERT a row into `pending_reports` with status='pending'.
 *
 * Local fallback (network error or missing config):
 *   Saves metadata + canvas-compressed preview to LS_KEY_PENDING.
 *
 * Required Supabase setup:
 *   - Storage bucket `report-photos` with public read policy
 *   - Table `pending_reports` with RLS allowing anon INSERT
 *     Columns: id text, lat float8, lng float8, hash_hex text,
 *              created_at timestamptz, status text, file_name text,
 *              file_size int8, file_type text, photo_url text
 *
 * @param {{ lat: number, lng: number, photoFile: File, hashHex: string, createdAt: string }} report
 */
async function submitPendingCameraReport({ lat, lng, photoFile, hashHex, createdAt }) {
  const reportId = `rpt_${Date.now()}`;
  const reportMeta = {
    id:           reportId,
    lat, lng, hashHex, createdAt,
    status:       'pending',
    fileName:     photoFile.name,
    fileSize:     photoFile.size,
    fileType:     photoFile.type,
    photoUrl:     null,
    photoPreview: null
  };

  // Guard: SUPABASE_URL / SUPABASE_ANON_KEY come from supabase-config.js.
  // If the script tag was missing or the project is unreachable, fall through
  // to the local fallback below.
  const supabaseReady = (
    typeof SUPABASE_URL      !== 'undefined' && SUPABASE_URL &&
    typeof SUPABASE_ANON_KEY !== 'undefined' && SUPABASE_ANON_KEY
  );

  if (supabaseReady) {
    try {
      // ── 1. Upload photo to Storage ────────────────────────────────────────
      const storagePath = `reports/${reportId}/${photoFile.name}`;
      const uploadUrl   = `${SUPABASE_URL}/storage/v1/object/report-photos/${storagePath}`;

      const uploadResp = await fetch(uploadUrl, {
        method:  'POST',
        headers: {
          'apikey':        SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
          'Content-Type':  photoFile.type,
          'x-upsert':      'false'
        },
        body: photoFile
      });

      let photoUrl = null;
      if (uploadResp.ok) {
        // Build the public URL for the uploaded object
        photoUrl = `${SUPABASE_URL}/storage/v1/object/public/report-photos/${storagePath}`;
        reportMeta.photoUrl = photoUrl;
      } else {
        const errText = await uploadResp.text().catch(() => uploadResp.status);
        console.warn('[CameraAI] Storage upload failed:', errText);
        // Continue anyway — we can still insert the row without a photo URL
      }

      // ── 2. INSERT row into pending_reports ────────────────────────────────
      const insertUrl  = `${SUPABASE_URL}/rest/v1/pending_reports`;
      const insertResp = await fetch(insertUrl, {
        method:  'POST',
        headers: {
          'apikey':        SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
          'Content-Type':  'application/json',
          'Prefer':        'return=minimal'
        },
        body: JSON.stringify({
          id:         reportId,
          lat,
          lng,
          hash_hex:   hashHex,
          created_at: createdAt,
          status:     'pending',
          file_name:  photoFile.name,
          file_size:  photoFile.size,
          file_type:  photoFile.type,
          photo_url:  photoUrl
        })
      });

      if (insertResp.ok || insertResp.status === 201) {
        console.info('[CameraAI] Report submitted to Supabase:', reportId);
        showToast('הדיווח נשלח לבדיקה! 📸✅');
        return; // success — skip local fallback
      }

      const insertErr = await insertResp.text().catch(() => insertResp.status);
      console.warn('[CameraAI] pending_reports INSERT failed:', insertErr);

    } catch (netErr) {
      console.warn('[CameraAI] Supabase unreachable:', netErr);
    }
  }

  // ── Local fallback ─────────────────────────────────────────────────────────
  // Compress the photo for a preview thumbnail in admin.html.
  try {
    const preview = await compressPhotoToDataURL(photoFile, 640, 0.65);
    if (preview) reportMeta.photoPreview = preview;
  } catch (compressErr) {
    console.warn('[CameraAI] Photo compression skipped:', compressErr);
  }

  try {
    const queue = JSON.parse(localStorage.getItem(LS_KEY_PENDING) || '[]');
    queue.push(reportMeta);
    localStorage.setItem(LS_KEY_PENDING, JSON.stringify(queue));
    showToast('הדיווח נשמר מקומית לבדיקה 📋');
  } catch (quotaErr) {
    console.warn('[CameraAI] Quota hit with preview, retrying without it:', quotaErr);
    try {
      reportMeta.photoPreview = null;
      const queue = JSON.parse(localStorage.getItem(LS_KEY_PENDING) || '[]');
      queue.push(reportMeta);
      localStorage.setItem(LS_KEY_PENDING, JSON.stringify(queue));
      showToast('הדיווח נשמר (ללא תצוגה מקדימה) 📋');
    } catch (err) {
      console.error('[CameraAI] Could not save to pending queue:', err);
      showToast('שגיאה בשמירת הדיווח');
    }
  }
}

/**
 * Report a police presence at the current GPS position.
 * Marker auto-expires after 5 hours (POLICE_TTL_MS).
 */
function reportPoliceHere() {
  if (!currentPos) {
    showToast('ממתין לאות GPS...');
    return;
  }

  const camera = {
    id: Date.now(),
    lat: currentPos.lat,
    lng: currentPos.lng,
    type: 'משטרה',
    description: 'נוכחות משטרתית - ' + new Date().toLocaleTimeString('he-IL'),
    placeholder: false,
    source: 'user-report',
    verifiedAt: null,
    expiresAt: Date.now() + POLICE_TTL_MS
  };

  persistAndAddCamera(camera);
  showToast('משטרה דווחה! תפוג בעוד 5 שעות 🚔');
}

/**
 * Report a mobile speed camera at the current GPS position.
 * Alert text says "חשד למצלמת מהירות ניידת".
 * Marker auto-expires after 24 hours (MOBILE_CAM_TTL_MS).
 */
function reportMobileCameraHere() {
  if (!currentPos) {
    showToast('ממתין לאות GPS...');
    return;
  }

  const camera = {
    id: Date.now(),
    lat: currentPos.lat,
    lng: currentPos.lng,
    type: 'מצלמה ניידת',
    description: 'חשד למצלמת מהירות ניידת - ' + new Date().toLocaleTimeString('he-IL'),
    placeholder: false,
    source: 'user-report',
    verifiedAt: null,
    expiresAt: Date.now() + MOBILE_CAM_TTL_MS
  };

  persistAndAddCamera(camera);
  showToast('מצלמה ניידת דווחה! תפוג בעוד 24 שעות 🚗📷');
}

function persistAndAddCamera(camera) {
  const reported = loadReportedFromStorage();
  reported.push(camera);
  saveReportedToStorage(reported);

  allCameras.push(camera);
  addCameraMarker(camera);
}

// ─── Export / Import ──────────────────────────────────────────────────────────

function exportCameras() {
  const reported = loadReportedFromStorage();
  if (reported.length === 0) {
    showToast('אין מצלמות מדווחות לייצוא');
    return;
  }

  const dateStr = new Date().toISOString().slice(0, 10);
  const filename = `cameraai_export_${dateStr}.json`;
  const json = JSON.stringify(reported, null, 2);

  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);

  showToast(`יוצא ${reported.length} מצלמות ✅`);
}

function importCameras(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const imported = JSON.parse(e.target.result);
      if (!Array.isArray(imported)) throw new Error('Not an array');

      const existing = loadReportedFromStorage();
      const existingIds = new Set(existing.map(c => c.id));

      // Merge — skip duplicates by id
      let added = 0;
      imported.forEach((cam) => {
        if (!existingIds.has(cam.id)) {
          existing.push(cam);
          existingIds.add(cam.id);
          added++;
        }
      });

      saveReportedToStorage(existing);

      // Reload all markers
      markers.forEach(({ marker }) => map.removeLayer(marker));
      markers.clear();
      allCameras = [];
      loadAllCameras();

      showToast(`יובאו ${added} מצלמות חדשות 📥`);
    } catch (err) {
      showToast('שגיאה בקובץ ה-JSON');
      console.error('[CameraAI] Import error:', err);
    }
  };
  reader.readAsText(file);
}

// ─── Wake Lock ────────────────────────────────────────────────────────────────

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
  } catch (err) {
    console.warn('[CameraAI] Wake lock failed:', err);
  }
}

function releaseWakeLock() {
  if (wakeLock) {
    wakeLock.release();
    wakeLock = null;
  }
}

// Re-acquire wake lock if the page becomes visible again and toggle is on
document.addEventListener('visibilitychange', () => {
  if (wakeLockEnabled && document.visibilityState === 'visible') {
    requestWakeLock();
  }
});

// ─── UI Bindings ──────────────────────────────────────────────────────────────

function bindUI() {
  // Hamburger → drawer
  document.getElementById('btn-menu').addEventListener('click', openDrawer);
  document.getElementById('btn-close-drawer').addEventListener('click', closeDrawer);
  document.getElementById('drawer-overlay').addEventListener('click', closeDrawer);

  // Center on me — re-enables auto-follow
  document.getElementById('btn-center').addEventListener('click', async () => {
    if (!currentPos) { showToast('ממתין לאות GPS...'); return; }
    followUser = true;
    map.flyTo([currentPos.lat, currentPos.lng], 16, { duration: 1 });
  });

  // Report camera (opens camera picker → verifyReportPhoto)
  document.getElementById('btn-report').addEventListener('click', reportCameraHere);

  // Report police presence
  document.getElementById('btn-police').addEventListener('click', reportPoliceHere);

  // Report mobile speed camera
  document.getElementById('btn-mobile-cam').addEventListener('click', reportMobileCameraHere);

  // Hidden photo input — fires after user takes/selects a photo
  document.getElementById('report-photo-input').addEventListener('change', (e) => {
    verifyReportPhoto(e.target.files[0]);
    e.target.value = ''; // reset so the same photo can't be re-submitted by accident
  });

  // Alert overlay dismiss
  document.getElementById('alert-dismiss').addEventListener('click', () => {
    document.getElementById('alert-overlay').classList.remove('active');
  });

  // Wake lock toggle
  document.getElementById('btn-wakelock').addEventListener('click', async () => {
    wakeLockEnabled = !wakeLockEnabled;
    const btn = document.getElementById('btn-wakelock');
    if (wakeLockEnabled) {
      await requestWakeLock();
      btn.textContent = '☀️';
      btn.title = 'כיבוי נעילת מסך';
      showToast('נעילת מסך פעילה ☀️');
    } else {
      releaseWakeLock();
      btn.textContent = '🌙';
      btn.title = 'הפעלת נעילת מסך';
      showToast('נעילת מסך כבויה 🌙');
    }
  });

  // Voice preset selector
  document.getElementById('voice-preset').addEventListener('change', (e) => {
    settings.voicePreset = e.target.value;
  });

  // Alert distance slider
  const slider = document.getElementById('alert-distance');
  const sliderVal = document.getElementById('alert-distance-val');
  slider.addEventListener('input', () => {
    settings.alertDistance = parseInt(slider.value, 10);
    sliderVal.textContent = `${slider.value}מ'`;
  });

  // Dynamic distance toggle
  document.getElementById('dynamic-distance').addEventListener('change', (e) => {
    settings.dynamicDistance = e.target.checked;
  });

  // Test voice button
  document.getElementById('btn-voice-test').addEventListener('click', () => {
    speakAlert(
      { type: 'מצלמת מהירות', description: 'בדיקת קול' },
      150
    );
  });

  // Enable compass (iOS only needs this; non-iOS is automatic)
  document.getElementById('btn-enable-compass').addEventListener('click', () => {
    requestCompassPermission();
  });

  // Export
  document.getElementById('btn-export').addEventListener('click', exportCameras);

  // Import
  document.getElementById('import-file').addEventListener('change', (e) => {
    importCameras(e.target.files[0]);
    e.target.value = ''; // reset input so same file can be re-imported
  });

  // PWA install prompt
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    const installBtn = document.getElementById('btn-install');
    installBtn.classList.add('visible');
  });

  document.getElementById('btn-install').addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    if (outcome === 'accepted') {
      document.getElementById('btn-install').classList.remove('visible');
      deferredInstallPrompt = null;
      showToast('האפליקציה הותקנה ✅');
    }
  });
}

function openDrawer() {
  document.getElementById('drawer').classList.add('open');
  document.getElementById('drawer-overlay').classList.add('open');
}

function closeDrawer() {
  document.getElementById('drawer').classList.remove('open');
  document.getElementById('drawer-overlay').classList.remove('open');
}

// ─── Toast ────────────────────────────────────────────────────────────────────

let toastTimer = null;

function showToast(message, durationMs = 2800) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), durationMs);
}

// ─── Service Worker Registration ─────────────────────────────────────────────

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      console.log('[CameraAI] SW registered, scope:', reg.scope);
    }).catch((err) => {
      console.warn('[CameraAI] SW registration failed:', err);
    });
  }
}

// ─── Haversine Distance ───────────────────────────────────────────────────────

/**
 * Calculate the great-circle distance between two lat/lng points.
 * Returns distance in metres.
 */
function haversineMetres(lat1, lng1, lat2, lng2) {
  const R = 6_371_000; // Earth radius in metres
  const toRad = (deg) => deg * (Math.PI / 180);

  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}
