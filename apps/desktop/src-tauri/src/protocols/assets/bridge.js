(() => {
  const post = (message) => parent.postMessage({ quire: 1, ...message }, "*");
  let last = 0;
  const report = () => {
    const height = Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height, document.body ? document.body.scrollHeight : 0));
    if (height !== last) { last = height; post({ type: "size", height }); }
  };
  new ResizeObserver(report).observe(document.documentElement);
  addEventListener("load", report);
  addEventListener("message", (event) => {
    if (event.source !== parent || !event.data || event.data.quire !== 1 || event.data.type !== "theme") return;
    for (const [name, value] of Object.entries(event.data.vars || {})) if (/^--quire-[a-z-]+$/.test(name) && typeof value === "string") document.documentElement.style.setProperty(name, value);
    if (event.data.scheme === "dark" || event.data.scheme === "light") document.documentElement.dataset.scheme = event.data.scheme;
  });
  const material = (id, quote) => { if (/^[a-f0-9]{16}$/.test(String(id))) post({ type: "open-material", id: String(id), ...(quote ? { quote: String(quote) } : {}) }); };
  document.addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!link) return;
    const href = link.getAttribute("href") || "";
    if (href.startsWith("#")) return;
    event.preventDefault();
    const cited = /^quire:material\/([a-f0-9]{16})$/.exec(href);
    if (cited) material(cited[1], link.getAttribute("data-quote"));
    else if (/^(https?:|mailto:)/.test(link.href)) post({ type: "open-link", url: link.href });
  }, true);
  const reportError = (message) => post({ type: "error", message: String(message).slice(0, 4000) });
  addEventListener("error", (event) => reportError(event.message || "Script error"));
  addEventListener("unhandledrejection", (event) => reportError(event.reason && event.reason.message ? event.reason.message : String(event.reason)));
  window.quire = Object.freeze({ openMaterial: material, reportError });
  post({ type: "ready" });
})();
