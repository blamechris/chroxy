/**
 * Scenario data for the live-vs-replay parity contract (#6630): per scenario, the
 * session events (AUTHORED here -- add or edit them, then regenerate) and the
 * `live` and `replay` wire frames the server produces for them (GENERATED: never
 * edit those by hand). Regenerate with
 *
 *   cd packages/server && UPDATE_REPLAY_PARITY=1 node --import ./tests/_setup.mjs --test tests/replay-parity-wire.test.js
 *
 * `tests/replay-parity-wire.test.js` re-derives every frame from the real server
 * code and fails when a committed frame is stale.
 *
 * It is a TypeScript module and not a JSON file on purpose: the package's publish
 * build (`scripts/build-publish-dir.mjs`) emits ESM that Node refuses to load
 * with a bare JSON import, and the barrel re-exports the fixtures. The server test
 * reads the JSON between the two markers below.
 */
// prettier-ignore
export const REPLAY_PARITY_DATA = /* json:start */ {
  "scenarios": [
    {
      "name": "plain-reply",
      "description": "A reply with no tools: one response bubble.",
      "providers": [
        "claude-sdk",
        "claude-tui"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "m1"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "Hello, "
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "world."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "Hello, ",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "world.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "message",
          "messageType": "response",
          "content": "Hello, world.",
          "messageId": "m1",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "thinking-then-reply",
      "description": "An extended-thinking block followed by the reply (claude-sdk streams reasoning as its own thinking:true stream).",
      "providers": [
        "claude-sdk"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "t1-thinking-0",
            "thinking": true
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "t1-thinking-0",
            "delta": "The user wants a greeting. ",
            "thinking": true
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "t1-thinking-0",
            "delta": "Keep it short.",
            "thinking": true
          }
        ],
        [
          "stream_end",
          {
            "messageId": "t1-thinking-0",
            "thinking": true,
            "thinkingDurationMs": 1200,
            "thinkingTokens": 128
          }
        ],
        [
          "stream_start",
          {
            "messageId": "t1"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "t1",
            "delta": "Hi there."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "t1"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "t1-thinking-0",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "t1-thinking-0",
          "delta": "The user wants a greeting. ",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "t1-thinking-0",
          "delta": "Keep it short.",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "t1-thinking-0",
          "thinking": true,
          "thinkingDurationMs": 1200,
          "thinkingTokens": 128,
          "sessionId": "s1"
        },
        {
          "type": "stream_start",
          "messageId": "t1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "t1",
          "delta": "Hi there.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "t1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "message",
          "messageType": "response",
          "content": "The user wants a greeting. Keep it short.",
          "messageId": "t1-thinking-0",
          "kind": "thinking",
          "thinkingDurationMs": 1200,
          "thinkingTokens": 128,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "Hi there.",
          "messageId": "t1",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "thinking-without-text",
      "description": "Reasoning whose text the model does not return (the signature_delta-only block current Claude models send): the SDK still opens and closes a thinking stream, so the live client shows a \"thought for Xs\" bubble with an empty body.",
      "providers": [
        "claude-sdk"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "t2-thinking-0",
            "thinking": true
          }
        ],
        [
          "stream_end",
          {
            "messageId": "t2-thinking-0",
            "thinking": true,
            "thinkingDurationMs": 1000
          }
        ],
        [
          "stream_start",
          {
            "messageId": "t2"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "t2",
            "delta": "Done."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "t2"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "t2-thinking-0",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "t2-thinking-0",
          "thinking": true,
          "thinkingDurationMs": 1000,
          "sessionId": "s1"
        },
        {
          "type": "stream_start",
          "messageId": "t2",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "t2",
          "delta": "Done.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "t2",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "message",
          "messageType": "response",
          "content": "",
          "messageId": "t2-thinking-0",
          "kind": "thinking",
          "thinkingDurationMs": 1000,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "Done.",
          "messageId": "t2",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "text-around-a-tool",
      "description": "claude-sdk text, a tool call, then more text in the same turn. The live client splits the turn into two bubbles around the tool; the history keeps ONE response entry and says where the tool fell (`splits`), so the replay lays it out the same (#9024).",
      "providers": [
        "claude-sdk"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "m1"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "Let me read the file. "
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu1",
            "toolUseId": "tu1",
            "tool": "Read",
            "input": null
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu1",
            "result": "export const x = 1",
            "truncated": false,
            "input": {
              "file_path": "/repo/a.js"
            }
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "It exports one constant."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "Let me read the file. ",
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": null,
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "export const x = 1",
          "truncated": false,
          "input": {
            "file_path": "/repo/a.js"
          },
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "It exports one constant.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": {
            "file_path": "/repo/a.js"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "export const x = 1",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "Let me read the file. It exports one constant.",
          "messageId": "m1",
          "splits": [
            {
              "at": 22,
              "toolUseId": "tu1"
            }
          ],
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 4,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "text-between-two-tools",
      "description": "claude-sdk text, tool, text, tool, text in one turn: three bubbles live; the one recorded entry carries two splits and the replay lays out the same three (#9024).",
      "providers": [
        "claude-sdk"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "m1"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "Reading the file. "
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu1",
            "toolUseId": "tu1",
            "tool": "Read",
            "input": null
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu1",
            "result": "ok",
            "truncated": false,
            "input": {
              "file_path": "/repo/a.js"
            }
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "Now running the tests. "
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu2",
            "toolUseId": "tu2",
            "tool": "Bash",
            "input": null
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu2",
            "result": "ok",
            "truncated": false,
            "input": {
              "command": "npm test"
            }
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "All green."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "Reading the file. ",
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": null,
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "ok",
          "truncated": false,
          "input": {
            "file_path": "/repo/a.js"
          },
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "Now running the tests. ",
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu2",
          "toolUseId": "tu2",
          "tool": "Bash",
          "input": null,
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu2",
          "result": "ok",
          "truncated": false,
          "input": {
            "command": "npm test"
          },
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "All green.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": {
            "file_path": "/repo/a.js"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "ok",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "tool_start",
          "messageId": "tu2",
          "toolUseId": "tu2",
          "tool": "Bash",
          "input": {
            "command": "npm test"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        },
        {
          "type": "tool_result",
          "toolUseId": "tu2",
          "result": "ok",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 4
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "Reading the file. Now running the tests. All green.",
          "messageId": "m1",
          "splits": [
            {
              "at": 18,
              "toolUseId": "tu1"
            },
            {
              "at": 41,
              "toolUseId": "tu2"
            }
          ],
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 5
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 6,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "text-mid-sentence-tool",
      "description": "claude-sdk: the tool call interrupts a sentence. Live does NOT split (the text after it is the same sentence), so the replay must not either: one bubble above the card (#9024, #4999).",
      "providers": [
        "claude-sdk"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "m1"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "Let me check the"
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu1",
            "toolUseId": "tu1",
            "tool": "Read",
            "input": null
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu1",
            "result": "ok",
            "truncated": false,
            "input": {
              "file_path": "/repo/a.js"
            }
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": " file first."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "Let me check the",
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": null,
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "ok",
          "truncated": false,
          "input": {
            "file_path": "/repo/a.js"
          },
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": " file first.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": {
            "file_path": "/repo/a.js"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "ok",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "Let me check the file first.",
          "messageId": "m1",
          "splits": [
            {
              "at": 16,
              "toolUseId": "tu1"
            }
          ],
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 4,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "tools-then-summary-tui",
      "description": "claude-tui: the turn opens a stream at the start, tools run, the summary arrives in one burst at the end.",
      "providers": [
        "claude-tui"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "m1"
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu1",
            "toolUseId": "tu1",
            "tool": "Read",
            "input": {
              "file_path": "/repo/a.js"
            }
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu1",
            "result": "export const x = 1",
            "truncated": false
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu2",
            "toolUseId": "tu2",
            "tool": "Bash",
            "input": {
              "command": "npm test"
            }
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu2",
            "result": "3 passing",
            "truncated": false
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "Tests pass."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": {
            "file_path": "/repo/a.js"
          },
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "export const x = 1",
          "truncated": false,
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu2",
          "toolUseId": "tu2",
          "tool": "Bash",
          "input": {
            "command": "npm test"
          },
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu2",
          "result": "3 passing",
          "truncated": false,
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "Tests pass.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": {
            "file_path": "/repo/a.js"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "export const x = 1",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "tool_start",
          "messageId": "tu2",
          "toolUseId": "tu2",
          "tool": "Bash",
          "input": {
            "command": "npm test"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        },
        {
          "type": "tool_result",
          "toolUseId": "tu2",
          "result": "3 passing",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 4
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "Tests pass.",
          "messageId": "m1",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 5
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 6,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "tool-outcomes",
      "description": "An MCP tool (server label), a failed tool, and a tool cut off by Stop.",
      "providers": [
        "claude-sdk",
        "claude-tui"
      ],
      "events": [
        [
          "tool_start",
          {
            "messageId": "tu1",
            "toolUseId": "tu1",
            "tool": "mcp__docs__search",
            "input": {
              "query": "replay"
            },
            "serverName": "docs"
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu1",
            "result": "2 hits",
            "truncated": false
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu2",
            "toolUseId": "tu2",
            "tool": "Bash",
            "input": {
              "command": "false"
            }
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu2",
            "result": "exit 1",
            "truncated": false,
            "isError": true
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu3",
            "toolUseId": "tu3",
            "tool": "Bash",
            "input": {
              "command": "sleep 600"
            }
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu3",
            "result": "Turn ended before this tool reported.",
            "truncated": false,
            "isError": true,
            "terminatedReason": "stopped"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "mcp__docs__search",
          "input": {
            "query": "replay"
          },
          "serverName": "docs",
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "2 hits",
          "truncated": false,
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu2",
          "toolUseId": "tu2",
          "tool": "Bash",
          "input": {
            "command": "false"
          },
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu2",
          "result": "exit 1",
          "truncated": false,
          "isError": true,
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu3",
          "toolUseId": "tu3",
          "tool": "Bash",
          "input": {
            "command": "sleep 600"
          },
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu3",
          "result": "Turn ended before this tool reported.",
          "truncated": false,
          "isError": true,
          "terminatedReason": "stopped",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "mcp__docs__search",
          "input": {
            "query": "replay"
          },
          "serverName": "docs",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "2 hits",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "tool_start",
          "messageId": "tu2",
          "toolUseId": "tu2",
          "tool": "Bash",
          "input": {
            "command": "false"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        },
        {
          "type": "tool_result",
          "toolUseId": "tu2",
          "result": "exit 1",
          "truncated": false,
          "isError": true,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 4
        },
        {
          "type": "tool_start",
          "messageId": "tu3",
          "toolUseId": "tu3",
          "tool": "Bash",
          "input": {
            "command": "sleep 600"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 5
        },
        {
          "type": "tool_result",
          "toolUseId": "tu3",
          "result": "Turn ended before this tool reported.",
          "truncated": false,
          "isError": true,
          "terminatedReason": "stopped",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 6
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 7,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "tool-result-image",
      "description": "A tool result that carries an image (a computer-use screenshot).",
      "providers": [
        "claude-sdk"
      ],
      "events": [
        [
          "tool_start",
          {
            "messageId": "tu1",
            "toolUseId": "tu1",
            "tool": "mcp__browser__screenshot",
            "input": {
              "url": "http://localhost"
            },
            "serverName": "browser"
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu1",
            "result": "screenshot taken",
            "truncated": false,
            "images": [
              {
                "mediaType": "image/png",
                "data": "iVBORw0KGgo="
              }
            ]
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "mcp__browser__screenshot",
          "input": {
            "url": "http://localhost"
          },
          "serverName": "browser",
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "screenshot taken",
          "truncated": false,
          "images": [
            {
              "mediaType": "image/png",
              "data": "iVBORw0KGgo="
            }
          ],
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "mcp__browser__screenshot",
          "input": {
            "url": "http://localhost"
          },
          "serverName": "browser",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "screenshot taken",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "error-cards",
      "description": "The error bubbles: a stream stall (chip), a failed resume (chip + id), and a plain error.",
      "providers": [
        "claude-sdk",
        "claude-tui"
      ],
      "events": [
        [
          "error",
          {
            "message": "No response for 90 seconds",
            "code": "stream_stall",
            "timeoutMs": 90000,
            "retrySafe": false,
            "delivery": "uncertain"
          }
        ],
        [
          "error",
          {
            "message": "Could not resume the previous conversation",
            "code": "resume_unknown",
            "attemptedResumeId": "conv-123"
          }
        ],
        [
          "error",
          {
            "message": "Something went wrong"
          }
        ]
      ],
      "live": [
        {
          "type": "message",
          "messageType": "error",
          "content": "No response for 90 seconds",
          "timestamp": 1700000000000,
          "code": "stream_stall",
          "timeoutMs": 90000,
          "retrySafe": false,
          "delivery": "uncertain",
          "sessionId": "s1"
        },
        {
          "type": "message",
          "messageType": "error",
          "content": "Could not resume the previous conversation",
          "timestamp": 1700000000000,
          "code": "resume_unknown",
          "attemptedResumeId": "conv-123",
          "sessionId": "s1"
        },
        {
          "type": "message",
          "messageType": "error",
          "content": "Something went wrong",
          "timestamp": 1700000000000,
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "message",
          "messageType": "error",
          "content": "No response for 90 seconds",
          "timestamp": 1700000000000,
          "code": "stream_stall",
          "timeoutMs": 90000,
          "retrySafe": false,
          "delivery": "uncertain",
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "message",
          "messageType": "error",
          "content": "Could not resume the previous conversation",
          "timestamp": 1700000000000,
          "code": "resume_unknown",
          "attemptedResumeId": "conv-123",
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "message",
          "messageType": "error",
          "content": "Something went wrong",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        }
      ]
    },
    {
      "name": "system-markers",
      "description": "System rows: the compaction boundary, an MCP prompt expansion and a plain note.",
      "providers": [
        "claude-sdk"
      ],
      "events": [
        [
          "message",
          {
            "type": "system",
            "content": "Context compacted",
            "subtype": "compact_boundary",
            "compactMetadata": {
              "trigger": "auto",
              "preTokens": 180000,
              "postTokens": 24000,
              "durationMs": 5400
            },
            "timestamp": 1700000000100
          }
        ],
        [
          "message",
          {
            "type": "system",
            "content": "Expanded /mcp__docs__summarize",
            "subtype": "mcp_prompt_expansion",
            "mcpPromptExpansion": {
              "server": "docs",
              "prompt": "summarize",
              "text": "Summarize the repository layout.",
              "truncated": false
            },
            "timestamp": 1700000000200
          }
        ],
        [
          "message",
          {
            "type": "system",
            "content": "Session resumed",
            "timestamp": 1700000000300
          }
        ]
      ],
      "live": [
        {
          "type": "message",
          "messageType": "system",
          "content": "Context compacted",
          "timestamp": 1700000000100,
          "subtype": "compact_boundary",
          "compactMetadata": {
            "trigger": "auto",
            "preTokens": 180000,
            "postTokens": 24000,
            "durationMs": 5400
          },
          "sessionId": "s1"
        },
        {
          "type": "message",
          "messageType": "system",
          "content": "Expanded /mcp__docs__summarize",
          "timestamp": 1700000000200,
          "subtype": "mcp_prompt_expansion",
          "mcpPromptExpansion": {
            "server": "docs",
            "prompt": "summarize",
            "text": "Summarize the repository layout.",
            "truncated": false
          },
          "sessionId": "s1"
        },
        {
          "type": "message",
          "messageType": "system",
          "content": "Session resumed",
          "timestamp": 1700000000300,
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "message",
          "messageType": "system",
          "content": "Context compacted",
          "timestamp": 1700000000100,
          "subtype": "compact_boundary",
          "compactMetadata": {
            "trigger": "auto",
            "preTokens": 180000,
            "postTokens": 24000,
            "durationMs": 5400
          },
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "message",
          "messageType": "system",
          "content": "Expanded /mcp__docs__summarize",
          "timestamp": 1700000000200,
          "subtype": "mcp_prompt_expansion",
          "mcpPromptExpansion": {
            "server": "docs",
            "prompt": "summarize",
            "text": "Summarize the repository layout.",
            "truncated": false
          },
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "message",
          "messageType": "system",
          "content": "Session resumed",
          "timestamp": 1700000000300,
          "sessionId": "s1",
          "historySeq": 3
        }
      ]
    },
    {
      "name": "permission-allowed",
      "description": "A permission prompt that was answered (allow).",
      "providers": [
        "claude-sdk",
        "claude-tui"
      ],
      "events": [
        [
          "permission_request",
          {
            "requestId": "req-1",
            "tool": "Bash",
            "description": "rm -rf build",
            "input": {
              "command": "rm -rf build"
            },
            "remainingMs": 120000,
            "explicitConsent": false,
            "nonDelegable": false
          }
        ],
        [
          "permission_resolved",
          {
            "requestId": "req-1",
            "decision": "allow"
          }
        ],
        [
          "permission_outcome",
          {
            "requestId": "req-1",
            "tool": "Bash",
            "description": "rm -rf build",
            "outcome": "allowed",
            "input": {
              "command": "rm -rf build"
            },
            "decision": "allow"
          }
        ]
      ],
      "live": [
        {
          "type": "permission_request",
          "requestId": "req-1",
          "tool": "Bash",
          "description": "rm -rf build",
          "input": {
            "command": "rm -rf build"
          },
          "remainingMs": 120000,
          "floored": true,
          "explicitConsent": false,
          "nonDelegable": false,
          "sessionId": "s1"
        },
        {
          "type": "permission_resolved",
          "requestId": "req-1",
          "decision": "allow",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "permission_outcome",
          "requestId": "req-1",
          "tool": "Bash",
          "description": "rm -rf build",
          "outcome": "allowed",
          "input": {
            "command": "rm -rf build"
          },
          "decision": "allow",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        }
      ]
    },
    {
      "name": "permission-denied",
      "description": "A permission prompt that was answered (deny).",
      "providers": [
        "claude-sdk",
        "claude-tui"
      ],
      "events": [
        [
          "permission_request",
          {
            "requestId": "req-1",
            "tool": "Bash",
            "description": "rm -rf build",
            "input": {
              "command": "rm -rf build"
            },
            "remainingMs": 120000,
            "explicitConsent": false,
            "nonDelegable": false
          }
        ],
        [
          "permission_resolved",
          {
            "requestId": "req-1",
            "decision": "deny"
          }
        ],
        [
          "permission_outcome",
          {
            "requestId": "req-1",
            "tool": "Bash",
            "description": "rm -rf build",
            "outcome": "denied",
            "input": {
              "command": "rm -rf build"
            }
          }
        ]
      ],
      "live": [
        {
          "type": "permission_request",
          "requestId": "req-1",
          "tool": "Bash",
          "description": "rm -rf build",
          "input": {
            "command": "rm -rf build"
          },
          "remainingMs": 120000,
          "floored": true,
          "explicitConsent": false,
          "nonDelegable": false,
          "sessionId": "s1"
        },
        {
          "type": "permission_resolved",
          "requestId": "req-1",
          "decision": "deny",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "permission_outcome",
          "requestId": "req-1",
          "tool": "Bash",
          "description": "rm -rf build",
          "outcome": "denied",
          "input": {
            "command": "rm -rf build"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        }
      ]
    },
    {
      "name": "permission-expired",
      "description": "A permission prompt nobody answered before it expired.",
      "providers": [
        "claude-sdk",
        "claude-tui"
      ],
      "events": [
        [
          "permission_request",
          {
            "requestId": "req-1",
            "tool": "Bash",
            "description": "rm -rf build",
            "input": {
              "command": "rm -rf build"
            },
            "remainingMs": 120000,
            "explicitConsent": false,
            "nonDelegable": false
          }
        ],
        [
          "permission_expired",
          {
            "requestId": "req-1",
            "message": "This permission request expired"
          }
        ],
        [
          "permission_outcome",
          {
            "requestId": "req-1",
            "tool": "Bash",
            "description": "rm -rf build",
            "outcome": "expired",
            "input": {
              "command": "rm -rf build"
            }
          }
        ]
      ],
      "live": [
        {
          "type": "permission_request",
          "requestId": "req-1",
          "tool": "Bash",
          "description": "rm -rf build",
          "input": {
            "command": "rm -rf build"
          },
          "remainingMs": 120000,
          "floored": true,
          "explicitConsent": false,
          "nonDelegable": false,
          "sessionId": "s1"
        },
        {
          "type": "permission_expired",
          "requestId": "req-1",
          "sessionId": "s1",
          "message": "This permission request expired"
        }
      ],
      "replay": [
        {
          "type": "permission_outcome",
          "requestId": "req-1",
          "tool": "Bash",
          "description": "rm -rf build",
          "outcome": "expired",
          "input": {
            "command": "rm -rf build"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        }
      ]
    },
    {
      "name": "turn-outcomes",
      "description": "How a turn ended: a reply cut off by a limit, a refusal with no text at all, a stopped turn, a turn the user stopped before any reply, and a normal one. Each non-clean turn ends in a marker chip; the clean one does not.",
      "providers": [
        "claude-sdk"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "o1"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "o1",
            "delta": "The first half of an answer that ran into the token limit"
          }
        ],
        [
          "stream_end",
          {
            "messageId": "o1"
          }
        ],
        [
          "result",
          {
            "cost": 0.01,
            "duration": 1500,
            "usage": {
              "input_tokens": 50,
              "output_tokens": 20
            },
            "turnOutcome": "truncated",
            "timestamp": 1700000001000
          }
        ],
        [
          "result",
          {
            "cost": 0.01,
            "duration": 1500,
            "usage": {
              "input_tokens": 50,
              "output_tokens": 20
            },
            "turnOutcome": "refused",
            "timestamp": 1700000002000
          }
        ],
        [
          "stream_start",
          {
            "messageId": "o3"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "o3",
            "delta": "Partial text before the turn was stopped"
          }
        ],
        [
          "stream_end",
          {
            "messageId": "o3"
          }
        ],
        [
          "result",
          {
            "cost": 0.01,
            "duration": 1500,
            "usage": {
              "input_tokens": 50,
              "output_tokens": 20
            },
            "turnOutcome": "stopped",
            "timestamp": 1700000003000
          }
        ],
        [
          "result",
          {
            "cost": null,
            "duration": null,
            "usage": null,
            "turnOutcome": "stopped_before_output",
            "timestamp": 1700000003500
          }
        ],
        [
          "stream_start",
          {
            "messageId": "o4"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "o4",
            "delta": "A normal, finished reply."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "o4"
          }
        ],
        [
          "result",
          {
            "cost": 0.01,
            "duration": 1500,
            "usage": {
              "input_tokens": 50,
              "output_tokens": 20
            },
            "turnOutcome": "completed"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "o1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "o1",
          "delta": "The first half of an answer that ran into the token limit",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "o1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.01,
          "duration": 1500,
          "usage": {
            "input_tokens": 50,
            "output_tokens": 20
          },
          "sessionId": "s1",
          "turnOutcome": "truncated",
          "timestamp": 1700000001000
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.01,
          "duration": 1500,
          "usage": {
            "input_tokens": 50,
            "output_tokens": 20
          },
          "sessionId": "s1",
          "turnOutcome": "refused",
          "timestamp": 1700000002000
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "stream_start",
          "messageId": "o3",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "o3",
          "delta": "Partial text before the turn was stopped",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "o3",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.01,
          "duration": 1500,
          "usage": {
            "input_tokens": 50,
            "output_tokens": 20
          },
          "sessionId": "s1",
          "turnOutcome": "stopped",
          "timestamp": 1700000003000
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": null,
          "duration": null,
          "usage": null,
          "sessionId": "s1",
          "turnOutcome": "stopped_before_output",
          "timestamp": 1700000003500
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "stream_start",
          "messageId": "o4",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "o4",
          "delta": "A normal, finished reply.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "o4",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.01,
          "duration": 1500,
          "usage": {
            "input_tokens": 50,
            "output_tokens": 20
          },
          "sessionId": "s1",
          "turnOutcome": "completed"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "message",
          "messageType": "response",
          "content": "The first half of an answer that ran into the token limit",
          "messageId": "o1",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "result",
          "cost": 0.01,
          "duration": 1500,
          "usage": {
            "input_tokens": 50,
            "output_tokens": 20
          },
          "turnOutcome": "truncated",
          "timestamp": 1700000001000,
          "sessionId": "s1",
          "historySeq": 2,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.01,
          "duration": 1500,
          "usage": {
            "input_tokens": 50,
            "output_tokens": 20
          },
          "turnOutcome": "refused",
          "timestamp": 1700000002000,
          "sessionId": "s1",
          "historySeq": 3,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "Partial text before the turn was stopped",
          "messageId": "o3",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 4
        },
        {
          "type": "result",
          "cost": 0.01,
          "duration": 1500,
          "usage": {
            "input_tokens": 50,
            "output_tokens": 20
          },
          "turnOutcome": "stopped",
          "timestamp": 1700000003000,
          "sessionId": "s1",
          "historySeq": 5,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": null,
          "duration": null,
          "usage": null,
          "turnOutcome": "stopped_before_output",
          "timestamp": 1700000003500,
          "sessionId": "s1",
          "historySeq": 6,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "A normal, finished reply.",
          "messageId": "o4",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 7
        },
        {
          "type": "result",
          "cost": 0.01,
          "duration": 1500,
          "usage": {
            "input_tokens": 50,
            "output_tokens": 20
          },
          "turnOutcome": "completed",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 8,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "tui-thinking-read-after-its-tool-row",
      "description": "claude-tui writes the transcript after the PreToolUse hook, so the reasoning that came before a tool call reaches the wire after that tool's row; the stream_start names the tool it precedes (#8518) and both live and replay put the bubble above it.",
      "providers": [
        "claude-tui"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "m1"
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu1",
            "toolUseId": "tu1",
            "tool": "Bash",
            "input": {
              "command": "ls"
            }
          }
        ],
        [
          "stream_start",
          {
            "messageId": "m1-thinking-0",
            "thinking": true,
            "thinkingPrecedes": {
              "kind": "tool_use",
              "toolUseId": "tu1"
            }
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1-thinking-0",
            "delta": "List the directory first.",
            "thinking": true
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1-thinking-0",
            "thinking": true,
            "thinkingDurationMs": 900
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu1",
            "result": "a.js",
            "truncated": false
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "One file: a.js."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Bash",
          "input": {
            "command": "ls"
          },
          "sessionId": "s1"
        },
        {
          "type": "stream_start",
          "messageId": "m1-thinking-0",
          "thinking": true,
          "thinkingPrecedes": {
            "kind": "tool_use",
            "toolUseId": "tu1"
          },
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1-thinking-0",
          "delta": "List the directory first.",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1-thinking-0",
          "thinking": true,
          "thinkingDurationMs": 900,
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "a.js",
          "truncated": false,
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "One file: a.js.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Bash",
          "input": {
            "command": "ls"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "List the directory first.",
          "messageId": "m1-thinking-0",
          "kind": "thinking",
          "thinkingDurationMs": 900,
          "thinkingPrecedes": {
            "kind": "tool_use",
            "toolUseId": "tu1"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "a.js",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "One file: a.js.",
          "messageId": "m1",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 4
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 5,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "tui-thinking-read-after-the-answer",
      "description": "claude-tui can write a text-only turn's reasoning after the Stop hook; the late stream_start names the response it precedes (#8518) and both live and replay put the bubble above the answer.",
      "providers": [
        "claude-tui"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "m1"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "Hi there."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ],
        [
          "stream_start",
          {
            "messageId": "m1-thinking-0",
            "thinking": true,
            "late": true,
            "thinkingPrecedes": {
              "kind": "response",
              "messageId": "m1"
            }
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1-thinking-0",
            "delta": "A greeting is enough.",
            "thinking": true,
            "late": true
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1-thinking-0",
            "thinking": true,
            "late": true,
            "thinkingDurationMs": 700
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "Hi there.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "stream_start",
          "messageId": "m1-thinking-0",
          "thinking": true,
          "thinkingPrecedes": {
            "kind": "response",
            "messageId": "m1"
          },
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1-thinking-0",
          "delta": "A greeting is enough.",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1-thinking-0",
          "thinking": true,
          "thinkingDurationMs": 700,
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "message",
          "messageType": "response",
          "content": "Hi there.",
          "messageId": "m1",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "A greeting is enough.",
          "messageId": "m1-thinking-0",
          "kind": "thinking",
          "thinkingDurationMs": 700,
          "thinkingPrecedes": {
            "kind": "response",
            "messageId": "m1"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        }
      ]
    },
    {
      "name": "acp-thinking-tool-reply",
      "description": "An ACP agent thinks, calls a tool, then replies (#9821): its reasoning block ends before the tool row and the reply begin, so a rebuild lists the Thought row first, as live.",
      "providers": [
        "acp"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "m1-thinking",
            "thinking": true
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1-thinking",
            "delta": "Check the file first.",
            "thinking": true
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1-thinking",
            "thinking": true
          }
        ],
        [
          "tool_start",
          {
            "messageId": "tu1",
            "toolUseId": "tu1",
            "tool": "Read",
            "input": null
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "tu1",
            "result": "export const x = 1",
            "truncated": false,
            "input": {
              "file_path": "/repo/a.js"
            }
          }
        ],
        [
          "stream_start",
          {
            "messageId": "m1"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "It exports one constant."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1"
          }
        ],
        [
          "result",
          {
            "cost": 0.0123,
            "duration": 4200,
            "usage": {
              "input_tokens": 120,
              "output_tokens": 40
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "m1-thinking",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1-thinking",
          "delta": "Check the file first.",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1-thinking",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": null,
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "export const x = 1",
          "truncated": false,
          "input": {
            "file_path": "/repo/a.js"
          },
          "sessionId": "s1"
        },
        {
          "type": "stream_start",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "It exports one constant.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "message",
          "messageType": "response",
          "content": "Check the file first.",
          "messageId": "m1-thinking",
          "timestamp": 1700000000000,
          "kind": "thinking",
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "tool_start",
          "messageId": "tu1",
          "toolUseId": "tu1",
          "tool": "Read",
          "input": {
            "file_path": "/repo/a.js"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "tool_result",
          "toolUseId": "tu1",
          "result": "export const x = 1",
          "truncated": false,
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "It exports one constant.",
          "messageId": "m1",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 4
        },
        {
          "type": "result",
          "cost": 0.0123,
          "duration": 4200,
          "usage": {
            "input_tokens": 120,
            "output_tokens": 40
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 5,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    },
    {
      "name": "gemini-thinking-tool-thinking-reply",
      "description": "A Gemini (stream-json) turn thinks, calls a tool, thinks again, then replies (#9848): each reasoning block ends before the next row begins and the second one has its own id, so a rebuild lists Thought, tool, Thought, reply, as live.",
      "providers": [
        "gemini"
      ],
      "events": [
        [
          "stream_start",
          {
            "messageId": "m1-thinking",
            "thinking": true
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1-thinking",
            "delta": "Read the file first.",
            "thinking": true
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1-thinking",
            "thinking": true
          }
        ],
        [
          "tool_start",
          {
            "messageId": "m1",
            "toolUseId": "rf-1",
            "tool": "read_file",
            "input": {
              "path": "a.js"
            }
          }
        ],
        [
          "tool_result",
          {
            "toolUseId": "rf-1",
            "result": "export const x = 1",
            "isError": false
          }
        ],
        [
          "stream_start",
          {
            "messageId": "m1-thinking-1",
            "thinking": true
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1-thinking-1",
            "delta": "Now summarise.",
            "thinking": true
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1-thinking-1",
            "thinking": true
          }
        ],
        [
          "stream_start",
          {
            "messageId": "m1"
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "It exports "
          }
        ],
        [
          "stream_delta",
          {
            "messageId": "m1",
            "delta": "one constant."
          }
        ],
        [
          "stream_end",
          {
            "messageId": "m1"
          }
        ],
        [
          "result",
          {
            "cost": null,
            "duration": null,
            "usage": {
              "input_tokens": 9,
              "output_tokens": 4
            },
            "sessionId": "s1"
          }
        ]
      ],
      "live": [
        {
          "type": "stream_start",
          "messageId": "m1-thinking",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1-thinking",
          "delta": "Read the file first.",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1-thinking",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "tool_start",
          "messageId": "m1",
          "toolUseId": "rf-1",
          "tool": "read_file",
          "input": {
            "path": "a.js"
          },
          "sessionId": "s1"
        },
        {
          "type": "tool_result",
          "toolUseId": "rf-1",
          "result": "export const x = 1",
          "isError": false,
          "sessionId": "s1"
        },
        {
          "type": "stream_start",
          "messageId": "m1-thinking-1",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1-thinking-1",
          "delta": "Now summarise.",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1-thinking-1",
          "thinking": true,
          "sessionId": "s1"
        },
        {
          "type": "stream_start",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "agent_busy",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "It exports ",
          "sessionId": "s1"
        },
        {
          "type": "stream_delta",
          "messageId": "m1",
          "delta": "one constant.",
          "sessionId": "s1"
        },
        {
          "type": "stream_end",
          "messageId": "m1",
          "sessionId": "s1"
        },
        {
          "type": "result",
          "cost": null,
          "duration": null,
          "usage": {
            "input_tokens": 9,
            "output_tokens": 4
          },
          "sessionId": "s1"
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ],
      "replay": [
        {
          "type": "message",
          "messageType": "response",
          "content": "Read the file first.",
          "messageId": "m1-thinking",
          "timestamp": 1700000000000,
          "kind": "thinking",
          "sessionId": "s1",
          "historySeq": 1
        },
        {
          "type": "tool_start",
          "messageId": "m1",
          "toolUseId": "rf-1",
          "tool": "read_file",
          "input": {
            "path": "a.js"
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 2
        },
        {
          "type": "tool_result",
          "toolUseId": "rf-1",
          "result": "export const x = 1",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 3
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "Now summarise.",
          "messageId": "m1-thinking-1",
          "timestamp": 1700000000000,
          "kind": "thinking",
          "sessionId": "s1",
          "historySeq": 4
        },
        {
          "type": "message",
          "messageType": "response",
          "content": "It exports one constant.",
          "messageId": "m1",
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 5
        },
        {
          "type": "result",
          "cost": null,
          "duration": null,
          "usage": {
            "input_tokens": 9,
            "output_tokens": 4
          },
          "timestamp": 1700000000000,
          "sessionId": "s1",
          "historySeq": 6,
          "replayed": true
        },
        {
          "type": "agent_idle",
          "sessionId": "s1"
        }
      ]
    }
  ]
} /* json:end */
