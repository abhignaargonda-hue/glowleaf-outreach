/** Removes quoted history: everything from an "On … wrote:" line, and lines starting with ">". */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    // "On Mon, 1 Dec 2026 at 10:00, X <x@y> wrote:" (may wrap onto the next line)
    if (/^On\b/i.test(trimmed)) {
      const joined = (trimmed + " " + (lines[i + 1] ?? "").trim()).trim();
      if (/wrote:\s*$/i.test(trimmed) || /wrote:\s*$/i.test(joined)) break;
    }
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(trimmed)) break;
    if (/^From:\s.+/i.test(trimmed) && out.length > 0 && /^(Sent|Date):/i.test((lines[i + 1] ?? "").trim())) break;
    if (trimmed.startsWith(">")) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}
