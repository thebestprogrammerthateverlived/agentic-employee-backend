// Transpile the actual installed ESM dependencies rather than replacing them with mocks.
const ts = require("typescript");
const { createHash } = require("node:crypto");
const { pathToFileURL } = require("node:url");
module.exports = {
  getCacheKey(sourceText, sourcePath) {
    return createHash("sha256")
      .update(sourceText)
      .update(sourcePath)
      .update(__filename)
      .digest("hex");
  },
  process(sourceText, sourcePath) {
    const source = sourceText.replace(
      /import\.meta\.url/g,
      JSON.stringify(pathToFileURL(sourcePath).href),
    );
    return {
      code: ts.transpileModule(source, {
        fileName: sourcePath,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
          esModuleInterop: true,
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
        },
      }).outputText,
    };
  },
};
