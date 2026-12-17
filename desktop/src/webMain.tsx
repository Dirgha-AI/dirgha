import { createRoot } from "react-dom/client";
import { BrowserShell } from "./BrowserShell";
import "./styles/fonts.css";
import "./styles/tokens.css";

const root = document.getElementById("root");
if (!root) throw new Error("Dirgha root is missing");
createRoot(root).render(<BrowserShell />);
