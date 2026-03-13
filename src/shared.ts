export type ConnectionState = "online" | "degraded" | "offline";

export interface PingSample {
  sequence: number;
  timestamp: number;
  latencyMs: number | null;
  ok: boolean;
}

export interface NetworkSnapshot {
  timestamp: number;
  pingHost: string;
  pingIntervalMs: number;
  chartBucketMs: number;
  monitoringEnabled: boolean;
  state: ConnectionState;
  latencyMs: number | null;
  packetLossPercent: number;
  interfaceName: string | null;
  hardwareLabel: string | null;
  ssid: string | null;
  localIpv4: string | null;
  publicIpv4: string | null;
  gateway: string | null;
  downloadBytesPerSecond: number;
  uploadBytesPerSecond: number;
  history: PingSample[];
}
