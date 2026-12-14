import QRCode from "qrcode";

export interface RenderQROptions {
  small?: boolean;
  // Accepted for call-site compatibility; only halfblock rendering is used.
  protocol?: string;
}

/**
 * Render a QR code to stdout using Unicode half-block characters.
 * (Vendored minimal renderer — replaces the qr-term dependency, which is
 * only ever called with { small: true, protocol: "halfblock" } here.)
 */
export async function renderQR(text: string, options: RenderQROptions = {}): Promise<void> {
  const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
  const size = qr.modules.size;
  const margin = options.small ? 1 : 2;
  const full = size + margin * 2;
  const isDark = (x: number, y: number): boolean => {
    const mx = x - margin;
    const my = y - margin;
    return mx >= 0 && mx < size && my >= 0 && my < size ? Boolean(qr.modules.get(my, mx)) : false;
  };
  const lines: string[] = [];
  for (let y = 0; y < full; y += 2) {
    let line = "";
    let lastFg = "";
    let lastBg = "";
    for (let x = 0; x < full; x++) {
      const topDark = isDark(x, y);
      const botDark = y + 1 < full ? isDark(x, y + 1) : false;
      const fg = topDark ? "38;2;0;0;0" : "38;2;255;255;255";
      const bg = botDark ? "48;2;0;0;0" : "48;2;255;255;255";
      if (fg !== lastFg) { line += `\x1b[${fg}m`; lastFg = fg; }
      if (bg !== lastBg) { line += `\x1b[${bg}m`; lastBg = bg; }
      line += "▀";
    }
    lines.push(line + "\x1b[0m");
  }
  process.stdout.write(lines.join("\n"));
}
