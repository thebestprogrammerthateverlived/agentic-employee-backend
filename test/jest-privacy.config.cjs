const path = require("node:path");
module.exports = {
  ...require("./jest-google-picker.config.cjs"),
  cacheDirectory: path.join(__dirname, "../node_modules/.cache/jest-privacy"),
  testRegex: [],
  testMatch: [
    "<rootDir>/src/tenant/data-deletion.http.spec.ts",
    "<rootDir>/src/tenant/data-deletion-erasure.spec.ts",
    "<rootDir>/src/whatsapp/whatsapp-status.service.spec.ts",
    "<rootDir>/src/common/filters/global-exception.filter.spec.ts",
  ],
};
