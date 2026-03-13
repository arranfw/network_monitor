import type { NetworkSnapshot } from "./shared.js";

interface NetworkMonitorApi {
  getSnapshot: () => Promise<NetworkSnapshot>;
  refresh: () => Promise<NetworkSnapshot>;
  setPingIntervalMs: (intervalMs: number) => Promise<NetworkSnapshot>;
  setChartBucketMs: (bucketMs: number) => Promise<NetworkSnapshot>;
  setMonitoringEnabled: (enabled: boolean) => Promise<NetworkSnapshot>;
  onSnapshot: (listener: (snapshot: NetworkSnapshot) => void) => () => void;
}

declare global {
  interface Window {
    networkMonitor: NetworkMonitorApi;
  }
}

export {};
