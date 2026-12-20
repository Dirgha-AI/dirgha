/**
 * Default critical journey for the local Browser QA fixture app:
 * login -> add item -> checkout -> order confirmation.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { JourneyDefinition } from "./types.js";

export const DEFAULT_JOURNEY: JourneyDefinition = {
  id: "checkout-happy-path",
  title: "Login -> add item -> checkout",
  steps: [
    { id: "open-login", action: "navigate", path: "/login" },
    { id: "type-email", action: "type", selector: "#email", text: "qa@example.test" },
    { id: "type-password", action: "type", selector: "#password", text: "fixture-password" },
    { id: "submit-login", action: "click", selector: "#login-submit" },
    {
      id: "assert-inventory",
      action: "assertText",
      selector: "#inventory-heading",
      contains: "Inventory",
    },
    { id: "add-item", action: "click", selector: "#add-item" },
    { id: "assert-cart-count", action: "assertText", selector: "#cart-count", equals: "1" },
    { id: "open-checkout", action: "click", selector: "#checkout" },
    { id: "confirm-order", action: "click", selector: "#confirm-order" },
    {
      id: "assert-order-status",
      action: "assertText",
      selector: "#order-status",
      equals: "Order confirmed",
    },
    {
      id: "assert-order-total",
      action: "assertText",
      selector: "#order-total",
      equals: "$19.00",
    },
  ],
};
