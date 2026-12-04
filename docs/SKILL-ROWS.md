# Skill rows

When Prime runs a function of one of your Python skills, the thread shows one row for that call: the skill's name and
its first argument, for example `Weather · Paris`. The result is shown below it, indented, and never rewritten.

Every call that really runs gets its own row: calls in parallel (`asyncio.gather`), calls in a loop, and a skill that
calls another skill. This works in subagent threads too. A cell that did nothing but call skills is hidden, so only the
skill rows show; a cell that also printed something keeps its own row.

Skills that come with Prime Agent are left out: they already have rows of their own.

## A native bb row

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

## How it works

The plugin's `bb` module in Prime's Python kernel wraps the public functions of your skills and reports each call to the
plugin as it starts and ends. Skill rows can never break a cell: if anything goes wrong, you only lose the rows. The
module hooks a private part of Prime's kernel to do this; if a Prime release changes that part, skill rows disappear and
everything else keeps working.
