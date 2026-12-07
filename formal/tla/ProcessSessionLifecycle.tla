---------------------- MODULE ProcessSessionLifecycle ----------------------
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxGen,
  MaxTurns,
  AllowDualSpawn,
  AllowStaleTimerKill,
  AllowEarlyClose,
  AllowAsyncSlotRace,
  AllowShutdownStartRace

VARIABLES
  sessionState,
  procState,
  nextGen,
  slotGen,
  pendingStarts,
  liveProcs,
  pendingTimers,
  turns

vars == <<sessionState, procState, nextGen, slotGen, pendingStarts,
          liveProcs, pendingTimers, turns>>

SessionStates == {"detached", "attached", "closing", "closed"}
ProcStates == {"idle", "starting", "running", "interrupting", "exited", "failed"}

TypeOK ==
  /\ sessionState \in SessionStates
  /\ procState \in ProcStates
  /\ nextGen \in 0..MaxGen
  /\ slotGen \in 0..MaxGen
  /\ pendingStarts \in 0..2
  /\ liveProcs \subseteq (1..MaxGen)
  /\ pendingTimers \subseteq (1..MaxGen)
  /\ turns \in 0..MaxTurns

Init ==
  /\ sessionState = "detached"
  /\ procState = "idle"
  /\ nextGen = 0
  /\ slotGen = 0
  /\ pendingStarts = 0
  /\ liveProcs = {}
  /\ pendingTimers = {}
  /\ turns = 0

\* Client attaches/subscribes to session
AttachClient ==
  /\ sessionState \in {"detached", "attached"}
  /\ sessionState' = "attached"
  /\ UNCHANGED <<procState, nextGen, slotGen, pendingStarts, liveProcs, pendingTimers, turns>>

\* Last client detaches while session remains open
DetachLastClient ==
  /\ sessionState = "attached"
  /\ sessionState' = "detached"
  /\ UNCHANGED <<procState, nextGen, slotGen, pendingStarts, liveProcs, pendingTimers, turns>>

\* Step 1 of async startSession (before resolveExistingPath / stat awaits):
\*   - Fixed: synchronously reserves slot (pendingStarts = 0 /\ liveProcs = {})
\*   - BuggyAsyncSlotRace: skips synchronous pendingStarts reservation (Finding #4.1)
\*   - BuggyDualSpawn: skips liveProcs = {} guard while process is running
BeginStart ==
  /\ sessionState \in {"detached", "attached"}
  /\ nextGen + pendingStarts < MaxGen
  /\ pendingStarts < 2
  /\ IF AllowDualSpawn
       THEN procState \in {"idle", "running", "exited", "failed"}
       ELSE /\ procState \in {"idle", "exited", "failed"}
            /\ liveProcs = {}
  /\ IF (~AllowAsyncSlotRace) /\ (~AllowDualSpawn)
       THEN pendingStarts = 0
       ELSE TRUE
  /\ pendingStarts' = pendingStarts + 1
  /\ UNCHANGED <<sessionState, procState, nextGen, slotGen, liveProcs, pendingTimers, turns>>

\* Step 2 of async startSession (after filesystem awaits, invoking spawn):
\*   - Fixed: re-checks sessionState is not closing/closed before spawning
\*   - BuggyShutdownStartRace: ignores shuttingDown flag and spawns orphan after close (Finding #4.2)
FinishStart ==
  /\ pendingStarts > 0
  /\ nextGen < MaxGen
  /\ IF AllowShutdownStartRace
       THEN TRUE
       ELSE sessionState \in {"detached", "attached"}
  /\ LET g == nextGen + 1 IN
     /\ nextGen' = g
     /\ slotGen' = g
     /\ procState' = "starting"
     /\ liveProcs' = liveProcs \cup {g}
     /\ pendingStarts' = pendingStarts - 1
     /\ UNCHANGED <<sessionState, pendingTimers, turns>>

\* Fixed post-await shutdown check: rolls back reserved slot without spawning
AbortStartOnShutdown ==
  /\ ~AllowShutdownStartRace
  /\ pendingStarts > 0
  /\ sessionState \in {"closing", "closed"}
  /\ pendingStarts' = pendingStarts - 1
  /\ UNCHANGED <<sessionState, procState, nextGen, slotGen, liveProcs, pendingTimers, turns>>

\* Child process finishes OS spawn handshake (starting -> running)
SpawnComplete ==
  /\ procState = "starting"
  /\ slotGen \in liveProcs
  /\ procState' = "running"
  /\ UNCHANGED <<sessionState, nextGen, slotGen, pendingStarts, liveProcs, pendingTimers, turns>>

\* Child fails during spawn (starting -> failed, reaped cleanly)
SpawnFailed ==
  /\ procState = "starting"
  /\ slotGen \in liveProcs
  /\ procState' = "failed"
  /\ liveProcs' = liveProcs \ {slotGen}
  /\ pendingTimers' = pendingTimers \ {slotGen}
  /\ slotGen' = 0
  /\ UNCHANGED <<sessionState, nextGen, pendingStarts, turns>>

\* Attached client submits a bounded prompt turn to a running process
SubmitPromptTurn ==
  /\ sessionState = "attached"
  /\ procState = "running"
  /\ slotGen \in liveProcs
  /\ turns < MaxTurns
  /\ turns' = turns + 1
  /\ UNCHANGED <<sessionState, procState, nextGen, slotGen, pendingStarts, liveProcs, pendingTimers>>

\* Stop / interrupt active process (arms generation-tagged SIGTERM/SIGKILL timer)
InterruptProcess ==
  /\ procState \in {"starting", "running"}
  /\ slotGen \in liveProcs
  /\ procState' = "interrupting"
  /\ pendingTimers' = pendingTimers \cup {slotGen}
  /\ UNCHANGED <<sessionState, nextGen, slotGen, pendingStarts, liveProcs, turns>>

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
              /\ UNCHANGED <<sessionState, nextGen, pendingStarts, turns>>
         ELSE /\ AllowStaleTimerKill
              /\ t # slotGen
              /\ pendingTimers' = pendingTimers \ {t}
              /\ IF slotGen \in liveProcs /\ procState \in {"starting", "running"}
                   THEN liveProcs' = liveProcs \ {slotGen}
                   ELSE UNCHANGED liveProcs
              /\ UNCHANGED <<sessionState, procState, nextGen, slotGen, pendingStarts, turns>>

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
       /\ UNCHANGED <<sessionState, nextGen, pendingStarts, turns>>

\* Request session close / cleanup() (triggers interrupt if process is still live)
RequestSessionClose ==
  /\ sessionState \in {"detached", "attached"}
  /\ sessionState' = "closing"
  /\ IF procState \in {"starting", "running"} /\ slotGen \in liveProcs
       THEN /\ procState' = "interrupting"
            /\ pendingTimers' = pendingTimers \cup {slotGen}
       ELSE UNCHANGED <<procState, pendingTimers>>
  /\ UNCHANGED <<nextGen, slotGen, pendingStarts, liveProcs, turns>>

\* Complete session close / cleanup():
\*   - Fixed: awaits all in-flight starts (pendingStarts = 0), liveProcs = {}, pendingTimers = {}
\*   - BuggyOrphanClose: closes while liveProcs # {}
\*   - BuggyShutdownStartRace: closes without awaiting pendingStarts = 0
CompleteSessionClose ==
  /\ sessionState = "closing"
  /\ IF AllowEarlyClose
       THEN TRUE
       ELSE /\ liveProcs = {}
            /\ pendingTimers = {}
            /\ IF AllowShutdownStartRace THEN TRUE ELSE pendingStarts = 0
  /\ sessionState' = "closed"
  /\ UNCHANGED <<procState, nextGen, slotGen, pendingStarts, liveProcs, pendingTimers, turns>>

\* Stutter once terminal closed (no spurious deadlock report in TLC)
TerminalStutter ==
  /\ sessionState = "closed"
  /\ pendingStarts = 0
  /\ UNCHANGED vars

Next ==
  \/ AttachClient
  \/ DetachLastClient
  \/ BeginStart
  \/ FinishStart
  \/ AbortStartOnShutdown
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
