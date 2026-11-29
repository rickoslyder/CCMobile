---------------------- MODULE ProcessSessionLifecycle ----------------------
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxGen,
  MaxTurns,
  AllowDualSpawn,
  AllowStaleTimerKill,
  AllowEarlyClose

VARIABLES
  sessionState,
  procState,
  nextGen,
  slotGen,
  liveProcs,
  pendingTimers,
  turns

vars == <<sessionState, procState, nextGen, slotGen, liveProcs, pendingTimers, turns>>

SessionStates == {"detached", "attached", "closing", "closed"}
ProcStates == {"idle", "starting", "running", "interrupting", "exited", "failed"}

TypeOK ==
  /\ sessionState \in SessionStates
  /\ procState \in ProcStates
  /\ nextGen \in 0..MaxGen
  /\ slotGen \in 0..MaxGen
  /\ liveProcs \subseteq (1..MaxGen)
  /\ pendingTimers \subseteq (1..MaxGen)
  /\ turns \in 0..MaxTurns

Init ==
  /\ sessionState = "detached"
  /\ procState = "idle"
  /\ nextGen = 0
  /\ slotGen = 0
  /\ liveProcs = {}
  /\ pendingTimers = {}
  /\ turns = 0

\* Client attaches/subscribes to session
AttachClient ==
  /\ sessionState \in {"detached", "attached"}
  /\ sessionState' = "attached"
  /\ UNCHANGED <<procState, nextGen, slotGen, liveProcs, pendingTimers, turns>>

\* Last client detaches while session remains open
DetachLastClient ==
  /\ sessionState = "attached"
  /\ sessionState' = "detached"
  /\ UNCHANGED <<procState, nextGen, slotGen, liveProcs, pendingTimers, turns>>

\* Single-owner spawn (BuggyDualSpawn skips liveProcs = {} check and overwrites slot)
StartProcess ==
  /\ sessionState \in {"detached", "attached"}
  /\ nextGen < MaxGen
  /\ IF AllowDualSpawn
       THEN procState \in {"idle", "running", "exited", "failed"}
       ELSE /\ procState \in {"idle", "exited", "failed"}
            /\ liveProcs = {}
  /\ LET g == nextGen + 1 IN
     /\ nextGen' = g
     /\ slotGen' = g
     /\ procState' = "starting"
     /\ liveProcs' = liveProcs \cup {g}
     /\ UNCHANGED <<sessionState, pendingTimers, turns>>

\* Child process finishes OS spawn handshake (starting -> running)
SpawnComplete ==
  /\ procState = "starting"
  /\ slotGen \in liveProcs
  /\ procState' = "running"
  /\ UNCHANGED <<sessionState, nextGen, slotGen, liveProcs, pendingTimers, turns>>

\* Child fails during spawn (starting -> failed, reaped cleanly)
SpawnFailed ==
  /\ procState = "starting"
  /\ slotGen \in liveProcs
  /\ procState' = "failed"
  /\ liveProcs' = liveProcs \ {slotGen}
  /\ pendingTimers' = pendingTimers \ {slotGen}
  /\ slotGen' = 0
  /\ UNCHANGED <<sessionState, nextGen, turns>>

\* Attached client submits a bounded prompt turn to a running process
SubmitPromptTurn ==
  /\ sessionState = "attached"
  /\ procState = "running"
  /\ slotGen \in liveProcs
  /\ turns < MaxTurns
  /\ turns' = turns + 1
  /\ UNCHANGED <<sessionState, procState, nextGen, slotGen, liveProcs, pendingTimers>>

\* Stop / interrupt active process (arms generation-tagged SIGTERM/SIGKILL timer)
InterruptProcess ==
  /\ procState \in {"starting", "running"}
  /\ slotGen \in liveProcs
  /\ procState' = "interrupting"
  /\ pendingTimers' = pendingTimers \cup {slotGen}
  /\ UNCHANGED <<sessionState, nextGen, slotGen, liveProcs, turns>>

\* SIGTERM/SIGKILL escalation timer fires:
\*   - Fixed: fires ONLY for t = slotGen while interrupting, reaping child cleanly.
\*   - BuggyStaleTimer: fires for stale t # slotGen too, killing active running child!
FireEscalationTimer ==
  /\ \E t \in pendingTimers :
       IF t = slotGen /\ procState = "interrupting" /\ slotGen \in liveProcs
         THEN /\ liveProcs' = liveProcs \ {slotGen}
              /\ pendingTimers' = pendingTimers \ {t}
              /\ procState' = "exited"
              /\ slotGen' = 0
              /\ UNCHANGED <<sessionState, nextGen, turns>>
         ELSE /\ AllowStaleTimerKill
              /\ t # slotGen
              /\ pendingTimers' = pendingTimers \ {t}
              /\ IF slotGen \in liveProcs /\ procState \in {"starting", "running"}
                   THEN liveProcs' = liveProcs \ {slotGen}
                   ELSE UNCHANGED liveProcs
              /\ UNCHANGED <<sessionState, procState, nextGen, slotGen, turns>>

\* Child process exits naturally or after SIGTERM
ChildExits ==
  /\ \E g \in liveProcs :
       /\ liveProcs' = liveProcs \ {g}
       /\ IF AllowStaleTimerKill
            THEN UNCHANGED pendingTimers  \* Bug: forgets to clear escalation timers on exit
            ELSE pendingTimers' = pendingTimers \ {g}
       /\ IF g = slotGen
            THEN /\ procState' = "exited"
                 /\ slotGen' = 0
            ELSE UNCHANGED <<procState, slotGen>>
       /\ UNCHANGED <<sessionState, nextGen, turns>>

\* Request session close (triggers interrupt if process is still live)
RequestSessionClose ==
  /\ sessionState \in {"detached", "attached"}
  /\ sessionState' = "closing"
  /\ IF procState \in {"starting", "running"} /\ slotGen \in liveProcs
       THEN /\ procState' = "interrupting"
            /\ pendingTimers' = pendingTimers \cup {slotGen}
       ELSE UNCHANGED <<procState, pendingTimers>>
  /\ UNCHANGED <<nextGen, slotGen, liveProcs, turns>>

\* Complete session close (Fixed: waits for all liveProcs and timers to drain; Buggy: closes early)
CompleteSessionClose ==
  /\ sessionState = "closing"
  /\ IF AllowEarlyClose
       THEN TRUE
       ELSE /\ liveProcs = {}
            /\ pendingTimers = {}
  /\ sessionState' = "closed"
  /\ UNCHANGED <<procState, nextGen, slotGen, liveProcs, pendingTimers, turns>>

\* Stutter once terminal closed (no spurious deadlock report in TLC)
TerminalStutter ==
  /\ sessionState = "closed"
  /\ UNCHANGED vars

Next ==
  \/ AttachClient
  \/ DetachLastClient
  \/ StartProcess
  \/ SpawnComplete
  \/ SpawnFailed
  \/ SubmitPromptTurn
  \/ InterruptProcess
  \/ FireEscalationTimer
  \/ ChildExits
  \/ RequestSessionClose
  \/ CompleteSessionClose
  \/ TerminalStutter

Spec == Init /\ [][Next]_vars

\* ============================================================================
\* Safety Invariants (purely over real system state — zero ghost flags)
\* ============================================================================

NoDualLiveProcesses ==
  Cardinality(liveProcs) <= 1

NoOrphanProcessWhenClosed ==
  (sessionState = "closed") => (liveProcs = {})

RunningProcessMatchesLiveOwner ==
  (procState \in {"starting", "running", "interrupting"}) =>
    (slotGen \in liveProcs)

NoLeakedTimersWhenClosed ==
  (sessionState = "closed") => (pendingTimers = {})

BoundedTurnProgress ==
  turns <= MaxTurns

=============================================================================
