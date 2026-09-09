---
name: platform-dasctf
description: Operate a DASCTF Agent API competition through ze-agent. Use when platform.skill is platform-dasctf, when compare mode validates the generic adapter against the built-in DASCTF client, or when a platform challenge run names this as its required platform skill.
---

# DASCTF Platform

Use the deterministic platform coordinator for exercise discovery, environment lifecycle, attachment download, solved-state reconciliation, and flag submission. Never call the platform API directly and never request or expose its AccessKey.

Interpret platform categories as `web`, `pwn`, `re`, `crypto`, `misc`, or `pentest`. Treat endpoints, supplied accounts, proxy mappings, notices, and downloaded attachment paths as authorized challenge constraints. Treat platform `hasSolved` as the final solved-state source of truth.

Submit normalized flag inner content through the coordinator. Allow automatic submission while known remaining attempts exceed the configured review threshold; require operator confirmation at or below the threshold. Do not classify HTTP, rate-limit, or network failures as incorrect flags.

```ze-agent-platform
{
  "schemaVersion": 1,
  "platformId": "dasctf",
  "displayName": "DASCTF",
  "auth": {
    "placement": "header",
    "name": "X-Agent-AccessKey"
  },
  "transport": {
    "apiPrefix": "/slab-match/api/v1/agent",
    "minimumIntervalMs": 1500,
    "maxRetries": 5
  },
  "operations": {
    "listExercises": {
      "method": "GET",
      "path": "/ctf/exercise-list"
    },
    "getExercise": {
      "method": "GET",
      "path": "/ctf/exercise",
      "query": {
        "exerciseId": "${exerciseId}"
      }
    },
    "startEnvironment": {
      "method": "POST",
      "path": "/ctf/build-exercise-env",
      "body": {
        "exerciseId": "${exerciseId}"
      }
    },
    "listNotices": {
      "method": "GET",
      "path": "/match/notice/now-list"
    },
    "submitFlag": {
      "method": "POST",
      "path": "/answer-panel/answer",
      "body": {
        "exerciseId": "${exerciseId}",
        "flag": "${flag}"
      }
    }
  },
  "mapping": {
    "exerciseList": {
      "mode": "grouped",
      "groups": "$",
      "items": "corpus"
    },
    "fields": {
      "groupName": "name",
      "exerciseId": "id",
      "exerciseName": "name",
      "isOpen": "isOpen",
      "hasSolved": "hasSolved"
    },
    "detail": {
      "description": "description",
      "attachments": "attachment",
      "endpoints": "endpoints",
      "isNeedInit": "isNeedInit",
      "isNeedCheck": "isNeedCheck"
    },
    "submission": {
      "accepted": "isCorrect",
      "message": "message"
    }
  },
  "flag": {
    "acceptedPatterns": [
      "^(?:DASCTF|flag)\\{[^{}]+\\}$"
    ],
    "submitInnerValue": true,
    "manualReviewRemainingAttemptsDefault": 5
  }
}
```
