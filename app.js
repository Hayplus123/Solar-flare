const GAS_ALERT_URL = 'https://script.google.com/macros/s/AKfycbys99AC4kvUTWytVrMur4mPFBqxnd2r4tpYPLi7TbOcxscCdccETYKq8JJCUa8USHtr/exec';
// Columns: A=Timestamp, B=Kp, C=Flare, D=X-Ray Flux (W/m²), E=WindSpeed, F=WindDensity, G=Next Predicted Kp, H=Predicted Kp Time (UTC), I=Flare Prob, J=Forecast JSON
const SHEET_CSV_URL = 'https://docs.google.com/spreadsheets/d/1uVUNHmMixQ4FHuhcjaZVHm2jGaB7an5TQ04h72rzCXA/gviz/tq?tqx=out:csv&sheet=Telemetry_Logs';
const LAST_ROWS_LIMIT = 100;

let isSimulationMode = false;
let weatherChart = null;
let kpForecastChart = null;
let flareForecastChart = null;
let currentChartType = 'kp';      // 'kp' or 'flare'
let currentTimeRange = '30m';     // '30m' or '24h'

// Rolling history buffer (up to last 100 rows) & Offline Queue
let telemetryHistory = [];
let offlineQueue = [];
let lastSheetTimestampMs = 0;
let kpForecastSlots = [];

let latestObservationalData = {
    bz: 0,
    noaaMClassProb: null,
    noaaXClassProb: null,
    noaaMaxForecastKp: null,
    nextPredictedKp: '',
    nextPredictedTime: '',
    flareProbText: ''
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
    } catch (e) {
        console.warn('Error loading local storage:', e);
    }
} else {
    localStorage.removeItem('solar_history');
    localStorage.removeItem('solar_prev_kp');
    localStorage.removeItem('solar_prev_flare');
    localStorage.removeItem('solar_offline_queue');
    localStorage.setItem('solar_storage_version', STORAGE_VERSION);
    localStorage.setItem('solar_date', todayUtcStr);
    telemetryHistory = [];
}

function getBackendUrl() {
    return (localStorage.getItem('solar_gas_url') || GAS_ALERT_URL).trim();
}

function hasInternetConnection() {
    return navigator.onLine !== false;
}

// App Initialization
document.addEventListener('DOMContentLoaded', () => {
    initClock();
    initChart();
    initForecastCharts();
    initEmailIntegration();

    // Local-First Render instantly
    if (telemetryHistory.length > 0) {
        updateChartDisplay();
    } else {
        updateUI({ kp: 2.0, xrayFlux: 1e-7, solarWindSpeed: 410, solarWindDensity: 5.2 }, false);
    }

    if (!hasInternetConnection()) {
        showNoInternetBanner(true);
        setConnectionStatus('offline', 'No Internet Connection');
    } else {
        showNoInternetBanner(false);
    }

    // On Logon: Fetch everything from Spreadsheet first (last 100 rows + forecast col J), fallback if Sheet fails
    runSyncCycle();

    // Precision 5-Second Aligned Ticker: calls backend function to fetch telemetry
    let lastFetchedSecond = -1;
    setInterval(() => {
        const now = new Date();
        const sec = now.getSeconds();
        if (sec % 5 === 0 && sec !== lastFetchedSecond) {
            lastFetchedSecond = sec;
            fetchData(true);
        }
    }, 1000);

    // 30-Second Connectivity & Sheet Sync Heartbeat
    setInterval(() => {
        runSyncCycle();
    }, 30000);

    // Event Listeners
    const refreshBtn = document.getElementById('refresh-btn');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', async () => {
            refreshBtn.innerHTML = '<i class="fa-solid fa-rotate fa-spin"></i>';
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

window.addEventListener('online', () => {
    showNoInternetBanner(false);
    setConnectionStatus('live', 'Online — Syncing...');
    runSyncCycle();
});

window.addEventListener('offline', () => {
    showNoInternetBanner(true);
    setConnectionStatus('offline', 'No Internet Connection');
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
        alert('Google Apps Script URL saved successfully!');
    } else {
        alert('Please enter a valid Web App URL.');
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

// Parse CSV row with quoted JSON support for Column J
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

// --- 1. FETCH EVERYTHING FROM SPREADSHEET (LAST 100 ROWS + COL J FORECAST DATA) ---
async function syncFromSheetOnLoad(limit = LAST_ROWS_LIMIT) {
    if (!hasInternetConnection()) {
        showNoInternetBanner(true);
        setConnectionStatus('offline', 'No Internet Connection');
        return false;
    }

    try {
        const response = await fetch(SHEET_CSV_URL, { cache: 'no-store' });
        if (!response.ok) throw new Error('Sheet CSV HTTP error ' + response.status);

        const csvText = await response.text();
        if (csvText.trim().startsWith('<!DOCTYPE') || csvText.trim().startsWith('<html')) {
            throw new Error('Sheet CSV returned HTML instead of CSV');
        }

        const rows = csvText
            .trim()
            .split('\n')
            .filter(line => line.trim().length > 0)
            .map(parseCsvRow);

        // Columns: r[0]=Timestamp, r[1]=Kp, r[2]=Flare, r[3]=X-Ray Flux (W/m²), r[4]=WindSpeed, r[5]=WindDensity, r[6]=Next Predicted Kp, r[7]=Predicted Kp Time (UTC), r[8]=Flare Prob, r[9]=Forecast JSON
        const parsedRows = rows.slice(1)
            .filter(r => r.length >= 4 && r[0] && r[1] !== undefined)
            .map(r => {
                const rawTime = r[0];
                const d = new Date(rawTime);
                const timestampMs = !isNaN(d.getTime()) ? d.getTime() : 0;
                const timeStr = !isNaN(d.getTime())
                    ? d.toUTCString().slice(17, 25)
                    : (rawTime.includes(':') ? rawTime.slice(0, 8) : '00:00:00');

                const kp = parseFloat(r[1]);
                const flareStr = r[2] || 'B7.49';
                const parsedFlux = parseFloat(r[3]);
                const flux = !isNaN(parsedFlux) && parsedFlux > 0
                    ? parsedFlux
                    : fluxFromFlareString(flareStr);
                const windSpeed = parseFloat(r[4]) || 410;
                const windDensity = parseFloat(r[5]) || 5.2;

                let extra = {};
                if (r[9]) {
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
            .filter(item => item.time !== '00:00:00' && !isNaN(item.kp) && item.kp >= 0 && item.kp <= 9.0);

        if (parsedRows.length > 0) {
            const lastRows = parsedRows.slice(-limit);
            telemetryHistory = lastRows;
            lastSheetTimestampMs = Math.max(...lastRows.map(r => r.timestampMs).filter(t => t > 0), 0);

            localStorage.setItem('solar_history', JSON.stringify(telemetryHistory));
            updateChartDisplay();

            const latest = lastRows[lastRows.length - 1];
            latestObservationalData.nextPredictedKp = latest.nextPredictedKp;
            latestObservationalData.nextPredictedTime = latest.nextPredictedTime;
            latestObservationalData.flareProbText = latest.flareProbText;

            if (latest.extra) {
                if (latest.extra.bz !== undefined) latestObservationalData.bz = parseFloat(latest.extra.bz) || 0;
                if (latest.extra.noaaMClassProb !== undefined && latest.extra.noaaMClassProb !== null) {
                    latestObservationalData.noaaMClassProb = parseInt(latest.extra.noaaMClassProb, 10);
                }
                if (latest.extra.noaaMaxForecastKp !== undefined && latest.extra.noaaMaxForecastKp !== null) {
                    latestObservationalData.noaaMaxForecastKp = parseFloat(latest.extra.noaaMaxForecastKp);
                }
                if (Array.isArray(latest.extra.forecastSlots) && latest.extra.forecastSlots.length > 0) {
                    kpForecastSlots = latest.extra.forecastSlots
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
                }
            }

            updateUI({
                kp: latest.kp,
                xrayFlux: latest.flux,
                solarWindSpeed: latest.windSpeed,
                solarWindDensity: latest.windDensity
            }, false);
        }

        showNoInternetBanner(false);
        setConnectionStatus('live', `Sheet Synced (Last ${Math.min(parsedRows.length, limit)} rows)`);

        if (offlineQueue.length > 0) {
            await flushOfflineQueue(lastSheetTimestampMs);
        }
        return true;

    } catch (err) {
        console.warn('Spreadsheet connection failed — falling back:', err);
        return false;
    }
}

// --- 2. & 4. FULL FALLBACK CYCLE ---
async function runSyncCycle() {
    if (isSimulationMode) return;

    if (!hasInternetConnection()) {
        showNoInternetBanner(true);
        setConnectionStatus('offline', 'No Internet Connection');
        if (telemetryHistory.length > 0) updateChartDisplay();
        return;
    }

    showNoInternetBanner(false);

    // Primary: fetch everything from spreadsheet
    const sheetOk = await syncFromSheetOnLoad(LAST_ROWS_LIMIT);
    if (sheetOk) {
        return;
    }

    // Fallback when spreadsheet connection fails: call backend function
    await fetchData(true);
}

// --- 3. FLUSH ONLY UPDATES NEWER THAN THE SHEET'S LAST UPDATE ---
async function flushOfflineQueue(sheetLastMs = 0) {
    if (offlineQueue.length === 0 || !hasInternetConnection()) return;
    const url = getBackendUrl();
    if (!url) return;

    offlineQueue = offlineQueue.filter(item => {
        const itemMs = new Date(item.time).getTime();
        return isNaN(itemMs) || itemMs > sheetLastMs;
    });
    localStorage.setItem('solar_offline_queue', JSON.stringify(offlineQueue));

    while (offlineQueue.length > 0) {
        const item = offlineQueue[0];
        try {
            await fetch(url, {
                method: 'POST',
                mode: 'no-cors',
                body: JSON.stringify(item)
            });
            offlineQueue.shift();
            localStorage.setItem('solar_offline_queue', JSON.stringify(offlineQueue));
        } catch (e) {
            console.warn('Upload paused during sync.');
            break;
        }
    }
}

async function sendWebhookAlert(kpVal, flareVal, xrayFlux, windSpeed, windDensity, isAlertTrigger = false) {
    const isMOrAbove = flareVal.startsWith('M') || flareVal.startsWith('X');
    if (isAlertTrigger && kpVal < 4.0 && !isMOrAbove) return;

    const url = getBackendUrl();
    if (!url) return;

    const payload = {
        time: new Date().toISOString(),
        kp: kpVal.toFixed(2),
        flare: flareVal,
        xrayFlux: Number(xrayFlux).toExponential(2),
        solarWindSpeed: Math.round(windSpeed),
        solarWindDensity: windDensity,
        nextPredictedKp: latestObservationalData.nextPredictedKp || '',
        nextPredictedTime: latestObservationalData.nextPredictedTime || '',
        flareProb: latestObservationalData.flareProbText || '',
        bz: latestObservationalData.bz,
        noaaMClassProb: latestObservationalData.noaaMClassProb,
        noaaMaxForecastKp: latestObservationalData.noaaMaxForecastKp,
        forecastSlots: kpForecastSlots,
        isAlert: isAlertTrigger
    };

    try {
        await fetch(url, {
            method: 'POST',
            mode: 'no-cors',
            body: JSON.stringify(payload)
        });
    } catch (e) {
        console.warn('Queueing telemetry point locally.', e);
        offlineQueue.push(payload);
        if (offlineQueue.length > 500) offlineQueue.shift();
        localStorage.setItem('solar_offline_queue', JSON.stringify(offlineQueue));
    }
}

async function sendTestAlert() {
    const url = getBackendUrl();
    if (!url) {
        alert('Please save your Google Apps Script Web App URL first.');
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
        alert(`Test Alert Blocked: Current Kp (${kpVal}) and Solar Flare (${flareText}) are below threshold (Kp ≥ 4.0 or M/X-Class required).`);
        return;
    }

    const payload = {
        time: new Date().toISOString(),
        kp: kpVal.toFixed(2),
        flare: flareText,
        xrayFlux: xrayFlux,
        solarWindSpeed: Math.round(windSpeed),
        solarWindDensity: windDensity,
        nextPredictedKp: latestObservationalData.nextPredictedKp || '',
        nextPredictedTime: latestObservationalData.nextPredictedTime || '',
        flareProb: latestObservationalData.flareProbText || '',
        bz: latestObservationalData.bz,
        noaaMClassProb: latestObservationalData.noaaMClassProb,
        noaaMaxForecastKp: latestObservationalData.noaaMaxForecastKp,
        forecastSlots: kpForecastSlots,
        isAlert: true
    };

    const btn = document.getElementById('test-alert-btn');
    if (btn) btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending...';

    try {
        await fetch(url, {
            method: 'POST',
            mode: 'no-cors',
            body: JSON.stringify(payload)
        });
        alert('Test alert triggered and logged to Google Sheets successfully!');
    } catch (error) {
        console.error('Error sending alert, queued locally:', error);
        offlineQueue.push(payload);
        localStorage.setItem('solar_offline_queue', JSON.stringify(offlineQueue));
        alert('Request queued locally and will sync when reconnected.');
    } finally {
        if (btn) btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Send Test Email Alert';
    }
}

// Calls the Google Apps Script backend to fetch telemetry every 5s (or as fallback)
async function fetchData(isTick = false) {
    if (isSimulationMode) {
        loadSimulationData(isTick);
        return true;
    }

    if (!hasInternetConnection()) {
        showNoInternetBanner(true);
        setConnectionStatus('offline', 'No Internet Connection');
        return false;
    }

    const backendUrl = getBackendUrl();
    if (!backendUrl) return false;

    try {
        setConnectionStatus('loading', 'Fetching via Backend...');
        const res = await fetch(`${backendUrl}?action=telemetry&_=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) throw new Error('Backend HTTP ' + res.status);

        const data = await res.json();
        if (!data || data.status === 'error') {
            throw new Error(data && data.message ? data.message : 'Backend error');
        }

        if (data.bz !== undefined) latestObservationalData.bz = parseFloat(data.bz) || 0;
        if (data.noaaMClassProb !== undefined && data.noaaMClassProb !== null) {
            latestObservationalData.noaaMClassProb = parseInt(data.noaaMClassProb, 10);
        }
        if (data.noaaMaxForecastKp !== undefined && data.noaaMaxForecastKp !== null) {
            latestObservationalData.noaaMaxForecastKp = parseFloat(data.noaaMaxForecastKp);
        }
        if (data.nextPredictedKp !== undefined) latestObservationalData.nextPredictedKp = data.nextPredictedKp;
        if (data.nextPredictedTime !== undefined) latestObservationalData.nextPredictedTime = data.nextPredictedTime;
        if (data.flareProb !== undefined) latestObservationalData.flareProbText = data.flareProb;

        if (Array.isArray(data.forecastSlots) && data.forecastSlots.length > 0) {
            kpForecastSlots = data.forecastSlots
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
        }

        showNoInternetBanner(false);
        updateUI({
            kp: parseFloat(data.kp) || 2.0,
            xrayFlux: Number(data.xrayFlux) || fluxFromFlareString(data.flare || 'B1.00'),
            solarWindSpeed: parseFloat(data.solarWindSpeed) || 410,
            solarWindDensity: parseFloat(data.solarWindDensity) || 5.2
        }, isTick);

        setConnectionStatus('live', 'Backend Live (5s Poll)');
        return true;
    } catch (error) {
        console.warn('Backend poll failed (internet may still be active):', error);
        if (!hasInternetConnection()) {
            showNoInternetBanner(true);
            setConnectionStatus('offline', 'No Internet Connection');
        } else {
            showNoInternetBanner(false);
            setConnectionStatus('sim', 'Online — Backend Reconnecting');
        }
        return false;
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

function updateUI(data, isTick = true) {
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

    const probs = calculateProbabilities(windSpeed, windDensity, flux, currentKp);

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

    updateForecastCharts(currentKp, flux, probs);
    updateChartDisplay();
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

function updateForecastCharts(currentKp, flux, probs) {
    const horizons = [1, 2, 3, 6, 9, 12];
    const flareStr = calculateDetailedFlare(flux);

    if (kpForecastChart) {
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

    if (flareForecastChart) {
        const flareMeta = horizons.map(h => ({
            prob: probs.flareProb,
            flareClass: flareStr,
            windowLabel: h <= 24 ? '24h window' : 'closest window'
        }));
        flareForecastChart.data.labels = horizons.map((h, idx) => `+${h}h (${flareMeta[idx].windowLabel})`);
        flareForecastChart.data.datasets[0].data = flareMeta.map(m => m.prob);
        flareForecastChart.data.datasets[0].slotMeta = flareMeta;
        flareForecastChart.update();

        const flareNote = document.getElementById('flare-forecast-note');
        if (flareNote) {
            flareNote.textContent = `Closest data: 24h window (${probs.flareProb}%) | Current Flare ${flareStr}`;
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