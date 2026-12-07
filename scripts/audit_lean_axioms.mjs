#!/usr/bin/env node
/**
 * Programmatic Lean 4 axiom & soundness audit:
 *   1. Lexes EVERY .lean file under formal/lean (excluding .lake) with a Lean 4-aware
 *      lexer supporting nested block comments, line comments, raw strings (`r#"..."#`),
 *      interpolated strings (`s!"{...}"` preserving `{...}` code!), standard strings,
 *      and char literals.
 *   2. Bans `sorry`, `sorryAx`, `admit`, `axiom`, `native_decide`, `ofReduceBool`,
 *      and `trustCompiler` in code.
 *   3. Verifies every submodule file under formal/lean/CcmobileTables/ is imported by
 *      CcmobileTables.lean so no unimported file escapes Environment inspection.
 *   4. Executes the compiled Lean 4 Environment + CollectAxioms metaprogram
 *      (`formal/lean/AxiomAudit.lean` via `lake exe axiom-audit`) to inspect EVERY
 *      `.thmInfo`, `.defnInfo`, `.opaqueInfo`, and `.axiomInfo` entry across all
 *      `CcmobileTables` modules (including `private`, attributed `@[...]`, `def`,
 *      `instance`, and `section`-scoped declarations) and verify 0 custom axioms
 *      and 0 non-standard axiom dependencies.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const LEAN_DIR = resolve(ROOT, 'formal/lean');

export const FORBIDDEN_LEAN_KEYWORDS = new Set([
  'sorry',
  'sorryAx',
  'admit',
  'axiom',
  'native_decide',
  'ofReduceBool',
  'trustCompiler',
]);

function collectLeanFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.lake' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectLeanFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.lean')) {
      out.push(full);
    }
  }
  return out.sort();
}

function isIdentChar(ch) {
  return /[A-Za-z0-9_']/.test(ch);
}

/**
 * Lean 4 lexer returning code-only text (comments and plain string/char literals replaced
 * with spaces preserving newlines; code inside `s!"{...}"` / `m!"{...}"` / `f!"{...}"`
 * interpolations is PRESERVED as code so embedded tactics like `sorry` are never hidden!).
 */
export function stripLeanCommentsAndLiterals(src) {
  let out = '';
  let i = 0;
  const n = src.length;

  function scanRawString() {
    // Expects src[i] === 'r' followed by 0+ '#' then '"'
    let j = i + 1;
    while (j < n && src[j] === '#') j += 1;
    if (j >= n || src[j] !== '"') return false;
    const hashCount = j - (i + 1);
    const prev = i > 0 ? src[i - 1] : ' ';
    if (isIdentChar(prev)) return false;

    // Emit spaces for opening `r#*"`
    for (let k = i; k <= j; k += 1) out += ' ';
    i = j + 1;

    while (i < n) {
      if (src[i] === '"') {
        let hashes = 0;
        while (hashes < hashCount && i + 1 + hashes < n && src[i + 1 + hashes] === '#') {
          hashes += 1;
        }
        if (hashes === hashCount) {
          for (let k = 0; k <= hashCount; k += 1) out += ' ';
          i += 1 + hashCount;
          return true;
        }
      }
      out += src[i] === '\n' ? '\n' : ' ';
      i += 1;
    }
    return true;
  }

  function scanCodeSegment(stopOnCloseBrace) {
    let blockDepth = 0;
    let braceDepth = 0;

    while (i < n) {
      const ch = src[i];
      const next = i + 1 < n ? src[i + 1] : '';

      if (blockDepth > 0) {
        if (ch === '/' && next === '-') {
          blockDepth += 1;
          out += '  ';
          i += 2;
        } else if (ch === '-' && next === '/') {
          blockDepth -= 1;
          out += '  ';
          i += 2;
        } else {
          out += ch === '\n' ? '\n' : ' ';
          i += 1;
        }
        continue;
      }

      if (stopOnCloseBrace) {
        if (ch === '{') {
          braceDepth += 1;
          out += ch;
          i += 1;
          continue;
        }
        if (ch === '}') {
          if (braceDepth === 0) {
            out += ' ';
            i += 1;
            return;
          }
          braceDepth -= 1;
          out += ch;
          i += 1;
          continue;
        }
      }

      // Nested block comment
      if (ch === '/' && next === '-') {
        blockDepth = 1;
        out += '  ';
        i += 2;
        continue;
      }

      // Line comment
      if (ch === '-' && next === '-') {
        while (i < n && src[i] !== '\n') {
          out += ' ';
          i += 1;
        }
        continue;
      }

      // Raw string literal: r#"..."#, r"...", r##"..."##
      if (ch === 'r' && (next === '#' || next === '"')) {
        if (scanRawString()) {
          continue;
        }
      }

      // Interpolated string literal: s!"...", m!"...", f!"..."
      if (
        (ch === 's' || ch === 'm' || ch === 'f') &&
        next === '!' &&
        i + 2 < n &&
        src[i + 2] === '"' &&
        !isIdentChar(i > 0 ? src[i - 1] : ' ')
      ) {
        out += '   ';
        i += 3;
        scanInterpolatedStringBody();
        continue;
      }

      // Standard string literal
      if (ch === '"') {
        out += ' ';
        i += 1;
        while (i < n) {
          if (src[i] === '\\' && i + 1 < n) {
            out += src[i + 1] === '\n' ? '\n' : '  ';
            i += 2;
            continue;
          }
          if (src[i] === '"') {
            out += ' ';
            i += 1;
            break;
          }
          out += src[i] === '\n' ? '\n' : ' ';
          i += 1;
        }
        continue;
      }

      // Char literal ('a' or '\n', NOT identifier prime like s')
      if (ch === "'") {
        const prev = i > 0 ? src[i - 1] : ' ';
        if (!isIdentChar(prev)) {
          if (i + 2 < n && src[i + 1] !== '\\' && src[i + 2] === "'") {
            out += '   ';
            i += 3;
            continue;
          }
          if (i + 3 < n && src[i + 1] === '\\' && src[i + 3] === "'") {
            out += '    ';
            i += 4;
            continue;
          }
        }
      }

      out += ch;
      i += 1;
    }
  }

  function scanInterpolatedStringBody() {
    while (i < n) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < n) {
        out += src[i + 1] === '\n' ? '\n' : '  ';
        i += 2;
        continue;
      }
      if (ch === '"') {
        out += ' ';
        i += 1;
        return;
      }
      if (ch === '{') {
        // Code interpolation inside s!"{...}": preserve inner code tokens!
        out += ' ';
        i += 1;
        scanCodeSegment(true);
        continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
    }
  }

  scanCodeSegment(false);
  return out;
}

export function scanLeanSource(raw, label = '<input>') {
  const code = stripLeanCommentsAndLiterals(raw);
  const lines = code.split('\n');
  const violations = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const tokens = lines[lineIdx].match(/[A-Za-z_][A-Za-z0-9_']*/g) || [];
    for (const tok of tokens) {
      if (FORBIDDEN_LEAN_KEYWORDS.has(tok)) {
        violations.push(`${label}:${lineIdx + 1}: forbidden Lean construct "${tok}"`);
      }
    }
  }

  // Track namespace AND section scopes separately so `section ... end` never corrupts namespaces
  const scopeStack = [];
  const declarations = [];

  const getNamespacePrefix = () =>
    scopeStack
      .filter((s) => s.kind === 'namespace' && s.name)
      .map((s) => s.name)
      .join('.');

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const nsMatch = /^\s*namespace\s+([A-Za-z_][A-Za-z0-9_'.]*)/.exec(line);
    if (nsMatch) {
      scopeStack.push({ kind: 'namespace', name: nsMatch[1] });
      continue;
    }
    const secMatch = /^\s*section(?:\s+([A-Za-z_][A-Za-z0-9_'.]*))?\s*$/.exec(line);
    if (secMatch) {
      scopeStack.push({ kind: 'section', name: secMatch[1] || '' });
      continue;
    }
    const endMatch = /^\s*end(?:\s+([A-Za-z_][A-Za-z0-9_'.]*))?\s*$/.exec(line);
    if (endMatch && scopeStack.length > 0) {
      scopeStack.pop();
      continue;
    }

    // Strip leading attribute annotations like `@[simp]`, `@[reducible, inline]`
    const withoutAttrs = line.replace(/^\s*(?:@\[[^\]]*\]\s*)+/, '');
    const declMatch =
      /^\s*(?:(?:private|protected|noncomputable|unsafe|partial|local|scoped)\s+)*(theorem|lemma|def|abbrev|instance|opaque|axiom)\s+([A-Za-z_][A-Za-z0-9_'.]*)/.exec(
        withoutAttrs
      );
    if (declMatch) {
      const kind = declMatch[1];
      const name = declMatch[2];
      const prefix = getNamespacePrefix();
      const fullName = prefix ? `${prefix}.${name}` : name;
      declarations.push({ kind, fullName, file: label, line: lineIdx + 1 });
    }
  }

  return { violations, declarations, strippedCode: code };
}

function verifyAllSubmodulesImported(files, violations) {
  const rootModuleFile = resolve(LEAN_DIR, 'CcmobileTables.lean');
  const rootImports = readFileSync(rootModuleFile, 'utf8');
  for (const filePath of files) {
    const relFromLean = relative(LEAN_DIR, filePath);
    if (!relFromLean.startsWith('CcmobileTables/')) continue;
    const modName = relFromLean.replace(/\.lean$/, '').replace(/\//g, '.');
    const importRe = new RegExp(`^\\s*import\\s+${modName.replace(/\./g, '\\.')}\\b`, 'm');
    if (!importRe.test(rootImports)) {
      violations.push(
        `formal/lean/CcmobileTables.lean: missing import for submodule "${modName}" (${relFromLean})`
      );
    }
  }
}

function main() {
  const files = collectLeanFiles(LEAN_DIR);
  if (files.length === 0) {
    console.error('[lean-audit] No .lean files found under formal/lean');
    process.exit(1);
  }

  const allViolations = [];
  const allDecls = [];

  for (const file of files) {
    const rel = relative(ROOT, file);
    const { violations, declarations } = scanLeanSource(readFileSync(file, 'utf8'), rel);
    allViolations.push(...violations);
    allDecls.push(...declarations);
  }

  verifyAllSubmodulesImported(files, allViolations);

  if (allViolations.length > 0) {
    console.error('[lean-audit] Forbidden Lean constructs or unimported submodules detected:');
    for (const v of allViolations) console.error(`  - ${v}`);
    process.exit(1);
  }

  const res = spawnSync('lake', ['exe', 'axiom-audit'], {
    cwd: LEAN_DIR,
    encoding: 'utf8',
  });

  if (res.error) {
    console.error('[lean-audit] Failed to run lake exe axiom-audit:', res.error);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(
      '[lean-audit] Lean 4 Environment axiom audit failed:\n' + res.stdout + '\n' + res.stderr
    );
    process.exit(1);
  }

  const summaryMatch =
    /AUDITED_MODULES=(\d+)\s+AUDITED_THMS=(\d+)\s+AUDITED_DEFS=(\d+)\s+AUDITED_OPAQUES=(\d+)\s+AUDITED_AXIOMS=(\d+)\s+VIOLATIONS=(\d+)/.exec(
      res.stdout
    );
  if (!summaryMatch) {
    console.error('[lean-audit] Unexpected output from AxiomAudit:\n' + res.stdout + '\n' + res.stderr);
    process.exit(1);
  }

  const [, modules, thms, defs, opaques, axioms, violCount] = summaryMatch.map(Number);
  if (violCount !== 0 || axioms !== 0 || thms < 34) {
    console.error(
      `[lean-audit] Invalid audit summary: modules=${modules}, thms=${thms}, defs=${defs}, opaques=${opaques}, axioms=${axioms}, violations=${violCount}`
    );
    process.exit(1);
  }

  const userTheoremCount = allDecls.filter((d) => d.kind === 'theorem' || d.kind === 'lemma').length;
  console.log(
    `[lean-audit] OK — Environment audit inspected ${modules} modules (${thms} .thmInfo including ${userTheoremCount} user theorems, ${defs} .defnInfo, ${opaques} .opaqueInfo, ${axioms} .axiomInfo) across ${files.length} .lean files: 0 forbidden constructs, 0 non-standard axioms.`
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
