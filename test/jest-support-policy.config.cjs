const path = require("node:path");

module.exports = {
  ...require("./jest-google-picker.config.cjs"),
  cacheDirectory: path.join(__dirname, "../node_modules/.cache/jest-support-policy"),
  testMatch: [
    "<rootDir>/src/whatsapp/control-router.policy.spec.ts",
    "<rootDir>/src/agent/support-agent/support-agent-graph.policy.spec.ts",
    "<rootDir>/src/notifications/notification-policy.spec.ts",
  ],
};
