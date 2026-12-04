const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { execFile, spawn } = require("child_process");
const { promisify } = require("util");
const fs = require("fs");
const path = require("path");
const os = require("os");

const execFileAsync = promisify(execFile);
const app = express();
const PORT = process.env.PORT || 10000;

app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "25mb" }));

const TMP_DIR = path.join(__dirname, "tmp");
const CLIPS_DIR = path.join(__dirname, "public", "clips");
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(CLIPS_DIR, { recursive: true });
app.use("/clips", express.static(CLIPS_DIR));

const potEntry = "/opt/bgutil-pot/server/build/main.js";
if (fs.existsSync(potEntry)) {
  const potProc = spawn("node", [potEntry, "--host", "127.0.0.1", "--port", "4416"], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: false
  });
  potProc.stdout.on("data", (d) => console.log("[POT]", d.toString().trim()));
  potProc.stderr.on("data", (d) => console.error("[POT ERR]", d.toString().trim()));
  potProc.on("error", (err) => console.error("PO Token server error:", err.message));
  console.log("PO Token session provider started on 127.0.0.1:4416");
}

async function isPotSessionLive() {
  try {
    const res = await fetch("http://127.0.0.1:4416/ping", {
      signal: AbortSignal.timeout(1500)
    });
    return res.ok;
  } catch {
    return false;
  }
}

const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: 500 * 1024 * 1024 }
});

function getCropFilter(aspectRatio = "9:16 Vertical") {
  if (aspectRatio.startsWith("9:16")) {
    return "crop=min(iw\\,ih*9/16):ih,scale=720:1280:flags=lanczos";
  }
  if (aspectRatio.startsWith("1:1")) {
    return "crop=min(iw\\,ih):min(iw\\,ih),scale=720:720:flags=lanczos";
  }
  if (aspectRatio.startsWith("4:5")) {
    return "crop=min(iw\\,ih*4/5):ih,scale=720:900:flags=lanczos";
  }
  return "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2";
}

async function cutVideoSegments(sourcePath, clips, aspectRatio, baseUrl) {
  const vf = getCropFilter(aspectRatio);
  const results = [];

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const start = Math.max(0, Number(clip.startSec ?? clip.start ?? 0));
    const end = Math.max(start + 2, Number(clip.endSec ?? clip.end ?? start + 12));
    const duration = Math.max(2, end - start);
    const outName = `clip_${Date.now()}_${i}.mp4`;
    const outPath = path.join(CLIPS_DIR, outName);

    await execFileAsync("ffmpeg", [
      "-y", "-ss", String(start), "-i", sourcePath,
      "-t", String(duration), "-vf", vf,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
      "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
      outPath
    ]);

    results.push({
      ...clip,
      start,
      end,
      startSec: start,
      endSec: end,
      videoUrl: `${baseUrl}/clips/${outName}`
    });
  }
  return results;
}

async function downloadYouTubeWithSession(youtubeUrl, downloadedPath) {
  const proxyUrl = process.env.YT_PROXY_URL ? process.env.YT_PROXY_URL.trim() : "";

  // Clear stale cached tokens before generating a fresh cookieless session
  await execFileAsync("yt-dlp", ["--rm-cache-dir"]).catch(() => {});

  const strategies = [
    {
      name: "cookieless-default+pot",
      extractorArgs: "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"
    },
    {
      name: "cookieless-tv-embedded+pot",
      extractorArgs: "youtube:player_client=tv,web_embedded;youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"
    },
    {
      name: "cookieless-safari-mweb+pot",
      extractorArgs: "youtube:player_client=web_safari,mweb;youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"
    }
  ];

  let lastErr = null;
  for (const strat of strategies) {
    if (fs.existsSync(downloadedPath)) fs.unlinkSync(downloadedPath);

    const args = [
      "--no-playlist",
      "--force-ipv4",
      "--js-runtimes", "node",
      "--extractor-args", strat.extractorArgs,
      "-f", "bv*[ext=mp4][height<=1080]+ba[ext=m4a]/b[ext=mp4]/b",
      "--merge-output-format", "mp4",
      "-o", downloadedPath
    ];

    if (proxyUrl) args.push("--proxy", proxyUrl);
    args.push(youtubeUrl);

    try {
      console.log(`Trying session strategy: ${strat.name}`);
      await execFileAsync("yt-dlp", args, { maxBuffer: 15 * 1024 * 1024 });
      if (fs.existsSync(downloadedPath)) {
        console.log(`Succeeded with strategy: ${strat.name}`);
        return;
      }
    } catch (err) {
      lastErr = err;
      console.warn(`Strategy ${strat.name} failed:`, err.stderr ? err.stderr.slice(-300) : err.message);
    }
  }
  throw lastErr || new Error("All cookieless session strategies failed.");
}

const healthPayload = async () => ({
  status: "ok",
  ok: true,
  engine: "ffmpeg",
  ytDlpReady: true,
  sessionMode: "cookieless-pot",
  potServerInstalled: fs.existsSync(potEntry),
  potSessionLive: await isPotSessionLive(),
  hasProxy: Boolean(process.env.YT_PROXY_URL)
});

app.get("/", async (_req, res) => res.json(await healthPayload()));
app.get("/health", async (_req, res) => res.json(await healthPayload()));
app.get("/api/health", async (_req, res) => res.json(await healthPayload()));

app.post("/api/upload-clips", upload.single("video"), async (req, res) => {
  const uploadedPath = req.file?.path;
  try {
    if (!uploadedPath) return res.status(400).json({ error: "No video file received." });
    const aspectRatio = req.body.aspectRatio || "9:16 Vertical";
    const clips = JSON.parse(req.body.clips || "[]");
    const protocol = req.headers["x-forwarded-proto"] || req.protocol;
    const baseUrl = `${protocol}://${req.get("host")}`;
    const cutClips = await cutVideoSegments(uploadedPath, clips, aspectRatio, baseUrl);
    return res.json({ ok: true, clips: cutClips });
  } catch (err) {
    return res.status(500).json({ error: err.message || "FFmpeg processing failed." });
  } finally {
    if (uploadedPath && fs.existsSync(uploadedPath)) fs.unlink(uploadedPath, () => {});
  }
});

app.post("/api/youtube-clips", async (req, res) => {
  const { youtubeUrl, clips, segments, aspectRatio = "9:16 Vertical" } = req.body || {};
  const targetClips = Array.isArray(clips) ? clips : segments;
  if (!youtubeUrl || !Array.isArray(targetClips) || targetClips.length === 0) {
    return res.status(400).json({ error: "youtubeUrl and clips[] are required." });
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "yt-"));
  const downloadedPath = path.join(workDir, "source.mp4");

  try {
    await downloadYouTubeWithSession(youtubeUrl, downloadedPath);

    const protocol = req.headers["x-forwarded-proto"] || req.protocol;
    const baseUrl = `${protocol}://${req.get("host")}`;
    const cutClips = await cutVideoSegments(downloadedPath, targetClips, aspectRatio, baseUrl);
    return res.json({ ok: true, clips: cutClips });
  } catch (err) {
    return res.status(502).json({
      error: "YouTube session download failed on server",
      details: err.stderr ? err.stderr.slice(-600) : err.message
    });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

app.listen(PORT, () => {
  console.log(`AI Clipping OS Backend listening on port ${PORT}`);
});