import sharp from 'sharp';

const LOGO_LEFT_MARGIN = 0.04;
const LOGO_MAX_WIDTH = 0.22;
const LOGO_TEXT_GAP = 16;
const TEXT_BLOCK_MARGIN = 0.06;

const escapeXml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const wrap = (value, max = 58) => {
  const words = String(value || '').split(/\s+/).filter(Boolean).flatMap((word) => {
    if (word.length <= max) return [word];
    const chunks = [];
    for (let index = 0; index < word.length; index += max) chunks.push(word.slice(index, index + max));
    return chunks;
  });
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && next.length > max) { lines.push(line); line = word; } else line = next;
  }
  if (line) lines.push(line);
  return lines;
};

export function calculateCompositionLayout({ width, height, footerHeight = 0, headline = '', cta = '', textPlacement = 'top-left' } = {}) {
  const safeWidth = Math.max(1, Number(width) || 1);
  const safeHeight = Math.max(1, Number(height) || 1);
  const panelWidth = Math.max(1, Math.round(safeWidth * 0.84));
  const margin = Math.round(safeWidth * TEXT_BLOCK_MARGIN);
  const titleLines = wrap(headline, safeWidth >= 700 ? 34 : 26);
  const ctaLines = safeHeight >= 120 ? wrap(cta, safeWidth >= 700 ? 48 : 34) : [];
  const availableHeight = safeHeight - Number(footerHeight || 0) - (margin * 2);
  const ctaMinimumHeight = ctaLines.length ? 24 : 0;
  const titleFontSize = Math.min(52, Math.round(safeWidth * 0.052), Math.floor((availableHeight - 32 - ctaMinimumHeight) / Math.max(1, titleLines.length * 1.18)));
  const ctaFontSize = ctaLines.length ? Math.max(12, Math.min(26, Math.round(titleFontSize * 0.48))) : 0;
  if (titleLines.length && titleFontSize < 14) throw Object.assign(new Error('The promotional headline cannot fit safely in the available poster area.'), { code: 'promotional_text_does_not_fit' });
  if (ctaLines.length && ctaFontSize < 12) throw Object.assign(new Error('The promotional CTA cannot fit safely in the available poster area.'), { code: 'promotional_text_does_not_fit' });
  const panelHeight = titleLines.length * Math.round(titleFontSize * 1.18) + (ctaLines.length ? ctaFontSize * 2 : 0) + 32;
  if (panelHeight > availableHeight) throw Object.assign(new Error('Promotional text exceeds the safe composition area.'), { code: 'promotional_text_does_not_fit' });
  const right = textPlacement.endsWith('right');
  const bottom = textPlacement.startsWith('bottom');
  const left = right ? safeWidth - panelWidth - margin : margin;
  const top = bottom
    ? Math.max(margin, safeHeight - Number(footerHeight || 0) - panelHeight - margin)
    : margin;
  return { left, top, width: panelWidth, height: panelHeight, titleLines, ctaLines, titleFontSize, ctaFontSize, bottom: top + panelHeight, right: left + panelWidth };
}

export function validateCompositionLayout({ width, height, textBounds, logoBounds, elements = [] } = {}) {
  const boxes = elements.length ? elements : [
    ...(textBounds ? [{ name: 'text', ...textBounds }] : []),
    ...(logoBounds ? [{ name: 'logo', ...logoBounds }] : []),
  ];
  for (const box of boxes) {
    if (box.left < 0 || box.top < 0 || box.right > width || box.bottom > height) {
      const code = box.name === 'logo' ? 'promotional_logo_clipped' : 'promotional_text_clipped';
      throw Object.assign(new Error(`Promotional ${box.name || 'composition element'} would be clipped.`), { code });
    }
  }
  for (let index = 0; index < boxes.length; index += 1) {
    for (let next = index + 1; next < boxes.length; next += 1) {
      const first = boxes[index]; const second = boxes[next];
      if (first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top) {
        throw Object.assign(new Error(`Promotional ${first.name || 'composition element'} and ${second.name || 'composition element'} would overlap.`), { code: 'promotional_elements_overlap' });
      }
    }
  }
  return true;
}

export async function validateComposedImage(buffer, { width, height, format } = {}) {
  const metadata = await sharp(buffer, { failOn: 'error' }).metadata();
  if (Number(metadata.width) !== Number(width) || Number(metadata.height) !== Number(height)) throw Object.assign(new Error('Promotional image dimensions changed during composition.'), { code: 'promotional_dimensions_invalid' });
  if (format && metadata.format !== format) throw Object.assign(new Error('Promotional image format changed during composition.'), { code: 'promotional_format_invalid' });
  return metadata;
}

const nearWhite = (r, g, b) => r >= 248 && g >= 248 && b >= 248;

// Only remove white pixels when they are a clearly connected opaque edge
// background. White logo details enclosed by coloured pixels remain intact.
export async function prepareLogoOverlay(logoBuffer) {
  if (!Buffer.isBuffer(logoBuffer)) return null;
  const source = sharp(logoBuffer, { failOn: 'error' });
  const metadata = await source.metadata();
  if (metadata.format !== 'png') return logoBuffer;
  const width = Number(metadata.width) || 0;
  const height = Number(metadata.height) || 0;
  if (!width || !height) return logoBuffer;
  const { data, info } = await source.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let position = 0; position < width * height; position += 1) {
    if (data[(position * 4) + 3] !== 255) return logoBuffer;
  }
  const index = (x, y) => (y * info.width + x) * 4;
  const isWhite = (x, y) => {
    const offset = index(x, y);
    return data[offset + 3] === 255 && nearWhite(data[offset], data[offset + 1], data[offset + 2]);
  };
  const visited = new Uint8Array(width * height);
  const queue = [];
  const enqueue = (x, y) => {
    const position = y * width + x;
    if (!visited[position] && isWhite(x, y)) { visited[position] = 1; queue.push(position); }
  };
  for (let x = 0; x < width; x += 1) { enqueue(x, 0); enqueue(x, height - 1); }
  for (let y = 1; y < height - 1; y += 1) { enqueue(0, y); enqueue(width - 1, y); }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const position = queue[cursor];
    const x = position % width;
    const y = Math.floor(position / width);
    if (x > 0) enqueue(x - 1, y);
    if (x + 1 < width) enqueue(x + 1, y);
    if (y > 0) enqueue(x, y - 1);
    if (y + 1 < height) enqueue(x, y + 1);
  }
  const borderPixels = (width * 2) + ((height - 2) * 2);
  if (!borderPixels || queue.length < borderPixels * 0.9) return logoBuffer;
  for (const position of queue) data[(position * 4) + 3] = 0;
  return sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

export async function composeBrandedImage({ backgroundBuffer, logoBuffer, businessAddress, headline, cta, textPlacement = 'top-left', outputFormat = 'png' }) {
  if (!Buffer.isBuffer(backgroundBuffer) || (!logoBuffer && !String(businessAddress || '').trim() && !String(headline || '').trim() && !String(cta || '').trim())) return backgroundBuffer;
  const base = sharp(backgroundBuffer, { failOn: 'error' });
  const metadata = await base.metadata();
  const width = Number(metadata.width) || 1024;
  const height = Number(metadata.height) || 1024;
  const renderText = width >= 160 && height >= 160;
  const addressLines = wrap(businessAddress);
  const footerHeight = Math.min(height, Math.max(56, 54 + addressLines.length * 26));
  const logoLeft = Math.round(width * LOGO_LEFT_MARGIN);
  const textX = logoBuffer ? Math.round(width * 0.30) : Math.round(width * 0.06);
  const logoMaxWidth = Math.max(1, Math.min(Math.round(width * LOGO_MAX_WIDTH), textX - logoLeft - LOGO_TEXT_GAP));
  const preparedLogo = logoBuffer ? await prepareLogoOverlay(logoBuffer) : null;
  const logo = preparedLogo
    ? await sharp(preparedLogo, { failOn: 'error' }).resize({ width: logoMaxWidth, height: Math.round(footerHeight * 0.72), fit: 'inside', withoutEnlargement: true, kernel: sharp.kernel.lanczos3 }).png().toBuffer()
    : null;
  const logoHeight = logo ? ((await sharp(logo).metadata()).height || 1) : 0;
  const logoBounds = logo ? { name: 'logo', left: logoLeft, top: height - footerHeight + Math.round((footerHeight - logoHeight) / 2), right: logoLeft + ((await sharp(logo).metadata()).width || 1), bottom: height - footerHeight + Math.round((footerHeight - logoHeight) / 2) + logoHeight } : null;
  const addressBounds = addressLines.length ? { name: 'address', left: textX, top: height - footerHeight, right: width - Math.round(width * 0.04), bottom: height } : null;
  validateCompositionLayout({ width, height, elements: [...(logoBounds ? [logoBounds] : []), ...(addressBounds ? [addressBounds] : [])] });
  const overlay = [{ input: Buffer.from(`<svg width="${width}" height="${footerHeight}"><rect width="${width}" height="${footerHeight}" fill="#000" fill-opacity="0.62"/></svg>`), top: height - footerHeight, left: 0 }];
  if (logo) {
    overlay.push({ input: logo, top: height - footerHeight + Math.round((footerHeight - logoHeight) / 2), left: logoLeft });
  }
  if (addressLines.length) {
    const textY = height - footerHeight + 48;
    const text = addressLines.map((line, index) => `<text x="${textX}" y="${textY + index * 26}" font-family="Arial, sans-serif" font-size="22" fill="#fff">${escapeXml(line)}</text>`).join('');
    overlay.push({ input: Buffer.from(`<svg width="${width}" height="${footerHeight}">${text}</svg>`), top: height - footerHeight, left: 0 });
  }
  if (renderText && (String(headline || '').trim() || String(cta || '').trim())) {
    const layout = calculateCompositionLayout({ width, height, footerHeight, headline, cta, textPlacement });
    validateCompositionLayout({ width, height, elements: [layout, ...(logoBounds ? [logoBounds] : []), ...(addressBounds ? [addressBounds] : [])] });
    const title = layout.titleLines.map((line, index) => `<text x="24" y="${30 + index * Math.round(layout.titleFontSize * 1.18)}" font-family="Arial, sans-serif" font-size="${layout.titleFontSize}" font-weight="700" fill="#fff">${escapeXml(line)}</text>`).join('');
    const ctaY = 30 + layout.titleLines.length * Math.round(layout.titleFontSize * 1.18) + layout.ctaFontSize;
    const ctaText = layout.ctaLines.map((line) => `<text x="24" y="${ctaY}" font-family="Arial, sans-serif" font-size="${layout.ctaFontSize}" fill="#f2f4f7">${escapeXml(line)}</text>`).join('');
    const panel = `<svg width="${layout.width}" height="${layout.height}"><rect x="0" y="0" width="${layout.width}" height="${layout.height}" rx="18" fill="#101828" fill-opacity="0.78"/>${title}${ctaText}</svg>`;
    overlay.push({ input: Buffer.from(panel), top: layout.top, left: layout.left });
  }
  const result = base.composite(overlay);
  const output = outputFormat === 'jpeg'
    ? result.jpeg({ quality: 90, mozjpeg: true })
    : outputFormat === 'webp' ? result.webp({ quality: 90 }) : result.png();
  const buffer = await output.toBuffer();
  await validateComposedImage(buffer, { width, height, format: outputFormat === 'jpeg' ? 'jpeg' : outputFormat === 'webp' ? 'webp' : 'png' });
  return buffer;
}
