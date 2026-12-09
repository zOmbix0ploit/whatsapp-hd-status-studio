import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

const MAX_1080_SEGMENT_SEC = 29;
const SPLIT_THRESHOLD_SEC = 30;
const MAX_720_CLIP_SEC = 60;

/**
 * Probe video metadata using ffprobe.
 */
export function probeVideo(inputPath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      inputPath,
    ];

    const proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to execute ffprobe: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`ffprobe exited with code ${code}: ${stderr.trim() || 'Unknown error'}`));
      }
      try {
        const data = JSON.parse(stdout);
        const streams = Array.isArray(data.streams) ? data.streams : [];
        const videoStream = streams.find((s) => s.codec_type === 'video');
        const audioStream = streams.find((s) => s.codec_type === 'audio');

        if (!videoStream) {
          return reject(new Error('No video stream found in uploaded file'));
        }

        const duration = Number.parseFloat(data.format?.duration || videoStream.duration || '0');
        const width = Number.parseInt(videoStream.width || '0', 10);
        const height = Number.parseInt(videoStream.height || '0', 10);

        resolve({
          duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
          width,
          height,
          codec: videoStream.codec_name || 'unknown',
          hasAudio: Boolean(audioStream),
        });
      } catch (err) {
        reject(new Error(`Failed to parse ffprobe output: ${err.message}`));
      }
    });
  });
}

function parseOutTimeSeconds(value) {
  // Format: HH:MM:SS.microseconds
  const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value.trim());
  if (!match) return null;
  const hours = Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2], 10);
  const seconds = Number.parseFloat(match[3]);
  return hours * 3600 + minutes * 60 + seconds;
}

/**
 * Run a single ffmpeg encoding pass and emit 0..100 progress for that pass.
 */
function runFfmpegEncode(args, targetDurationSec, onPassProgress) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdoutBuffer = '';
    let stderrTail = '';

    proc.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';

      for (const line of lines) {
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();

        if (key === 'out_time') {
          const sec = parseOutTimeSeconds(val);
          if (sec !== null && targetDurationSec > 0) {
            const pct = Math.min(99, Math.max(0, Math.round((sec / targetDurationSec) * 100)));
            onPassProgress?.(pct);
          }
        } else if (key === 'progress' && val === 'end') {
          onPassProgress?.(100);
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to execute ffmpeg: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`ffmpeg exited with code ${code}: ${stderrTail.trim() || 'Encoding failed'}`));
      }
      resolve();
    });
  });
}

function buildFfmpegArgs({
  inputPath,
  outputPath,
  startSec,
  durationSec,
  maxWidth,
  hasAudio,
  constrainedBitrateKbps = null,
}) {
  const args = ['-y'];

  if (startSec > 0) {
    args.push('-ss', startSec.toFixed(3));
  }

  args.push('-i', inputPath);

  if (durationSec > 0) {
    args.push('-t', durationSec.toFixed(3));
  }

  args.push(
    '-map', '0:v:0',
    ...(hasAudio ? ['-map', '0:a:0?'] : ['-an']),
    '-c:v', 'libx264',
    '-profile:v', 'high',
    '-level', '4.1',
    '-pix_fmt', 'yuv420p',
    '-vf', `scale='trunc(min(${maxWidth},iw)/2)*2':-2`,
    '-r', '30',
    '-g', '60'
  );

  if (constrainedBitrateKbps !== null) {
    args.push(
      '-b:v', `${constrainedBitrateKbps}k`,
      '-maxrate', `${constrainedBitrateKbps}k`,
      '-bufsize', `${constrainedBitrateKbps * 2}k`
    );
  } else {
    args.push(
      '-crf', '21',
      '-maxrate', '3800k',
      '-bufsize', '7600k'
    );
  }

  if (hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '128k');
  }

  args.push(
    '-movflags', '+faststart',
    '-avoid_negative_ts', 'make_zero',
    '-progress', 'pipe:1',
    '-nostats',
    outputPath
  );

  return args;
}

/**
 * Process a video file for WhatsApp HD Status with optional 29s auto-splitting
 * and an automatic 15.5 MB per-clip safety guard.
 */
export async function processVideo(inputPath, outputDir, options = {}, onProgress = () => {}) {
  const preset = options.preset === '720p' ? '720p' : '1080p';
  const maxWidth = preset === '720p' ? 720 : 1080;

  onProgress({ stage: 'Analyzing video streams...', progress: 2 });
  const probe = await probeVideo(inputPath);

  if (probe.duration <= 0) {
    throw new Error('Could not determine video duration');
  }

  const segments = [];
  if (preset === '1080p' && probe.duration > SPLIT_THRESHOLD_SEC) {
    const partCount = Math.ceil(probe.duration / MAX_1080_SEGMENT_SEC);
    for (let i = 0; i < partCount; i += 1) {
      const start = i * MAX_1080_SEGMENT_SEC;
      const segDur = Math.min(MAX_1080_SEGMENT_SEC, probe.duration - start);
      if (segDur >= 0.4) {
        segments.push({ index: i + 1, start, duration: segDur });
      }
    }
  } else {
    const effectiveDur = preset === '720p'
      ? Math.min(probe.duration, MAX_720_CLIP_SEC)
      : probe.duration;
    segments.push({ index: 1, start: 0, duration: effectiveDur });
  }

  const totalParts = segments.length;
  const baseName = path.parse(options.originalName || 'status-video').name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const outputs = [];

  for (let i = 0; i < totalParts; i += 1) {
    const seg = segments[i];
    const partLabel = totalParts > 1 ? `-part${seg.index}of${totalParts}` : '';
    const outFileName = `${baseName}${partLabel}-hd.mp4`;
    const outPath = path.join(outputDir, outFileName);

    const emitPartProgress = (partPct, customStage) => {
      const overall = Math.min(
        95,
        Math.round(((i + partPct / 100) / totalParts) * 90) + 5
      );
      onProgress({
        currentPart: seg.index,
        partCount: totalParts,
        progress: overall,
        stage: customStage || `Encoding Part ${seg.index}/${totalParts}... (${partPct}%)`,
      });
    };

    emitPartProgress(0);

    const firstPassArgs = buildFfmpegArgs({
      inputPath,
      outputPath: outPath,
      startSec: seg.start,
      durationSec: seg.duration,
      maxWidth,
      hasAudio: probe.hasAudio,
    });

    await runFfmpegEncode(firstPassArgs, seg.duration, (pct) => {
      emitPartProgress(pct);
    });

    // 15.5 MB Safety Guard
    let stat = await fs.stat(outPath);
    if (stat.size > config.maxClipBytes) {
      const audioOverheadKbps = probe.hasAudio ? 128 : 0;
      const tightenedKbps = Math.max(
        300,
        Math.floor((15.0 * 8192) / Math.max(1, seg.duration) - audioOverheadKbps)
      );

      logger.info(
        { part: seg.index, totalParts, sizeBytes: stat.size, tightenedKbps },
        'Clip exceeded 15.5 MB safety threshold; running constrained bitrate pass'
      );

      emitPartProgress(0, `Optimizing Part ${seg.index}/${totalParts} under 15.5 MB...`);

      const secondPassArgs = buildFfmpegArgs({
        inputPath,
        outputPath: outPath,
        startSec: seg.start,
        durationSec: seg.duration,
        maxWidth,
        hasAudio: probe.hasAudio,
        constrainedBitrateKbps: tightenedKbps,
      });

      await runFfmpegEncode(secondPassArgs, seg.duration, (pct) => {
        emitPartProgress(pct, `Optimizing Part ${seg.index}/${totalParts} under 15.5 MB... (${pct}%)`);
      });

      stat = await fs.stat(outPath);
    }

    const outProbe = await probeVideo(outPath).catch(() => ({
      duration: seg.duration,
      width: Math.min(maxWidth, probe.width),
      height: probe.height,
    }));

    outputs.push({
      fileName: outFileName,
      path: outPath,
      size: stat.size,
      duration: Math.round(outProbe.duration * 10) / 10,
      width: outProbe.width,
      height: outProbe.height,
      mimetype: 'video/mp4',
    });
  }

  return {
    probe,
    outputs,
  };
}
