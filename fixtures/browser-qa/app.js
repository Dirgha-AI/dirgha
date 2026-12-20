import { checkoutTotal } from "/cart.js";

const state = { email: "", items: [] };
const app = document.getElementById("app");

function money(cents) {
  return "$" + (cents / 100).toFixed(2);
}

function renderLogin() {
  app.innerHTML = `
    <h1>Sign in</h1>
    <form id="login-form">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="username" />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" />
      <button id="login-submit" type="submit">Sign in</button>
    </form>
    <p class="muted" id="login-error"></p>
  `;
  document.getElementById("login-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;
    if (!email || !password) {
      document.getElementById("login-error").textContent = "Email and password are required";
      return;
    }
    state.email = email;
    history.pushState({}, "", "/inventory");
    render();
  });
}

function renderInventory() {
  app.innerHTML = `
    <h1 id="inventory-heading">Inventory</h1>
    <p class="muted">Signed in as <span id="account-email">${state.email || "guest"}</span></p>
    <div class="row">
      <span>Widget — $19.00</span>
      <button id="add-item" type="button">Add item</button>
    </div>
    <p class="muted">Cart items: <span id="cart-count">${state.items.length}</span></p>
    <button id="checkout" type="button">Checkout</button>
  `;
  document.getElementById("add-item").addEventListener("click", () => {
    state.items.push({ name: "Widget", priceCents: 1900 });
    document.getElementById("cart-count").textContent = String(state.items.length);
  });
  document.getElementById("checkout").addEventListener("click", () => {
    history.pushState({}, "", "/checkout");
    render();
  });
}

function renderCheckout() {
  app.innerHTML = `
    <h1>Checkout</h1>
    <p class="muted">Items in cart: <span id="checkout-count">${state.items.length}</span></p>
    <p>Order total: <span id="order-total">pending</span></p>
    <p id="order-status">Awaiting confirmation</p>
    <button id="confirm-order" type="button">Confirm order</button>
  `;
  document.getElementById("confirm-order").addEventListener("click", () => {
    const totalCents = checkoutTotal(state.items);
    document.getElementById("order-total").textContent = money(totalCents);
    document.getElementById("order-status").textContent = "Order confirmed";
  });
}

function render() {
  const path = location.pathname;
  if (path === "/inventory") return renderInventory();
  if (path === "/checkout") return renderCheckout();
  return renderLogin();
}

window.addEventListener("popstate", render);
render();
