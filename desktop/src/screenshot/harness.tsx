/** Screenshot harness entry: mounts the real desktop App against fixtures. */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "../App";
import { ConfirmHost } from "../components/ConfirmHost";
import { initI18n } from "../app/i18n";
import "../styles/fonts.css";
import "../styles/tokens.css";
import {
  createScreenshotRuntime,
  isScreenshotScene,
  type ScreenshotScene,
} from "./fixtures";

initI18n();

const params = new URLSearchParams(window.location.search);
const requested = params.get("screen");
const scene: ScreenshotScene = isScreenshotScene(requested)
  ? requested
  : "chat-thread";

const root = document.getElementById("root");
if (!root) throw new Error("Screenshot harness root is missing");

createRoot(root).render(
  <StrictMode>
    <App runtime={createScreenshotRuntime(scene)} />
    <ConfirmHost />
  </StrictMode>,
);
