import { transform } from "sucrase";

// The worker compiles JSX and TypeScript. Tauri serves the required libraries from
// out/artifact-runtime and builds the sandbox document in protocols/render.rs.
const RUNTIME_FILES = ["react", "quire", "recharts", "d3", "lucide", "lodash"] as const;
type RuntimeFile = (typeof RUNTIME_FILES)[number];

/** The runtime file that registers a module, with the files it needs first; undefined for a module Quire does not ship. */
export function runtimeFilesOf(module: string): RuntimeFile[] | undefined {
  if (module === "react" || module === "react-dom" || module === "react-dom/client" || module === "react/jsx-runtime") return ["react"];
  if (module === "quire") return ["react", "quire"];
  if (module === "recharts") return ["react", "recharts"];
  if (module === "lucide-react") return ["react", "lucide"];
  if (module === "d3" || /^d3-[a-z-]+$/.test(module)) return ["d3"];
  if (module === "lodash" || /^lodash\/[a-zA-Z]+$/.test(module)) return ["lodash"];
  return undefined;
}

const RUNTIME_MODULES = "quire (Quire's components), react, react-dom, recharts, d3 (and d3-*), lucide-react, lodash (and lodash/*)";

export interface CompiledReact { code: string; files: RuntimeFile[] }

/** A React artifact compiled to a CommonJS module body, and the runtime files its imports need; throws with a message the agent can act on. */
export function compileReact(source: string): CompiledReact {
  let code: string;
  try {
    code = transform(source, { transforms: ["jsx", "typescript", "imports"], production: true, jsxPragma: "React.createElement", jsxFragmentPragma: "React.Fragment", filePath: "artifact.tsx" }).code;
  } catch (error) {
    throw new Error(`The component does not compile: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const files = new Set<RuntimeFile>(["react"]);
  for (const match of code.matchAll(/\brequire\((['"])([^'"]+)\1\)/g)) {
    const needed = runtimeFilesOf(match[2]!);
    if (!needed) throw new Error(`"${match[2]}" is not available in the artifact sandbox. Available modules: ${RUNTIME_MODULES}. Nothing can be loaded from the network.`);
    for (const file of needed) files.add(file);
  }
  if (!/\bexports\.\s*default\s*=/.test(code)) throw new Error("A React artifact must `export default` its component.");
  return { code, files: RUNTIME_FILES.filter((file) => files.has(file)) };
}
