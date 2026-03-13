const { contextBridge, ipcRenderer } = require("electron") as typeof import("electron");

contextBridge.exposeInMainWorld("networkMonitor", {
  getSnapshot: () => ipcRenderer.invoke("network:get-snapshot"),
  refresh: () => ipcRenderer.invoke("network:refresh"),
  setPingIntervalMs: (intervalMs: number) =>
    ipcRenderer.invoke("network:set-ping-interval", intervalMs),
  setChartBucketMs: (bucketMs: number) =>
    ipcRenderer.invoke("network:set-chart-bucket", bucketMs),
  setMonitoringEnabled: (enabled: boolean) =>
    ipcRenderer.invoke("network:set-monitoring-enabled", enabled),
  onSnapshot: (listener: (snapshot: unknown) => void) => {
    const wrappedListener = (_event: unknown, snapshot: unknown) => {
      listener(snapshot);
    };

    ipcRenderer.on("network:snapshot", wrappedListener);
    return () => {
      ipcRenderer.removeListener("network:snapshot", wrappedListener);
    };
  }
});
