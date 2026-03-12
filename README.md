# Network Monitor

Minimal Electron tray app for macOS Sonoma that continuously pings a host, shows the latest latency in the menu bar, and opens a popup with a rolling latency/status graph.

## Requirements

- macOS Sonoma
- Node.js 24+

## Run

```bash
npm install
npm run dev
```

For a one-off build:

```bash
npm run build
npm start
```

## Notes

- The app pings `1.1.1.1` every 2 seconds by default.
- Set a different host with `PING_HOST=8.8.8.8 npm run dev`.
- The menu bar title shows the latest latency in milliseconds, or `TO` when the current ping times out.
