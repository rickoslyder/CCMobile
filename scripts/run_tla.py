#!/usr/bin/env python3
"""
Portable TLA+ TLC model checker runner pinned to immutable tla2tools v1.7.4.

JAR resolution order:
  1. $TLA2TOOLS_JAR
  2. $HOME/.local/share/tla/tla2tools-v1.7.4.jar
  3. /usr/local/share/tla/tla2tools-v1.7.4.jar

Verifies exact SHA256 digest before invoking TLC, runs every *_Fixed.cfg
(expecting exit 0 AND 0 dead actions under `-coverage 1`) and every *_Buggy*.cfg
(expecting exit 12 or 13 and the exact target safety invariant violation name,
never TypeOK).
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

EXPECTED_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
ROOT = Path(__file__).resolve().parent.parent
TLA_DIR = ROOT / "formal" / "tla"

MODELS = [
    # Spec 1: ProcessSessionLifecycle
    ("ProcessSessionLifecycle.tla", "ProcessSessionLifecycle_Fixed.cfg", True, None),
    ("ProcessSessionLifecycle.tla", "ProcessSessionLifecycle_BuggyDualSpawn.cfg", False, "NoDualLiveProcesses"),
    ("ProcessSessionLifecycle.tla", "ProcessSessionLifecycle_BuggyStaleTimer.cfg", False, "RunningProcessMatchesLiveOwner"),
    ("ProcessSessionLifecycle.tla", "ProcessSessionLifecycle_BuggyOrphanClose.cfg", False, "NoOrphanProcessWhenClosed"),
    ("ProcessSessionLifecycle.tla", "ProcessSessionLifecycle_BuggyAsyncSlotRace.cfg", False, "NoDualLiveProcesses"),
    ("ProcessSessionLifecycle.tla", "ProcessSessionLifecycle_BuggyShutdownStartRace.cfg", False, "NoOrphanProcessWhenClosed"),
    # Spec 2: WsOfflineQueueSync
    ("WsOfflineQueueSync.tla", "WsOfflineQueueSync_Fixed.cfg", True, None),
    ("WsOfflineQueueSync.tla", "WsOfflineQueueSync_BuggyDuplicateExec.cfg", False, "AtMostOnceExecution"),
    ("WsOfflineQueueSync.tla", "WsOfflineQueueSync_BuggyAsyncIdemRace.cfg", False, "AtMostOnceExecution"),
    ("WsOfflineQueueSync.tla", "WsOfflineQueueSync_BuggyStaleSocket.cfg", False, "LiveAuthedSocketNotCorrupted"),
    ("WsOfflineQueueSync.tla", "WsOfflineQueueSync_BuggyStrandedSending.cfg", False, "NoStrandedSendingWhenDisconnected"),
    ("WsOfflineQueueSync.tla", "WsOfflineQueueSync_BuggyErrorReplayLeak.cfg", False, "ErroredItemSettledFailed"),
]


def resolve_jar() -> Path:
    candidates: list[Path] = []
    env_jar = os.environ.get("TLA2TOOLS_JAR", "").strip()
    if env_jar:
        candidates.append(Path(env_jar))
    home = os.environ.get("HOME", "").strip()
    if home:
        candidates.append(Path(home) / ".local" / "share" / "tla" / "tla2tools-v1.7.4.jar")
    candidates.append(Path("/usr/local/share/tla/tla2tools-v1.7.4.jar"))

    for cand in candidates:
        if cand.is_file():
            return cand

    searched = ", ".join(str(c) for c in candidates)
    print(f"[run_tla] ERROR: Could not locate tla2tools-v1.7.4.jar. Searched: {searched}", file=sys.stderr)
    sys.exit(1)


def verify_sha256(path: Path) -> None:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    digest = h.hexdigest()
    if digest != EXPECTED_SHA256:
        print(
            f"[run_tla] ERROR: SHA256 mismatch for {path}\n  expected: {EXPECTED_SHA256}\n  actual:   {digest}",
            file=sys.stderr,
        )
        sys.exit(1)


def parse_states(output: str) -> tuple[str, str]:
    m = re.search(r"(\d+)\s+states generated,\s+(\d+)\s+distinct states found", output)
    if m:
        return m.group(1), m.group(2)
    return "?", "?"


def parse_action_coverage(output: str) -> tuple[list[tuple[str, int, int]], list[str]]:
    """
    Parse TLC `-coverage 1` action headers:
      `<ActionName line X, col Y to line Z, col W of module Mod>: <distinct>:<total>`
    Returns (all_actions, dead_action_names) where dead means total == 0.
    """
    in_cov = False
    actions: list[tuple[str, int, int]] = []
    dead: list[str] = []
    header_re = re.compile(r"^<([A-Za-z0-9_]+)\s+line\s+\d+,\s+col\s+\d+.*?>:\s*(\d+):(\d+)\s*$")

    for raw_line in output.splitlines():
        line = raw_line.strip()
        if line.startswith("The coverage statistics"):
            in_cov = True
            continue
        if in_cov and line.startswith("End of statistics."):
            break
        if not in_cov:
            continue
        m = header_re.match(line)
        if m:
            name = m.group(1)
            distinct_cnt = int(m.group(2))
            total_cnt = int(m.group(3))
            actions.append((name, distinct_cnt, total_cnt))
            if total_cnt == 0:
                dead.append(name)

    return actions, dead


def run_model(jar: Path, spec_file: str, cfg_file: str, expect_pass: bool, expected_inv: str | None) -> bool:
    spec_path = TLA_DIR / spec_file
    cfg_path = TLA_DIR / cfg_file
    if not spec_path.is_file() or not cfg_path.is_file():
        print(f"[run_tla] ERROR: Missing spec or config: {spec_file} / {cfg_file}", file=sys.stderr)
        return False

    metadir = tempfile.mkdtemp(prefix="tlc-meta-")
    t0 = time.monotonic()
    try:
        cmd = [
            "java",
            "-XX:+UseParallelGC",
            "-cp",
            str(jar),
            "tlc2.TLC",
            "-workers",
            "auto",
            "-cleanup",
            "-metadir",
            metadir,
        ]
        if expect_pass:
            cmd.extend(["-coverage", "1"])
        cmd.extend(["-config", str(cfg_path), str(spec_path)])

        proc = subprocess.run(cmd, cwd=str(TLA_DIR), capture_output=True, text=True)
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        combined = proc.stdout + "\n" + proc.stderr
        gen_states, distinct_states = parse_states(combined)

        if expect_pass:
            if proc.returncode != 0:
                print(f"[FAIL] {cfg_file}: expected exit 0, got {proc.returncode} ({elapsed_ms}ms)", file=sys.stderr)
                print(combined, file=sys.stderr)
                return False

            actions, dead_actions = parse_action_coverage(combined)
            if not actions:
                print(f"[FAIL] {cfg_file}: could not parse TLC -coverage 1 action statistics", file=sys.stderr)
                print(combined, file=sys.stderr)
                return False
            if dead_actions:
                print(
                    f"[FAIL] {cfg_file}: detected {len(dead_actions)} dead action(s) under -coverage 1: {', '.join(dead_actions)}",
                    file=sys.stderr,
                )
                return False

            print(
                f"[PASS] {cfg_file}: exit=0, states={gen_states} generated / {distinct_states} distinct, "
                f"coverage={len(actions)}/{len(actions)} live actions (0 dead) ({elapsed_ms}ms)"
            )
            return True

        # Buggy model: must fail with TLC safety/liveness exit code 12 or 13 and exact target invariant
        if proc.returncode not in (12, 13):
            print(
                f"[FAIL] {cfg_file}: expected TLC violation exit 12/13, got {proc.returncode} ({elapsed_ms}ms)",
                file=sys.stderr,
            )
            print(combined, file=sys.stderr)
            return False

        violated_match = re.search(r"Invariant\s+([A-Za-z0-9_]+)\s+is violated", combined)
        violated_inv = violated_match.group(1) if violated_match else None
        if violated_inv == "TypeOK":
            print(f"[FAIL] {cfg_file}: violated TypeOK instead of target safety invariant {expected_inv}", file=sys.stderr)
            return False
        if expected_inv and violated_inv != expected_inv:
            print(
                f"[FAIL] {cfg_file}: expected violation of {expected_inv}, got {violated_inv}",
                file=sys.stderr,
            )
            print(combined, file=sys.stderr)
            return False

        print(
            f"[PASS] {cfg_file}: exit={proc.returncode}, caught expected invariant {violated_inv}, "
            f"states={gen_states}/{distinct_states} ({elapsed_ms}ms)"
        )
        return True
    finally:
        shutil.rmtree(metadir, ignore_errors=True)
        for trace_file in TLA_DIR.glob("*_TTrace_*"):
            trace_file.unlink(missing_ok=True)


def main() -> int:
    jar = resolve_jar()
    verify_sha256(jar)
    print(f"[run_tla] Using verified tla2tools v1.7.4: {jar}")

    all_ok = True
    fixed_count = sum(1 for _, _, expect_pass, _ in MODELS if expect_pass)
    buggy_count = len(MODELS) - fixed_count

    for spec_file, cfg_file, expect_pass, expected_inv in MODELS:
        ok = run_model(jar, spec_file, cfg_file, expect_pass, expected_inv)
        if not ok:
            all_ok = False

    if not all_ok:
        print("[run_tla] One or more TLA+ verification checks failed.", file=sys.stderr)
        return 1

    print(
        f"[run_tla] OK — All {len(MODELS)} TLA+ models verified "
        f"({fixed_count} Fixed passed with 0 dead actions, {buggy_count} Buggy caught exact target invariants)."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
