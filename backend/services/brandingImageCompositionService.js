import sharp from 'sharp';

const escapeXml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const wrap = (value, max = 58) => {
  const words = String(value || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && next.length > max) { lines.push(line); line = word; } else line = next;
  }
  if (line) lines.push(line);
  return lines;
};

export async function composeBrandedImage({ backgroundBuffer, logoBuffer, businessAddress, outputFormat = 'png' }) {
  if (!Buffer.isBuffer(backgroundBuffer) || (!logoBuffer && !String(businessAddress || '').trim())) return backgroundBuffer;
  const base = sharp(backgroundBuffer, { failOn: 'error' });
  const metadata = await base.metadata();
  const width = Number(metadata.width) || 1024;
  const height = Number(metadata.height) || 1024;
  const addressLines = wrap(businessAddress);
  const footerHeight = Math.min(height, Math.max(56, 54 + addressLines.length * 26));
  const logo = logoBuffer ? await sharp(logoBuffer, { failOn: 'error' }).resize({ width: Math.round(width * 0.22), height: Math.round(footerHeight * 0.72), fit: 'inside', withoutEnlargement: true }).png().toBuffer() : null;
  const overlay = [{ input: Buffer.from(`<svg width="${width}" height="${footerHeight}"><rect width="${width}" height="${footerHeight}" fill="#000" fill-opacity="0.62"/></svg>`), top: height - footerHeight, left: 0 }];
  if (logo) {
    const logoHeight = (await sharp(logo).metadata()).height || 1;
    overlay.push({ input: logo, top: height - footerHeight + Math.round((footerHeight - logoHeight) / 2), left: Math.round(width * 0.04) });
  }
  if (addressLines.length) {
    const textX = logo ? Math.round(width * 0.30) : Math.round(width * 0.06);
    const textY = height - footerHeight + 48;
    const text = addressLines.map((line, index) => `<text x="${textX}" y="${textY + index * 26}" font-family="Arial, sans-serif" font-size="22" fill="#fff">${escapeXml(line)}</text>`).join('');
    overlay.push({ input: Buffer.from(`<svg width="${width}" height="${footerHeight}">${text}</svg>`), top: height - footerHeight, left: 0 });
  }
  const result = base.composite(overlay);
  if (outputFormat === 'jpeg') return result.jpeg({ quality: 90, mozjpeg: true }).toBuffer();
  if (outputFormat === 'webp') return result.webp({ quality: 90 }).toBuffer();
  return result.png().toBuffer();
}
