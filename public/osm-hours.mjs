// Thin ES-module re-export of the canonical OpenStreetMap `opening_hours` parser in hourscal.js.
// In the browser, `./hourscal.js` is already loaded via `<script defer>`; in Node ESM tests, falls back to dynamic import.
const HC = globalThis.HoursCal || (await import("./hourscal.js")).default;

export const parseOsmHours = HC.parseOsmOpeningHoursFull;
export const formatOsmAddress = HC.formatOsmAddress;
