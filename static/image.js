// Decode a file or URL into a canvas that is ready to print.

const MAX_SIDE = 6000;
const MIN_SIDE = 2400; // smaller images are resampled up, as a photo lab would

export async function loadImage(source, maxTextureSize) {
  const isFile = source instanceof Blob;
  if (isFile && source.type && !source.type.startsWith('image/')) {
    throw new Error(`${source.name || 'That file'} isn't an image. Choose a JPEG, PNG or WebP file.`);
  }

  const url = isFile ? URL.createObjectURL(source) : source;
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
  } catch {
    throw new Error(isFile
      ? `This browser can't open ${source.name || 'that image'}. Save it as a JPEG or PNG and upload that.`
      : 'The picture didn\'t load. Check your connection, then reload.');
  } finally {
    if (isFile) URL.revokeObjectURL(url);
  }

  // An SVG without a size reports 0.
  const width = image.naturalWidth || 1600;
  const height = image.naturalHeight || 1200;
  const long = Math.max(width, height);
  const target = Math.min(Math.max(long, MIN_SIDE), MAX_SIDE, maxTextureSize);
  const scale = target / long;

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // transparent areas print as bare paper
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}
