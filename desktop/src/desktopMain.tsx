import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { initI18n } from "./app/i18n";
import { App } from "./App";
import { createClientRuntime } from "./rpc/adapter";
import { configureNativeDialogs } from "./rpc/tauriRuntime";
import "./styles/fonts.css";
import "./styles/tokens.css";

initI18n();
configureNativeDialogs();

const root = document.getElementById("root");

if (!root) {
  throw new Error("Dirgha desktop root element was not found");
}

createRoot(root).render(
  <StrictMode>
    <App runtime={createClientRuntime("desktop")} />
  </StrictMode>,
);
