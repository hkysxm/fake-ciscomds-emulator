const pad = (v: string | number, n: number) => String(v).padEnd(n);
export const table = (
  headers: string[],
  rows: (string | number)[][],
  widths: number[],
) =>
  [
    headers.map((h, i) => pad(h, widths[i])).join(" "),
    widths.map((w) => "-".repeat(w)).join(" "),
    ...rows.map((r) => r.map((v, i) => pad(v, widths[i])).join(" ")),
  ].join("\n");
