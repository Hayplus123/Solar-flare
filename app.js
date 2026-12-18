const ENDPOINTS = {
    kp: 'https://services.swpc.noaa.gov/json/planetary_k_index_1m.json',
    xray: 'https://services.swpc.noaa.gov/json/goes/primary/xrays-6-hour.json',
    solarWind: 'https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json',
    imf: 'https://services.swpc.noaa.gov/json/rtsw/rtsw_mag_1m.json',
    noaa3DayKp: 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json',
    noaaFlareProb: 'https://services.swpc.noaa.gov/json/solar_probabilities.json'
};

const GAS_ALERT_URL = 'https://script.google.com/macros/s/AKfycbys99AC4kvUTWytVrMur4mPFBqxnd2r4tpYPLi7TbOcxscCdccETYKq8JJCUa8USHtr/exec';
// Columns: A=Timestamp, B=Kp, C=Flare, D=X-Ray Flux (W/m²), E=WindSpeed, F=WindDensity, G=Next Predicted Kp, H=Predicted Kp Time (UTC), I=Flare Prob, J=Forecast JSON
const SHEET_CSV_URL = 'https://docs.google.com/spreadsheets/d/1uVUNHmMixQ4FHuhcjaZVHm2jGaB7an5TQ04h72rzCXA/gviz/tq?tqx=out:csv&sheet=Telemetry_Logs';
const LAST_ROWS_LIMIT = 100;
const FAILURE_THRESHOLD = 3;
const FALLBACK_SYNC_INTERVAL_MS = 30000;

let isSimulationMode = false;
let backendWasDown = false;
let isSyncing = false;
let isFetching = false;
let isScheduledFallbackSyncing = false;
let consecutiveBackendFailures = 0;
let plannedFallbackActive = false;
let lastOnlineTimeMs = Date.now();
let fallbackSyncTimer = null;

let weatherChart = null;
let probSummaryChart = null;
let kpForecastChart = null;
let flareForecastChart = null;
let currentChartType = 'kp';      // 'kp' or 'flare'
let currentTimeRange = '30m';     // '30m' or '24h'

// Rolling history buffer (up to last 100 rows) & Pending Backend Sync Queue
let telemetryHistory = [];
let offlineQueue = [];
let lastSheetTimestampMs = 0;
let kpForecastSlots = [];
let notificationTimer = null;

let latestObservationalData = {
    bz: 0,
    noaaMClassProb: null,
    noaaXClassProb: null,
    noaaMaxForecastKp: null,
    nextPredictedKp: '',
    nextPredictedTime: '',
    flareProbText: ''
};

let plannedAnchorState = {
    kp: 2.0,
    flux: 1e-7,
    windSpeed: 410,
    windDensity: 5.2,
    baseKpProb: 15,
    baseFlareProb: 15
};

// --- DAILY PERSISTENCE & LOCAL STORAGE INITIALIZATION (Cache Buster v2) ---
const STORAGE_VERSION = 'v2_clean';
const savedVersion = localStorage.getItem('solar_storage_version');
const todayUtcStr = new Date().toISOString().slice(0, 10);
const savedDate = localStorage.getItem('solar_date');

let previousKp = null;
let previousFlareScore = null;

if (savedVersion === STORAGE_VERSION && savedDate === todayUtcStr) {
    try {
        const savedHistory = localStorage.getItem('solar_history');
        if (savedHistory) telemetryHistory = JSON.parse(savedHistory).slice(-LAST_ROWS_LIMIT);

        const savedKp = localStorage.getItem('solar_prev_kp');
        if (savedKp !== null) previousKp = parseFloat(savedKp);

        const savedFlare = localStorage.getItem('solar_prev_flare');
        if (savedFlare !== null) previousFlareScore = parseFloat(savedFlare);

        const savedQueue = localStorage.getItem('solar_offline_queue');
        if (savedQueue) offlineQueue = JSON.parse(savedQueue);

        const savedLastOnline = localStorage.getItem('solar_last_online_ms');
        if (savedLastOnline && !isNaN(Number(savedLastOnline))) {
            lastOnlineTimeMs = Number(savedLastOnline);
        }

        const savedPlanned = localStorage.getItem('solar_planned_snapshot');
        if (savedPlanned) {
            const parsedPlanned = JSON.parse(savedPlanned);
            if (parsedPlanned && parsedPlanned.state) {
                plannedAnchorState = { ...plannedAnchorState, ...parsedPlanned.state };
            }
            if (parsedPlanned && parsedPlanned.lastOnlineTimeMs && !isNaN(Number(parsedPlanned.lastOnlineTimeMs))) {
                lastOnlineTimeMs = Number(parsedPlanned.lastOnlineTimeMs);
            }
        }
    } catch (e) {
        console.warn('Error loading local storage:', e);
    }
} else {
    localStorage.removeItem('solar_history');
    localStorage.removeItem('solar_prev_kp');
    localStorage.removeItem('solar_prev_flare');
    localStorage.removeItem('solar_offline_queue');
    localStorage.removeItem('solar_planned_snapshot');
    localStorage.removeItem('solar_last_online_ms');
    localStorage.setItem('solar_storage_version', STORAGE_VERSION);
    localStorage.setItem('solar_date', todayUtcStr);
    telemetryHistory = [];
}

function markOnlineNow(tsMs = Date.now()) {
    lastOnlineTimeMs = Number(tsMs) || Date.now();
    try {
        localStorage.setItem('solar_last_online_ms', String(lastOnlineTimeMs));
    } catch (e) {
        console.warn('Failed to persist lastOnlineTimeMs:', e);
    }
}

function formatElapsedSinceLastOnline(elapsedMs) {
    const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
}

function getBackendUrl() {
    return (localStorage.getItem('solar_gas_url') || GAS_ALERT_URL).trim();
}

function hasInternetConnection() {
    return navigator.onLine !== false;
}

function showNotification(message, variant = 'info') {
    const el = document.getElementById('sync-notification');
    if (!el) return;

    const borderMap = {
        info: '#3b82f6',
        warn: '#f59e0b',
        success: '#10b981',
        error: '#ef4444'
    };

    el.textContent = message;
    el.style.borderLeftColor = borderMap[variant] || '#3b82f6';
    el.style.display = 'block';

    if (notificationTimer) clearTimeout(notificationTimer);
    notificationTimer = setTimeout(() => {
        el.style.display = 'none';
    }, 6000);
}

// App Initialization
document.addEventListener('DOMContentLoaded', () => {
    initClock();
    initChart();
    initProbChart();
    initForecastCharts();
    initEmailIntegration();

    if (telemetryHistory.length > 0) {
        updateChartDisplay();
        const lastItem = telemetryHistory[telemetryHistory.length - 1];
        plannedAnchorState.kp = Number(lastItem.kp) || plannedAnchorState.kp;
        plannedAnchorState.flux = Number(lastItem.flux) || plannedAnchorState.flux;
        plannedAnchorState.windSpeed = Number(lastItem.windSpeed) || plannedAnchorState.windSpeed;
        plannedAnchorState.windDensity = Number(lastItem.windDensity) || plannedAnchorState.windDensity;
        if (lastItem.timestampMs && lastItem.timestampMs > lastOnlineTimeMs) {
            lastOnlineTimeMs = lastItem.timestampMs;
        }
    } else {
        updateUI({
            kp: plannedAnchorState.kp,
            xrayFlux: plannedAnchorState.flux,
            solarWindSpeed: plannedAnchorState.windSpeed,
            solarWindDensity: plannedAnchorState.windDensity
        }, false);
    }

    if (!hasInternetConnection()) {
        showNoInternetBanner(true);
        activateAndSaveTimeBasedOffline(false, true);
    } else {
        showNoInternetBanner(false);
    }

    runSyncCycle();
    startScheduledFallbackSync();

    let lastFetchedSecond = -1;
    setInterval(() => {
        const now = new Date();
        const sec = now.getSeconds();
        if (sec % 5 === 0 && sec !== lastFetchedSecond) {
            lastFetchedSecond = sec;
            if (!hasInternetConnection() || plannedFallbackActive) {
                stepTimeBasedOffline(true);
            } else {
                fetchData(true);
            }
        }
    }, 1000);

    const refreshBtn = document.getElementById('refresh-btn');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', async () => {
            refreshBtn.innerHTML = '<i class="fa-solid fa-rotate fa-spin"></i>';
            consecutiveBackendFailures = 0;
            plannedFallbackActive = false;
            await runSyncCycle();
            refreshBtn.innerHTML = '<i class="fa-solid fa-rotate"></i>';
        });
    }

    const toggleModeBtn = document.getElementById('toggle-mode-btn');
    if (toggleModeBtn) toggleModeBtn.addEventListener('click', toggleSimulationMode);

    const saveGasBtn = document.getElementById('save-gas-btn');
    if (saveGasBtn) saveGasBtn.addEventListener('click', saveGasUrl);

    const testAlertBtn = document.getElementById('test-alert-btn');
    if (testAlertBtn) testAlertBtn.addEventListener('click', sendTestAlert);

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
            e.target.classList.add('active');
            currentChartType = e.target.getAttribute('data-chart');
            updateChartDisplay();
        });
    });

    document.querySelectorAll('.time-tab-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            document.querySelectorAll('.time-tab-btn').forEach(b => b.classList.remove('active'));
            e.target.classList.add('active');
            currentTimeRange = e.target.getAttribute('data-range');
            updateChartDisplay();
        });
    });
});

function startScheduledFallbackSync() {
    if (fallbackSyncTimer) clearInterval(fallbackSyncTimer);
    fallbackSyncTimer = setInterval(() => {
        runScheduledFallbackSync();
    }, FALLBACK_SYNC_INTERVAL_MS);
}

async function runScheduledFallbackSync() {
    if (isSimulationMode || isScheduledFallbackSyncing) return;
    isScheduledFallbackSyncing = true;

    try {
        if (!hasInternetConnection()) {
            showNoInternetBanner(true);
            activateAndSaveTimeBasedOffline(false, false);
            return;
        }

        if (offlineQueue.length > 0) {
            await flushOfflineQueue(lastSheetTimestampMs);
        }

        await runSyncCycle();
    } finally {
        isScheduledFallbackSyncing = false;
    }
}

window.addEventListener('online', () => {
    showNoInternetBanner(false);
    setConnectionStatus('live', 'Online — Syncing...');
    consecutiveBackendFailures = 0;
    showNotification('Connection restored — syncing telemetry...', 'info');
    runScheduledFallbackSync();
});

window.addEventListener('offline', () => {
    showNoInternetBanner(true);
    activateAndSaveTimeBasedOffline(false, true);
    showNotification('Connection lost — following probability & elapsed time since last online.', 'warn');
});

function showNoInternetBanner(show) {
    const banner = document.getElementById('no-internet-banner');
    if (banner) {
        banner.classList.toggle('visible', Boolean(show));
    }
}

function setConnectionStatus(status, text) {
    const dot = document.getElementById('connection-dot');
    const label = document.getElementById('connection-text');
    if (dot) {
        dot.className = 'dot ' + (
            status === 'live' ? 'live-dot' :
            status === 'sim' ? 'sim-dot' :
            status === 'offline' ? 'offline-dot' : ''
        );
    }
    if (label) label.textContent = text;
}

function initClock() {
    setInterval(() => {
        const clockEl = document.getElementById('utc-clock');
        if (clockEl) {
            const now = new Date();
            clockEl.textContent = `UTC: ${now.toUTCString().slice(17, 25)}`;
        }
    }, 1000);
}

function initEmailIntegration() {
    let savedUrl = localStorage.getItem('solar_gas_url');
    if (!savedUrl) {
        savedUrl = GAS_ALERT_URL;
        localStorage.setItem('solar_gas_url', savedUrl);
    }
    const inputEl = document.getElementById('gas-url-input');
    if (inputEl) inputEl.value = savedUrl;
}

function saveGasUrl() {
    const inputEl = document.getElementById('gas-url-input');
    const url = inputEl ? inputEl.value.trim() : '';
    if (url) {
        localStorage.setItem('solar_gas_url', url);
        showNotification('Google Apps Script URL saved.', 'success');
    } else {
        showNotification('Please enter a valid Web App URL.', 'warn');
    }
}

function fluxFromFlareString(flareStr) {
    if (!flareStr || flareStr.length < 2) return 1e-7;
    const type = flareStr[0].toUpperCase();
    const val = parseFloat(flareStr.slice(1)) || 1.0;
    switch (type) {
        case 'X': return val * 1e-4;
        case 'M': return val * 1e-5;
        case 'C': return val * 1e-6;
        case 'B': return val * 1e-7;
        case 'A': return val * 1e-8;
        default: return 1e-7;
    }
}

function parseCsvRow(line) {
    const result = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === ',' && !inQuotes) {
            result.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    result.push(current.trim());
    return result;
}

// Subtracts lastOnlineTimeMs from Date.now() and advances scheduled Kp, flare & probabilities
function computeTimeBasedOfflineState(nowMs = Date.now()) {
    const elapsedMs = Math.max(0, nowMs - lastOnlineTimeMs);
    const elapsedHours = elapsedMs / 3600000;
    const elapsedLabel = formatElapsedSinceLastOnline(elapsedMs);
    const lastOnlineIso = new Date(lastOnlineTimeMs).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

    const baseKp = Number(plannedAnchorState.kp) || 2.0;
    const baseFlux = Number(plannedAnchorState.flux) || 1e-7;
    const baseWindSpeed = Number(plannedAnchorState.windSpeed) || 410;
    const baseWindDensity = Number(plannedAnchorState.windDensity) || 5.2;
    const baseKpProb = Number(plannedAnchorState.baseKpProb) || 15;
    const baseFlareProb = Number(plannedAnchorState.baseFlareProb) || 15;

    // Look up scheduled Kp slot nearest to (lastOnlineTimeMs + elapsedMs) if available
    let scheduledKpTarget = null;
    if (Array.isArray(kpForecastSlots) && kpForecastSlots.length > 0) {
        let bestSlot = kpForecastSlots[0];
        let bestDiff = Math.abs(bestSlot.timestampMs - nowMs);
        for (let i = 1; i < kpForecastSlots.length; i++) {
            const diff = Math.abs(kpForecastSlots[i].timestampMs - nowMs);
            if (diff < bestDiff) {
                bestDiff = diff;
                bestSlot = kpForecastSlots[i];
            }
        }
        if (bestSlot && !isNaN(bestSlot.kp)) {
            scheduledKpTarget = Number(bestSlot.kp);
        }
    }

    const cycleAngle = (elapsedHours / 3) * Math.PI * 2;
    const scheduledKp = scheduledKpTarget !== null
        ? Math.max(0, Math.min(9.0, Number(scheduledKpTarget.toFixed(2))))
        : Math.max(0.67, Math.min(8.33, Number((baseKp + Math.sin(cycleAngle) * 0.75 * Math.min(1, elapsedHours / 3)).toFixed(2))));

    // Flare probability & flux follow elapsed time since last online
    const flareTrendShift = Math.round(Math.sin(cycleAngle * 0.75) * 12 * Math.min(1, elapsedHours / 2));
    const scheduledFlareProb = Math.min(99, Math.max(5, baseFlareProb + flareTrendShift));
    const scheduledKpProb = Math.min(98, Math.max(5, Math.round((baseKpProb * 0.65) + ((scheduledKp / 5.0) * 35))));

    const fluxScale = Math.pow(10, ((scheduledFlareProb - 15) / 100) * 1.4);
    const flux = Math.max(5e-8, Math.min(9e-5, baseFlux * fluxScale));
    const windSpeed = Math.round(Math.max(320, Math.min(780, baseWindSpeed + (scheduledKp - baseKp) * 45)));
    const windDensity = Number(Math.max(1.5, Math.min(18.0, baseWindDensity + Math.cos(cycleAngle) * 1.1)).toFixed(1));

    const estPeakKp = Math.min(9.0, Math.max(scheduledKp, baseKp + 0.5)).toFixed(2);
    const flareRiskClass = flux >= 1e-4 ? 'X-Class Active' : (scheduledFlareProb >= 40 ? 'M-Class Risk Elevated' : 'C-Class Baseline');

    const probs = {
        kpProb: scheduledKpProb,
        kpEstPeak: estPeakKp,
        kpEta: `Est. +${elapsedLabel} since last online (${lastOnlineIso})`,
        flareProb: scheduledFlareProb,
        flareRiskClass,
        flareEta: `Est. Window +${elapsedLabel} from last online`
    };

    latestObservationalData.nextPredictedKp = scheduledKp.toFixed(2);
    latestObservationalData.nextPredictedTime = `+${elapsedLabel} (Last Online: ${lastOnlineIso})`;
    latestObservationalData.flareProbText = `Est Flare: ${scheduledFlareProb}% (+${elapsedLabel})`;

    return {
        elapsedMs,
        elapsedHours,
        elapsedLabel,
        lastOnlineIso,
        kp: scheduledKp,
        flux,
        windSpeed,
        windDensity,
        probs
    };
}

function buildPayloadFromCurrent(kpVal, flareVal, xrayFlux, windSpeed, windDensity, isAlertTrigger = false, probsOverride = null) {
    const fluxNum = Number(xrayFlux) || 1e-7;
    const kpNum = Number(kpVal) || 2.0;
    const wsNum = Math.round(Number(windSpeed) || 410);
    const wdNum = Number(windDensity) || 5.2;
    const probs = probsOverride || calculateProbabilities(wsNum, wdNum, fluxNum, kpNum);

    return {
        time: new Date().toISOString(),
        kp: kpNum.toFixed(2),
        flare: flareVal,
        xrayFlux: fluxNum.toExponential(2),
        solarWindSpeed: wsNum,
        solarWindDensity: wdNum,
        nextPredictedKp: latestObservationalData.nextPredictedKp || String(probs.kpEstPeak || kpNum.toFixed(2)),
        nextPredictedTime: latestObservationalData.nextPredictedTime || new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
        flareProb: latestObservationalData.flareProbText || `Est Flare: ${probs.flareProb}%`,
        bz: latestObservationalData.bz,
        noaaMClassProb: latestObservationalData.noaaMClassProb ?? probs.flareProb,
        noaaMaxForecastKp: latestObservationalData.noaaMaxForecastKp ?? Number(probs.kpEstPeak),
        forecastSlots: kpForecastSlots,
        isAlert: isAlertTrigger
    };
}

function enqueueBackendPayload(payload) {
    offlineQueue.push(payload);
    if (offlineQueue.length > 500) offlineQueue.shift();
    localStorage.setItem('solar_offline_queue', JSON.stringify(offlineQueue));
}

function saveOfflineSnapshot(stateObj, probsObj) {
    try {
        localStorage.setItem('solar_planned_snapshot', JSON.stringify({
            savedAt: new Date().toISOString(),
            lastOnlineTimeMs,
            state: stateObj,
            probabilities: probsObj
        }));
    } catch (e) {
        console.warn('Failed to save offline snapshot:', e);
    }
}

function activateAndSaveTimeBasedOffline(isTick = false, notify = true) {
    const firstActivation = !plannedFallbackActive;
    plannedFallbackActive = true;

    const offlineState = computeTimeBasedOfflineState(Date.now());
    saveOfflineSnapshot({
        kp: offlineState.kp,
        flux: offlineState.flux,
        windSpeed: offlineState.windSpeed,
        windDensity: offlineState.windDensity,
        baseKpProb: offlineState.probs.kpProb,
        baseFlareProb: offlineState.probs.flareProb
    }, offlineState.probs);

    updateUI({
        kp: offlineState.kp,
        xrayFlux: offlineState.flux,
        solarWindSpeed: offlineState.windSpeed,
        solarWindDensity: offlineState.windDensity
    }, isTick, offlineState.probs);

    const flareStr = calculateDetailedFlare(offlineState.flux);
    enqueueBackendPayload(
        buildPayloadFromCurrent(
            offlineState.kp,
            flareStr,
            offlineState.flux,
            offlineState.windSpeed,
            offlineState.windDensity,
            false,
            offlineState.probs
        )
    );

    setConnectionStatus(
        hasInternetConnection() ? 'sim' : 'offline',
        `Offline Est. (+${offlineState.elapsedLabel} since last online)`
    );

    if (notify && firstActivation) {
        showNotification(
            `Offline/Fallback mode: tracking +${offlineState.elapsedLabel} since last online using scheduled flare/Kp.`,
            'warn'
        );
    }
}

function stepTimeBasedOffline(isTick = true) {
    activateAndSaveTimeBasedOffline(isTick, false);
}

async function fetchDirectNoaaFallback(isTick = false) {
    let kpVal = plannedAnchorState.kp;
    let flux = plannedAnchorState.flux;
    let windSpeed = plannedAnchorState.windSpeed;
    let windDensity = plannedAnchorState.windDensity;
    let anyFetched = false;

    try {
        const kpRes = await fetch(ENDPOINTS.kp, { cache: 'no-store' });
        if (kpRes.ok) {
            const kpArr = await kpRes.json();
            if (Array.isArray(kpArr) && kpArr.length > 0) {
                const last = kpArr[kpArr.length - 1];
                const parsed = parseFloat(last.kp || last.estimated_kp);
                if (!isNaN(parsed)) {
                    kpVal = parsed;
                    anyFetched = true;
                }
            }
        }
    } catch (e) { console.warn('Direct NOAA Kp fallback error:', e); }

    try {
        const xrayRes = await fetch(ENDPOINTS.xray, { cache: 'no-store' });
        if (xrayRes.ok) {
            const xrayArr = await xrayRes.json();
            if (Array.isArray(xrayArr) && xrayArr.length > 0) {
                const last = xrayArr[xrayArr.length - 1];
                const parsedFlux = parseFloat(last.flux);
                if (!isNaN(parsedFlux) && parsedFlux > 0) {
                    flux = parsedFlux;
                    anyFetched = true;
                }
            }
        }
    } catch (e) { console.warn('Direct NOAA X-ray fallback error:', e); }

    try {
        const windRes = await fetch(ENDPOINTS.solarWind, { cache: 'no-store' });
        if (windRes.ok) {
            const windArr = await windRes.json();
            if (Array.isArray(windArr) && windArr.length > 0) {
                const last = windArr[windArr.length - 1];
                const spd = parseFloat(last.proton_speed);
                const den = parseFloat(last.proton_density);
                if (!isNaN(spd)) { windSpeed = Math.round(spd); anyFetched = true; }
                if (!isNaN(den)) { windDensity = den; anyFetched = true; }
            }
        }
    } catch (e) { console.warn('Direct NOAA wind fallback error:', e); }

    try {
        const imfRes = await fetch(ENDPOINTS.imf, { cache: 'no-store' });
        if (imfRes.ok) {
            const imfArr = await imfRes.json();
            if (Array.isArray(imfArr) && imfArr.length > 0) {
                const last = imfArr[imfArr.length - 1];
                const bzVal = parseFloat(last.bz_gsm ?? last[3]);
                if (!isNaN(bzVal)) {
                    latestObservationalData.bz = bzVal;
                    anyFetched = true;
                }
            }
        }
    } catch (e) { console.warn('Direct NOAA IMF fallback error:', e); }

    try {
        const kpFcRes = await fetch(ENDPOINTS.noaa3DayKp, { cache: 'no-store' });
        if (kpFcRes.ok) {
            const rows = await kpFcRes.json();
            if (Array.isArray(rows) && rows.length > 1) {
                const slots = rows.slice(1)
                    .filter(r => Array.isArray(r) && r[0] && r[1] !== undefined && r[1] !== null && r[1] !== '')
                    .map(r => {
                        const timeTag = String(r[0]);
                        const ms = new Date(timeTag.replace(' ', 'T') + (timeTag.includes('Z') ? '' : 'Z')).getTime();
                        return {
                            timeTag,
                            timestampMs: isNaN(ms) ? 0 : ms,
                            kp: parseFloat(r[1]),
                            kind: String(r[2] || '').toLowerCase()
                        };
                    })
                    .filter(s => s.timestampMs > 0 && !isNaN(s.kp));

                if (slots.length > 0) {
                    kpForecastSlots = slots.slice(-24);
                    latestObservationalData.noaaMaxForecastKp = Math.max(...kpForecastSlots.slice(-8).map(s => s.kp));
                    const nextPred =
                        slots.find(s => s.kind === 'predicted') ||
                        slots.find(s => s.kind === 'estimated') ||
                        slots[slots.length - 1];
                    if (nextPred) {
                        latestObservationalData.nextPredictedKp = Number(nextPred.kp).toFixed(2);
                        latestObservationalData.nextPredictedTime = nextPred.timeTag;
                    }
                    anyFetched = true;
                }
            }
        }
    } catch (e) { console.warn('Direct NOAA 3-day Kp fallback error:', e); }

    try {
        const probRes = await fetch(ENDPOINTS.noaaFlareProb, { cache: 'no-store' });
        if (probRes.ok) {
            const probArr = await probRes.json();
            if (Array.isArray(probArr) && probArr.length > 0) {
                const latest = probArr[probArr.length - 1] || probArr[0];
                const rawM = latest.m_class_prob ?? latest.m_class_1d ?? latest.m1_class_prob ?? null;
                const rawX = latest.x_class_prob ?? latest.x_class_1d ?? latest.x1_class_prob ?? null;
                if (rawM !== null && rawM !== '' && !isNaN(Number(rawM))) {
                    latestObservationalData.noaaMClassProb = Number(rawM);
                    latestObservationalData.flareProbText = `M:${Number(rawM)}% / X:${Number(rawX) || 0}%`;
                    anyFetched = true;
                } else if (rawX !== null && rawX !== '' && !isNaN(Number(rawX))) {
                    latestObservationalData.flareProbText = `X:${Number(rawX)}%`;
                    anyFetched = true;
                }
            }
        }
    } catch (e) { console.warn('Direct NOAA flare prob fallback error:', e); }

    if (anyFetched) {
        markOnlineNow(Date.now());
        plannedFallbackActive = false;
        const freshProbs = calculateProbabilities(windSpeed, windDensity, flux, kpVal);
        plannedAnchorState = {
            ...plannedAnchorState,
            kp: kpVal,
            flux,
            windSpeed,
            windDensity,
            baseKpProb: freshProbs.kpProb,
            baseFlareProb: freshProbs.flareProb
        };

        updateUI({
            kp: kpVal,
            xrayFlux: flux,
            solarWindSpeed: windSpeed,
            solarWindDensity: windDensity
        }, isTick);

        const flareStr = calculateDetailedFlare(flux);
        enqueueBackendPayload(buildPayloadFromCurrent(kpVal, flareStr, flux, windSpeed, windDensity, false, freshProbs));
        return true;
    }

    return false;
}

async function syncFromSheetOnLoad(limit = LAST_ROWS_LIMIT, updateStatus = true) {
    if (!hasInternetConnection()) {
        showNoInternetBanner(true);
        activateAndSaveTimeBasedOffline(false, true);
        return false;
    }

    try {
        const response = await fetch(`${SHEET_CSV_URL}&_=${Date.now()}`, { cache: 'no-store' });
        if (!response.ok) throw new Error('Sheet CSV HTTP error ' + response.status);

        const csvText = await response.text();
        const trimmedText = csvText.trim();
        if (!trimmedText || trimmedText.startsWith('<!DOCTYPE') || trimmedText.startsWith('<html')) {
            throw new Error('Sheet CSV returned empty or HTML response');
        }

        const rows = trimmedText
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(line => line.length > 0)
            .map(parseCsvRow)
            .map(cols => cols.map(c => (typeof c === 'string' ? c.trim() : '')));

        const parsedRows = rows.slice(1)
            .filter(r => r.length >= 2 && r[0] !== '' && !/^error/i.test(r[0]))
            .map(r => {
                const rawTime = r[0];
                const d = new Date(rawTime);
                const timestampMs = !isNaN(d.getTime()) ? d.getTime() : 0;
                const timeStr = !isNaN(d.getTime())
                    ? d.toUTCString().slice(17, 25)
                    : (rawTime.includes(':') ? rawTime.slice(0, 8) : '');

                const rawKp = r[1] && !/^(nan|null|error|)$/i.test(r[1]) ? parseFloat(r[1]) : NaN;
                const kp = !isNaN(rawKp) ? rawKp : plannedAnchorState.kp;

                const flareStr = r[2] && !/^(nan|null|error)$/i.test(r[2]) ? r[2] : 'B7.49';
                const parsedFlux = r[3] && !/^(nan|null|error)$/i.test(r[3]) ? parseFloat(r[3]) : NaN;
                const flux = !isNaN(parsedFlux) && parsedFlux > 0
                    ? parsedFlux
                    : fluxFromFlareString(flareStr);

                const parsedWindSpeed = r[4] && !/^(nan|null|error)$/i.test(r[4]) ? parseFloat(r[4]) : NaN;
                const windSpeed = !isNaN(parsedWindSpeed) && parsedWindSpeed > 0
                    ? parsedWindSpeed
                    : plannedAnchorState.windSpeed;

                const parsedWindDensity = r[5] && !/^(nan|null|error)$/i.test(r[5]) ? parseFloat(r[5]) : NaN;
                const windDensity = !isNaN(parsedWindDensity) && parsedWindDensity >= 0
                    ? parsedWindDensity
                    : plannedAnchorState.windDensity;

                let extra = {};
                if (r[9] && r[9] !== '') {
                    try {
                        extra = JSON.parse(r[9]);
                    } catch (e) {
                        extra = {};
                    }
                }

                return {
                    timestampMs,
                    time: timeStr,
                    kp,
                    flux,
                    flareScore: getFlareScore(flux),
                    flareStr,
                    windSpeed,
                    windDensity,
                    nextPredictedKp: r[6] || '',
                    nextPredictedTime: r[7] || '',
                    flareProbText: r[8] || '',
                    extra
                };
            })
            .filter(item => item.time !== '' && !isNaN(item.kp) && item.kp >= 0 && item.kp <= 9.0);

        if (parsedRows.length > 0) {
            const lastRows = parsedRows.slice(-limit);
            telemetryHistory = lastRows;
            lastSheetTimestampMs = Math.max(...lastRows.map(r => r.timestampMs).filter(t => t > 0), 0);

            localStorage.setItem('solar_history', JSON.stringify(telemetryHistory));
            updateChartDisplay();

            const latest = lastRows[lastRows.length - 1];
            if (latest.nextPredictedKp) latestObservationalData.nextPredictedKp = latest.nextPredictedKp;
            if (latest.nextPredictedTime) latestObservationalData.nextPredictedTime = latest.nextPredictedTime;
            if (latest.flareProbText) latestObservationalData.flareProbText = latest.flareProbText;

            const currentProbs = calculateProbabilities(latest.windSpeed, latest.windDensity, latest.flux, latest.kp);
            plannedAnchorState = {
                ...plannedAnchorState,
                kp: latest.kp,
                flux: latest.flux,
                windSpeed: latest.windSpeed,
                windDensity: latest.windDensity,
                baseKpProb: currentProbs.kpProb,
                baseFlareProb: currentProbs.flareProb
            };

            if (latest.extra) {
                if (latest.extra.bz !== undefined && latest.extra.bz !== null && !isNaN(parseFloat(latest.extra.bz))) {
                    latestObservationalData.bz = parseFloat(latest.extra.bz);
                }
                if (latest.extra.noaaMClassProb !== undefined && latest.extra.noaaMClassProb !== null && !isNaN(parseInt(latest.extra.noaaMClassProb, 10))) {
                    latestObservationalData.noaaMClassProb = parseInt(latest.extra.noaaMClassProb, 10);
                }
                if (latest.extra.noaaMaxForecastKp !== undefined && latest.extra.noaaMaxForecastKp !== null && !isNaN(parseFloat(latest.extra.noaaMaxForecastKp))) {
                    latestObservationalData.noaaMaxForecastKp = parseFloat(latest.extra.noaaMaxForecastKp);
                }
                if (Array.isArray(latest.extra.forecastSlots) && latest.extra.forecastSlots.length > 0) {
                    const validSlots = latest.extra.forecastSlots
                        .map(s => {
                            const ms = new Date(String(s.timeTag || '').replace(' ', 'T') + (String(s.timeTag || '').includes('Z') ? '' : 'Z')).getTime();
                            return {
                                timeTag: String(s.timeTag || ''),
                                timestampMs: isNaN(ms) ? 0 : ms,
                                kp: parseFloat(s.kp) || 0,
                                kind: String(s.kind || '').toLowerCase()
                            };
                        })
                        .filter(slot => slot.timestampMs > 0);
                    if (validSlots.length > 0) {
                        kpForecastSlots = validSlots;
                    }
                }
            }

            markOnlineNow(latest.timestampMs > 0 ? Math.max(latest.timestampMs, Date.now()) : Date.now());
            plannedFallbackActive = false;
            updateUI({
                kp: latest.kp,
                xrayFlux: latest.flux,
                solarWindSpeed: latest.windSpeed,
                solarWindDensity: latest.windDensity
            }, false);
        }

        showNoInternetBanner(false);
        if (updateStatus) {
            setConnectionStatus('live', `Sheet Synced (Last ${Math.min(parsedRows.length, limit)} rows)`);
        }

        if (offlineQueue.length > 0) {
            await flushOfflineQueue(lastSheetTimestampMs);
        }
        return true;

    } catch (err) {
        console.warn('Spreadsheet CSV read failed:', err);
        return false;
    }
}

async function runSyncCycle() {
    if (isSimulationMode || isSyncing) return;
    isSyncing = true;

    try {
        if (!hasInternetConnection()) {
            showNoInternetBanner(true);
            activateAndSaveTimeBasedOffline(false, true);
            return;
        }

        showNoInternetBanner(false);

        const sheetOk = await syncFromSheetOnLoad(LAST_ROWS_LIMIT, true);
        const backendOk = await fetchData(false);

        if (backendOk) {
            await syncFromSheetOnLoad(LAST_ROWS_LIMIT, false);
        } else if (!sheetOk) {
            const noaaOk = await fetchDirectNoaaFallback(false);
            if (!noaaOk && consecutiveBackendFailures >= FAILURE_THRESHOLD) {
                activateAndSaveTimeBasedOffline(false, true);
            }
        }
    } finally {
        isSyncing = false;
    }
}

async function flushOfflineQueue(sheetLastMs = 0) {
    if (offlineQueue.length === 0 || !hasInternetConnection()) return;
    const url = getBackendUrl();
    if (!url) return;

    offlineQueue = offlineQueue.filter(item => {
        const itemMs = new Date(item.time).getTime();
        return isNaN(itemMs) || itemMs > sheetLastMs;
    });
    localStorage.setItem('solar_offline_queue', JSON.stringify(offlineQueue));

    let syncedCount = 0;
    while (offlineQueue.length > 0) {
        const item = offlineQueue[0];
        try {
            await fetch(url, {
                method: 'POST',
                mode: 'no-cors',
                body: JSON.stringify(item)
            });
            offlineQueue.shift();
            syncedCount++;
            localStorage.setItem('solar_offline_queue', JSON.stringify(offlineQueue));
        } catch (e) {
            console.warn('Backend still unreachable during scheduled queue sync.');
            break;
        }
    }

    if (syncedCount > 0) {
        showNotification(`Scheduled sync complete — sent ${syncedCount} queued update(s).`, 'success');
    }
}

async function sendWebhookAlert(kpVal, flareVal, xrayFlux, windSpeed, windDensity, isAlertTrigger = false) {
    const isMOrAbove = flareVal.startsWith('M') || flareVal.startsWith('X');
    if (isAlertTrigger && kpVal < 4.0 && !isMOrAbove) return;

    const url = getBackendUrl();
    if (!url) return;

    const payload = buildPayloadFromCurrent(kpVal, flareVal, xrayFlux, windSpeed, windDensity, isAlertTrigger);

    try {
        await fetch(url, {
            method: 'POST',
            mode: 'no-cors',
            body: JSON.stringify(payload)
        });
    } catch (e) {
        console.warn('Queueing telemetry point for scheduled Apps Script sync.', e);
        enqueueBackendPayload(payload);
    }
}

async function sendTestAlert() {
    const url = getBackendUrl();
    if (!url) {
        showNotification('Please save your Google Apps Script Web App URL first.', 'warn');
        return;
    }

    const kpEl = document.getElementById('current-kp');
    const flareEl = document.getElementById('current-flare');
    const flareTimeEl = document.getElementById('flare-time');
    const windSpeedEl = document.getElementById('solar-wind-speed');

    const kpVal = kpEl ? parseFloat(kpEl.textContent) : 2.0;
    const flareText = flareEl ? flareEl.textContent : 'C1.00';
    const xrayFlux = flareTimeEl
        ? flareTimeEl.textContent.replace('Flux:', '').replace('W/m²', '').trim()
        : '1.00e-7';
    const windSpeed = windSpeedEl ? parseFloat(windSpeedEl.textContent) : 410;
    const windDensity = 5.2;

    const isMOrAbove = flareText.startsWith('M') || flareText.startsWith('X');
    if (kpVal < 4.0 && !isMOrAbove) {
        showNotification(`Test Alert Blocked: Kp (${kpVal}) and Flare (${flareText}) below threshold.`, 'warn');
        return;
    }

    const payload = buildPayloadFromCurrent(kpVal, flareText, xrayFlux, windSpeed, windDensity, true);
    const btn = document.getElementById('test-alert-btn');
    if (btn) btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending...';

    try {
        await fetch(url, {
            method: 'POST',
            mode: 'no-cors',
            body: JSON.stringify(payload)
        });
        showNotification('Test alert sent to Google Apps Script.', 'success');
    } catch (error) {
        console.error('Error sending alert, queued for scheduled sync:', error);
        enqueueBackendPayload(payload);
        showNotification('Apps Script unreachable — test alert queued for scheduled sync.', 'warn');
    } finally {
        if (btn) btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Send Test Email Alert';
    }
}

async function fetchData(isTick = false) {
    if (isSimulationMode) {
        loadSimulationData(isTick);
        return true;
    }

    if (isFetching) return false;
    isFetching = true;

    try {
        if (!hasInternetConnection()) {
            showNoInternetBanner(true);
            activateAndSaveTimeBasedOffline(isTick, true);
            return false;
        }

        const backendUrl = getBackendUrl();
        if (!backendUrl) return false;

        const res = await fetch(`${backendUrl}?action=telemetry&log=${isTick ? '1' : '0'}&_=${Date.now()}`, {
            cache: 'no-store'
        });
        if (!res.ok) throw new Error('Backend HTTP ' + res.status);

        const data = await res.json();
        if (!data || data.status === 'error') {
            throw new Error(data && data.message ? data.message : 'Backend error');
        }

        const missingCoreInfo =
            (data.kp === undefined || data.kp === null) &&
            (data.flare === undefined || data.flare === null);

        if (missingCoreInfo) {
            throw new Error('Backend returned empty core telemetry');
        }

        const recovered = backendWasDown || plannedFallbackActive || consecutiveBackendFailures > 0;
        consecutiveBackendFailures = 0;
        backendWasDown = false;
        plannedFallbackActive = false;
        markOnlineNow(Date.now());

        if (recovered) {
            showNotification('Connection synced — live telemetry & probabilities restored.', 'success');
            if (offlineQueue.length > 0) {
                await flushOfflineQueue(lastSheetTimestampMs);
            }
        }

        if (data.bz !== undefined && data.bz !== null && !isNaN(parseFloat(data.bz))) {
            latestObservationalData.bz = parseFloat(data.bz);
        }
        if (data.noaaMClassProb !== undefined && data.noaaMClassProb !== null && !isNaN(parseInt(data.noaaMClassProb, 10))) {
            latestObservationalData.noaaMClassProb = parseInt(data.noaaMClassProb, 10);
        }
        if (data.noaaMaxForecastKp !== undefined && data.noaaMaxForecastKp !== null && !isNaN(parseFloat(data.noaaMaxForecastKp))) {
            latestObservationalData.noaaMaxForecastKp = parseFloat(data.noaaMaxForecastKp);
        }
        if (data.nextPredictedKp) latestObservationalData.nextPredictedKp = data.nextPredictedKp;
        if (data.nextPredictedTime) latestObservationalData.nextPredictedTime = data.nextPredictedTime;
        if (data.flareProb) latestObservationalData.flareProbText = data.flareProb;

        if (Array.isArray(data.forecastSlots) && data.forecastSlots.length > 0) {
            const validSlots = data.forecastSlots
                .map(s => {
                    const ms = new Date(String(s.timeTag || '').replace(' ', 'T') + (String(s.timeTag || '').includes('Z') ? '' : 'Z')).getTime();
                    return {
                        timeTag: String(s.timeTag || ''),
                        timestampMs: isNaN(ms) ? 0 : ms,
                        kp: parseFloat(s.kp) || 0,
                        kind: String(s.kind || '').toLowerCase()
                    };
                })
                .filter(slot => slot.timestampMs > 0);
            if (validSlots.length > 0) {
                kpForecastSlots = validSlots;
            }
        }

        const kpVal = parseFloat(data.kp) || 2.0;
        const fluxVal = Number(data.xrayFlux) || fluxFromFlareString(data.flare || 'B1.00');
        const windSpeedVal = parseFloat(data.solarWindSpeed) || 410;
        const windDensityVal = parseFloat(data.solarWindDensity) || 5.2;

        const currentProbs = calculateProbabilities(windSpeedVal, windDensityVal, fluxVal, kpVal);
        plannedAnchorState = {
            ...plannedAnchorState,
            kp: kpVal,
            flux: fluxVal,
            windSpeed: windSpeedVal,
            windDensity: windDensityVal,
            baseKpProb: currentProbs.kpProb,
            baseFlareProb: currentProbs.flareProb
        };

        showNoInternetBanner(false);
        updateUI({
            kp: kpVal,
            xrayFlux: fluxVal,
            solarWindSpeed: windSpeedVal,
            solarWindDensity: windDensityVal
        }, isTick);

        setConnectionStatus('live', 'Backend Live (5s Poll)');
        return true;
    } catch (error) {
        consecutiveBackendFailures++;
        console.warn(`Apps Script check #${consecutiveBackendFailures} failed:`, error);

        if (!hasInternetConnection()) {
            showNoInternetBanner(true);
            activateAndSaveTimeBasedOffline(isTick, true);
            return false;
        }

        if (consecutiveBackendFailures >= FAILURE_THRESHOLD) {
            backendWasDown = true;
            const noaaOk = await fetchDirectNoaaFallback(isTick);
            if (noaaOk) {
                setConnectionStatus('sim', 'NOAA Fallback — Scheduled Sync');
            } else {
                activateAndSaveTimeBasedOffline(isTick, true);
            }
        }
        return false;
    } finally {
        isFetching = false;
    }
}

function toggleSimulationMode() {
    isSimulationMode = !isSimulationMode;
    const btn = document.getElementById('toggle-mode-btn');
    if (isSimulationMode) {
        if (btn) btn.innerHTML = '<i class="fa-solid fa-cloud"></i> Live API Mode';
        showNoInternetBanner(false);
        setConnectionStatus('sim', 'Simulation Mode');
        loadSimulationData(false);
    } else {
        if (btn) btn.innerHTML = '<i class="fa-solid fa-sliders"></i> Simulation Mode';
        plannedFallbackActive = false;
        consecutiveBackendFailures = 0;
        runSyncCycle();
    }
}

function loadSimulationData(isTick = false) {
    const randomKp = Math.floor(Math.random() * 5) + 1;
    const fractionalChoice = [0.00, 0.33, 0.67][Math.floor(Math.random() * 3)];
    latestObservationalData.bz = (Math.random() * 20 - 10).toFixed(1);
    latestObservationalData.noaaMClassProb = Math.floor(Math.random() * 40) + 10;

    updateUI({
        kp: (randomKp + fractionalChoice).toFixed(2),
        xrayFlux: Math.random() * 8e-6 + 5e-7,
        solarWindSpeed: (350 + Math.random() * 150).toFixed(1),
        solarWindDensity: (3 + Math.random() * 8).toFixed(1)
    }, isTick);
}

function getFlareScore(flux) {
    if (flux >= 1e-4) return 4 + Math.min(5, (flux / 1e-4) / 10);
    if (flux >= 1e-5) return 3 + Math.min(1, (flux - 1e-5) / 9e-5);
    if (flux >= 1e-6) return 2 + Math.min(1, (flux - 1e-6) / 9e-6);
    if (flux >= 1e-7) return 1 + Math.min(1, (flux - 1e-7) / 9e-7);
    return Math.min(1, flux / 1e-7);
}

function calculateDetailedFlare(flux) {
    if (flux >= 1e-4) return `X${(flux / 1e-4).toFixed(2)}`;
    if (flux >= 1e-5) return `M${(flux / 1e-5).toFixed(2)}`;
    if (flux >= 1e-6) return `C${(flux / 1e-6).toFixed(2)}`;
    if (flux >= 1e-7) return `B${(flux / 1e-7).toFixed(2)}`;
    return `A${(flux / 1e-8).toFixed(2)}`;
}

function calculateProbabilities(windSpeed, windDensity, flux, currentKp) {
    const bz = latestObservationalData.bz;
    let bzRiskFactor = bz < -5 ? Math.abs(bz) * 4 : 0;
    let kpSpeedFactor = Math.max(0, (windSpeed - 400) / 250);

    let baseKpProb = ((currentKp / 5.0) * 35) + (kpSpeedFactor * 25) + bzRiskFactor + (windDensity > 8 ? 15 : 5);
    if (latestObservationalData.noaaMaxForecastKp !== null) {
        let modelPredictionProb = (latestObservationalData.noaaMaxForecastKp / 5.0) * 100;
        baseKpProb = (baseKpProb * 0.6) + (modelPredictionProb * 0.4);
    }

    let kpProb = Math.min(98, Math.max(5, Math.round(baseKpProb)));
    let kpEstPeak = Math.min(9.0, currentKp + (bz < -8 ? 2.0 : (windSpeed > 500 ? 1.2 : 0.4))).toFixed(2);
    let kpEta = latestObservationalData.nextPredictedTime
        ? `Next Pred Kp ${latestObservationalData.nextPredictedKp || '--'} @ ${latestObservationalData.nextPredictedTime}`
        : (bz < -6 ? "Imminent (15–45 min)" : (windSpeed > 450 ? "3–6 hours" : "Quiet Outlook (24h)"));

    let flareRatio = flux / 1e-5;
    let calculatedFlareProb = Math.min(99, Math.max(5, Math.round(flareRatio * 40 + (flux > 1e-6 ? 20 : 5))));

    let finalFlareProb = calculatedFlareProb;
    if (latestObservationalData.noaaMClassProb !== null) {
        finalFlareProb = Math.round((calculatedFlareProb * 0.4) + (latestObservationalData.noaaMClassProb * 0.6));
    }

    let flareRiskClass = flux >= 1e-4 ? "X-Class Active" : (finalFlareProb >= 40 ? "M-Class Risk Elevated" : "C-Class Baseline");
    let flareEta = latestObservationalData.flareProbText
        ? `${latestObservationalData.flareProbText} | ${finalFlareProb >= 50 ? "High Risk Window (1–6h)" : "Stable Sunspot Window"}`
        : (finalFlareProb >= 50 ? "High Risk Window (1–6h)" : "Stable Sunspot Window");

    return { kpProb, kpEstPeak, kpEta, flareProb: finalFlareProb, flareRiskClass, flareEta };
}

function getClosestKpForecastForOffsetHours(hoursAhead) {
    const targetMs = Date.now() + hoursAhead * 3600 * 1000;
    if (kpForecastSlots.length === 0) {
        return {
            kp: Number(latestObservationalData.noaaMaxForecastKp) || 2.0,
            windowLabel: '3h est.'
        };
    }

    let best = kpForecastSlots[0];
    let bestDiff = Math.abs(best.timestampMs - targetMs);
    for (let i = 1; i < kpForecastSlots.length; i++) {
        const diff = Math.abs(kpForecastSlots[i].timestampMs - targetMs);
        if (diff < bestDiff) {
            bestDiff = diff;
            best = kpForecastSlots[i];
        }
    }

    const diffHours = Math.max(1, Math.round(bestDiff / 3600000));
    const windowLabel = diffHours <= 3 ? '3h data' : `${diffHours}h slot`;
    return {
        kp: best.kp,
        windowLabel,
        timeTag: best.timeTag
    };
}

function playAudioAlert(type) {
    try {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);

        if (type === 'beep') {
            osc.type = 'sine';
            osc.frequency.setValueAtTime(880, ctx.currentTime);
            gain.gain.setValueAtTime(0.1, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
            osc.start();
            osc.stop(ctx.currentTime + 0.2);
        } else if (type === 'alarm') {
            osc.type = 'sawtooth';
            osc.frequency.setValueAtTime(587.33, ctx.currentTime);
            osc.frequency.setValueAtTime(880, ctx.currentTime + 0.15);
            osc.frequency.setValueAtTime(587.33, ctx.currentTime + 0.3);
            gain.gain.setValueAtTime(0.15, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
            osc.start();
            osc.stop(ctx.currentTime + 0.45);
        }
    } catch (e) {
        console.warn('Audio playback restricted.', e);
    }
}

function evaluateSoundTriggers(currentKp, currentFlux, windSpeed, windDensity) {
    const currentFlareScore = getFlareScore(currentFlux);
    const detailedFlare = calculateDetailedFlare(currentFlux);
    const meetsThreshold = currentKp >= 4.0 || currentFlux >= 1e-5;
    let isAlertTrigger = false;

    if (previousKp !== null && previousFlareScore !== null) {
        const isKpHigher = currentKp > previousKp;
        const isFlareHigher = currentFlareScore > previousFlareScore;

        if ((isKpHigher || isFlareHigher) && meetsThreshold) {
            isAlertTrigger = true;
            if (currentKp > 6.0 || currentFlux >= 1e-4) {
                playAudioAlert('alarm');
            } else if ((currentKp >= 4.0 && currentKp <= 6.0) || (currentFlux >= 1e-5 && currentFlux < 1e-4)) {
                playAudioAlert('beep');
            }
        }
    }

    previousKp = currentKp;
    previousFlareScore = currentFlareScore;
    localStorage.setItem('solar_prev_kp', previousKp);
    localStorage.setItem('solar_prev_flare', previousFlareScore);

    sendWebhookAlert(currentKp, detailedFlare, currentFlux, windSpeed, windDensity, isAlertTrigger);
}

function updateUI(data, isTick = true, probsOverride = null) {
    const currentKp = parseFloat(data.kp) || 2.0;
    const flux = Number(data.xrayFlux);
    const flareScore = getFlareScore(flux);
    const flareStr = calculateDetailedFlare(flux);
    const windSpeed = parseFloat(data.solarWindSpeed);
    const windDensity = parseFloat(data.solarWindDensity);

    if (isTick) {
        evaluateSoundTriggers(currentKp, flux, windSpeed, windDensity);
        const nowStr = new Date().toISOString().slice(11, 19);
        telemetryHistory.push({
            timestampMs: Date.now(),
            time: nowStr,
            kp: currentKp,
            flux: flux,
            flareScore: flareScore,
            flareStr: flareStr,
            windSpeed: windSpeed,
            windDensity: windDensity,
            nextPredictedKp: latestObservationalData.nextPredictedKp,
            nextPredictedTime: latestObservationalData.nextPredictedTime,
            flareProbText: latestObservationalData.flareProbText
        });
        if (telemetryHistory.length > LAST_ROWS_LIMIT) telemetryHistory.shift();

        localStorage.setItem('solar_history', JSON.stringify(telemetryHistory));
        localStorage.setItem('solar_date', new Date().toISOString().slice(0, 10));
    }

    const probs = probsOverride || calculateProbabilities(windSpeed, windDensity, flux, currentKp);

    const kpEl = document.getElementById('current-kp');
    if (kpEl) kpEl.textContent = currentKp.toFixed(2);

    const progressEl = document.getElementById('kp-progress');
    if (progressEl) progressEl.style.width = `${(currentKp / 9) * 100}%`;

    let statusText = 'Quiet Conditions';
    if (currentKp >= 5) statusText = 'G1-G3 Geomagnetic Storm Warning';
    else if (currentKp >= 4) statusText = 'Active Geomagnetic Activity';

    const labelEl = document.getElementById('kp-status-label');
    if (labelEl) labelEl.textContent = statusText;

    const flareEl = document.getElementById('current-flare');
    if (flareEl) flareEl.textContent = flareStr;

    const flareTimeEl = document.getElementById('flare-time');
    if (flareTimeEl) flareTimeEl.textContent = `Flux: ${flux.toExponential(2)} W/m²`;

    const windSpeedEl = document.getElementById('solar-wind-speed');
    if (windSpeedEl) windSpeedEl.textContent = Math.round(windSpeed);

    const windDensityEl = document.getElementById('solar-wind-density');
    if (windDensityEl) windDensityEl.textContent = `Density: ${windDensity} p/cm³`;

    const probKpVal = document.getElementById('prob-kp-val');
    if (probKpVal) probKpVal.textContent = `${probs.kpProb}%`;
    const probKpEta = document.getElementById('prob-kp-eta');
    if (probKpEta) probKpEta.textContent = `Est. Peak Kp ~${probs.kpEstPeak} | Window: ${probs.kpEta}`;

    const probFlareVal = document.getElementById('prob-flare-val');
    if (probFlareVal) probFlareVal.textContent = `${probs.flareProb}%`;
    const probFlareEta = document.getElementById('prob-flare-eta');
    if (probFlareEta) probFlareEta.textContent = `${probs.flareRiskClass} | Window: ${probs.flareEta}`;

    updateProbChart(probs, Boolean(probsOverride || plannedFallbackActive));
    updateForecastCharts(currentKp, flux, probs, Boolean(probsOverride || plannedFallbackActive));
    updateChartDisplay();
}

function initProbChart() {
    const canvas = document.getElementById('probSummaryChart');
    if (!canvas || probSummaryChart) return;

    const ctx = canvas.getContext('2d');
    probSummaryChart = new Chart(ctx, {
        type: 'bar',
        data: {
            labels: ['Current Window', '+3h Window', '+6h Window', '+12h Window'],
            datasets: [
                {
                    label: 'Kp Storm Prob (%)',
                    data: [10, 10, 10, 10],
                    backgroundColor: 'rgba(59, 130, 246, 0.7)',
                    borderColor: '#3b82f6',
                    borderWidth: 1.5,
                    borderRadius: 4
                },
                {
                    label: 'Solar Flare Prob (%)',
                    data: [10, 10, 10, 10],
                    backgroundColor: 'rgba(16, 185, 129, 0.7)',
                    borderColor: '#10b981',
                    borderWidth: 1.5,
                    borderRadius: 4
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    display: true,
                    labels: { color: '#cbd5e1' }
                },
                tooltip: {
                    callbacks: {
                        label: function(ctx) {
                            return `${ctx.dataset.label}: ${Number(ctx.raw || 0)}%`;
                        }
                    }
                }
            },
            scales: {
                y: {
                    min: 0,
                    max: 100,
                    grid: { color: '#213253' },
                    ticks: {
                        color: '#94a3b8',
                        callback: function(value) {
                            return `${value}%`;
                        }
                    }
                },
                x: {
                    grid: { color: '#213253' },
                    ticks: { color: '#94a3b8' }
                }
            }
        }
    });
}

function updateProbChart(probs, isOfflineEst = false) {
    if (!probSummaryChart || !probs) return;

    const kpBase = Number(probs.kpProb) || 0;
    const flareBase = Number(probs.flareProb) || 0;

    if (isOfflineEst) {
        const elapsedLabel = formatElapsedSinceLastOnline(Date.now() - lastOnlineTimeMs);
        probSummaryChart.data.datasets[0].data = [
            kpBase,
            Math.min(98, Math.max(5, Math.round(kpBase * 0.95))),
            Math.min(98, Math.max(5, Math.round(kpBase * 0.9))),
            Math.min(98, Math.max(5, Math.round(kpBase * 0.85)))
        ];
        probSummaryChart.data.datasets[1].data = [
            flareBase,
            Math.min(99, Math.max(5, Math.round(flareBase * 0.95))),
            Math.min(99, Math.max(5, Math.round(flareBase * 0.9))),
            Math.min(99, Math.max(5, Math.round(flareBase * 0.85)))
        ];
        probSummaryChart.update();

        const noteEl = document.getElementById('prob-chart-note');
        if (noteEl) {
            noteEl.textContent = `Offline est. (+${elapsedLabel} since last online): Kp ${kpBase}% | Flare ${flareBase}%`;
        }
        return;
    }

    const slot3h = getClosestKpForecastForOffsetHours(3);
    const slot6h = getClosestKpForecastForOffsetHours(6);
    const slot12h = getClosestKpForecastForOffsetHours(12);

    const kpSeries = [
        kpBase,
        Math.min(98, Math.max(5, Math.round((kpBase * 0.7) + ((slot3h.kp / 5) * 30)))),
        Math.min(98, Math.max(5, Math.round((kpBase * 0.6) + ((slot6h.kp / 5) * 40)))),
        Math.min(98, Math.max(5, Math.round((kpBase * 0.5) + ((slot12h.kp / 5) * 50))))
    ];

    const flareSeries = [
        flareBase,
        flareBase,
        Math.max(5, Math.round(flareBase * 0.95)),
        Math.max(5, Math.round(flareBase * 0.9))
    ];

    probSummaryChart.data.datasets[0].data = kpSeries;
    probSummaryChart.data.datasets[1].data = flareSeries;
    probSummaryChart.update();

    const noteEl = document.getElementById('prob-chart-note');
    if (noteEl) {
        noteEl.textContent = `Current: Kp ${kpBase}% | Flare ${flareBase}% (3h/6h/12h use closest available forecast windows)`;
    }
}

function initForecastCharts() {
    const kpCanvas = document.getElementById('kpForecastChart');
    if (kpCanvas && !kpForecastChart) {
        kpForecastChart = new Chart(kpCanvas.getContext('2d'), {
            type: 'line',
            data: {
                labels: ['+1h', '+2h', '+3h', '+6h', '+9h', '+12h'],
                datasets: [{
                    label: 'Forecast Kp',
                    data: [2, 2, 2, 2, 2, 2],
                    borderColor: '#3b82f6',
                    backgroundColor: 'rgba(59, 130, 246, 0.15)',
                    borderWidth: 2,
                    fill: true,
                    tension: 0.25
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: function(ctx) {
                                const meta = ctx.dataset.slotMeta && ctx.dataset.slotMeta[ctx.dataIndex];
                                const kpVal = Number(ctx.raw || 0).toFixed(2);
                                return meta ? `Kp ${kpVal} (${meta.windowLabel})` : `Kp ${kpVal}`;
                            }
                        }
                    }
                },
                scales: {
                    y: { min: 0, max: 9, grid: { color: '#213253' }, ticks: { color: '#94a3b8' } },
                    x: { grid: { color: '#213253' }, ticks: { color: '#94a3b8' } }
                }
            }
        });
    }

    const flareCanvas = document.getElementById('flareForecastChart');
    if (flareCanvas && !flareForecastChart) {
        flareForecastChart = new Chart(flareCanvas.getContext('2d'), {
            type: 'line',
            data: {
                labels: ['+1h', '+2h', '+3h', '+6h', '+9h', '+12h'],
                datasets: [{
                    label: 'Flare Prob (%)',
                    data: [10, 10, 10, 10, 10, 10],
                    borderColor: '#10b981',
                    backgroundColor: 'rgba(16, 185, 129, 0.15)',
                    borderWidth: 2,
                    fill: true,
                    tension: 0.25
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: function(ctx) {
                                const meta = ctx.dataset.slotMeta && ctx.dataset.slotMeta[ctx.dataIndex];
                                const probVal = Number(ctx.raw || 0);
                                return meta ? `${probVal}% (${meta.windowLabel} | ${meta.flareClass})` : `${probVal}%`;
                            }
                        }
                    }
                },
                scales: {
                    y: { min: 0, max: 100, grid: { color: '#213253' }, ticks: { color: '#94a3b8' } },
                    x: { grid: { color: '#213253' }, ticks: { color: '#94a3b8' } }
                }
            }
        });
    }
}

function updateForecastCharts(currentKp, flux, probs, isOfflineEst = false) {
    const horizons = [1, 2, 3, 6, 9, 12];
    const flareStr = calculateDetailedFlare(flux);
    const elapsedLabel = formatElapsedSinceLastOnline(Date.now() - lastOnlineTimeMs);

    if (kpForecastChart) {
        if (isOfflineEst) {
            const kpMeta = horizons.map(h => ({
                kp: Math.min(9.0, Math.max(0, currentKp + ((h - 1) * 0.05))),
                windowLabel: `off+${elapsedLabel}`
            }));
            kpForecastChart.data.labels = horizons.map((h, idx) => `+${h}h (${kpMeta[idx].windowLabel})`);
            kpForecastChart.data.datasets[0].data = kpMeta.map(m => Number(m.kp.toFixed(2)));
            kpForecastChart.data.datasets[0].slotMeta = kpMeta;
            kpForecastChart.update();

            const kpNote = document.getElementById('kp-forecast-note');
            if (kpNote) {
                kpNote.textContent = `Offline est. (+${elapsedLabel} since last online) | Kp ${currentKp.toFixed(2)}`;
            }
        } else {
            const kpMeta = horizons.map(h => getClosestKpForecastForOffsetHours(h));
            kpForecastChart.data.labels = horizons.map((h, idx) => `+${h}h (${kpMeta[idx].windowLabel})`);
            kpForecastChart.data.datasets[0].data = kpMeta.map(m => Number(m.kp.toFixed(2)));
            kpForecastChart.data.datasets[0].slotMeta = kpMeta;
            kpForecastChart.update();

            const kpNote = document.getElementById('kp-forecast-note');
            if (kpNote) {
                kpNote.textContent = `Closest data: 3h blocks | Current Kp ${currentKp.toFixed(2)}`;
            }
        }
    }

    if (flareForecastChart) {
        const flareMeta = horizons.map(h => ({
            prob: probs.flareProb,
            flareClass: flareStr,
            windowLabel: isOfflineEst ? `off+${elapsedLabel}` : (h <= 24 ? '24h window' : 'closest window')
        }));
        flareForecastChart.data.labels = horizons.map((h, idx) => `+${h}h (${flareMeta[idx].windowLabel})`);
        flareForecastChart.data.datasets[0].data = flareMeta.map(m => m.prob);
        flareForecastChart.data.datasets[0].slotMeta = flareMeta;
        flareForecastChart.update();

        const flareNote = document.getElementById('flare-forecast-note');
        if (flareNote) {
            flareNote.textContent = isOfflineEst
                ? `Offline est. (+${elapsedLabel} since last online): Flare prob ${probs.flareProb}%`
                : `Closest data: 24h window (${probs.flareProb}%) | Current Flare ${flareStr}`;
        }
    }
}

function initChart() {
    const canvas = document.getElementById('spaceWeatherChart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    weatherChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: ['Now'],
            datasets: [{
                label: 'Kp Index Trend',
                data: [2.00],
                borderColor: '#3b82f6',
                backgroundColor: 'rgba(59, 130, 246, 0.1)',
                borderWidth: 2,
                fill: true,
                tension: 0.3
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: function(context) {
                            const val = Number(context.raw || 0);
                            if (currentChartType === 'kp') {
                                return `Kp Index: ${val.toFixed(2)}`;
                            } else {
                                const index = context.dataIndex;
                                if (currentTimeRange === '30m' && telemetryHistory[index] && telemetryHistory[index].flareStr) {
                                    return `Solar Flare: ${telemetryHistory[index].flareStr}`;
                                }
                                return `Solar Flare Level: Class Score ${val.toFixed(2)}`;
                            }
                        }
                    }
                }
            },
            scales: {
                y: {
                    grid: { color: '#213253' },
                    ticks: {
                        color: '#94a3b8',
                        callback: function(value) {
                            if (currentChartType === 'flare') {
                                if (value >= 5) return 'X-Class';
                                if (value >= 4) return 'M-Class';
                                if (value >= 3) return 'C-Class';
                                if (value >= 2) return 'B-Class';
                                return 'A-Class';
                            }
                            return value;
                        }
                    },
                    min: 0,
                    max: 9
                },
                x: {
                    grid: { color: '#213253' },
                    ticks: { color: '#94a3b8' }
                }
            }
        }
    });
}

function updateChartDisplay() {
    if (!weatherChart) return;

    const last100 = telemetryHistory.slice(-LAST_ROWS_LIMIT);

    let labels = [];
    let dataPoints = [];

    if (currentTimeRange === '30m') {
        if (last100.length === 0) {
            labels = ['Now'];
            dataPoints = [2.00];
        } else {
            labels = last100.map(item => item.time);
            dataPoints = last100.map(item => currentChartType === 'kp' ? (Number(item.kp) || 0) : (Number(item.flareScore) || 0));
        }
    } else {
        if (last100.length > 0) {
            const step = Math.max(1, Math.floor(last100.length / 7));
            const sampled = [];
            const sampleLabels = [];
            for (let i = 0; i < last100.length; i += step) {
                sampled.push(last100[i]);
                sampleLabels.push(last100[i].time);
            }
            if (sampled[sampled.length - 1] !== last100[last100.length - 1]) {
                sampled.push(last100[last100.length - 1]);
                sampleLabels.push(last100[last100.length - 1].time);
            }
            labels = sampleLabels;
            dataPoints = sampled.map(item => currentChartType === 'kp' ? (Number(item.kp) || 0) : (Number(item.flareScore) || 0));
        } else {
            labels = ['-24h', '-18h', '-12h', '-6h', 'Now'];
            dataPoints = currentChartType === 'kp' ? [2.00, 2.33, 2.67, 3.00, 2.00] : [1.20, 1.45, 2.10, 1.60, 1.30];
        }
    }

    weatherChart.data.labels = labels;
    weatherChart.data.datasets[0].data = dataPoints;

    if (currentChartType === 'kp') {
        weatherChart.data.datasets[0].label = 'Kp Index Trend';
        weatherChart.data.datasets[0].borderColor = '#3b82f6';
        weatherChart.data.datasets[0].backgroundColor = 'rgba(59, 130, 246, 0.1)';
        weatherChart.options.scales.y.min = 0;
        weatherChart.options.scales.y.max = 9;
    } else {
        weatherChart.data.datasets[0].label = 'Solar Flare Class Level';
        weatherChart.data.datasets[0].borderColor = '#10b981';
        weatherChart.data.datasets[0].backgroundColor = 'rgba(16, 185, 129, 0.1)';
        weatherChart.options.scales.y.min = 0;
        const maxFlare = dataPoints.length > 0 ? Math.max(...dataPoints, 2.0) : 2.0;
        weatherChart.options.scales.y.max = Math.min(6, Math.ceil(maxFlare + 1));
    }

    weatherChart.update();
}