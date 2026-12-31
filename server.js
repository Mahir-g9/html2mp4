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
  let seed = 1; Math.random = () => (seed = (seed*16807) % 2147483647) / 2147483647;
  window.__tick = ms => {
    now = ms;
    for (const [i,t] of [...timers]) if (t.at <= now && typeof t.f === "function") { t.every ? t.at += t.every : timers.delete(i); t.f(...t.a); }
    const run = frames; frames = []; run.forEach(f => f(now));
  };
};

const fs = require("fs");
const run = args => new Promise((ok, no) => spawn(ffmpeg, args, { stdio:"ignore" }).on("error", no).on("close", c => c ? no(new Error("ffmpeg failed or ran out of memory")) : ok()));

async function chunk(job, { html, width, height, fps }, from, to, file) {
  const browser = await puppeteer.launch({ args:["--no-sandbox","--disable-dev-shm-usage","--use-angle=swiftshader","--enable-unsafe-swiftshader"], protocolTimeout:180000 });
  let ff;
  try {
    const page = await browser.newPage();
    await page.setViewport({ width, height });
    
    await page.setContent(html.replace(/^(\s*<!DOCTYPE[^>]*>)?/i, m => m + "<script>(" + clock + ")()</script>"), { waitUntil:"networkidle0", timeout:90000 });
    const seek = await page.evaluate(() => typeof window.seek === "function");
    if (!seek) for (let i = 0; i < from; i++) await page.evaluate(t => window.__tick(t), i*1000/fps);
    ff = spawn(ffmpeg, ["-y","-f","image2pipe","-framerate",String(fps),"-i","-","-c:v","libx264","-preset","ultrafast","-threads","1","-pix_fmt","yuv420p",file], { stdio:["pipe","ignore","ignore"] });
    const closed = new Promise(ok => ff.on("close", ok));
    ff.stdin.on("error", () => {});
    for (let i = from; i < to; i++) {
      const began = Date.now();
      await page.evaluate((t, s) => s ? window.seek(t) : window.__tick(t*1000), i/fps, seek);
      ff.stdin.write(await page.screenshot({ type:"jpeg", quality:90 }));
      job.frame = i+1; job.speed = 1000 / Math.max(Date.now()-began, 1);
    }
    ff.stdin.end();
    if (await closed !== 0) throw new Error("ffmpeg failed or ran out of memory");
  } finally {
    if (ff && ff.exitCode === null) ff.kill();
    await browser.close().catch(() => {});
  }
}

async function render(job, opts) {
  const parts = [], list = job.file + ".txt", size = opts.fps * 2;
  job.size = size;
  try {
    for (let from = 0; from < job.total; from += size) {
      const file = job.file + "." + parts.length + ".mp4";
      parts.push(file);
      for (let tries = 1; ; tries++) {
        try { job.note = tries > 1 ? "retry " + tries + " of 3: " + job.last : ""; await chunk(job, opts, from, Math.min(from+size, job.total), file); break; }
        catch (e) { job.last = e.message; console.log(e.message); if (tries === 3) throw e; await new Promise(ok => setTimeout(ok, 3000)); }
      }
    }
    fs.writeFileSync(list, parts.map(f => "file '" + f + "'").join("\n"));
    await run(["-y","-f","concat","-safe","0","-i",list,"-c","copy","-movflags","+faststart",job.file]);
    job.done = true;
  } catch (e) { job.error = e.message; }
  finally { for (const f of [...parts, list]) fs.rmSync(f, { force:true }); busy = false; }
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
app.get("/video/:id", (req, res) => jobs[req.params.id]?.done ? (req.query.dl ? res.download(jobs[req.params.id].file, "video.mp4") : res.sendFile(jobs[req.params.id].file)) : res.sendStatus(404));
app.listen(process.env.PORT || 3000);
