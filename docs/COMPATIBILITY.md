# Compatibility

| Plugin | bb    | Prime Agent                          |
| ------ | ----- | ------------------------------------ |
| 0.2.1+ | 0.51+ | 0.10.7 or newer (tested with 0.10.7) |
| 0.1.x  | 0.51+ | 0.10.7 only                          |

- **Newer Prime Agent:** accepted if it still exposes the required daemon commands. A newer daemon schema triggers a
  short notice; compatibility is not guaranteed for every release.
- **A missing optional daemon command** disables the feature that needs it.
- **Older Prime Agent, or one without a command the plugin needs:** bb says so and names what is missing.
- **Skill rows** rely on a private part of Prime's Python kernel. If a Prime release changes it, the
  [skill rows](SKILL-ROWS.md) disappear and everything else keeps working.
- **Weekly check:** a GitHub workflow runs the plugin's tests against the newest Prime Agent from the stable and beta
  channels. When one fails, it opens an issue named "Compatibility: Prime Agent <version>".

New releases are listed in the [changelog](../CHANGELOG.md).
