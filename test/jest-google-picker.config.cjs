// Focused Google Picker checks for this repository's ESM Nest dependencies.
// Run: pnpm test -- --config test/jest-google-picker.config.cjs --runInBand
const path = require("node:path");
const rootDir = path.resolve(__dirname, "..");
module.exports = {
  ...require("../jest.config.cjs"),
  rootDir,
  cacheDirectory: path.join(rootDir, "node_modules/.cache/jest-google-picker"),
  testRegex: [],
  testMatch: [
    "<rootDir>/src/google/**/*.spec.ts",
    "<rootDir>/src/inventory/google-oauth.service.spec.ts",
    "<rootDir>/src/inventory/inventory-connect.controller.spec.ts",
    "<rootDir>/src/tenant/brand-doc.service.spec.ts",
    "<rootDir>/src/inventory/google-sheets-inventory.source.spec.ts",
    "<rootDir>/src/common/filters/global-exception.filter.spec.ts",
  ],
  transform: { "^.+\\.[cm]?[jt]s$": path.join(__dirname, "google-picker-transformer.cjs") },
  transformIgnorePatterns: [],
};
