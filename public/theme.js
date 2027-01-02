// Synchronous FOUC-prevention script (runs immediately after <meta name="color-scheme">).
(() => {
    try {
        const stored = localStorage.getItem("color-scheme");
        const value = stored === "dark" || stored === "light" ? stored : "light dark";
        const meta = document.querySelector('meta[name="color-scheme"]');
        if (meta) meta.content = value;
        const effectiveDark = value === "dark" || (value === "light dark" && matchMedia("(prefers-color-scheme: dark)").matches);
        const themeMeta = document.querySelector('meta[name="theme-color"]:not([media])')
            || document.querySelector('meta[name="theme-color"]');
        if (themeMeta && value !== "light dark") {
            for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
                m.content = effectiveDark ? "#151412" : "#f5f0e6";
            }
        }
    } catch { /* private mode or storage blocked */ }
})();
