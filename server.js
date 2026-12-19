const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');

const app = express();
const PORT = process.env.PORT || 3000;

const PUBLIC_DIR = path.join(__dirname, 'public');
const OUTPUT_DIR = path.join(PUBLIC_DIR, 'outputs');
const DB_PATH = path.join(__dirname, 'videos.json');

fs.mkdirSync(OUTPUT_DIR, { recursive: true });

app.use(express.json());
app.use(express.static(PUBLIC_DIR));

function loadVideos() {
  try {
    if (fs.existsSync(DB_PATH)) {
      return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    }
  } catch (_) {}
  return [];
}

function saveVideos(list) {
  fs.writeFileSync(DB_PATH, JSON.stringify(list, null, 2), 'utf8');
}

const jobs = new Map();
let completedVideos = loadVideos();

function escapeDrawtext(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/%/g, '\\%')
    .replace(/\r?\n/g, ' ');
}

function findFontPath() {
  const candidates = [
    '/usr/share/fonts/truetype/noto/NotoSansThai-Regular.ttf',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

app.post('/api/generate', (req, res) => {
  const { prompt, duration, audio, language, mode } = req.body || {};

  if (!prompt || !String(prompt).trim()) {
    return res.status(400).json({ error: 'กรุณาใส่คำสั่ง เพื่อสร้างรูป/คลิป' });
  }

  const parsedDuration = Number(duration);
  if (!Number.isFinite(parsedDuration) || parsedDuration < 5 || parsedDuration > 100) {
    return res.status(400).json({ error: 'ความยาวต้องอยู่ระหว่าง 5-100' });
  }

  const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const filename = `${id}.mp4`;
  const outFile = path.join(OUTPUT_DIR, filename);
  const enableAudio = audio !== 'ปิด';
  const cleanPrompt = String(prompt).trim();

  const job = {
    id,
    prompt: cleanPrompt,
    duration: parsedDuration,
    audio: enableAudio ? 'เปิด' : 'ปิด',
    language: language || 'ไทย',
    mode: mode || 'คลิป/รูป',
    progress: 1,
    status: 'processing',
    error: null,
    url: null
  };

  jobs.set(id, job);

  const args = ['-y'];

  // แหล่งภาพเคลื่อนไหวพื้นหลังจริง (สีไล่ระดับ/เคลื่อนไหวตามเวลา)
  args.push(
    '-f', 'lavfi',
    '-i', `color=c=#111827:s=1280x720:r=24:d=${parsedDuration}`
  );

  // เสียงจริง (sine/ambient tone เมื่อเลือก เปิด) หรือเงียบ
  if (enableAudio) {
    args.push(
      '-f', 'lavfi',
      '-i', `sine=frequency=440:sample_rate=44100:duration=${parsedDuration}`
    );
  }

  const fontPath = findFontPath();
  const safeText = escapeDrawtext(cleanPrompt.slice(0, 120));
  const safeBrand = escapeDrawtext('Videoclipinliteralsense');

  const filters = [
    `geq=r='128+60*sin(2*PI*t/6+X/400)':g='100+50*cos(2*PI*t/8+Y/300)':b='190+55*sin(2*PI*t/5)'`
  ];

  if (fontPath) {
    filters.push(
      `drawtext=fontfile='${escapeDrawtext(fontPath)}':text='${safeBrand}':fontcolor=white@0.85:fontsize=28:x=48:y=42`,
      `drawtext=fontfile='${escapeDrawtext(fontPath)}':text='${safeText}':fontcolor=white:fontsize=42:x=(w-text_w)/2:y=(h-text_h)/2:box=1:boxcolor=black@0.55:boxborderw=18`
    );
  }

  args.push('-vf', filters.join(','));

  if (enableAudio) {
    args.push(
      '-af', 'volume=0.08,afade=t=in:st=0:d=1',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-preset', 'ultrafast',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-shortest'
    );
  } else {
    args.push(
      '-an',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-preset', 'ultrafast'
    );
  }

  args.push('-progress', 'pipe:1', '-nostats', outFile);

  const proc = spawn(ffmpegPath, args);
  const totalUs = parsedDuration * 1_000_000;
  let stderrBuf = '';

  proc.stdout.on('data', (chunk) => {
    const lines = chunk.toString().split('\n');
    for (const line of lines) {
      if (line.startsWith('out_time_us=')) {
        const us = Number(line.split('=')[1]);
        if (Number.isFinite(us) && us > 0) {
          const pct = Math.max(1, Math.min(99, Math.floor((us / totalUs) * 100)));
          job.progress = Math.max(job.progress, pct);
        }
      }
    }
  });

  proc.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString();
  });

  proc.on('close', (code) => {
    if (code === 0 && fs.existsSync(outFile)) {
      job.progress = 100;
      job.status = 'completed';
      job.url = `/outputs/${filename}`;

      const record = {
        id: job.id,
        prompt: job.prompt,
        duration: job.duration,
        audio: job.audio,
        language: job.language,
        mode: job.mode,
        url: job.url,
        completedAt: new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })
      };

      completedVideos.unshift(record);
      completedVideos = completedVideos.slice(0, 30);
      saveVideos(completedVideos);
    } else {
      job.status = 'failed';
      job.error = stderrBuf.slice(-400) || 'FFmpeg เรนเดอร์ไม่สำเร็จ';
    }
  });

  return res.json({ id, progress: job.progress, status: job.status });
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'ไม่พบงานสร้างนี้' });
  return res.json(job);
});

app.get('/api/videos', (req, res) => {
  return res.json({ videos: completedVideos });
});

app.listen(PORT, () => {
  console.log(`Videoclipinliteralsense real MP4 server on port ${PORT}`);
});
