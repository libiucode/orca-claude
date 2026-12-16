// Apply saved theme before first paint to avoid a flash. Loaded as a classic (blocking)
// script so the strict CSP needs no 'unsafe-inline'.
try {
  var t = localStorage.getItem("cuh.theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (e) {}
