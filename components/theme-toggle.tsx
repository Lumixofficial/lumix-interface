"use client";

import { Icon } from "./icon";

const THEME_STORAGE_KEY = "lumix-theme";

function applyNextTheme() {
  const root = document.documentElement;
  const nextTheme = root.dataset.theme === "light" ? "dark" : "light";
  root.dataset.theme = nextTheme;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
  } catch {
    // The selected theme still applies for this session when storage is unavailable.
  }
}

export function ThemeToggle() {
  function toggleTheme() {
    if (document.startViewTransition && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      document.startViewTransition(applyNextTheme);
    } else {
      applyNextTheme();
    }
  }

  return (
    <button className="trade-icon-button header-utility-button theme-toggle" type="button" onClick={toggleTheme}>
      <span className="theme-toggle-icon theme-toggle-icon--light" aria-hidden="true">
        <Icon name="sun" size={17} />
      </span>
      <span className="theme-toggle-icon theme-toggle-icon--dark" aria-hidden="true">
        <Icon name="moon" size={17} />
      </span>
      <span className="trade-sr-only theme-toggle-label theme-toggle-label--light">Switch to light mode</span>
      <span className="trade-sr-only theme-toggle-label theme-toggle-label--dark">Switch to dark mode</span>
    </button>
  );
}
