/-
  ThumbGate Gate Core — Machine-Checked Lean 4 Formal Proof

  A self-contained formal model of ThumbGate's pre-action gate engine invariants:
  1. Wrapper stripping (`sudo`, `env`, `nohup`, `time`) is invariant under arbitrary
     wrapper prefixes (`strip_wrap`) and idempotent (`strip_idempotent`).
  2. Catastrophic commands (`rm -rf /`, `git push --force`, `curl -d @.env`) stay
     denied no matter how many wrapper tokens are prepended (`deny_wrapper_invariant`).
  3. Hard catastrophic denies strictly dominate user `thumbs_up` allowlists
     (`deny_dominates_thumbs_up`), ensuring self-improving positive reinforcement
     can never weaken fail-closed catastrophic protection.

  Zero `sorry`, zero custom axioms. Verify with:
    lean tests/proofs/gate-core/GateCore.lean
-/

namespace ThumbGate.GateCore

inductive Tok where
  | sudo
  | env
  | nohup
  | time
  | rm
  | rf
  | root
  | git
  | push
  | force
  | curl
  | dotenv
  | other (n : Nat)
  deriving DecidableEq, Repr

inductive Decision where
  | allow
  | deny
  deriving DecidableEq, Repr

def isWrapper : Tok → Bool
  | .sudo  => true
  | .env   => true
  | .nohup => true
  | .time  => true
  | _      => false

def strip : List Tok → List Tok
  | [] => []
  | t :: ts => if isWrapper t then strip ts else t :: ts

def deny (cmd : List Tok) : Bool :=
  match strip cmd with
  | .rm :: args   => args.contains .rf && args.contains .root
  | .git :: args  => args.contains .push && args.contains .force
  | .curl :: args => args.contains .dotenv
  | _             => false

/-- Evaluate a command with a learned `thumbs_up` allowlist: hard denies always win. -/
def evaluateWithThumbsUp (thumbsUpAllow : List Tok → Bool) (cmd : List Tok) : Decision :=
  if deny cmd then .deny
  else if thumbsUpAllow (strip cmd) then .allow
  else .allow

/-- Every token in a wrapper prefix satisfies `isWrapper`. -/
def allWrappers (ws : List Tok) : Prop :=
  ∀ w ∈ ws, isWrapper w = true

theorem strip_wrap (ws cmd : List Tok) (h : allWrappers ws) :
    strip (ws ++ cmd) = strip cmd := by
  induction ws with
  | nil => rfl
  | cons w ws ih =>
    have hw : isWrapper w = true := h w (List.mem_cons_self ..)
    have hws : allWrappers ws := fun x hx => h x (List.mem_cons_of_mem w hx)
    simp [strip, hw, ih hws]

theorem strip_idempotent (cmd : List Tok) :
    strip (strip cmd) = strip cmd := by
  induction cmd with
  | nil => rfl
  | cons t ts ih =>
    cases h : isWrapper t with
    | true =>
      simp [strip, h, ih]
    | false =>
      simp [strip, h]

/-- Headline invariant 1: prepending any wrapper sequence never bypasses a catastrophic deny. -/
theorem deny_wrapper_invariant (ws cmd : List Tok) (h : allWrappers ws) :
    deny (ws ++ cmd) = deny cmd := by
  simp [deny, strip_wrap ws cmd h]

/-- Headline invariant 2: learned `thumbs_up` allowlists can never override a hard deny. -/
theorem deny_dominates_thumbs_up (allow : List Tok → Bool) (cmd : List Tok)
    (h : deny cmd = true) :
    evaluateWithThumbsUp allow cmd = .deny := by
  simp [evaluateWithThumbsUp, h]

/-- Non-catastrophic single non-wrapper `other` command is never denied. -/
theorem deny_not_other (n : Nat) (args : List Tok) :
    deny (.other n :: args) = false := by
  simp [deny, strip, isWrapper]

/-- Empty command is never denied. -/
theorem deny_nil : deny [] = false := rfl

-- Kernel-checked decidable ground-truth examples
theorem ex_rm_rf_root_wrapped :
    deny [.sudo, .env, .nohup, .rm, .rf, .root] = true := rfl

theorem ex_git_force_push_wrapped :
    deny [.time, .git, .push, .force] = true := rfl

theorem ex_dotenv_exfil_wrapped :
    deny [.env, .curl, .dotenv] = true := rfl

theorem ex_safe_command :
    deny [.other 1, .other 2] = false := rfl

end ThumbGate.GateCore
