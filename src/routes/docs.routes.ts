import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express, { Router } from "express";
import swaggerUiDist from "swagger-ui-dist";

const OPENAPI_YAML_PATH = resolve(import.meta.dir, "../../docs/openapi.yaml");

const SWAGGER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>wondr Care API — Swagger UI</title>
  <link rel="stylesheet" href="/docs/assets/swagger-ui.css" />
  <style>
    html { box-sizing: border-box; overflow-y: scroll; }
    *, *:before, *:after { box-sizing: inherit; }
    body { margin: 0; background: #fafafa; }
    .swagger-ui .topbar { background-color: #0b2545; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="/docs/assets/swagger-ui-bundle.js"></script>
  <script src="/docs/assets/swagger-ui-standalone-preset.js"></script>
  <script>
    window.onload = function () {
      window.ui = SwaggerUIBundle({
        url: "/docs/openapi.yaml",
        dom_id: "#swagger-ui",
        deepLinking: true,
        persistAuthorization: true,
        displayRequestDuration: true,
        filter: true,
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        layout: "StandaloneLayout",
      });
    };
  </script>
</body>
</html>
`;

/**
 * Interactive Swagger UI (`/docs`) and raw OpenAPI spec (`/docs/openapi.yaml`).
 * Mounted only outside production (`development`, `staging`, `test`).
 */
export function makeDocsRoutes(): Router {
  const router = Router();
  const assetsDir = swaggerUiDist.getAbsoluteFSPath();

  router.get("/", (_req, res) => {
    res.type("text/html; charset=utf-8").send(SWAGGER_HTML);
  });

  router.get("/openapi.yaml", (_req, res) => {
    const yaml = readFileSync(OPENAPI_YAML_PATH, "utf8");
    res.setHeader("Cache-Control", "no-cache");
    res.type("application/yaml; charset=utf-8").send(yaml);
  });

  router.use("/assets", express.static(assetsDir, { index: false, maxAge: "1d" }));

  return router;
}
