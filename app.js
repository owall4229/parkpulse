/* =========================================================
   ParkPulse — Mobile Parking Assistant
   ========================================================= */
'use strict';

const STORAGE_KEY = 'parkpulse.state.v1';
const THEME_KEY = 'parkpulse.theme';
const DEMO_COORDS = { lat: 37.7749, lng: -122.4194 };

/* ---------- State ---------- */
const state = {
  isParked: false,
  parkLocation: null,      // {lat,lng}
  parkTime: null,          // ISO string
  parkAddress: null,
  parkingRules: [],
  meterActive: false,
  meterTotalSeconds: 0,
  meterRemainingSeconds: 0,
  meterEndsAt: null,       // ISO
  meterExpired: false,
  isNavigating: false,
  gpsStatus: 'idle',       // idle | locating | ok | error | demo
  currentPosition: null,   // {lat,lng,accuracy}
  isDemo: false,
};

/* ---------- DOM refs ---------- */
const $ = (id) => document.getElementById(id);
const gate = $('location-gate');
const app = $('app');
const gateStatus = $('gate-status');
const gateStatusText = $('gate-status-text');
const gateError = $('gate-error');
const toastsEl = $('toasts');

/* ---------- Map globals ---------- */
let map, meMarker, carMarker, accuracyCircle, routingControl;
let watchId = null;
let meterTick = null;
let followMode = true;

/* =========================================================
   Persistence
   ========================================================= */
function saveState() {
  try {
    const data = {
      isParked: state.isParked,
      parkLocation: state.parkLocation,
      parkTime: state.parkTime,
      parkAddress: state.parkAddress,
      parkingRules: state.parkingRules,
      meterActive: state.meterActive,
      meterTotalSeconds: state.meterTotalSeconds,
      meterEndsAt: state.meterEndsAt,
      isDemo: state.isDemo,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch (e) { /* ignore */ }
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) { return null; }
}

/* =========================================================
   Theme
   ========================================================= */
function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme');
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem(THEME_KEY, next);
}

/* =========================================================
   Toasts
   ========================================================= */
function toast(message, type = 'default', duration = 3200) {
  const el = document.createElement('div');
  el.className = 'toast ' + (type !== 'default' ? type : '');
  const icons = {
    success: '<path d="M20 6 9 17l-5-5"/>',
    error: '<circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    warn: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/>',
  };
  const ic = icons[type];
  el.innerHTML = (ic ? `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ic}</svg>` : '') + `<span>${message}</span>`;
  toastsEl.appendChild(el);
  setTimeout(() => {
    el.classList.add('hide');
    setTimeout(() => el.remove(), 260);
  }, duration);
}

/* =========================================================
   Geolocation gate
   ========================================================= */
function isSecure() {
  return window.isSecureContext ||
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1';
}

function gateRequestLocation() {
  if (!('geolocation' in navigator)) {
    showGateError('Geolocation is not supported by this browser. Try Demo Mode instead.');
    return;
  }
  if (!isSecure()) {
    showGateError('Location requires a secure (HTTPS) connection. You can still explore the app using Demo Mode.');
  }
  gateError.classList.add('hidden');
  gateStatus.classList.remove('hidden');
  gateStatusText.textContent = 'Requesting your location…';

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      gateStatus.classList.add('hidden');
      enterApp(false);
      applyPosition(pos);
      startWatch();
    },
    (err) => {
      gateStatus.classList.add('hidden');
      let msg;
      switch (err.code) {
        case err.PERMISSION_DENIED:
          msg = 'Location permission was denied. Enable it in your browser settings, or continue with Demo Mode.';
          break;
        case err.POSITION_UNAVAILABLE:
          msg = 'Your location is currently unavailable. Check your connection or try Demo Mode.';
          break;
        case err.TIMEOUT:
          msg = 'The location request timed out. Please try again or use Demo Mode.';
          break;
        default:
          msg = 'Something went wrong getting your location. Try Demo Mode instead.';
      }
      showGateError(msg);
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 5000 }
  );
}

function showGateError(msg) {
  gateError.textContent = msg;
  gateError.classList.remove('hidden');
}

function gateEnterWithDemo() {
  state.isDemo = true;
  enterApp(true);
  const pos = {
    coords: { latitude: DEMO_COORDS.lat, longitude: DEMO_COORDS.lng, accuracy: 20 },
  };
  applyPosition(pos);
  toast('Demo Mode — simulated location in San Francisco', 'info');
}

/* =========================================================
   Enter app / init map
   ========================================================= */
function enterApp(demo) {
  gate.classList.add('hidden');
  app.classList.remove('hidden');
  state.isDemo = demo;
  if (!map) initMap();
  // Restore saved parked state
  const saved = loadState();
  if (saved && saved.isParked && saved.parkLocation) {
    restoreParkedState(saved);
  }
  updateUI();
  setTimeout(() => map && map.invalidateSize(), 200);
}

function initMap() {
  map = L.map('map', {
    zoomControl: false,
    attributionControl: true,
    center: [DEMO_COORDS.lat, DEMO_COORDS.lng],
    zoom: 16,
  });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© OpenStreetMap',
  }).addTo(map);
  L.control.zoom({ position: 'topleft' }).addTo(map);

  map.on('dragstart', () => { followMode = false; });
}

/* =========================================================
   Position handling
   ========================================================= */
function applyPosition(pos) {
  const { latitude, longitude, accuracy } = pos.coords;
  state.currentPosition = { lat: latitude, lng: longitude, accuracy: accuracy || 30 };
  state.gpsStatus = state.isDemo ? 'demo' : 'ok';

  const latlng = [latitude, longitude];

  if (!meMarker) {
    const icon = L.divIcon({
      className: '',
      html: '<div class="marker-me"><div class="ring"></div><div class="dot"></div></div>',
      iconSize: [18, 18],
      iconAnchor: [9, 9],
    });
    meMarker = L.marker(latlng, { icon, zIndexOffset: 1000 }).addTo(map);
    accuracyCircle = L.circle(latlng, {
      radius: state.currentPosition.accuracy,
      color: '#2563eb', weight: 1, fillColor: '#2563eb', fillOpacity: 0.08,
    }).addTo(map);
    map.setView(latlng, 17);
  } else {
    meMarker.setLatLng(latlng);
    accuracyCircle.setLatLng(latlng).setRadius(state.currentPosition.accuracy);
    if (followMode && !state.isNavigating) map.panTo(latlng, { animate: true });
  }

  updateGpsChip();
  updatePanelContent();
}

function startWatch() {
  if (!('geolocation' in navigator) || state.isDemo) return;
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = navigator.geolocation.watchPosition(
    applyPosition,
    (err) => {
      state.gpsStatus = 'error';
      updateGpsChip();
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 3000 }
  );
}

function requestLocation() {
  if (state.isDemo) {
    // jitter demo position slightly for realism
    const pos = {
      coords: {
        latitude: DEMO_COORDS.lat + (Math.random() - 0.5) * 0.0006,
        longitude: DEMO_COORDS.lng + (Math.random() - 0.5) * 0.0006,
        accuracy: 15 + Math.random() * 20,
      },
    };
    applyPosition(pos);
    followMode = true;
    if (state.currentPosition) map.panTo([state.currentPosition.lat, state.currentPosition.lng]);
    toast('Location refreshed (demo)', 'info', 1800);
    return;
  }
  if (!('geolocation' in navigator)) { toast('Geolocation unavailable', 'error'); return; }
  const btn = $('btn-refresh');
  btn.classList.add('refresh-spin');
  state.gpsStatus = 'locating';
  updateGpsChip();
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      applyPosition(pos);
      followMode = true;
      map.panTo([pos.coords.latitude, pos.coords.longitude]);
      btn.classList.remove('refresh-spin');
      toast('Location updated', 'success', 1600);
    },
    () => {
      btn.classList.remove('refresh-spin');
      state.gpsStatus = 'error';
      updateGpsChip();
      toast('Could not update location', 'error');
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
  );
}

function centerMap() {
  followMode = true;
  const target = state.isNavigating && state.parkLocation
    ? [state.parkLocation.lat, state.parkLocation.lng]
    : state.currentPosition ? [state.currentPosition.lat, state.currentPosition.lng] : null;
  if (state.isParked && state.parkLocation && state.currentPosition) {
    const b = L.latLngBounds([
      [state.currentPosition.lat, state.currentPosition.lng],
      [state.parkLocation.lat, state.parkLocation.lng],
    ]);
    map.fitBounds(b, { padding: [70, 70], maxZoom: 17 });
  } else if (target) {
    map.setView(target, 17, { animate: true });
  }
}

/* =========================================================
   GPS chip
   ========================================================= */
function updateGpsChip() {
  const chip = $('gps-chip');
  const text = $('gps-chip-text');
  chip.className = 'gps-chip';
  switch (state.gpsStatus) {
    case 'ok': {
      chip.classList.add('ok');
      const acc = Math.round(state.currentPosition?.accuracy || 0);
      text.textContent = `GPS active · ±${acc}m`;
      break;
    }
    case 'demo':
      chip.classList.add('demo');
      text.textContent = 'Demo location';
      break;
    case 'locating':
      chip.classList.add('warn');
      text.textContent = 'Locating…';
      break;
    case 'error':
      chip.classList.add('err');
      text.textContent = 'GPS unavailable';
      break;
    default:
      text.textContent = 'Locating…';
  }
}

/* =========================================================
   Reverse geocoding
   ========================================================= */
async function reverseGeocode(lat, lng) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`;
    const res = await fetch(url, { headers: { 'Accept-Language': 'en' } });
    if (!res.ok) throw new Error('geocode failed');
    const data = await res.json();
    const a = data.address || {};
    const parts = [];
    if (a.house_number) parts.push(a.house_number);
    if (a.road) parts.push(a.road);
    let line = parts.join(' ');
    const area = a.neighbourhood || a.suburb || a.city_district || a.city || a.town || a.village;
    if (area) line = line ? `${line}, ${area}` : area;
    return line || data.display_name || 'Unknown location';
  } catch (e) {
    return null;
  }
}

/* =========================================================
   Parking rules generator
   ========================================================= */
function generateParkingRules(date) {
  const day = date.getDay(); // 0 Sun .. 6 Sat
  const hour = date.getHours();
  const isWeekend = day === 0 || day === 6;
  const isEnforcementDay = day >= 1 && day <= 5;
  const inMeterHours = hour >= 8 && hour < 18;
  const rules = [];

  // Metered parking
  if (isEnforcementDay) {
    if (inMeterHours) {
      rules.push({
        badge: 'warn', badgeText: 'Metered now',
        title: 'Paid parking in effect',
        text: 'Mon–Fri, 8:00 AM – 6:00 PM. Payment required until 6:00 PM.',
        icon: 'clock',
      });
    } else {
      rules.push({
        badge: 'ok', badgeText: 'Free now',
        title: 'Free parking currently',
        text: 'Metered hours are Mon–Fri, 8:00 AM – 6:00 PM. Free at this time.',
        icon: 'clock',
      });
    }
  } else {
    rules.push({
      badge: 'ok', badgeText: 'Free weekend',
      title: 'Free parking on weekends',
      text: 'No meter payment required Saturday or Sunday.',
      icon: 'clock',
    });
  }

  // Time limit
  rules.push({
    badge: 'warn', badgeText: '2 hr limit',
    title: '2-hour maximum stay',
    text: 'Vehicles may not park in the same block for more than 2 hours during posted times.',
    icon: 'timer',
  });

  // Street cleaning (based on day parity for variety)
  const cleanDay = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][(day + 2) % 7];
  rules.push({
    badge: 'no', badgeText: 'No parking',
    title: 'Street cleaning',
    text: `${cleanDay}, 9:00 AM – 11:00 AM. Move your vehicle to avoid a ticket.`,
    icon: 'brush',
  });

  // Permit / general
  rules.push({
    badge: 'ok', badgeText: 'Allowed',
    title: 'No permit required',
    text: 'Public parking zone. No residential permit needed to park here.',
    icon: 'check',
  });

  return rules;
}

/* =========================================================
   Park / Unpark
   ========================================================= */
async function parkCar() {
  if (!state.currentPosition) { toast('Waiting for your location…', 'warn'); return; }
  state.isParked = true;
  state.parkLocation = { lat: state.currentPosition.lat, lng: state.currentPosition.lng };
  const now = new Date();
  state.parkTime = now.toISOString();
  state.parkAddress = 'Looking up address…';
  state.parkingRules = generateParkingRules(now);

  // meter default off until user starts; but keep values
  state.meterActive = false;
  state.meterExpired = false;
  state.meterTotalSeconds = 0;
  state.meterRemainingSeconds = 0;
  state.meterEndsAt = null;

  placeCarMarker();
  followMode = true;
  centerMap();
  saveState();
  updateUI();
  toast('Parking spot saved', 'success');

  const addr = await reverseGeocode(state.parkLocation.lat, state.parkLocation.lng);
  state.parkAddress = addr || 'Address unavailable';
  saveState();
  updatePanelContent();
}

function unparkCar() {
  stopNavigation(true);
  state.isParked = false;
  state.parkLocation = null;
  state.parkTime = null;
  state.parkAddress = null;
  state.parkingRules = [];
  stopMeter();
  state.meterActive = false;
  state.meterExpired = false;
  state.meterTotalSeconds = 0;
  state.meterRemainingSeconds = 0;
  state.meterEndsAt = null;
  if (carMarker) { map.removeLayer(carMarker); carMarker = null; }
  saveState();
  followMode = true;
  if (state.currentPosition) map.setView([state.currentPosition.lat, state.currentPosition.lng], 17);
  updateUI();
  toast('Parking cleared. Drive safe!', 'info');
}

function restoreParkedState(saved) {
  state.isParked = true;
  state.parkLocation = saved.parkLocation;
  state.parkTime = saved.parkTime;
  state.parkAddress = saved.parkAddress || 'Address unavailable';
  state.parkingRules = (saved.parkingRules && saved.parkingRules.length)
    ? saved.parkingRules : generateParkingRules(new Date(saved.parkTime || Date.now()));
  state.isDemo = saved.isDemo || state.isDemo;

  // restore meter
  if (saved.meterActive && saved.meterEndsAt) {
    state.meterActive = true;
    state.meterTotalSeconds = saved.meterTotalSeconds || 0;
    state.meterEndsAt = saved.meterEndsAt;
    const remaining = Math.round((new Date(saved.meterEndsAt) - Date.now()) / 1000);
    state.meterRemainingSeconds = Math.max(0, remaining);
    state.meterExpired = remaining <= 0;
    if (!state.meterExpired) startMeterTick();
  }
  placeCarMarker();
}

function placeCarMarker() {
  if (!state.parkLocation) return;
  const icon = L.divIcon({
    className: '',
    html: '<div class="marker-car"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l1.5-4.5A2 2 0 0 1 8.4 7h7.2a2 2 0 0 1 1.9 1.5L19 13v5a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-1H8v1a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-5Z"/><circle cx="7.5" cy="14.5" r="1"/><circle cx="16.5" cy="14.5" r="1"/></svg></div>',
    iconSize: [38, 38],
    iconAnchor: [19, 38],
  });
  if (carMarker) map.removeLayer(carMarker);
  carMarker = L.marker([state.parkLocation.lat, state.parkLocation.lng], { icon, zIndexOffset: 900 }).addTo(map);
  carMarker.bindPopup('Your car is here');
}

/* =========================================================
   Meter
   ========================================================= */
function startMeter(minutes) {
  state.meterActive = true;
  state.meterExpired = false;
  state.meterTotalSeconds = minutes * 60;
  state.meterRemainingSeconds = minutes * 60;
  state.meterEndsAt = new Date(Date.now() + minutes * 60000).toISOString();
  startMeterTick();
  saveState();
  updatePanelContent();
  toast(`Meter started · ${minutes} min`, 'success');
}

function extendMeter(minutes = 30) {
  if (!state.meterActive) return;
  const base = state.meterExpired ? Date.now() : new Date(state.meterEndsAt).getTime();
  state.meterEndsAt = new Date(base + minutes * 60000).toISOString();
  state.meterTotalSeconds += minutes * 60;
  state.meterRemainingSeconds = Math.round((new Date(state.meterEndsAt) - Date.now()) / 1000);
  state.meterExpired = false;
  startMeterTick();
  saveState();
  updatePanelContent();
  toast(`+${minutes} minutes added`, 'success');
}

function stopMeter() {
  if (meterTick) { clearInterval(meterTick); meterTick = null; }
}

function startMeterTick() {
  stopMeter();
  meterTick = setInterval(() => {
    const remaining = Math.round((new Date(state.meterEndsAt) - Date.now()) / 1000);
    state.meterRemainingSeconds = Math.max(0, remaining);
    if (remaining <= 0 && !state.meterExpired) {
      state.meterExpired = true;
      state.meterRemainingSeconds = 0;
      stopMeter();
      saveState();
      toast('Parking meter expired!', 'error', 5000);
      updatePanelContent();
      return;
    }
    // warning notifications at thresholds
    updateMeterDisplay();
  }, 1000);
}

function formatMeter(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/* =========================================================
   Navigation
   ========================================================= */
function startNavigation() {
  if (!state.parkLocation || !state.currentPosition) {
    toast('Location not ready', 'warn');
    return;
  }
  if (state.isNavigating) { stopNavigation(); return; }

  const from = L.latLng(state.currentPosition.lat, state.currentPosition.lng);
  const to = L.latLng(state.parkLocation.lat, state.parkLocation.lng);

  routingControl = L.Routing.control({
    waypoints: [from, to],
    router: L.Routing.osrmv1({ serviceUrl: 'https://router.project-osrm.org/route/v1' }),
    lineOptions: {
      styles: [{ color: '#2563eb', opacity: 0.9, weight: 6 }],
      addWaypoints: false,
    },
    addWaypoints: false,
    draggableWaypoints: false,
    fitSelectedRoutes: true,
    show: false,
    createMarker: () => null,
  }).addTo(map);

  routingControl.on('routesfound', (e) => {
    const r = e.routes[0];
    const distance = r.summary.totalDistance;
    const time = r.summary.totalTime;
    state.navDistance = distance;
    state.navTime = time;
    updatePanelContent();
    toast(`Route found · ${formatDistance(distance)} · ${formatDuration(time)}`, 'info');
  });
  routingControl.on('routingerror', () => {
    toast('Could not calculate a walking route', 'error');
    stopNavigation();
  });

  state.isNavigating = true;
  followMode = false;
  updateUI();
}

function stopNavigation(silent) {
  if (routingControl) {
    try { map.removeControl(routingControl); } catch (e) {}
    routingControl = null;
  }
  if (state.isNavigating && !silent) toast('Navigation stopped', 'info', 1800);
  state.isNavigating = false;
  state.navDistance = null;
  state.navTime = null;
  if (!silent) updateUI();
}

function formatDistance(m) {
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}
function formatDuration(s) {
  const mins = Math.round(s / 60);
  if (mins < 1) return '<1 min';
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return `${h}h ${m}m`;
}

/* straight-line distance fallback */
function haversine(a, b) {
  const R = 6371000;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/* =========================================================
   UI rendering
   ========================================================= */
function updateUI() {
  updateStatePill();
  updateGpsChip();
  updateBottomBar();
  updatePanelContent();
  updateMeterDisplay();
}

function updateStatePill() {
  const pill = $('state-pill');
  const text = $('state-pill-text');
  pill.className = 'pill';
  if (state.isNavigating) {
    pill.classList.add('pill-nav');
    text.textContent = 'Navigating';
  } else if (state.isParked) {
    pill.classList.add('pill-parked');
    text.textContent = 'Parked';
  } else {
    pill.classList.add('pill-driving');
    text.textContent = 'Driving';
  }
}

function updateBottomBar() {
  const primary = $('btn-primary');
  const primaryText = $('btn-primary-text');
  const secondary = $('btn-secondary');

  primary.className = 'action-btn';
  if (!state.isParked) {
    primary.classList.add('action-park');
    primaryText.textContent = 'Park Here';
    primary.querySelector('svg').outerHTML = iconSVG('park');
    secondary.classList.add('hidden');
  } else if (state.isNavigating) {
    primary.classList.add('action-stop');
    primaryText.textContent = 'Stop Navigation';
    primary.querySelector('svg').outerHTML = iconSVG('stop');
    secondary.classList.remove('hidden');
  } else {
    primary.classList.add('action-nav');
    primaryText.textContent = 'Navigate to Car';
    primary.querySelector('svg').outerHTML = iconSVG('nav');
    secondary.classList.remove('hidden');
  }
}

function iconSVG(name) {
  const map = {
    park: '<path d="M5 17h14M6 17V9a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8M7 17v2M17 17v2M7 12h10"/>',
    nav: '<polygon points="3 11 22 2 13 21 11 13 3 11"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  };
  return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${map[name]}</svg>`;
}

/* Build panel HTML shared between desktop + mobile */
function buildPanelHTML() {
  if (!state.isParked) return drivingPanelHTML();
  return parkedPanelHTML();
}

function drivingPanelHTML() {
  const acc = state.currentPosition ? Math.round(state.currentPosition.accuracy) : '—';
  const coords = state.currentPosition
    ? `${state.currentPosition.lat.toFixed(5)}, ${state.currentPosition.lng.toFixed(5)}`
    : 'Acquiring…';
  return `
    <div class="section-label">Current status</div>
    <div class="card">
      <div class="card-row">
        <div class="card-icon blue">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M22 12h-3M5 12H2"/></svg>
        </div>
        <div>
          <div class="eyebrow">On the move</div>
          <div class="card-title">You're driving</div>
          <p class="card-sub">Found your spot? Tap <strong>Park Here</strong> to save it, then we'll help you get back.</p>
        </div>
      </div>
      <div class="stat-grid">
        <div class="stat"><div class="stat-label">Coordinates</div><div class="stat-value" style="font-size:13px;">${coords}</div></div>
        <div class="stat"><div class="stat-label">Accuracy</div><div class="stat-value">±${acc} m</div></div>
      </div>
    </div>
    <div class="card">
      <div class="card-row">
        <div class="card-icon">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16v-4M12 8h.01"/><circle cx="12" cy="12" r="10"/></svg>
        </div>
        <div>
          <div class="card-title">How it works</div>
          <p class="card-sub">Save your parking location with one tap. ParkPulse remembers the address, shows local parking rules, runs a meter timer, and guides you back with walking directions.</p>
        </div>
      </div>
    </div>`;
}

function parkedPanelHTML() {
  const t = state.parkTime ? new Date(state.parkTime) : new Date();
  const timeStr = t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const dateStr = t.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });

  let dist = '—';
  if (state.parkLocation && state.currentPosition) {
    dist = state.navDistance ? formatDistance(state.navDistance) : formatDistance(haversine(state.currentPosition, state.parkLocation));
  }

  return `
    <div class="section-label">Your parked car</div>
    <div class="card">
      <div class="card-row">
        <div class="card-icon green">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l1.5-4.5A2 2 0 0 1 8.4 7h7.2a2 2 0 0 1 1.9 1.5L19 13v5a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-1H8v1a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-5Z"/><circle cx="7.5" cy="14.5" r="1"/><circle cx="16.5" cy="14.5" r="1"/></svg>
        </div>
        <div style="min-width:0;">
          <div class="eyebrow">Parked</div>
          <div class="card-title">${escapeHTML(state.parkAddress || 'Saved location')}</div>
          <p class="card-sub">Saved at ${timeStr} · ${dateStr}</p>
        </div>
      </div>
      <div class="stat-grid">
        <div class="stat"><div class="stat-label">Distance away</div><div class="stat-value">${dist}</div></div>
        <div class="stat"><div class="stat-label">Parked for</div><div class="stat-value" id="parked-duration">${parkedDuration()}</div></div>
      </div>
    </div>

    ${meterPanelHTML()}

    <div class="section-label">Parking rules</div>
    <div class="card">
      ${state.parkingRules.map(ruleHTML).join('')}
    </div>`;
}

function meterPanelHTML() {
  if (!state.meterActive) {
    return `
    <div class="section-label">Parking meter</div>
    <div class="card">
      <div class="card-row">
        <div class="card-icon amber">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2M9 2h6"/></svg>
        </div>
        <div>
          <div class="card-title">Set a meter timer</div>
          <p class="card-sub">Get a heads-up before your time runs out.</p>
        </div>
      </div>
      <div class="preset-row">
        <button class="preset" data-meter="30">30 min</button>
        <button class="preset" data-meter="60">1 hr</button>
        <button class="preset" data-meter="120">2 hr</button>
        <button class="preset" data-meter="240">4 hr</button>
      </div>
    </div>`;
  }

  const sec = state.meterRemainingSeconds;
  const total = state.meterTotalSeconds || 1;
  const pct = Math.max(0, Math.min(100, (sec / total) * 100));
  let cls = '', fillCls = '';
  if (state.meterExpired) { cls = 'expired'; fillCls = 'danger'; }
  else if (sec < 300) { cls = 'danger'; fillCls = 'danger'; }
  else if (sec < 900) { cls = 'warn'; fillCls = 'warn'; }

  const endsAt = state.meterEndsAt ? new Date(state.meterEndsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';

  return `
    <div class="section-label">Parking meter</div>
    <div class="card">
      <div class="eyebrow">${state.meterExpired ? 'Expired' : 'Time remaining'}</div>
      <div class="meter-time ${cls}" id="meter-time">${state.meterExpired ? 'EXPIRED' : formatMeter(sec)}</div>
      <div class="meter-bar"><div class="meter-fill ${fillCls}" id="meter-fill" style="width:${state.meterExpired ? 100 : pct}%"></div></div>
      <p class="card-sub" style="margin-bottom:14px;">${state.meterExpired ? 'Add time or move your vehicle to avoid a ticket.' : 'Expires at ' + endsAt}</p>
      <div class="meter-actions">
        <button class="chip-btn primary" data-extend="30">+30 min</button>
        <button class="chip-btn" data-extend="60">+1 hr</button>
        <button class="chip-btn" id="meter-clear">Clear</button>
      </div>
    </div>`;
}

function ruleHTML(r) {
  const icons = {
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    timer: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4M9 2h6"/>',
    brush: '<path d="M9.06 11.9 3.5 17.5a2 2 0 1 0 3 3l5.6-5.56"/><path d="m14 7 3 3"/><path d="M21 3s-3 1-5 3-3 5-3 5l1 1s3-1 5-3 3-5 3-5Z"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
  };
  const stroke = { clock: 'currentColor', timer: 'currentColor', brush: 'currentColor', check: 'var(--green)' };
  const color = r.badge === 'no' ? 'var(--red)' : r.badge === 'warn' ? 'var(--amber)' : 'var(--green)';
  return `
    <div class="rule-item">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icons[r.icon] || icons.check}</svg>
      <div class="rule-text">
        <div style="margin-bottom:2px;"><strong>${escapeHTML(r.title)}</strong> <span class="badge ${r.badge}">${escapeHTML(r.badgeText)}</span></div>
        <span class="muted">${escapeHTML(r.text)}</span>
      </div>
    </div>`;
}

function parkedDuration() {
  if (!state.parkTime) return '—';
  const diff = Math.floor((Date.now() - new Date(state.parkTime)) / 60000);
  if (diff < 1) return 'Just now';
  if (diff < 60) return `${diff} min`;
  const h = Math.floor(diff / 60), m = diff % 60;
  return `${h}h ${m}m`;
}

function updatePanelContent() {
  const html = buildPanelHTML();
  const desktop = $('panel-content-desktop');
  const mobile = $('panel-content-mobile');
  if (desktop) desktop.innerHTML = html;
  if (mobile) mobile.innerHTML = html;
  bindPanelEvents(desktop);
  bindPanelEvents(mobile);
}

function bindPanelEvents(root) {
  if (!root) return;
  root.querySelectorAll('[data-meter]').forEach((b) => {
    b.addEventListener('click', () => startMeter(parseInt(b.dataset.meter, 10)));
  });
  root.querySelectorAll('[data-extend]').forEach((b) => {
    b.addEventListener('click', () => extendMeter(parseInt(b.dataset.extend, 10)));
  });
  const clear = root.querySelector('#meter-clear');
  if (clear) clear.addEventListener('click', () => {
    stopMeter();
    state.meterActive = false;
    state.meterExpired = false;
    state.meterEndsAt = null;
    saveState();
    updatePanelContent();
    toast('Meter cleared', 'info', 1600);
  });
}

/* Lightweight meter display update (avoids full re-render each second) */
function updateMeterDisplay() {
  if (!state.isParked || !state.meterActive) return;
  const sec = state.meterRemainingSeconds;
  const total = state.meterTotalSeconds || 1;
  const pct = Math.max(0, Math.min(100, (sec / total) * 100));
  ['panel-content-desktop', 'panel-content-mobile'].forEach((id) => {
    const root = $(id);
    if (!root) return;
    const timeEl = root.querySelector('#meter-time');
    const fillEl = root.querySelector('#meter-fill');
    if (!timeEl || !fillEl) return;
    if (state.meterExpired) {
      timeEl.textContent = 'EXPIRED';
      timeEl.className = 'meter-time expired';
      fillEl.className = 'meter-fill danger';
      fillEl.style.width = '100%';
      return;
    }
    timeEl.textContent = formatMeter(sec);
    let cls = '', fillCls = '';
    if (sec < 300) { cls = 'danger'; fillCls = 'danger'; }
    else if (sec < 900) { cls = 'warn'; fillCls = 'warn'; }
    timeEl.className = 'meter-time ' + cls;
    fillEl.className = 'meter-fill ' + fillCls;
    fillEl.style.width = pct + '%';
  });
}

function escapeHTML(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* Update parked duration each minute */
setInterval(() => {
  if (!state.isParked) return;
  ['panel-content-desktop', 'panel-content-mobile'].forEach((id) => {
    const root = $(id);
    if (!root) return;
    const el = root.querySelector('#parked-duration');
    if (el) el.textContent = parkedDuration();
  });
}, 30000);

/* =========================================================
   Primary action handler
   ========================================================= */
function handlePrimary() {
  if (!state.isParked) {
    parkCar();
  } else if (state.isNavigating) {
    stopNavigation();
  } else {
    startNavigation();
  }
}

/* =========================================================
   Event wiring
   ========================================================= */
function wireEvents() {
  $('gate-allow').addEventListener('click', gateRequestLocation);
  $('gate-demo').addEventListener('click', gateEnterWithDemo);
  $('theme-toggle').addEventListener('click', () => { toggleTheme(); setTimeout(() => map && map.invalidateSize(), 50); });

  $('btn-center').addEventListener('click', centerMap);
  $('btn-refresh').addEventListener('click', requestLocation);
  $('btn-primary').addEventListener('click', handlePrimary);
  $('btn-secondary').addEventListener('click', unparkCar);

  // sheet collapse toggle
  const sheet = $('sheet');
  $('sheet-handle').addEventListener('click', () => {
    sheet.classList.toggle('collapsed');
    setTimeout(() => map && map.invalidateSize(), 320);
  });

  window.addEventListener('resize', () => { if (map) map.invalidateSize(); });
}

/* =========================================================
   Boot
   ========================================================= */
function boot() {
  initTheme();
  wireEvents();
  // If a session exists, hint the user
  const saved = loadState();
  if (saved && saved.isParked) {
    // still require entering the app (location or demo)
  }
}
document.addEventListener('DOMContentLoaded', boot);
