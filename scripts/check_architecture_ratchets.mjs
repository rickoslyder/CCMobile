#!/usr/bin/env node
/**
 * AST + Lexical Architecture Ratchets for claude-code-mobile.
 * Uses the TypeScript Compiler API for exact AST inspection (zero regex fragility on TS/TSX)
 * and a comment-/string-/char-literal-aware lexer for Lean 4 files.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { stripLeanCommentsAndLiterals } from './audit_lean_axioms.mjs';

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

function inspectTypeScriptFile(filePath, violations) {
  const rel = relative(ROOT, filePath);
  const src = readFileSync(filePath, 'utf8');
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, scriptKind);
  const isTestFile = rel.includes('/tests/') || rel.endsWith('.test.ts') || rel.endsWith('.test.tsx');
  const isDts = filePath.endsWith('.d.ts');

  const importedChildProcExecNames = new Set();
  const importedChildProcNamespaces = new Set();

  function visit(node) {
    // 1. Track child_process imports for precise exec/execSync detection
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const mod = node.moduleSpecifier.text;
      if (mod === 'child_process' || mod === 'node:child_process') {
        const clause = node.importClause;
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
    }

    // 2. Ban explicit `any` across all TS/TSX source files (skip generated next-env.d.ts)
    if (!isDts && node.kind === ts.SyntaxKind.AnyKeyword) {
      violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: explicit "any" type is forbidden`);
    }

    // 3. Ban `shell: true`
    if (
      ts.isPropertyAssignment(node) &&
      ((ts.isIdentifier(node.name) && node.name.text === 'shell') ||
        (ts.isStringLiteral(node.name) && node.name.text === 'shell')) &&
      node.initializer.kind === ts.SyntaxKind.TrueKeyword
    ) {
      violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: forbidden "shell: true" in subprocess options`);
    }

    // 4. Ban dangerouslySetInnerHTML
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'dangerouslySetInnerHTML') {
      violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: forbidden JSX attribute "dangerouslySetInnerHTML"`);
    }
    if (
      ts.isPropertyAssignment(node) &&
      ((ts.isIdentifier(node.name) && node.name.text === 'dangerouslySetInnerHTML') ||
        (ts.isStringLiteral(node.name) && node.name.text === 'dangerouslySetInnerHTML'))
    ) {
      violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: forbidden property "dangerouslySetInnerHTML"`);
    }

    // 5. Ban eval(...) and new Function(...)
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        const fn = node.expression.text;
        if (fn === 'eval' || fn === 'Function') {
          violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: forbidden dynamic code execution "${fn}()"`);
        }
        if (fn === 'exec' || fn === 'execSync' || importedChildProcExecNames.has(fn)) {
          violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: forbidden shell command call "${fn}()"`);
        }
      }

      if (ts.isPropertyAccessExpression(node.expression)) {
        const prop = node.expression.name.text;
        const objText = node.expression.expression.getText(sf);

        // Ban child_process namespace exec / execSync
        if (
          (prop === 'exec' || prop === 'execSync') &&
          (importedChildProcNamespaces.has(objText) || prop === 'execSync')
        ) {
          violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: forbidden "${objText}.${prop}()"`);
        }

        // Ban unguarded jwt.verify without explicit algorithms allowlist
        if (prop === 'verify' && (objText === 'jwt' || objText.endsWith('.jwt'))) {
          const optsArg = node.arguments[2];
          let hasAlgorithms = false;
          if (optsArg && ts.isObjectLiteralExpression(optsArg)) {
            hasAlgorithms = optsArg.properties.some(
              (p) =>
                ts.isPropertyAssignment(p) &&
                ((ts.isIdentifier(p.name) && p.name.text === 'algorithms') ||
                  (ts.isStringLiteral(p.name) && p.name.text === 'algorithms'))
            );
          }
          if (!hasAlgorithms) {
            violations.push(
              `${rel}:${getLine(sf, node.getStart(sf))}: jwt.verify() must specify an explicit "algorithms" allowlist`
            );
          }
        }
      }
    }

    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Function'
    ) {
      violations.push(`${rel}:${getLine(sf, node.getStart(sf))}: forbidden "new Function()"`);
    }

    // 6. Ban unsafe `JSON.parse(...) as ...` in production source files
    if (!isTestFile && ts.isAsExpression(node)) {
      const expr = node.expression;
      if (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.expression.getText(sf) === 'JSON' &&
        expr.expression.name.text === 'parse'
      ) {
        violations.push(
          `${rel}:${getLine(sf, node.getStart(sf))}: unsafe "JSON.parse(...) as ..." cast in production code; use a runtime validator`
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
}

function checkLeanFiles(violations) {
  const leanFiles = walkFiles(resolve(ROOT, 'formal/lean'), (_, name) => name.endsWith('.lean'));
  if (leanFiles.length === 0) {
    violations.push('formal/lean: no .lean files found');
    return;
  }

  const forbidden = new Set(['sorry', 'axiom', 'native_decide']);
  for (const filePath of leanFiles) {
    const rel = relative(ROOT, filePath);
    const stripped = stripLeanCommentsAndLiterals(readFileSync(filePath, 'utf8'));
    const lines = stripped.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const tokens = lines[i].match(/[A-Za-z_][A-Za-z0-9_']*/g) || [];
      for (const tok of tokens) {
        if (forbidden.has(tok)) {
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
      // Skip legacy systemd install scripts (explicitly out-of-scope untouched files)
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
  runSubcheck('Lean table export --check', process.execPath, ['scripts/export_state_tables.mjs', '--check'], violations);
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

main();
