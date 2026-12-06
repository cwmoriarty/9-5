/*
 * Extension settings.
 *
 * backendUrl: leave empty to download an .ics file (current behavior).
 * Set it to the Firebase Hosting origin (for example "https://hours-calendar.web.app")
 * to subscribe instead: Apple gets a webcal:// link and Google gets
 * https://calendar.google.com/calendar/r?cid=webcal://...
 */
globalThis.HoursCalConfig = {
    backendUrl: "https://hours-calendar-516220.web.app",
};
