import path from 'node:path';
import { processVideo } from './videoProcessor.js';
import { processImage } from './imageProcessor.js';
import { safeCleanup } from '../utils/tempCleanup.js';

/**
 * Detect whether a file/mimetype represents a video or an image.
 */
export function detectMediaType(mimetype = '', fileName = '') {
  const mime = mimetype.toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';

  const ext = path.extname(fileName).toLowerCase();
  if (['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'].includes(ext)) return 'video';
  if (['.jpg', '.jpeg', '.png', '.webp', '.heic'].includes(ext)) return 'image';
  return null;
}

/**
 * Execute the shared optimization + optional WhatsApp delivery pipeline.
 * Ensures temporary input files and non-retained outputs are cleaned up in finally blocks.
 */
export async function executeMediaPipeline({
  job,
  report,
  inputPath,
  workDir,
  mediaType,
  preset = '1080p',
  deliveryMode = 'chat',
  caption = '',
  targetJid = null,
  keepOutputsForDownload = false,
  deliverPart = null,
  qualityNote = '',
}) {
  let outputs = [];
  let keepWorkDir = false;

  try {
    if (mediaType === 'video') {
      const res = await processVideo(
        inputPath,
        workDir,
        { preset, originalName: job.fileName },
        (patch) => report(patch)
      );
      outputs = res.outputs;
    } else if (mediaType === 'image') {
      const res = await processImage(
        inputPath,
        workDir,
        { originalName: job.fileName },
        (patch) => report(patch)
      );
      outputs = res.outputs;
    } else {
      throw new Error(`Unsupported media type: ${mediaType}`);
    }

    // Remove the raw uploaded/downloaded source immediately to free disk space
    await safeCleanup(inputPath);

    const totalParts = outputs.length;

    if (deliverPart && deliveryMode !== 'download') {
      for (let i = 0; i < totalParts; i += 1) {
        const part = outputs[i];
        const partNumber = i + 1;
        report({
          status: 'processing',
          currentPart: partNumber,
          partCount: totalParts,
          progress: Math.min(99, 90 + Math.round(((i + 0.5) / totalParts) * 9)),
          stage:
            deliveryMode === 'status'
              ? `Posting Part ${partNumber}/${totalParts} to Status...`
              : `Delivering Part ${partNumber}/${totalParts} to WhatsApp...`,
        });

        const baseCaption = caption?.trim()
          ? `${caption.trim()}\n\n`
          : '';
        const defaultTag =
          deliveryMode === 'status'
            ? (caption?.trim() || '')
            : `${baseCaption}✅ HD Ready (Part ${partNumber}/${totalParts}) — Forward to My Status${partNumber === 1 && qualityNote ? `\n${qualityNote}` : ''}`;

        await deliverPart({
          part,
          partNumber,
          totalParts,
          caption: defaultTag,
          deliveryMode,
          targetJid,
          mediaType,
        });
      }
    }

    keepWorkDir = Boolean(keepOutputsForDownload && outputs.length > 0);

    return {
      workDir: keepWorkDir ? workDir : null,
      keepOutputsForDownload: keepWorkDir,
      outputs,
      stage:
        deliveryMode === 'status'
          ? `Posted ${totalParts} HD part${totalParts > 1 ? 's' : ''} to Status`
          : deliveryMode === 'download'
            ? `Ready for download (${totalParts} part${totalParts > 1 ? 's' : ''})`
            : `Delivered ${totalParts} HD part${totalParts > 1 ? 's' : ''} to WhatsApp`,
    };
  } finally {
    await safeCleanup(inputPath);
    if (!keepWorkDir) {
      await safeCleanup(workDir);
    }
  }
}
