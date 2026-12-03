(() => {
  /*__SHOW_ERROR_JS__*/
  const modules = window.QuireModules || {};
  const require = (name) => {
    let found = modules[name];
    if (!found && /^d3-/.test(name)) found = modules.d3;
    if (!found && /^lodash\//.test(name)) { const lodash = modules.lodash && modules.lodash.default; const fn = lodash && lodash[name.slice(7)]; if (fn) return fn; }
    if (!found) throw new Error("Module not available in the artifact sandbox: " + name);
    return { __esModule: true, default: "default" in found ? found.default : found, ...found };
  };
  try {
    const React = require("react");
    const { createRoot } = require("react-dom/client");
    const module = { exports: {} };
    (function (require, module, exports, React) {
/*__COMPILED_CODE__*/
    })(require, module, module.exports, React);
    const App = module.exports.default;
    if (typeof App !== "function" && !(App && typeof App === "object")) throw new Error("A React artifact must export default its component.");
    class Boundary extends React.Component {
      constructor(props) { super(props); this.state = { error: null }; }
      static getDerivedStateFromError(error) { return { error }; }
      componentDidCatch(error) { quireShowError(error); }
      render() { return this.state.error ? null : this.props.children; }
    }
    createRoot(document.getElementById("root")).render(React.createElement(Boundary, null, React.createElement(App)));
  } catch (error) { quireShowError(error); }
})();
