---
id: weekly-deps
cron: "0 6 * * 1"
timezone: Europe/Berlin
spawn_into: refined
enabled: true
template:
  type: task
  title: "Update dependencies ({{date}})"
---
## Description

Update all direct dependencies.
