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
    const SHORT_LABEL = "Hours";
    const PREFS_KEY = "hourscal_ext_prefs_v1";
    const SVG_NS = "http://www.w3.org/2000/svg";
    const ICON_PATH = "M17 12h-5v5h5v-5zM16 1v2H8V1H6v2H5c-1.11 0-1.99.9-1.99 2L3 19c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2h-1V1h-2zm3 18H5V8h14v11z";
    const GOOGLE_IMPORT_URL = "https://calendar.google.com/calendar/r/settings/export";
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function loadExtPrefs() {
        try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; }
    }

    function saveExtPrefs(patch) {
        try { localStorage.setItem(PREFS_KEY, JSON.stringify({ ...loadExtPrefs(), ...patch })); } catch { /* ignore */ }
    }

    // ---------- Button injection ----------

    function isPlacePage() {
        return location.pathname.startsWith("/maps/place/");
    }

    function isVisibleEl(node) {
        if (!node || typeof node.getBoundingClientRect !== "function") return false;
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
    }

    function activeMain() {
        const mains = [...document.querySelectorAll('[role="main"]')];
        const visibleWithH1 = mains.filter((m) => isVisibleEl(m) && m.querySelector("h1"));
        if (visibleWithH1.length) return visibleWithH1[visibleWithH1.length - 1];
        return mains.find((m) => m.querySelector("h1")) || mains[mains.length - 1] || document;
    }

    function findAnchorAction(root = activeMain()) {
        // Clone a native Maps action button (Share, Save, or Nearby) without hiding Google's own buttons.
        const selectors = [
            `button[data-value="Share"]:not([${MARK}])`,
            `button[data-value="Save"]:not([${MARK}])`,
            `button[data-value="Nearby"]:not([${MARK}])`,
            `button[aria-label^="Share"]:not([${MARK}])`,
            `button[aria-label^="Save"]:not([${MARK}])`,
            `button[aria-label^="Nearby"]:not([${MARK}])`,
        ];
        for (const sel of selectors) {
            const btn = root.querySelector(sel);
            if (btn && isVisibleEl(btn)) return btn;
        }
        for (const b of root.querySelectorAll(`button:not([${MARK}])`)) {
            const txt = b.textContent.trim();
            if ((txt === "Share" || txt === "Save" || txt === "Nearby") && isVisibleEl(b)) return b;
        }
        return null;
    }

    function stripMapsHooks(root) {
        const attrs = ["jsaction", "jslog", "jscontroller", "jsmodel", "data-value", "data-tooltip", "id"];
        for (const el of [root, ...root.querySelectorAll("*")]) {
            for (const a of attrs) el.removeAttribute(a);
            for (const attr of [...el.attributes]) {
                if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
            }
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

    function replaceLabel(btn, originalText) {
        const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            const t = node.nodeValue.trim();
            if (t && (t === originalText || /^(Share|Save|Nearby)$/i.test(t))) {
                node.nodeValue = SHORT_LABEL;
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
        if (existing && existing.isConnected) return;

        const anchor = findAnchorAction(root);
        if (!anchor) return;
        // Maps wraps each action button in a container <div> inside the horizontal action bar.
        const anchorWrapper = anchor.parentElement?.children.length === 1 && anchor.parentElement.parentElement
            ? anchor.parentElement
            : null;
        const container = anchorWrapper ? anchorWrapper.cloneNode(true) : anchor.cloneNode(true);
        const btn = anchorWrapper ? container.querySelector("button") : container;
        if (!btn) return;

        const origText = anchor.textContent.trim();
        stripMapsHooks(container);
        btn.setAttribute(MARK, "button");
        btn.setAttribute("aria-label", LABEL);
        btn.setAttribute("title", LABEL);
        btn.type = "button";
        replaceLabel(btn, origText);
        replaceIcon(btn);
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            openDialog();
        });
        if (anchorWrapper) anchorWrapper.after(container);
        else anchor.after(btn);
    }

    // ---------- Scraping ----------

    function readCellHoursText(cell) {
        const listItems = [...cell.querySelectorAll("li")].map((li) => HC.clean(li.textContent)).filter(Boolean);
        if (listItems.length) return listItems.join(", ");
        const aria = cell.getAttribute("aria-label");
        if (aria && aria.trim()) return aria;
        return cell.textContent || "";
    }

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
                .map((cells) => [cells[0].textContent, readCellHoursText(cells[1])]);
            const week = HC.parseWeek(rows);
            if (week.found >= 3) return week;
        }
        return null;
    }

    async function expandHours(root) {
        const selectors = [
            '[data-item-id="oh"][aria-expanded="false"]',
            '[aria-expanded="false"][aria-label*="hours" i]',
            '[aria-expanded="false"][aria-label*="open" i]',
            'button[jsaction*="openhours"]',
            'div[jsaction*="openhours"][role="button"]',
            '[data-item-id="oh"]',
        ];
        let toggle = null;
        for (const sel of selectors) {
            const el = root.querySelector(sel);
            if (el && isVisibleEl(el)) { toggle = el; break; }
        }
        if (!toggle || toggle.getAttribute("aria-expanded") === "true") return;
        toggle.click();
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
        const address = HC.clean(rawAddr.replace(/^[^:]{2,20}:\s*/, ""));
        const phoneEl = root.querySelector('[data-item-id^="phone:tel:"]');
        const rawPhone = phoneEl?.getAttribute("data-item-id")?.replace(/^phone:/i, "")
            || phoneEl?.getAttribute("aria-label")?.replace(/^[^:]{2,20}:\s*/, "")
            || phoneEl?.textContent || "";
        const phone = HC.formatPhoneDisplay(rawPhone);
        const webEl = root.querySelector('a[data-item-id="authority"]');
        const contacts = HC.classifyContactUrls(webEl?.getAttribute("href") || "");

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
        return {
            name,
            address,
            phone,
            ...contacts,
            week,
            ftid,
            lat,
            lng,
            nearLat,
            nearLng,
            url: location.href.split("?")[0],
        };
    }

    // ---------- Calendar actions ----------

    async function copyToClipboard(text) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.setAttribute("readonly", "");
            ta.style.cssText = "position:fixed;top:0;opacity:0";
            document.body.append(ta);
            ta.select();
            try { return document.execCommand("copy"); } catch { return false; } finally { ta.remove(); }
        }
    }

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

    function buildFile(place, timeZone, holidays, style) {
        return HC.buildIcs({
            name: place.name,
            address: place.address,
            url: place.url,
            phone: place.phone,
            website: place.website,
            instagram: place.instagram,
            facebook: place.facebook,
            siteUrl: HC.sitePlaceUrl(place.name, ""),
            lat: place.lat,
            lng: place.lng,
            days: place.week.days,
            timeZone,
            key: place.ftid || `${place.name}|${place.address}`,
            holidays,
            style,
        });
    }

    function buildCustomFeed(base, place, timeZone, holidays, style) {
        const compactSpec = [1, 2, 3, 4, 5, 6, 0]
            .map((d) => `${HC.DAY_NAMES[d]}, ${HC.formatDay(place.week.days[d])}`)
            .join("; ")
            .slice(0, 380);
        const qs = new URLSearchParams({ name: place.name, h: compactSpec, tz: timeZone });
        if (place.address) qs.set("addr", place.address);
        if (HC.isHolidayMode(holidays)) qs.set("holidays", holidays);
        if (style === "allday") qs.set("style", "allday");
        const https = `${base}/hours/custom.ics?${qs.toString()}`;
        return {
            placeId: "",
            https,
            webcal: https.replace(/^https:/, "webcal:"),
            outlook: `https://outlook.live.com/calendar/0/addfromweb?url=${encodeURIComponent(https)}&name=${encodeURIComponent(`${place.name} — Hours`)}`,
            siteUrl: `${base}/?${qs.toString()}`,
        };
    }

    async function resolveFeed(place, timeZone, holidays, style, resolveCache) {
        const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
        if (!base) throw new Error("Invalid backend URL");

        let placeId = resolveCache.placeId;
        if (placeId === undefined) {
            const q = new URLSearchParams({ q: [place.name, place.address].filter(Boolean).join(", ").slice(0, 200) });
            if (place.name) q.set("name", place.name.slice(0, 140));
            const qLat = Number.isFinite(place.lat) ? place.lat : place.nearLat;
            const qLng = Number.isFinite(place.lng) ? place.lng : place.nearLng;
            if (Number.isFinite(qLat) && Number.isFinite(qLng)) {
                q.set("lat", qLat.toFixed(6));
                q.set("lng", qLng.toFixed(6));
            }
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 8000);
            try {
                const res = await fetch(`${base}/hours/resolve?${q}`, { signal: ctrl.signal });
                if (res.ok) {
                    const data = await res.json();
                    const id = data?.placeId;
                    placeId = (id && HC.isValidFeedId(id) && HC.sourceForPlaceId(id) !== "google") ? id : "";
                } else {
                    placeId = "";
                }
            } catch {
                placeId = "";
            } finally {
                clearTimeout(timer);
            }
            resolveCache.placeId = placeId;
        }

        // Fall back seamlessly to stateless /hours/custom.ics using the scraped hours when a listing is Google-only.
        if (!placeId) {
            return buildCustomFeed(base, place, timeZone, holidays, style);
        }

        const qs = new URLSearchParams();
        if (HC.isHolidayMode(holidays)) qs.set("holidays", holidays);
        if (style === "allday") qs.set("style", "allday");
        const qStr = qs.toString();
        const https = `${base}/hours/${encodeURIComponent(placeId)}.ics${qStr ? `?${qStr}` : ""}`;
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
            --bg: #fff; --fg: #1f1f1f; --muted: #5f6368; --line: #dadce0; --err: #b42318;
            font: 14px/1.45 "Google Sans", Roboto, system-ui, sans-serif;
            color: var(--fg); background: var(--bg);
            border: 1px solid var(--line); border-radius: 16px; padding: 0;
            width: min(400px, calc(100vw - 32px));
            box-shadow: 0 12px 40px rgba(0,0,0,.25);
        }
        @media (prefers-color-scheme: dark) {
            dialog {
                --accent: #74c69d; --accent-hover: #8fd4b2; --accent-soft: rgba(116,198,157,.14); --on-accent: #0c1f17;
                --bg: #202124; --fg: #e8eaed; --muted: #9aa0a6; --line: #3c4043; --err: #f28b82;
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
        .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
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
        .note { color: var(--muted); font-size: 12px; margin: 10px 0 0; min-height: 1.2em; }
        .note:empty { display: none; }
        .error { color: var(--err); }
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
            const dlg = shadow.querySelector("dialog");
            let downOutside = false;
            const outside = (e) => {
                if (e.target !== dlg) return false;
                const r = dlg.getBoundingClientRect();
                return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
            };
            dlg.addEventListener("pointerdown", (e) => { downOutside = outside(e); });
            dlg.addEventListener("click", (e) => {
                if (downOutside && outside(e)) dlg.close();
                downOutside = false;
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
                el("p", { class: "note" }, "No open hours listed."));
            return;
        }
        const prefs = loadExtPrefs();
        const subscribe = Boolean(HC.sanitizeHttpsUrl(CONFIG.backendUrl));
        const tzInput = el("input", {
            id: "hourscal-tz", list: "hourscal-tz-list", spellcheck: "false",
            value: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
        const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
        const tzField = el("div", {},
            el("label", { for: "hourscal-tz" }, "Time zone"),
            tzInput,
            el("datalist", { id: "hourscal-tz-list" }, ...zones.map((z) => el("option", { value: z }))));
        const holidaySelect = el("select", { id: "hourscal-holidays" },
            el("option", { value: "" }, "Regular hours"),
            el("option", { value: "major" }, "US major (6)"),
            el("option", { value: "us" }, "US federal (11)"),
            el("option", { value: "ca" }, "Canada"),
            el("option", { value: "uk" }, "UK bank holidays"),
            el("option", { value: "eu" }, "EU public holidays"));
        if (HC.isHolidayMode(prefs.holidays)) holidaySelect.value = prefs.holidays;
        holidaySelect.addEventListener("change", () => saveExtPrefs({ holidays: holidaySelect.value }));

        const styleSelect = el("select", { id: "hourscal-style" },
            el("option", { value: "blocks" }, "Timed"),
            el("option", { value: "allday" }, "All-day"));
        if (prefs.style === "allday") styleSelect.value = "allday";
        styleSelect.addEventListener("change", () => saveExtPrefs({ style: styleSelect.value }));

        const controlsRow = el("div", { class: "row2" },
            el("div", {}, el("label", { for: "hourscal-style" }, "Style"), styleSelect),
            el("div", {}, el("label", { for: "hourscal-holidays" }, "Holidays"), holidaySelect));

        const note = el("p", { class: "note", role: "status" });
        const resolveCache = {};
        let busy = false;
        const appleBtn = el("button", { onclick: () => run("apple") }, "Apple");
        const googleBtn = el("button", { class: "primary", onclick: () => run("google") }, "Google");
        const outlookBtn = el("button", { onclick: () => run("outlook") }, "Outlook");
        const downloadLocal = () => {
            const tz = tzInput.value.trim();
            if (!HC.isValidTimeZone(tz)) throw new Error(`Unknown time zone "${tz}"`);
            downloadIcs(buildFile(place, tz, holidaySelect.value, styleSelect.value), `${HC.slugify(place.name)}-hours.ics`);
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
            const tz = tzInput.value.trim();
            const holidays = holidaySelect.value;
            const style = styleSelect.value;
            try {
                if (!HC.isValidTimeZone(tz)) throw new Error(`Unknown time zone "${tz}"`);
                if (subscribe) {
                    setBusy(true);
                    note.textContent = "Preparing calendar…";
                    const feed = await resolveFeed(place, tz, holidays, style, resolveCache);
                    if (seq !== openSeq || !dialog.open) return;
                    if (target === "apple") {
                        location.href = feed.webcal;
                        note.textContent = "Opened Apple Calendar.";
                    } else if (target === "copy") {
                        const ok = await copyToClipboard(feed.https);
                        note.textContent = ok ? "Feed URL copied." : feed.https;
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
            } catch (err) {
                if (seq !== openSeq || !dialog.open) return;
                note.className = "note error";
                note.textContent = err.message;
            } finally {
                if (seq === openSeq) setBusy(false);
            }
        };

        const openSiteUrl = HC.sitePlaceUrl(place.name, "");
        render(dialog, place.name, place.address,
            el("table", {}, ...rows),
            controlsRow,
            tzField,
            el("div", { class: "actions" }, appleBtn, googleBtn, outlookBtn),
            el("div", { class: "sub-actions" },
                subscribe ? el("button", { type: "button", onclick: () => run("copy") }, "Copy feed URL") : null,
                el("button", { type: "button", onclick: () => { try { downloadLocal(); } catch (err) { note.className = "note error"; note.textContent = err.message; } } }, "Download .ics"),
                el("a", { href: openSiteUrl, target: "_blank", rel: "noopener noreferrer" }, "Open in 9–5 ↗")),
            note);
    }

    // ---------- Boot ----------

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
