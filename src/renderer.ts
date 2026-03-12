import type { NetworkSnapshot, PingSample } from "./shared.js";

const latencyValue = document.querySelector<HTMLDivElement>("#latencyValue");
const lossValue = document.querySelector<HTMLDivElement>("#lossValue");
const stateBadge = document.querySelector<HTMLSpanElement>("#stateBadge");
const pingHost = document.querySelector<HTMLParagraphElement>("#pingHost");
const connectionValue = document.querySelector<HTMLParagraphElement>("#connectionValue");
const wifiValue = document.querySelector<HTMLParagraphElement>("#wifiValue");
const updatedValue = document.querySelector<HTMLParagraphElement>("#updatedValue");
const chartCaption = document.querySelector<HTMLParagraphElement>("#chartCaption");
const latencyChart = document.querySelector<HTMLCanvasElement>("#latencyChart");
const refreshButton = document.querySelector<HTMLButtonElement>("#refreshButton");
const intervalInput = document.querySelector<HTMLInputElement>("#intervalInput");

let latestSnapshot: NetworkSnapshot | null = null;
let isApplyingInterval = false;

function formatLatency(latencyMs: number | null) {
  if (latencyMs === null) {
    return "Timeout";
  }

  return `${Math.round(latencyMs)} ms`;
}

function formatTimestamp(timestamp: number) {
  return new Intl.DateTimeFormat([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit"
  }).format(timestamp);
}

function setMetric(element: HTMLElement | null, value: string | null) {
  if (element) {
    element.textContent = value || "Unavailable";
  }
}

function formatTimeWindowLabel(totalSeconds: number) {
  if (totalSeconds < 60) {
    return `-${Math.max(1, Math.round(totalSeconds))}s`;
  }

  const minutes = totalSeconds / 60;
  if (minutes < 10) {
    return `-${minutes.toFixed(1)}m`;
  }

  return `-${Math.round(minutes)}m`;
}

function drawHistory(samples: PingSample[], pingIntervalMs: number) {
  if (!latencyChart) {
    return;
  }

  const width = latencyChart.clientWidth || 360;
  const height = latencyChart.clientHeight || 170;
  const scale = window.devicePixelRatio || 1;

  latencyChart.width = Math.floor(width * scale);
  latencyChart.height = Math.floor(height * scale);

  const context = latencyChart.getContext("2d");
  if (!context) {
    return;
  }

  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height);

  const chartPadding = { top: 18, right: 10, bottom: 30, left: 54 };
  const chartHeight = height - chartPadding.top - chartPadding.bottom;
  const chartWidth = width - chartPadding.left - chartPadding.right;
  const visibleSamples = samples.slice(-60);
  const successfulLatencies = visibleSamples
    .map((sample) => sample.latencyMs)
    .filter((value): value is number => value !== null);
  const maxLatency = Math.max(150, ...successfulLatencies, 0);
  const yTicks = [0, maxLatency / 2, maxLatency];
  const totalWindowSeconds = Math.max(
    1,
    ((Math.max(visibleSamples.length - 1, 1) * pingIntervalMs) / 1000),
  );
  const barWidth = Math.max(4, chartWidth / Math.max(visibleSamples.length, 1) - 2);

  const background = context.createLinearGradient(0, 0, width, height);
  background.addColorStop(0, "rgba(255, 255, 255, 0.08)");
  background.addColorStop(1, "rgba(255, 255, 255, 0.02)");
  context.fillStyle = background;
  context.fillRect(0, 0, width, height);

  for (const tick of yTicks) {
    const y = chartPadding.top + chartHeight - (tick / maxLatency) * chartHeight;
    context.strokeStyle = "rgba(255, 255, 255, 0.12)";
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(chartPadding.left, y);
    context.lineTo(width - chartPadding.right, y);
    context.stroke();

    context.fillStyle = "rgba(255, 255, 255, 0.6)";
    context.font = "10px Avenir Next, sans-serif";
    context.textAlign = "right";
    context.textBaseline = "middle";
    context.fillText(`${Math.round(tick)} ms`, chartPadding.left - 8, y);
  }

  visibleSamples.forEach((sample, index) => {
    const x = chartPadding.left + index * (barWidth + 2);

    if (!sample.ok || sample.latencyMs === null) {
      context.fillStyle = "rgba(255, 107, 107, 0.75)";
      context.fillRect(x, chartPadding.top, barWidth, chartHeight);
      return;
    }

    const normalizedHeight = Math.max(6, (sample.latencyMs / maxLatency) * chartHeight);
    const y = chartPadding.top + chartHeight - normalizedHeight;

    if (sample.latencyMs < 60) {
      context.fillStyle = "rgba(116, 232, 180, 0.9)";
    } else if (sample.latencyMs < 120) {
      context.fillStyle = "rgba(255, 202, 107, 0.9)";
    } else {
      context.fillStyle = "rgba(255, 145, 77, 0.92)";
    }

    context.fillRect(x, y, barWidth, normalizedHeight);
  });

  context.fillStyle = "rgba(255, 255, 255, 0.75)";
  context.font = "11px Avenir Next, sans-serif";
  context.textBaseline = "alphabetic";
  context.textAlign = "left";
  context.fillText(formatTimeWindowLabel(totalWindowSeconds), chartPadding.left, height - 6);
  context.textAlign = "center";
  context.fillText("Time", chartPadding.left + chartWidth / 2, height - 6);
  context.textAlign = "right";
  context.fillText("Now", width - chartPadding.right, height - 6);

  context.save();
  context.translate(14, chartPadding.top + chartHeight / 2);
  context.rotate(-Math.PI / 2);
  context.textAlign = "center";
  context.fillText("Latency (ms)", 0, 0);
  context.restore();
}

function render(snapshot: NetworkSnapshot) {
  latestSnapshot = snapshot;

  if (latencyValue) {
    latencyValue.textContent = formatLatency(snapshot.latencyMs);
  }

  if (lossValue) {
    lossValue.textContent = `${snapshot.packetLossPercent}%`;
  }

  if (stateBadge) {
    stateBadge.textContent = snapshot.state;
    stateBadge.dataset.state = snapshot.state;
  }

  if (pingHost) {
    pingHost.textContent = `Ping target ${snapshot.pingHost}`;
  }

  setMetric(
    connectionValue,
    snapshot.hardwareLabel
      ? snapshot.interfaceName === snapshot.hardwareLabel
        ? snapshot.interfaceName
        : `${snapshot.hardwareLabel} (${snapshot.interfaceName})`
      : snapshot.interfaceName
  );
  setMetric(wifiValue, snapshot.ssid);
  setMetric(updatedValue, formatTimestamp(snapshot.timestamp));

  if (intervalInput && !isApplyingInterval) {
    intervalInput.value = String(Math.round(snapshot.pingIntervalMs / 1000));
  }

  if (chartCaption) {
    chartCaption.textContent =
      snapshot.latencyMs === null
        ? "Current sample timed out. Red bars indicate missed replies."
        : "Green bars are healthy latency. Amber and orange mark slower responses.";
  }

  drawHistory(snapshot.history, snapshot.pingIntervalMs);
}

refreshButton?.addEventListener("click", async () => {
  const snapshot = await window.networkMonitor.refresh();
  render(snapshot);
});

async function applyPingInterval() {
  if (!intervalInput) {
    return;
  }

  const parsedValue = Number.parseInt(intervalInput.value, 10);
  const nextSeconds = Number.isFinite(parsedValue)
    ? Math.min(Math.max(parsedValue, 1), 60)
    : 2;

  intervalInput.value = String(nextSeconds);
  isApplyingInterval = true;

  try {
    const snapshot = await window.networkMonitor.setPingIntervalMs(nextSeconds * 1000);
    render(snapshot);
  } finally {
    isApplyingInterval = false;
  }
}

intervalInput?.addEventListener("change", () => {
  void applyPingInterval();
});

intervalInput?.addEventListener("blur", () => {
  void applyPingInterval();
});

window.addEventListener("resize", () => {
  if (latestSnapshot) {
    drawHistory(latestSnapshot.history, latestSnapshot.pingIntervalMs);
  }
});

const resizeObserver = new ResizeObserver(() => {
  if (latestSnapshot) {
    drawHistory(latestSnapshot.history, latestSnapshot.pingIntervalMs);
  }
});

if (latencyChart) {
  resizeObserver.observe(latencyChart);
}

window.networkMonitor.onSnapshot((snapshot) => {
  render(snapshot);
});

window.networkMonitor.getSnapshot().then((snapshot) => {
  render(snapshot);
});
