import Lean

open Lean

private def allowedStandardAxioms : List Name :=
  [``propext, ``Classical.choice, ``Quot.sound]

private def isCompilerIrStage (declName : Name) : Bool :=
  match declName with
  | .str _ "_cstage1" => true
  | .str _ "_cstage2" => true
  | _ => false

private def isAllowedAxiom (declName : Name) (ax : Name) : Bool :=
  allowedStandardAxioms.contains ax ||
  (isCompilerIrStage declName && (ax == `lcProof || ax == `lcUnreachable))

private def isTargetModule (roots : List Name) (modName : Name) : Bool :=
  roots.any fun root => modName == root || modName.getRoot == root

private def collectDepsFor (env : Environment) (declName : Name) : Array Name :=
  let (_, st) := (CollectAxioms.collect declName).run env {}
  st.axioms

def main (args : List String) : IO UInt32 := do
  initSearchPath (← findSysroot)
  let rootNames : List Name :=
    if args.isEmpty then [`CcmobileTables]
    else args.map String.toName

  let imports : Array Import := rootNames.toArray.map fun m => { module := m }
  let env ← importModules imports {}

  let mut targetModIndices : Std.HashSet Nat := {}
  let modNames := env.header.moduleNames
  for idx in [:modNames.size] do
    let modName := modNames[idx]!
    if isTargetModule rootNames modName then
      targetModIndices := targetModIndices.insert idx

  if targetModIndices.isEmpty then
    IO.eprintln s!"[AxiomAudit] ERROR: No target modules loaded for {rootNames}"
    return 1

  let mut thmCount : Nat := 0
  let mut defCount : Nat := 0
  let mut opaqueCount : Nat := 0
  let mut axiomDeclCount : Nat := 0
  let mut violations : Array String := #[]

  for (name, info) in env.constants.map₁.toList do
    match env.getModuleIdxFor? name with
    | none => pure ()
    | some modIdx =>
      if targetModIndices.contains modIdx.toNat then
        match info with
        | .axiomInfo _ =>
          axiomDeclCount := axiomDeclCount + 1
          violations := violations.push s!"{name}: user-declared custom axiom is forbidden"
        | .thmInfo _ =>
          thmCount := thmCount + 1
          let deps := collectDepsFor env name
          let bad := deps.filter (fun ax => !isAllowedAxiom name ax)
          if !bad.isEmpty then
            violations := violations.push s!"{name} (theorem): non-standard dependencies {bad.toList}"
        | .defnInfo _ =>
          defCount := defCount + 1
          let deps := collectDepsFor env name
          let bad := deps.filter (fun ax => !isAllowedAxiom name ax)
          if !bad.isEmpty then
            violations := violations.push s!"{name} (def): non-standard dependencies {bad.toList}"
        | .opaqueInfo _ =>
          opaqueCount := opaqueCount + 1
          let deps := collectDepsFor env name
          let bad := deps.filter (fun ax => !isAllowedAxiom name ax)
          if !bad.isEmpty then
            violations := violations.push s!"{name} (opaque): non-standard dependencies {bad.toList}"
        | _ => pure ()

  if thmCount == 0 then
    IO.eprintln "[AxiomAudit] ERROR: Zero theorems audited in target modules!"
    return 1

  if !violations.isEmpty then
    IO.eprintln s!"[AxiomAudit] FAILED with {violations.size} violation(s):"
    for v in violations do
      IO.eprintln s!"  - {v}"
    return 1

  IO.println s!"AUDITED_MODULES={targetModIndices.size} AUDITED_THMS={thmCount} AUDITED_DEFS={defCount} AUDITED_OPAQUES={opaqueCount} AUDITED_AXIOMS={axiomDeclCount} VIOLATIONS=0"
  return 0
