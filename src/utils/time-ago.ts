/**
 * `2 h ago` for a time in the past, for a line a person reads. The ISO time
 * itself when it cannot be parsed, `just now` under a minute.
 */
export function ago(iso: string | undefined, now: number = Date.now()): string {
  const ms = iso ? now - Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) return String(iso);
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}
