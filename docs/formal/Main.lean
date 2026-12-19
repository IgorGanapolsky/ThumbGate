import ThumbGate.Linter

open ThumbGate

private def defaultTargets : List String :=
  ["CLAUDE.md", "AGENTS.md", ".cursorrules", ".thumbgate/authored-rules.json"]

private def usage : String :=
  "thumbgate-lint — Formally verified agent rule contradiction & bypass linter\n\n" ++
  "Usage:\n" ++
  "  thumbgate-lint [--json] [FILE ...]\n\n" ++
  "Options:\n" ++
  "  --json      Emit machine-readable JSON output\n" ++
  "  -h, --help  Show this help message\n\n" ++
  "If no files are passed, scans CLAUDE.md, AGENTS.md, .cursorrules, and\n" ++
  ".thumbgate/authored-rules.json in the current directory when present.\n" ++
  "Exits 1 if any allow-vs-deny contradiction is found, 0 otherwise."

private def parseArgs (args : List String) : Bool × Bool × List String :=
  args.foldl (fun (jsonMode, showHelp, paths) arg =>
    if arg == "--json" then (true, showHelp, paths)
    else if arg == "-h" || arg == "--help" then (jsonMode, true, paths)
    else (jsonMode, showHelp, paths ++ [arg])
  ) (false, false, [])

private def loadFileRules (path : String) : IO (List ExtractedRule) := do
  let content ← IO.FS.readFile path
  if path.endsWith ".json" then
    return parseJsonRules path content
  else
    return parseMarkdownRules path content

def main (args : List String) : IO UInt32 := do
  let (jsonMode, showHelp, explicitPaths) := parseArgs args
  if showHelp then
    IO.println usage
    return 0
  let paths ←
    if explicitPaths.isEmpty then do
      let mut found : List String := []
      for p in defaultTargets do
        if ← System.FilePath.pathExists p then
          found := found ++ [p]
      pure found
    else
      pure explicitPaths
  if paths.isEmpty then
    if jsonMode then
      IO.println (renderJson [] 0 [])
    else
      IO.println "thumbgate-lint: no rule files found in current directory."
    return 0
  let mut allRules : List ExtractedRule := []
  for p in paths do
    if !(← System.FilePath.pathExists p) then
      IO.eprintln s!"thumbgate-lint: file not found: {p}"
      return 2
    let rs ← loadFileRules p
    allRules := allRules ++ rs
  let findings := lintRules allRules
  if jsonMode then
    IO.println (renderJson paths allRules.length findings)
  else
    IO.println (renderHuman paths allRules.length findings)
  let hasContradiction := findings.any (·.kind == .contradiction)
  return if hasContradiction then 1 else 0
