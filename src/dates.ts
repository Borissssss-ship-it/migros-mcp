/** YYYY-MM-DD in Swiss time: in UTC, "today" is still yesterday until 1 or 2 am. */
export function swissDate(d: Date): string {
  return d.toLocaleDateString("en-CA", { timeZone: "Europe/Zurich" });
}
