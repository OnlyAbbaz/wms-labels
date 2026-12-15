/* =====================================================================
   WMS LOCATION LABEL BUILDER — APPLICATION LOGIC (v2.2)
   ===================================================================== */
const {
  STICKER_FONT_STACK,
  escapeHtml,
  getLevelColor: engineLevelColor,
  OfflineQR,
  computeFittedTextSpec,
  buildFittedTextSVG,
  VectorPDF
} = window.WMSEngines;

/* === FALLBACK DEFAULTS (Overridden automatically by config.json) === */
let APP_VERSION = 'v2.2';
let MAX_BULK_BATCH = 500;

let DEFAULT_WAREHOUSE_CONFIG = {
  floors: ['F0', 'F1', 'T0', 'T1'],
  maxAisle: 30,
  extraZones: ['CR01', 'FR01', 'FV01', 'FNV01'],
  maxRack: 30,
  maxLevel: 15,
  maxBin: 12
};

let PRESET_SPECS = {
  small:  { w: 90,  h: 24, cols: 2, colGap: 6, rowGap: 3 },
  medium: { w: 135, h: 36, cols: 1, colGap: 0, rowGap: 4 },
  large:  { w: 185, h: 50, cols: 1, colGap: 0, rowGap: 5 }
};

let DEFAULT_PROFILES = [
  {
    id: 'builtin-rack-beam',
    name: 'Narrow Rack Beam (A4 · 90×24mm)',
    builtin: true,
    prefs: {
      mode: 'a4', paper: 'a4', size: 'small',
      topMarginMm: 10, leftOffsetMm: 0, skipSlots: 0,
      cutLines: true, levelColor: false, copies: 1,
      ecLevel: 'H', layout: 'dual'
    }
  }
];

let LEVEL_PALETTE = [
  '#2563eb', '#10b981', '#f59e0b', '#e11d48', '#7c3aed',
  '#0891b2', '#ea580c', '#0d9488', '#4f46e5', '#db2777'
];

const DEFAULT_PRINT_PREFS = {
  mode: 'a4',
  paper: 'a4',
  size: 'small',
  customW: 100,
  customH: 25,
  customCols: 1,
  customGap: 3,
  topMarginMm: 10,
  leftOffsetMm: 0,
  skipSlots: 0,
  cutLines: true,
  levelColor: false,
  copies: 1,
  ecLevel: 'M',
  layout: 'dual'
};

/* === SAFE STORAGE & EMBED DETECTION === */
function isEmbeddedInIframe() {
  try { return window.self !== window.top; } catch (e) { return true; }
}

function safeStorageGet(key) {
  try { return window.localStorage.getItem(key); } catch (e) { return null; }
}

function safeStorageSet(key, val) {
  try { window.localStorage.setItem(key, val); return true; } catch (e) { return false; }
}

function safeStorageRemove(key) {
  try { window.localStorage.removeItem(key); } catch (e) {}
}

function loadJSON(key, fallback) {
  try {
    const raw = safeStorageGet(key);
    if (!raw) return JSON.parse(JSON.stringify(fallback));
    return Object.assign({}, fallback, JSON.parse(raw));
  } catch (e) {
    return JSON.parse(JSON.stringify(fallback));
  }
}

/* === APP STATE === */
let warehouseConfig = JSON.parse(JSON.stringify(DEFAULT_WAREHOUSE_CONFIG));
let printPrefs = loadJSON('wmsPrintPrefs', DEFAULT_PRINT_PREFS);
let customProfiles = [];

let FLOOR_OPTIONS = [];
let AISLE_OPTIONS = [];
let RACK_OPTIONS = [];
let LEVEL_OPTIONS = [];
let BIN_OPTIONS = [];
let BULK_OPTION_MAP = {};

const locState = { floor: 'T0', aisle: 'A03', rack: '001', level: '04', bin: 'B' };
let currentCodeOverride = null;
let bulkPreset = 'rack';
let rackParity = 'all';
let bulkOrder = 'rack'; // 'rack' (Bay-by-Bay) or 'level' (Walk-the-Aisle)
let activeFilterChip = 'ALL';
let historyList = [];
let selectedIdsSet = new Set();
let toastTimer = null;
let pendingUndoAction = null;
let pendingModalAction = null;
let lastPrintCodes = [];
let lastDupWarn = { code: '', time: 0 };

// Camera Scanner State
let scanStream = null;
let scanRafId = null;
let scanMode = 'single'; // 'single' or 'queue'
let scanDetector = null;
let lastScannedCode = { code: '', time: 0 };
let scanQueueCount = 0;

try {
  const saved = JSON.parse(safeStorageGet('wmsMergedHistory'));
  if (Array.isArray(saved)) {
    historyList = saved;
    historyList.forEach(item => selectedIdsSet.add(item.id));
  }
} catch (e) {
  historyList = [];
}

try {
  const savedProf = JSON.parse(safeStorageGet('wmsCustomProfiles'));
  if (Array.isArray(savedProf)) customProfiles = savedProf;
} catch (e) {
  customProfiles = [];
}

function getLevelColor(code) {
  return engineLevelColor(code, LEVEL_PALETTE);
}

function isCodeInHistory(code) {
  return historyList.some(item => item.code === code);
}

/* === LOAD config.json === */
async function loadRemoteConfig() {
  try {
    const res = await fetch('./config.json', { cache: 'no-store' });
    if (!res.ok) return;
    const cfg = await res.json();
    if (cfg.version) APP_VERSION = String(cfg.version);
    if (cfg.maxBulkBatch) MAX_BULK_BATCH = Math.max(50, Number(cfg.maxBulkBatch) || 500);
    if (cfg.warehouse) {
      DEFAULT_WAREHOUSE_CONFIG = Object.assign({}, DEFAULT_WAREHOUSE_CONFIG, cfg.warehouse);
    }
    if (cfg.presets) {
      PRESET_SPECS = Object.assign({}, PRESET_SPECS, cfg.presets);
    }
    if (Array.isArray(cfg.defaultProfiles) && cfg.defaultProfiles.length) {
      DEFAULT_PROFILES = cfg.defaultProfiles;
    }
    if (Array.isArray(cfg.levelPalette) && cfg.levelPalette.length) {
      LEVEL_PALETTE = cfg.levelPalette;
    }
  } catch (e) {
    // Offline or opened locally via file://
  }
}

function rebuildOptionArrays() {
  FLOOR_OPTIONS = warehouseConfig.floors.length ? warehouseConfig.floors : ['F0'];
  const numberedAisles = Array.from(
    { length: Math.max(1, Math.min(60, Number(warehouseConfig.maxAisle) || 30)) },
    (_, i) => 'A' + String(i + 1).padStart(2, '0')
  );
  AISLE_OPTIONS = [...numberedAisles, ...(warehouseConfig.extraZones || [])];
  RACK_OPTIONS = Array.from(
    { length: Math.max(1, Math.min(99, Number(warehouseConfig.maxRack) || 30)) },
    (_, i) => String(i + 1).padStart(3, '0')
  );
  LEVEL_OPTIONS = Array.from(
    { length: Math.max(1, Math.min(25, Number(warehouseConfig.maxLevel) || 15)) },
    (_, i) => String(i + 1).padStart(2, '0')
  );
  BIN_OPTIONS = Array.from(
    { length: Math.max(1, Math.min(26, Number(warehouseConfig.maxBin) || 12)) },
    (_, i) => String.fromCharCode(65 + i)
  );
  BULK_OPTION_MAP = {
    aisle: AISLE_OPTIONS,
    rack: RACK_OPTIONS,
    level: LEVEL_OPTIONS,
    bin: BIN_OPTIONS
  };

  if (!FLOOR_OPTIONS.includes(locState.floor)) locState.floor = FLOOR_OPTIONS[0];
  if (!AISLE_OPTIONS.includes(locState.aisle)) locState.aisle = AISLE_OPTIONS[0];
  if (!RACK_OPTIONS.includes(locState.rack)) locState.rack = RACK_OPTIONS[0];
  if (!LEVEL_OPTIONS.includes(locState.level)) locState.level = LEVEL_OPTIONS[0];
  if (!BIN_OPTIONS.includes(locState.bin)) locState.bin = BIN_OPTIONS[0];
}

/* === SECTION: TOAST (WITH UNDO) & MODALS === */
function showToast(message, undoCallback = null) {
  const toast = document.getElementById('toast');
  const textEl = document.getElementById('toast-text');
  const undoBtn = document.getElementById('toast-undo-btn');

  textEl.textContent = message;
  pendingUndoAction = typeof undoCallback === 'function' ? undoCallback : null;
  undoBtn.style.display = pendingUndoAction ? 'inline-block' : 'none';

  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('show');
    pendingUndoAction = null;
  }, pendingUndoAction ? 6000 : 2600);
}

function triggerToastUndo() {
  if (typeof pendingUndoAction === 'function') {
    const fn = pendingUndoAction;
    pendingUndoAction = null;
    fn();
  }
}

function openModal(message, onConfirm) {
  document.getElementById('modal-message').textContent = message;
  pendingModalAction = onConfirm;
  document.getElementById('modal-overlay').classList.add('open');
}

function closeModal() {
  document.getElementById('modal-overlay').classList.remove('open');
  pendingModalAction = null;
}

function openPrintFallbackModal(msg) {
  if (msg) document.getElementById('print-fallback-text').textContent = msg;
  document.getElementById('print-fallback-overlay').classList.add('open');
}

function closePrintFallbackModal() {
  document.getElementById('print-fallback-overlay').classList.remove('open');
}

/* === SECTION: WAREHOUSE SETUP & TEAM BACKUP / SHARE CODE === */
function openSetupModal() {
  document.getElementById('setup-floors').value = warehouseConfig.floors.join(', ');
  document.getElementById('setup-max-aisle').value = warehouseConfig.maxAisle;
  document.getElementById('setup-extra-zones').value = (warehouseConfig.extraZones || []).join(', ');
  document.getElementById('setup-max-rack').value = warehouseConfig.maxRack;
  document.getElementById('setup-max-level').value = warehouseConfig.maxLevel;
  document.getElementById('setup-max-bin').value = warehouseConfig.maxBin;
  document.getElementById('team-code-input').value = '';
  document.getElementById('setup-modal-overlay').classList.add('open');
}

function closeSetupModal() {
  document.getElementById('setup-modal-overlay').classList.remove('open');
}

function saveWarehouseConfig() {
  const parseTokens = (str) => str.split(/[\s,;]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
  const floors = parseTokens(document.getElementById('setup-floors').value);
  const extraZones = parseTokens(document.getElementById('setup-extra-zones').value);
  const clamp = (val, min, max, def) => {
    const n = parseInt(val, 10);
    return Number.isNaN(n) ? def : Math.max(min, Math.min(max, n));
  };

  warehouseConfig = {
    floors: floors.length ? [...new Set(floors)] : DEFAULT_WAREHOUSE_CONFIG.floors,
    maxAisle: clamp(document.getElementById('setup-max-aisle').value, 1, 60, 30),
    extraZones: [...new Set(extraZones)],
    maxRack: clamp(document.getElementById('setup-max-rack').value, 1, 99, 30),
    maxLevel: clamp(document.getElementById('setup-max-level').value, 1, 25, 15),
    maxBin: clamp(document.getElementById('setup-max-bin').value, 1, 26, 12)
  };

  safeStorageSet('wmsWarehouseConfig', JSON.stringify(warehouseConfig));
  rebuildOptionArrays();
  renderAllBuilderButtons();
  initBulkDropdowns();
  updateLabel();
  closeSetupModal();
  showToast('Warehouse setup updated');
}

function resetWarehouseConfig() {
  warehouseConfig = JSON.parse(JSON.stringify(DEFAULT_WAREHOUSE_CONFIG));
  safeStorageRemove('wmsWarehouseConfig');
  rebuildOptionArrays();
  renderAllBuilderButtons();
  initBulkDropdowns();
  updateLabel();
  closeSetupModal();
  showToast('Warehouse setup reset to config.json defaults');
}

function buildTeamPayload(includeLogs) {
  const payload = {
    wmsBackupVersion: APP_VERSION,
    exportedAt: new Date().toISOString(),
    warehouseConfig,
    printPrefs,
    customProfiles
  };
  if (includeLogs) payload.historyList = historyList;
  return payload;
}

function applyTeamPayload(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid backup data');
  if (payload.warehouseConfig && Array.isArray(payload.warehouseConfig.floors)) {
    warehouseConfig = Object.assign({}, DEFAULT_WAREHOUSE_CONFIG, payload.warehouseConfig);
    safeStorageSet('wmsWarehouseConfig', JSON.stringify(warehouseConfig));
  }
  if (payload.printPrefs && typeof payload.printPrefs === 'object') {
    printPrefs = Object.assign({}, DEFAULT_PRINT_PREFS, payload.printPrefs);
    safeStorageSet('wmsPrintPrefs', JSON.stringify(printPrefs));
  }
  if (Array.isArray(payload.customProfiles)) {
    customProfiles = payload.customProfiles;
    safeStorageSet('wmsCustomProfiles', JSON.stringify(customProfiles));
  }
  if (Array.isArray(payload.historyList)) {
    const existingCodes = new Set(historyList.map(i => i.code));
    const merged = [...historyList];
    payload.historyList.forEach(item => {
      if (item && item.code && !existingCodes.has(item.code)) {
        const entry = {
          id: item.id || (Date.now() + Math.random()),
          code: String(item.code),
          timestamp: item.timestamp || new Date().toLocaleString()
        };
        merged.push(entry);
        selectedIdsSet.add(entry.id);
        existingCodes.add(entry.code);
      }
    });
    historyList = merged;
    safeStorageSet('wmsMergedHistory', JSON.stringify(historyList));
  }

  rebuildOptionArrays();
  renderAllBuilderButtons();
  restorePrintPrefsUI();
  renderProfilesDropdown();
  initBulkDropdowns();
  updateLabel();
  filterHistory();
  closeSetupModal();
  showToast('Team setup imported successfully!');
}

function exportTeamBackupJSON() {
  const includeLogs = document.getElementById('backup-include-logs').checked;
  const payload = buildTeamPayload(includeLogs);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  downloadBlob(blob, includeLogs ? 'wms_full_backup.json' : 'wms_team_setup.json');
  showToast(includeLogs ? 'Full backup (.json) downloaded' : 'Team setup (.json) downloaded');
}

function handleTeamBackupImport(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const parsed = JSON.parse(e.target.result);
      applyTeamPayload(parsed);
    } catch (err) {
      showToast('Invalid backup JSON file');
    }
  };
  reader.readAsText(file);
  event.target.value = '';
}

function copyTeamSetupCode() {
  const payload = buildTeamPayload(false);
  const encoded = 'WMSCFG:' + btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(encoded)
      .then(() => showToast('Setup code copied! Paste in WhatsApp/chat'))
      .catch(() => {
        document.getElementById('team-code-input').value = encoded;
        showToast('Setup code generated in box below — copy it');
      });
  } else {
    document.getElementById('team-code-input').value = encoded;
    showToast('Setup code generated in box below — copy it');
  }
}

function applyTeamSetupCode() {
  const raw = (document.getElementById('team-code-input').value || '').trim();
  if (!raw) { showToast('Paste a WMSCFG:... code first'); return; }
  try {
    const clean = raw.startsWith('WMSCFG:') ? raw.slice(7).trim() : raw;
    const jsonStr = decodeURIComponent(escape(atob(clean)));
    const parsed = JSON.parse(jsonStr);
    applyTeamPayload(parsed);
  } catch (err) {
    showToast('Invalid setup code');
  }
}

/* === SECTION: NAMED LABEL PROFILES === */
function getAllProfiles() {
  return [...DEFAULT_PROFILES, ...customProfiles];
}

function renderProfilesDropdown(selectedId = '') {
  const sel = document.getElementById('profile-select');
  const all = getAllProfiles();
  sel.innerHTML = `<option value="">— Quick Label Profiles —</option>` +
    all.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
  if (selectedId && all.some(p => p.id === selectedId)) sel.value = selectedId;
  updateProfileDeleteState();
}

function updateProfileDeleteState() {
  const val = document.getElementById('profile-select').value;
  const isCustom = customProfiles.some(p => p.id === val);
  document.getElementById('btn-delete-profile').disabled = !isCustom;
}

function applySelectedProfile() {
  const id = document.getElementById('profile-select').value;
  updateProfileDeleteState();
  if (!id) return;
  const prof = getAllProfiles().find(p => p.id === id);
  if (!prof || !prof.prefs) return;

  printPrefs = Object.assign({}, DEFAULT_PRINT_PREFS, printPrefs, prof.prefs);
  safeStorageSet('wmsPrintPrefs', JSON.stringify(printPrefs));
  restorePrintPrefsUI();
  updateLabel();
  filterHistory();
  showToast(`Loaded profile: ${prof.name}`);
}

function openSaveProfileModal() {
  const geom = getActivePrintGeometry();
  const suggested = `${geom.mode === 'thermal' ? 'Thermal' : geom.paper.toUpperCase()} ${geom.w}×${geom.h}mm`;
  const input = document.getElementById('profile-name-input');
  input.value = suggested;
  document.getElementById('profile-modal-overlay').classList.add('open');
  setTimeout(() => input.focus(), 60);
}

function closeSaveProfileModal() {
  document.getElementById('profile-modal-overlay').classList.remove('open');
}

function confirmSaveProfile() {
  const name = (document.getElementById('profile-name-input').value || '').trim();
  if (!name) { showToast('Enter a profile name'); return; }

  const id = 'custom-' + Date.now();
  const profile = { id, name, builtin: false, prefs: Object.assign({}, printPrefs) };
  customProfiles.push(profile);
  safeStorageSet('wmsCustomProfiles', JSON.stringify(customProfiles));
  renderProfilesDropdown(id);
  closeSaveProfileModal();
  showToast(`Saved profile "${name}"`);
}

function deleteSelectedProfile() {
  const id = document.getElementById('profile-select').value;
  const prof = customProfiles.find(p => p.id === id);
  if (!prof) return;
  openModal(`Delete saved profile "${prof.name}"?`, () => {
    customProfiles = customProfiles.filter(p => p.id !== id);
    safeStorageSet('wmsCustomProfiles', JSON.stringify(customProfiles));
    renderProfilesDropdown('');
    showToast('Profile deleted');
  });
}

/* === SECTION: SINGLE BUILDER, DUPLICATE GUARD & STICKY MOBILE BAR === */
function renderButtonRow(type, options) {
  const container = document.getElementById('btn-' + type);
  container.innerHTML = options.map(val => {
    const safe = escapeHtml(val);
    const activeClass = (!currentCodeOverride && locState[type] === val) ? 'active' : '';
    return `<button type="button" class="loc-btn ${activeClass}" onclick="selectLoc('${type}', '${safe}')">${safe}</button>`;
  }).join('');
}

function renderAllBuilderButtons() {
  renderButtonRow('floor', FLOOR_OPTIONS);
  renderButtonRow('aisle', AISLE_OPTIONS);
  renderButtonRow('rack', RACK_OPTIONS);
  renderButtonRow('level', LEVEL_OPTIONS);
  renderButtonRow('bin', BIN_OPTIONS);
}

function syncBuilderButtonsHighlight() {
  ['floor', 'aisle', 'rack', 'level', 'bin'].forEach(type => {
    document.querySelectorAll(`#btn-${type} button`).forEach(btn => {
      btn.classList.toggle('active', !currentCodeOverride && btn.textContent === locState[type]);
    });
  });
}

function selectLoc(type, value) {
  currentCodeOverride = null;
  locState[type] = value;
  document.getElementById('builder-input').value = getCurrentLocationCode();
  syncBuilderButtonsHighlight();
  updateLabel();
}

function handleDirectCodeInput(rawValue) {
  const cleaned = rawValue.trim().toUpperCase();
  const parts = cleaned.split('-');
  if (
    parts.length === 5 &&
    FLOOR_OPTIONS.includes(parts[0]) &&
    AISLE_OPTIONS.includes(parts[1]) &&
    RACK_OPTIONS.includes(parts[2]) &&
    LEVEL_OPTIONS.includes(parts[3]) &&
    BIN_OPTIONS.includes(parts[4])
  ) {
    currentCodeOverride = null;
    [locState.floor, locState.aisle, locState.rack, locState.level, locState.bin] = parts;
  } else {
    currentCodeOverride = cleaned || `${locState.floor}-${locState.aisle}-${locState.rack}-${locState.level}-${locState.bin}`;
  }
  syncBuilderButtonsHighlight();
  updateLabel();
}

function getCurrentLocationCode() {
  if (currentCodeOverride) return currentCodeOverride;
  return `${locState.floor}-${locState.aisle}-${locState.rack}-${locState.level}-${locState.bin}`;
}

function updateDuplicateAndStickyUI() {
  const code = getCurrentLocationCode();
  const exists = isCodeInHistory(code);
  const geom = getActivePrintGeometry();

  const dupBadge = document.getElementById('dup-guard-badge');
  if (dupBadge) dupBadge.classList.toggle('visible', exists);

  const stickyCode = document.getElementById('sticky-code-val');
  const stickyMeta = document.getElementById('sticky-code-meta');
  if (stickyCode) stickyCode.textContent = code;
  if (stickyMeta) {
    stickyMeta.textContent = exists
      ? `✓ Already in Log · ${geom.w}×${geom.h}mm`
      : `${geom.w}×${geom.h}mm · QR-${geom.ecLevel}`;
    stickyMeta.classList.toggle('is-dup', exists);
  }
}

function scrollToPreviewPanel() {
  const panel = document.getElementById('preview-panel');
  if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function setupMobileStickyObserver() {
  const previewEl = document.getElementById('label-preview-wrapper');
  const stickyBar = document.getElementById('mobile-sticky-bar');
  if (!previewEl || !stickyBar || typeof IntersectionObserver === 'undefined') return;

  const observer = new IntersectionObserver((entries) => {
    const isPreviewVisible = entries[0].isIntersecting;
    stickyBar.classList.toggle('visible', !isPreviewVisible);
  }, { threshold: 0.15 });

  observer.observe(previewEl);
}

function switchBuilderTab(mode) {
  ['single', 'bulk', 'paste'].forEach(tab => {
    document.getElementById(`tab-btn-${tab}`).classList.toggle('active', tab === mode);
    document.getElementById(`tab-pane-${tab}`).classList.toggle('active', tab === mode);
  });
  if (mode === 'bulk') updateBulkPreview();
  if (mode === 'paste') updatePastePreview();
}

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveToHistory();
  } else if (e.key === 'Escape') {
    closeModal();
    closeSetupModal();
    closePrintFallbackModal();
    closeSaveProfileModal();
    closeScannerModal();
  }
});

/* === SECTION: OFFLINE CAMERA QR SCANNER (ANDROID CHROME BarcodeDetector) === */
function setScanMode(mode) {
  scanMode = mode;
  document.getElementById('scan-mode-single').classList.toggle('active', mode === 'single');
  document.getElementById('scan-mode-queue').classList.toggle('active', mode === 'queue');
  document.getElementById('scan-status-text').textContent =
    mode === 'queue'
      ? `Queue Mode active (${scanQueueCount} scanned) — point at damaged stickers`
      : 'Point rear camera at any location QR or barcode';
}

async function openScannerModal() {
  scanQueueCount = 0;
  lastScannedCode = { code: '', time: 0 };
  document.getElementById('scan-modal-overlay').classList.add('open');
  const statusEl = document.getElementById('scan-status-text');
  statusEl.classList.remove('error');

  if (!('BarcodeDetector' in window)) {
    statusEl.classList.add('error');
    statusEl.textContent = 'Offline BarcodeDetector is supported on Android Chrome, ChromeOS & Edge. On this browser, please type or use Paste/CSV.';
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    statusEl.classList.add('error');
    statusEl.textContent = 'Camera access requires HTTPS (GitHub Pages link) and camera permission.';
    return;
  }

  try {
    statusEl.textContent = 'Starting rear camera...';
    scanDetector = new window.BarcodeDetector({
      formats: ['qr_code', 'code_128', 'code_39', 'ean_13', 'upc_a']
    });
    scanStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    const video = document.getElementById('scan-video');
    video.srcObject = scanStream;
    await video.play();
    setScanMode(scanMode);
    scheduleNextScanFrame();
  } catch (err) {
    console.error(err);
    statusEl.classList.add('error');
    statusEl.textContent = 'Could not open camera. Check browser camera permissions.';
  }
}

function scheduleNextScanFrame() {
  if (!scanStream) return;
  scanRafId = setTimeout(async () => {
    const video = document.getElementById('scan-video');
    if (scanStream && scanDetector && video && video.readyState >= 2) {
      try {
        const codes = await scanDetector.detect(video);
        if (codes && codes.length > 0) {
          const rawVal = String(codes[0].rawValue || '').trim().toUpperCase();
          const now = Date.now();
          if (rawVal && (rawVal !== lastScannedCode.code || now - lastScannedCode.time > 2500)) {
            lastScannedCode = { code: rawVal, time: now };
            if (navigator.vibrate) navigator.vibrate(120);
            handleScannedValue(rawVal);
            if (scanMode === 'single') return;
          }
        }
      } catch (e) {
        // Ignore single-frame detection errors
      }
    }
    scheduleNextScanFrame();
  }, 160);
}

function handleScannedValue(val) {
  if (scanMode === 'single') {
    document.getElementById('builder-input').value = val;
    handleDirectCodeInput(val);
    closeScannerModal();
    showToast(`Scanned: ${val}`);
  } else {
    scanQueueCount++;
    addCodesToHistory([val], true);
    document.getElementById('scan-status-text').textContent =
      `Queued ${val} (${scanQueueCount} scanned) — aim at next sticker`;
  }
}

function closeScannerModal() {
  if (scanRafId) { clearTimeout(scanRafId); scanRafId = null; }
  if (scanStream) {
    scanStream.getTracks().forEach(t => t.stop());
    scanStream = null;
  }
  const video = document.getElementById('scan-video');
  if (video) video.srcObject = null;
  document.getElementById('scan-modal-overlay').classList.remove('open');
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && scanStream) closeScannerModal();
});

/* === SECTION: PRINT DIMENSIONS, CALIBRATION, PREVIEW & HD PNG === */
function getActivePrintGeometry() {
  const mode = printPrefs.mode;
  const paper = printPrefs.paper === 'letter' ? 'letter' : 'a4';
  const pageW = paper === 'letter' ? 215.9 : 210;
  const pageH = paper === 'letter' ? 279.4 : 297;
  const topMarginMm = Math.max(0, Math.min(50, Number(printPrefs.topMarginMm ?? 10)));
  const leftOffsetMm = Math.max(-25, Math.min(25, Number(printPrefs.leftOffsetMm || 0)));

  const size = printPrefs.size;
  let spec;
  if (size === 'custom') {
    spec = {
      w: Math.max(35, Math.min(210, Number(printPrefs.customW) || 100)),
      h: Math.max(14, Math.min(140, Number(printPrefs.customH) || 25)),
      cols: Math.max(1, Math.min(4, Number(printPrefs.customCols) || 1)),
      colGap: Math.max(0, Math.min(15, Number(printPrefs.customGap) || 3)),
      rowGap: Math.max(0, Math.min(15, Number(printPrefs.customGap) || 3))
    };
  } else {
    spec = { ...PRESET_SPECS[size] };
  }

  let perPage = 1;
  let skipSlots = 0;
  if (mode === 'a4') {
    const usableW = pageW - 20;
    const usableH = Math.max(spec.h, pageH - topMarginMm - 8);
    const maxColsFit = Math.max(1, Math.floor((usableW + spec.colGap) / (spec.w + spec.colGap)));
    const cols = Math.min(spec.cols, maxColsFit);
    const rows = Math.max(1, Math.floor((usableH + spec.rowGap) / (spec.h + spec.rowGap)));
    spec.cols = cols;
    perPage = cols * rows;
    skipSlots = Math.max(0, Math.min(perPage - 1, Math.floor(Number(printPrefs.skipSlots) || 0)));
  }

  return {
    mode,
    paper,
    pageW,
    pageH,
    topMarginMm,
    leftOffsetMm,
    skipSlots,
    size,
    ...spec,
    perPage,
    cutLines: !!printPrefs.cutLines,
    levelColor: !!printPrefs.levelColor,
    copies: Math.max(1, Math.min(4, Number(printPrefs.copies) || 1)),
    ecLevel: printPrefs.ecLevel === 'H' ? 'H' : 'M',
    layout: printPrefs.layout === 'single' ? 'single' : 'dual'
  };
}

function updateCalibrationSummaryUI() {
  const geom = getActivePrintGeometry();
  const skipInput = document.getElementById('calib-skip-slots');
  const skipHint = document.getElementById('skip-max-hint');
  if (skipInput) skipInput.max = String(Math.max(0, geom.perPage - 1));
  if (skipHint) skipHint.textContent = `(0–${Math.max(0, geom.perPage - 1)})`;

  const pill = document.getElementById('calib-summary-pill');
  if (pill) {
    const paperTag = geom.paper === 'letter' ? 'Letter' : 'A4';
    const skipTag = geom.skipSlots > 0 ? ` · Skip ${geom.skipSlots}` : '';
    const offsetTag = (geom.topMarginMm !== 10 || geom.leftOffsetMm !== 0)
      ? ` · T:${geom.topMarginMm} L:${geom.leftOffsetMm >= 0 ? '+' : ''}${geom.leftOffsetMm}`
      : '';
    pill.textContent = `${paperTag}${skipTag}${offsetTag}`;
  }
}

function savePrintPrefs() {
  printPrefs.cutLines = document.getElementById('opt-cut-lines').checked;
  printPrefs.levelColor = document.getElementById('opt-level-color').checked;
  printPrefs.copies = Number(document.getElementById('opt-copies').value) || 1;
  printPrefs.ecLevel = document.getElementById('opt-ec-level').value === 'H' ? 'H' : 'M';
  printPrefs.layout = document.getElementById('opt-layout').value === 'single' ? 'single' : 'dual';
  printPrefs.paper = document.getElementById('calib-paper').value === 'letter' ? 'letter' : 'a4';
  printPrefs.skipSlots = Math.max(0, parseInt(document.getElementById('calib-skip-slots').value, 10) || 0);
  printPrefs.topMarginMm = Math.max(0, Math.min(50, Number(document.getElementById('calib-top-mm').value) || 0));
  printPrefs.leftOffsetMm = Math.max(-25, Math.min(25, Number(document.getElementById('calib-left-mm').value) || 0));
  safeStorageSet('wmsPrintPrefs', JSON.stringify(printPrefs));
  updateCalibrationSummaryUI();
}

function setPrintMode(mode) {
  printPrefs.mode = mode;
  document.getElementById('mode-a4-btn').classList.toggle('active', mode === 'a4');
  document.getElementById('mode-thermal-btn').classList.toggle('active', mode === 'thermal');
  document.getElementById('custom-cols-wrap').style.display = mode === 'a4' ? 'block' : 'none';
  document.getElementById('custom-gap-wrap').style.display = mode === 'a4' ? 'block' : 'none';
  document.getElementById('calibration-details').style.display = mode === 'a4' ? 'block' : 'none';
  savePrintPrefs();
  updateBulkPreview();
  updatePastePreview();
  syncSelectionUI();
}

function handleSizePresetChange() {
  printPrefs.size = document.querySelector('input[name="labelSize"]:checked').value;
  document.getElementById('custom-dims-box').classList.toggle('visible', printPrefs.size === 'custom');
  savePrintPrefs();
  updateLabel();
}

function handleCustomDimsChange() {
  printPrefs.customW = Number(document.getElementById('custom-w').value) || 100;
  printPrefs.customH = Number(document.getElementById('custom-h').value) || 25;
  printPrefs.customCols = Number(document.getElementById('custom-cols').value) || 1;
  printPrefs.customGap = Number(document.getElementById('custom-gap').value) || 0;
  document.getElementById('custom-size-meta').textContent = `${printPrefs.customW}×${printPrefs.customH}mm`;
  savePrintPrefs();
  updateLabel();
}

function updateLabel() {
  const codeValue = getCurrentLocationCode();
  const geom = getActivePrintGeometry();
  const card = document.getElementById('label-card');
  const textEl = document.getElementById('label-text-display');
  const qrLeft = document.getElementById('qrcode-left');
  const qrRight = document.getElementById('qrcode-right');
  const isSingle = geom.layout === 'single';

  const pxPerMm = geom.w > 150 ? 2.65 : (geom.w > 115 ? 3.1 : 3.5);
  const previewW = Math.round(Math.min(500, Math.max(220, geom.w * pxPerMm)));
  const previewH = Math.round(Math.min(180, Math.max(58, (previewW * geom.h) / geom.w)));
  const qrPx = Math.round(Math.min(previewH * 0.70, previewW * (isSingle ? 0.28 : 0.20)));
  const padX = Math.round(Math.max(8, previewW * 0.036));

  card.style.width = `${previewW}px`;
  card.style.height = `${previewH}px`;
  card.style.padding = `0 ${padX}px`;
  card.classList.toggle('no-cut-border', !geom.cutLines);
  card.classList.toggle('has-level-color', geom.levelColor);

  const barColor = geom.levelColor ? getLevelColor(codeValue) : 'transparent';
  document.getElementById('preview-bar-top').style.backgroundColor = barColor;
  document.getElementById('preview-bar-bottom').style.backgroundColor = barColor;

  qrLeft.style.width = `${qrPx}px`;
  qrLeft.style.height = `${qrPx}px`;
  qrRight.style.width = `${qrPx}px`;
  qrRight.style.height = `${qrPx}px`;
  qrRight.style.display = isSingle ? 'none' : 'flex';

  textEl.innerHTML = buildFittedTextSVG(codeValue, geom);

  const qrUrl = OfflineQR.toDataURL(codeValue, 320, 2, geom.ecLevel);
  const imgTag = `<img src="${qrUrl}" alt="QR ${escapeHtml(codeValue)}">`;
  qrLeft.innerHTML = imgTag;
  qrRight.innerHTML = isSingle ? '' : imgTag;

  updateCalibrationSummaryUI();
  updateDuplicateAndStickyUI();
  updateBulkPreview();
  updatePastePreview();
}

function exportLabelPNG() {
  try {
    const codeValue = getCurrentLocationCode();
    const geom = getActivePrintGeometry();
    const isSingle = geom.layout === 'single';

    const pxPerMm = 12;
    const W = Math.round(geom.w * pxPerMm);
    const H = Math.round(geom.h * pxPerMm);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    const r = Math.round(2 * pxPerMm);
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(r, 0); ctx.lineTo(W - r, 0); ctx.quadraticCurveTo(W, 0, W, r);
    ctx.lineTo(W, H - r); ctx.quadraticCurveTo(W, H, W - r, H);
    ctx.lineTo(r, H); ctx.quadraticCurveTo(0, H, 0, H - r);
    ctx.lineTo(0, r); ctx.quadraticCurveTo(0, 0, r, 0);
    ctx.closePath();
    ctx.fill();

    ctx.save();
    ctx.clip();

    if (geom.levelColor) {
      const barH = Math.max(14, Math.round(H * 0.065));
      ctx.fillStyle = getLevelColor(codeValue);
      ctx.fillRect(0, 0, W, barH);
      ctx.fillRect(0, H - barH, W, barH);
    }

    const { size, modules } = OfflineQR.generateMatrix(codeValue, geom.ecLevel);
    const quiet = 2;
    const totalMod = size + quiet * 2;
    const targetQrPx = Math.min(H * 0.70, W * (isSingle ? 0.28 : 0.20));
    const modScale = Math.max(2, Math.floor(targetQrPx / totalMod));
    const qrDrawPx = totalMod * modScale;
    const padX = Math.round(Math.max(24, W * 0.038));
    const qrTop = Math.round((H - qrDrawPx) / 2);

    const drawQRAt = (startX) => {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(startX, qrTop, qrDrawPx, qrDrawPx);
      ctx.fillStyle = '#000000';
      for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
          if (modules[row][col]) {
            ctx.fillRect(startX + (col + quiet) * modScale, qrTop + (row + quiet) * modScale, modScale, modScale);
          }
        }
      }
    };
    drawQRAt(padX);
    if (!isSingle) drawQRAt(W - padX - qrDrawPx);

    const textAreaLeft = padX + qrDrawPx;
    const textAreaRight = isSingle ? (W - padX) : (W - padX - qrDrawPx);
    const availSlotW = Math.max(60, textAreaRight - textAreaLeft);
    const sidePadPx = Math.max(18, Math.round(availSlotW * 0.045));
    const { fontSize, scaleX } = computeFittedTextSpec(codeValue, availSlotW, H, sidePadPx, isSingle ? 0.54 : 0.48);

    ctx.fillStyle = '#000000';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `800 ${fontSize.toFixed(1)}px ${STICKER_FONT_STACK}`;

    ctx.save();
    ctx.translate(textAreaLeft + availSlotW / 2, H / 2);
    ctx.scale(scaleX, 1);
    ctx.fillText(codeValue, 0, 0);
    ctx.restore();

    ctx.restore();

    if (geom.cutLines) {
      ctx.strokeStyle = '#888888';
      ctx.lineWidth = Math.max(2, Math.round(0.35 * pxPerMm));
      ctx.beginPath();
      ctx.moveTo(r, 1); ctx.lineTo(W - r, 1); ctx.quadraticCurveTo(W - 1, 1, W - 1, r);
      ctx.lineTo(W - 1, H - r); ctx.quadraticCurveTo(W - 1, H - 1, W - r, H - 1);
      ctx.lineTo(r, H - 1); ctx.quadraticCurveTo(1, H - 1, 1, H - r);
      ctx.lineTo(1, r); ctx.quadraticCurveTo(1, 1, r, 1);
      ctx.closePath();
      ctx.stroke();
    }

    const link = document.createElement('a');
    link.download = `location-${codeValue}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
    showToast('HD PNG downloaded');
  } catch (err) {
    console.error(err);
    showToast('PNG export failed');
  }
}

/* === SECTION: BULK RACK / AISLE GENERATOR (WITH WALK-ORDER SORTING) === */
function fillSelect(selectId, options, defaultVal) {
  const el = document.getElementById(selectId);
  el.innerHTML = options.map(val => {
    const safe = escapeHtml(val);
    return `<option value="${safe}">${safe}</option>`;
  }).join('');
  if (defaultVal && options.includes(defaultVal)) el.value = defaultVal;
}

function initBulkDropdowns() {
  fillSelect('bulk-floor', FLOOR_OPTIONS, locState.floor);
  fillSelect('bulk-aisle-from', AISLE_OPTIONS, locState.aisle);
  fillSelect('bulk-aisle-to', AISLE_OPTIONS, locState.aisle);
  fillSelect('bulk-rack-from', RACK_OPTIONS, locState.rack);
  fillSelect('bulk-rack-to', RACK_OPTIONS, locState.rack);
  fillSelect('bulk-level-from', LEVEL_OPTIONS, LEVEL_OPTIONS[0]);
  fillSelect('bulk-level-to', LEVEL_OPTIONS, locState.level);
  fillSelect('bulk-bin-from', BIN_OPTIONS, BIN_OPTIONS[0]);
  fillSelect('bulk-bin-to', BIN_OPTIONS, BIN_OPTIONS[Math.min(3, BIN_OPTIONS.length - 1)]);
  setBulkPreset(bulkPreset);
}

function syncBulkFromSingle() {
  document.getElementById('bulk-floor').value = locState.floor;
  document.getElementById('bulk-aisle-from').value = locState.aisle;
  document.getElementById('bulk-aisle-to').value = locState.aisle;
  document.getElementById('bulk-rack-from').value = locState.rack;
  if (bulkPreset === 'rack') {
    document.getElementById('bulk-rack-to').value = locState.rack;
  } else {
    const fromIdx = RACK_OPTIONS.indexOf(locState.rack);
    const toIdx = RACK_OPTIONS.indexOf(document.getElementById('bulk-rack-to').value);
    if (toIdx < fromIdx) document.getElementById('bulk-rack-to').value = locState.rack;
  }
  updateBulkPreview();
  showToast(`Synced to ${locState.floor}-${locState.aisle}-${locState.rack}`);
}

function setBulkPreset(preset) {
  bulkPreset = preset;
  document.getElementById('preset-rack').classList.toggle('active', preset === 'rack');
  document.getElementById('preset-aisle').classList.toggle('active', preset === 'aisle');
  document.getElementById('preset-multi').classList.toggle('active', preset === 'multi');

  const aisleFrom = document.getElementById('bulk-aisle-from');
  const aisleTo = document.getElementById('bulk-aisle-to');
  const rackFrom = document.getElementById('bulk-rack-from');
  const rackTo = document.getElementById('bulk-rack-to');

  if (preset === 'rack') {
    aisleTo.value = aisleFrom.value;
    aisleTo.disabled = true;
    rackTo.value = rackFrom.value;
    rackTo.disabled = true;
  } else if (preset === 'aisle') {
    aisleTo.value = aisleFrom.value;
    aisleTo.disabled = true;
    rackTo.disabled = false;
    if (RACK_OPTIONS.indexOf(rackTo.value) <= RACK_OPTIONS.indexOf(rackFrom.value)) {
      const nextIdx = Math.min(RACK_OPTIONS.indexOf(rackFrom.value) + 5, RACK_OPTIONS.length - 1);
      rackTo.value = RACK_OPTIONS[nextIdx];
    }
  } else {
    aisleTo.disabled = false;
    rackTo.disabled = false;
    if (AISLE_OPTIONS.indexOf(aisleTo.value) <= AISLE_OPTIONS.indexOf(aisleFrom.value)) {
      const nextIdx = Math.min(AISLE_OPTIONS.indexOf(aisleFrom.value) + 1, AISLE_OPTIONS.length - 1);
      aisleTo.value = AISLE_OPTIONS[nextIdx];
    }
  }
  updateBulkPreview();
}

function setRackParity(parity) {
  rackParity = parity;
  document.getElementById('parity-all').classList.toggle('active', parity === 'all');
  document.getElementById('parity-odd').classList.toggle('active', parity === 'odd');
  document.getElementById('parity-even').classList.toggle('active', parity === 'even');
  updateBulkPreview();
}

function setBulkOrder(order) {
  bulkOrder = order === 'level' ? 'level' : 'rack';
  document.getElementById('order-rack').classList.toggle('active', bulkOrder === 'rack');
  document.getElementById('order-level').classList.toggle('active', bulkOrder === 'level');
  updateBulkPreview();
}

function handleBulkRangeChange(field, bound) {
  const options = BULK_OPTION_MAP[field];
  const fromEl = document.getElementById(`bulk-${field}-from`);
  const toEl = document.getElementById(`bulk-${field}-to`);

  if (toEl.disabled) {
    toEl.value = fromEl.value;
  } else {
    const fromIdx = options.indexOf(fromEl.value);
    const toIdx = options.indexOf(toEl.value);
    if (bound === 'from' && fromIdx > toIdx) toEl.value = fromEl.value;
    else if (bound === 'to' && toIdx < fromIdx) fromEl.value = toEl.value;
  }
  updateBulkPreview();
}

function computeBulkBatch() {
  const floor = document.getElementById('bulk-floor').value;
  const aFrom = AISLE_OPTIONS.indexOf(document.getElementById('bulk-aisle-from').value);
  const aTo = AISLE_OPTIONS.indexOf(document.getElementById('bulk-aisle-to').value);
  const rFrom = RACK_OPTIONS.indexOf(document.getElementById('bulk-rack-from').value);
  const rTo = RACK_OPTIONS.indexOf(document.getElementById('bulk-rack-to').value);
  const lFrom = LEVEL_OPTIONS.indexOf(document.getElementById('bulk-level-from').value);
  const lTo = LEVEL_OPTIONS.indexOf(document.getElementById('bulk-level-to').value);
  const bFrom = BIN_OPTIONS.indexOf(document.getElementById('bulk-bin-from').value);
  const bTo = BIN_OPTIONS.indexOf(document.getElementById('bulk-bin-to').value);

  const selectedRacks = [];
  for (let r = rFrom; r <= rTo; r++) {
    const rackNum = parseInt(RACK_OPTIONS[r], 10);
    if (rackParity === 'odd' && rackNum % 2 === 0) continue;
    if (rackParity === 'even' && rackNum % 2 !== 0) continue;
    selectedRacks.push(RACK_OPTIONS[r]);
  }

  const totalCount = (aTo - aFrom + 1) * selectedRacks.length * (lTo - lFrom + 1) * (bTo - bFrom + 1);
  if (totalCount > MAX_BULK_BATCH) return { totalCount, overLimit: true, codes: [] };

  const codes = [];
  if (bulkOrder === 'level') {
    // Walk-the-Aisle: Aisle -> Level -> Rack -> Bin
    for (let a = aFrom; a <= aTo; a++) {
      for (let l = lFrom; l <= lTo; l++) {
        for (const rack of selectedRacks) {
          for (let b = bFrom; b <= bTo; b++) {
            codes.push(`${floor}-${AISLE_OPTIONS[a]}-${rack}-${LEVEL_OPTIONS[l]}-${BIN_OPTIONS[b]}`);
          }
        }
      }
    }
  } else {
    // Bay-by-Bay: Aisle -> Rack -> Level -> Bin
    for (let a = aFrom; a <= aTo; a++) {
      for (const rack of selectedRacks) {
        for (let l = lFrom; l <= lTo; l++) {
          for (let b = bFrom; b <= bTo; b++) {
            codes.push(`${floor}-${AISLE_OPTIONS[a]}-${rack}-${LEVEL_OPTIONS[l]}-${BIN_OPTIONS[b]}`);
          }
        }
      }
    }
  }
  return { totalCount, overLimit: false, codes };
}

function formatPageEstimate(labelCount) {
  const geom = getActivePrintGeometry();
  const totalPrinted = labelCount * geom.copies;
  if (geom.mode === 'thermal') {
    return `${totalPrinted} thermal label${totalPrinted === 1 ? '' : 's'}`;
  }
  const paperTag = geom.paper === 'letter' ? 'Letter' : 'A4';
  const totalSlotsNeeded = totalPrinted > 0 ? totalPrinted + geom.skipSlots : 0;
  const pages = totalSlotsNeeded > 0 ? Math.ceil(totalSlotsNeeded / geom.perPage) : 0;
  return `${pages} ${paperTag} page${pages === 1 ? '' : 's'}${geom.copies > 1 ? ` (${geom.copies}×)` : ''}`;
}

function renderPreviewChips(containerId, codes) {
  const el = document.getElementById(containerId);
  if (!codes.length) {
    el.innerHTML = `<span class="preview-chip">No matching codes in current selection.</span>`;
    return;
  }
  const maxPreview = 12;
  if (codes.length <= maxPreview) {
    el.innerHTML = codes.map(c => `<span class="preview-chip">${escapeHtml(c)}</span>`).join('');
  } else {
    const head = codes.slice(0, maxPreview - 1).map(c => `<span class="preview-chip">${escapeHtml(c)}</span>`).join('');
    const more = codes.length - maxPreview;
    const tail = `<span class="preview-chip">${escapeHtml(codes[codes.length - 1])}</span>`;
    el.innerHTML = `${head}<span class="preview-chip more-chip">+${more} more</span>${tail}`;
  }
}

function updateBulkPreview() {
  const countBadge = document.getElementById('bulk-count-badge');
  const pagesBadge = document.getElementById('bulk-pages-badge');
  if (!countBadge) return;

  const { totalCount, overLimit, codes } = computeBulkBatch();
  countBadge.classList.toggle('over-limit', overLimit);

  if (overLimit) {
    countBadge.textContent = `${totalCount.toLocaleString()} labels (Max ${MAX_BULK_BATCH})`;
    pagesBadge.textContent = 'Narrow range';
    document.getElementById('bulk-preview-chips').innerHTML =
      `<span class="preview-chip">Please narrow range to ${MAX_BULK_BATCH} or fewer labels per batch.</span>`;
    return;
  }

  countBadge.textContent = `${totalCount} label${totalCount === 1 ? '' : 's'} ready`;
  pagesBadge.textContent = formatPageEstimate(totalCount);
  renderPreviewChips('bulk-preview-chips', codes);
}

function addCodesToHistory(codes, skipExisting) {
  if (!codes.length) { showToast('No codes to add'); return; }
  const existingSet = new Set(historyList.map(item => item.code));
  const toInsert = skipExisting ? codes.filter(c => !existingSet.has(c)) : codes;
  if (toInsert.length === 0) { showToast('All codes are already in the log'); return; }

  const nowBase = Date.now() * 1000;
  const timestamp = new Date().toLocaleString();
  const newEntries = toInsert.map((code, idx) => ({ id: nowBase + idx, code, timestamp }));

  historyList = [...newEntries, ...historyList];
  newEntries.forEach(entry => selectedIdsSet.add(entry.id));
  safeStorageSet('wmsMergedHistory', JSON.stringify(historyList));

  filterHistory();
  updateDuplicateAndStickyUI();
  const skipped = codes.length - toInsert.length;
  showToast(skipped > 0
    ? `Added ${toInsert.length} (${skipped} duplicate${skipped === 1 ? '' : 's'} skipped)`
    : `Added ${toInsert.length} location${toInsert.length === 1 ? '' : 's'}`);
}

function addBulkToHistory() {
  const { totalCount, overLimit, codes } = computeBulkBatch();
  if (overLimit) { showToast(`Limit is ${MAX_BULK_BATCH} labels per batch (${totalCount} selected)`); return; }
  addCodesToHistory(codes, document.getElementById('bulk-skip-dupes').checked);
}

function printBulkDirectly() {
  const { totalCount, overLimit, codes } = computeBulkBatch();
  if (overLimit) { showToast(`Limit is ${MAX_BULK_BATCH} labels per batch (${totalCount} selected)`); return; }
  if (!codes.length) { showToast('No matching labels to print'); return; }
  triggerAlignedPrint(codes);
}

function downloadBulkPDF() {
  const { totalCount, overLimit, codes } = computeBulkBatch();
  if (overLimit) { showToast(`Limit is ${MAX_BULK_BATCH} labels per batch (${totalCount} selected)`); return; }
  if (!codes.length) { showToast('No matching labels to export'); return; }
  downloadCodesPDF(codes, 'wms_bulk_labels');
}

/* === SECTION: PASTE / IMPORT CUSTOM LIST === */
function parsePastedCodes() {
  const raw = document.getElementById('paste-list-input').value || '';
  const dedupe = document.getElementById('paste-dedupe-input').checked;
  const lines = raw.split(/\r?\n/);
  const parsed = [];

  for (let line of lines) {
    line = line.trim();
    if (!line) continue;
    if (/^(timestamp|location|location_code|code|bin)/i.test(line)) continue;

    const csvCols = line.split(/[,;\t]+/).map(c => c.replace(/^["']|["']$/g, '').trim()).filter(Boolean);
    if (csvCols.length >= 2 && /\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}/.test(csvCols[0])) {
      parsed.push(csvCols[1].toUpperCase());
    } else {
      csvCols.forEach(token => parsed.push(token.toUpperCase()));
    }
  }
  return dedupe ? [...new Set(parsed)] : parsed;
}

function updatePastePreview() {
  const countBadge = document.getElementById('paste-count-badge');
  const pagesBadge = document.getElementById('paste-pages-badge');
  if (!countBadge) return;

  const codes = parsePastedCodes();
  const overLimit = codes.length > MAX_BULK_BATCH;
  countBadge.classList.toggle('over-limit', overLimit);

  if (overLimit) {
    countBadge.textContent = `${codes.length} codes (Max ${MAX_BULK_BATCH})`;
    pagesBadge.textContent = 'Split list';
  } else {
    countBadge.textContent = `${codes.length} code${codes.length === 1 ? '' : 's'} detected`;
    pagesBadge.textContent = formatPageEstimate(codes.length);
  }
  renderPreviewChips('paste-preview-chips', codes);
}

function handleListFileImport(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    document.getElementById('paste-list-input').value = e.target.result || '';
    updatePastePreview();
    showToast(`Loaded ${file.name}`);
  };
  reader.readAsText(file);
  event.target.value = '';
}

function clearPasteInput() {
  document.getElementById('paste-list-input').value = '';
  updatePastePreview();
}

function addPasteListToHistory() {
  const codes = parsePastedCodes();
  if (codes.length > MAX_BULK_BATCH) { showToast(`Max ${MAX_BULK_BATCH} codes per import`); return; }
  addCodesToHistory(codes, document.getElementById('paste-skip-log-dupes').checked);
}

function printPasteListDirectly() {
  const codes = parsePastedCodes();
  if (!codes.length) { showToast('Paste or import at least one code first'); return; }
  if (codes.length > MAX_BULK_BATCH) { showToast(`Max ${MAX_BULK_BATCH} codes per print batch`); return; }
  triggerAlignedPrint(codes);
}

function downloadPastePDF() {
  const codes = parsePastedCodes();
  if (!codes.length) { showToast('Paste or import at least one code first'); return; }
  if (codes.length > MAX_BULK_BATCH) { showToast(`Max ${MAX_BULK_BATCH} codes per PDF batch`); return; }
  downloadCodesPDF(codes, 'wms_reprint_list');
}

/* === SECTION: SAVED LOCATIONS LOG (WITH DUPLICATE GUARD & UNDO) === */
function loadFromHistoryById(id) {
  const item = historyList.find(i => i.id === id);
  if (!item) return;
  document.getElementById('builder-input').value = item.code;
  handleDirectCodeInput(item.code);
  switchBuilderTab('single');
  showToast(`Loaded ${item.code}`);
}

function saveToHistory() {
  const codeValue = getCurrentLocationCode();
  const now = Date.now();

  // Duplicate guard: warns on first tap, allows saving on second tap within 4 seconds
  if (isCodeInHistory(codeValue)) {
    if (lastDupWarn.code !== codeValue || (now - lastDupWarn.time) > 4000) {
      lastDupWarn = { code: codeValue, time: now };
      showToast(`${codeValue} is already in log — tap Save again to duplicate`);
      return;
    }
  }
  lastDupWarn = { code: '', time: 0 };

  const entry = { id: now, code: codeValue, timestamp: new Date().toLocaleString() };
  historyList.unshift(entry);
  selectedIdsSet.add(entry.id);
  safeStorageSet('wmsMergedHistory', JSON.stringify(historyList));
  filterHistory();
  updateDuplicateAndStickyUI();
  showToast(`Saved ${codeValue}`);
}

function snapshotHistoryForUndo() {
  return {
    list: historyList.map(item => ({ ...item })),
    selected: new Set(selectedIdsSet)
  };
}

function restoreHistorySnapshot(snap, msg = 'Restored deleted logs') {
  historyList = snap.list;
  selectedIdsSet = snap.selected;
  safeStorageSet('wmsMergedHistory', JSON.stringify(historyList));
  filterHistory();
  updateDuplicateAndStickyUI();
  showToast(msg);
}

function renderFilterChips() {
  const bar = document.getElementById('filter-chips-bar');
  if (historyList.length === 0) { bar.innerHTML = ''; activeFilterChip = 'ALL'; return; }

  const floors = new Set();
  const aisles = new Set();
  historyList.forEach(item => {
    const parts = item.code.split('-');
    if (parts.length >= 2) {
      floors.add(parts[0]);
      aisles.add(`${parts[0]}-${parts[1]}`);
    }
  });

  const chips = [{ key: 'ALL', label: `All (${historyList.length})` }];
  [...floors].sort().forEach(f => chips.push({ key: `F:${f}`, label: f }));
  [...aisles].sort().forEach(fa => chips.push({ key: `A:${fa}`, label: fa }));

  if (!chips.some(c => c.key === activeFilterChip)) activeFilterChip = 'ALL';

  bar.innerHTML = chips.map(c =>
    `<button type="button" class="filter-chip ${c.key === activeFilterChip ? 'active' : ''}" onclick="setFilterChip('${escapeHtml(c.key)}')">${escapeHtml(c.label)}</button>`
  ).join('');
}

function setFilterChip(key) {
  activeFilterChip = key;
  filterHistory();
}

function getFilteredAndSortedHistory() {
  const query = document.getElementById('search-box').value.trim().toLowerCase();
  const sortMode = document.getElementById('log-sort').value;

  let list = historyList.filter(item => {
    if (query && !item.code.toLowerCase().includes(query)) return false;
    if (activeFilterChip !== 'ALL') {
      const parts = item.code.split('-');
      if (activeFilterChip.startsWith('F:') && parts[0] !== activeFilterChip.slice(2)) return false;
      if (activeFilterChip.startsWith('A:') && `${parts[0]}-${parts[1]}` !== activeFilterChip.slice(2)) return false;
    }
    return true;
  });

  if (sortMode === 'asc') {
    list = [...list].sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
  } else if (sortMode === 'desc') {
    list = [...list].sort((a, b) => b.code.localeCompare(a.code, undefined, { numeric: true }));
  }
  return list;
}

function filterHistory() {
  renderFilterChips();
  renderHistory(getFilteredAndSortedHistory());
}

function renderHistory(list) {
  const ul = document.getElementById('history-list');
  const showLevelDot = document.getElementById('opt-level-color').checked;
  document.getElementById('log-count').textContent =
    list.length === historyList.length
      ? `${historyList.length} saved`
      : `${list.length} of ${historyList.length} shown`;

  if (list.length === 0) {
    ul.innerHTML = `<li class="empty-log">${historyList.length ? 'No logs match current filter.' : 'No saved locations yet.'}</li>`;
    syncSelectionUI();
    return;
  }

  ul.innerHTML = list.map(item => {
    const checked = selectedIdsSet.has(item.id) ? 'checked' : '';
    const dotHtml = showLevelDot
      ? `<span class="hist-level-dot" style="background:${getLevelColor(item.code)};"></span>`
      : '';
    return `
      <li class="hist-item">
        <label class="hist-code">
          <input type="checkbox" class="hist-checkbox" value="${item.id}" ${checked} onchange="toggleItemSelection(${item.id}, this.checked)">
          ${dotHtml}
          <span>${escapeHtml(item.code)}</span>
        </label>
        <div class="hist-actions">
          <button type="button" class="mini-btn btn-secondary" title="Load into builder" onclick="loadFromHistoryById(${item.id})">👁️</button>
          <button type="button" class="mini-btn btn-danger" title="Delete" onclick="requestDeleteSingle(${item.id})">✕</button>
        </div>
      </li>
    `;
  }).join('');

  syncSelectionUI();
}

function toggleItemSelection(id, isChecked) {
  if (isChecked) selectedIdsSet.add(id);
  else selectedIdsSet.delete(id);
  syncSelectionUI();
}

function syncSelectionUI() {
  const visibleBoxes = Array.from(document.querySelectorAll('.hist-checkbox'));
  const checkedVisible = visibleBoxes.filter(cb => cb.checked);
  const count = checkedVisible.length;
  const copies = Number(document.getElementById('opt-copies').value) || 1;

  const allVisibleChecked = visibleBoxes.length > 0 && count === visibleBoxes.length;
  document.getElementById('toggle-all-btn').textContent = allVisibleChecked ? 'Deselect Shown' : 'Select Shown';

  const printBtn = document.getElementById('btn-print-selected');
  const pdfBtn = document.getElementById('btn-pdf-selected');
  const delBtn = document.getElementById('btn-delete-selected');

  const countTag = copies > 1 ? `${count} × ${copies}` : `${count}`;
  printBtn.disabled = count === 0;
  printBtn.textContent = `🖨️ Print (${countTag})`;
  pdfBtn.disabled = count === 0;
  pdfBtn.textContent = `📄 Save PDF (${countTag})`;
  delBtn.disabled = count === 0;
  delBtn.textContent = `🗑️ Delete (${count})`;
}

function toggleSelectAll() {
  const visibleBoxes = Array.from(document.querySelectorAll('.hist-checkbox'));
  if (visibleBoxes.length === 0) return;
  const shouldCheck = !visibleBoxes.every(cb => cb.checked);
  visibleBoxes.forEach(cb => {
    cb.checked = shouldCheck;
    const id = Number(cb.value);
    if (shouldCheck) selectedIdsSet.add(id);
    else selectedIdsSet.delete(id);
  });
  syncSelectionUI();
}

function requestDeleteSingle(id) {
  const snap = snapshotHistoryForUndo();
  const removed = historyList.find(i => i.id === id);
  historyList = historyList.filter(i => i.id !== id);
  selectedIdsSet.delete(id);
  safeStorageSet('wmsMergedHistory', JSON.stringify(historyList));
  filterHistory();
  updateDuplicateAndStickyUI();
  showToast(`Deleted ${removed ? removed.code : 'location'}`, () => restoreHistorySnapshot(snap, 'Location restored'));
}

function requestDeleteSelected() {
  const visibleIds = Array.from(document.querySelectorAll('.hist-checkbox:checked')).map(cb => Number(cb.value));
  if (visibleIds.length === 0) return;
  openModal(`Delete ${visibleIds.length} selected location(s)?`, () => {
    const snap = snapshotHistoryForUndo();
    const removeSet = new Set(visibleIds);
    historyList = historyList.filter(i => !removeSet.has(i.id));
    visibleIds.forEach(id => selectedIdsSet.delete(id));
    safeStorageSet('wmsMergedHistory', JSON.stringify(historyList));
    filterHistory();
    updateDuplicateAndStickyUI();
    showToast(`Deleted ${visibleIds.length} log(s)`, () => restoreHistorySnapshot(snap, `Restored ${visibleIds.length} log(s)`));
  });
}

function requestClearHistory() {
  if (historyList.length === 0) { showToast('Log is already empty'); return; }
  openModal('Clear ALL saved locations?', () => {
    const snap = snapshotHistoryForUndo();
    const count = historyList.length;
    historyList = [];
    selectedIdsSet.clear();
    safeStorageRemove('wmsMergedHistory');
    filterHistory();
    updateDuplicateAndStickyUI();
    showToast(`Cleared ${count} log(s)`, () => restoreHistorySnapshot(snap, `Restored ${count} log(s)`));
  });
}

function exportCSV() {
  if (historyList.length === 0) { showToast('No logs to export'); return; }
  const csv = 'Timestamp,Location_Code\n' +
    historyList.map(i => `"${i.timestamp}","${i.code.replace(/"/g, '""')}"`).join('\n');
  const link = document.createElement('a');
  link.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
  link.download = 'wms_locations_export.csv';
  link.click();
}

/* === SECTION: UNIVERSAL PRINT ENGINE === */
function buildDynamicPrintCSS(geom) {
  const isSingle = geom.layout === 'single';
  const qrMm = Number(Math.min(geom.h * 0.70, geom.w * (isSingle ? 0.28 : 0.20)).toFixed(2));
  const padX = Number(Math.max(2, geom.w * 0.038).toFixed(2));
  const barH = Number(Math.max(1.2, geom.h * 0.065).toFixed(2));
  const borderCSS = geom.cutLines ? '0.35mm solid #888888' : 'none';
  const radiusCSS = geom.mode === 'thermal' ? '0mm' : '2mm';

  let layoutCSS = '';
  if (geom.mode === 'thermal') {
    layoutCSS = `
      @page { size: ${geom.w}mm ${geom.h}mm; margin: 0mm; }
      @media print {
        html, body, #print-area { width: ${geom.w}mm !important; }
        #label-grid { display: block !important; width: ${geom.w}mm !important; }
        .print-sticker { page-break-after: always !important; break-after: page !important; }
        .print-sticker:last-child { page-break-after: auto !important; break-after: auto !important; }
      }
    `;
  } else {
    const pageToken = geom.paper === 'letter' ? 'letter' : 'A4';
    const usableW = Number((geom.pageW - 20).toFixed(1));
    layoutCSS = `
      @page { size: ${pageToken} portrait; margin: ${geom.topMarginMm}mm 10mm 8mm 10mm; }
      @media print {
        html, body, #print-area { width: ${usableW}mm !important; }
        #label-grid {
          display: grid !important;
          width: ${usableW}mm !important;
          margin-left: ${geom.leftOffsetMm}mm !important;
          grid-template-columns: repeat(${geom.cols}, ${geom.w}mm) !important;
          column-gap: ${geom.colGap}mm !important;
          row-gap: ${geom.rowGap}mm !important;
          justify-content: center !important;
          align-content: start !important;
        }
      }
    `;
  }

  return `
    ${layoutCSS}
    @media print {
      .print-sticker {
        width: ${geom.w}mm !important;
        height: ${geom.h}mm !important;
        padding: 0 ${padX}mm !important;
        border: ${borderCSS} !important;
        border-radius: ${radiusCSS} !important;
      }
      .print-sticker .print-qr {
        width: ${qrMm}mm !important;
        height: ${qrMm}mm !important;
      }
      .print-sticker .print-level-top,
      .print-sticker .print-level-bottom {
        height: ${barH}mm !important;
      }
    }
  `;
}

function buildStickersHTML(codes, geom) {
  const isSingle = geom.layout === 'single';
  const expanded = [];
  codes.forEach(code => {
    for (let c = 0; c < geom.copies; c++) expanded.push(code);
  });

  const spacerCount = geom.mode === 'a4' ? geom.skipSlots : 0;
  const spacersHTML = spacerCount > 0
    ? new Array(spacerCount).fill('<div class="print-sticker print-spacer" aria-hidden="true"></div>').join('')
    : '';

  const cardsHTML = expanded.map(code => {
    const dataUrl = OfflineQR.toDataURL(code, 320, 2, geom.ecLevel);
    const safeCode = escapeHtml(code);
    const textSvg = buildFittedTextSVG(code, geom);
    const barHtml = geom.levelColor
      ? `<div class="print-level-top" style="background:${getLevelColor(code)} !important;"></div>
         <div class="print-level-bottom" style="background:${getLevelColor(code)} !important;"></div>`
      : '';
    const rightQrHtml = isSingle ? '' : `<div class="print-qr"><img src="${dataUrl}" alt="QR ${safeCode}"></div>`;
    return `
      <div class="print-sticker">
        ${barHtml}
        <div class="print-qr"><img src="${dataUrl}" alt="QR ${safeCode}"></div>
        <div class="print-code-text">${textSvg}</div>
        ${rightQrHtml}
      </div>
    `;
  }).join('');

  return spacersHTML + cardsHTML;
}

function buildStandalonePrintSheetHTML(codes, geom) {
  const isSingle = geom.layout === 'single';
  const qrMm = Number(Math.min(geom.h * 0.70, geom.w * (isSingle ? 0.28 : 0.20)).toFixed(2));
  const padX = Number(Math.max(2, geom.w * 0.038).toFixed(2));
  const barH = Number(Math.max(1.2, geom.h * 0.065).toFixed(2));
  const borderCSS = geom.cutLines ? '0.35mm solid #888888' : 'none';
  const radiusCSS = geom.mode === 'thermal' ? '0mm' : '2mm';
  const stickersHTML = buildStickersHTML(codes, geom);
  const totalCount = codes.length * geom.copies;
  const usableW = Number((geom.pageW - 20).toFixed(1));
  const paperLabel = geom.paper === 'letter' ? 'US Letter' : 'A4';

  const gridScreenCSS = geom.mode === 'thermal'
    ? `display: flex; flex-direction: column; align-items: center; gap: 6mm;`
    : `display: grid; width: ${usableW}mm; margin: 0 auto; grid-template-columns: repeat(${geom.cols}, ${geom.w}mm); column-gap: ${geom.colGap}mm; row-gap: ${geom.rowGap}mm; justify-content: center;`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Print Labels (${totalCount})</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
      background: #e2e8f0;
      padding: 16px;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .toolbar {
      max-width: 720px;
      margin: 0 auto 16px auto;
      background: #0f172a;
      color: #ffffff;
      padding: 12px 16px;
      border-radius: 10px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
    }
    .toolbar-info { font-size: 14px; font-weight: 700; }
    .toolbar-btns { display: flex; gap: 8px; }
    .tb-btn { padding: 9px 16px; border: none; border-radius: 7px; font-size: 14px; font-weight: 700; cursor: pointer; }
    .tb-print { background: #2563eb; color: #fff; }
    .tb-close { background: #475569; color: #fff; }
    .sheet-preview {
      background: #ffffff;
      width: fit-content;
      margin: 0 auto;
      padding: 10mm;
      box-shadow: 0 4px 16px rgba(0,0,0,0.12);
    }
    #label-grid { ${gridScreenCSS} }
    .print-sticker {
      position: relative;
      width: ${geom.w}mm;
      height: ${geom.h}mm;
      padding: 0 ${padX}mm;
      border: ${borderCSS};
      border-radius: ${radiusCSS};
      background: #ffffff;
      display: flex;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      overflow: hidden;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .print-sticker.print-spacer {
      border: 0.35mm dashed #cbd5e1;
      background: #f8fafc;
    }
    .print-level-top, .print-level-bottom { position: absolute; left: 0; right: 0; height: ${barH}mm; }
    .print-level-top { top: 0; }
    .print-level-bottom { bottom: 0; }
    .print-qr { width: ${qrMm}mm; height: ${qrMm}mm; flex-shrink: 0; }
    .print-qr img { width: 100%; height: 100%; display: block; object-fit: contain; image-rendering: pixelated; }
    .print-code-text {
      flex: 1 1 0;
      min-width: 0;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      padding: 0;
    }
    .print-code-text svg { width: 100%; height: 100%; display: block; }
    ${buildDynamicPrintCSS(geom)}
    @media print {
      body { background: #ffffff !important; padding: 0 !important; }
      .toolbar { display: none !important; }
      .sheet-preview { padding: 0 !important; box-shadow: none !important; margin: 0 !important; width: auto !important; }
      .print-sticker.print-spacer { visibility: hidden !important; border-color: transparent !important; background: transparent !important; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <div class="toolbar-info">🖨️ ${totalCount} Label${totalCount === 1 ? '' : 's'} Ready (${geom.mode === 'thermal' ? `Thermal ${geom.w}×${geom.h}mm` : `${paperLabel} Grid · ${geom.w}×${geom.h}mm${geom.skipSlots ? ` · Skip ${geom.skipSlots}` : ''}`})</div>
    <div class="toolbar-btns">
      <button class="tb-btn tb-print" onclick="window.print()">🖨️ Print Now</button>
      <button class="tb-btn tb-close" onclick="window.close()">Close</button>
    </div>
  </div>
  <div class="sheet-preview">
    <div id="print-area"><div id="label-grid">${stickersHTML}</div></div>
  </div>
  <script>
    window.addEventListener('load', function() {
      var imgs = Array.from(document.querySelectorAll('img'));
      Promise.all(imgs.map(function(i) { return i.decode ? i.decode().catch(function(){}) : Promise.resolve(); }))
        .then(function() { setTimeout(function() { window.print(); }, 250); });
    });
  <\/script>
</body>
</html>`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function downloadCodesPDF(codes, filenamePrefix = 'wms_labels') {
  if (!codes || codes.length === 0) return;
  try {
    const geom = getActivePrintGeometry();
    const pdfBlob = VectorPDF.buildPDFBlob(codes, geom, LEVEL_PALETTE);
    const suffix = geom.mode === 'thermal'
      ? `thermal_${geom.w}x${geom.h}mm`
      : `${geom.paper.toUpperCase()}_${geom.w}x${geom.h}mm`;
    downloadBlob(pdfBlob, `${filenamePrefix}_${suffix}.pdf`);
    showToast(`PDF downloaded (${codes.length * geom.copies} label${codes.length * geom.copies === 1 ? '' : 's'})`);
  } catch (err) {
    console.error(err);
    showToast('PDF generation error');
  }
}

function retryDownloadPendingPDF() {
  if (lastPrintCodes.length) downloadCodesPDF(lastPrintCodes, 'wms_labels');
}

function downloadPendingPrintHTML() {
  if (!lastPrintCodes.length) return;
  const geom = getActivePrintGeometry();
  const html = buildStandalonePrintSheetHTML(lastPrintCodes, geom);
  downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), 'wms_print_sheet.html');
  showToast('Print sheet HTML downloaded — open it in Chrome to print');
}

function triggerAlignedPrint(codes) {
  if (!codes || codes.length === 0) return;
  lastPrintCodes = [...codes];
  const geom = getActivePrintGeometry();

  if (isEmbeddedInIframe()) {
    const html = buildStandalonePrintSheetHTML(codes, geom);
    let popupSucceeded = false;

    try {
      const printWin = window.open('', '_blank');
      if (printWin && printWin.document) {
        printWin.document.open();
        printWin.document.write(html);
        printWin.document.close();
        printWin.focus();
        popupSucceeded = true;
        showToast('Opened print sheet in new tab');
      }
    } catch (err) {
      popupSucceeded = false;
    }

    if (!popupSucceeded) {
      downloadCodesPDF(codes, 'wms_labels');
      openPrintFallbackModal(
        'Your browser or Google Sites blocked the print popup. We automatically downloaded a print-ready exact-size PDF instead — simply open the downloaded PDF and print at 100% scale!'
      );
    }
    return;
  }

  document.getElementById('dynamic-print-style').textContent = buildDynamicPrintCSS(geom);
  const grid = document.getElementById('label-grid');
  grid.innerHTML = buildStickersHTML(codes, geom);

  const imgs = Array.from(grid.querySelectorAll('img'));
  Promise.all(imgs.map(img => (img.decode ? img.decode().catch(() => {}) : Promise.resolve())))
    .then(() => {
      requestAnimationFrame(() => window.print());
    });
}

function printSingle() {
  triggerAlignedPrint([getCurrentLocationCode()]);
}

function downloadSinglePDF() {
  const code = getCurrentLocationCode();
  downloadCodesPDF([code], `label_${code}`);
}

function getSelectedOrderedCodes() {
  const checkedIds = new Set(
    Array.from(document.querySelectorAll('.hist-checkbox:checked')).map(cb => Number(cb.value))
  );
  if (checkedIds.size === 0) return [];
  return getFilteredAndSortedHistory().filter(item => checkedIds.has(item.id)).map(item => item.code);
}

function printSelectedGrid() {
  const codes = getSelectedOrderedCodes();
  if (codes.length === 0) { showToast('Select at least 1 location to print'); return; }
  triggerAlignedPrint(codes);
}

function downloadSelectedPDF() {
  const codes = getSelectedOrderedCodes();
  if (codes.length === 0) { showToast('Select at least 1 location to export'); return; }
  downloadCodesPDF(codes, 'wms_selected_labels');
}

/* === SECTION: INITIALIZATION === */
function restorePrintPrefsUI() {
  document.getElementById('meta-small').textContent = `${PRESET_SPECS.small.w}×${PRESET_SPECS.small.h}mm`;
  document.getElementById('meta-medium').textContent = `${PRESET_SPECS.medium.w}×${PRESET_SPECS.medium.h}mm`;
  document.getElementById('meta-large').textContent = `${PRESET_SPECS.large.w}×${PRESET_SPECS.large.h}mm`;

  const sizeRadio = document.querySelector(`input[name="labelSize"][value="${printPrefs.size}"]`);
  if (sizeRadio) sizeRadio.checked = true;
  document.getElementById('custom-dims-box').classList.toggle('visible', printPrefs.size === 'custom');
  document.getElementById('custom-w').value = printPrefs.customW;
  document.getElementById('custom-h').value = printPrefs.customH;
  document.getElementById('custom-cols').value = printPrefs.customCols;
  document.getElementById('custom-gap').value = printPrefs.customGap;
  document.getElementById('custom-size-meta').textContent = `${printPrefs.customW}×${printPrefs.customH}mm`;

  document.getElementById('calib-paper').value = printPrefs.paper === 'letter' ? 'letter' : 'a4';
  document.getElementById('calib-skip-slots').value = String(printPrefs.skipSlots || 0);
  document.getElementById('calib-top-mm').value = String(printPrefs.topMarginMm ?? 10);
  document.getElementById('calib-left-mm').value = String(printPrefs.leftOffsetMm || 0);

  document.getElementById('opt-cut-lines').checked = !!printPrefs.cutLines;
  document.getElementById('opt-level-color').checked = !!printPrefs.levelColor;
  document.getElementById('opt-copies').value = String(printPrefs.copies || 1);
  document.getElementById('opt-ec-level').value = printPrefs.ecLevel === 'H' ? 'H' : 'M';
  document.getElementById('opt-layout').value = printPrefs.layout === 'single' ? 'single' : 'dual';

  setPrintMode(printPrefs.mode || 'a4');
}

async function initApp() {
  await loadRemoteConfig();
  warehouseConfig = loadJSON('wmsWarehouseConfig', DEFAULT_WAREHOUSE_CONFIG);

  document.getElementById('version-badge').textContent = APP_VERSION;
  document.title = `WMS Location Label Builder (${APP_VERSION})`;
  if (isEmbeddedInIframe()) {
    document.getElementById('embed-badge').classList.add('visible');
  }

  document.getElementById('modal-confirm-btn').addEventListener('click', () => {
    if (typeof pendingModalAction === 'function') pendingModalAction();
    closeModal();
  });

  rebuildOptionArrays();
  renderAllBuilderButtons();
  renderProfilesDropdown();
  restorePrintPrefsUI();
  initBulkDropdowns();
  document.getElementById('builder-input').value = getCurrentLocationCode();
  updateLabel();
  updatePastePreview();
  filterHistory();
  setupMobileStickyObserver();

  if ('serviceWorker' in navigator && location.protocol === 'https:' && !isEmbeddedInIframe()) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

window.addEventListener('DOMContentLoaded', initApp);
