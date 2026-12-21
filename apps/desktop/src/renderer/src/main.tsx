import { installReadableStreamAsyncIterator } from "../../shared/readableStreamPolyfill";
import "./tauriBridge";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App";
import { isPreview } from "./api";
import { installRendererDiagnostics } from "./logger";
import { NewerSchemaRecovery, parseNewerSchemaQuery } from "./NewerSchemaRecovery";
import { RenderHarness, RenderQueryError } from "./RenderHarness";
import { parseRenderQuery } from "./renderReadiness";

installReadableStreamAsyncIterator();
installRendererDiagnostics();
if (isPreview) document.documentElement.dataset.preview = "";

// `?newerSchema=<found>&supported=<supported>`: update-only recovery window when local DB is newer than this build.
// `?render=<id>`: the article column alone, for the eval capture (eval/render); everything else is the app.
const newerSchema = parseNewerSchemaQuery(location.search);
const render = newerSchema === undefined ? parseRenderQuery(location.search) : undefined;
const page = newerSchema !== undefined
  ? <NewerSchemaRecovery {...newerSchema} />
  : render === undefined
    ? <App />
    : "error" in render
      ? <RenderQueryError message={render.error} />
      : <RenderHarness {...render} />;

createRoot(document.getElementById("root")!).render(<StrictMode>{page}</StrictMode>);
