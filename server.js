const express = require("express"), puppeteer = require("puppeteer"), ffmpeg = require("ffmpeg-static");
const { spawn } = require("child_process"), crypto = require("crypto"), os = require("os"), path = require("path");
const app = express(), jobs = {};
let busy = false;
app.use(express.json({ limit:"15mb" }));
app.use(express.static("public"));

const clock = () => {
  let now = 0, id = 0; const timers = new Map(), start = Date.now(); let frames = [];
  performance.now = () => now;
  Date.now = () => start + now;
  window.requestAnimationFrame = f => { frames.push(f); return ++id; };
  window.setTimeout = (f, d=0, ...a) => { timers.set(++id, { f, a, at:now+d }); return id; };
  window.setInterval = (f, d=16, ...a) => { timers.set(++id, { f, a, at:now+d, every:Math.max(d,1) }); return id; };
  window.clearTimeout = window.clearInterval = i => timers.delete(i);
  window.__tick = ms => {
    now = ms;
    for (const [i,t] of [...timers]) if (t.at <= now && typeof t.f === "function") { t.every ? t.at += t.every : timers.delete(i); t.f(...t.a); }
    const run = frames; frames = []; run.forEach(f => f(now));
  };
};

async function render(job, { html, width, height, fps, seconds }) {
  let browser;
  try {
    browser = await puppeteer.launch({ args:["--no-sandbox","--disable-dev-shm-usage","--use-angle=swiftshader","--enable-unsafe-swiftshader"], protocolTimeout:0 });
    const page = await browser.newPage();
    await page.setViewport({ width, height });
    await page.evaluateOnNewDocument(clock);
    await page.setContent(html, { waitUntil:"networkidle0", timeout:90000 });
    const seek = await page.evaluate(() => typeof window.seek === "function");
    const ff = spawn(ffmpeg, ["-y","-f","image2pipe","-framerate",String(fps),"-i","-","-c:v","libx264","-preset","veryfast","-pix_fmt","yuv420p","-movflags","+faststart",job.file], { stdio:["pipe","ignore","ignore"] });
    const closed = new Promise(ok => ff.on("close", ok));
    ff.stdin.on("error", () => {});
    const began = Date.now();
    for (let i = 0; i < job.total; i++) {
      await page.evaluate((t, s) => s ? window.seek(t) : window.__tick(t*1000), i/fps, seek);
      ff.stdin.write(await page.screenshot({ type:"jpeg", quality:90 }));
      job.frame = i+1; job.speed = job.frame / ((Date.now()-began)/1000);
    }
    ff.stdin.end();
    if (await closed !== 0) throw new Error("ffmpeg failed");
    job.done = true;
  } catch (e) { job.error = e.message; }
  finally { if (browser) await browser.close(); busy = false; }
}

app.post("/render", (req, res) => {
  const b = req.body;
  if (process.env.RENDER_KEY && b.key !== process.env.RENDER_KEY) return res.status(401).json({ error:"Wrong key" });
  if (busy) return res.status(429).json({ error:"Another render is running" });
  const ok = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
  if (!b.html || !ok(b.width,100,1920) || !ok(b.height,100,1920) || !ok(b.fps,10,60) || !ok(b.seconds,1,60)) return res.status(400).json({ error:"Bad settings" });
  busy = true;
  const id = crypto.randomUUID();
  jobs[id] = { frame:0, total:b.fps*b.seconds, speed:0, file:path.join(os.tmpdir(), id+".mp4") };
  render(jobs[id], b);
  res.json({ id });
});
app.get("/status/:id", (req, res) => res.json(jobs[req.params.id] || { error:"Job lost (server restarted)" }));
app.get("/video/:id", (req, res) => jobs[req.params.id]?.done ? res.download(jobs[req.params.id].file, "video.mp4") : res.sendStatus(404));
app.listen(process.env.PORT || 3000);
