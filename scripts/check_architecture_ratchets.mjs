#!/usr/bin/env node
/**
 * AST + Lexical Architecture Ratchets for claude-code-mobile.
 * Uses the TypeScript Compiler API for exact AST inspection (zero regex fragility on TS/TSX)
 * and a Lean 4-aware lexer (nested block comments, raw strings, interpolated strings).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  FORBIDDEN_LEAN_KEYWORDS,
  stripLeanCommentsAndLiterals,
} from './audit_lean_axioms.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.next',
  'dist',
  '.lake',
  '__pycache__',
  '.turbo',
  '.git',
  'states',
  'coverage',
]);

const EXPECTED_TLA_SHA256 =
  '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';

function walkFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate));
    } else if (entry.isFile() && predicate(full, entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

function getLine(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function getPropertyNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return null;
}

function getStringLiteralText(expr) {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  return null;
}

/**
 * Unwrap parenthesized expressions, type assertions, non-null assertions,
 * satisfies expressions, and comma-operator sequences `(0, fn)`.
 */
function unwrapCallee(expr) {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur) || ts.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isNonNullExpression(cur)) {
      cur = cur.expression;
    } else if (
      ts.isBinaryExpression(cur) &&
      cur.operatorToken.kind === ts.SyntaxKind.CommaToken
    ) {
      cur = cur.right;
    } else {
      return cur;
    }
  }
}

function unwrapParensOnly(expr) {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function isJsonParseCall(expr, sf) {
  const inner = unwrapParensOnly(expr);
  if (!ts.isCallExpression(inner)) return false;
  const callee = unwrapCallee(inner.expression);
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'parse') {
    const objText = callee.expression.getText(sf);
    return objText === 'JSON' || objText === 'globalThis.JSON' || objText === 'window.JSON';
  }
  if (
    ts.isElementAccessExpression(callee) &&
    getStringLiteralText(callee.argumentExpression) === 'parse'
  ) {
    const objText = callee.expression.getText(sf);
    return objText === 'JSON' || objText === 'globalThis.JSON' || objText === 'window.JSON';
  }
  return false;
}

function validateJwtVerifyAlgorithmsOption(optsArg) {
  if (!optsArg || !ts.isObjectLiteralExpression(optsArg)) {
    return 'jwt.verify() must specify an explicit options object with a non-empty "algorithms" allowlist';
  }

  let algorithmsProp = null;
  for (const prop of optsArg.properties) {
    if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === 'algorithms') {
      algorithmsProp = prop;
      break;
    }
  }

  if (!algorithmsProp) {
    return 'jwt.verify() must specify an explicit "algorithms" allowlist';
  }

  let init = algorithmsProp.initializer;
  while (
    ts.isParenthesizedExpression(init) ||
    ts.isAsExpression(init) ||
    ts.isSatisfiesExpression(init)
  ) {
    init = init.expression;
  }

  if (!ts.isArrayLiteralExpression(init) || init.elements.length === 0) {
    return 'jwt.verify() "algorithms" allowlist must be a non-empty string array literal';
  }

  for (const el of init.elements) {
    const alg = getStringLiteralText(el);
    if (!alg) {
      return 'jwt.verify() "algorithms" entries must be static string literals';
    }
    if (alg.trim().toLowerCase() === 'none') {
      return 'jwt.verify() "algorithms" allowlist must never include "none"';
    }
  }

  return null;
}

/**
 * Inspect TypeScript/TSX source text via the TypeScript Compiler API.
 * Exported for deterministic self-tests verifying bypass detection.
 */
export function inspectTypeScriptSource(filePath, src, violations = []) {
  const rel = filePath.startsWith(ROOT) ? relative(ROOT, filePath) : filePath;
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, scriptKind);
  const isTestFile =
    rel.includes('/tests/') || rel.endsWith('.test.ts') || rel.endsWith('.test.tsx');
  const isDts = filePath.endsWith('.d.ts');

  const importedChildProcExecNames = new Set();
  const importedChildProcNamespaces = new Set();
  const importedJwtVerifyNames = new Set();
  const importedJwtNamespaces = new Set();

  function recordModuleImport(mod, clause) {
    if (mod === 'child_process' || mod === 'node:child_process') {
      if (clause?.name) {
        importedChildProcNamespaces.add(clause.name.text);
      }
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          importedChildProcNamespaces.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const orig = el.propertyName ? el.propertyName.text : el.name.text;
            if (orig === 'exec' || orig === 'execSync') {
              importedChildProcExecNames.add(el.name.text);
              violations.push(
                `${rel}:${getLine(sf, el.getStart(sf))}: forbidden child_process import "${orig}" (use execFile/spawn without shell)`
              );
            }
          }
        }
      }
    }

    if (mod === 'jsonwebtoken') {
      if (clause?.name) {
        importedJwtNamespaces.add(clause.name.text);
      }
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          importedJwtNamespaces.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const orig = el.propertyName ? el.propertyName.text : el.name.text;
            if (orig === 'verify') {
              importedJwtVerifyNames.add(el.name.text);
            }
          }
        }
      }
    }
  }

  function visit(node) {
    // 1. Track ESM imports & CommonJS require() for child_process and jsonwebtoken
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      recordModuleImport(node.moduleSpecifier.text, node.importClause);
    }

    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      node.initializer.expression.text === 'require' &&
      node.initializer.arguments.length === 1
    ) {
      const reqMod = getStringLiteralText(node.initializer.arguments[0]);
      if (reqMod === 'child_process' || reqMod === 'node:child_process') {
        if (ts.isIdentifier(node.name)) {
          importedChildProcNamespaces.add(node.name.text);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            const orig = el.propertyName ? getPropertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
            if ((orig === 'exec' || orig === 'execSync') && ts.isIdentifier(el.name)) {
              importedChildProcExecNames.add(el.name.text);
              violations.push(
                `${rel}:${getLine(sf, el.getStart(sf))}: forbidden child_process require "${orig}"`
              );
            }
          }
        }
      } else if (reqMod === 'jsonwebtoken') {
        if (ts.isIdentifier(node.name)) {
          importedJwtNamespaces.add(node.name.text);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            const orig = el.propertyName ? getPropertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
            if (orig === 'verify' && ts.isIdentifier(el.name)) {
              importedJwtVerifyNames.add(el.name.text);
            }
          }
        }
      }
    }

    // Track destructuring from an imported child_process/jsonwebtoken namespace
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      ts.isObjectBindingPattern(node.name)
    ) {
      const srcName = node.initializer.text;
      if (importedChildProcNamespaces.has(srcName)) {
        for (const el of node.name.elements) {
          const orig = el.propertyName ? getPropertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
          if ((orig === 'exec' || orig === 'execSync') && ts.isIdentifier(el.name)) {
            importedChildProcExecNames.add(el.name.text);
            violations.push(
              `${rel}:${getLine(sf, el.getStart(sf))}: forbidden destructured child_process "${orig}"`
            );
          }
        }
      }
      if (importedJwtNamespaces.has(srcName)) {
        for (const el of node.name.elements) {
          const orig = el.propertyName ? getPropertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
          if (orig === 'verify' && ts.isIdentifier(el.name)) {
            importedJwtVerifyNames.add(el.name.text);
          }
        }
      }
    }

    // 2. Ban explicit `any` across all TS/TSX source files (skip generated .d.ts)
    if (!isDts && node.kind === ts.SyntaxKind.AnyKeyword) {
      violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: explicit "any" type is forbidden`);
    }

    // 3. Ban ANY `shell` option other than explicit `shell: false` (catches `shell: true`, `shell: '/bin/sh'`, shorthand `{ shell }`)
    if (ts.isPropertyAssignment(node) && getPropertyNameText(node.name) === 'shell') {
      if (node.initializer.kind !== ts.SyntaxKind.FalseKeyword) {
        violations.push(
          `${rel}:${getLine(sf, node.getStart(sf))}: forbidden non-false "shell" option (must explicitly specify "shell: false")`
        );
      }
    }
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'shell') {
      violations.push(
        `${rel}:${getLine(sf, node.getStart(sf))}: forbidden shorthand "{ shell }" option (must explicitly specify "shell: false")`
      );
    }

    // 4. Ban dangerouslySetInnerHTML
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'dangerouslySetInnerHTML') {
      violations.push(
        `${rel}:${getLine(sf, node.getStart(sf))}: forbidden JSX attribute "dangerouslySetInnerHTML"`
      );
    }
    if (
      ts.isPropertyAssignment(node) &&
      getPropertyNameText(node.name) === 'dangerouslySetInnerHTML'
    ) {
      violations.push(
        `${rel}:${getLine(sf, node.getStart(sf))}: forbidden property "dangerouslySetInnerHTML"`
      );
    }
    if (
      ts.isShorthandPropertyAssignment(node) &&
      node.name.text === 'dangerouslySetInnerHTML'
    ) {
      violations.push(
        `${rel}:${getLine(sf, node.getStart(sf))}: forbidden shorthand "dangerouslySetInnerHTML"`
      );
    }

    // 5. Ban direct, indirect `(0, eval)`, and property/element-access `eval` / `Function`,
    //    child_process `exec`/`execSync`, and unguarded `jsonwebtoken.verify`
    if (ts.isCallExpression(node)) {
      const callee = unwrapCallee(node.expression);

      if (ts.isIdentifier(callee)) {
        const fn = callee.text;
        if (fn === 'eval' || fn === 'Function') {
          violations.push(
            `${rel}:${getLine(sf, node.getStart(sf))}: forbidden dynamic code execution "${fn}()"`,
          );
        }
        if (fn === 'exec' || fn === 'execSync' || importedChildProcExecNames.has(fn)) {
          violations.push(
            `${rel}:${getLine(sf, node.getStart(sf))}: forbidden shell command call "${fn}()"`,
          );
        }
        if (importedJwtVerifyNames.has(fn)) {
          const err = validateJwtVerifyAlgorithmsOption(node.arguments[2]);
          if (err) {
            violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: ${err}`);
          }
        }
      } else if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const prop = ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : getStringLiteralText(callee.argumentExpression);
        const objText = callee.expression.getText(sf);

        if (prop === 'eval' || prop === 'Function') {
          violations.push(
            `${rel}:${getLine(sf, node.getStart(sf))}: forbidden dynamic code execution "${objText}.${prop}()"`,
          );
        }

        if (
          (prop === 'exec' || prop === 'execSync') &&
          (importedChildProcNamespaces.has(objText) || prop === 'execSync')
        ) {
          violations.push(
            `${rel}:${getLine(sf, node.getStart(sf))}: forbidden "${objText}.${prop}()"`,
          );
        }

        if (
          prop === 'verify' &&
          (importedJwtNamespaces.has(objText) || objText === 'jwt' || objText.endsWith('.jwt'))
        ) {
          const err = validateJwtVerifyAlgorithmsOption(node.arguments[2]);
          if (err) {
            violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: ${err}`);
          }
        }
      }
    }

    if (ts.isNewExpression(node)) {
      const callee = unwrapCallee(node.expression);
      if (ts.isIdentifier(callee) && callee.text === 'Function') {
        violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: forbidden "new Function()"`);
      } else if (
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'Function') ||
        (ts.isElementAccessExpression(callee) &&
          getStringLiteralText(callee.argumentExpression) === 'Function')
      ) {
        violations.push(
          `${rel}:${getLine(sf, node.getStart(sf))}: forbidden "new ${callee.getText(sf)}()"`,
        );
      }
    }

    // 6. Ban unsafe typed `JSON.parse(...)` casts & direct typed assignments in production code
    if (!isTestFile) {
      if (
        (ts.isAsExpression(node) ||
          ts.isTypeAssertionExpression(node) ||
          ts.isSatisfiesExpression(node)) &&
        node.type.kind !== ts.SyntaxKind.UnknownKeyword &&
        isJsonParseCall(node.expression, sf)
      ) {
        violations.push(
          `${rel}:${getLine(sf, node.getStart(sf))}: unsafe typed JSON.parse(...) cast in production code; assign to unknown and use a runtime validator`
        );
      }
      if (
        ts.isVariableDeclaration(node) &&
        node.type &&
        node.type.kind !== ts.SyntaxKind.UnknownKeyword &&
        node.initializer &&
        isJsonParseCall(node.initializer, sf)
      ) {
        violations.push(
          `${rel}:${getLine(sf, node.getStart(sf))}: unsafe typed JSON.parse(...) variable annotation in production code; type as unknown and validate at runtime`
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function inspectTypeScriptFile(filePath, violations) {
  const src = readFileSync(filePath, 'utf8');
  inspectTypeScriptSource(filePath, src, violations);
}

function checkLeanFiles(violations) {
  const leanFiles = walkFiles(resolve(ROOT, 'formal/lean'), (_, name) => name.endsWith('.lean'));
  if (leanFiles.length === 0) {
    violations.push('formal/lean: no .lean files found');
    return;
  }

  for (const filePath of leanFiles) {
    const rel = relative(ROOT, filePath);
    const stripped = stripLeanCommentsAndLiterals(readFileSync(filePath, 'utf8'));
    const lines = stripped.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const tokens = lines[i].match(/[A-Za-z_][A-Za-z0-9_']*/g) || [];
      for (const tok of tokens) {
        if (FORBIDDEN_LEAN_KEYWORDS.has(tok)) {
          violations.push(`${rel}:${i + 1}: forbidden Lean construct "${tok}"`);
        }
      }
    }
  }
}

function checkPortabilityAndTlaPin(violations) {
  const tlaRunner = resolve(ROOT, 'scripts/run_tla.py');
  if (!existsSync(tlaRunner)) {
    violations.push('scripts/run_tla.py: missing TLA+ verification runner');
  } else {
    const content = readFileSync(tlaRunner, 'utf8');
    if (!content.includes(EXPECTED_TLA_SHA256)) {
      violations.push('scripts/run_tla.py: missing pinned v1.7.4 SHA256 digest');
    }
    if (!content.includes('tla2tools-v1.7.4.jar')) {
      violations.push('scripts/run_tla.py: missing tla2tools-v1.7.4.jar pin');
    }
    if (!content.includes('-coverage')) {
      violations.push('scripts/run_tla.py: missing TLC -coverage dead-action check');
    }
  }

  // Ensure every .cfg in formal/tla is listed in scripts/run_tla.py
  const cfgFiles = walkFiles(resolve(ROOT, 'formal/tla'), (_, name) => name.endsWith('.cfg'));
  if (existsSync(tlaRunner)) {
    const runnerText = readFileSync(tlaRunner, 'utf8');
    for (const cfgPath of cfgFiles) {
      const name = cfgPath.split('/').pop();
      if (!runnerText.includes(name)) {
        violations.push(`formal/tla/${name}: TLA+ config is not exercised by scripts/run_tla.py`);
      }
    }
  }

  // Check portability across scripts/, formal/, and .github/ (zero hardcoded /home/<user> or /Users/<user>)
  const checkDirs = ['scripts', 'formal', '.github'];
  const hardcodedHomeRe = /\/(home|Users)\/[A-Za-z0-9._-]+\//;
  for (const dir of checkDirs) {
    const files = walkFiles(resolve(ROOT, dir), (_, name) =>
      /\.(mjs|js|ts|py|yml|yaml|sh|tla|cfg|lean|toml)$/.test(name)
    );
    for (const f of files) {
      const rel = relative(ROOT, f);
      if (
        rel === 'scripts/install.sh' ||
        rel === 'scripts/start-dev.sh' ||
        rel === 'scripts/start-prod.sh' ||
        rel === 'scripts/check_architecture_ratchets.mjs'
      ) {
        continue;
      }
      const lines = readFileSync(f, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (hardcodedHomeRe.test(lines[i])) {
          violations.push(`${rel}:${i + 1}: hardcoded personal home path detected`);
        }
      }
    }
  }
}

function runSubcheck(label, cmd, args, violations) {
  const res = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8' });
  if (res.error) {
    violations.push(`${label}: failed to execute (${res.error.message})`);
    return;
  }
  if (res.status !== 0) {
    violations.push(`${label}: exited with ${res.status}\n${res.stdout}\n${res.stderr}`.trim());
  }
}

function main() {
  const violations = [];
  const startedAt = Date.now();

  const tsRoots = [
    resolve(ROOT, 'packages/shared'),
    resolve(ROOT, 'apps/server'),
    resolve(ROOT, 'apps/web'),
    resolve(ROOT, 'apps/mobile'),
  ];

  let scannedTsFiles = 0;
  for (const dir of tsRoots) {
    const files = walkFiles(dir, (_, name) => name.endsWith('.ts') || name.endsWith('.tsx'));
    for (const f of files) {
      scannedTsFiles += 1;
      inspectTypeScriptFile(f, violations);
    }
  }

  checkLeanFiles(violations);
  checkPortabilityAndTlaPin(violations);

  // Verify Lean generated tables match live packages/shared tables and audit all axioms
  runSubcheck(
    'Lean table export --check',
    process.execPath,
    ['scripts/export_state_tables.mjs', '--check'],
    violations
  );
  runSubcheck('Lean axiom audit', process.execPath, ['scripts/audit_lean_axioms.mjs'], violations);

  if (violations.length > 0) {
    console.error(`[ratchets] FAILED with ${violations.length} violation(s):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(
    `[ratchets] OK — Scanned ${scannedTsFiles} TS/TSX files + Lean 4 + TLA+ portability/pins in ${Date.now() - startedAt}ms (0 violations).`
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
