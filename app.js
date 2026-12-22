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

  map.on('dragstart', () => { followUser = false; });
}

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

function colorForDistance(distMetres) {
  if (distMetres === null || distMetres === undefined) return '#e94560';
  if (distMetres <= 200)  return '#e94560';
  if (distMetres <= 500)  return '#f39c12';
  return '#2ecc71';
}

// ─── User Location Marker (Waze-style) ───────────────────────────────────────

function makeUserIcon(heading) {
  return L.divIcon({
    className: '',
    html: `<div class="user-marker-wrap" style="transform: rotate(${heading}deg)">
      <svg width="36" height="36" viewBox="0 0 36 36" xmlns="http://www.w3.org/2000/svg">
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

function updateUserMarker(lat, lng, accuracy, heading) {
  const effectiveHeading = (compassHeading !== null) ? compassHeading : heading;
  const latlng = [lat, lng];

  if (!userMarker) {
    userMarker = L.marker(latlng, {
      icon: makeUserIcon(effectiveHeading),
      zIndexOffset: 1000,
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

function initCompass() {
  const handler = (e) => {
    let heading = null;

    if (e.webkitCompassHeading != null) {
      heading = e.webkitCompassHeading;
    } else if (e.absolute && e.alpha != null) {
      heading = (360 - e.alpha) % 360;
    } else if (e.alpha != null) {
      heading = (360 - e.alpha) % 360;
    }

    if (heading !== null) {
      compassHeading = heading;
      if (userMarker) {
        userMarker.setIcon(makeUserIcon(compassHeading));
      }
    }
  };

  if ('ondeviceorientationabsolute' in window) {
    window.addEventListener('deviceorientationabsolute', handler, { passive: true });
  }
  window.addEventListener('deviceorientation', handler, { passive: true });
}

async function requestCompassPermission() {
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
    showToast('מצפן פעיל 🧭');
  }
}

// ─── Nearest Camera Info ──────────────────────────────────────────────────────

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

  if (distKm < 1) {
    distEl.textContent = `${Math.round(distM)} מ'`;
  } else {
    distEl.textContent = `${distKm.toFixed(1)} ק"מ`;
  }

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

async function loadAllCameras() {
  let seedCameras = [];
  try {
    const res = await fetch('./cameras.json');
    if (res.ok) seedCameras = await res.json();
  } catch (err) {
    console.warn('[CameraAI] Could not load cameras.json:', err);
  }
  seedCameras = seedCameras.map(c => ({
    source: 'local-seed',
    verifiedAt: null,
    ...c
  }));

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

  pruneExpiredCameras();
  const reported = loadReportedFromStorage();

  let approvedCameras = [];
  if (typeof SUPABASE_URL !== 'undefined' && SUPABASE_URL &&
      typeof SUPABASE_ANON_KEY !== 'undefined' && SUPABASE_ANON_KEY) {
    try {
      const url  = `${SUPABASE_URL}/rest/v1/pending_reports?status=eq.approved&select=id,lat,lng,created_at,photo_url`;
      const resp = await fetch(url, {
        headers: sbAuthHeaders()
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

  const byId = new Map();
  seedCameras.forEach(c => byId.set(c.id, c));
  externalCameras.forEach(c => byId.set(c.id, c));
  approvedCameras.forEach(c => byId.set(c.id, c));
  reported.forEach(c => byId.set(c.id, c));

  allCameras = Array.from(byId.values());
  allCameras.forEach(addCameraMarker);
}

function pruneExpiredCameras() {
  const now = Date.now();
  const stored = loadReportedFromStorage();
  const live = stored.filter(c => !c.expiresAt || c.expiresAt > now);
  if (live.length !== stored.length) {
    saveReportedToStorage(live);
    stored
      .filter(c => c.expiresAt && c.expiresAt <= now)
      .forEach(c => {
        const entry = markers.get(c.id);
        if (entry) { map.removeLayer(entry.marker); markers.delete(c.id); }
      });
  }
}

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

function iconColorForCamera(camera, distMetres) {
  switch (camera.type) {
    case 'משטרה':              return '#1a3a8f';
    case 'מצלמה ניידת':       return '#e67e22';
    case 'מצלמת משתמש':       return '#9b59b6';
    default:                   return colorForDistance(distMetres);
  }
}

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

  let sourceBadge = '';
  if (camera.source === 'external-feed') {
    sourceBadge = ' <small class="popup-source">🌐 פיד חיצוני</small>';
  } else if (!camera.placeholder && camera.source !== 'local-seed') {
    sourceBadge = ' <small class="popup-source">🟡 משתמש</small>';
  }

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
  const speedKmh = (speed !== null && speed >= 0) ? speed * 3.6 : 0;
  const hdg = (heading !== null && !isNaN(heading)) ? heading : 0;

  currentPos = { lat, lng, speed: speedKmh, accuracy, heading: hdg };

  updateUserMarker(lat, lng, accuracy, hdg);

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

function updateMarkerColors() {
  if (!currentPos) return;
  const now = Date.now();
  markers.forEach(({ marker, camera }) => {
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
    if (camera.expiresAt && camera.expiresAt <= now) return;

    const dist = haversineMetres(currentPos.lat, currentPos.lng, camera.lat, camera.lng);
    if (dist > threshold) return;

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

  setTimeout(() => overlay.classList.remove('active'), 8000);
}

// ─── Voice Alerts ─────────────────────────────────────────────────────────────

function speakAlert(camera, distMetres) {
  const preset = VOICE_PRESETS[settings.voicePreset] || VOICE_PRESETS.calm;
  const phrases = preset.phrases;
  const phrase = phrases[Math.floor(Math.random() * phrases.length)];
  const text = phrase.replace('{dist}', Math.round(distMetres));

  if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();

    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'he-IL';
    utter.pitch = preset.pitch;
    utter.rate = preset.rate;
    utter.volume = 1;

    const voices = window.speechSynthesis.getVoices();
    const heVoice = voices.find(v => v.lang.startsWith('he'));
    if (heVoice) utter.voice = heVoice;

    window.speechSynthesis.speak(utter);
  } else {
    playBeep();
  }
}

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

function reportCameraHere() {
  if (!currentPos) {
    showToast('ממתין לאות GPS...');
    return;
  }
  document.getElementById('report-photo-input').click();
}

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

    knownHashes.push(hashHex);
    localStorage.setItem(LS_KEY_PHOTO_HASHES, JSON.stringify(knownHashes));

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

  const supabaseReady = (
    typeof SUPABASE_URL      !== 'undefined' && SUPABASE_URL &&
    typeof SUPABASE_ANON_KEY !== 'undefined' && SUPABASE_ANON_KEY
  );

  if (supabaseReady) {
    try {
      const storagePath = `reports/${reportId}/${photoFile.name}`;
      const uploadUrl   = `${SUPABASE_URL}/storage/v1/object/report-photos/${storagePath}`;

      const uploadResp = await fetch(uploadUrl, {
        method:  'POST',
        headers: sbAuthHeaders({
          'Content-Type': photoFile.type,
          'x-upsert':     'false'
        }),
        body: photoFile
      });

      let photoUrl = null;
      if (uploadResp.ok) {
        photoUrl = `${SUPABASE_URL}/storage/v1/object/public/report-photos/${storagePath}`;
        reportMeta.photoUrl = photoUrl;
      } else {
        const errText = await uploadResp.text().catch(() => uploadResp.status);
        console.warn('[CameraAI] Storage upload failed:', errText);
      }

      const insertUrl  = `${SUPABASE_URL}/rest/v1/pending_reports`;
      const insertResp = await fetch(insertUrl, {
        method:  'POST',
        headers: sbAuthHeaders({
          'Content-Type': 'application/json',
          'Prefer':       'return=minimal'
        }),
        body: JSON.stringify({
          id:          reportId,
          lat,
          lng,
          camera_type: 'מצלמה',
          photo_hash:  hashHex,
          created_at:  createdAt,
          status:      'pending',
          photo_url:   photoUrl
        })
      });

      if (insertResp.ok || insertResp.status === 201) {
        console.info('[CameraAI] Report submitted to Supabase:', reportId);
        showToast('הדיווח נשלח לבדיקה! 📸✅');
        return;
      }

      const insertErr = await insertResp.text().catch(() => insertResp.status);
      console.warn('[CameraAI] pending_reports INSERT failed:', insertErr);
    } catch (netErr) {
      console.warn('[CameraAI] Supabase unreachable:', netErr);
    }
  }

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
  } catch (storageErr) {
    console.warn('[CameraAI] Local pending queue save failed:', storageErr);
  }
}
