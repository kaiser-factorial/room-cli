/** Split long instruction lines into rows so paging can reveal every character. */
export function skillTextRows(text: string, columns = process.stdout.columns ?? 100): string[] {
  const width = Math.max(8, columns - 8);
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    const characters = Array.from(line.replace(/\t/g, "    "));
    if (!characters.length) rows.push("");
    for (let from = 0; from < characters.length; from += width)
      rows.push(characters.slice(from, from + width).join(""));
  }
  return rows;
}
