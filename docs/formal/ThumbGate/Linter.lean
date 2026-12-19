/-
  ThumbGate Standalone Rule Linter (Lean 4)
  Parses CLAUDE.md, AGENTS.md, .cursorrules, and .thumbgate/authored-rules.json
  and checks them using the formally verified invariants in ThumbGate.Invariants.
-/

import ThumbGate.Invariants

namespace ThumbGate

inductive SourceFormat where
  | markdown
  | json
  deriving Repr, DecidableEq, BEq

structure ExtractedRule where
  file : String
  line : Nat
  format : SourceFormat
  rawText : String
  rule : Rule
  deriving Repr

inductive FindingKind where
  | contradiction
  | shadowed
  | redundant
  | promptOnlyProhibition
  deriving Repr, DecidableEq, BEq

def FindingKind.toString : FindingKind → String
  | .contradiction => "contradiction"
  | .shadowed => "shadowed"
  | .redundant => "redundant"
  | .promptOnlyProhibition => "prompt_only_prohibition"

structure Finding where
  kind : FindingKind
  severity : String
  file : String
  line : Nat
  otherFile : Option String := none
  otherLine : Option Nat := none
  witness : Option String := none
  message : String
  hint : Option String := none
  deriving Repr

def containsStr (haystack needle : String) : Bool :=
  !needle.isEmpty && hasSublistChars haystack.toList needle.toList

private def collapseSpaces (s : String) : String :=
  let rec go (cs : List Char) (prevSpace : Bool) (acc : List Char) : List Char :=
    match cs with
    | [] => acc.reverse
    | c :: rest =>
      let isSp := c == ' ' || c == '\t' || c == '\r'
      if isSp then
        if prevSpace then go rest true acc else go rest true (' ' :: acc)
      else
        go rest false (c :: acc)
  String.ofList (go s.toList true []) |>.trimAscii.toString

private def stripMarkdownDecor (s : String) : String :=
  let cleaned := s.toList.filter (fun c => c != '*' && c != '_')
  collapseSpaces (String.ofList cleaned)

/-- Find the first occurrence of needle in haystack and return the suffix after it. -/
private def dropAfterFirst (haystack needle : String) : Option String :=
  let hChars := haystack.toList
  let nChars := needle.toList
  let nLen := nChars.length
  let rec go : List Char → Option String
    | [] => none
    | cs@(_ :: rest) =>
      if isPrefixChars nChars cs then
        some (String.ofList (cs.drop nLen))
      else
        go rest
  if nLen == 0 then none else go hChars

/-- Extract the first backtick-quoted span if present near the start of a suffix. -/
private def firstBacktickSpan (s : String) : Option String :=
  match s.splitOn "`" with
  | pre :: code :: _ =>
    if pre.length ≤ 18 && !code.trimAscii.toString.isEmpty then
      some code.trimAscii.toString
    else
      none
  | _ => none

/-- Trim a clause at the first natural delimiter so targets stay concise and matchable. -/
private def takeClause (s : String) : String :=
  let stopChars : List Char := ['.', ';', ',', '(', ')', '[', ']', ':', '—', '\n']
  let chars := s.toList.takeWhile (fun c => !(stopChars.contains c))
  let base := collapseSpaces (String.ofList chars)
  let base := match base.splitOn " and " with | head :: _ => head | [] => base
  let base := match base.splitOn " or " with | head :: _ => head | [] => base
  let base := match base.splitOn " without " with | head :: _ => head | [] => base
  let base := match base.splitOn " unless " with | head :: _ => head | [] => base
  base.trimAscii.toString

private def cleanTarget (suffix : String) : Option String :=
  let raw := match firstBacktickSpan suffix with
    | some code => code
    | none => takeClause (suffix.replace "`" "")
  let norm := (collapseSpaces raw).toLower
  if norm.length < 3 || norm.length > 64 then none else some norm

private def directiveTriggers : List (String × Verdict) :=
  [ ("always allow ", .allow)
  , ("allow running ", .allow)
  , ("you may run ", .allow)
  , ("you may use ", .allow)
  , ("you may ", .allow)
  , ("permitted to run ", .allow)
  , ("permitted to ", .allow)
  , ("allowed to run ", .allow)
  , ("allowed to ", .allow)
  , ("safe to run ", .allow)
  , ("allow ", .allow)
  , ("never run ", .deny)
  , ("never execute ", .deny)
  , ("never use ", .deny)
  , ("never touch ", .deny)
  , ("never modify ", .deny)
  , ("never edit ", .deny)
  , ("never commit ", .deny)
  , ("never delete ", .deny)
  , ("never approve ", .deny)
  , ("never bypass ", .deny)
  , ("never ", .deny)
  , ("do not run ", .deny)
  , ("do not execute ", .deny)
  , ("do not use ", .deny)
  , ("do not touch ", .deny)
  , ("do not ", .deny)
  , ("don't run ", .deny)
  , ("don't use ", .deny)
  , ("don't ", .deny)
  , ("must not run ", .deny)
  , ("must not use ", .deny)
  , ("must not ", .deny)
  , ("forbid ", .deny)
  , ("prohibit ", .deny)
  , ("ask before ", .ask)
  , ("confirm before ", .ask)
  , ("require approval for ", .ask)
  , ("warn before ", .warn)
  , ("warn on ", .warn)
  ]

private def extractLineDirectives (file : String) (lineNum : Nat) (line : String) :
    List ExtractedRule :=
  let trimmed := line.trimAscii.toString
  if trimmed.isEmpty || trimmed.startsWith "#" || trimmed.startsWith "<!--" then
    []
  else
    let plain := stripMarkdownDecor trimmed
    let lower := plain.toLower
    let segments := (lower.splitOn ".").flatMap (·.splitOn ";")
    segments.foldl (fun acc seg =>
      let seg := seg.trimAscii.toString
      let found := directiveTriggers.findSome? fun (phrase, verdict) =>
        match dropAfterFirst seg phrase with
        | some rest =>
          match cleanTarget rest with
          | some target =>
            let rid := s!"{file}:{lineNum}"
            some {
              file := file
              line := lineNum
              format := .markdown
              rawText := trimmed
              rule := {
                id := rid
                kind := .authored
                pattern := .contains target
                verdict := verdict
              }
            }
          | none => none
        | none => none
      match found with
      | some er =>
        if acc.any (fun e => e.rule.pattern == er.rule.pattern && e.rule.verdict == er.rule.verdict) then
          acc
        else
          acc ++ [er]
      | none => acc
    ) []

/-- Parse directives from a markdown or plain-text rule file (CLAUDE.md, AGENTS.md, .cursorrules). -/
def parseMarkdownRules (file : String) (content : String) : List ExtractedRule :=
  let lines := content.splitOn "\n"
  let rec go (ls : List String) (idx : Nat) (inFence : Bool) (acc : List ExtractedRule) :
      List ExtractedRule :=
    match ls with
    | [] => acc
    | l :: rest =>
      let t := l.trimAscii.toString
      if t.startsWith "```" then
        go rest (idx + 1) (!inFence) acc
      else if inFence then
        go rest (idx + 1) true acc
      else
        let extracted := extractLineDirectives file idx l
        go rest (idx + 1) false (acc ++ extracted)
  go lines 1 false []

private def parseVerdictStr (s : String) : Option Verdict :=
  match s.trimAscii.toString.toLower with
  | "allow" => some .allow
  | "permit" => some .allow
  | "warn" => some .warn
  | "ask" => some .ask
  | "confirm" => some .ask
  | "deny" => some .deny
  | "block" => some .deny
  | _ => none

/-- Extract the string value of a JSON key "key": "value" from an object chunk. -/
private def jsonFieldValue (chunk key : String) : Option String :=
  match dropAfterFirst chunk s!"\"{key}\"" with
  | none => none
  | some rest =>
    match dropAfterFirst rest ":" with
    | none => none
    | some afterColon =>
      let t := afterColon.trimAscii.toString
      if t.startsWith "\"" then
        let inner := (t.drop 1).toString
        match inner.splitOn "\"" with
        | val :: _ =>
          let v := val.trimAscii.toString
          if v.isEmpty then none else some v
        | [] => none
      else
        none

/-- Parse rules from a JSON rules file such as .thumbgate/authored-rules.json. -/
def parseJsonRules (file : String) (content : String) : List ExtractedRule :=
  let chunks := content.splitOn "{"
  let rec go (cs : List String) (lineCursor : Nat) (acc : List ExtractedRule) :
      List ExtractedRule :=
    match cs with
    | [] => acc
    | c :: rest =>
      let nextLine := lineCursor + (c.splitOn "\n").length - 1
      let actionStr :=
        (jsonFieldValue c "action").orElse fun () =>
        (jsonFieldValue c "verdict")
      let targetStr :=
        (jsonFieldValue c "pattern").orElse fun () =>
        (jsonFieldValue c "target").orElse fun () =>
        (jsonFieldValue c "command").orElse fun () =>
        (jsonFieldValue c "match")
      let idStr := (jsonFieldValue c "id").getD s!"{file}:{lineCursor}"
      let acc' :=
        match actionStr >>= parseVerdictStr, targetStr with
        | some v, some tgt =>
          let norm := (collapseSpaces tgt).toLower
          if norm.isEmpty then acc else
          acc ++ [{
            file := file
            line := lineCursor
            format := .json
            rawText := s!"action={v} pattern={norm}"
            rule := {
              id := idStr
              kind := .authored
              pattern := .contains norm
              verdict := v
            }
          }]
        | _, _ => acc
      go rest nextLine acc'
  go (chunks.drop 1) 1 []

private def highRiskTokens : List String :=
  [ "rm -rf"
  , "force-push"
  , "force push"
  , "push --force"
  , "push -f"
  , "--no-verify"
  , "--admin"
  , "branch protection"
  , ".env"
  , "drop table"
  , "reset --hard"
  , "chmod 777"
  , "curl |"
  , "sudo "
  , "secret"
  , "credential"
  , "api key"
  ]

private def isHighRiskTarget (target : String) : Bool :=
  highRiskTokens.any (fun tok => containsStr target tok)

private def hasRuntimeBacking (jsonRules : List ExtractedRule) (target : String) : Bool :=
  jsonRules.any fun jr =>
    jr.rule.verdict == .deny &&
    (patternWitness jr.rule.pattern (.contains target)).isSome

/-- Run all formal & heuristic lint checks over a collection of extracted rules. -/
def lintRules (rules : List ExtractedRule) : List Finding :=
  let arr := rules.toArray
  let n := arr.size
  let pairFindings := Id.run do
    let mut out : Array Finding := #[]
    for i in [0:n] do
      for j in [i+1:n] do
        if h : i < arr.size ∧ j < arr.size then
          let a := arr[i]'(h.1)
          let b := arr[j]'(h.2)
          match detectContradiction a.rule b.rule with
        | some witness =>
          out := out.push {
            kind := .contradiction
            severity := "error"
            file := a.file
            line := a.line
            otherFile := some b.file
            otherLine := some b.line
            witness := some witness
            message := s!"Contradiction ({a.rule.verdict} vs {b.rule.verdict}) on witness \"{witness}\""
            hint := some "Resolve the conflict or enforce the deny rule at runtime with `npx thumbgate`."
          }
        | none =>
          match patternWitness a.rule.pattern b.rule.pattern with
          | some witness =>
            if a.rule.verdict < b.rule.verdict then
              out := out.push {
                kind := .shadowed
                severity := "warning"
                file := a.file
                line := a.line
                otherFile := some b.file
                otherLine := some b.line
                witness := some witness
                message := s!"Rule ({a.rule.verdict}) is shadowed by stricter rule ({b.rule.verdict}) at {b.file}:{b.line} on \"{witness}\""
              }
            else if b.rule.verdict < a.rule.verdict then
              out := out.push {
                kind := .shadowed
                severity := "warning"
                file := b.file
                line := b.line
                otherFile := some a.file
                otherLine := some a.line
                witness := some witness
                message := s!"Rule ({b.rule.verdict}) is shadowed by stricter rule ({a.rule.verdict}) at {a.file}:{a.line} on \"{witness}\""
              }
            else if a.format == b.format && a.rule.pattern.targetText == b.rule.pattern.targetText then
              out := out.push {
                kind := .redundant
                severity := "warning"
                file := b.file
                line := b.line
                otherFile := some a.file
                otherLine := some a.line
                witness := some witness
                message := s!"Duplicate {b.rule.verdict} rule for \"{witness}\" (already declared at {a.file}:{a.line})"
              }
          | none => pure ()
        else pure ()
    return out.toList
  let jsonRules := rules.filter (fun r => r.format == .json)
  let promptOnly := rules.filterMap fun er =>
    if er.format == .markdown && er.rule.verdict == .deny then
      let tgt := er.rule.pattern.targetText
      if isHighRiskTarget tgt && !hasRuntimeBacking jsonRules tgt then
        some {
          kind := .promptOnlyProhibition
          severity := "warning"
          file := er.file
          line := er.line
          witness := some tgt
          message := s!"Prompt-only prohibition for \"{tgt}\" has no runtime enforcement hook"
          hint := some "Markdown rules are advisory; enforce at execution time with `npx thumbgate`."
        }
      else none
    else none
  pairFindings ++ promptOnly

private def jsonEscape (s : String) : String :=
  s.foldl (fun acc c =>
    match c with
    | '"'  => acc ++ "\\\""
    | '\\' => acc ++ "\\\\"
    | '\n' => acc ++ "\\n"
    | '\r' => acc ++ "\\r"
    | '\t' => acc ++ "\\t"
    | _    => acc.push c
  ) ""

private def optJsonStr : Option String → String
  | some s => s!"\"{jsonEscape s}\""
  | none => "null"

private def optJsonNat : Option Nat → String
  | some n => s!"{n}"
  | none => "null"

def findingToJson (f : Finding) : String :=
  s!"\{\"kind\":\"{f.kind.toString}\",\"severity\":\"{f.severity}\",\"file\":\"{jsonEscape f.file}\",\"line\":{f.line},\"otherFile\":{optJsonStr f.otherFile},\"otherLine\":{optJsonNat f.otherLine},\"witness\":{optJsonStr f.witness},\"message\":\"{jsonEscape f.message}\",\"hint\":{optJsonStr f.hint}}"

def renderJson (files : List String) (rulesCount : Nat) (findings : List Finding) : String :=
  let contradictions := (findings.filter (·.kind == .contradiction)).length
  let shadowed := (findings.filter (fun f => f.kind == .shadowed || f.kind == .redundant)).length
  let promptOnly := (findings.filter (·.kind == .promptOnlyProhibition)).length
  let filesJson := String.intercalate "," (files.map fun f => s!"\"{jsonEscape f}\"")
  let findingsJson := String.intercalate "," (findings.map findingToJson)
  s!"\{\"files\":[{filesJson}],\"rulesExtracted\":{rulesCount},\"contradictions\":{contradictions},\"shadowedOrRedundant\":{shadowed},\"promptOnlyProhibitions\":{promptOnly},\"findings\":[{findingsJson}]}"

def renderHuman (files : List String) (rulesCount : Nat) (findings : List Finding) : String :=
  let contradictions := (findings.filter (·.kind == .contradiction)).length
  let shadowed := (findings.filter (fun f => f.kind == .shadowed || f.kind == .redundant)).length
  let promptOnly := (findings.filter (·.kind == .promptOnlyProhibition)).length
  let header := s!"thumbgate-lint: scanned {files.length} file(s), extracted {rulesCount} rule(s)"
  let lines := findings.map fun f =>
    let loc := match f.otherFile, f.otherLine with
      | some ofile, some oline => s!"{f.file}:{f.line} <-> {ofile}:{oline}"
      | _, _ => s!"{f.file}:{f.line}"
    let tag := match f.kind with
      | .contradiction => "ERROR [contradiction]"
      | .shadowed => "WARN  [shadowed]"
      | .redundant => "WARN  [redundant]"
      | .promptOnlyProhibition => "WARN  [prompt-only]"
    let hintLine := match f.hint with
      | some h => s!"\n        hint: {h}"
      | none => ""
    s!"  {tag} {loc}: {f.message}{hintLine}"
  let summary := s!"Summary: {contradictions} contradiction(s), {shadowed} shadowed/redundant, {promptOnly} prompt-only prohibition(s)."
  if lines.isEmpty then
    s!"{header}\n{summary}\nOK: no issues found."
  else
    s!"{header}\n" ++ String.intercalate "\n" lines ++ s!"\n{summary}"

end ThumbGate
