import { expect, test } from "bun:test"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"

test("renders the default system prompt instructions", () => {
  const prompt = SessionSystemPrompt.make(["edit", "read", "shell"])
  expect(prompt).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(prompt).toContain("Use the edit tool for targeted changes to existing text files")
})

test("defines full Code Mode batching guidance with concurrent shell example", () => {
  expect(SessionSystemPrompt.CODEMODE_PARALLEL_LINE).toContain(
    "Never run a single-call `execute` script when you already know another read, search, shell command, or edit you need.",
  )
  expect(SessionSystemPrompt.CODEMODE_PARALLEL_LINE).toContain(
    "put all ready edits plus their check command in the same script",
  )
  expect(SessionSystemPrompt.CODEMODE_PARALLEL_LINE).toContain("do not emit parallel `execute` calls in one turn")
  expect(SessionSystemPrompt.CODEMODE_PARALLEL_LINE).toContain("tools.shell({ command: \"rg -n 'foo' src\" })")
  expect(SessionSystemPrompt.CODEMODE_PARALLEL_LINE).toContain('tools.shell({ command: "git status -s" })')
  expect(SessionSystemPrompt.CODEMODE_PARALLEL_LINE).not.toContain("readOneThing")
})
