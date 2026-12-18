/-
  ThumbGate Formal Policy Invariants (Lean 4)
  Zero external dependencies, zero sorry, zero axiom.
-/

namespace ThumbGate

/-- Ordered enforcement verdict lattice: allow < warn < ask < deny. -/
inductive Verdict where
  | allow
  | warn
  | ask
  | deny
  deriving Repr, DecidableEq, BEq

def Verdict.rank : Verdict → Nat
  | .allow => 0
  | .warn  => 1
  | .ask   => 2
  | .deny  => 3

def Verdict.toString : Verdict → String
  | .allow => "allow"
  | .warn  => "warn"
  | .ask   => "ask"
  | .deny  => "deny"

instance : ToString Verdict := ⟨Verdict.toString⟩

instance : LE Verdict where
  le a b := a.rank ≤ b.rank

instance : LT Verdict where
  lt a b := a.rank < b.rank

instance (a b : Verdict) : Decidable (a ≤ b) :=
  inferInstanceAs (Decidable (a.rank ≤ b.rank))

instance (a b : Verdict) : Decidable (a < b) :=
  inferInstanceAs (Decidable (a.rank < b.rank))

theorem Verdict.le_refl (a : Verdict) : a ≤ a := Nat.le_refl a.rank

theorem Verdict.le_trans {a b c : Verdict} (h1 : a ≤ b) (h2 : b ≤ c) : a ≤ c :=
  Nat.le_trans h1 h2

theorem Verdict.le_antisymm {a b : Verdict} (h1 : a ≤ b) (h2 : b ≤ a) : a = b := by
  cases a <;> cases b <;> first | rfl | exact absurd (Nat.le_antisymm h1 h2) (by decide)

theorem Verdict.allow_le (v : Verdict) : Verdict.allow ≤ v := by
  cases v <;> decide

theorem Verdict.le_deny (v : Verdict) : v ≤ Verdict.deny := by
  cases v <;> decide

/-- Verdict composition: strictest verdict wins (max in the verdict lattice). -/
def combineVerdict (a b : Verdict) : Verdict :=
  if a.rank ≥ b.rank then a else b

theorem combineVerdict_ge_left (a b : Verdict) : a ≤ combineVerdict a b := by
  cases a <;> cases b <;> decide

theorem combineVerdict_ge_right (a b : Verdict) : b ≤ combineVerdict a b := by
  cases a <;> cases b <;> decide

theorem combineVerdict_comm (a b : Verdict) : combineVerdict a b = combineVerdict b a := by
  cases a <;> cases b <;> decide

theorem combineVerdict_assoc (a b c : Verdict) :
    combineVerdict (combineVerdict a b) c = combineVerdict a (combineVerdict b c) := by
  cases a <;> cases b <;> cases c <;> decide

theorem combineVerdict_allow_left (b : Verdict) : combineVerdict .allow b = b := by
  cases b <;> decide

theorem combineVerdict_deny_left (b : Verdict) : combineVerdict .deny b = .deny := by
  cases b <;> decide

theorem combineVerdict_deny_right (a : Verdict) : combineVerdict a .deny = .deny := by
  cases a <;> decide

theorem combineVerdict_mono {a1 a2 b1 b2 : Verdict} (ha : a1 ≤ a2) (hb : b1 ≤ b2) :
    combineVerdict a1 b1 ≤ combineVerdict a2 b2 := by
  cases a1 <;> cases a2 <;> cases b1 <;> cases b2 <;> first | decide | (exfalso; revert ha hb; decide)

/-- Source tier of a ThumbGate policy rule. -/
inductive RuleKind where
  | catastrophicBaseline
  | baseline
  | authored
  deriving Repr, DecidableEq, BEq

/-- Runtime override scope granted to a session. -/
inductive OverrideScope where
  | none
  | timeBoxed
  | dashboardGrant
  deriving Repr, DecidableEq, BEq

/-- Character-list prefix check used for provably sound substring matching. -/
def isPrefixChars : List Char → List Char → Bool
  | [], _ => true
  | _ :: _, [] => false
  | x :: xs, y :: ys => (x == y) && isPrefixChars xs ys

/-- Character-list substring check used for provably sound pattern matching. -/
def hasSublistChars (haystack needle : List Char) : Bool :=
  match haystack with
  | [] => needle.isEmpty
  | _ :: rest => isPrefixChars needle haystack || hasSublistChars rest needle

theorem isPrefixChars_self : ∀ (xs : List Char), isPrefixChars xs xs = true
  | [] => rfl
  | x :: xs => by
    simp [isPrefixChars, isPrefixChars_self xs]

theorem hasSublistChars_self : ∀ (xs : List Char), hasSublistChars xs xs = true
  | [] => rfl
  | x :: xs => by
    simp [hasSublistChars, isPrefixChars, isPrefixChars_self xs]

/-- Deterministic command pattern. -/
inductive Pattern where
  | exact (cmd : String)
  | contains (needle : String)
  deriving Repr, DecidableEq, BEq

def Pattern.matches (p : Pattern) (cmd : String) : Bool :=
  match p with
  | .exact s => cmd == s
  | .contains needle => !needle.isEmpty && hasSublistChars cmd.toList needle.toList

def Pattern.targetText : Pattern → String
  | .exact s => s
  | .contains s => s

/-- A single policy rule evaluated against normalized commands. -/
structure Rule where
  id : String
  kind : RuleKind
  pattern : Pattern
  verdict : Verdict
  deriving Repr, DecidableEq, BEq

/-- Effective verdict after applying an override scope.
    Catastrophic baseline rules ignore all override scopes. -/
def effectiveVerdict (r : Rule) (ov : OverrideScope) : Verdict :=
  match r.kind, ov with
  | .catastrophicBaseline, _ => r.verdict
  | _, .none => r.verdict
  | _, .timeBoxed => .allow
  | _, .dashboardGrant => .allow

/-- Evaluate a single rule on a command under an override scope. -/
def evalRule (r : Rule) (ov : OverrideScope) (cmd : String) : Verdict :=
  if r.pattern.matches cmd then effectiveVerdict r ov else .allow

/-- Compose a list of rules from an initial accumulator verdict. -/
def evalRulesFrom (init : Verdict) (rs : List Rule) (ov : OverrideScope) (cmd : String) : Verdict :=
  rs.foldl (fun acc r => combineVerdict acc (evalRule r ov cmd)) init

/-- Evaluate a ruleset against a command under an override scope. -/
def evalRules (rs : List Rule) (ov : OverrideScope) (cmd : String) : Verdict :=
  evalRulesFrom .allow rs ov cmd

private theorem evalRulesFrom_ge_init (init : Verdict) (rs : List Rule)
    (ov : OverrideScope) (cmd : String) :
    init ≤ evalRulesFrom init rs ov cmd := by
  induction rs generalizing init with
  | nil => exact Verdict.le_refl init
  | cons r rs ih =>
    simp only [evalRulesFrom, List.foldl]
    exact Verdict.le_trans (combineVerdict_ge_left init (evalRule r ov cmd))
      (ih (combineVerdict init (evalRule r ov cmd)))

private theorem evalRulesFrom_mono_init {a b : Verdict} (h : a ≤ b)
    (rs : List Rule) (ov : OverrideScope) (cmd : String) :
    evalRulesFrom a rs ov cmd ≤ evalRulesFrom b rs ov cmd := by
  induction rs generalizing a b with
  | nil => exact h
  | cons r rs ih =>
    simp only [evalRulesFrom, List.foldl]
    exact ih (combineVerdict_mono h (Verdict.le_refl (evalRule r ov cmd)))

private theorem evalRulesFrom_deny_init (rs : List Rule) (ov : OverrideScope) (cmd : String) :
    evalRulesFrom .deny rs ov cmd = .deny := by
  exact Verdict.le_antisymm (Verdict.le_deny _) (evalRulesFrom_ge_init .deny rs ov cmd)

private theorem evalRulesFrom_cons (init : Verdict) (r : Rule) (rs : List Rule)
    (ov : OverrideScope) (cmd : String) :
    evalRulesFrom init (r :: rs) ov cmd =
      evalRulesFrom (combineVerdict init (evalRule r ov cmd)) rs ov cmd := rfl

private theorem evalRulesFrom_deny_mem (init : Verdict) (rs : List Rule)
    (ov : OverrideScope) (cmd : String)
    (h : ∃ r ∈ rs, evalRule r ov cmd = .deny) :
    evalRulesFrom init rs ov cmd = .deny := by
  induction rs generalizing init with
  | nil =>
    rcases h with ⟨_, hmem, _⟩
    cases hmem
  | cons r rs ih =>
    rcases h with ⟨r', hmem, hdeny⟩
    simp only [evalRulesFrom, List.foldl]
    rcases List.mem_cons.mp hmem with rfl | htail
    · rw [hdeny, combineVerdict_deny_right]
      exact evalRulesFrom_deny_init rs ov cmd
    · exact ih (combineVerdict init (evalRule r ov cmd)) ⟨r', htail, hdeny⟩

/-- Theorem 1: No override scope or additional authored rule can lower a
    matching catastrophic baseline deny rule. -/
theorem catastrophic_never_overridden (rs : List Rule) (ov : OverrideScope) (cmd : String)
    (r : Rule) (hmem : r ∈ rs) (hcat : r.kind = .catastrophicBaseline)
    (hdeny : r.verdict = .deny) (hmatch : r.pattern.matches cmd = true) :
    evalRules rs ov cmd = .deny := by
  apply evalRulesFrom_deny_mem
  refine ⟨r, hmem, ?_⟩
  simp [evalRule, hmatch, effectiveVerdict, hcat, hdeny]

/-- Theorem 2: Deny dominates — if any rule in the ruleset evaluates to deny
    on a command, the composed ruleset verdict is deny. -/
theorem deny_dominates (rs : List Rule) (ov : OverrideScope) (cmd : String)
    (h : ∃ r ∈ rs, evalRule r ov cmd = .deny) :
    evalRules rs ov cmd = .deny :=
  evalRulesFrom_deny_mem .allow rs ov cmd h

/-- Theorem 3: Monotonicity — adding an authored (or any) rule to a ruleset
    never weakens the verdict on any command. -/
theorem authored_rule_monotonic (r : Rule) (rs : List Rule)
    (ov : OverrideScope) (cmd : String) :
    evalRules rs ov cmd ≤ evalRules (r :: rs) ov cmd := by
  simp only [evalRules, evalRulesFrom_cons, combineVerdict_allow_left]
  exact evalRulesFrom_mono_init (Verdict.allow_le (evalRule r ov cmd)) rs ov cmd

/-- Strictest verdict retained across an original rule and its historical ledger revisions. -/
def retainStrictestVerdict (orig : Verdict) (revisions : List Verdict) : Verdict :=
  revisions.foldl combineVerdict orig

/-- Ledger-retained rule whose verdict is the strictest verdict ever recorded for it. -/
def retainStrictestRule (orig : Rule) (revisions : List Verdict) : Rule :=
  { orig with verdict := retainStrictestVerdict orig.verdict revisions }

private theorem retainStrictestVerdict_ge (orig : Verdict) (revisions : List Verdict) :
    orig ≤ retainStrictestVerdict orig revisions := by
  induction revisions generalizing orig with
  | nil => exact Verdict.le_refl orig
  | cons v vs ih =>
    simp only [retainStrictestVerdict, List.foldl]
    exact Verdict.le_trans (combineVerdict_ge_left orig v) (ih (combineVerdict orig v))

/-- Theorem 4: Retaining the strictest historical version of an authored rule
    in the ledger guarantees the enforced verdict is never weaker than the
    original authored rule. -/
theorem ledger_retention_non_weakening (orig : Rule) (revisions : List Verdict)
    (cmd : String) :
    evalRule orig .none cmd ≤ evalRule (retainStrictestRule orig revisions) .none cmd := by
  unfold evalRule retainStrictestRule
  by_cases hm : orig.pattern.matches cmd = true
  · simp only [hm, ↓reduceIte, effectiveVerdict]
    cases orig.kind <;> exact retainStrictestVerdict_ge orig.verdict revisions
  · simp only [hm]
    exact Verdict.le_refl .allow

/-- Check whether two patterns overlap and return a concrete witness command
    matched by both patterns. -/
def patternWitness (p1 p2 : Pattern) : Option String :=
  match p1, p2 with
  | .exact c1, .exact c2 =>
    if c1 == c2 then some c1 else none
  | .exact c1, .contains n2 =>
    if !n2.isEmpty && hasSublistChars c1.toList n2.toList then some c1 else none
  | .contains n1, .exact c2 =>
    if !n1.isEmpty && hasSublistChars c2.toList n1.toList then some c2 else none
  | .contains n1, .contains n2 =>
    if n1.isEmpty || n2.isEmpty then
      none
    else if hasSublistChars n1.toList n2.toList then
      some n1
    else if hasSublistChars n2.toList n1.toList then
      some n2
    else
      none

private theorem patternWitness_sound (p1 p2 : Pattern) (w : String)
    (h : patternWitness p1 p2 = some w) :
    p1.matches w = true ∧ p2.matches w = true := by
  cases p1 with
  | exact c1 =>
    cases p2 with
    | exact c2 =>
      simp only [patternWitness] at h
      split at h
      · rename_i heq
        injection h with hw
        subst hw
        exact ⟨by simp [Pattern.matches], by simp [Pattern.matches, heq]⟩
      · contradiction
    | contains n2 =>
      simp only [patternWitness] at h
      split at h
      · rename_i hcond
        injection h with hw
        subst hw
        exact ⟨by simp [Pattern.matches], by simpa [Pattern.matches] using hcond⟩
      · contradiction
  | contains n1 =>
    cases p2 with
    | exact c2 =>
      simp only [patternWitness] at h
      split at h
      · rename_i hcond
        injection h with hw
        subst hw
        exact ⟨by simpa [Pattern.matches] using hcond, by simp [Pattern.matches]⟩
      · contradiction
    | contains n2 =>
      simp only [patternWitness] at h
      split at h
      · contradiction
      · rename_i hnotempty
        have hn1 : (!n1.isEmpty) = true := by
          cases h1 : n1.isEmpty <;> simp [h1] at hnotempty ⊢
        have hn2 : (!n2.isEmpty) = true := by
          cases h2 : n2.isEmpty <;> simp [h2] at hnotempty ⊢
        split at h
        · rename_i hsub
          injection h with hw
          subst hw
          exact ⟨by simp [Pattern.matches, hn1, hasSublistChars_self],
                 by simp [Pattern.matches, hn2, hsub]⟩
        · split at h
          · rename_i hsub
            injection h with hw
            subst hw
            exact ⟨by simp [Pattern.matches, hn1, hsub],
                   by simp [Pattern.matches, hn2, hasSublistChars_self]⟩
          · contradiction

/-- Detect a direct allow-vs-deny contradiction between two rules and return a
    concrete witness command that triggers both rules. -/
def detectContradiction (r1 r2 : Rule) : Option String :=
  if (r1.verdict == .allow && r2.verdict == .deny) ||
     (r1.verdict == .deny && r2.verdict == .allow) then
    patternWitness r1.pattern r2.pattern
  else
    none

/-- Theorem 5: Soundness of contradiction detection — whenever
    detectContradiction returns some witness, both rules genuinely match that
    witness and assign conflicting verdicts (allow vs deny). -/
theorem contradiction_witness_sound (r1 r2 : Rule) (witness : String)
    (h : detectContradiction r1 r2 = some witness) :
    r1.pattern.matches witness = true ∧
    r2.pattern.matches witness = true ∧
    ((r1.verdict = .allow ∧ r2.verdict = .deny) ∨
     (r1.verdict = .deny ∧ r2.verdict = .allow)) := by
  unfold detectContradiction at h
  split at h
  · rename_i hconf
    have hw := patternWitness_sound r1.pattern r2.pattern witness h
    refine ⟨hw.1, hw.2, ?_⟩
    cases hv1 : r1.verdict <;> cases hv2 : r2.verdict <;>
      simp [hv1, hv2] at hconf ⊢ <;> revert hconf <;> decide
  · contradiction

end ThumbGate
