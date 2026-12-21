export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Tomato Live API",
    version: "0.1.0",
    description:
      "API foundation. Business endpoints are introduced in later implementation phases; see docs/API_CONTRACT.md for proposed contracts.",
  },
  servers: [{ url: "/" }],
  paths: {
    "/health": {
      get: {
        summary: "Liveness probe",
        responses: { "200": { description: "Process is alive" } },
      },
    },
    "/ready": {
      get: {
        summary: "Dependency readiness probe",
        responses: {
          "200": { description: "Configured dependencies are ready" },
          "503": { description: "One or more dependencies are unavailable" },
        },
      },
    },
  },
} as const;
