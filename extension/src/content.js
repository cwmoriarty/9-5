/*
 * Google Maps content script: adds "Add hours to calendar" on place pages
 * and shows a dialog for Apple Calendar, Google Calendar, Outlook, and .ics download.
 */
(() => {
    "use strict";

    const HC = globalThis.HoursCal;
    const CONFIG = globalThis.HoursCalConfig || {};
    const MARK = "data-hourscal";
    const LABEL = "Add hours to calendar";
    const SVG_NS = "http://www.w3.org/2000/svg";
    const ICON_PATH = "M17 12h-5v5h5v-5zM16 1v2H8V1H6v2H5c-1.11 0-1.99.9-1.99 2L3 19c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2h-1V1h-2zm3 18H5V8h14v11z";
    const GOOGLE_IMPORT_URL = "https://calendar.google.com/calendar/r/settings/export";
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // ---------- Button injection ----------

    function isPlacePage() {
        if (location.pathname.startsWith("/maps/place/")) return true;
        return location.origin === "http://127.0.0.1:8791" && location.pathname.includes("/maps/place/");
    }

    function activeMain() {
        const mains = [...document.querySelectorAll('[role="main"]')];
        return mains.find((m) => m.querySelector("h1")) || mains[mains.length - 1] || document;
    }

    function findDirectNearby(root = activeMain()) {
        return root.querySelector(
            `button[data-value="Nearby"]:not([${MARK}="hidden"]), button[aria-label^="Nearby"]:not([${MARK}="hidden"])`,
        );
    }

    function findNearby(root = activeMain()) {
        const direct = findDirectNearby(root);
        if (direct) return direct;
        for (const b of root.querySelectorAll(`button:not([${MARK}="hidden"]):not([${MARK}="button"])`)) {
            if (b.textContent.trim() === "Nearby") return b;
        }
        return null;
    }

    function stripMapsHooks(root) {
        const attrs = ["jsaction", "jslog", "jscontroller", "jsmodel", "data-value", "data-tooltip", "id"];
        for (const el of [root, ...root.querySelectorAll("*")]) {
            for (const a of attrs) el.removeAttribute(a);
        }
    }

    function makeIcon(size) {
        const svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("width", size);
        svg.setAttribute("height", size);
        svg.setAttribute("fill", "currentColor");
        svg.setAttribute("aria-hidden", "true");
        svg.style.verticalAlign = "middle";
        const path = document.createElementNS(SVG_NS, "path");
        path.setAttribute("d", ICON_PATH);
        svg.append(path);
        return svg;
    }

    function replaceIcon(btn) {
        for (const el of btn.querySelectorAll("img, svg, span, div")) {
            const tag = el.tagName.toLowerCase();
            if (tag === "img" || tag === "svg") {
                el.replaceWith(makeIcon("20px"));
                return;
            }
            const text = el.textContent.trim();
            const isGlyph = el.children.length === 0 && /^[\uE000-\uF8FF]$/u.test(text);
            const isSymbolFont = el.children.length === 0 && /google-symbols|material/i.test(el.className);
            if (isGlyph || isSymbolFont) {
                el.textContent = "";
                el.append(makeIcon("1em"));
                return;
            }
        }
    }

    function replaceLabel(btn) {
        const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            if (node.nodeValue.trim() === "Nearby") {
                node.nodeValue = LABEL;
                return true;
            }
        }
        return false;
    }

    function ensureButton() {
        if (!isPlacePage()) {
            const dlg = shadow?.querySelector("dialog");
            if (dlg?.open) dlg.close();
            return;
        }
        const root = activeMain();
        const existing = root.querySelector(`[${MARK}="button"]`);
        const hiddenNearby = root.querySelector(`[${MARK}="hidden"]`);
        if (existing && hiddenNearby && existing.parentElement === hiddenNearby.parentElement && !findDirectNearby(root)) {
            return;
        }
        const nearby = findNearby(root);
        if (!nearby) return;
        const btn = nearby.cloneNode(true);
        stripMapsHooks(btn);
        btn.setAttribute(MARK, "button");
        btn.setAttribute("aria-label", LABEL);
        btn.setAttribute("title", LABEL);
        btn.type = "button";
        replaceLabel(btn);
        replaceIcon(btn);
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            openDialog();
        });
        nearby.parentElement?.querySelectorAll(`:scope > [${MARK}="button"]`).forEach((old) => old.remove());
        nearby.setAttribute(MARK, "hidden");
        nearby.before(btn);
    }

    function injectPageStyle() {
        const style = document.createElement("style");
        style.textContent = `[${MARK}="hidden"]{display:none !important}`;
        (document.head || document.documentElement).append(style);
    }

    // ---------- Scraping ----------

    function readHours(root) {
        for (const el of root.querySelectorAll("[aria-label]")) {
            const label = el.getAttribute("aria-label");
            if (!/(sunday|monday|tuesday)/i.test(label) || !label.includes(";")) continue;
            const week = HC.parseWeek(label);
            if (week.found >= 3) return week;
        }
        for (const table of root.querySelectorAll("table")) {
            const rows = [...table.rows]
                .map((r) => [...r.cells])
                .filter((cells) => cells.length >= 2)
                .map((cells) => [cells[0].textContent, cells[1].getAttribute("aria-label") || cells[1].textContent]);
            const week = HC.parseWeek(rows);
            if (week.found >= 3) return week;
        }
        return null;
    }

    async function expandHours(root) {
        const toggle = root.querySelector('[data-item-id="oh"][aria-expanded="false"], [aria-expanded="false"][aria-label*="hours" i], [data-item-id="oh"], [jsaction*="openhours"]');
        if (!toggle || toggle.getAttribute("aria-expanded") === "true") return;
        toggle.click();
        // Poll briefly until Google Maps expands the weekly hours table (faster & less brittle than fixed sleep).
        for (let i = 0; i < 15; i++) {
            await sleep(100);
            if (readHours(root)) return;
        }
    }

    async function scrapePlace() {
        const root = activeMain();
        const name = HC.clean(root.querySelector("h1")?.textContent) ||
            document.title.replace(/\s*-\s*Google Maps\s*$/, "");
        const addrEl = root.querySelector('[data-item-id="address"]');
        const rawAddr = addrEl?.getAttribute("aria-label") || addrEl?.textContent || "";
        // Strip localized label prefixes like "Address: ", "Adresse: ", "Dirección: ".
        const address = HC.clean(rawAddr.replace(/^[^:]{2,20}:\s*/, ""));
        let week = readHours(root);
        if (!week) {
            await expandHours(root);
            week = readHours(root);
        }
        const ftid = (location.href.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i) || [])[1] || "";
        // Always take the LAST !3d...!4d... pin segment (the active place, not earlier search/route pins).
        const pinMatches = [...location.href.matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g)];
        const lastPin = pinMatches.length ? pinMatches[pinMatches.length - 1] : null;
        const viewMatch = !lastPin ? location.href.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/) : null;
        const lat = lastPin ? Number(lastPin[1]) : NaN;
        const lng = lastPin ? Number(lastPin[2]) : NaN;
        const nearLat = viewMatch ? Number(viewMatch[1]) : NaN;
        const nearLng = viewMatch ? Number(viewMatch[2]) : NaN;
        return { name, address, week, ftid, lat, lng, nearLat, nearLng, url: location.href.split("?")[0] };
    }

    // ---------- Calendar actions ----------

    function downloadIcs(text, filename) {
        const blob = new Blob([text], { type: "text/calendar;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.style.display = "none";
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    function buildFile(place, timeZone, holidays) {
        return HC.buildIcs({
            name: place.name,
            address: place.address,
            url: place.url,
            siteUrl: HC.sitePlaceUrl(place.name, ""),
            lat: place.lat,
            lng: place.lng,
            days: place.week.days,
            timeZone,
            key: place.ftid || `${place.name}|${place.address}`,
            holidays,
        });
    }

    async function resolveFeed(place, holidays) {
        const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
        if (!base) throw new Error("Invalid backend URL");
        const q = new URLSearchParams({ q: [place.name, place.address].filter(Boolean).join(", ").slice(0, 200) });
        if (place.name) q.set("name", place.name.slice(0, 140));
        if (Number.isFinite(place.lat) && Number.isFinite(place.lng)) {
            q.set("lat", place.lat.toFixed(6));
            q.set("lng", place.lng.toFixed(6));
        }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        let res;
        try {
            res = await fetch(`${base}/hours/resolve?${q}`, { signal: ctrl.signal });
        } finally {
            clearTimeout(timer);
        }
        if (!res.ok) throw new Error(`Lookup failed (HTTP ${res.status})`);
        const { placeId } = await res.json();
        if (!placeId || !HC.isValidFeedId(placeId)) throw new Error("Place not found");
        if (HC.sourceForPlaceId(placeId) === "google") {
            throw new Error("Live subscription unavailable for this listing");
        }
        const qs = HC.isHolidayMode(holidays) ? `?holidays=${holidays}` : "";
        const https = `${base}/hours/${encodeURIComponent(placeId)}.ics${qs}`;
        return {
            placeId,
            https,
            webcal: https.replace(/^https:/, "webcal:"),
            outlook: `https://outlook.live.com/calendar/0/addfromweb?url=${encodeURIComponent(https)}&name=${encodeURIComponent(`${place.name} — Hours`)}`,
            siteUrl: HC.sitePlaceUrl(place.name, placeId),
        };
    }

    // ---------- Dialog ----------

    let host;
    let shadow;

    const DIALOG_CSS = `
        :host { all: initial; }
        dialog {
            --accent: #2d6a4f; --accent-hover: #23533d; --accent-soft: rgba(45,106,79,.11); --on-accent: #fff;
            --bg: #fff; --fg: #1f1f1f; --muted: #5f6368; --line: #e0e0e0;
            font: 14px/1.45 "Google Sans", Roboto, system-ui, sans-serif;
            color: var(--fg); background: var(--bg);
            border: 1px solid var(--line); border-radius: 16px; padding: 0;
            width: min(400px, calc(100vw - 32px));
            box-shadow: 0 12px 40px rgba(0,0,0,.25);
        }
        @media (prefers-color-scheme: dark) {
            dialog {
                --accent: #74c69d; --accent-hover: #8fd4b2; --accent-soft: rgba(116,198,157,.14); --on-accent: #0c1f17;
                --bg: #202124; --fg: #e8eaed; --muted: #9aa0a6; --line: #3c4043;
            }
        }
        dialog::backdrop { background: rgba(0,0,0,.35); }
        .wrap { padding: 20px; }
        header { display: flex; align-items: start; justify-content: space-between; gap: 12px; }
        h2 { margin: 0; font-size: 18px; font-weight: 500; }
        .sub { color: var(--muted); margin: 2px 0 0; }
        .x { border: 0; background: none; color: var(--muted); font-size: 22px; line-height: 1; cursor: pointer; padding: 0 4px; }
        table { width: 100%; border-collapse: collapse; margin: 14px 0; }
        td { padding: 3px 0; vertical-align: top; }
        td:first-child { width: 7.5em; color: var(--muted); }
        label { display: block; color: var(--muted); font-size: 12px; margin: 10px 0 4px; }
        input, select { box-sizing: border-box; width: 100%; font: inherit; color: var(--fg); background: var(--bg);
            border: 1px solid var(--line); border-radius: 8px; padding: 6px 8px; }
        .actions { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 14px; }
        .actions button { font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; border-radius: 999px; padding: 9px 8px;
            border: 1px solid var(--accent); background: var(--accent-soft); color: var(--accent); }
        .actions button.primary { background: var(--accent); color: var(--on-accent); }
        .actions button:hover { border-color: var(--accent-hover); }
        .actions button.primary:hover { background: var(--accent-hover); }
        .actions button:disabled { opacity: .55; cursor: wait; }
        .sub-actions { margin-top: 10px; display: flex; justify-content: center; flex-wrap: wrap; gap: 8px 14px; }
        .sub-actions button, .sub-actions a, .note a { background: none; border: 0; padding: 0; font: inherit; font-size: 12px;
            color: var(--accent); text-decoration: underline; cursor: pointer; }
        .note { color: var(--muted); font-size: 12px; margin: 12px 0 0; }
        .error { color: #d93025; }
    `;

    function el(tag, props = {}, ...children) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (k === "class") node.className = v;
            else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
            else node.setAttribute(k, v);
        }
        node.append(...children.filter((c) => c != null));
        return node;
    }

    function getDialog() {
        if (!host || !host.isConnected) {
            host = el("div", { id: "hourscal-host" });
            shadow = host.attachShadow({ mode: "open" });
            shadow.append(el("style", {}, DIALOG_CSS), el("dialog"));
            document.body.append(host);
            shadow.querySelector("dialog").addEventListener("click", (e) => {
                if (e.target.tagName === "DIALOG") e.target.close();
            });
        }
        return shadow.querySelector("dialog");
    }

    function render(dialog, title, subtitle, ...body) {
        dialog.replaceChildren(el("div", { class: "wrap" },
            el("header", {},
                el("div", {}, el("h2", {}, title), subtitle ? el("p", { class: "sub" }, subtitle) : null),
                el("button", { class: "x", "aria-label": "Close", onclick: () => dialog.close() }, "×")),
            ...body));
    }

    let openSeq = 0;

    async function openDialog() {
        const seq = ++openSeq;
        const dialog = getDialog();
        render(dialog, LABEL, "Reading hours…");
        if (!dialog.open) dialog.showModal();

        const place = await scrapePlace();
        if (seq !== openSeq || !dialog.open) return;
        if (!place.week) {
            render(dialog, place.name || LABEL, place.address,
                el("p", { class: "note error" },
                    "Couldn't find opening hours on this page. Open the hours list under the address and try again."));
            return;
        }

        const rows = [1, 2, 3, 4, 5, 6, 0].map((d) =>
            el("tr", {}, el("td", {}, HC.DAY_NAMES[d]), el("td", {}, HC.formatDay(place.week.days[d]))));
        if (!HC.hasOpenHours(place.week.days)) {
            render(dialog, place.name || LABEL, place.address,
                el("table", {}, ...rows),
                el("p", { class: "note" }, "This place has no open hours listed to add to your calendar."));
            return;
        }
        const subscribe = Boolean(HC.sanitizeHttpsUrl(CONFIG.backendUrl));
        const tzInput = el("input", {
            id: "hourscal-tz", list: "hourscal-tz-list", spellcheck: "false",
            value: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
        const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
        const tzField = el("div", {},
            el("label", { for: "hourscal-tz" }, "Time zone (for .ics download)"),
            tzInput,
            el("datalist", { id: "hourscal-tz-list" }, ...zones.map((z) => el("option", { value: z }))));
        const holidaySelect = el("select", { id: "hourscal-holidays" },
            el("option", { value: "" }, "Regular weekly hours"),
            el("option", { value: "major" }, "US major (6)"),
            el("option", { value: "us" }, "US federal (11)"),
            el("option", { value: "ca" }, "Canada"),
            el("option", { value: "uk" }, "UK bank holidays"),
            el("option", { value: "eu" }, "EU public holidays"));
        const holidayField = el("div", {},
            el("label", { for: "hourscal-holidays" }, "Holidays"),
            holidaySelect);
        const note = el("p", { class: "note" }, subscribe
            ? "Adds weekly events marked as Free (won't block your schedule)."
            : "Downloads an .ics file with weekly Free events.");
        let busy = false;
        const appleBtn = el("button", { onclick: () => run("apple") }, "Apple");
        const googleBtn = el("button", { class: "primary", onclick: () => run("google") }, "Google");
        const outlookBtn = el("button", { onclick: () => run("outlook") }, "Outlook");
        const downloadLocal = () => {
            const tz = tzInput.value.trim();
            if (!HC.isValidTimeZone(tz)) throw new Error(`Unknown time zone "${tz}"`);
            downloadIcs(buildFile(place, tz, holidaySelect.value), `${HC.slugify(place.name)}-hours.ics`);
            note.className = "note";
            note.textContent = "Downloaded .ics file.";
        };
        const setBusy = (next) => {
            busy = next;
            appleBtn.disabled = next;
            googleBtn.disabled = next;
            outlookBtn.disabled = next;
        };

        const run = async (target) => {
            if (busy) return;
            note.className = "note";
            const holidays = holidaySelect.value;
            try {
                if (subscribe) {
                    setBusy(true);
                    note.textContent = "Looking up place…";
                    const feed = await resolveFeed(place, holidays);
                    if (seq !== openSeq || !dialog.open) return;
                    if (target === "apple") {
                        location.href = feed.webcal;
                        note.textContent = "Opened Apple Calendar.";
                    } else if (target === "copy") {
                        await navigator.clipboard.writeText(feed.https);
                        note.textContent = "Feed URL copied.";
                    } else {
                        const url = target === "outlook"
                            ? feed.outlook
                            : `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(feed.webcal)}`;
                        const win = window.open(url, "_blank", "noopener,noreferrer");
                        const label = target === "outlook" ? "Outlook" : "Google Calendar";
                        if (win) {
                            note.textContent = `Opened ${label}.`;
                        } else {
                            note.replaceChildren(
                                "Pop-up blocked — ",
                                el("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, `open ${label} ↗`),
                                ".",
                            );
                        }
                    }
                    return;
                }
                downloadLocal();
                if (target === "google") window.open(GOOGLE_IMPORT_URL, "_blank", "noopener,noreferrer");
                note.textContent = target === "google"
                    ? "Downloaded. In the Google Calendar tab, choose the file under Import."
                    : "Downloaded. Open the file to add it to your calendar.";
            } catch (err) {
                if (seq !== openSeq || !dialog.open) return;
                note.className = "note error";
                note.textContent = `${err.message}. You can still download the .ics file below.`;
            } finally {
                if (seq === openSeq) setBusy(false);
            }
        };

        const openSiteUrl = HC.sitePlaceUrl(place.name, "");
        render(dialog, place.name, place.address,
            el("table", {}, ...rows),
            holidayField,
            tzField,
            el("div", { class: "actions" }, appleBtn, googleBtn, outlookBtn),
            el("div", { class: "sub-actions" },
                subscribe ? el("button", { type: "button", onclick: () => run("copy") }, "Copy feed URL") : null,
                el("button", { type: "button", onclick: () => { try { downloadLocal(); } catch (err) { note.className = "note error"; note.textContent = err.message; } } }, "Download .ics"),
                el("a", { href: openSiteUrl, target: "_blank", rel: "noopener noreferrer" }, "Open in 9–5 ↗")),
            note);
    }

    // ---------- Boot ----------

    injectPageStyle();
    let timer = null;
    const observer = new MutationObserver(() => {
        if (timer) return;
        timer = setTimeout(() => {
            timer = null;
            ensureButton();
        }, 250);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    ensureButton();
})();
