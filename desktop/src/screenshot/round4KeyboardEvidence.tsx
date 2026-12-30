/** SPDX-License-Identifier: Apache-2.0 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Round4KeyboardFixture } from "./Round4KeyboardFixture";
import { ConfirmHost } from "../components/ConfirmHost";
import { initI18n } from "../app/i18n";
import "../styles/fonts.css";
import "../styles/tokens.css";

initI18n();
// This dedicated evidence origin serves a fresh deterministic App scenario on
// every navigation. Reset persisted scene state before application code reads
// it (including the module-level Session store), rather than allowing a prior
// scenario's disclosure or onboarding state to change the next scene. This
// dedicated fixture origin is separate from the ordinary built application.
window.localStorage.clear();
window.sessionStorage.clear();
const root = document.getElementById("root");
if (!root) throw new Error("Round4 App evidence fixture root is missing");
createRoot(root).render(
  <StrictMode>
    <Round4KeyboardFixture />
    <ConfirmHost />
  </StrictMode>,
);
