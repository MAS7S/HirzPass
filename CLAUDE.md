# Project rules

@AGENTS.md

## Same behavior on every platform (permanent)

Every UI or behavior change must work the same in the web app, Android and Windows. Use shared code, not separate copies. Before finishing, check all three and list any difference. A difference is allowed only when the platform requires it, and it must be explained.

## Naming (permanent)

Never put "Claude", "Anthropic" or "AI-generated" in branch names, commit messages, authors or co-authors, pull request titles or descriptions, or new file names. Name branches after the change, for example `settings-redesign`. If the tool creates a branch with "claude" in its name, rename it before the first push.
