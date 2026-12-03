const quireShowError = (error) => {
  const message = error && error.message ? error.message : String(error);
  const root = document.getElementById("root") || document.body;
  const box = document.createElement("pre");
  box.setAttribute("style", "white-space:pre-wrap;font:13px/1.5 ui-monospace,monospace;color:var(--quire-muted);border:1px solid var(--quire-border);border-radius:8px;padding:12px;margin:16px");
  box.textContent = message;
  root.replaceChildren(box);
  if (window.quire) window.quire.reportError(message);
};
