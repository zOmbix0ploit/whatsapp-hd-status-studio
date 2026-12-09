import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const MAX_LONGEST_EDGE = 2048;

/**
 * Probe image dimensions and format using sharp.
 */
export async function probeImage(inputPath) {
  const meta = await sharp(inputPath).metadata();
  return {
    width: meta.width || 0,
    height: meta.height || 0,
    format: meta.format || 'unknown',
  };
}

/**
 * Optimize an image for WhatsApp HD Status:
 * - Auto-rotate according to EXIF orientation
 * - Convert to sRGB color space
 * - Resize longest edge to max 2048px without upscaling
 * - Export high-efficiency mozjpeg JPEG (quality 88)
 */
export async function processImage(inputPath, outputDir, options = {}, onProgress = () => {}) {
  onProgress({
    currentPart: 1,
    partCount: 1,
    progress: 20,
    stage: 'Optimizing HD image...',
  });

  const baseName = path.parse(options.originalName || 'status-image').name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const outFileName = `${baseName}-hd.jpg`;
  const outPath = path.join(outputDir, outFileName);

  await sharp(inputPath)
    .rotate()
    .toColorspace('srgb')
    .resize({
      width: MAX_LONGEST_EDGE,
      height: MAX_LONGEST_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({
      quality: 88,
      mozjpeg: true,
    })
    .toFile(outPath);

  const [stat, meta] = await Promise.all([
    fs.stat(outPath),
    probeImage(outPath),
  ]);

  onProgress({
    currentPart: 1,
    partCount: 1,
    progress: 90,
    stage: 'Image optimization complete',
  });

  return {
    outputs: [
      {
        fileName: outFileName,
        path: outPath,
        size: stat.size,
        duration: null,
        width: meta.width,
        height: meta.height,
        mimetype: 'image/jpeg',
      },
    ],
  };
}
