const entry =
  // The Tauri shell injects its IPC globals before any script runs; a plain
  // browser has none, even when served by the dev server (MODE "development").
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
    ? import("./desktopMain")
    : import("./webMain");
void entry.catch((error) => {
  const root = document.getElementById("root");
  if (root) root.textContent = `DeepCode could not load: ${String(error)}`;
});
