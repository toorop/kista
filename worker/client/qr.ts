import qrcode from "qrcode-generator";

/**
 * Generates a crisp, high-contrast inline SVG QR code with quiet zone (zero external CDN).
 */
export function buildQrSvg(text: string): string {
  const qr = qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();

  const count = qr.getModuleCount();
  const margin = 3;
  const size = count + margin * 2;
  const rects: string[] = [];

  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        rects.push(`<rect x="${c + margin}" y="${r + margin}" width="1" height="1"/>`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR Code"><rect width="${size}" height="${size}" fill="#ffffff"/><g fill="#111318">${rects.join(
    ""
  )}</g></svg>`;
}

export interface ShareCardOptions {
  url: string;
  title: string;
  siteTitle: string;
  badgeText: string;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let cut = text;
  while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

/**
 * Renders a crisp 900x1120 Nordic-styled Share Card PNG (monogram + share title + badges + QR code + URL)
 * ready to save or share directly in WhatsApp, Signal, Messages, or email.
 */
export async function buildShareCardPng(opts: ShareCardOptions): Promise<Blob> {
  const W = 900;
  const H = 1120;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D unavailable");

  // Outer Nordic dark canvas
  ctx.fillStyle = "#0f1115";
  ctx.fillRect(0, 0, W, H);

  // Elevated card container
  const pad = 40;
  const cardX = pad;
  const cardY = pad;
  const cardW = W - pad * 2;
  const cardH = H - pad * 2;

  ctx.save();
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 32);
  ctx.fillStyle = "#161920";
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = "#262b36";
  ctx.stroke();

  // Clip top amber accent bar inside rounded card
  ctx.clip();
  ctx.fillStyle = "#d4975a";
  ctx.fillRect(cardX, cardY, cardW, 8);
  ctx.restore();

  // Header: Kista monogram + site title
  const fontSans = '-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif';
  const fontMono = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  const headerY = 104;
  ctx.font = `600 28px ${fontSans}`;
  const brandLabel = opts.siteTitle || "Kista";
  const brandTextW = ctx.measureText(brandLabel).width;
  const iconW = 36;
  const iconH = 28;
  const brandTotalW = iconW + 14 + brandTextW;
  const brandX = Math.round((W - brandTotalW) / 2);

  // Draw crisp chest icon
  ctx.strokeStyle = "#d4975a";
  ctx.lineWidth = 3;
  drawRoundedRect(ctx, brandX, headerY - 22, iconW, iconH, 5);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(brandX, headerY - 12);
  ctx.lineTo(brandX + iconW, headerY - 12);
  ctx.stroke();
  ctx.fillStyle = "#161920";
  drawRoundedRect(ctx, brandX + 13, headerY - 16, 10, 8, 2);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = "#d4975a";
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(brandLabel, brandX + iconW + 14, headerY + 2);

  // Share title (bold, centered)
  ctx.fillStyle = "#eef0f5";
  ctx.font = `700 42px ${fontSans}`;
  ctx.textAlign = "center";
  const displayTitle = fitText(ctx, opts.title, cardW - 96);
  ctx.fillText(displayTitle, W / 2, 184);

  // Subtitle / metadata pill
  ctx.font = `500 22px ${fontSans}`;
  const displayBadge = fitText(ctx, opts.badgeText, cardW - 140);
  const badgeW = ctx.measureText(displayBadge).width + 44;
  const badgeH = 42;
  const badgeX = Math.round((W - badgeW) / 2);
  const badgeY = 208;
  drawRoundedRect(ctx, badgeX, badgeY, badgeW, badgeH, 21);
  ctx.fillStyle = "rgba(212, 151, 90, 0.14)";
  ctx.fill();
  ctx.strokeStyle = "rgba(212, 151, 90, 0.35)";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = "#e3b380";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(displayBadge, W / 2, badgeY + badgeH / 2 + 1);

  // White rounded QR container
  const qrBoxSize = 620;
  const qrBoxX = Math.round((W - qrBoxSize) / 2);
  const qrBoxY = 286;
  drawRoundedRect(ctx, qrBoxX, qrBoxY, qrBoxSize, qrBoxSize, 26);
  ctx.fillStyle = "#ffffff";
  ctx.fill();

  // Draw pixel-sharp QR modules
  const qr = qrcode(0, "M");
  qr.addData(opts.url, "Byte");
  qr.make();
  const count = qr.getModuleCount();
  const qrMargin = 44;
  const avail = qrBoxSize - qrMargin * 2;
  const cell = Math.max(4, Math.floor(avail / count));
  const qrPixelSize = cell * count;
  const qrStartX = qrBoxX + Math.floor((qrBoxSize - qrPixelSize) / 2);
  const qrStartY = qrBoxY + Math.floor((qrBoxSize - qrPixelSize) / 2);

  ctx.fillStyle = "#111318";
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        ctx.fillRect(qrStartX + c * cell, qrStartY + r * cell, cell, cell);
      }
    }
  }

  // Clean URL footer
  const shortUrl = opts.url.replace(/^https?:\/\//i, "");
  ctx.fillStyle = "#9aa2b1";
  ctx.font = `500 22px ${fontMono}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(fitText(ctx, shortUrl, cardW - 96), W / 2, 976);

  ctx.fillStyle = "#697181";
  ctx.font = `400 20px ${fontSans}`;
  ctx.fillText("Scan the QR code or open the link to access", W / 2, 1020);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Failed to encode PNG"));
    }, "image/png");
  });
}
