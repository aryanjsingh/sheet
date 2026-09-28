// Encoders that need ffmpeg (project-local via ffmpeg-static): AVIF stills and MP4/WebM video.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

let binary;
async function ffmpeg() {
  if (binary === undefined) binary = (await import('ffmpeg-static').catch(() => null))?.default || null;
  if (!binary) throw Error('This export needs ffmpeg. Run `npm install` in the Sheet folder (ffmpeg-static is a dependency).');
  return binary;
}

// Feed buffers on stdin; the result goes to a temp file (AVIF and MP4 muxers need to seek).
async function run(args, inputs, ext) {
  const bin = await ffmpeg();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-media-'));
  const out = path.join(dir, `out.${ext}`);
  try {
    await new Promise((resolve, reject) => {
      const p = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], { stdio: ['pipe', 'ignore', 'pipe'] });
      const err = [];
      p.stderr.on('data', d => err.push(d));
      p.on('error', reject);
      p.on('close', code => code === 0 ? resolve() : reject(Error(`ffmpeg failed: ${Buffer.concat(err).toString().trim().slice(-400)}`)));
      p.stdin.on('error', () => {});
      (async () => { for await (const b of inputs) if (!p.stdin.write(b)) await new Promise(r => p.stdin.once('drain', r)); p.stdin.end(); })().catch(reject);
    });
    return await fs.readFile(out);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

export const pngToAvif = png => run(['-f', 'png_pipe', '-i', 'pipe:0', '-c:v', 'libaom-av1', '-still-picture', '1', '-crf', '24', '-cpu-used', '6', '-pix_fmt', 'yuv444p'], [png], 'avif');

// frames: async iterable of PNG buffers at `fps`. mp4 is opaque H.264; webm keeps transparency (VP9 + alpha).
export async function encodeVideo(frames, { fps, format }) {
  const input = ['-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', 'pipe:0'];
  const even = ['-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2'];
  if (format === 'mp4') return run([...input, ...even, '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'], frames, 'mp4');
  return run([...input, '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '28', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4'], frames, 'webm');
}
