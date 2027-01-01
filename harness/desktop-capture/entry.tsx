import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../../desktop/src/App";
import { ConfirmHost } from "../../desktop/src/components/ConfirmHost";
import { initI18n } from "../../desktop/src/app/i18n";
import "../../desktop/src/styles/fonts.css";
import "../../desktop/src/styles/tokens.css";
import { createCaptureRuntime } from "./runtime.mjs";

initI18n();
const params = new URLSearchParams(window.location.search);
const runtime = createCaptureRuntime({ scenario: params.get("scenario") ?? "chat", modelBase: params.get("modelBase") ?? undefined });
const root = document.getElementById("root");
if (!root) throw new Error("Desktop capture root element is missing");
createRoot(root).render(<StrictMode><App runtime={runtime as never} /><ConfirmHost /></StrictMode>);
