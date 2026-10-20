const path = require("node:path");

module.exports = {
  ...require("./jest-google-picker.config.cjs"),
  cacheDirectory: path.join(__dirname, "../node_modules/.cache/jest-onboarding"),
  testMatch: [
    "<rootDir>/src/whatsapp/onboarding-recovery.spec.ts",
    "<rootDir>/src/auth/email-verification.http.spec.ts",
  ],
};
