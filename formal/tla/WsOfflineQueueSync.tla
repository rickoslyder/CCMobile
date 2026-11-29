----------------------- MODULE WsOfflineQueueSync -----------------------
EXTENDS Integers, FiniteSets

CONSTANTS
  Keys,
  MaxGen,
  AllowStaleSocketClose,
  SkipServerDedupe,
  DropInFlightOnDisconnect,
  AllowAsyncIdemRace,
  AllowErrorReplayLeak

VARIABLES
  wsState,
  activeGen,
  liveSockets,
  closingSockets,
  authedSockets,
  itemState,
  wireToServer,
  serverInFlight,
  wireAcks,
  wireErrors,
  serverSeen,
  clientSawError,
  execCount

vars == <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
          itemState, wireToServer, serverInFlight, wireAcks, wireErrors,
          serverSeen, clientSawError, execCount>>

WsStates == {"disconnected", "connecting", "authenticating", "connected", "reconnecting"}
ItemStates == {"queued", "sending", "acked", "failed"}

TypeOK ==
  /\ wsState \in WsStates
  /\ activeGen \in 0..MaxGen
  /\ liveSockets \subseteq (1..MaxGen)
  /\ closingSockets \subseteq (1..MaxGen)
  /\ authedSockets \subseteq (1..MaxGen)
  /\ itemState \in [Keys -> ItemStates]
  /\ wireToServer \subseteq (Keys \X (1..MaxGen))
  /\ serverInFlight \subseteq (Keys \X (1..MaxGen))
  /\ wireAcks \subseteq (Keys \X (1..MaxGen))
  /\ wireErrors \subseteq (Keys \X (1..MaxGen))
  /\ serverSeen \subseteq Keys
  /\ clientSawError \subseteq Keys
  /\ execCount \in [Keys -> 0..2]

RecoverInFlight(st) ==
  [k \in Keys |-> IF st[k] = "sending" THEN "queued" ELSE st[k]]

Init ==
  /\ wsState = "disconnected"
  /\ activeGen = 0
  /\ liveSockets = {}
  /\ closingSockets = {}
  /\ authedSockets = {}
  /\ itemState = [k \in Keys |-> "queued"]
  /\ wireToServer = {}
  /\ serverInFlight = {}
  /\ wireAcks = {}
  /\ wireErrors = {}
  /\ serverSeen = {}
  /\ clientSawError = {}
  /\ execCount = [k \in Keys |-> 0]

\* Start a new WebSocket connection (monotonic generation increment)
BeginConnect ==
  /\ wsState \in {"disconnected", "reconnecting"}
  /\ activeGen < MaxGen
  /\ LET g == activeGen + 1 IN
     /\ activeGen' = g
     /\ wsState' = "connecting"
     /\ liveSockets' = liveSockets \cup {g}
     /\ UNCHANGED <<closingSockets, authedSockets, itemState, wireToServer,
                    serverInFlight, wireAcks, wireErrors, serverSeen, clientSawError, execCount>>

\* Client initiates a replacement connection while prior socket's async onclose is still pending
ReplaceSocket ==
  /\ wsState = "connected"
  /\ activeGen \in liveSockets
  /\ activeGen < MaxGen
  /\ LET oldG == activeGen
         newG == activeGen + 1 IN
     /\ activeGen' = newG
     /\ wsState' = "connecting"
     /\ liveSockets' = (liveSockets \ {oldG}) \cup {newG}
     /\ closingSockets' = closingSockets \cup {oldG}
     /\ itemState' = IF DropInFlightOnDisconnect THEN itemState ELSE RecoverInFlight(itemState)
     /\ UNCHANGED <<authedSockets, wireToServer, serverInFlight, wireAcks,
                    wireErrors, serverSeen, clientSawError, execCount>>

\* TCP/WS open -> authenticating
SocketOpen ==
  /\ wsState = "connecting"
  /\ activeGen \in liveSockets
  /\ wsState' = "authenticating"
  /\ UNCHANGED <<activeGen, liveSockets, closingSockets, authedSockets, itemState,
                 wireToServer, serverInFlight, wireAcks, wireErrors, serverSeen, clientSawError, execCount>>

\* Server completes auth handshake and emits "connected"
ServerAuthOk ==
  /\ wsState = "authenticating"
  /\ activeGen \in liveSockets
  /\ wsState' = "connected"
  /\ authedSockets' = authedSockets \cup {activeGen}
  /\ UNCHANGED <<activeGen, liveSockets, closingSockets, itemState, wireToServer,
                 serverInFlight, wireAcks, wireErrors, serverSeen, clientSawError, execCount>>

\* Client dispatches a queued item over the active authenticated connection
DispatchQueuedItem ==
  /\ wsState = "connected"
  /\ activeGen \in authedSockets
  /\ activeGen \in liveSockets
  /\ \E k \in Keys :
       /\ itemState[k] = "queued"
       /\ itemState' = [itemState EXCEPT ![k] = "sending"]
       /\ wireToServer' = wireToServer \cup {<<k, activeGen>>}
       /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                      serverInFlight, wireAcks, wireErrors, serverSeen, clientSawError, execCount>>

\* Step 1 of two-step async server handler (IdempotencyStore.begin):
\*   - Cache hit (k \in serverSeen): immediately emits duplicate ack without re-executing
\*   - Fixed (~AllowAsyncIdemRace): blocks concurrent execution while k is already in serverInFlight
\*   - BuggyAsyncIdemRace: enters async handler without synchronous reservation (Finding #3)
ServerBeginPrompt ==
  /\ \E msg \in wireToServer :
       LET k == msg[1]
           g == msg[2] IN
       IF (~SkipServerDedupe) /\ (k \in serverSeen)
         THEN /\ wireToServer' = wireToServer \ {msg}
              /\ wireAcks' = IF g \in liveSockets THEN wireAcks \cup {<<k, g>>} ELSE wireAcks
              /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                             itemState, serverInFlight, wireErrors, serverSeen, clientSawError, execCount>>
         ELSE /\ IF (~SkipServerDedupe) /\ (~AllowAsyncIdemRace)
                   THEN \A g2 \in 1..MaxGen : <<k, g2>> \notin serverInFlight
                   ELSE TRUE
              /\ wireToServer' = wireToServer \ {msg}
              /\ serverInFlight' = serverInFlight \cup {msg}
              /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                             itemState, wireAcks, wireErrors, serverSeen, clientSawError, execCount>>

\* Step 2a: Async handler succeeds and commits idempotency key (IdempotencyStore.commit)
ServerCommitPrompt ==
  /\ \E h \in serverInFlight :
       LET k == h[1]
           g == h[2] IN
       /\ execCount[k] < 2
       /\ serverInFlight' = serverInFlight \ {h}
       /\ execCount' = [execCount EXCEPT ![k] = @ + 1]
       /\ serverSeen' = serverSeen \cup {k}
       /\ wireAcks' = IF g \in liveSockets THEN wireAcks \cup {<<k, g>>} ELSE wireAcks
       /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                      itemState, wireToServer, wireErrors, clientSawError>>

\* Step 2b: Async handler fails validation/auto-resume and aborts reservation (IdempotencyStore.abort)
\* Emits { type: "error", idempotencyKey: k } without marking k seen or executing
ServerAbortPrompt ==
  /\ \E h \in serverInFlight :
       LET k == h[1]
           g == h[2] IN
       /\ k \notin serverSeen
       /\ execCount[k] = 0
       /\ serverInFlight' = serverInFlight \ {h}
       /\ wireErrors' = IF g \in liveSockets THEN wireErrors \cup {<<k, g>>} ELSE wireErrors
       /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                      itemState, wireToServer, wireAcks, serverSeen, clientSawError, execCount>>

\* Client receives ack for key k on the active socket generation
ClientReceiveAck ==
  /\ wsState = "connected"
  /\ \E ack \in wireAcks :
       LET k == ack[1]
           g == ack[2] IN
       /\ wireAcks' = wireAcks \ {ack}
       /\ IF g = activeGen /\ itemState[k] = "sending"
            THEN itemState' = [itemState EXCEPT ![k] = "acked"]
            ELSE UNCHANGED itemState
       /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                      wireToServer, serverInFlight, wireErrors, serverSeen, clientSawError, execCount>>

\* Client receives server error for key k on the active socket generation:
\*   - Fixed: transitions itemState[k] -> "failed" (removed from queue, no replay)
\*   - BuggyErrorReplayLeak: ignores error, leaving item stuck in "sending" (Finding #9)
ClientReceiveError ==
  /\ wsState = "connected"
  /\ \E err \in wireErrors :
       LET k == err[1]
           g == err[2] IN
       /\ wireErrors' = wireErrors \ {err}
       /\ IF g = activeGen /\ itemState[k] = "sending"
            THEN /\ clientSawError' = clientSawError \cup {k}
                 /\ itemState' = IF AllowErrorReplayLeak
                                   THEN itemState
                                   ELSE [itemState EXCEPT ![k] = "failed"]
            ELSE UNCHANGED <<itemState, clientSawError>>
       /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                      wireToServer, serverInFlight, wireAcks, serverSeen, execCount>>

\* Active socket drops unexpectedly (e.g. mobile network switch)
ActiveSocketDrops ==
  /\ wsState \in {"connecting", "authenticating", "connected"}
  /\ activeGen \in liveSockets
  /\ liveSockets' = liveSockets \ {activeGen}
  /\ wsState' = "reconnecting"
  /\ itemState' = IF DropInFlightOnDisconnect THEN itemState ELSE RecoverInFlight(itemState)
  /\ UNCHANGED <<activeGen, closingSockets, authedSockets, wireToServer, serverInFlight,
                 wireAcks, wireErrors, serverSeen, clientSawError, execCount>>

\* Async onclose event arrives from an older replaced socket generation
StaleSocketOnClose ==
  /\ \E g \in closingSockets :
       /\ closingSockets' = closingSockets \ {g}
       /\ IF AllowStaleSocketClose
            THEN wsState' = "reconnecting"  \* Bug: stale close clobbers active connection state
            ELSE UNCHANGED wsState          \* Fixed: generation guard drops stale callback
       /\ UNCHANGED <<activeGen, liveSockets, authedSockets, itemState, wireToServer,
                      serverInFlight, wireAcks, wireErrors, serverSeen, clientSawError, execCount>>

\* Reconnect budget exhausted (mirrors maxReconnectAttempts in WsClientController)
ExhaustReconnects ==
  /\ wsState = "reconnecting"
  /\ activeGen = MaxGen
  /\ liveSockets = {}
  /\ wsState' = "disconnected"
  /\ UNCHANGED <<activeGen, liveSockets, closingSockets, authedSockets, itemState,
                 wireToServer, serverInFlight, wireAcks, wireErrors, serverSeen, clientSawError, execCount>>

\* Drop undeliverable wire messages for closed sockets
DropDeadWireMessage ==
  \/ /\ \E msg \in wireToServer :
          /\ msg[2] \notin liveSockets
          /\ wireToServer' = wireToServer \ {msg}
          /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                         itemState, serverInFlight, wireAcks, wireErrors, serverSeen, clientSawError, execCount>>
  \/ /\ \E ack \in wireAcks :
          /\ ack[2] \notin liveSockets
          /\ wireAcks' = wireAcks \ {ack}
          /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                         itemState, wireToServer, serverInFlight, wireErrors, serverSeen, clientSawError, execCount>>
  \/ /\ \E err \in wireErrors :
          /\ err[2] \notin liveSockets
          /\ wireErrors' = wireErrors \ {err}
          /\ UNCHANGED <<wsState, activeGen, liveSockets, closingSockets, authedSockets,
                         itemState, wireToServer, serverInFlight, wireAcks, serverSeen, clientSawError, execCount>>

\* Stutter once terminal settled or reconnects exhausted (no spurious finite-bound deadlock)
TerminalStutter ==
  /\ closingSockets = {}
  /\ wireToServer = {}
  /\ serverInFlight = {}
  /\ wireAcks = {}
  /\ wireErrors = {}
  /\ \/ (\A k \in Keys : itemState[k] \in {"acked", "failed"})
     \/ (wsState = "disconnected" /\ activeGen = MaxGen)
     \/ (AllowStaleSocketClose /\ wsState = "reconnecting" /\ activeGen = MaxGen)
  /\ UNCHANGED vars

Next ==
  \/ BeginConnect
  \/ ReplaceSocket
  \/ SocketOpen
  \/ ServerAuthOk
  \/ DispatchQueuedItem
  \/ ServerBeginPrompt
  \/ ServerCommitPrompt
  \/ ServerAbortPrompt
  \/ ClientReceiveAck
  \/ ClientReceiveError
  \/ ActiveSocketDrops
  \/ StaleSocketOnClose
  \/ ExhaustReconnects
  \/ DropDeadWireMessage
  \/ TerminalStutter

Spec == Init /\ [][Next]_vars

\* ============================================================================
\* Safety Invariants (purely over real system state — zero ghost flags)
\* ============================================================================

AtMostOnceExecution ==
  \A k \in Keys : execCount[k] <= 1

LiveAuthedSocketNotCorrupted ==
  (activeGen \in authedSockets /\ activeGen \in liveSockets) =>
    (wsState = "connected")

NoStrandedSendingWhenDisconnected ==
  (wsState # "connected") =>
    (\A k \in Keys : itemState[k] # "sending")

AckedMeansExecutedOnce ==
  \A k \in Keys : (itemState[k] = "acked") => (execCount[k] = 1)

ErroredItemSettledFailed ==
  \A k \in clientSawError : itemState[k] = "failed"

=============================================================================
