export function formatKb(kb: number): string {
  if (!Number.isFinite(kb) || kb <= 0) return "0 KB";
  if (kb >= 1024 * 1024) {
    const gb = kb / (1024 * 1024);
    return `${roundValue(gb)} GB`;
  }
  if (kb >= 1024) {
    const mb = kb / 1024;
    return `${roundValue(mb)} MB`;
  }
  return `${Math.round(kb)} KB`;
}

function roundValue(value: number) {
  if (value >= 10) return Math.round(value).toString();
  return (Math.round(value * 10) / 10).toFixed(1).replace(/\.0$/, "");
}
