/**
 * Authored cases for the reply-splits live-vs-replay parity (#9370, #9523). Per case: the
 * `steps` of one turn (a string is a text delta, `{ tool }` a tool call), what the SERVER
 * records for them (`recorded`: the reply text and its `splits` with their `boundaries`),
 * and the `rows` a client lays out, live and on replay, as [text] / [tool id].
 *
 * Both sides read this one file, so neither can drift from the other on its own:
 * - `packages/server/tests/replay-response-splits.test.js` drives `steps` through the REAL
 *   `SessionMessageHistory` and requires its output to equal `recorded`;
 * - `response-splits-live-parity.test.ts` lays `recorded` out as a replay and requires it to
 *   equal the live layout of the same `steps`.
 * A change to the server recording fails the first; the second then holds the layout to it.
 *
 * Hand-authored, not generated: the offsets in `recorded` are worked out from `steps` by hand, so
 * a change to either `recorded` or `rows` is a deliberate edit. The server test reads the JSON between the markers.
 */
// prettier-ignore
export const RESPONSE_SPLITS_PARITY_DATA = /* json:start */ {
  "cases": [
    {
      "name": "the issue: \"Let me\", a tool, \" finish.\" then \" Next.\"",
      "steps": [
        "Let me",
        {
          "tool": "tu1"
        },
        " finish.",
        " Next."
      ],
      "recorded": {
        "content": "Let me finish. Next.",
        "splits": [
          {
            "at": 6,
            "toolUseId": "tu1",
            "boundaries": [
              14
            ]
          }
        ]
      },
      "rows": [
        [
          "Let me finish."
        ],
        [
          "tu1"
        ],
        [
          " Next."
        ]
      ]
    },
    {
      "name": "accepted on the 2nd delta after the call",
      "steps": [
        "Let me",
        {
          "tool": "tu1"
        },
        " finish.",
        " Next.",
        " More."
      ],
      "recorded": {
        "content": "Let me finish. Next. More.",
        "splits": [
          {
            "at": 6,
            "toolUseId": "tu1",
            "boundaries": [
              14,
              20
            ]
          }
        ]
      },
      "rows": [
        [
          "Let me finish."
        ],
        [
          "tu1"
        ],
        [
          " Next. More."
        ]
      ]
    },
    {
      "name": "accepted on the 3rd delta after the call",
      "steps": [
        "Let me",
        {
          "tool": "tu1"
        },
        " fin",
        "ish.",
        " Next."
      ],
      "recorded": {
        "content": "Let me finish. Next.",
        "splits": [
          {
            "at": 6,
            "toolUseId": "tu1",
            "boundaries": [
              10,
              14
            ]
          }
        ]
      },
      "rows": [
        [
          "Let me finish."
        ],
        [
          "tu1"
        ],
        [
          " Next."
        ]
      ]
    },
    {
      "name": "accepted on the 4th delta after the call",
      "steps": [
        "Let me",
        {
          "tool": "tu1"
        },
        " fi",
        "ni",
        "sh.",
        " Next."
      ],
      "recorded": {
        "content": "Let me finish. Next.",
        "splits": [
          {
            "at": 6,
            "toolUseId": "tu1",
            "boundaries": [
              9,
              11,
              14
            ]
          }
        ]
      },
      "rows": [
        [
          "Let me finish."
        ],
        [
          "tu1"
        ],
        [
          " Next."
        ]
      ]
    },
    {
      "name": "accepted on the 1st (the call itself ends a sentence)",
      "steps": [
        "Done.",
        {
          "tool": "tu1"
        },
        " Next."
      ],
      "recorded": {
        "content": "Done. Next.",
        "splits": [
          {
            "at": 5,
            "toolUseId": "tu1"
          }
        ]
      },
      "rows": [
        [
          "Done."
        ],
        [
          "tu1"
        ],
        [
          " Next."
        ]
      ]
    },
    {
      "name": "no later delta is accepted: the whole reply stays above the card",
      "steps": [
        "Let me",
        {
          "tool": "tu1"
        },
        " keep",
        " going",
        " on"
      ],
      "recorded": {
        "content": "Let me keep going on",
        "splits": [
          {
            "at": 6,
            "toolUseId": "tu1",
            "boundaries": [
              11,
              17
            ]
          }
        ]
      },
      "rows": [
        [
          "Let me keep going on"
        ],
        [
          "tu1"
        ]
      ]
    },
    {
      "name": "the sentence ends on the last delta: nothing follows it, so nothing splits",
      "steps": [
        "Let me",
        {
          "tool": "tu1"
        },
        " finish."
      ],
      "recorded": {
        "content": "Let me finish.",
        "splits": [
          {
            "at": 6,
            "toolUseId": "tu1"
          }
        ]
      },
      "rows": [
        [
          "Let me finish."
        ],
        [
          "tu1"
        ]
      ]
    },
    {
      "name": "two tools: the first splits on a later delta, the second sits below the new bubble",
      "steps": [
        "Let me",
        {
          "tool": "tu1"
        },
        " finish.",
        " Next",
        {
          "tool": "tu2"
        },
        " step.",
        " Last."
      ],
      "recorded": {
        "content": "Let me finish. Next step. Last.",
        "splits": [
          {
            "at": 6,
            "toolUseId": "tu1",
            "boundaries": [
              14
            ]
          },
          {
            "at": 19,
            "toolUseId": "tu2",
            "boundaries": [
              25
            ]
          }
        ]
      },
      "rows": [
        [
          "Let me finish."
        ],
        [
          "tu1"
        ],
        [
          " Next step."
        ],
        [
          "tu2"
        ],
        [
          " Last."
        ]
      ]
    },
    {
      "name": "two tools: the first never splits, the second splits on a later delta",
      "steps": [
        "Let me",
        {
          "tool": "tu1"
        },
        " go",
        {
          "tool": "tu2"
        },
        " on.",
        " Last."
      ],
      "recorded": {
        "content": "Let me go on. Last.",
        "splits": [
          {
            "at": 6,
            "toolUseId": "tu1"
          },
          {
            "at": 9,
            "toolUseId": "tu2",
            "boundaries": [
              13
            ]
          }
        ]
      },
      "rows": [
        [
          "Let me go on."
        ],
        [
          "tu1"
        ],
        [
          "tu2"
        ],
        [
          " Last."
        ]
      ]
    },
    {
      "name": "two tools in a row (no text between): one split, below both",
      "steps": [
        "Let me",
        {
          "tool": "tu1"
        },
        {
          "tool": "tu2"
        },
        " finish.",
        " Next."
      ],
      "recorded": {
        "content": "Let me finish. Next.",
        "splits": [
          {
            "at": 6,
            "toolUseId": "tu1",
            "boundaries": [
              14
            ]
          }
        ]
      },
      "rows": [
        [
          "Let me finish."
        ],
        [
          "tu1"
        ],
        [
          "tu2"
        ],
        [
          " Next."
        ]
      ]
    },
    {
      "name": "a sentence-ending call, then a mid-sentence call, then the sentence ends on a later delta",
      "steps": [
        "One.",
        {
          "tool": "tu1"
        },
        " Two",
        {
          "tool": "tu2"
        },
        " is",
        " here.",
        " Three."
      ],
      "recorded": {
        "content": "One. Two is here. Three.",
        "splits": [
          {
            "at": 4,
            "toolUseId": "tu1"
          },
          {
            "at": 8,
            "toolUseId": "tu2",
            "boundaries": [
              11,
              17
            ]
          }
        ]
      },
      "rows": [
        [
          "One."
        ],
        [
          "tu1"
        ],
        [
          " Two is here."
        ],
        [
          "tu2"
        ],
        [
          " Three."
        ]
      ]
    }
  ]
} /* json:end */
