export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Tomato Live API",
    version: "0.1.0",
    description:
      "Order, payment, location, dispatch, SSE tracking, and order support endpoints are implemented. Dispatch processing remains asynchronous.",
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
    "/api/auth/register": {
      post: {
        summary: "Register a customer account",
        description:
          "Public registration always creates a CUSTOMER; it cannot grant privileged roles.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "password", "display_name"],
                properties: {
                  email: { type: "string", format: "email" },
                  password: { type: "string", minLength: 8, maxLength: 72 },
                  display_name: {
                    type: "string",
                    minLength: 1,
                    maxLength: 200,
                  },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "Customer account and bearer token created" },
          "400": { description: "Invalid request" },
          "409": { description: "Email is already registered" },
        },
      },
    },
    "/api/auth/login": {
      post: {
        summary: "Log in",
        responses: {
          "200": { description: "Authenticated actor and bearer token" },
          "401": { description: "Invalid credentials" },
        },
      },
    },
    "/api/auth/me": {
      get: {
        summary: "Verify the current bearer token",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": { description: "Authenticated actor identity and role" },
          "401": { description: "Missing, invalid, or expired token" },
        },
      },
    },
    "/api/eval/actors": {
      post: {
        summary: "Create evaluation actors",
        description: "Only registered when ENABLE_EVAL_ENDPOINTS=true.",
        responses: {
          "201": {
            description:
              "Actors provisioned using the required evaluator response shape",
          },
          "400": { description: "Invalid actor counts or coordinates" },
          "404": { description: "Evaluator endpoint disabled" },
        },
      },
    },
    "/api/orders": {
      post: {
        summary: "Create an idempotent customer order",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string", minLength: 1, maxLength: 200 },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["restaurant_id", "delivery_location", "total_minor"],
                properties: {
                  restaurant_id: { type: "string", format: "uuid" },
                  delivery_location: {
                    type: "object",
                    required: ["lat", "lng"],
                    properties: {
                      lat: { type: "number", minimum: -90, maximum: 90 },
                      lng: { type: "number", minimum: -180, maximum: 180 },
                    },
                  },
                  total_minor: { type: "integer", minimum: 0 },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description:
              "Order created or original idempotent response replayed",
          },
          "400": { description: "Invalid input or missing Idempotency-Key" },
          "401": { description: "Customer authentication required" },
          "404": { description: "Restaurant not found" },
          "409": {
            description: "Idempotency-Key reused with a different request",
          },
        },
      },
    },
    "/api/orders/{orderId}": {
      get: {
        summary: "Get an order owned by the caller or a participant",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "orderId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": { description: "Order, including id, status, and total" },
          "403": { description: "Caller is not an authorized participant" },
          "404": { description: "Order not found" },
        },
      },
    },
    "/api/orders/{orderId}/status": {
      post: {
        summary: "Advance or cancel an order through its authorized actor",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "orderId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["status"],
                properties: {
                  status: {
                    type: "string",
                    enum: [
                      "ACCEPTED",
                      "READY",
                      "PICKED_UP",
                      "DELIVERED",
                      "CANCELLED",
                    ],
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Updated order state" },
          "403": { description: "Caller is not an authorized participant" },
          "404": { description: "Order not found" },
          "409": { description: "Illegal transition or payment required" },
        },
      },
    },
    "/api/orders/{orderId}/track": {
      get: {
        summary: "Stream an authorized order's live tracking state",
        description:
          "SSE stream. Proposed events are tracking.snapshot, order.status, and rider.location. Snapshots reconcile every 30 seconds; heartbeats are sent every 15 seconds.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "orderId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": { description: "text/event-stream tracking events" },
          "401": { description: "Missing or invalid bearer token" },
          "403": { description: "Caller is not an authorized participant" },
          "404": { description: "Order not found" },
        },
      },
    },
    "/api/support/ask": {
      post: {
        summary: "Answer an order support question from authorized order facts",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["order_id", "question"],
                properties: {
                  order_id: { type: "string", format: "uuid" },
                  question: { type: "string", minLength: 1, maxLength: 1000 },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description:
              "Factual answer with order_id, status, delay_reason, and eta_seconds",
          },
          "400": { description: "Invalid support request" },
          "401": { description: "Missing or invalid bearer token" },
          "403": {
            description: "Caller is not an authorized order participant",
          },
          "404": { description: "Order not found" },
        },
      },
    },
    "/api/payments/webhook": {
      post: {
        summary: "Process a signed mock-provider payment webhook",
        parameters: [
          {
            name: "X-Signature",
            in: "header",
            required: true,
            schema: { type: "string" },
            description:
              "t=<unix-seconds>,v1=<hex HMAC-SHA256(secret, '<t>.<raw body>')>",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "type", "data"],
                properties: {
                  id: { type: "string", minLength: 1, maxLength: 200 },
                  type: { const: "payment.succeeded" },
                  data: {
                    type: "object",
                    required: ["order_id", "amount"],
                    properties: {
                      order_id: { type: "string", format: "uuid" },
                      amount: { type: "integer", minimum: 0 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Payment event processed" },
          "400": {
            description: "Invalid webhook body or raw body unavailable",
          },
          "401": { description: "Invalid, stale, or forged signature" },
          "404": { description: "Order not found" },
          "409": {
            description:
              "Duplicate event, amount mismatch, or payment state conflict",
          },
          "503": { description: "Webhook secret is not configured" },
        },
      },
    },
    "/api/riders/{riderId}/location": {
      post: {
        summary: "Store the authenticated rider's current location",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "riderId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["lat", "lng"],
                properties: {
                  lat: { type: "number", minimum: -90, maximum: 90 },
                  lng: { type: "number", minimum: -180, maximum: 180 },
                  speed: { type: "number", minimum: 0, maximum: 100 },
                  heading: {
                    type: "number",
                    minimum: 0,
                    exclusiveMaximum: 360,
                  },
                },
              },
            },
          },
        },
        responses: {
          "204": { description: "Location stored; rider is online" },
          "400": { description: "Invalid rider ID or location payload" },
          "401": { description: "Missing, invalid, or expired rider token" },
          "403": { description: "Token does not own this rider resource" },
          "503": { description: "Location Redis is unavailable" },
        },
      },
    },
    "/api/riders/{riderId}/offers": {
      get: {
        summary: "List the authenticated rider's pending unexpired offers",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "riderId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": {
            description:
              "Exact evaluator response shape: {offers:[{offer_id,order_id}]}",
          },
          "400": { description: "Invalid rider ID" },
          "401": { description: "Missing, invalid, or expired rider token" },
          "403": { description: "Token does not own this rider resource" },
        },
      },
    },
    "/api/riders/{riderId}/offers/{offerId}/accept": {
      post: {
        summary: "Accept a pending, unexpired offer assigned to this rider",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "riderId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "offerId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": {
            description:
              "Offer accepted; returns offer_id, order_id, rider_id, and dispatch_status",
          },
          "400": { description: "Invalid rider or offer ID" },
          "401": { description: "Missing, invalid, or expired rider token" },
          "403": { description: "Token does not own this rider or offer" },
          "404": { description: "Offer or rider not found" },
          "409": {
            description: "Offer expired, not pending, or order not assignable",
          },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    },
  },
} as const;
