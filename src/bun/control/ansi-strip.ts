/**
 * Strip ANSI/VT escape sequences (CSI, OSC, DCS/APC/PM, single-char ESC) and
 * resolve bare carriage returns (`\r`) so raw PTY ring-buffer fallback reads
 * return readable plain text.
 */

// OSC: ESC ] ... (BEL | ST)
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// DCS / SOS / PM / APC: ESC [PX^_] ... ST
const STRING_SEQ_RE = /\x1b[PX^_][\s\S]*?\x1b\\/g;
// CSI: ESC [ params intermediates final
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// 2-byte ESC sequences (charset selection, etc.)
const ESC_2BYTE_RE = /\x1b[()#%*+\-./][0-9A-Za-z]/g;
const ESC_SINGLE_RE = /\x1b[@-Z\\-_]/g;
// Remaining C0 control characters other than \n, \r, \t
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripAnsi(input: string): string {
  const withoutEscapes = input
    .replace(OSC_RE, "")
    .replace(STRING_SEQ_RE, "")
    .replace(CSI_RE, "")
    .replace(ESC_2BYTE_RE, "")
    .replace(ESC_SINGLE_RE, "")
    .replace(CONTROL_RE, "");

  // Normalize CRLF -> LF, then resolve bare \r overwrites within each line
  // (e.g. progress bars and spinners).
  const normalized = withoutEscapes.replace(/\r\n/g, "\n");
  return normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const segments = line.split("\r");
      let current = "";
      for (const seg of segments) {
        if (seg.length === 0) continue;
        // Simulate terminal overwrite from column 0.
        current = seg.length >= current.length ? seg : seg + current.slice(seg.length);
      }
      return current;
    })
    .join("\n");
}

/**
 * Split text into lines, drop trailing blank viewport lines, and return the
 * last `maxLines` lines.
 */
export function tailLines(text: string, maxLines: number): string[] {
  const limit = Math.max(1, Math.min(Math.floor(maxLines || 100), 10_000));
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  // Trim trailing empty/whitespace-only lines (common in fixed-height xterm buffers).
  while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") {
    rawLines.pop();
  }
  if (rawLines.length <= limit) return rawLines;
  return rawLines.slice(rawLines.length - limit);
}
