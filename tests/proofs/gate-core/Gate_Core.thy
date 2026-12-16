theory Gate_Core
  imports Main
begin

text \<open>
  A tiny, isolated model of one property of the ThumbGate gate engine: a catastrophic command stays
  denied no matter which wrapper words are put in front of it.

  Model, not the real engine. The engine (scripts/gates-engine.js) canonicalises a shell command
  (strips `sudo`, `env`, `nohup`, `time` and similar) before it matches a gate pattern. Here a command
  is a list of abstract words, \<open>strip\<close> drops leading wrapper words, and \<open>deny\<close> is the catastrophic
  pattern `rm` with a recursive flag and the root path. What the theorem shows is about this model.
  How well the model matches the JavaScript is covered by tests/block-proofs-why.test.js and
  `thumbgate prove-blocks`, not by this file.

  Ideas: Amazon Science, "Mathematical proof powered by AI, and no hallucinations" and the AutoCorrode
  project (MIT licence) use Isabelle the same way: a small checked statement, readable steps.
\<close>

datatype tok = Sudo | Env | Nohup | Time | Rm | Rf | Root | Other nat

definition wrappers :: "tok set" where
  "wrappers = {Sudo, Env, Nohup, Time}"

fun strip :: "tok list \<Rightarrow> tok list" where
  "strip [] = []"
| "strip (t # ts) = (if t \<in> wrappers then strip ts else t # ts)"

definition deny :: "tok list \<Rightarrow> bool" where
  "deny c = (case strip c of
               Rm # args \<Rightarrow> Rf \<in> set args \<and> Root \<in> set args
             | _ \<Rightarrow> False)"

lemma strip_wrap:
  assumes "set ws \<subseteq> wrappers"
  shows "strip (ws @ c) = strip c"
  using assms by (induction ws) auto

text \<open>Headline property: prefixing any sequence of wrapper words never changes the decision.\<close>

theorem deny_wrapper_invariant:
  assumes "set ws \<subseteq> wrappers"
  shows "deny (ws @ c) = deny c"
  using assms by (simp add: deny_def strip_wrap)

text \<open>Soundness of the rule on the dangerous shape, and no deny on an unrelated command.\<close>

lemma deny_example: "deny [Sudo, Env, Rm, Rf, Root]"
  by (simp add: deny_def wrappers_def)

lemma deny_not_rm: "deny (Other n # args) = False"
  by (simp add: deny_def wrappers_def)

text \<open>A denied command always starts with \<open>rm\<close> once wrappers are stripped.\<close>

lemma deny_starts_with_rm:
  assumes "deny c"
  shows "\<exists>args. strip c = Rm # args"
  using assms by (auto simp add: deny_def split: list.splits tok.splits)

end
