(() => {
  /*__SHOW_ERROR_JS__*/
  const source = /*__MERMAID_SOURCE__*/;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const pen = canvas.getContext("2d", { willReadFrequently: true });
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const solid = (color, strength = 1) => {
    pen.globalAlpha = 1; pen.fillStyle = "#808080"; pen.fillStyle = css("--quire-bg") || "#ffffff"; pen.fillRect(0, 0, 1, 1);
    pen.globalAlpha = strength; pen.fillStyle = color; pen.fillRect(0, 0, 1, 1);
    const [r, g, b] = pen.getImageData(0, 0, 1, 1).data;
    return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  };
  const themeVariables = () => {
    const accent = css("--quire-accent"), fg = css("--quire-fg"), muted = css("--quire-muted"), warning = css("--quire-warning");
    const chart = Array.from({ length: 8 }, (_, i) => solid(css("--quire-chart-" + (i + 1))));
    const vars = {
      darkMode: document.documentElement.dataset.scheme === "dark", background: solid(css("--quire-bg")), fontFamily: css("--quire-font"), fontSize: "16px",
      primaryColor: solid(accent, .1), primaryBorderColor: solid(accent, .55), primaryTextColor: solid(fg), mainBkg: solid(accent, .1), nodeBorder: solid(accent, .55),
      secondaryColor: solid(chart[1], .14), secondaryBorderColor: solid(chart[1], .55), secondaryTextColor: solid(fg),
      tertiaryColor: solid(css("--quire-surface")), tertiaryBorderColor: solid(css("--quire-border")), tertiaryTextColor: solid(fg),
      lineColor: solid(muted), textColor: solid(fg), titleColor: solid(fg), edgeLabelBackground: solid(css("--quire-bg")),
      clusterBkg: solid(css("--quire-surface")), clusterBorder: solid(css("--quire-border")),
      noteBkgColor: solid(warning, .12), noteBorderColor: solid(warning, .5), noteTextColor: solid(fg),
      actorBkg: solid(accent, .1), actorBorder: solid(accent, .55), actorTextColor: solid(fg), signalColor: solid(muted), signalTextColor: solid(fg),
      labelBoxBkgColor: solid(css("--quire-surface")), labelBoxBorderColor: solid(css("--quire-border")),
      sectionBkgColor: solid(accent, .08), altSectionBkgColor: solid(css("--quire-bg")), taskBkgColor: solid(accent, .55), taskBorderColor: solid(accent), activeTaskBkgColor: solid(chart[1], .7), doneTaskBkgColor: solid(muted, .35), gridColor: solid(css("--quire-border")),
      pieStrokeColor: solid(css("--quire-bg")), pieOuterStrokeColor: solid(css("--quire-border")), pieTitleTextColor: solid(fg), pieSectionTextColor: "#ffffff", pieLegendTextColor: solid(fg),
    };
    chart.forEach((color, i) => { vars["pie" + (i + 1)] = color; vars["cScale" + i] = solid(color, .2); vars["cScaleLabel" + i] = solid(fg); vars["git" + i] = color; });
    return vars;
  };
  let drawn = 0, last = "";
  const draw = async () => {
    const root = document.getElementById("root");
    const variables = themeVariables();
    const key = JSON.stringify(variables);
    if (key === last) return;
    last = key;
    window.mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "base", themeVariables: variables, fontFamily: variables.fontFamily, flowchart: { curve: "basis", padding: 14, htmlLabels: true }, sequence: { mirrorActors: false } });
    try {
      const { svg } = await window.mermaid.render("quire-diagram-" + (drawn += 1), source);
      root.innerHTML = svg;
    } catch (error) { last = ""; quireShowError(error); }
  };
  addEventListener("message", (event) => {
    if (event.source !== parent || !event.data || event.data.quire !== 1 || event.data.type !== "theme") return;
    setTimeout(draw, 0);
  });
  draw();
})();
