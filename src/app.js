const express = require("express");
const { DataStore } = require("./store");
const { createToolMiddleware, sendError, sendSuccess } = require("./auth");
const { TOOLS_BY_NAME, getToolDefinitions } = require("./tools");

function createApp(options = {}) {
  const store = new DataStore(options);
  const app = express();

  app.use(express.json());

  // Handle malformed JSON request bodies in the standard error format.
  app.use((err, _req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
      return sendError(res, "invalid_request", "Malformed JSON request body.");
    }
    return next(err);
  });

  app.get("/tools", (_req, res) => {
    return res.status(200).json({ tools: getToolDefinitions() });
  });

  app.post("/reset", (_req, res) => {
    store.reset();
    return sendSuccess(res, { reset: true });
  });

  app.post("/tools/:toolName", createToolMiddleware(store, TOOLS_BY_NAME));

  app.use((_req, res) => {
    return sendError(res, "not_found", "Endpoint not found.");
  });

  return { app, store };
}

module.exports = { createApp };
