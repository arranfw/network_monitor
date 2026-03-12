import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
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

const WINDOW_SIZE = { width: 400, height: 500 };
const HISTORY_LIMIT = 90;
const DEFAULT_PING_INTERVAL_MS = 2_000;
const MIN_PING_INTERVAL_MS = 1_000;
const MAX_PING_INTERVAL_MS = 60_000;
const PUBLIC_IP_TTL_MS = 60_000;
const NETWORK_DETAILS_TTL_MS = 15_000;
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
let cachedNetworkDetails: Omit<
  NetworkSnapshot,
  | "timestamp"
  | "pingHost"
  | "pingIntervalMs"
  | "state"
  | "latencyMs"
  | "packetLossPercent"
  | "history"
> | null = null;
let networkDetailsFetchedAt = 0;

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

function trimHistory() {
  if (pingHistory.length > HISTORY_LIMIT) {
    pingHistory = pingHistory.slice(-HISTORY_LIMIT);
  }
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
  const pingResult = await runPing(DEFAULT_PING_HOST);

  pingHistory.push({
    timestamp: Date.now(),
    latencyMs: pingResult.latencyMs,
    ok: pingResult.ok,
  });
  trimHistory();

  const packetLossPercent = pingHistory.length
    ? Math.round(
        (pingHistory.filter((sample) => !sample.ok).length /
          pingHistory.length) *
          100,
      )
    : 0;
  const networkDetails = await getNetworkDetails(forcePublicIpRefresh);

  return {
    timestamp: Date.now(),
    pingHost: DEFAULT_PING_HOST,
    pingIntervalMs,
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
  }

  void refreshSnapshot(true);
  refreshTimer = setInterval(() => {
    void refreshSnapshot();
  }, pingIntervalMs);
}

async function setPingInterval(nextPingIntervalMs: number) {
  pingIntervalMs = normalizePingIntervalMs(nextPingIntervalMs);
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
