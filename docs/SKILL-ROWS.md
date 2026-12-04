# Skill rows

When Prime calls one of its skills, the thread shows one row: the skill's name and its first argument, for example
`Weather · Paris`. The result is shown below it, indented, and never rewritten.

A skill can ask for one of bb's own rows instead. Add `bb-row` to the `metadata` of its `SKILL.md` front matter:

```md
---
name: my-search
description: Search the web.
metadata:
  bb-row: web-search
  bb-query-arg: query
---
```

A call to `my-search` then shows as **Searched the web** with the query, like bb's built-in search.

| `bb-row`     | Shows as         | Argument       |
| ------------ | ---------------- | -------------- |
| `web-search` | Searched the web | `bb-query-arg` |
| `web-fetch`  | Fetched page     | `bb-url-arg`   |
| `file-read`  | Read file        | `bb-path-arg`  |
| `image-view` | Viewed image     | `bb-path-arg`  |

The argument entry names the skill argument that holds the query, URL or path; without it, the first argument is used.
Any other `bb-row` value is ignored and the call keeps the plain row. Only the first 4 KB of `SKILL.md` are read.
