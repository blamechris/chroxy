# MCP prompts as slash commands (Anthropic-compatible provider)

A prompt that a connected MCP server advertises can be run from the composer as `/mcp__<server>__<prompt> ...`. The server expands it (`prompts/get`) and the result becomes your turn. What you type after the command is how you give the prompt its arguments.

| The prompt declares | What you type after the command |
|---|---|
| No arguments | Leave it empty. Trailing text is refused with “This prompt takes no arguments”; nothing is sent to the MCP server or model. |
| One argument | The whole text is its value, as typed. Quotes and `=` are not interpreted. |
| Two or more | `name=value` pairs separated by spaces. |

For two or more arguments:

- Quote a value to keep spaces: `focus="the login flow"` or `focus='the login flow'`. Inside double quotes `\"` is a quote. A `=` inside a value is literal.
- `name=` passes an empty value.
- An argument whose declared name contains a space or `=` cannot be given by name; only the first declared argument can receive the plain-text form.
- If none of your words is `name=` for a declared argument, the whole text goes to the first declared argument, so `/mcp__srv__review src/a.js` still works.

Example, for a prompt `review` that declares `file` (required) and `focus`:

```
/mcp__srv__review file="src/my file.js" focus=performance
```

A call that cannot be made is refused before the server is asked, with a message naming the prompt and the expected form, for example `MCP prompt /mcp__srv__review failed: The required argument "file" is missing. Expected form: /mcp__srv__review file=... focus=... (required: file)`. The refusals are: a name the prompt does not declare, a name given twice, an unterminated quote, bare words mixed with pairs, and a required argument that is missing or empty.

A no-argument command without trailing text runs as usual. Refusing extra text lets you correct the command before it runs, instead of silently losing part of what you typed.

The syntax is implemented in `packages/server/src/byok-mcp-prompt-args.js` (#6976).
