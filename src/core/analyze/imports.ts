/**
 * Import extraction: source text -> import specifiers, or an explicit "I could not tell".
 *
 * The whole point of parsing instead of regexing is that a regex cannot distinguish
 * `import x from 'a'` from a string in a comment, and would silently miss `export * from`.
 * Equally important: when the specifier is computed, this must return "unknown" rather than an
 * empty list, because an empty list reads downstream as "imports nothing" -> a false pass.
 */
import ts from 'typescript';

export interface ImportRef {
  specifier: string;
  line: number;
}

export interface UnresolvedImport {
  line: number;
  reason: string;
}

export interface FileAnalysis {
  /** null = the import set is not knowable; never treat as "imports nothing". */
  imports: ImportRef[] | null;
  unresolved: UnresolvedImport[];
  parseErrors: UnresolvedImport[];
}

const IMPORT_MODULE = ts.SyntaxKind.ImportDeclaration;

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/** Literal text of a module specifier, or null when it is computed. */
function literalSpecifier(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

export function analyzeSource(path: string, text: string): FileAnalysis {
  let source: ts.SourceFile;
  try {
    source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  } catch (error) {
    // Deeply nested input can exhaust the parser's own stack (RangeError). Callers run inside a
    // serverless function on attacker-supplied files, so this must read as "cannot tell", not crash.
    return {
      imports: null,
      unresolved: [],
      parseErrors: [{ line: 0, reason: `parser aborted: ${error instanceof Error ? error.message : 'unknown'}` }],
    };
  }

  // `parseDiagnostics` is an internal field the public typings omit, and it is the only way to
  // learn about syntax errors without building a full Program. The "parse error" test is the
  // tripwire: if TypeScript ever drops it, that test fails rather than parse errors going silent.
  // shortcut: internal API, switch to a Program-based check if a TS upgrade breaks the test.
  const diagnostics = (source as unknown as { parseDiagnostics: readonly ts.Diagnostic[] })
    .parseDiagnostics;

  // A parse error means the file's imports are guesswork. Report, don't skip (M2 §8.2).
  const parseErrors: UnresolvedImport[] = (diagnostics ?? []).map((diagnostic) => ({
    line:
      diagnostic.start === undefined
        ? 0
        : source.getLineAndCharacterOfPosition(diagnostic.start).line + 1,
    reason: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
  }));

  const imports: ImportRef[] = [];
  const unresolved: UnresolvedImport[] = [];

  const visit = (node: ts.Node): void => {
    // import ... from 'x'   /   import 'x'
    if (node.kind === IMPORT_MODULE) {
      const declaration = node as ts.ImportDeclaration;
      const specifier = literalSpecifier(declaration.moduleSpecifier);
      if (specifier === null) unresolved.push({ line: lineOf(source, node), reason: 'computed import path' });
      else imports.push({ specifier, line: lineOf(source, node) });
    }

    // export ... from 'x'  and  export * from 'x'
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const specifier = literalSpecifier(node.moduleSpecifier);
      if (specifier === null) unresolved.push({ line: lineOf(source, node), reason: 'computed re-export path' });
      else imports.push({ specifier, line: lineOf(source, node) });
    }

    // import('x')  /  require('x')
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if (isDynamicImport || isRequire) {
        const argument = node.arguments[0];
        const specifier = argument ? literalSpecifier(argument) : null;
        if (specifier === null) {
          unresolved.push({
            line: lineOf(source, node),
            reason: isDynamicImport ? 'computed dynamic import' : 'computed require',
          });
        } else {
          imports.push({ specifier, line: lineOf(source, node) });
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(source);

  // Any parse error or computed specifier makes the whole file's import set unknown.
  const known = parseErrors.length === 0 && unresolved.length === 0;
  return { imports: known ? imports : null, unresolved, parseErrors };
}
