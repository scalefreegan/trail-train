// The account's calendars, as the settings dialog lists them for switching
// on and off. Kept apart from sync-google-cal.mjs (which runs on import) so
// the mapping can be tested.

// One row per calendar the account can see, from the API's calendarList
// items. Deleted entries are dropped; the name is the athlete's own rename
// (summaryOverride) when there is one. Primary first, then by name.
export function mapCalendarList(items) {
  return (Array.isArray(items) ? items : [])
    .filter((c) => c && typeof c.id === "string" && c.id && !c.deleted)
    .map((c) => ({
      id: c.id,
      name: String(c.summaryOverride || c.summary || c.id),
      primary: c.primary === true,
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
}
