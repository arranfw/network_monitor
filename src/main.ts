import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import si, { Systeminformation } from "systeminformation";
import type { ConnectionState, NetworkSnapshot, PingSample } from "./shared.js";
import type {
  BrowserWindow as BrowserWindowInstance,
  Tray as TrayInstance,
} from "electron";

const require = createRequire(import.meta.url);

function loadElectronMain() {
  try {
    return require("electron/main") as typeof import("electron/main");
  } catch {
    const electron = require("electron");
    if (typeof electron === "string") {
      throw new Error(
        "Electron main-process APIs are unavailable in this runtime.",
      );
    }
    return electron as typeof import("electron");
  }
}

const electronMain = loadElectronMain();
const { app, BrowserWindow, Menu, Tray, ipcMain, screen } = electronMain;
const nativeImage =
  "nativeImage" in electronMain && electronMain.nativeImage
    ? electronMain.nativeImage
    : (require("electron/common") as typeof import("electron/common"))
        .nativeImage;
const nativeImageApi =
  nativeImage as typeof import("electron/common").nativeImage;

type NetworkInterfacesData = Systeminformation.NetworkInterfacesData;
type WifiConnectionData = Systeminformation.WifiConnectionData;

const execFileAsync = promisify(execFile);

const WINDOW_SIZE = { width: 400, height: 600 };
const HISTORY_LIMIT = 90;
const DEFAULT_PING_INTERVAL_MS = 2_000;
const MIN_PING_INTERVAL_MS = 1_000;
const MAX_PING_INTERVAL_MS = 60_000;
const DEFAULT_CHART_BUCKET_MS = 60_000;
const MIN_CHART_BUCKET_MS = 6_000;
const MAX_CHART_BUCKET_MS = 60 * 60_000;
const DEFAULT_MONITORING_ENABLED = true;
const PUBLIC_IP_TTL_MS = 60_000;
const NETWORK_DETAILS_TTL_MS = 15_000;
const MEMORY_HISTORY_WINDOW_MS = 6 * 60 * 60 * 1_000;
const MEMORY_HISTORY_LIMIT = 25_000;
const RAW_SAMPLE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const AGGREGATE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const MINUTE_BUCKET_MS = 60_000;
const RETENTION_PRUNE_INTERVAL_MS = 15 * 60 * 1_000;
const STATUS_SAMPLE_LIMIT = 90;
const DEFAULT_PING_HOST = process.env.PING_HOST || "1.1.1.1";
const IS_DEV = !app.isPackaged;
const TRAY_CLICK_SUPPRESSION_MS = 250;

let tray: TrayInstance | null = null;
let windowRef: BrowserWindowInstance | null = null;
let currentSnapshot: NetworkSnapshot | null = null;
let pingHistory: PingSample[] = [];
let cachedPublicIp: string | null = null;
let publicIpFetchedAt = 0;
let refreshTimer: NodeJS.Timeout | null = null;
let refreshInFlight: Promise<NetworkSnapshot> | null = null;
let trayMenu: Electron.Menu | null = null;
let suppressTrayClickUntil = 0;
let pingIntervalMs = DEFAULT_PING_INTERVAL_MS;
let chartBucketMs = DEFAULT_CHART_BUCKET_MS;
let monitoringEnabled = DEFAULT_MONITORING_ENABLED;
let pingSequence = 0;
let storage: Storage | null = null;
let lastRetentionPruneAt = 0;
let cachedNetworkDetails: Omit<
  NetworkSnapshot,
  | "timestamp"
  | "pingHost"
  | "pingIntervalMs"
  | "chartBucketMs"
  | "monitoringEnabled"
  | "state"
  | "latencyMs"
  | "packetLossPercent"
  | "history"
> | null = null;
let networkDetailsFetchedAt = 0;

interface AggregatedMinuteRow {
  bucket_start_ms: number;
  sample_count: number;
  success_count: number;
  offline_count: number;
  latency_sum_ms: number;
  p95_latency_ms: number | null;
}

interface SampleRow {
  sequence: number;
  timestamp_ms: number;
  latency_ms: number | null;
  ok: number;
}

interface SettingRow {
  setting_key: string;
  setting_value: string;
}

interface Storage {
  db: DatabaseSync;
  insertSample: ReturnType<DatabaseSync["prepare"]>;
  selectRecentSamples: ReturnType<DatabaseSync["prepare"]>;
  selectBucketLatencies: ReturnType<DatabaseSync["prepare"]>;
  upsertMinuteAggregate: ReturnType<DatabaseSync["prepare"]>;
  deleteOldRawSamples: ReturnType<DatabaseSync["prepare"]>;
  deleteOldAggregates: ReturnType<DatabaseSync["prepare"]>;
  selectLatestSequence: ReturnType<DatabaseSync["prepare"]>;
  selectSetting: ReturnType<DatabaseSync["prepare"]>;
  upsertSetting: ReturnType<DatabaseSync["prepare"]>;
}

function getTrayAssetPath(state: ConnectionState) {
  const fileName =
    state === "online"
      ? "trayOnlineTemplate.png"
      : state === "degraded"
        ? "trayDegradedTemplate.png"
        : "trayOfflineTemplate.png";

  return path.join(app.getAppPath(), "assets", "tray", fileName);
}

function createTrayImage(state: ConnectionState) {
  const image = nativeImageApi.createFromPath(getTrayAssetPath(state));
  image.setTemplateImage(true);
  return image;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function normalizePingIntervalMs(value: number) {
  if (!Number.isFinite(value)) {
    return DEFAULT_PING_INTERVAL_MS;
  }

  return Math.round(clamp(value, MIN_PING_INTERVAL_MS, MAX_PING_INTERVAL_MS));
}

function normalizeChartBucketMs(value: number) {
  if (!Number.isFinite(value)) {
    return DEFAULT_CHART_BUCKET_MS;
  }

  return Math.round(clamp(value, MIN_CHART_BUCKET_MS, MAX_CHART_BUCKET_MS));
}

function trimHistory() {
  const oldestAllowedTimestamp = Date.now() - MEMORY_HISTORY_WINDOW_MS;
  pingHistory = pingHistory.filter(
    (sample) => sample.timestamp >= oldestAllowedTimestamp,
  );

  if (pingHistory.length > MEMORY_HISTORY_LIMIT) {
    pingHistory = pingHistory.slice(-MEMORY_HISTORY_LIMIT);
  }
}

function computeP95(values: number[]) {
  if (!values.length) {
    return null;
  }

  const sortedValues = [...values].sort((left, right) => left - right);
  const p95Index = Math.ceil(sortedValues.length * 0.95) - 1;
  return sortedValues[Math.max(0, p95Index)];
}

function initializeStorage() {
  const databasePath = path.join(
    app.getPath("userData"),
    "network-monitor.sqlite",
  );
  const db = new DatabaseSync(databasePath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS raw_samples (
      sequence INTEGER PRIMARY KEY,
      timestamp_ms INTEGER NOT NULL,
      latency_ms REAL,
      ok INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS raw_samples_timestamp_idx
      ON raw_samples(timestamp_ms);
    CREATE TABLE IF NOT EXISTS minute_aggregates (
      bucket_start_ms INTEGER PRIMARY KEY,
      sample_count INTEGER NOT NULL,
      success_count INTEGER NOT NULL,
      offline_count INTEGER NOT NULL,
      latency_sum_ms REAL NOT NULL,
      p95_latency_ms REAL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `);

  storage = {
    db,
    insertSample: db.prepare(`
      INSERT INTO raw_samples (sequence, timestamp_ms, latency_ms, ok)
      VALUES (?, ?, ?, ?)
    `),
    selectRecentSamples: db.prepare(`
      SELECT sequence, timestamp_ms, latency_ms, ok
      FROM raw_samples
      WHERE timestamp_ms >= ?
      ORDER BY sequence ASC
    `),
    selectBucketLatencies: db.prepare(`
      SELECT latency_ms
      FROM raw_samples
      WHERE timestamp_ms >= ? AND timestamp_ms < ? AND ok = 1 AND latency_ms IS NOT NULL
      ORDER BY latency_ms ASC
    `),
    upsertMinuteAggregate: db.prepare(`
      INSERT INTO minute_aggregates (
        bucket_start_ms,
        sample_count,
        success_count,
        offline_count,
        latency_sum_ms,
        p95_latency_ms,
        updated_at_ms
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bucket_start_ms) DO UPDATE SET
        sample_count = excluded.sample_count,
        success_count = excluded.success_count,
        offline_count = excluded.offline_count,
        latency_sum_ms = excluded.latency_sum_ms,
        p95_latency_ms = excluded.p95_latency_ms,
        updated_at_ms = excluded.updated_at_ms
    `),
    deleteOldRawSamples: db.prepare(`
      DELETE FROM raw_samples
      WHERE timestamp_ms < ?
    `),
    deleteOldAggregates: db.prepare(`
      DELETE FROM minute_aggregates
      WHERE bucket_start_ms < ?
    `),
    selectLatestSequence: db.prepare(`
      SELECT COALESCE(MAX(sequence), -1) AS latest_sequence
      FROM raw_samples
    `),
    selectSetting: db.prepare(`
      SELECT setting_key, setting_value
      FROM app_settings
      WHERE setting_key = ?
    `),
    upsertSetting: db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value, updated_at_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET
        setting_value = excluded.setting_value,
        updated_at_ms = excluded.updated_at_ms
    `),
  };
}

function getPersistedSetting(key: string) {
  if (!storage) {
    return null;
  }

  const row = storage.selectSetting.get(key) as SettingRow | undefined;
  return row?.setting_value ?? null;
}

function persistSetting(key: string, value: number) {
  if (!storage) {
    return;
  }

  storage.upsertSetting.run(key, String(value), Date.now());
}

function restorePersistedHistory() {
  if (!storage) {
    return;
  }

  const persistedPingInterval = Number.parseInt(
    getPersistedSetting("ping_interval_ms") ?? "",
    10,
  );
  pingIntervalMs = normalizePingIntervalMs(persistedPingInterval);

  const persistedChartBucket = Number.parseInt(
    getPersistedSetting("chart_bucket_ms") ?? "",
    10,
  );
  chartBucketMs = normalizeChartBucketMs(persistedChartBucket);

  const persistedMonitoringEnabled = getPersistedSetting("monitoring_enabled");
  monitoringEnabled =
    persistedMonitoringEnabled === null
      ? DEFAULT_MONITORING_ENABLED
      : persistedMonitoringEnabled !== "0";

  const cutoffTimestamp = Date.now() - MEMORY_HISTORY_WINDOW_MS;
  const rows = storage.selectRecentSamples.all(
    cutoffTimestamp,
  ) as unknown as SampleRow[];

  pingHistory = rows.map((row) => ({
    sequence: row.sequence,
    timestamp: row.timestamp_ms,
    latencyMs: row.latency_ms,
    ok: Boolean(row.ok),
  }));
  trimHistory();

  const latestSequenceRow = storage.selectLatestSequence.get() as {
    latest_sequence: number;
  };
  pingSequence = latestSequenceRow.latest_sequence + 1;
}

function persistSample(sample: PingSample) {
  if (!storage) {
    return;
  }

  storage.insertSample.run(
    sample.sequence,
    sample.timestamp,
    sample.latencyMs,
    sample.ok ? 1 : 0,
  );

  const bucketStartMs =
    Math.floor(sample.timestamp / MINUTE_BUCKET_MS) * MINUTE_BUCKET_MS;
  const bucketEndMs = bucketStartMs + MINUTE_BUCKET_MS;
  const bucketSamples = pingHistory.filter(
    (entry) =>
      entry.timestamp >= bucketStartMs && entry.timestamp < bucketEndMs,
  );
  const successfulLatencies = bucketSamples
    .map((entry) => entry.latencyMs)
    .filter((value): value is number => value !== null);

  storage.upsertMinuteAggregate.run(
    bucketStartMs,
    bucketSamples.length,
    successfulLatencies.length,
    bucketSamples.length - successfulLatencies.length,
    successfulLatencies.reduce((total, value) => total + value, 0),
    computeP95(successfulLatencies),
    Date.now(),
  );

  maybePrunePersistedHistory(sample.timestamp);
}

function maybePrunePersistedHistory(now: number) {
  if (!storage || now - lastRetentionPruneAt < RETENTION_PRUNE_INTERVAL_MS) {
    return;
  }

  storage.deleteOldRawSamples.run(now - RAW_SAMPLE_RETENTION_MS);
  storage.deleteOldAggregates.run(now - AGGREGATE_RETENTION_MS);
  lastRetentionPruneAt = now;
}

async function runPing(host: string) {
  try {
    const { stdout } = await execFileAsync(
      "ping",
      ["-n", "-c", "1", "-W", "1000", host],
      {
        timeout: 1_500,
      },
    );
    const match = stdout.match(/time=([0-9.]+)\s*ms/);
    return {
      ok: Boolean(match),
      latencyMs: match ? Number.parseFloat(match[1]) : null,
    };
  } catch (error) {
    const stdout =
      typeof error === "object" && error && "stdout" in error
        ? String(error.stdout)
        : "";
    const match = stdout.match(/time=([0-9.]+)\s*ms/);

    if (match) {
      return {
        ok: true,
        latencyMs: Number.parseFloat(match[1]),
      };
    }

    return { ok: false, latencyMs: null };
  }
}

async function getPrimaryRoute() {
  try {
    const { stdout } = await execFileAsync("route", ["-n", "get", "default"]);
    const gatewayMatch = stdout.match(/gateway:\s+([^\n]+)/);
    const interfaceMatch = stdout.match(/interface:\s+([^\n]+)/);

    return {
      gateway: gatewayMatch?.[1]?.trim() || null,
      interfaceName: interfaceMatch?.[1]?.trim() || null,
    };
  } catch {
    return { gateway: null, interfaceName: null };
  }
}

function getAddressForInterface(interfaceName: string | null) {
  if (!interfaceName) {
    return { localIpv4: null };
  }

  const addresses = os.networkInterfaces()[interfaceName] || [];
  const ipv4 = addresses.find(
    (address) => address.family === "IPv4" && !address.internal,
  );

  return {
    localIpv4: ipv4?.address || null,
  };
}

function pickFallbackInterfaceName() {
  const interfaces = os.networkInterfaces();

  for (const [name, addresses] of Object.entries(interfaces)) {
    const hasExternalIpv4 = (addresses || []).some(
      (address) => address.family === "IPv4" && !address.internal,
    );

    if (hasExternalIpv4) {
      return name;
    }
  }

  return null;
}

async function getPublicIp(forceRefresh = false) {
  const now = Date.now();

  if (
    !forceRefresh &&
    cachedPublicIp &&
    now - publicIpFetchedAt < PUBLIC_IP_TTL_MS
  ) {
    return cachedPublicIp;
  }

  try {
    const response = await fetch("https://api.ipify.org?format=json", {
      signal: AbortSignal.timeout(1_500),
    });

    if (!response.ok) {
      return cachedPublicIp;
    }

    const payload = (await response.json()) as { ip?: string };
    cachedPublicIp = payload.ip || null;
    publicIpFetchedAt = now;
    return cachedPublicIp;
  } catch {
    return cachedPublicIp;
  }
}

function deriveState(
  latencyMs: number | null,
  packetLossPercent: number,
): ConnectionState {
  if (latencyMs === null) {
    return "offline";
  }

  if (packetLossPercent >= 20 || latencyMs >= 120) {
    return "degraded";
  }

  return "online";
}

function formatTooltip(snapshot: NetworkSnapshot) {
  if (snapshot.latencyMs === null) {
    return `Network Monitor: timeout to ${snapshot.pingHost}`;
  }

  return `Network Monitor: ${Math.round(snapshot.latencyMs)}ms to ${snapshot.pingHost}`;
}

function getHardwareLabel(
  interfaceName: string | null,
  interfaces: NetworkInterfacesData[],
) {
  if (!interfaceName) {
    return null;
  }

  const currentInterface = interfaces.find(
    (item) => item.iface === interfaceName,
  );
  if (!currentInterface) {
    return interfaceName;
  }

  return (
    currentInterface.ifaceName ||
    currentInterface.type ||
    currentInterface.iface
  );
}

function getSsid(
  interfaceName: string | null,
  wifiConnections: WifiConnectionData[],
) {
  if (!interfaceName) {
    return null;
  }

  const activeConnection =
    wifiConnections.find((item) => item.iface === interfaceName && item.ssid) ||
    wifiConnections.find((item) => item.ssid);

  return activeConnection?.ssid || null;
}

async function getNetworkDetails(forceRefresh = false) {
  const now = Date.now();

  if (
    !forceRefresh &&
    cachedNetworkDetails &&
    now - networkDetailsFetchedAt < NETWORK_DETAILS_TTL_MS
  ) {
    return cachedNetworkDetails;
  }

  const routeInfo = await getPrimaryRoute();
  const interfaceName = routeInfo.interfaceName || pickFallbackInterfaceName();
  const [{ localIpv4 }, interfaces, wifiConnections, publicIpv4] =
    await Promise.all([
      Promise.resolve(getAddressForInterface(interfaceName)),
      si.networkInterfaces().catch(() => [] as NetworkInterfacesData[]),
      si.wifiConnections().catch(() => [] as WifiConnectionData[]),
      getPublicIp(forceRefresh),
    ]);

  cachedNetworkDetails = {
    interfaceName,
    hardwareLabel: getHardwareLabel(interfaceName, interfaces),
    ssid: getSsid(interfaceName, wifiConnections),
    localIpv4,
    publicIpv4,
    gateway: routeInfo.gateway,
    downloadBytesPerSecond: 0,
    uploadBytesPerSecond: 0,
  };
  networkDetailsFetchedAt = now;

  return cachedNetworkDetails;
}

async function buildSnapshot(
  forcePublicIpRefresh = false,
): Promise<NetworkSnapshot> {
  if (!monitoringEnabled) {
    const recentSamples = pingHistory.slice(-STATUS_SAMPLE_LIMIT);
    const latestSample = pingHistory.at(-1) ?? null;
    const packetLossPercent = recentSamples.length
      ? Math.round(
          (recentSamples.filter((entry) => !entry.ok).length /
            recentSamples.length) *
            100,
        )
      : 0;
    const networkDetails = await getNetworkDetails(forcePublicIpRefresh);

    return {
      timestamp: Date.now(),
      pingHost: DEFAULT_PING_HOST,
      pingIntervalMs,
      chartBucketMs,
      monitoringEnabled,
      state: deriveState(latestSample?.latencyMs ?? null, packetLossPercent),
      latencyMs: latestSample?.latencyMs ?? null,
      packetLossPercent,
      ...networkDetails,
      history: [...pingHistory],
    };
  }

  const pingResult = await runPing(DEFAULT_PING_HOST);
  const sample: PingSample = {
    sequence: pingSequence,
    timestamp: Date.now(),
    latencyMs: pingResult.latencyMs,
    ok: pingResult.ok,
  };

  pingHistory.push(sample);
  pingSequence += 1;
  trimHistory();
  persistSample(sample);

  const recentSamples = pingHistory.slice(-STATUS_SAMPLE_LIMIT);
  const packetLossPercent = recentSamples.length
    ? Math.round(
        (recentSamples.filter((entry) => !entry.ok).length /
          recentSamples.length) *
          100,
      )
    : 0;
  const networkDetails = await getNetworkDetails(forcePublicIpRefresh);

  return {
    timestamp: Date.now(),
    pingHost: DEFAULT_PING_HOST,
    pingIntervalMs,
    chartBucketMs,
    monitoringEnabled,
    state: deriveState(pingResult.latencyMs, packetLossPercent),
    latencyMs: pingResult.latencyMs,
    packetLossPercent,
    ...networkDetails,
    history: [...pingHistory],
  };
}

async function refreshSnapshot(forcePublicIpRefresh = false) {
  if (!refreshInFlight) {
    refreshInFlight = buildSnapshot(forcePublicIpRefresh)
      .then((snapshot) => {
        currentSnapshot = snapshot;
        updateTray(snapshot);
        if (windowRef && !windowRef.isDestroyed()) {
          windowRef.webContents.send("network:snapshot", snapshot);
        }
        return snapshot;
      })
      .finally(() => {
        refreshInFlight = null;
      });
  }

  return refreshInFlight;
}

function updateTray(snapshot: NetworkSnapshot) {
  if (!tray) {
    return;
  }

  tray.setImage(createTrayImage(snapshot.state));
  tray.setTitle("");
  tray.setToolTip(formatTooltip(snapshot));
}

function createWindow() {
  windowRef = new BrowserWindow({
    width: WINDOW_SIZE.width,
    height: WINDOW_SIZE.height,
    show: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    transparent: true,
    vibrancy: "under-window",
    visualEffectState: "active",
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(app.getAppPath(), "dist", "preload.cjs"),
    },
  });

  windowRef.loadFile(path.join(app.getAppPath(), "dist", "index.html"));

  windowRef.on("blur", () => {
    if (windowRef && !windowRef.webContents.isDevToolsOpened()) {
      suppressTrayClickUntil = Date.now() + TRAY_CLICK_SUPPRESSION_MS;
      windowRef.hide();
    }
  });

  windowRef.webContents.on("did-finish-load", () => {
    if (currentSnapshot) {
      windowRef?.webContents.send("network:snapshot", currentSnapshot);
    }
  });
}

function positionWindow() {
  if (!tray || !windowRef) {
    return;
  }

  const trayBounds = tray.getBounds();
  const display = screen.getDisplayNearestPoint({
    x: trayBounds.x,
    y: trayBounds.y,
  });
  const windowBounds = windowRef.getBounds();
  const nextX = clamp(
    Math.round(trayBounds.x + trayBounds.width / 2 - windowBounds.width / 2),
    display.workArea.x + 8,
    display.workArea.x + display.workArea.width - windowBounds.width - 8,
  );
  const nextY = display.workArea.y + 8;

  windowRef.setPosition(nextX, nextY, false);
}

function toggleWindow() {
  if (!windowRef) {
    return;
  }

  if (windowRef.isVisible()) {
    windowRef.hide();
    return;
  }

  positionWindow();
  windowRef.show();
  windowRef.focus();
}

function startRefreshLoop() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }

  if (!monitoringEnabled) {
    void refreshSnapshot(true);
    return;
  }

  void refreshSnapshot(true);
  refreshTimer = setInterval(() => {
    void refreshSnapshot();
  }, pingIntervalMs);
}

async function setPingInterval(nextPingIntervalMs: number) {
  pingIntervalMs = normalizePingIntervalMs(nextPingIntervalMs);
  persistSetting("ping_interval_ms", pingIntervalMs);
  startRefreshLoop();
  return refreshSnapshot(true);
}

async function setChartBucket(nextChartBucketMs: number) {
  chartBucketMs = normalizeChartBucketMs(nextChartBucketMs);
  persistSetting("chart_bucket_ms", chartBucketMs);
  if (currentSnapshot) {
    currentSnapshot = {
      ...currentSnapshot,
      chartBucketMs,
    };
  }
  if (windowRef && !windowRef.isDestroyed() && currentSnapshot) {
    windowRef.webContents.send("network:snapshot", currentSnapshot);
  }
  return currentSnapshot || refreshSnapshot(true);
}

async function setMonitoringEnabled(nextMonitoringEnabled: boolean) {
  monitoringEnabled = Boolean(nextMonitoringEnabled);
  persistSetting("monitoring_enabled", monitoringEnabled ? 1 : 0);
  startRefreshLoop();
  return refreshSnapshot(true);
}

function createTray() {
  tray = new Tray(createTrayImage("offline"));
  tray.setTitle("");
  tray.setToolTip("Network Monitor");
  trayMenu = Menu.buildFromTemplate([
    {
      label: "Refresh now",
      click: () => {
        void refreshSnapshot(true);
      },
    },
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        app.quit();
      },
    },
  ]);
  tray.on("click", () => {
    if (Date.now() < suppressTrayClickUntil) {
      return;
    }
    toggleWindow();
  });
  tray.on("right-click", () => {
    if (windowRef?.isVisible()) {
      windowRef.hide();
    }
    tray?.popUpContextMenu(trayMenu ?? undefined);
  });
}

app.whenReady().then(() => {
  initializeStorage();
  restorePersistedHistory();
  if (!IS_DEV) {
    app.dock?.hide();
  }
  createTray();
  createWindow();
  startRefreshLoop();
});

app.on("before-quit", () => {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
  storage?.db.close();
});

ipcMain.handle("network:get-snapshot", async () => {
  return currentSnapshot || refreshSnapshot(true);
});

ipcMain.handle("network:refresh", async () => {
  return refreshSnapshot(true);
});

ipcMain.handle(
  "network:set-ping-interval",
  async (_event, intervalMs: number) => {
    return setPingInterval(intervalMs);
  },
);

ipcMain.handle("network:set-chart-bucket", async (_event, bucketMs: number) => {
  return setChartBucket(bucketMs);
});

ipcMain.handle(
  "network:set-monitoring-enabled",
  async (_event, enabled: boolean) => {
    return setMonitoringEnabled(enabled);
  },
);
