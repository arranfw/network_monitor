import type { ConnectionState, NetworkSnapshot, PingSample } from "./shared.js";

const latencyValue = document.querySelector<HTMLDivElement>("#latencyValue");
const lossValue = document.querySelector<HTMLDivElement>("#lossValue");
const stateBadge = document.querySelector<HTMLSpanElement>("#stateBadge");
const pingHost = document.querySelector<HTMLParagraphElement>("#pingHost");
const connectionValue = document.querySelector<HTMLParagraphElement>("#connectionValue");
const wifiValue = document.querySelector<HTMLParagraphElement>("#wifiValue");
const updatedValue = document.querySelector<HTMLParagraphElement>("#updatedValue");
const pingPulse = document.querySelector<HTMLSpanElement>("#pingPulse");
const latencyChart = document.querySelector<HTMLCanvasElement>("#latencyChart");
const intervalInput = document.querySelector<HTMLInputElement>("#intervalInput");
const bucketInput = document.querySelector<HTMLInputElement>("#bucketInput");
const monitoringToggle = document.querySelector<HTMLInputElement>("#monitoringToggle");

let latestSnapshot: NetworkSnapshot | null = null;
let isApplyingInterval = false;
let isApplyingBucket = false;
let isApplyingMonitoring = false;
const DEFAULT_CHART_BUCKET_MS = 60_000;
const MIN_CHART_BUCKET_MS = 6_000;
const MIN_CHART_BUCKET_MINUTES = 0.1;
const MAX_CHART_BUCKET_MINUTES = 60;
let chartBucketMs = DEFAULT_CHART_BUCKET_MS;
let lastRenderedSequence: number | null = null;

function formatBucketMinutes(bucketMs: number) {
  const bucketMinutes = bucketMs / DEFAULT_CHART_BUCKET_MS;
  return Number.isInteger(bucketMinutes)
    ? String(bucketMinutes)
    : bucketMinutes.toFixed(1);
}

function normalizeChartBucketMs(bucketMs: number) {
  if (!Number.isFinite(bucketMs)) {
    return DEFAULT_CHART_BUCKET_MS;
  }

  return Math.round(
    Math.min(Math.max(bucketMs, MIN_CHART_BUCKET_MS), MAX_CHART_BUCKET_MINUTES * DEFAULT_CHART_BUCKET_MS),
  );
}

function formatLatency(latencyMs: number | null) {
  if (latencyMs === null) {
    return "Timeout";
  }

  return `${Math.round(latencyMs)} ms`;
}

function triggerPingPulse() {
  if (!pingPulse) {
    return;
  }

  pingPulse.classList.remove("is-active");
  void pingPulse.offsetWidth;
  pingPulse.classList.add("is-active");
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

  const roundedSeconds = Math.max(1, Math.round(totalSeconds));
  const minutes = Math.floor(roundedSeconds / 60);
  const seconds = roundedSeconds % 60;

  if (seconds === 0) {
    return `-${minutes}m`;
  }

  return `-${minutes}m ${seconds}s`;
}

function buildAggregatedBars(
  samples: PingSample[],
  maxBars: number,
  bucketWindowMs: number,
) {
  const groupedSamples = new Map<number, PingSample[]>();

  for (const sample of samples) {
    const bucketIndex = Math.floor(sample.timestamp / bucketWindowMs);
    const bucket = groupedSamples.get(bucketIndex);

    if (bucket) {
      bucket.push(sample);
    } else {
      groupedSamples.set(bucketIndex, [sample]);
    }
  }

  const currentBucketIndex = Math.floor(Date.now() / bucketWindowMs);
  const firstVisibleBucketIndex = currentBucketIndex - maxBars + 1;
  const bars = [];

  for (
    let bucketIndex = firstVisibleBucketIndex;
    bucketIndex <= currentBucketIndex;
    bucketIndex += 1
  ) {
    const chunk = groupedSamples.get(bucketIndex);

    if (!chunk?.length) {
      bars.push({
        latencyMs: null,
        p95LatencyMs: null,
        hasOfflineSample: false,
        hasSamples: false,
      });
      continue;
    }

    const successfulLatencies = chunk
      .map((sample) => sample.latencyMs)
      .filter((value): value is number => value !== null)
      .sort((left, right) => left - right);
    const p95Index = successfulLatencies.length
      ? Math.ceil(successfulLatencies.length * 0.95) - 1
      : -1;

    bars.push({
      latencyMs: successfulLatencies.length
        ? successfulLatencies.reduce((total, value) => total + value, 0) / successfulLatencies.length
        : null,
      p95LatencyMs: successfulLatencies.length ? successfulLatencies[p95Index] : null,
      hasOfflineSample: chunk.some((sample) => !sample.ok || sample.latencyMs === null),
      hasSamples: true,
    });
  }

  return bars;
}

function drawHistory(
  samples: PingSample[],
  bucketWindowMs: number,
  connectionState: ConnectionState,
) {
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
  const barWidth = 2;
  const p95BarWidth = 4;
  const barGap = 2;
  const maxBars = Math.max(1, Math.floor((chartWidth + barGap) / (barWidth + barGap)));
  const effectiveBucketWindowMs = normalizeChartBucketMs(bucketWindowMs);
  const aggregatedBars = buildAggregatedBars(samples, maxBars, effectiveBucketWindowMs);
  const successfulLatencies = aggregatedBars
    .flatMap((bar) => [bar.latencyMs, bar.p95LatencyMs])
    .filter((value): value is number => value !== null);
  const maxLatency = Math.max(150, ...successfulLatencies, 0);
  const yTicks = [0, maxLatency / 2, maxLatency];
  const secondsPerBar = effectiveBucketWindowMs / 1000;
  const fullWindowSeconds = Math.max(1, maxBars * secondsPerBar);
  const seriesWidth = aggregatedBars.length
    ? aggregatedBars.length * barWidth + (aggregatedBars.length - 1) * barGap
    : 0;
  const seriesStartX = chartPadding.left + chartWidth - seriesWidth;

  const background = context.createLinearGradient(0, 0, width, height);
  if (connectionState === "offline") {
    background.addColorStop(0, "rgba(255, 107, 107, 0.16)");
    background.addColorStop(1, "rgba(255, 107, 107, 0.05)");
  } else {
    background.addColorStop(0, "rgba(255, 255, 255, 0.08)");
    background.addColorStop(1, "rgba(255, 255, 255, 0.02)");
  }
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

  aggregatedBars.forEach((bar, index) => {
    const x = seriesStartX + index * (barWidth + barGap);
    const p95X = x - Math.floor((p95BarWidth - barWidth) / 2);

    if (!bar.hasSamples) {
      return;
    }

    if (bar.p95LatencyMs !== null) {
      const normalizedP95Height = Math.max(6, (bar.p95LatencyMs / maxLatency) * chartHeight);
      const p95Y = chartPadding.top + chartHeight - normalizedP95Height;

      if (bar.p95LatencyMs < 60) {
        context.fillStyle = "rgba(116, 232, 180, 0.28)";
      } else if (bar.p95LatencyMs < 120) {
        context.fillStyle = "rgba(255, 202, 107, 0.28)";
      } else {
        context.fillStyle = "rgba(255, 145, 77, 0.3)";
      }

      context.fillRect(p95X, p95Y, p95BarWidth, normalizedP95Height);
    }

    if (bar.hasOfflineSample || bar.latencyMs === null) {
      context.fillStyle = "rgba(255, 107, 107, 0.75)";
      context.fillRect(x, chartPadding.top, barWidth, chartHeight);
      return;
    }

    const normalizedHeight = Math.max(6, (bar.latencyMs / maxLatency) * chartHeight);
    const y = chartPadding.top + chartHeight - normalizedHeight;

    if (bar.latencyMs < 60) {
      context.fillStyle = "rgba(116, 232, 180, 0.9)";
    } else if (bar.latencyMs < 120) {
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
  context.fillText(
    formatTimeWindowLabel(fullWindowSeconds),
    chartPadding.left,
    height - 6,
  );
  context.textAlign = "right";
  context.fillText("Now", width - chartPadding.right, height - 6);
}

function render(snapshot: NetworkSnapshot) {
  const latestSequence = snapshot.history.at(-1)?.sequence ?? null;
  const shouldPulse =
    snapshot.monitoringEnabled &&
    latestSequence !== null &&
    latestSequence !== lastRenderedSequence;

  latestSnapshot = snapshot;
  lastRenderedSequence = latestSequence;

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

  if (bucketInput && !isApplyingBucket) {
    chartBucketMs = normalizeChartBucketMs(snapshot.chartBucketMs);
    bucketInput.value = formatBucketMinutes(chartBucketMs);
  }

  if (monitoringToggle && !isApplyingMonitoring) {
    monitoringToggle.checked = snapshot.monitoringEnabled;
  }

  if (shouldPulse) {
    triggerPingPulse();
  }

  drawHistory(snapshot.history, chartBucketMs, snapshot.state);
}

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

async function applyChartBucket() {
  if (!bucketInput) {
    return;
  }

  const parsedValue = Number.parseFloat(bucketInput.value);
  const nextMinutes = Number.isFinite(parsedValue)
    ? Math.min(Math.max(parsedValue, MIN_CHART_BUCKET_MINUTES), MAX_CHART_BUCKET_MINUTES)
    : 1;

  chartBucketMs = normalizeChartBucketMs(nextMinutes * DEFAULT_CHART_BUCKET_MS);
  bucketInput.value = formatBucketMinutes(chartBucketMs);
  isApplyingBucket = true;

  try {
    if (latestSnapshot) {
      drawHistory(latestSnapshot.history, chartBucketMs, latestSnapshot.state);
    }

    const snapshot = await window.networkMonitor.setChartBucketMs(chartBucketMs);
    render(snapshot);
  } finally {
    isApplyingBucket = false;
  }
}

async function applyMonitoringEnabled() {
  if (!monitoringToggle) {
    return;
  }

  isApplyingMonitoring = true;

  try {
    const snapshot = await window.networkMonitor.setMonitoringEnabled(
      monitoringToggle.checked,
    );
    render(snapshot);
  } finally {
    isApplyingMonitoring = false;
  }
}

intervalInput?.addEventListener("change", () => {
  void applyPingInterval();
});

intervalInput?.addEventListener("blur", () => {
  void applyPingInterval();
});

bucketInput?.addEventListener("change", () => {
  void applyChartBucket();
});

bucketInput?.addEventListener("blur", () => {
  void applyChartBucket();
});

monitoringToggle?.addEventListener("change", () => {
  void applyMonitoringEnabled();
});

window.addEventListener("resize", () => {
  if (latestSnapshot) {
    drawHistory(
      latestSnapshot.history,
      chartBucketMs,
      latestSnapshot.state,
    );
  }
});

const resizeObserver = new ResizeObserver(() => {
  if (latestSnapshot) {
    drawHistory(
      latestSnapshot.history,
      chartBucketMs,
      latestSnapshot.state,
    );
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
