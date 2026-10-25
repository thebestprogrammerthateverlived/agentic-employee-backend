const path = require("node:path");
const rootDir = path.resolve(__dirname, "..");
module.exports = {
  ...require("../jest.config.cjs"),
  rootDir,
  cacheDirectory: path.join(rootDir, "node_modules/.cache/jest-messaging-policy"),
  testRegex: [],
  testMatch: [
    "<rootDir>/src/whatsapp/whatsapp-recipient-policy.service.spec.ts",
    "<rootDir>/src/whatsapp/whatsapp-sender.service.spec.ts",
    "<rootDir>/src/whatsapp/conversation-window.service.spec.ts",
    "<rootDir>/src/queue/whatsapp-send-retry.worker.spec.ts",
    "<rootDir>/src/catalog/checkout.policy.spec.ts",
    "<rootDir>/src/refunds/refunds.policy.spec.ts",
  ],
  transform: { "^.+\\.[cm]?[jt]s$": path.join(__dirname, "google-picker-transformer.cjs") },
  transformIgnorePatterns: [],
};
