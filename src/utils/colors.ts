// Minimal picocolors-compatible ANSI colour helper (zero dependencies).
// Mirrors picocolors' codes and TTY/NO_COLOR detection so existing
// output (and tests) are unchanged when stdout is not a TTY.
const isColorSupported: boolean =
  !!process.stdout.isTTY &&
  !process.env.NO_COLOR &&
  process.env.TERM !== "dumb";

function wrap(open: number, close: number): (s: string) => string {
  return (s: string) => (isColorSupported ? `\x1b[${open}m${s}\x1b[${close}m` : String(s));
}

const colors: Record<string, (s: string) => string> = {
  reset: wrap(0, 0),
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  italic: wrap(3, 23),
  underline: wrap(4, 24),
  blink: wrap(5, 25),
  inverse: wrap(7, 27),
  hidden: wrap(8, 28),
  strikethrough: wrap(9, 29),
  black: wrap(30, 39),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  white: wrap(37, 39),
  gray: wrap(90, 39),
  brightBlack: wrap(90, 39),
  brightRed: wrap(91, 39),
  brightGreen: wrap(92, 39),
  brightYellow: wrap(93, 39),
  brightBlue: wrap(94, 39),
  brightMagenta: wrap(95, 39),
  brightCyan: wrap(96, 39),
  brightWhite: wrap(97, 39),
  bgBlack: wrap(40, 49),
  bgRed: wrap(41, 49),
  bgGreen: wrap(42, 49),
  bgYellow: wrap(43, 49),
  bgBlue: wrap(44, 49),
  bgMagenta: wrap(45, 49),
  bgCyan: wrap(46, 49),
  bgWhite: wrap(47, 49),
  bgBrightBlack: wrap(100, 49),
  bgBrightRed: wrap(101, 49),
  bgBrightGreen: wrap(102, 49),
  bgBrightYellow: wrap(103, 49),
  bgBrightBlue: wrap(104, 49),
  bgBrightMagenta: wrap(105, 49),
  bgBrightCyan: wrap(106, 49),
  bgBrightWhite: wrap(107, 49),
};

export default Object.assign(colors, { isColorSupported });
