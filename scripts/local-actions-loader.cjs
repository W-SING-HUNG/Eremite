const ts = require("typescript");

module.exports = function compileLocalActions(source) {
  const isTsx = this.resourcePath.endsWith(".tsx");
  const result = ts.transpileModule(isTsx ? 'import * as __eremiteReact from "react";\n' + source : source, {
    fileName: this.resourcePath,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: "__eremiteReact.createElement",
      jsxFragmentFactory: "__eremiteReact.Fragment",
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      verbatimModuleSyntax: true,
    },
  });
  if (result.diagnostics?.length) {
    throw new Error(ts.formatDiagnosticsWithColorAndContext(result.diagnostics, {
      getCanonicalFileName: value => value,
      getCurrentDirectory: () => process.cwd(),
      getNewLine: () => "\n",
    }));
  }
  return result.outputText;
};
