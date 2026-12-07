import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectTypeScriptSource } from '../../../scripts/check_architecture_ratchets.mjs';
import { scanLeanSource } from '../../../scripts/audit_lean_axioms.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const LEAN_DIR = join(REPO_ROOT, 'formal/lean');

test('Finding #11: AST architecture ratchets catch ALL 9 cold-review bypass snippets and accept compliant code', () => {
  const bypassSnippets: Array<{ name: string; code: string }> = [
    {
      name: '1. Default child_process import + cp.exec()',
      code: "import cp from 'node:child_process';\ncp.exec('id');",
    },
    {
      name: '2. String shell option in spawn',
      code: "import { spawn } from 'node:child_process';\nspawn('ls', [], { shell: '/bin/sh' });",
    },
    {
      name: '3. Shorthand { shell } option in spawn',
      code: "import { spawn } from 'node:child_process';\nconst shell = true;\nspawn('ls', [], { shell });",
    },
    {
      name: '4. Indirect comma-operator eval',
      code: "(0, eval)('1+1');",
    },
    {
      name: '5. Property-access globalThis.eval',
      code: "globalThis.eval('1+1');",
    },
    {
      name: '6. Property-access new globalThis.Function',
      code: "new globalThis.Function('return 1');",
    },
    {
      name: '7. Named jsonwebtoken verify without algorithms',
      code: "import { verify } from 'jsonwebtoken';\nverify('tok', 'sec');",
    },
    {
      name: '8. jwt.verify with algorithms: [none] and empty algorithms',
      code: "import jwt from 'jsonwebtoken';\njwt.verify('tok', 'sec', { algorithms: ['none'] });",
    },
    {
      name: '9a. Parenthesized JSON.parse(...) as Type cast',
      code: "type Msg = { a: string };\nconst m = (JSON.parse('{}')) as Msg;",
    },
    {
      name: '9b. Directly type-annotated JSON.parse(...) variable',
      code: "type Msg = { a: string };\nconst m: Msg = JSON.parse('{}');",
    },
  ];

  for (const snippet of bypassSnippets) {
    const violations = inspectTypeScriptSource('apps/server/src/sample.ts', snippet.code, []);
    assert.ok(
      violations.length > 0,
      `Ratchet FAILED to catch bypass [${snippet.name}]:\n${snippet.code}`
    );
  }

  // Also verify empty algorithms array is rejected
  const emptyAlgViolations = inspectTypeScriptSource(
    'apps/server/src/sample.ts',
    "import jwt from 'jsonwebtoken';\njwt.verify('tok', 'sec', { algorithms: [] });",
    []
  );
  assert.ok(emptyAlgViolations.length > 0);

  // Clean compliant code MUST yield 0 violations
  const cleanCode = `
import { spawn } from 'node:child_process';
import jwt from 'jsonwebtoken';
const raw = '{}';
const parsed: unknown = JSON.parse(raw);
const verified = jwt.verify('tok', 'sec', { algorithms: ['HS256'] });
const proc = spawn('echo', ['ok'], { shell: false });
export { parsed, verified, proc };
`;
  const cleanViolations = inspectTypeScriptSource('apps/server/src/clean.ts', cleanCode, []);
  assert.deepEqual(cleanViolations, []);
});

test('Finding #8: Lean 4 lexer & scanner catch ALL 5 cold-review axiom-auditor bypasses', () => {
  // 1. Interpolated string code execution: s!"{(by sorry : Nat)}"
  const interp = scanLeanSource('def interpSorry : String := s!"{(by sorry : Nat)}"\n', 'interp.lean');
  assert.ok(
    interp.violations.some((v) => v.includes('"sorry"')),
    `Expected interpolated sorry caught, got: ${JSON.stringify(interp.violations)}`
  );

  // 2. Raw string literal with embedded quote does NOT desynchronize scanner
  const rawStr = scanLeanSource(
    'def rawStr : String := r#"quote " inside"#\ntheorem bad : False := sorry\ndef close := "ok"\n',
    'raw.lean'
  );
  assert.ok(
    rawStr.violations.some((v) => v.includes('"sorry"')),
    `Expected sorry after raw string caught, got: ${JSON.stringify(rawStr.violations)}`
  );
  assert.ok(rawStr.declarations.some((d) => d.fullName === 'bad'));

  // 3. Attributed theorem with sorryAx
  const attrThm = scanLeanSource(
    'namespace CcmobileTables\n@[simp] theorem attrHidden : False := sorryAx False false\nend CcmobileTables\n',
    'attr.lean'
  );
  assert.ok(attrThm.violations.some((v) => v.includes('"sorryAx"')));
  assert.ok(attrThm.declarations.some((d) => d.fullName === 'CcmobileTables.attrHidden'));

  // 4. def / admit / ofReduceBool / trustCompiler
  const defProof = scanLeanSource(
    'def defProof : False := sorryAx False false\ndef b := ofReduceBool\ndef c := trustCompiler\ntheorem t : False := by admit\n',
    'def.lean'
  );
  assert.ok(defProof.violations.some((v) => v.includes('"sorryAx"')));
  assert.ok(defProof.violations.some((v) => v.includes('"ofReduceBool"')));
  assert.ok(defProof.violations.some((v) => v.includes('"trustCompiler"')));
  assert.ok(defProof.violations.some((v) => v.includes('"admit"')));

  // 5. section ... end does NOT corrupt enclosing namespace stack
  const sectionTest = scanLeanSource(
    'namespace CcmobileTables\nsection Helper\nend Helper\ntheorem afterSection : True := trivial\nend CcmobileTables\n',
    'section.lean'
  );
  assert.deepEqual(sectionTest.violations, []);
  assert.ok(
    sectionTest.declarations.some((d) => d.fullName === 'CcmobileTables.afterSection'),
    `Expected CcmobileTables.afterSection, got: ${JSON.stringify(sectionTest.declarations)}`
  );
});

test('Finding #8: Lean 4 Environment AxiomAudit metaprogram catches private/attributed/def sorryAx, interpolated sorry, and custom axioms', (t) => {
  const probe = spawnSync('lake', ['--version'], { encoding: 'utf8' });
  const auditBin = join(LEAN_DIR, '.lake/build/bin/axiom-audit');
  if (probe.error || probe.status !== 0 || !existsSync(auditBin)) {
    t.skip('lake or built axiom-audit binary not available yet');
    return;
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'ccm-lean-audit-adv-'));
  try {
    const srcFile = join(tmpDir, 'AdversarialProbe.lean');
    const oleanFile = join(tmpDir, 'AdversarialProbe.olean');
    writeFileSync(
      srcFile,
      [
        'axiom sneakAxiom : False',
        'def interpSorry : String := s!"{(by sorry : Nat)}"',
        '@[simp] theorem attrHidden : False := sorryAx False false',
        'private theorem privHidden : False := sorryAx False false',
        'def defProof : False := sorryAx False false',
        '',
      ].join('\n'),
      'utf8'
    );

    const compile = spawnSync('lake', ['env', 'lean', '-R', tmpDir, srcFile, '-o', oleanFile], {
      cwd: LEAN_DIR,
      encoding: 'utf8',
    });
    assert.equal(compile.status, 0, `Failed to compile adversarial Lean probe: ${compile.stderr}`);

    const auditEnv = { ...process.env };
    const lakeLib = join(LEAN_DIR, '.lake/build/lib');
    auditEnv.LEAN_PATH = [tmpDir, lakeLib, auditEnv.LEAN_PATH || ''].filter(Boolean).join(delimiter);

    const audit = spawnSync(auditBin, ['AdversarialProbe'], {
      cwd: LEAN_DIR,
      env: auditEnv,
      encoding: 'utf8',
    });
    assert.equal(audit.status, 1, `Expected AxiomAudit to reject AdversarialProbe, stdout=${audit.stdout}`);
    assert.ok(audit.stderr.includes('sneakAxiom'), `Missing sneakAxiom in:\n${audit.stderr}`);
    assert.ok(audit.stderr.includes('interpSorry'), `Missing interpSorry in:\n${audit.stderr}`);
    assert.ok(audit.stderr.includes('attrHidden'), `Missing attrHidden in:\n${audit.stderr}`);
    assert.ok(audit.stderr.includes('privHidden'), `Missing privHidden in:\n${audit.stderr}`);
    assert.ok(audit.stderr.includes('defProof'), `Missing defProof in:\n${audit.stderr}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
