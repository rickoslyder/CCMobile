import CcmobileTables.Generated

namespace CcmobileTables

-- ============================================================================
-- 1. Process Lifecycle Invariants (8 Theorems)
-- ============================================================================

theorem process_exited_absorbing :
    ∀ e : ProcessEvent, transitionProcess .exited e = none := by
  intro e; cases e <;> decide

theorem process_failed_absorbing :
    ∀ e : ProcessEvent, transitionProcess .failed e = none := by
  intro e; cases e <;> decide

theorem process_idle_requires_spawn :
    ∀ (e : ProcessEvent) (s' : ProcessState),
      transitionProcess .idle e = some s' → e = .spawn ∧ s' = .starting := by
  intro e s'; cases e <;> cases s' <;> decide

theorem process_no_direct_idle_to_running :
    ∀ e : ProcessEvent, transitionProcess .idle e ≠ some .running := by
  intro e; cases e <;> decide

theorem process_sigkill_requires_interrupting :
    ∀ (s s' : ProcessState),
      transitionProcess s .sigkill = some s' → s = .interrupting ∧ s' = .interrupting := by
  intro s s'; cases s <;> cases s' <;> decide

theorem process_interrupting_reaches_only_interrupting_or_exited :
    ∀ (e : ProcessEvent) (s' : ProcessState),
      transitionProcess .interrupting e = some s' → s' = .interrupting ∨ s' = .exited := by
  intro e s'; cases e <;> cases s' <;> decide

theorem process_input_only_when_running_and_live :
    ∀ s : ProcessState,
      processAcceptsInput s = true → s = .running ∧ processHoldsChild s = true := by
  intro s; cases s <;> decide

theorem process_terminal_holds_no_child :
    ∀ s : ProcessState,
      isProcessTerminal s = true → processHoldsChild s = false := by
  intro s; cases s <;> decide

-- ============================================================================
-- 2. Session Lifecycle Invariants (3 Theorems)
-- ============================================================================

theorem session_closed_absorbing :
    ∀ e : SessionEvent, transitionSession .closed e = none := by
  intro e; cases e <;> decide

theorem session_closing_only_finishes_to_closed :
    ∀ (e : SessionEvent) (s' : SessionState),
      transitionSession .closing e = some s' → e = .close_done ∧ s' = .closed := by
  intro e s'; cases e <;> cases s' <;> decide

theorem session_detach_only_from_attached :
    ∀ (s s' : SessionState),
      transitionSession s .detach_last = some s' → s = .attached ∧ s' = .detached := by
  intro s s'; cases s <;> cases s' <;> decide

-- ============================================================================
-- 3. WebSocket Connection Lifecycle Invariants (4 Theorems)
-- ============================================================================

theorem ws_connected_requires_auth_ok_from_authenticating :
    ∀ (s : WsState) (e : WsEvent),
      transitionWsConnection s e = some .connected → s = .authenticating ∧ e = .auth_ok := by
  intro s e; cases s <;> cases e <;> decide

theorem ws_auth_fail_always_disconnects :
    ∀ (s s' : WsState),
      transitionWsConnection s .auth_fail = some s' → s' = .disconnected := by
  intro s s'; cases s <;> cases s' <;> decide

theorem ws_disconnect_always_disconnects :
    ∀ (s s' : WsState),
      transitionWsConnection s .disconnect = some s' → s' = .disconnected := by
  intro s s'; cases s <;> cases s' <;> decide

theorem ws_authenticated_send_iff_connected :
    ∀ s : WsState, wsCanSendAuthenticated s = true ↔ s = .connected := by
  intro s; cases s <;> decide

-- ============================================================================
-- 4. Offline Queue Item Lifecycle Invariants (4 Theorems)
-- ============================================================================

theorem queue_acked_absorbing :
    ∀ e : QueueItemEvent, transitionQueueItem .acked e = none := by
  intro e; cases e <;> decide

theorem queue_failed_absorbing :
    ∀ e : QueueItemEvent, transitionQueueItem .failed e = none := by
  intro e; cases e <;> decide

theorem queue_ack_only_from_sending :
    ∀ (s s' : QueueItemState),
      transitionQueueItem s .ack = some s' → s = .sending ∧ s' = .acked := by
  intro s s'; cases s <;> cases s' <;> decide

theorem queue_recover_inflight_requeues_sending :
    ∀ (s s' : QueueItemState),
      transitionQueueItem s .recover_inflight = some s' → s = .sending ∧ s' = .queued := by
  intro s s'; cases s <;> cases s' <;> decide

-- ============================================================================
-- 5. Auth Gating & Path-Jail Soundness Invariants (5 Theorems)
-- ============================================================================

theorem all_client_messages_fail_closed_when_unauthenticated :
    ∀ m : ClientMessageType, isMessageAuthorized false m = false := by
  intro m; cases m <;> decide

theorem all_client_messages_allowed_when_authenticated :
    ∀ m : ClientMessageType, isMessageAuthorized true m = true := by
  intro m; cases m <;> decide

theorem all_filesystem_and_git_ops_require_path_jail :
    ∀ m : ClientMessageType,
      (m = .start ∨ m = .read_file ∨ m = .write_file ∨ m = .list_files ∨ m = .git_status ∨ m = .git_diff) →
      messageRequiresPathJail m = true := by
  intro m; cases m <;> decide

theorem path_boundary_allows_only_exact_or_child_with_sep :
    ∀ c : PathBoundaryClass,
      pathBoundaryAllowed c = true ↔ (c = .exact_match ∨ c = .child_with_sep) := by
  intro c; cases c <;> decide

theorem path_boundary_blocks_all_escape_classes :
    pathBoundaryAllowed .sibling_prefix_collision = false ∧
    pathBoundaryAllowed .outside = false ∧
    pathBoundaryAllowed .has_nul = false ∧
    pathBoundaryAllowed .relative_input = false ∧
    pathBoundaryAllowed .unnormalized_segment = false ∧
    pathBoundaryAllowed .symlink_escape = false := by
  decide

-- ============================================================================
-- 6. Inductive Completeness Proofs (10 Theorems)
--    Prove exported `all*` lists exhaust 100% of inductive constructors.
-- ============================================================================

private def decListMem [DecidableEq α] (a : α) : (l : List α) → Decidable (a ∈ l)
  | [] => isFalse (by simp)
  | b :: bs =>
    if h : a = b then
      isTrue (by simp [h])
    else
      match decListMem a bs with
      | isTrue hmem => isTrue (by simp [hmem])
      | isFalse hnot => isFalse (by simp [h, hnot])

local instance [DecidableEq α] (a : α) (l : List α) : Decidable (a ∈ l) :=
  decListMem a l

theorem allProcessStates_complete :
    ∀ x : ProcessState, x ∈ allProcessStates := by
  intro x; cases x <;> decide

theorem allProcessEvents_complete :
    ∀ x : ProcessEvent, x ∈ allProcessEvents := by
  intro x; cases x <;> decide

theorem allSessionStates_complete :
    ∀ x : SessionState, x ∈ allSessionStates := by
  intro x; cases x <;> decide

theorem allSessionEvents_complete :
    ∀ x : SessionEvent, x ∈ allSessionEvents := by
  intro x; cases x <;> decide

theorem allWsStates_complete :
    ∀ x : WsState, x ∈ allWsStates := by
  intro x; cases x <;> decide

theorem allWsEvents_complete :
    ∀ x : WsEvent, x ∈ allWsEvents := by
  intro x; cases x <;> decide

theorem allQueueItemStates_complete :
    ∀ x : QueueItemState, x ∈ allQueueItemStates := by
  intro x; cases x <;> decide

theorem allQueueItemEvents_complete :
    ∀ x : QueueItemEvent, x ∈ allQueueItemEvents := by
  intro x; cases x <;> decide

theorem allClientMessageTypes_complete :
    ∀ x : ClientMessageType, x ∈ allClientMessageTypes := by
  intro x; cases x <;> decide

theorem allPathBoundaryClasses_complete :
    ∀ x : PathBoundaryClass, x ∈ allPathBoundaryClasses := by
  intro x; cases x <;> decide

end CcmobileTables
