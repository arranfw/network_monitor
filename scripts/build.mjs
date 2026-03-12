import esbuild from "esbuild";
import { watch as watchFile } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const watchMode = process.argv.includes("--watch");
const currentFile = fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFile);
const rootDir = path.resolve(currentDir, "..");
const srcDir = path.join(rootDir, "src");
const distDir = path.join(rootDir, "dist");

const entryPoints = [
  {
    entryPoints: [path.join(srcDir, "main.ts")],
    outfile: path.join(distDir, "main.js"),
    platform: "node",
    format: "esm",
    bundle: true,
    packages: "external",
    external: ["electron"],
    sourcemap: true,
    target: "node20"
  },
  {
    entryPoints: [path.join(srcDir, "preload.ts")],
    outfile: path.join(distDir, "preload.cjs"),
    platform: "node",
    format: "cjs",
    bundle: true,
    packages: "external",
    external: ["electron"],
    sourcemap: true,
    target: "node20"
  },
  {
    entryPoints: [path.join(srcDir, "renderer.ts")],
    outfile: path.join(distDir, "renderer.js"),
    platform: "browser",
    format: "esm",
    bundle: true,
    sourcemap: true,
    target: "chrome124"
  },
  {
    entryPoints: [path.join(srcDir, "styles.css")],
    outfile: path.join(distDir, "styles.css"),
    bundle: true,
    sourcemap: true,
    target: "chrome124"
  }
];

async function copyStaticFiles() {
  await mkdir(distDir, { recursive: true });
  await cp(path.join(srcDir, "index.html"), path.join(distDir, "index.html"));
}

async function buildOnce() {
  await rm(distDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });
  await Promise.all(entryPoints.map((options) => esbuild.build(options)));
  await copyStaticFiles();
  process.stdout.write("Build complete\n");
}

async function watchBuild() {
  await mkdir(distDir, { recursive: true });
  const contexts = await Promise.all(
    entryPoints.map((options) => esbuild.context(options))
  );

  await Promise.all(contexts.map((context) => context.watch()));
  await copyStaticFiles();
  process.stdout.write("Watching source files\n");

  const staticWatcher = watchFile(path.join(srcDir, "index.html"), async () => {
    await copyStaticFiles();
    process.stdout.write("Copied index.html\n");
  });

  const stop = async () => {
    staticWatcher.close();
    await Promise.all(contexts.map((context) => context.dispose()));
    process.exit(0);
  };

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise(() => {});
}

if (watchMode) {
  await watchBuild();
} else {
  await buildOnce();
}
